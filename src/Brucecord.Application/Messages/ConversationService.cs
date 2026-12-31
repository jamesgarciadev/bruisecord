using Brucecord.Application.Common;
using Brucecord.Application.Guilds;
using Brucecord.Application.Voice;
using Brucecord.Domain;

namespace Brucecord.Application.Messages;

/// <summary>
/// Private conversations and groups: who is in them (docs/messages-design.md, 2.2). Nobody else can find out that one exists,
/// whatever their role, so every refusal to an outsider is the same 404.
/// </summary>
public class ConversationService(IMessageRepository messages, IRealtimeGateway gateway, MessagePace pace, VoiceEnforcer voice, VoiceNews news)
{
    public const int MaxPeople = 10;
    private const int MaxName = 100;

    /// <summary>Newest first. An empty private one is left out: the other person needn't know that somebody opened it.</summary>
    public async Task<List<ConversationDto>> ListAsync(Guid userId)
    {
        var last = (await messages.ListLastAsync(userId)).ToDictionary(m => m.ConversationId);
        return (await messages.ListForAsync(userId))
            .Where(c => c.Kind != ConversationKind.Private || c.LastSeq > 0)
            .Select(c => ToDto(c, last.GetValueOrDefault(c.Id)))
            .OrderByDescending(c => c.Last?.CreatedAt ?? c.CreatedAt).ToList();
    }

    public async Task<ConversationDto> GetAsync(Guid userId, Guid id) =>
        await messages.FindWithPeopleAsync(id) is { } c && Has(c, userId) ? ToDto(c) : throw NotThere();

    /// <summary>The one with that friend, made if it isn't there. One that exists stays readable when they are no friends any more.</summary>
    public async Task<ConversationDto> OpenPrivateAsync(Guid userId, Guid otherId)
    {
        if (userId == otherId) throw NotThere();
        var pair = PairKey(userId, otherId);
        if (await messages.FindPrivateAsync(pair) is { } there) return ToDto(there);
        return await messages.TogetherAsync(async () =>
        {
            await messages.LockUsersAsync(userId, otherId);
            if ((await messages.ListFriendsAmongAsync(userId, [otherId])).Count == 0) throw NotThere();
            await messages.AddPrivateAsync(pair, userId, otherId); // both may do this at once: there is still only one
            return ToDto((await messages.FindPrivateAsync(pair))!);
        });
    }

    public async Task<ConversationDto> CreateGroupAsync(Guid userId, CreateGroupRequest req)
    {
        var others = (req.UserIds ?? []).Where(id => id != userId).Distinct().ToList();
        if (others.Count == 0) throw new AppException(400, "Choose at least one friend.");
        if (others.Count >= MaxPeople) throw Full();
        var name = Named(req.Name);
        var dto = await messages.TogetherAsync(async () =>
        {
            await messages.LockUsersAsync([userId, .. others]);
            if ((await messages.ListFriendsAmongAsync(userId, others)).Count != others.Count) throw NotAFriend();
            pace.Take(userId);
            var now = DateTime.UtcNow;
            var group = new Conversation { Kind = ConversationKind.Group, Name = name, CreatorId = userId };
            foreach (var id in others.Prepend(userId)) group.People.Add(new ConversationMember { UserId = id, JoinedAt = now });
            messages.Add(group);
            await messages.SaveAsync();
            return ToDto((await messages.FindWithPeopleAsync(group.Id))!);
        });
        await gateway.ConversationUpdatedAsync(IdsOf(dto), dto);
        return dto;
    }

    /// <summary>Anyone in the group can add their own friends. They see what is written from now on, nothing older.</summary>
    public async Task<ConversationDto> AddAsync(Guid userId, Guid id, Guid friendId)
    {
        var added = false;
        var now = await ChangeAsync(userId, id, friendId, async group =>
        {
            if (Has(group, friendId)) return null;
            if ((await messages.ListFriendsAmongAsync(userId, [friendId])).Count == 0) throw NotAFriend();
            if (group.People.Count >= MaxPeople) throw Full(); // under the lock, so two at once can't pass it
            pace.Take(userId);
            group.People.Add(new ConversationMember { UserId = friendId, JoinedAt = DateTime.UtcNow, FromSeq = group.LastSeq, FromRev = group.Rev });
            added = true;
            return new Message { Event = MessageEvent.Added, TargetId = friendId };
        });
        if (added) await news.ShowAsync(friendId, id);
        return now;
    }

    /// <summary>An empty name goes back to showing who is in it.</summary>
    public Task<ConversationDto> RenameAsync(Guid userId, Guid id, RenameGroupRequest req)
    {
        var name = Named(req.Name);
        return ChangeAsync(userId, id, null, group =>
        {
            if (group.Name == name) return Task.FromResult<Message?>(null);
            pace.Take(userId);
            group.Name = name;
            return Task.FromResult<Message?>(new Message { Event = MessageEvent.Renamed, Content = name ?? "" });
        });
    }

