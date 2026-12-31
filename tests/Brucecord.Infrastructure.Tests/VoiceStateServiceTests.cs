using Brucecord.Application.Common;
using Brucecord.Application.Guilds;
using Brucecord.Application.Voice;
using Brucecord.Domain;

namespace Brucecord.Infrastructure.Tests;

/// <summary>
/// Unit tests for <see cref="VoiceStateService"/> — the brain behind the Phase 2 voice-core
/// criterion "the sidebar is always accurate" (bible §6.3 / §5.8 / §8.2). Everything is exercised
/// in isolation with hand-rolled fakes (the project's test convention is no mocking library):
///   - join creates + stores + broadcasts the voice state;
///   - ServerMute/ServerDeaf mirror the GuildMember flags;
///   - an identical payload acts as the 30 s heartbeat — it renews the store entry, keeps
///     JoinedAt and the session id, and broadcasts NOTHING (no sidebar churn);
///   - a flag change or a channel move keeps/resets JoinedAt correctly and broadcasts;
///   - leave (channelId = null) removes the state and broadcasts the §8.2 channelId:null shape;
///   - the LiveKit `participant_left` webhook fast path removes the ghost immediately and is
///     idempotent (duplicate webhook, or one for a different channel, is a no-op).
/// </summary>
public class VoiceStateServiceTests
{
    private static readonly Guid GuildId = Guid.NewGuid();
    private static readonly Guid ChannelId = Guid.NewGuid();
    private static readonly Guid OtherChannelId = Guid.NewGuid();
    private static readonly Guid UserId = Guid.NewGuid();

    private static Channel VoiceChannel(Guid? id = null) => new()
    {
        Id = id ?? ChannelId,
        GuildId = GuildId,
        Type = ChannelType.Voice,
        Name = "General",
    };

    private static Channel TextChannel(Guid? id = null) => new()
    {
        Id = id ?? ChannelId,
        GuildId = GuildId,
        Type = ChannelType.Text,
        Name = "general",
    };

    private static GuildMember Member(
        Guid? id = null, bool serverMuted = false, bool serverDeafened = false) => new()
    {
        GuildId = GuildId,
        UserId = id ?? UserId,
        Role = GuildRole.Member,
        IsServerMuted = serverMuted,
        IsServerDeafened = serverDeafened,
    };

    private static VoiceStateDto State(
        Guid? channelId = null,
        string sessionId = "sess-1",
        bool selfMute = false,
        DateTime? joinedAt = null) => new(
        UserId, GuildId, channelId ?? ChannelId, sessionId,
        selfMute, false, false, false, false, false,
        joinedAt ?? DateTime.UtcNow);

    private static (VoiceStateService Svc, FakeGuildsRepository Repo, RecordingRealtimeGateway Gateway, FakeVoiceStateStore Store)
        Build(Channel? channel, GuildMember? member)
    {
        var repo = new FakeGuildsRepository { Channel = channel, Member = member };
        var gateway = new RecordingRealtimeGateway();
        var store = new FakeVoiceStateStore();
        var rooms = new FakeRoomAccess(repo);
        var svc = new VoiceStateService(new RoomDoor(rooms, repo), store, new VoiceNews(rooms, store, gateway));
        return (svc, repo, gateway, store);
    }

    // ---- join ----

    [Fact]
    public async Task Update_Join_CreatesState_StoresIt_AndBroadcasts()
    {
        var (svc, _, gateway, store) = Build(VoiceChannel(), Member());

        var result = await svc.UpdateAsync(UserId, "sess-1", ChannelId, false, false, false, false);

        Assert.NotNull(result);
        Assert.Equal(UserId, result!.UserId);
        Assert.Equal(GuildId, result.GuildId);
        Assert.Equal(ChannelId, result.ChannelId);
        Assert.Equal("sess-1", result.SessionId);
        Assert.False(result.SelfMute);
        Assert.False(result.SelfDeaf);
        Assert.False(result.SelfVideo);
        Assert.False(result.SelfStream);
        Assert.True((DateTime.UtcNow - result.JoinedAt).TotalSeconds < 5); // freshly joined

        Assert.True(store.States.TryGetValue(UserId, out var stored));
        Assert.Equal(result, stored);

        var broadcast = Assert.Single(gateway.VoiceStateBroadcasts);
        Assert.Equal(GuildId, broadcast.GuildId);
        Assert.Equal(result, broadcast.State);
    }

