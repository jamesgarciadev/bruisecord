using Brucecord.Application.Common;
using Brucecord.Application.Guilds;
using Brucecord.Application.Pairing;
using Brucecord.Domain;

namespace Brucecord.Application.Voice;

/// <summary>
/// Phase 2 voice core (bible §6.3): authorizes a guild member to join a voice channel and mints
/// their LiveKit token. Unlike the legacy flat-room registry (reference/legacy-voice), tokens here
/// are scoped to a guild voice channel and authorized by guild membership — not a shared room name.
/// </summary>
public class VoiceService(IGuildsRepository repo, GuildService guilds, IVoiceTokenProvider tokens, CurrentDevice current)
{
    /// <summary>
    /// Mints a LiveKit token for <paramref name="userId"/> to join voice channel <paramref name="channelId"/>.
    /// Throws <see cref="AppException"/> 404 (no channel), 400 (not a voice channel), 403 (not a member).
    /// </summary>
    public async Task<VoiceTokenDto> MintTokenAsync(Guid userId, Guid channelId, CancellationToken ct = default)
    {
        var channel = await repo.FindChannelAsync(channelId, ct)
            ?? throw new AppException(404, "Channel not found.");

        if (channel.Type != ChannelType.Voice)
            throw new AppException(400, "That channel is not a voice channel.");

        var member = await guilds.RequireMembershipAsync(userId, channel.GuildId, ct)
            ?? throw new AppException(403, "You are not a member of this guild.");
        if (member.User?.DisabledAt is not null) // their access token can outlive the account by 15 minutes
            throw new AppException(403, "This account is disabled.");

        var result = tokens.Mint(roomId: channelId.ToString(), identity: userId.ToString(),
            VoiceGrants.For(member.IsServerMuted, member.IsServerDeafened, await repo.IsRoomMutedAsync(channelId, userId, ct)), current.Device?.Id);
        return new VoiceTokenDto(result.LivekitUrl, result.Token);
    }
}

/// <summary>Response for POST /api/voice/{channelId}/token (bible §6.3): { livekitUrl, token }.</summary>
public record VoiceTokenDto(string? LivekitUrl, string Token);