    /// <summary>Yourself: leave. Someone else: only who made the group, or whoever took over from them.</summary>
    public async Task RemoveAsync(Guid userId, Guid id, Guid memberId)
    {
        var left = false;
        var now = await ChangeAsync(userId, id, memberId, group =>
        {
            if (memberId != userId && group.CreatorId != userId) throw new AppException(403, "Only the person who made the group can remove others.");
            if (group.People.SingleOrDefault(p => p.UserId == memberId) is not { } member) return Task.FromResult<Message?>(null);
            group.People.Remove(member);
            PassOn(group, memberId);
            left = true;
            return Task.FromResult<Message?>(memberId == userId
                ? new Message { Event = MessageEvent.Left }
                : new Message { Event = MessageEvent.Removed, TargetId = memberId });
        });
        if (!left) return;
        await gateway.ConversationRemovedAsync([memberId], id, now.Rev);
        await voice.RecheckInAsync(memberId, id);
    }

    /// <summary>When the one who made it is gone, whoever has been in it longest takes over.</summary>
    public static void PassOn(Conversation group, Guid gone)
    {
        if (group.CreatorId == gone) group.CreatorId = group.People.OrderBy(p => p.JoinedAt).ThenBy(p => p.UserId).FirstOrDefault()?.UserId;
    }

    /// <summary>After an account was deleted (IMessageRepository.PurgeAsync).</summary>
    public async Task TellPurgedAsync(IEnumerable<PurgedConversation> purged)
    {
        foreach (var p in purged)
        {
            if (p.Gone) await gateway.ConversationRemovedAsync(p.To.UserIds, p.ConversationId, p.Rev);
            else await gateway.ConversationResetAsync(p.To, p.ConversationId);
            if (!p.Gone && p.To.GuildId is null && await messages.FindWithPeopleAsync(p.ConversationId) is { } group)
                await gateway.ConversationUpdatedAsync(p.To.UserIds, ToDto(group));
        }
    }

    // ---- helpers ----

    /// <param name="change">What the others get to see of it, or null if nothing changed.</param>
    private async Task<ConversationDto> ChangeAsync(Guid userId, Guid id, Guid? alsoLock, Func<Conversation, Task<Message?>> change)
    {
        if (await messages.FindAccessAsync(id, userId) is not { Kind: not ConversationKind.Channel }) throw NotThere();
        var (dto, note) = await messages.TogetherAsync(async () =>
        {
            await messages.LockUsersAsync(alsoLock is { } other ? [userId, other] : [userId]);
            if (await messages.LockAsync(id, userId) is null) throw NotThere();
            var group = await messages.FindWithPeopleAsync(id);
            if (group is null || !Has(group, userId)) throw NotThere(); // meanwhile
            if (group.Kind != ConversationKind.Group) throw new AppException(400, "This is a private conversation. Make a group instead.");

            var message = await change(group);
            if (group.People.Count == 0)
            {
                group.Rev++; // for the notice; without it, it would look old
                messages.Remove(group);
                await messages.SaveAsync();
                return (ToDto(group), null);
            }
            if (message is not null)
            {
                (message.ConversationId, message.AuthorId, message.Nonce, message.Content) = (id, userId, Guid.NewGuid(), message.Content ?? "");
                (message.Seq, message.Rev) = (++group.LastSeq, ++group.Rev);
                messages.Add(message);
            }
            await messages.SaveAsync();
            return (ToDto((await messages.FindWithPeopleAsync(id))!), message is null ? null : MessageService.ToDto((await messages.FindMessageAsync(id, message.Id))!));
        });
        if (note is null) return dto;
        await gateway.ConversationUpdatedAsync(IdsOf(dto), dto);
        await gateway.MessageAsync(new Audience(null, await messages.ListReadersAsync(id, note.Seq)), "message.created", note);
        return dto;
    }

    private static AppException NotThere() => new(404, "Not found.");
    private static AppException NotAFriend() => new(400, "You can only add your own friends.");
    private static AppException Full() => new(409, $"A group can have at most {MaxPeople} people.");

    private static string PairKey(Guid a, Guid b) => string.CompareOrdinal(a.ToString(), b.ToString()) < 0 ? $"{a}:{b}" : $"{b}:{a}";
    private static bool Has(Conversation c, Guid userId) => c.People.Any(p => p.UserId == userId);
    private static List<Guid> IdsOf(ConversationDto c) => c.People.Select(p => p.Id).ToList();

    private static string? Named(string? raw)
    {
        var name = MessageText.Clean(raw)?.Replace('\n', ' ').Replace('\t', ' ');
        return name is not { Length: > MaxName } ? name : throw new AppException(400, $"A name can have at most {MaxName} characters.");
    }

    public static ConversationDto ToDto(Conversation c, Message? last = null) => new(c.Id, c.Rev, c.Kind == ConversationKind.Group ? "group" : "private",
        c.Name, c.Kind == ConversationKind.Group ? c.CreatorId : null,
        c.People.OrderBy(p => p.JoinedAt).ThenBy(p => p.UserId).Select(p => new AuthorDto(p.UserId, p.User.Username, p.User.DisplayName, p.User.AvatarKey)).ToList(),
        c.CreatedAt, last is null ? null : MessageService.ToDto(last));
}