    [Fact]
    public async Task Update_Join_MirrorsServerMuteAndDeafen_FromMember()
    {
        var (svc, _, _, _) = Build(VoiceChannel(), Member(serverMuted: true, serverDeafened: true));

        var result = await svc.UpdateAsync(UserId, "sess-1", ChannelId, false, false, false, false);

        Assert.NotNull(result);
        Assert.True(result!.ServerMute);   // mirrored from GuildMember.IsServerMuted
        Assert.True(result.ServerDeaf);    // mirrored from GuildMember.IsServerDeafened
        Assert.False(result.SelfMute);     // self flags stay independent
        Assert.False(result.SelfDeaf);
    }

    // ---- heartbeat (the 30 s re-send must be silent) ----

    [Fact]
    public async Task Update_Heartbeat_SameChannelAndFlags_RefreshesSilently_KeepsJoinedAt_AndSession()
    {
        var oldJoin = DateTime.UtcNow.AddHours(-1);
        var (svc, _, gateway, store) = Build(VoiceChannel(), Member());
        store.States[UserId] = State(channelId: ChannelId, sessionId: "old-sess", joinedAt: oldJoin);

        var result = await svc.UpdateAsync(UserId, "new-sess", ChannelId, false, false, false, false);

        Assert.NotNull(result);
        Assert.Equal("new-sess", result!.SessionId);   // tracks the new connection's session
        Assert.Equal(oldJoin, result.JoinedAt);        // JoinedAt preserved across the heartbeat
        Assert.Empty(gateway.VoiceStateBroadcasts);    // silent — no sidebar churn for a no-op
        Assert.Equal(result, store.States[UserId]);    // store refreshed (TTL renewed in Redis)
    }

    // ---- changes ----

    [Fact]
    public async Task Update_FlagChange_KeepsJoinedAt_AndBroadcasts()
    {
        var oldJoin = DateTime.UtcNow.AddHours(-1);
        var (svc, _, gateway, store) = Build(VoiceChannel(), Member());
        store.States[UserId] = State(channelId: ChannelId, joinedAt: oldJoin);

        var result = await svc.UpdateAsync(UserId, "sess-1", ChannelId, selfMute: true, false, false, false);

        Assert.NotNull(result);
        Assert.True(result!.SelfMute);
        Assert.Equal(oldJoin, result.JoinedAt);        // still the same channel — JoinedAt kept
        var broadcast = Assert.Single(gateway.VoiceStateBroadcasts);
        Assert.Equal(result, broadcast.State);
    }

    [Fact]
    public async Task Update_ChannelMove_ResetsJoinedAt_AndBroadcasts()
    {
        var oldJoin = DateTime.UtcNow.AddHours(-1);
        var (svc, _, gateway, store) = Build(VoiceChannel(OtherChannelId), Member());
        store.States[UserId] = State(channelId: ChannelId, joinedAt: oldJoin); // was in ChannelId

        var result = await svc.UpdateAsync(UserId, "sess-1", OtherChannelId, false, false, false, false);

        Assert.NotNull(result);
        Assert.Equal(OtherChannelId, result!.ChannelId);
        Assert.True((DateTime.UtcNow - result.JoinedAt).TotalSeconds < 5); // moved — JoinedAt reset
        Assert.Single(gateway.VoiceStateBroadcasts);
    }

    // ---- leave ----

