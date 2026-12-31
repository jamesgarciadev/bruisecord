using Brucecord.Application.Messages;
using Brucecord.Application.Voice;
using Brucecord.Domain;

namespace Brucecord.Application.Guilds;

/// <summary>Persistence seam for guilds/channels/invites/members — EF implementation in Infrastructure.</summary>
public interface IGuildsRepository
{
    Task<User?> FindUserAsync(Guid id, CancellationToken ct = default);
    Task<List<Guild>> ListGuildsForUserAsync(Guid userId, CancellationToken ct = default);
    Task<Guild?> FindGuildAsync(Guid id, CancellationToken ct = default);
    Task AddGuildAsync(Guild guild, CancellationToken ct = default);
    void RemoveGuild(Guild guild);
    Task<GuildMember?> FindMembershipAsync(Guid guildId, Guid userId, CancellationToken ct = default);
    Task<List<GuildMember>> ListMembersAsync(Guid guildId, CancellationToken ct = default);          // includes User
    Task<List<GuildMember>> ListMembersForGuildsAsync(IReadOnlyCollection<Guid> guildIds, CancellationToken ct = default);
    /// <summary>Everyone who shares a guild with this user, without disabled accounts.</summary>
    Task<List<User>> ListFriendsAsync(Guid userId, CancellationToken ct = default);
    Task<int> CountMembersAsync(Guid guildId, CancellationToken ct = default);
    Task AddMembershipAsync(GuildMember member, CancellationToken ct = default);
    void RemoveMembership(GuildMember member);
    Task<List<Channel>> ListChannelsAsync(IReadOnlyCollection<Guid> guildIds, CancellationToken ct = default);
    Task<List<Channel>> ListChannelsForGuildAsync(Guid guildId, CancellationToken ct = default);
    Task<Channel?> FindChannelAsync(Guid id, CancellationToken ct = default);
    Task AddChannelAsync(Channel channel, CancellationToken ct = default);
    void RemoveChannel(Channel channel);
    Task<Invite?> FindInviteByCodeAsync(string code, CancellationToken ct = default);                 // includes Guild
    Task<bool> InviteCodeExistsAsync(string code, CancellationToken ct = default);
    Task AddInviteAsync(Invite invite, CancellationToken ct = default);
    Task<int> SaveChangesAsync(CancellationToken ct = default);
}

/// <summary>Ephemeral presence store (§5.8/§6.9). In-memory for now; Redis implementation per ADR-006 comes with voice.</summary>
public interface IPresenceStore
{
    Task ConnectAsync(Guid userId, CancellationToken ct = default);
    Task<bool> DisconnectAsync(Guid userId, CancellationToken ct = default);   // true when user went fully offline
    /// <summary>Changes nothing for someone who isn't connected. Forgotten when their last window closes.</summary>
    Task SetIdleAsync(Guid userId, bool idle, CancellationToken ct = default);
    Task<List<PresenceSnapshot>> GetManyAsync(IReadOnlyCollection<Guid> userIds, CancellationToken ct = default);
}

/// <summary>What isn't saved. The status they chose is in the database (<see cref="IStatusRepository"/>).</summary>
public record PresenceSnapshot(Guid UserId, bool Connected, bool Idle);

/// <summary>Ephemeral voice state store (§5.8, ADR-006). Redis implementation with TTL
/// heartbeat cleanup (§6.3) — a dead client's key expires, so ghosts never stick.</summary>
public interface IVoiceStateStore
{
    Task UpsertAsync(VoiceStateDto state, CancellationToken ct = default);
    Task<VoiceStateDto?> GetAsync(Guid userId, CancellationToken ct = default);
    Task<List<VoiceStateDto>> GetManyAsync(IReadOnlyCollection<Place> places, CancellationToken ct = default);
    Task RemoveAsync(Guid userId, Place place, CancellationToken ct = default);
}

/// <summary>Server→client realtime events (§8.2). SignalR implementation in Api.</summary>
public interface IRealtimeGateway
{
    Task GuildCreatedAsync(GuildDto guild);
    Task GuildUpdatedAsync(GuildDto guild);
    Task GuildDeletedAsync(Guid guildId);
    Task MemberAddedAsync(Guid guildId, MemberDto member);
    Task MemberUpdatedAsync(Guid guildId, MemberDto member);
    Task MemberRemovedAsync(Guid guildId, MemberDto member);
    Task ChannelCreatedAsync(ChannelDto channel);
    Task ChannelUpdatedAsync(ChannelDto channel);
    Task ChannelDeletedAsync(Guid guildId, Guid channelId);
    Task PresenceUpdatedAsync(Guid guildId, PresenceDto presence);
    /// <summary>The status they chose. To their own windows and nobody else: others may not learn of Invisible.</summary>
    Task UserStatusUpdatedAsync(Guid userId, UserStatusDto status);
    /// <summary>Use VoiceNews, which knows whom to tell.</summary>
    Task VoiceStateUpdatedAsync(Audience to, VoiceStateDto state);
    Task GuildJoinedAsync(Guid userId, GuildJoinedDto payload);
    /// <summary>To every connection of this user; see §8.2 for the reasons.</summary>
    Task VoiceDisconnectedAsync(Guid userId, Guid channelId, string reason);
    /// <summary>To every connection of this user: the tab in <paramref name="fromChannelId"/> switches channel.</summary>
    Task VoiceMovedAsync(Guid userId, Guid fromChannelId, Guid toChannelId);

    /// <summary>The channel's full list of Lock In groups, each time any of them changes.</summary>
    Task LockInUpdatedAsync(Guid guildId, LockInChannelDto channel);
    /// <summary>Someone picked this user for a Lock In. To every connection of theirs.</summary>
    Task LockInInvitedAsync(Guid userId, LockInInvitedDto invitation);

    /// <summary>To every connection of someone who is being called. The same `RingId` again: something about it changed.</summary>
    Task CallRingingAsync(Guid userId, RingDto ring);
    /// <summary>To someone who was rung, also if they were just removed: otherwise their device goes on ringing.</summary>
    Task CallRingEndedAsync(Guid userId, Guid ringId, Guid conversationId);
    /// <summary>To the caller, and nobody else.</summary>
    Task CallDeclinedAsync(Guid callerId, Guid ringId, Guid conversationId, Guid userId);

    /// <param name="notice">message.created, message.updated or message.deleted</param>
    Task MessageAsync(Audience to, string notice, MessageDto message);
    /// <summary>Messages were removed for good; whoever shows this conversation has to load it again.</summary>
    Task ConversationResetAsync(Audience to, Guid conversationId);
    /// <summary>A private conversation or group is new to them, or its people or name changed.</summary>
    Task ConversationUpdatedAsync(IReadOnlyCollection<Guid> userIds, ConversationDto conversation);
    /// <summary>They are no longer in it, or it is gone.</summary>
    Task ConversationRemovedAsync(IReadOnlyCollection<Guid> userIds, Guid conversationId, long rev);

    /// <summary>To every connection of these users: a group would keep someone who was demoted.</summary>
    Task AuditEntryCreatedAsync(IReadOnlyCollection<Guid> userIds, AuditLogEntryDto entry);

    /// <summary>Starts or stops this guild's events on the user's connections that are already open.</summary>
    Task JoinGuildAsync(Guid userId, Guid guildId);
    Task LeaveGuildAsync(Guid userId, Guid guildId);
}
