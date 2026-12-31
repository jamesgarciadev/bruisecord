using System.Text.Json;
using Brucecord.Application.Common;
using Brucecord.Application.Guilds;
using Brucecord.Domain;

namespace Brucecord.Application.Messages;

/// <summary>
/// docs/messages-design.md, section 2. Every change locks the conversation, takes the next `Rev` and is told to the others
/// only once it is saved. Without the lock a higher number could show before a lower one, and clients would miss that one.
/// </summary>
public class MessageService(IMessageRepository messages, IModerationRepository moderation, IRealtimeGateway gateway,
    MessagePace pace, MessageLimits limits)
{
    public Task<MessagePageDto> PageAsync(Guid userId, Guid conversationId, long? before) => messages.AtOneMomentAsync(async () =>
    {
        var (conversation, access) = await ReadableAsync(userId, conversationId);
        var rows = await messages.ListBeforeAsync(conversationId, access.FromSeq, before, limits.Page + 1);
        return new MessagePageDto(conversation.Rev, rows.Count > limits.Page, rows.Take(limits.Page).Select(ToDto).ToList());
    });

    public Task<MessageChangesDto> ChangesAsync(Guid userId, Guid conversationId, long since) => messages.AtOneMomentAsync(async () =>
    {
        var (conversation, access) = await ReadableAsync(userId, conversationId);
        var rows = await messages.ListChangedSinceAsync(conversationId, access.FromSeq, since, limits.Changes + 1);
        // Further than we are: the server went back to a backup.
        var reset = since < conversation.ResetRev || since < access.FromRev || since > conversation.Rev || rows.Count > limits.Changes;
        return new MessageChangesDto(reset, conversation.Rev, reset ? [] : rows.Select(ToDto).ToList());
    });

    public async Task<MessageDto> SendAsync(Guid userId, Guid conversationId, SendMessageRequest req)
    {
        if (req.Nonce == Guid.Empty) throw new AppException(400, "The message needs a nonce.");
        var content = Checked(req.Content);
        var (access, dto, isNew) = await messages.TogetherAsync(async () =>
        {
            var (conversation, access) = await LockedAsync(userId, conversationId);
            // Sent before, and only the answer got lost.
            if (await messages.FindByNonceAsync(conversationId, userId, req.Nonce) is { } sent) return (access, ToDto(sent), false);

            if (access.Kind == ConversationKind.Private)
            {
                var other = (await messages.ListReadersAsync(conversationId, long.MaxValue)).Where(id => id != userId).ToList();
                if ((await messages.ListFriendsAmongAsync(userId, other)).Count == 0)
                    throw new AppException(403, "You can't write to each other now. You no longer share a server, or the account is disabled.");
            }

            var moderator = GuildPerms.AtLeast(access.Role, GuildRole.Moderator);
            if (access.IsReadOnly && !moderator) throw new AppException(403, "Only moderators can write in this channel.");
            if (access.SlowModeSeconds > 0 && !moderator && await messages.LastSentAtAsync(conversationId, userId) is { } last)
            {
                var wait = last.AddSeconds(access.SlowModeSeconds) - DateTime.UtcNow;
                if (wait > TimeSpan.Zero) throw MessagePace.TooFast(wait);
            }
            pace.Take(userId);

            var message = new Message { ConversationId = conversationId, AuthorId = userId, Nonce = req.Nonce, Content = content, Seq = ++conversation.LastSeq, Rev = ++conversation.Rev };
            messages.Add(message);
            await messages.SaveAsync();
            return (access, ToDto((await messages.FindMessageAsync(conversationId, message.Id))!), true);
        });
        if (isNew) await TellNewAsync(access, dto);
        return dto;
    }

    public async Task<MessageDto> EditAsync(Guid userId, Guid conversationId, Guid messageId, EditMessageRequest req)
    {
        var content = Checked(req.Content);
        var (access, dto, changed) = await messages.TogetherAsync(async () =>
        {
            var (conversation, access) = await LockedAsync(userId, conversationId);
            var message = await messages.FindMessageAsync(conversationId, messageId);
            if (message is null or { IsDeleted: true }) throw NotThere();
            RefuseEvent(message);
            if (message.AuthorId != userId) throw new AppException(403, "You can only edit your own messages.");
            if (message.Content == content) return (access, ToDto(message), false);
            pace.Take(userId);
            (message.Content, message.EditedAt, message.Rev) = (content, DateTime.UtcNow, ++conversation.Rev);
            await messages.SaveAsync();
            return (access, ToDto(message), true);
        });
        if (changed) await TellAsync(access, "message.updated", dto);
        return dto;
    }

    /// <summary>The text is gone from the database at once; an empty row stays. Doing it again changes nothing.</summary>
    public async Task DeleteAsync(Guid userId, Guid conversationId, Guid messageId)
    {
        var (access, dto, entry) = await messages.TogetherAsync(async () =>
        {
            var (conversation, access) = await LockedAsync(userId, conversationId);
            var message = await messages.FindMessageAsync(conversationId, messageId) ?? throw NotThere();
            RefuseEvent(message);
            if (message.AuthorId != userId && !GuildPerms.AtLeast(access.Role, GuildRole.Moderator))
                throw new AppException(403, "You can only delete your own messages.");
            if (message.IsDeleted) return (access, null, null);

            (message.Content, message.IsDeleted, message.Rev) = ("", true, ++conversation.Rev);
            AuditLogEntry? log = null;
            if (message.AuthorId != userId && access.GuildId is { } guildId)
            {
                log = new AuditLogEntry
                {
                    GuildId = guildId, ActorId = userId, Action = AuditActions.MessageDelete, TargetUserId = message.AuthorId, ChannelId = access.ChannelId,
                    // Who, whose and where. Never the text.
                    Changes = JsonSerializer.Serialize(new { actor = await messages.NameInAsync(guildId, userId), target = await messages.NameInAsync(guildId, message.AuthorId), channel = access.ChannelName }),
                };
                moderation.AddAudit(log);
            }
            await messages.SaveAsync();
            return (access, ToDto(message), log);
        });
        if (dto is null) return;
        await TellAsync(access, "message.deleted", dto);
        if (entry is not null) await gateway.AuditEntryCreatedAsync(await moderation.ListModeratorsAsync(entry.GuildId), AuditLogEntryDto.From(entry));
    }

    // ---- the line of a call; only for CallService, which does one thing at a time per conversation ----

    /// <summary>
    /// "Ann called". If the newest line is a call of hers that ended and started after <paramref name="sameSince"/>, that one goes on:
    /// leaving and calling again right away is no second call.
    /// </summary>
    public async Task<MessageDto> StartCallAsync(Guid callerId, Guid conversationId, DateTime sameSince)
    {
        var (access, dto, isNew) = await messages.TogetherAsync(async () =>
        {
            var (conversation, access) = await LockedAsync(callerId, conversationId);
            var line = await messages.FindNewestAsync(conversationId);
            var isNew = line is not { Event: MessageEvent.Call } || line.AuthorId != callerId || line.CreatedAt <= sameSince;
            if (isNew)
            {
                line = new Message { ConversationId = conversationId, AuthorId = callerId, Nonce = Guid.NewGuid(), Event = MessageEvent.Call, Seq = ++conversation.LastSeq };
                messages.Add(line);
            }
            (line!.Content, line.Rev) = ("", ++conversation.Rev);
            await messages.SaveAsync();
            return (access, ToDto((await messages.FindMessageAsync(conversationId, line.Id))!), isNew);
        });
        if (isNew) await TellNewAsync(access, dto);
        else await TellAsync(access, "message.updated", dto);
        return dto;
    }

    /// <summary>The last one left. Nothing happens if no call is on.</summary>
    public async Task EndCallAsync(Guid conversationId, DateTime now)
    {
        var dto = await messages.TogetherAsync(async () =>
        {
            if (await messages.FindOpenCallAsync(conversationId) is not { } seen || await messages.LockAsync(conversationId, seen.AuthorId) is not { } conversation) return null;
            if (await messages.FindOpenCallAsync(conversationId) is not { } line) return null; // its author's account was just deleted
            (line.Content, line.Rev) = (Math.Max(0, (long)(now - line.CreatedAt).TotalSeconds).ToString(), ++conversation.Rev);
            await messages.SaveAsync();
            return ToDto(line);
        });
        if (dto is not null) await gateway.MessageAsync(new Audience(null, await messages.ListReadersAsync(conversationId, dto.Seq)), "message.updated", dto);
    }

    // ---- helpers ----

    private async Task TellNewAsync(ConversationAccess access, MessageDto message)
    {
        // Until now the other person didn't know that this conversation exists.
        if (access.Kind == ConversationKind.Private && message.Seq == 1 && await messages.FindWithPeopleAsync(message.ConversationId) is { } first)
            await gateway.ConversationUpdatedAsync(first.People.Select(p => p.UserId).ToList(), ConversationService.ToDto(first));
        await TellAsync(access, "message.created", message);
    }

    /// <summary>Looked up for every notice, after saving: someone who was removed gets nothing more, and someone new nothing older.</summary>
    private async Task TellAsync(ConversationAccess access, string notice, MessageDto message) => await gateway.MessageAsync(
        access.GuildId is { } guildId ? Audience.Of(guildId) : new Audience(null, await messages.ListReadersAsync(message.ConversationId, message.Seq)), notice, message);

    /// <summary>"Ann added Bob" isn't something that Ann wrote.</summary>
    private static void RefuseEvent(Message message)
    {
        if (message.Event != MessageEvent.None) throw new AppException(400, "This line can't be changed.");
    }

    /// <summary>The same answer for "not yours" and "doesn't exist", so nobody can find out that it exists.</summary>
    private static AppException NotThere() => new(404, "Not found.");

    private static string Checked(string? raw)
    {
        var text = MessageText.Clean(raw) ?? throw new AppException(400, "The message is empty.");
        return text.Length <= MessageText.MaxLength ? text : throw new AppException(400, $"A message can have at most {MessageText.MaxLength} characters.");
    }

    private async Task<(Conversation, ConversationAccess)> ReadableAsync(Guid userId, Guid conversationId)
    {
        var access = await messages.FindAccessAsync(conversationId, userId) ?? throw NotThere();
        return (await messages.FindAsync(conversationId) ?? throw NotThere(), access);
    }

    private async Task<(Conversation, ConversationAccess)> LockedAsync(Guid userId, Guid conversationId)
    {
        // Asked before too, so that a stranger can't make others wait for the lock.
        if (await messages.FindAccessAsync(conversationId, userId) is null) throw NotThere();
        var conversation = await messages.LockAsync(conversationId, userId) ?? throw NotThere();
        return (conversation, await messages.FindAccessAsync(conversationId, userId) ?? throw NotThere());
    }

    internal static MessageDto ToDto(Message m) => new(m.Id, m.ConversationId, m.Seq, m.Rev, m.Nonce, Person(m.Author), m.Content, m.CreatedAt, m.EditedAt, m.IsDeleted,
        m.Event == MessageEvent.None ? null : m.Event.ToString().ToLowerInvariant(), m.Target is null ? null : Person(m.Target));
    private static AuthorDto Person(User u) => new(u.Id, u.Username, u.DisplayName, u.AvatarKey);
}