    [Fact]
    public async Task Update_Leave_WithNoExistingState_ReturnsNull_AndDoesNotBroadcast()
    {
        var (svc, _, gateway, store) = Build(VoiceChannel(), Member());

        var result = await svc.UpdateAsync(UserId, "sess-1", channelId: null, false, false, false, false);

        Assert.Null(result);
        Assert.Empty(gateway.VoiceStateBroadcasts);
        Assert.Empty(store.States);
    }

    [Fact]
    public async Task Update_Leave_WithExisting_RemovesState_AndBroadcastsNullChannel()
    {
        var (svc, _, gateway, store) = Build(VoiceChannel(), Member());
        store.States[UserId] = State(channelId: ChannelId, joinedAt: DateTime.UtcNow.AddMinutes(-5));

        var result = await svc.UpdateAsync(UserId, "sess-1", channelId: null, false, false, false, false);

        Assert.NotNull(result);
        Assert.Null(result!.ChannelId);                 // §8.2 leave shape: channelId = null
        Assert.Empty(store.States);                     // dropped from the store
        Assert.Equal((UserId, GuildId), Assert.Single(store.Removed));
        var broadcast = Assert.Single(gateway.VoiceStateBroadcasts);
        Assert.Equal(GuildId, broadcast.GuildId);
        Assert.Null(broadcast.State.ChannelId);
    }

    // ---- someone added to a group ----

    /// <summary>The news that they left may go out before the older one that they are in.</summary>
    [Fact]
    public async Task Show_CorrectsItself_WhenSomeoneLeavesMeanwhile()
    {
        var (gateway, conversation) = (new RecordingRealtimeGateway(), Guid.NewGuid());
        var store = new LeavesWhileReading();
        store.States[UserId] = State(channelId: conversation) with { GuildId = null, ConversationId = conversation };
        await new VoiceNews(new FakeRoomAccess(new FakeGuildsRepository()), store, gateway).ShowAsync(Guid.NewGuid(), conversation);
        Assert.Equal([conversation, null], gateway.VoiceStateBroadcasts.Select(b => b.State.ChannelId));
    }

    private sealed class LeavesWhileReading : FakeVoiceStateStore, IVoiceStateStore
    {
        async Task<List<VoiceStateDto>> IVoiceStateStore.GetManyAsync(IReadOnlyCollection<Place> places, CancellationToken ct)
        {
            var found = await GetManyAsync(places, ct);
            States.Clear();
            return found;
        }
    }

    // ---- guards ----

    [Fact]
    public async Task Update_ChannelNotFound_Throws404()
    {
        var (svc, _, _, _) = Build(channel: null, Member());

        var ex = await Assert.ThrowsAsync<AppException>(
            () => svc.UpdateAsync(UserId, "sess-1", ChannelId, false, false, false, false));
        Assert.Equal(404, ex.StatusCode);
    }

    [Fact]
    public async Task Update_NotAVoiceChannel_Throws400()
    {
        var (svc, _, _, _) = Build(TextChannel(), Member());

        var ex = await Assert.ThrowsAsync<AppException>(
            () => svc.UpdateAsync(UserId, "sess-1", ChannelId, false, false, false, false));
        Assert.Equal(400, ex.StatusCode);
    }

    [Fact]
    public async Task Update_NotAMember_Throws403()
    {
        var (svc, _, _, _) = Build(VoiceChannel(), member: null);

        var ex = await Assert.ThrowsAsync<AppException>(
            () => svc.UpdateAsync(UserId, "sess-1", ChannelId, false, false, false, false));
        Assert.Equal(403, ex.StatusCode);
    }

    // ---- LiveKit participant_left webhook fast path (§6.3 cleanup) ----

    [Fact]
    public async Task ParticipantLeft_NoExistingState_IsNoOp()
    {
        var (svc, _, gateway, store) = Build(VoiceChannel(), Member());

        await svc.HandleParticipantLeftAsync(UserId, ChannelId);

        Assert.Empty(gateway.VoiceStateBroadcasts);
        Assert.Empty(store.Removed);
    }

