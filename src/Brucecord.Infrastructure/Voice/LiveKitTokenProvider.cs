using Brucecord.Application.Voice;
using Microsoft.Extensions.Options;

namespace Brucecord.Infrastructure.Voice;

/// <summary>Mints the tokens clients join with (bible §6.3).</summary>
public class LiveKitTokenProvider(IOptions<LiveKitOptions> options) : IVoiceTokenProvider
{
    // LiveKit can't revoke a token, so it is only good for getting in. Once connected, LiveKit keeps the
    // client supplied with fresh ones that carry its current permissions.
    private static readonly TimeSpan Lifetime = TimeSpan.FromMinutes(2);

    private readonly LiveKitOptions _liveKit = options.Value;

    public VoiceTokenResult Mint(string roomId, string identity, VoiceGrants grants, Guid? deviceId = null, bool joinOnly = false)
    {
        var token = LiveKitJwt.Sign(_liveKit, identity, Lifetime, new
        {
            roomJoin = true,
            room = roomId,
            canPublish = grants.CanPublish,
            canSubscribe = grants.CanSubscribe,
            canPublishData = true,
        }, PassNote.Write(deviceId, joinOnly));

        // Cloud/production sets PublicUrl (browser-facing); local dev leaves it empty so the
        // client falls back to the same-origin /livekit Vite proxy.
        var livekitUrl = string.IsNullOrWhiteSpace(_liveKit.PublicUrl) ? null : _liveKit.PublicUrl;
        return new VoiceTokenResult(token, livekitUrl);
    }
}
