using Brucecord.Application.Common;
using Brucecord.Application.Guilds;
using Brucecord.Domain;

namespace Brucecord.Application.Voice;

/// <summary>
/// §6.3 step 6: client `voice.state.update` → store VoiceState (Redis, §5.8) → broadcast
/// `voice.state.updated` to the guild (§8.2). Idempotent by design: an identical payload acts
/// as the §6.3 30 s heartbeat — it renews the store TTL and keeps JoinedAt, but broadcasts
/// nothing. A closed tab stops heart-beating and its Redis key expires, so ghosts never stick.
/// </summary>
public class VoiceStateService(
    IGuildsRepository repo,
    GuildService guilds,
    IVoiceStateStore store,
    IRealtimeGateway realtime)
{
    /// <summary>
    /// Upserts (or, for <paramref name="channelId"/> = null, removes) the caller's voice state.
    /// Throws <see cref="AppException"/> 404 (no channel), 400 (not a voice channel), 403 (not a member).
    /// Returns the stored state; on leave, the state with <c>ChannelId = null</c> (§8.2).
    /// </summary>
    public async Task<VoiceStateDto?> UpdateAsync(
        Guid userId,
        string sessionId,
        Guid? channelId,
        bool selfMute,
        bool selfDeaf,
        bool selfVideo,
        bool selfStream,
        CancellationToken ct = default)
    {
        if (channelId is null)
            return await LeaveAsync(userId, ct);

        var channel = await repo.FindChannelAsync(channelId.Value, ct)
            ?? throw new AppException(404, "Channel not found.");

        if (channel.Type != ChannelType.Voice)
            throw new AppException(400, "That channel is not a voice channel.");

        var member = await guilds.RequireMembershipAsync(userId, channel.GuildId, ct)
            ?? throw new AppException(403, "You are not a member of this guild.");

        var existing = await store.GetAsync(userId, ct);

        // Heartbeat refresh: same channel + same flags → renew TTL, track the new connection's
        // session id, keep JoinedAt, and stay quiet (no guild-wide broadcast for a no-op).
        if (existing is not null
            && existing.ChannelId == channelId
            && existing.SelfMute == selfMute
            && existing.SelfDeaf == selfDeaf
            && existing.SelfVideo == selfVideo
            && existing.SelfStream == selfStream)
        {
            var refreshed = existing with { SessionId = sessionId };
            await store.UpsertAsync(refreshed, ct);
            return refreshed;
        }

        // §5.8: ServerMute/ServerDeaf mirror the GuildMember flags; Speaking is never stored
        // (derived client-side from LiveKit ActiveSpeakers).
        var state = new VoiceStateDto(
            userId,
            channel.GuildId,
            channelId,
            sessionId,
            selfMute,
            selfDeaf,
            selfVideo,
            selfStream,
            member.IsServerMuted,
            member.IsServerDeafened,
            existing?.ChannelId == channelId ? existing.JoinedAt : DateTime.UtcNow);

        await store.UpsertAsync(state, ct);
        await realtime.VoiceStateUpdatedAsync(channel.GuildId, state);
        return state;
    }

    /// <summary>§6.3 leave: drop the state and broadcast `channelId: null` (§8.2).</summary>
    private async Task<VoiceStateDto?> LeaveAsync(Guid userId, CancellationToken ct)
    {
        var existing = await store.GetAsync(userId, ct);
        if (existing is null) return null;

        await store.RemoveAsync(userId, existing.GuildId, ct);
        var left = existing with { ChannelId = null };
        await realtime.VoiceStateUpdatedAsync(existing.GuildId, left);
        return left;
    }
}