    [Fact]
    public async Task ParticipantLeft_DifferentChannel_IsNoOp()
    {
        var (svc, _, gateway, store) = Build(VoiceChannel(), Member());
        store.States[UserId] = State(channelId: ChannelId);

        await svc.HandleParticipantLeftAsync(UserId, OtherChannelId); // webhook for another channel

        Assert.Empty(gateway.VoiceStateBroadcasts);
        Assert.Empty(store.Removed);
        Assert.True(store.States.ContainsKey(UserId));                 // state untouched
    }

    [Fact]
    public async Task ParticipantLeft_MatchingChannel_RemovesState_AndBroadcasts()
    {
        var (svc, _, gateway, store) = Build(VoiceChannel(), Member());
        store.States[UserId] = State(channelId: ChannelId);

        await svc.HandleParticipantLeftAsync(UserId, ChannelId);

        Assert.Empty(store.States);                                    // ghost reaped immediately
        Assert.Equal((UserId, GuildId), Assert.Single(store.Removed));
        var broadcast = Assert.Single(gateway.VoiceStateBroadcasts);
        Assert.Equal(GuildId, broadcast.GuildId);
        Assert.Null(broadcast.State.ChannelId);
    }

    [Fact]
    public async Task ParticipantLeft_DuplicateWebhook_SecondCallIsNoOp()
    {
        var (svc, _, gateway, store) = Build(VoiceChannel(), Member());
        store.States[UserId] = State(channelId: ChannelId);

        await svc.HandleParticipantLeftAsync(UserId, ChannelId);       // first — removes the ghost
        await svc.HandleParticipantLeftAsync(UserId, ChannelId);       // duplicate — state already gone

        Assert.Single(gateway.VoiceStateBroadcasts);                   // broadcast exactly once
        Assert.Single(store.Removed);                                  // removed exactly once
    }
}

// ---- hand-rolled fakes (no mocking library — matches the project's test convention) ----

/// <summary>Answers from the one channel and member of the fake repository. The real answer is tested in RoomAccessTests.</summary>
public class FakeRoomAccess(FakeGuildsRepository repo) : IRoomAccess
{
    public Task<RoomAccess?> FindAsync(Guid roomId, Guid userId, CancellationToken ct = default) => Task.FromResult(
        repo.Channel is { Type: ChannelType.Voice } c && repo.Member is { } m ? new RoomAccess(new Place(c.GuildId, null), m.IsServerMuted, m.IsServerDeafened, false) : null);
    public Task<List<Guid>> ListPeopleAsync(Guid conversationId) => throw new NotSupportedException();
    public Task<List<Guid>> ListConversationsAsync(Guid userId, CancellationToken ct = default) => throw new NotSupportedException();
    public Task<List<Guid>> ListPrivateAsync(IReadOnlyCollection<Guid> userIds) => throw new NotSupportedException();
}

/// <summary>In-memory <see cref="IVoiceStateStore"/>; records removals so tests can assert the leave/cleanup path.</summary>
public class FakeVoiceStateStore : IVoiceStateStore
{
    public readonly Dictionary<Guid, VoiceStateDto> States = new();
    public readonly List<(Guid UserId, Guid GuildId)> Removed = new();

    public Task UpsertAsync(VoiceStateDto state, CancellationToken ct = default)
    {
        States[state.UserId] = state;
        return Task.CompletedTask;
    }

    public Task<VoiceStateDto?> GetAsync(Guid userId, CancellationToken ct = default) =>
        Task.FromResult(States.TryGetValue(userId, out var s) ? s : null);

    public Task<List<VoiceStateDto>> GetManyAsync(
        IReadOnlyCollection<Place> places, CancellationToken ct = default) =>
        Task.FromResult(States.Values.Where(s => places.Contains(s.Place())).ToList());

