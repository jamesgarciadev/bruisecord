using Brucecord.Application.Voice;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Brucecord.Application.Common;
using Brucecord.Infrastructure;
using Brucecord.Infrastructure.Voice;
using Microsoft.Extensions.Options;

namespace Brucecord.Infrastructure.Tests;

/// <summary>
/// Unit tests for the Phase 2 LiveKit token signer (LiveKitTokenProvider, bible §6.3).
/// Verifies HS256 minting, the grant payload, signature correctness, and the
/// not-configured guard — all in isolation, with no running API or LiveKit server.
/// </summary>
public class LiveKitTokenProviderTests
{
    private const string ApiKey = "***";
    private const string ApiSecret = "***";

    private static LiveKitTokenProvider Provider(
        string apiKey = ApiKey, string apiSecret = ApiSecret, string publicUrl = "") =>
        new(Options.Create(new LiveKitOptions
        {
            Url = "http://localhost:7880",
            ApiKey = apiKey,
            ApiSecret = apiSecret,
            PublicUrl = publicUrl,
        }));

    private static string DecodeB64Url(string segment)
    {
        var s = segment.Replace('-', '+').Replace('_', '/');
        s += new string('=', (4 - s.Length % 4) % 4);
        return Encoding.UTF8.GetString(Convert.FromBase64String(s));
    }

    [Fact]
    public void Mint_returns_a_three_part_HS256_jwt()
    {
        var result = Provider().Mint("channel-1", "user-1", new VoiceGrants(true, true));

        var parts = result.Token.Split('.');
        Assert.Equal(3, parts.Length);

        var header = JsonSerializer.Deserialize<JsonElement>(DecodeB64Url(parts[0]));
        Assert.Equal("HS256", header.GetProperty("alg").GetString());
    }

    [Fact]
    public void Mint_payload_carries_identity_room_and_bible_6_3_grants()
    {
        var result = Provider().Mint("channel-1", "user-1", new VoiceGrants(true, true));
        var payload = JsonSerializer.Deserialize<JsonElement>(DecodeB64Url(result.Token.Split('.')[1]));

        Assert.Equal(ApiKey, payload.GetProperty("iss").GetString());
        Assert.Equal("user-1", payload.GetProperty("sub").GetString());
        Assert.Equal("user-1", payload.GetProperty("name").GetString());
        Assert.Equal(120, payload.GetProperty("exp").GetInt64() - payload.GetProperty("nbf").GetInt64());

        var video = payload.GetProperty("video");
        Assert.True(video.GetProperty("roomJoin").GetBoolean());
        Assert.Equal("channel-1", video.GetProperty("room").GetString());
        Assert.True(video.GetProperty("canPublish").GetBoolean());
        Assert.True(video.GetProperty("canSubscribe").GetBoolean());
        Assert.True(video.GetProperty("canPublishData").GetBoolean());
    }

    [Fact]
    public void Mint_signature_is_a_correct_HMACSHA256_over_the_header_and_payload()
    {
        var result = Provider().Mint("channel-1", "user-1", new VoiceGrants(true, true));
        var parts = result.Token.Split('.');

        var expected = Convert.ToBase64String(HMACSHA256.HashData(
                Encoding.UTF8.GetBytes(ApiSecret),
                Encoding.UTF8.GetBytes(parts[0] + "." + parts[1])))
            .TrimEnd('=').Replace('+', '-').Replace('/', '_');

        Assert.Equal(expected, parts[2]);
    }

    [Fact]
    public void Mint_throws_when_LiveKit_is_not_configured()
    {
        Assert.Throws<AppException>(() => Provider(apiKey: "").Mint("room", "user", new VoiceGrants(true, true)));
        Assert.Throws<AppException>(() => Provider(apiSecret: "").Mint("room", "user", new VoiceGrants(true, true)));
    }

    [Fact]
    public void Mint_returns_null_LivekitUrl_when_PublicUrl_is_unset()
    {
        Assert.Null(Provider(publicUrl: "").Mint("room", "user", new VoiceGrants(true, true)).LivekitUrl);
    }

    [Fact]
    public void Mint_returns_the_configured_PublicUrl_when_set()
    {
        var result = Provider(publicUrl: "https://voice.example.com").Mint("room", "user", new VoiceGrants(true, true));
        Assert.Equal("https://voice.example.com", result.LivekitUrl);
    }
}