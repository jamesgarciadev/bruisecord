using Brucecord.Application.Common;
using Brucecord.Application.Guilds;
using Brucecord.Application.Pairing;
using Brucecord.Application.Voice;
using Brucecord.Domain;

namespace Brucecord.Infrastructure.Tests;

/// <summary>
/// Unit tests for <see cref="VoiceService.MintTokenAsync"/> — the token-issuance path that
/// authorizes a guild member to join a voice channel (bible §6.3). These are the CI-enforced
/// unit tests for the token contract (room = voice-channel id, identity = user id, and the
/// LivekitUrl passthrough where null means "use the same-origin /livekit proxy"); the live e2e
/// token probes are transient, so this is the durable coverage.
///
/// Reuses the shared voice fakes (FakeGuildsRepository, RecordingRealtimeGateway,
/// FakePresenceStore) defined in VoiceStateServiceTests.cs — same namespace/assembly.
/// </summary>
public class VoiceServiceTests
{
    private static readonly Guid GuildId = Guid.NewGuid();
    private static readonly Guid ChannelId = Guid.NewGuid();
    private static readonly Guid UserId = Guid.NewGuid();

    private static Channel VoiceChannel() => new()
    {
        Id = ChannelId,
        GuildId = GuildId,
        Type = ChannelType.Voice,
        Name = "General",
    };

    private static Channel TextChannel() => new()
    {
        Id = ChannelId,
        GuildId = GuildId,
        Type = ChannelType.Text,
        Name = "general",
    };

    private static GuildMember Member() => new()
    {
        GuildId = GuildId,
        UserId = UserId,
        Role = GuildRole.Member,
    };

    private static (VoiceService Svc, FakeVoiceTokenProvider Tokens) BuildVoice(Channel? channel, GuildMember? member)
    {
        var repo = new FakeGuildsRepository { Channel = channel, Member = member };
        var tokens = new FakeVoiceTokenProvider();
        // No CallService: a server's channel must not need it. Conversations are in CallRingTests.
        var svc = new VoiceService(new RoomDoor(new FakeRoomAccess(repo), repo), tokens, new CurrentDevice(), calls: null!);
        return (svc, tokens);
    }

    [Fact]
    public async Task MintToken_HappyPath_ReturnsDto_AndScopesRoomToChannel_IdentityToUser()
    {
        var (svc, tokens) = BuildVoice(VoiceChannel(), Member());

        var result = await svc.MintTokenAsync(UserId, ChannelId);

        Assert.Equal("fake-jwt-token", result.Token);
        Assert.Equal("https://livekit.example", result.LivekitUrl);
        // §6.3 token contract: room = voice-channel id, identity = user id.
        Assert.Equal(ChannelId.ToString(), tokens.LastRoomId);
        Assert.Equal(UserId.ToString(), tokens.LastIdentity);
    }

    /// <summary>An empty voice channel is there to be joined, so there is nothing to refuse.</summary>
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task MintToken_ServerChannel_IgnoresJoinOnly(bool joinOnly)
    {
        var (svc, tokens) = BuildVoice(VoiceChannel(), Member());

        Assert.Equal("fake-jwt-token", (await svc.MintTokenAsync(UserId, ChannelId, joinOnly)).Token);
        Assert.False(tokens.LastJoinOnly);
    }

    [Fact]
    public async Task MintToken_NullLivekitUrl_PassesThrough_ForSameOriginProxyFallback()
    {
        var (svc, tokens) = BuildVoice(VoiceChannel(), Member());
        tokens.Result = new VoiceTokenResult("jwt-x", null); // null URL → client uses the same-origin /livekit proxy

        var result = await svc.MintTokenAsync(UserId, ChannelId);

        Assert.Null(result.LivekitUrl);
        Assert.Equal("jwt-x", result.Token);
    }

    [Fact]
    public async Task MintToken_ChannelNotFound_Throws404()
    {
        var (svc, _) = BuildVoice(channel: null, Member());

        var ex = await Assert.ThrowsAsync<AppException>(() => svc.MintTokenAsync(UserId, ChannelId));
        Assert.Equal(404, ex.StatusCode);
    }

    [Fact]
    public async Task MintToken_NotAVoiceChannel_Throws400()
    {
        var (svc, _) = BuildVoice(TextChannel(), Member());

        var ex = await Assert.ThrowsAsync<AppException>(() => svc.MintTokenAsync(UserId, ChannelId));
        Assert.Equal(400, ex.StatusCode);
    }

    [Fact]
    public async Task MintToken_NotAMember_Throws403()
    {
        var (svc, _) = BuildVoice(VoiceChannel(), member: null);

        var ex = await Assert.ThrowsAsync<AppException>(() => svc.MintTokenAsync(UserId, ChannelId));
        Assert.Equal(403, ex.StatusCode);
    }
}

/// <summary>Records the roomId/identity handed to <see cref="IVoiceTokenProvider.Mint"/> and returns a configurable result.</summary>
public class FakeVoiceTokenProvider : IVoiceTokenProvider
{
    public string? LastRoomId;
    public string? LastIdentity;
    public bool? LastJoinOnly;
    public VoiceTokenResult Result = new("fake-jwt-token", "https://livekit.example");

    public VoiceTokenResult Mint(string roomId, string identity, VoiceGrants grants, Guid? deviceId = null, bool joinOnly = false)
    {
        LastJoinOnly = joinOnly;
        LastRoomId = roomId;
        LastIdentity = identity;
        return Result;
    }
}