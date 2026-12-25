using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Brucecord.Application.Common;
using Brucecord.Infrastructure;
using Brucecord.Infrastructure.Voice;
using Microsoft.Extensions.Options;

namespace Brucecord.Infrastructure.Tests;

/// <summary>
/// Unit tests for the LiveKit webhook verifier (bible §6.3 cleanup fast path): HS256
/// signature, iss/exp claims, the sha256 body-checksum claim, and payload parsing — all in
/// isolation, with no running API or LiveKit server.
/// </summary>
public class LiveKitWebhookVerifierTests
{
    private const string ApiKey = "***";
    private const string ApiSecret = "***";
    private const string ChannelId = "3f2b8c1e-5a4d-4e6f-8c7b-9a0d1e2f3a4b";
    private const string UserId = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

    private static LiveKitWebhookVerifier Verifier(
        string apiKey = ApiKey, string apiSecret = ApiSecret) =>
        new(Options.Create(new LiveKitOptions { ApiKey = apiKey, ApiSecret = apiSecret }));

    private static string B64Url(string value) =>
        Convert.ToBase64String(Encoding.UTF8.GetBytes(value))
            .TrimEnd('=').Replace('+', '-').Replace('/', '_');

    private static string ParticipantLeftBody() =>
        JsonSerializer.Serialize(new
        {
            @event = "participant_left",
            id = "evt_1",
            createdAt = "1798210000",
            room = new { sid = "RM_1", name = ChannelId },
            participant = new { identity = UserId, sid = "PA_1" },
        });

    private static string MakeToken(
        string secret,
        string? iss = ApiKey,
        long? exp = null,
        string? sha256 = null,
        bool includeSha256 = true)
    {
        exp ??= DateTimeOffset.UtcNow.ToUnixTimeSeconds() + 60;
        var payload = new Dictionary<string, object?> { ["iss"] = iss, ["exp"] = exp };
        if (includeSha256) payload["sha256"] = sha256 ?? "";
        var header = B64Url("""{"alg":"HS256"}""");
        var payloadB64 = B64Url(JsonSerializer.Serialize(payload));
        var sig = Convert.ToBase64String(HMACSHA256.HashData(
                Encoding.UTF8.GetBytes(secret),
                Encoding.UTF8.GetBytes(header + "." + payloadB64)))
            .TrimEnd('=').Replace('+', '-').Replace('/', '_');
        return header + "." + payloadB64 + "." + sig;
    }

    private static string ValidToken(string body) =>
        MakeToken(ApiSecret, sha256: Convert.ToBase64String(SHA256.HashData(Encoding.UTF8.GetBytes(body))));

    [Fact]
    public void Verify_accepts_a_correctly_signed_webhook()
    {
        var body = ParticipantLeftBody();
        var evt = Verifier().Verify(body, ValidToken(body));

        Assert.Equal("participant_left", evt.Event);
        Assert.Equal(ChannelId, evt.RoomName);
        Assert.Equal(UserId, evt.ParticipantIdentity);
    }

    [Fact]
    public void Verify_strips_an_optional_Bearer_prefix()
    {
        var body = ParticipantLeftBody();
        var evt = Verifier().Verify(body, "Bearer " + ValidToken(body));

        Assert.Equal("participant_left", evt.Event);
    }

    [Fact]
    public void Verify_handles_events_without_room_or_participant()
    {
        var body = JsonSerializer.Serialize(new
        {
            @event = "room_finished",
            id = "evt_2",
            createdAt = "1798210000",
            room = new { sid = "RM_1", name = ChannelId },
        });
        var evt = Verifier().Verify(body, ValidToken(body));

        Assert.Equal("room_finished", evt.Event);
        Assert.Equal(ChannelId, evt.RoomName);
        Assert.Null(evt.ParticipantIdentity);
    }

