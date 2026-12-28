using Brucecord.Application.Common;
using Brucecord.Application.Guilds;
using Brucecord.Domain;
using Microsoft.Extensions.Logging;

namespace Brucecord.Application.Voice;

/// <summary>
/// Shared Lock In (docs/shared-lock-in-design.md): keeps who is in which group. It decides nothing about sound; each
/// person's app does that for its own user, so LiveKit's permissions aren't involved.
/// </summary>
public class LockInService(IGuildsRepository repo, IVoiceRoomAdmin server, ILockInStore store, IRealtimeGateway gateway, LockInGate gate,
    ILogger<LockInService> log)
{
    /// <summary>In one group, with the person who started it.</summary>
    public const int MaxPeople = 10;
    private static readonly TimeSpan KeepPlace = TimeSpan.FromSeconds(60);

    // ---- what people do ----

    public async Task<LockInResult> StartAsync(Guid actorId, Guid channelId, IReadOnlyList<Guid> userIds, CancellationToken ct = default)
    {
        var picked = userIds.Distinct().Where(id => id != actorId).ToList();
        if (picked.Count == 0) throw new AppException(400, "Pick at least one other person.");
        var room = await EnterRoomAsync(actorId, channelId, ct);
        var members = await MembersAsync(room.GuildId, ct);

        return await ChangeAsync(change =>
        {
            if (change.JoinedGroupOf(actorId) is not null) throw new AppException(409, "You are already in a Lock In. Leave it first.");
            var group = new LockInGroup
            {
                Id = Guid.CreateVersion7(), StarterId = actorId,
                People = [new LockInPerson { UserId = actorId, State = LockInState.Joined, JoinedAt = gate.Now() }],
            };
            var skipped = Add(change, room, members, group, actorId, picked);
            if (group.People.Count == 1) return new LockInResult(null, skipped);

            change.TakeOffLists(actorId);
            change.Channel(channelId, room.GuildId).Groups.Add(group);
            return new LockInResult(LockInGroupDto.From(group), skipped);
        }, ct);
    }

    public async Task<LockInResult> InviteAsync(Guid actorId, Guid channelId, Guid groupId, IReadOnlyList<Guid> userIds, CancellationToken ct = default)
    {
        var room = await EnterRoomAsync(actorId, channelId, ct);
        var members = await MembersAsync(room.GuildId, ct);

        return await ChangeAsync(change =>
        {
            var group = change.Find(channelId, groupId);
            if (group.People.All(p => p.UserId != actorId || p.State != LockInState.Joined))
                throw new AppException(403, "Only people who have joined this Lock In can invite others.");
            var before = group.People.Count;
            var skipped = Add(change, room, members, group, actorId, userIds.Distinct());
            if (group.People.Count > before) change.Touch(channelId);
            return new LockInResult(LockInGroupDto.From(group), skipped);
        }, ct);
    }

    /// <summary>Adds whoever can be added, and invites them. All or nothing for the limits.</summary>
    private List<LockInSkipped> Add(Change change, Room room, HashSet<Guid> members, LockInGroup group, Guid actorId, IEnumerable<Guid> picked)
    {
        var skipped = new List<LockInSkipped>();
        var invited = new List<Guid>();
        foreach (var id in picked)
        {
            if (group.People.Any(p => p.UserId == id)) skipped.Add(new(id, "already_listed"));
            else if (!room.Present.Contains(id) || !members.Contains(id)) skipped.Add(new(id, "not_here"));
            else if (change.JoinedGroupOf(id) is not null) skipped.Add(new(id, "in_another"));
            else
            {
                var quiet = gate.RecentlyDeclined(group.Id, id);
                group.People.Add(new LockInPerson { UserId = id, State = quiet ? LockInState.Declined : LockInState.Invited });
                if (!quiet) invited.Add(id);
            }
        }
        if (group.People.Count > MaxPeople) throw new AppException(400, $"A Lock In can have at most {MaxPeople} people.");
        if (!gate.TrySend(actorId, invited.Count)) throw new AppException(429, "Too many invitations. Try again in a minute.");
        change.Invitations.AddRange(invited.Select(id => (id, new LockInInvitedDto(room.ChannelId, group.Id, actorId))));
        return skipped;
    }

    public async Task JoinAsync(Guid actorId, Guid channelId, Guid groupId, CancellationToken ct = default)
    {
        await EnterRoomAsync(actorId, channelId, ct);
        await ChangeAsync(change =>
        {
            var group = change.Find(channelId, groupId);
            var me = group.People.SingleOrDefault(p => p.UserId == actorId)
                ?? throw new AppException(403, "You haven't been invited to this Lock In.");
            if (me.State == LockInState.Joined) return true;
            if (change.JoinedGroupOf(actorId) is not null) throw new AppException(409, "You are already in another Lock In. Leave it first.");
            me.State = LockInState.Joined;
            me.JoinedAt = gate.Now();
            change.TakeOffLists(actorId, except: group);
            change.Touch(channelId);
            return true;
        }, ct);
    }

    /// <summary>"Not now". They stay listed, and the group still hears them.</summary>
    public Task DeclineAsync(Guid actorId, Guid channelId, Guid groupId) => ChangeAsync(change =>
    {
        var me = change.Find(channelId, groupId).People.SingleOrDefault(p => p.UserId == actorId)
            ?? throw new AppException(403, "You haven't been invited to this Lock In.");
        if (me.State == LockInState.Joined) throw new AppException(409, "You have joined this Lock In. Leave it instead.");
        if (me.State == LockInState.Declined) return true;
        me.State = LockInState.Declined;
        change.Touch(channelId);
        return true;
    });

    /// <summary>Needs neither the call nor the server: the app also says this after a move, a disconnect or a kick.</summary>
    public Task LeaveAsync(Guid actorId, Guid channelId, Guid groupId) => ChangeAsync(change =>
    {
        if (change.TryFind(channelId, groupId) is { } group) change.Remove(channelId, group, actorId);
        return true;
    });

    public Task RemoveAsync(Guid actorId, Guid channelId, Guid groupId, Guid userId) => ChangeAsync(change =>
    {
        var group = change.Find(channelId, groupId);
        if (group.StarterId != actorId) throw new AppException(403, "Only the person who started this Lock In can remove someone.");
        if (group.People.Any(p => p.UserId == userId && p.State == LockInState.Declined)) gate.RememberDeclined(groupId, userId);
        change.Remove(channelId, group, userId);
        return true;
    });

    public async Task<List<LockInChannelDto>> ListForGuildsAsync(IReadOnlyCollection<Guid> guildIds) =>
        (await store.ListAsync()).Where(c => guildIds.Contains(c.GuildId)).Select(LockInChannelDto.From).ToList();

    // ---- who is still in the call ----

    /// <summary>
    /// Someone's connection to this channel ended. Asks the voice server who is still there instead of trusting the
    /// webhook: another tab of theirs may be, and they may have replaced the connection.
    /// </summary>
    public Task HandleLeftAsync(Guid channelId) => CompareAsync(channelId);

    public Task HandleJoinedAsync(Guid userId, Guid channelId) => ChangeAsync(change =>
    {
        foreach (var p in change.PeopleIn(channelId).Where(p => p.UserId == userId && p.DroppedAt is not null))
        {
            p.DroppedAt = null;
            change.Touch(channelId);
        }
        return true;
    });

    /// <summary>
    /// Goes through the saved groups rather than the active calls, so a room that emptied is cleaned up as well.
    /// Repairs lost webhooks, and takes people out whose time is up.
    /// </summary>
    public async Task SweepAsync(CancellationToken ct)
    {
        foreach (var channel in await store.ListAsync()) await CompareAsync(channel.ChannelId, ct);
    }

    private async Task CompareAsync(Guid channelId, CancellationToken ct = default)
    {
        if ((await store.ListAsync()).All(c => c.ChannelId != channelId)) return; // most calls have no Lock In
        HashSet<Guid> present;
        try
        {
            present = (await server.ListAsync(channelId, ct)).Select(p => p.UserId).ToHashSet();
        }
        catch (VoiceServerUnavailableException)
        {
            return; // unknown isn't gone
        }
        await ChangeAsync(change =>
        {
            foreach (var group in change.GroupsIn(channelId))
                foreach (var p in group.People.ToList())
                {
                    if (present.Contains(p.UserId) ? p.DroppedAt is null : p.DroppedAt > gate.Now() - KeepPlace) continue;
                    if (!present.Contains(p.UserId) && p.DroppedAt is not null) change.Remove(channelId, group, p.UserId);
                    else
                    {
                        p.DroppedAt = present.Contains(p.UserId) ? null : gate.Now();
                        change.Touch(channelId);
                    }
                }
            return true;
        }, ct);
    }

    // ---- helpers ----

    private record Room(Guid ChannelId, Guid GuildId, HashSet<Guid> Present);

    /// <summary>The caller must be a member of the server and in this call right now, according to the voice server.</summary>
    private async Task<Room> EnterRoomAsync(Guid actorId, Guid channelId, CancellationToken ct)
    {
        var channel = await repo.FindChannelAsync(channelId, ct) ?? throw new AppException(404, "Channel not found.");
        if (channel.Type != ChannelType.Voice) throw new AppException(400, "That channel is not a voice channel.");
        if (await repo.FindMembershipAsync(channel.GuildId, actorId, ct) is null) throw new AppException(403, "You are not a member of this guild.");
        try
        {
            var present = (await server.ListAsync(channelId, ct)).Select(p => p.UserId).ToHashSet();
            if (!present.Contains(actorId)) throw new AppException(403, "You are not in that voice channel.");
            return new Room(channelId, channel.GuildId, present);
        }
        catch (VoiceServerUnavailableException)
        {
            throw new AppException(503, "The voice server can't be reached right now.");
        }
    }

    private async Task<HashSet<Guid>> MembersAsync(Guid guildId, CancellationToken ct) =>
        (await repo.ListMembersAsync(guildId, ct)).Select(m => m.UserId).ToHashSet();

    /// <summary>
    /// The only way to change anything: reads everything, applies <paramref name="apply"/>, then saves and announces
    /// it in one go. If it throws, nothing has changed. Announced before the next change, so the last list is the newest.
    /// </summary>
    private async Task<T> ChangeAsync<T>(Func<Change, T> apply, CancellationToken ct = default)
    {
        using var _ = await gate.EnterAsync(ct);
        var change = new Change(await store.ListAsync());
        var result = apply(change);
        if (change.Touched.Count == 0) return result;
        foreach (var channel in change.Touched)
            channel.Groups.RemoveAll(g => g.People.Count < 2 || g.People.All(p => p.State != LockInState.Joined));
        await store.SaveAsync(change.Touched);
        foreach (var channel in change.Touched)
            log.LogInformation("Lock In in {ChannelId}: {Groups}", channel.ChannelId, channel.Groups.Count == 0 ? "none" : string.Join("; ", channel.Groups.Select(g =>
                $"{g.Id} [{string.Join(", ", g.People.Select(p => $"{p.UserId} {p.State}{(p.DroppedAt is null ? "" : " away")}"))}]")));
        foreach (var channel in change.Touched) await gateway.LockInUpdatedAsync(channel.GuildId, LockInChannelDto.From(channel));
        foreach (var (userId, invitation) in change.Invitations) await gateway.LockInInvitedAsync(userId, invitation);
        return result;
    }

    private sealed class Change(List<LockInChannel> channels)
    {
        /// <summary>To save and announce.</summary>
        public HashSet<LockInChannel> Touched { get; } = [];
        public List<(Guid UserId, LockInInvitedDto Invitation)> Invitations { get; } = [];

        public List<LockInGroup> GroupsIn(Guid channelId) => channels.SingleOrDefault(c => c.ChannelId == channelId)?.Groups ?? [];
        public IEnumerable<LockInPerson> PeopleIn(Guid channelId) => GroupsIn(channelId).SelectMany(g => g.People);
        public LockInGroup? TryFind(Guid channelId, Guid groupId) => GroupsIn(channelId).SingleOrDefault(g => g.Id == groupId);
        public LockInGroup Find(Guid channelId, Guid groupId) =>
            TryFind(channelId, groupId) ?? throw new AppException(404, "That Lock In has ended.");

        /// <summary>
        /// In any channel: someone can be in two calls with two tabs, but in one Lock In. A place that is only being held
        /// doesn't count: it lets them come back, and joining elsewhere gives it up.
        /// </summary>
        public LockInGroup? JoinedGroupOf(Guid userId) =>
            channels.SelectMany(c => c.Groups).FirstOrDefault(g => g.People.Any(p => p.UserId == userId && p.State == LockInState.Joined && p.DroppedAt is null));

        /// <summary>The channel's record, to add a group to.</summary>
        public LockInChannel Channel(Guid channelId, Guid guildId)
        {
            if (channels.All(c => c.ChannelId != channelId)) channels.Add(new LockInChannel { ChannelId = channelId, GuildId = guildId, Groups = [] });
            Touch(channelId);
            return channels.Single(c => c.ChannelId == channelId);
        }

        public void Touch(Guid channelId) => Touched.Add(channels.Single(c => c.ChannelId == channelId));

        public void Remove(Guid channelId, LockInGroup group, Guid userId)
        {
            if (group.People.RemoveAll(p => p.UserId == userId) == 0) return;
            Touch(channelId);
            if (group.StarterId == userId && group.People.Where(p => p.State == LockInState.Joined).MinBy(p => p.JoinedAt) is { } next)
                group.StarterId = next.UserId;
        }

        public void TakeOffLists(Guid userId, LockInGroup? except = null)
        {
            foreach (var channel in channels.ToList())
                foreach (var group in channel.Groups.Where(g => g != except).ToList()) Remove(channel.ChannelId, group, userId);
        }
    }
}

