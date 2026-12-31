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
        var conversation = await ReadableAsync(userId, conversationId);
        var rows = await messages.ListBeforeAsync(conversationId, before, limits.Page + 1);
        return new MessagePageDto(conversation.Rev, rows.Count > limits.Page, rows.Take(limits.Page).Select(ToDto).ToList());
    });

    public Task<MessageChangesDto> ChangesAsync(Guid userId, Guid conversationId, long since) => messages.AtOneMomentAsync(async () =>
    {
        var conversation = await ReadableAsync(userId, conversationId);
        var rows = await messages.ListChangedSinceAsync(conversationId, since, limits.Changes + 1);
        // Further than we are: the server went back to a backup.
        var reset = since < conversation.ResetRev || since > conversation.Rev || rows.Count > limits.Changes;
        return new MessageChangesDto(reset, conversation.Rev, reset ? [] : rows.Select(ToDto).ToList());
    });

    public async Task<MessageDto> SendAsync(Guid userId, Guid conversationId, SendMessageRequest req)
    {
        if (req.Nonce == Guid.Empty) throw new AppException(400, "The message needs a nonce.");
        var content = Checked(req.Content);
        var (guildId, dto, isNew) = await messages.TogetherAsync(async () =>
        {
            var (conversation, access) = await LockedAsync(userId, conversationId);
            // Sent before, and only the answer got lost.
            if (await messages.FindByNonceAsync(conversationId, userId, req.Nonce) is { } sent) return (access.GuildId, ToDto(sent), false);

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
            return (access.GuildId, ToDto((await messages.FindMessageAsync(conversationId, message.Id))!), true);
        });
        if (isNew) await gateway.MessageAsync(guildId, "message.created", dto);
        return dto;
    }

    public async Task<MessageDto> EditAsync(Guid userId, Guid conversationId, Guid messageId, EditMessageRequest req)
    {
        var content = Checked(req.Content);
        var (guildId, dto, changed) = await messages.TogetherAsync(async () =>
        {
            var (conversation, access) = await LockedAsync(userId, conversationId);
            var message = await messages.FindMessageAsync(conversationId, messageId);
            if (message is null or { IsDeleted: true }) throw NotThere();
            if (message.AuthorId != userId) throw new AppException(403, "You can only edit your own messages.");
            if (message.Content == content) return (access.GuildId, ToDto(message), false);
            pace.Take(userId);
            (message.Content, message.EditedAt, message.Rev) = (content, DateTime.UtcNow, ++conversation.Rev);
            await messages.SaveAsync();
            return (access.GuildId, ToDto(message), true);
        });
        if (changed) await gateway.MessageAsync(guildId, "message.updated", dto);
        return dto;
    }

    /// <summary>The text is gone from the database at once; an empty row stays. Doing it again changes nothing.</summary>
    public async Task DeleteAsync(Guid userId, Guid conversationId, Guid messageId)
    {
        var (guildId, dto, entry) = await messages.TogetherAsync(async () =>
        {
            var (conversation, access) = await LockedAsync(userId, conversationId);
            var message = await messages.FindMessageAsync(conversationId, messageId) ?? throw NotThere();
            if (message.AuthorId != userId && !GuildPerms.AtLeast(access.Role, GuildRole.Moderator))
                throw new AppException(403, "You can only delete your own messages.");
            if (message.IsDeleted) return (access.GuildId, null, null);

            (message.Content, message.IsDeleted, message.Rev) = ("", true, ++conversation.Rev);
            AuditLogEntry? log = null;
            if (message.AuthorId != userId)
            {
                log = new AuditLogEntry
                {
                    GuildId = access.GuildId, ActorId = userId, Action = AuditActions.MessageDelete, TargetUserId = message.AuthorId, ChannelId = access.ChannelId,
                    // Who, whose and where. Never the text.
                    Changes = JsonSerializer.Serialize(new { actor = await messages.NameInAsync(access.GuildId, userId), target = await messages.NameInAsync(access.GuildId, message.AuthorId), channel = access.ChannelName }),
                };
                moderation.AddAudit(log);
            }
            await messages.SaveAsync();
            return (access.GuildId, ToDto(message), log);
        });
        if (dto is null) return;
        await gateway.MessageAsync(guildId, "message.deleted", dto);
        if (entry is not null) await gateway.AuditEntryCreatedAsync(await moderation.ListModeratorsAsync(guildId), AuditLogEntryDto.From(entry));
    }

    // ---- helpers ----

    /// <summary>The same answer for "not yours" and "doesn't exist", so nobody can find out that it exists.</summary>
    private static AppException NotThere() => new(404, "Not found.");

    private static string Checked(string? raw)
    {
        var text = MessageText.Clean(raw) ?? throw new AppException(400, "The message is empty.");
        return text.Length <= MessageText.MaxLength ? text : throw new AppException(400, $"A message can have at most {MessageText.MaxLength} characters.");
    }

    private async Task<Conversation> ReadableAsync(Guid userId, Guid conversationId) =>
        await messages.FindAccessAsync(conversationId, userId) is null ? throw NotThere() : await messages.FindAsync(conversationId) ?? throw NotThere();

    private async Task<(Conversation, ConversationAccess)> LockedAsync(Guid userId, Guid conversationId)
    {
        // Asked before too, so that a stranger can't make others wait for the lock.
        if (await messages.FindAccessAsync(conversationId, userId) is null) throw NotThere();
        var conversation = await messages.LockAsync(conversationId, userId) ?? throw NotThere();
        return (conversation, await messages.FindAccessAsync(conversationId, userId) ?? throw NotThere());
    }

    private static MessageDto ToDto(Message m) => new(m.Id, m.ConversationId, m.Seq, m.Rev, m.Nonce,
        new AuthorDto(m.AuthorId, m.Author.Username, m.Author.DisplayName, m.Author.AvatarKey), m.Content, m.CreatedAt, m.EditedAt, m.IsDeleted);
}
