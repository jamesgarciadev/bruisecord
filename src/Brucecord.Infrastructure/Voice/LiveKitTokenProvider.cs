using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Brucecord.Application.Common;
using Brucecord.Application.Voice;
using Microsoft.Extensions.Options;

namespace Brucecord.Infrastructure.Voice;

/// <summary>
/// Mints LiveKit access tokens as HS256 JWTs (bible §6.3, Phase 2 voice core).
///
/// Ported from the proven legacy signer (reference/legacy-voice/api/Program.cs). We hand-roll
/// HS256 rather than using the .NET LiveKit SDK on purpose: the SDK refuses API secrets shorter
/// than 256 bits, but LiveKit's built-in dev credentials (devkey/devsecret) are short. Hand-rolled
/// HS256 works against both the dev server and real production keys — LiveKit validates the
/// signature, not the key length. The grants here add canPublishData per the §6.3 contract.
/// </summary>
public class LiveKitTokenProvider(IOptions<LiveKitOptions> options) : IVoiceTokenProvider
{
    private readonly LiveKitOptions _liveKit = options.Value;

    public VoiceTokenResult Mint(string roomId, string identity)
    {
        if (string.IsNullOrWhiteSpace(_liveKit.ApiKey) || string.IsNullOrWhiteSpace(_liveKit.ApiSecret))
            throw new AppException(500, "LiveKit is not configured (set LiveKit:ApiKey and LiveKit:ApiSecret).");

        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();

        var header = B64Url(JsonSerializer.SerializeToUtf8Bytes(new { alg = "HS256" }));
        var payload = B64Url(JsonSerializer.SerializeToUtf8Bytes(new
        {
            iss = _liveKit.ApiKey,
            sub = identity,
            nbf = now,
            exp = now + 3600, // 1 hour, matching the legacy signer
            name = identity,
            video = new        // LiveKit grants (bible §6.3)
            {
                roomJoin = true,
                room = roomId,
                canPublish = true,
                canSubscribe = true,
                canPublishData = true,
            },
        }));

        var signingInput = header + "." + payload;
        var hmac = HMACSHA256.HashData(
            Encoding.UTF8.GetBytes(_liveKit.ApiSecret),
            Encoding.UTF8.GetBytes(signingInput));
        var token = signingInput + "." + B64Url(hmac);

        // Cloud/production sets PublicUrl (browser-facing); local dev leaves it empty so the
        // client falls back to the same-origin /livekit Vite proxy.
        var livekitUrl = string.IsNullOrWhiteSpace(_liveKit.PublicUrl) ? null : _liveKit.PublicUrl;
        return new VoiceTokenResult(token, livekitUrl);
    }

    private static string B64Url(byte[] bytes) =>
        Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');
}