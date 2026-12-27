using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Brucecord.Application.Common;
using Brucecord.Application.Voice;
using Microsoft.Extensions.Options;

namespace Brucecord.Infrastructure.Voice;

/// <summary>
/// Verifies LiveKit webhook requests (bible §6.3 cleanup fast path): the Authorization header
/// carries an HS256 JWT (iss = API key, exp required, 10 s clock tolerance) whose <c>sha256</c>
/// claim must equal the standard base64 of SHA-256(raw body), compared in constant time.
/// Hand-rolled HS256 to match <see cref="LiveKitTokenProvider"/> — the .NET SDKs refuse API
/// secrets shorter than 256 bits, but LiveKit's dev credentials (devkey/secret) are short.
/// </summary>
public class LiveKitWebhookVerifier(IOptions<LiveKitOptions> options) : IVoiceWebhookVerifier
{
    private const string BearerPrefix = "Bearer ";

    private readonly LiveKitOptions _liveKit = options.Value;

    public LiveKitWebhookEvent Verify(string rawBody, string? authorizationHeader)
    {
        if (string.IsNullOrWhiteSpace(_liveKit.ApiKey) || string.IsNullOrWhiteSpace(_liveKit.ApiSecret))
            throw new AppException(500, "LiveKit is not configured (set LiveKit:ApiKey and LiveKit:ApiSecret).");
        if (string.IsNullOrWhiteSpace(authorizationHeader))
            throw new AppException(401, "Missing Authorization header.");

        // LiveKit sends the bare JWT; proxies may add a Bearer prefix.
        var token = authorizationHeader.Trim();
        if (token.StartsWith(BearerPrefix, StringComparison.OrdinalIgnoreCase))
            token = token[BearerPrefix.Length..].Trim();

        var parts = token.Split('.');
        if (parts.Length != 3)
            throw new AppException(401, "Malformed webhook token.");

        // 1. HS256 signature over header.payload, constant-time (length-guarded).
        var signingInput = Encoding.UTF8.GetBytes(parts[0] + "." + parts[1]);
        var expected = HMACSHA256.HashData(Encoding.UTF8.GetBytes(_liveKit.ApiSecret), signingInput);
        var actual = B64UrlDecode(parts[2]);
        if (actual.Length != expected.Length || !CryptographicOperations.FixedTimeEquals(expected, actual))
            throw new AppException(401, "Webhook token signature is invalid.");

        // 2. Claims: iss = our API key; exp present and unexpired; nbf honoured if present.
        JsonElement claims;
        using (var claimsDoc = JsonDocument.Parse(B64UrlDecode(parts[1])))
            claims = claimsDoc.RootElement.Clone();

        if (claims.ValueKind != JsonValueKind.Object
            || !claims.TryGetProperty("iss", out var iss) || iss.GetString() != _liveKit.ApiKey)
            throw new AppException(401, "Webhook token issuer is invalid.");

        const long toleranceSeconds = 10;
        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        if (!claims.TryGetProperty("exp", out var exp) || exp.ValueKind != JsonValueKind.Number)
            throw new AppException(401, "Webhook token is missing exp.");
        if (exp.GetInt64() < now - toleranceSeconds)
            throw new AppException(401, "Webhook token is expired.");
        if (claims.TryGetProperty("nbf", out var nbf) && nbf.ValueKind == JsonValueKind.Number
            && nbf.GetInt64() > now + toleranceSeconds)
            throw new AppException(401, "Webhook token is not yet valid.");

        // 3. Body checksum: sha256 claim = standard base64 of SHA-256(raw body).
        if (!claims.TryGetProperty("sha256", out var sha) || sha.ValueKind != JsonValueKind.String)
            throw new AppException(401, "Webhook token is missing the sha256 claim.");
        var computed = Convert.ToBase64String(SHA256.HashData(Encoding.UTF8.GetBytes(rawBody)));
        if (!FixedTimeEqualsAscii(computed, sha.GetString()!))
            throw new AppException(401, "Webhook body checksum does not match.");

        // 4. Parse the event (LiveKit protojson: camelCase, zero fields omitted, int64s as strings).
        try
        {
            using var doc = JsonDocument.Parse(rawBody);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object
                || !root.TryGetProperty("event", out var ev) || ev.ValueKind != JsonValueKind.String)
                throw new AppException(400, "Webhook payload is missing the event field.");

            string? roomName = null;
            string? identity = null;
            string? sid = null;
            if (root.TryGetProperty("room", out var room) && room.ValueKind == JsonValueKind.Object
                && room.TryGetProperty("name", out var rn) && rn.ValueKind == JsonValueKind.String)
                roomName = rn.GetString();
            if (root.TryGetProperty("participant", out var p) && p.ValueKind == JsonValueKind.Object)
            {
                if (p.TryGetProperty("identity", out var id) && id.ValueKind == JsonValueKind.String) identity = id.GetString();
                if (p.TryGetProperty("sid", out var s) && s.ValueKind == JsonValueKind.String) sid = s.GetString();
            }

            return new LiveKitWebhookEvent(ev.GetString()!, roomName, identity, sid);
        }
        catch (JsonException)
        {
            throw new AppException(400, "Malformed webhook payload.");
        }
    }

    private static byte[] B64UrlDecode(string value) =>
        Convert.FromBase64String(value.Replace('-', '+').Replace('_', '/')
            + new string('=', (4 - value.Length % 4) % 4));

    private static bool FixedTimeEqualsAscii(string a, string b)
    {
        var ba = Encoding.UTF8.GetBytes(a);
        var bb = Encoding.UTF8.GetBytes(b);
        return ba.Length == bb.Length && CryptographicOperations.FixedTimeEquals(ba, bb);
    }
}