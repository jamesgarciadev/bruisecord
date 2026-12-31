using Brucecord.Application.Common;
using Brucecord.Application.Pairing;

namespace Brucecord.Application.Voice;

/// <summary>
/// Phase 2 voice core (bible §6.3): authorizes a guild member to join a voice channel and mints
/// their LiveKit token. Unlike the legacy flat-room registry (reference/legacy-voice), tokens here
/// are scoped to a guild voice channel and authorized by guild membership — not a shared room name.
/// </summary>
public class VoiceService(RoomDoor door, IVoiceTokenProvider tokens, CurrentDevice current)
{
    /// <summary>
    /// Mints a LiveKit token for <paramref name="userId"/> to join voice channel <paramref name="channelId"/>.
    /// Throws <see cref="AppException"/> 404 (no channel), 400 (not a voice channel), 403 (not a member).
    /// </summary>
    public async Task<VoiceTokenDto> MintTokenAsync(Guid userId, Guid channelId, CancellationToken ct = default)
    {
        var access = await door.RequireAsync(channelId, userId, ct);
        var result = tokens.Mint(roomId: channelId.ToString(), identity: userId.ToString(), access.Grants, current.Device?.Id);
        return new VoiceTokenDto(result.LivekitUrl, result.Token);
    }
}

/// <summary>Response for POST /api/voice/{channelId}/token (bible §6.3): { livekitUrl, token }.</summary>
public record VoiceTokenDto(string? LivekitUrl, string Token);