    [Fact]
    public void Verify_rejects_a_bad_signature()
    {
        var body = ParticipantLeftBody();
        var token = ValidToken(body);
        var tampered = token[..^2] + (token[^1] == 'A' ? "BB" : "AA");

        var ex = Assert.Throws<AppException>(() => Verifier().Verify(body, tampered));
        Assert.Equal(401, ex.StatusCode);
    }

    [Fact]
    public void Verify_rejects_a_token_signed_with_the_wrong_secret()
    {
        var body = ParticipantLeftBody();
        var token = MakeToken("wrong-secret", sha256: Convert.ToBase64String(
            SHA256.HashData(Encoding.UTF8.GetBytes(body))));

        var ex = Assert.Throws<AppException>(() => Verifier().Verify(body, token));
        Assert.Equal(401, ex.StatusCode);
    }

    [Fact]
    public void Verify_rejects_a_tampered_body()
    {
        var body = ParticipantLeftBody();
        var tampered = body.Replace(UserId, "9z8y7x6w-5v4u-4t3s-2r1q-0p9o8n7m6l5k");

        var ex = Assert.Throws<AppException>(() => Verifier().Verify(tampered, ValidToken(body)));
        Assert.Equal(401, ex.StatusCode);
    }

    [Fact]
    public void Verify_rejects_an_expired_token()
    {
        var body = ParticipantLeftBody();
        var token = MakeToken(ApiSecret,
            exp: DateTimeOffset.UtcNow.ToUnixTimeSeconds() - 120,
            sha256: Convert.ToBase64String(SHA256.HashData(Encoding.UTF8.GetBytes(body))));

        var ex = Assert.Throws<AppException>(() => Verifier().Verify(body, token));
        Assert.Equal(401, ex.StatusCode);
    }

    [Fact]
    public void Verify_rejects_a_wrong_issuer()
    {
        var body = ParticipantLeftBody();
        var token = MakeToken(ApiSecret, iss: "some-other-key",
            sha256: Convert.ToBase64String(SHA256.HashData(Encoding.UTF8.GetBytes(body))));

        var ex = Assert.Throws<AppException>(() => Verifier().Verify(body, token));
        Assert.Equal(401, ex.StatusCode);
    }

    [Fact]
    public void Verify_rejects_a_missing_sha256_claim()
    {
        var body = ParticipantLeftBody();
        var token = MakeToken(ApiSecret, includeSha256: false);

        var ex = Assert.Throws<AppException>(() => Verifier().Verify(body, token));
        Assert.Equal(401, ex.StatusCode);
    }

    [Fact]
    public void Verify_rejects_a_missing_authorization_header()
    {
        var body = ParticipantLeftBody();

        var ex = Assert.Throws<AppException>(() => Verifier().Verify(body, null));
        Assert.Equal(401, ex.StatusCode);
    }

    [Fact]
    public void Verify_rejects_a_malformed_token()
    {
        var body = ParticipantLeftBody();

        var ex = Assert.Throws<AppException>(() => Verifier().Verify(body, "not.a.jwt.extra"));
        Assert.Equal(401, ex.StatusCode);

        var ex2 = Assert.Throws<AppException>(() => Verifier().Verify(body, "two.parts"));
        Assert.Equal(401, ex2.StatusCode);
    }

    [Fact]
    public void Verify_rejects_a_non_json_payload()
    {
        var body = "this is not json";
        var token = MakeToken(ApiSecret,
            sha256: Convert.ToBase64String(SHA256.HashData(Encoding.UTF8.GetBytes(body))));

        var ex = Assert.Throws<AppException>(() => Verifier().Verify(body, token));
        Assert.Equal(400, ex.StatusCode);
    }

    [Fact]
    public void Verify_throws_when_LiveKit_is_not_configured()
    {
        var body = ParticipantLeftBody();
        Assert.Throws<AppException>(() => Verifier(apiKey: "").Verify(body, ValidToken(body)));
        Assert.Throws<AppException>(() => Verifier(apiSecret: "").Verify(body, ValidToken(body)));
    }
}