    public Task RemoveAsync(Guid userId, Place place, CancellationToken ct = default)
    {
        States.Remove(userId);
        Removed.Add((userId, place.GuildId!.Value));
        return Task.CompletedTask;
    }
}

/// <summary>Records <see cref="IRealtimeGateway.VoiceStateUpdatedAsync"/> calls; the rest are no-ops.</summary>
public class RecordingRealtimeGateway : IRealtimeGateway
{
    public readonly List<(Guid GuildId, VoiceStateDto State)> VoiceStateBroadcasts = new();

    public Task VoiceStateUpdatedAsync(Application.Messages.Audience to, VoiceStateDto state)
    {
        VoiceStateBroadcasts.Add((to.GuildId ?? Guid.Empty, state));
        return Task.CompletedTask;
    }

    public Task MessageAsync(Application.Messages.Audience to, string notice, Application.Messages.MessageDto message) => Task.CompletedTask;
    public Task ConversationResetAsync(Application.Messages.Audience to, Guid conversationId) => Task.CompletedTask;
    public Task ConversationUpdatedAsync(IReadOnlyCollection<Guid> userIds, Application.Messages.ConversationDto conversation) => Task.CompletedTask;
    public Task ConversationRemovedAsync(IReadOnlyCollection<Guid> userIds, Guid conversationId, long rev) => Task.CompletedTask;
    public Task GuildCreatedAsync(GuildDto guild) => Task.CompletedTask;
    public Task GuildUpdatedAsync(GuildDto guild) => Task.CompletedTask;
    public Task GuildDeletedAsync(Guid guildId) => Task.CompletedTask;
    public Task MemberAddedAsync(Guid guildId, MemberDto member) => Task.CompletedTask;
    public Task MemberUpdatedAsync(Guid guildId, MemberDto member) => Task.CompletedTask;
    public Task MemberRemovedAsync(Guid guildId, MemberDto member) => Task.CompletedTask;
    public Task ChannelCreatedAsync(ChannelDto channel) => Task.CompletedTask;
    public Task ChannelUpdatedAsync(ChannelDto channel) => Task.CompletedTask;
    public Task ChannelDeletedAsync(Guid guildId, Guid channelId) => Task.CompletedTask;
    public Task PresenceUpdatedAsync(Guid guildId, PresenceDto presence) => Task.CompletedTask;
    public Task GuildJoinedAsync(Guid userId, GuildJoinedDto payload) => Task.CompletedTask;
    public Task LockInUpdatedAsync(Guid guildId, LockInChannelDto channel) => Task.CompletedTask;
    public Task LockInInvitedAsync(Guid userId, LockInInvitedDto invitation) => Task.CompletedTask;
    public Task CallRingingAsync(Guid userId, RingDto ring) => Task.CompletedTask;
    public Task CallRingEndedAsync(Guid userId, Guid ringId, Guid conversationId) => Task.CompletedTask;
    public Task CallDeclinedAsync(Guid callerId, Guid ringId, Guid conversationId, Guid userId) => Task.CompletedTask;
    public Task AuditEntryCreatedAsync(IReadOnlyCollection<Guid> userIds, AuditLogEntryDto entry) => Task.CompletedTask;
    public Task VoiceMovedAsync(Guid userId, Guid fromChannelId, Guid toChannelId) => Task.CompletedTask;
    public Task VoiceDisconnectedAsync(Guid userId, Guid channelId, string reason) => Task.CompletedTask;
    public Task JoinGuildAsync(Guid userId, Guid guildId) => Task.CompletedTask;
    public Task LeaveGuildAsync(Guid userId, Guid guildId) => Task.CompletedTask;
}

public class NoVoiceCalls : IVoiceCalls
{
    public Task RecheckPrivateAsync(IReadOnlyCollection<Guid> userIds) => Task.CompletedTask;
    public Task EndInChannelsAsync(Guid guildId, IReadOnlyCollection<Guid> channelIds, string reason) => Task.CompletedTask;
}