/// <summary>
/// One change to any Lock In at a time, because joining can touch groups in several channels. In memory, like the
/// limits it remembers: one API instance. Never hold it during a call to the voice server.
/// </summary>
public class LockInGate
{
    private const int InvitationsPerMinute = 20;
    private static readonly TimeSpan QuietAfterDeclining = TimeSpan.FromMinutes(5);

    private readonly SemaphoreSlim _one = new(1, 1);
    private readonly Dictionary<Guid, List<DateTime>> _sent = [];
    private readonly Dictionary<(Guid Group, Guid User), DateTime> _declined = [];

    /// <summary>The clock, for tests.</summary>
    public Func<DateTime> Now { get; set; } = () => DateTime.UtcNow;

    public async Task<IDisposable> EnterAsync(CancellationToken ct = default)
    {
        await _one.WaitAsync(ct);
        return new Exit(_one);
    }

    private sealed class Exit(SemaphoreSlim one) : IDisposable
    {
        public void Dispose() => one.Release();
    }

    // ---- only inside EnterAsync ----

    /// <summary>Counts these invitations, or refuses them all.</summary>
    public bool TrySend(Guid userId, int count)
    {
        var since = Now().AddMinutes(-1);
        foreach (var (user, times) in _sent)
            if (times.RemoveAll(t => t <= since) > 0 && times.Count == 0) _sent.Remove(user);
        var sent = _sent.GetValueOrDefault(userId) ?? [];
        if (sent.Count + count > InvitationsPerMinute) return false;
        sent.AddRange(Enumerable.Repeat(Now(), count));
        if (sent.Count > 0) _sent[userId] = sent;
        return true;
    }

    public void RememberDeclined(Guid groupId, Guid userId) => _declined[(groupId, userId)] = Now();

    public bool RecentlyDeclined(Guid groupId, Guid userId)
    {
        var since = Now() - QuietAfterDeclining;
        foreach (var (key, at) in _declined)
            if (at <= since) _declined.Remove(key);
        return _declined.ContainsKey((groupId, userId));
    }
}