/// <summary>
/// <see cref="IGuildsRepository"/> fake. Only <see cref="FindChannelAsync"/> and
/// <see cref="FindMembershipAsync"/> are consulted by the voice-state flow; they return the
/// configurable <see cref="Channel"/> / <see cref="Member"/>. Everything else is a safe default.
/// </summary>
public class FakeGuildsRepository : IGuildsRepository
{
    public Channel? Channel;
    public GuildMember? Member;

    public Task<User?> FindUserAsync(Guid id, CancellationToken ct = default) => Task.FromResult<User?>(null);
    public Task<List<Guild>> ListGuildsForUserAsync(Guid userId, CancellationToken ct = default) => Task.FromResult(new List<Guild>());
    public Task<Guild?> FindGuildAsync(Guid id, CancellationToken ct = default) => Task.FromResult<Guild?>(null);
    public Task AddGuildAsync(Guild guild, CancellationToken ct = default) => Task.CompletedTask;
    public void RemoveGuild(Guild guild) { }
    public Task<GuildMember?> FindMembershipAsync(Guid guildId, Guid userId, CancellationToken ct = default) => Task.FromResult(Member);
    public Task<List<GuildMember>> ListMembersAsync(Guid guildId, CancellationToken ct = default) => Task.FromResult(new List<GuildMember>());
    public Task<List<GuildMember>> ListMembersForGuildsAsync(IReadOnlyCollection<Guid> guildIds, CancellationToken ct = default) => Task.FromResult(new List<GuildMember>());
    public Task<List<User>> ListFriendsAsync(Guid userId, CancellationToken ct = default) => throw new NotSupportedException();
    public Task<int> CountMembersAsync(Guid guildId, CancellationToken ct = default) => Task.FromResult(0);
    public Task AddMembershipAsync(GuildMember member, CancellationToken ct = default) => Task.CompletedTask;
    public void RemoveMembership(GuildMember member) { }
    public Task<List<Channel>> ListChannelsAsync(IReadOnlyCollection<Guid> guildIds, CancellationToken ct = default) => Task.FromResult(new List<Channel>());
    public Task<List<Channel>> ListChannelsForGuildAsync(Guid guildId, CancellationToken ct = default) => Task.FromResult(new List<Channel>());
    public Task<Channel?> FindChannelAsync(Guid id, CancellationToken ct = default) => Task.FromResult(Channel);
    public Task AddChannelAsync(Channel channel, CancellationToken ct = default) => Task.CompletedTask;
    public void RemoveChannel(Channel channel) { }
    public Task<Invite?> FindInviteByCodeAsync(string code, CancellationToken ct = default) => Task.FromResult<Invite?>(null);
    public Task<bool> InviteCodeExistsAsync(string code, CancellationToken ct = default) => Task.FromResult(false);
    public Task AddInviteAsync(Invite invite, CancellationToken ct = default) => Task.CompletedTask;
    public Task<int> SaveChangesAsync(CancellationToken ct = default) => Task.FromResult(0);
}

/// <summary>No-op <see cref="IPresenceStore"/> so a real <see cref="PresenceService"/> can be constructed for <see cref="GuildService"/>.</summary>
public class FakePresenceStore : IPresenceStore
{
    public Task ConnectAsync(Guid userId, CancellationToken ct = default) => Task.CompletedTask;
    public Task<bool> DisconnectAsync(Guid userId, CancellationToken ct = default) => Task.FromResult(false);
    public Task SetStatusAsync(Guid userId, UserStatus status, string? customStatusText, CancellationToken ct = default) => Task.CompletedTask;
    public Task<PresenceSnapshot?> GetAsync(Guid userId, CancellationToken ct = default) => Task.FromResult<PresenceSnapshot?>(null);
    public Task<List<PresenceSnapshot>> GetManyAsync(IReadOnlyCollection<Guid> userIds, CancellationToken ct = default) => Task.FromResult(new List<PresenceSnapshot>());
}