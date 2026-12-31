using System.Net.WebSockets;
using System.Security.Cryptography;
using Brucecord.Application.Voice;
using Brucecord.Infrastructure;
using Brucecord.Infrastructure.Voice;
using DotNet.Testcontainers.Builders;
using DotNet.Testcontainers.Containers;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

namespace Brucecord.Api.Tests;

/// <summary>Our room admin calls against a real LiveKit, the version production runs. No media involved.</summary>
public class LiveKitRoomAdminTests : IAsyncLifetime
{
    private readonly LiveKitOptions _options = new()
    {
        ApiKey = "test",
        ApiSecret = Convert.ToHexString(RandomNumberGenerator.GetBytes(32)),
    };
    private IContainer _server = null!;
    private LiveKitRoomAdmin _admin = null!;

    public async Task InitializeAsync()
    {
        _server = new ContainerBuilder("livekit/livekit-server:v1.13.11")
            .WithEnvironment("LIVEKIT_KEYS", $"{_options.ApiKey}: {_options.ApiSecret}")
            .WithCommand("--bind", "0.0.0.0")
            .WithPortBinding(7880, assignRandomHostPort: true)
            .WithWaitStrategy(Wait.ForUnixContainer().UntilHttpRequestIsSucceeded(r => r.ForPort(7880)))
            .Build();
        await _server.StartAsync();
        _options.Url = $"ws://{_server.Hostname}:{_server.GetMappedPublicPort(7880)}";
        _admin = new LiveKitRoomAdmin(Options.Create(_options), new HttpClient(), NullLogger<LiveKitRoomAdmin>.Instance);
    }

    public Task DisposeAsync() => _server.DisposeAsync().AsTask();

    /// <summary>Joins as a client would, as far as signalling.</summary>
    private async Task<ClientWebSocket> Join(Guid room, Guid user, VoiceGrants grants, Guid? device = null, bool joinOnly = false)
    {
        var pass = new LiveKitTokenProvider(Options.Create(_options)).Mint(room.ToString(), user.ToString(), grants, device, joinOnly).Token;
        var ws = new ClientWebSocket();
        await ws.ConnectAsync(new Uri($"{_options.Url}/rtc?protocol=15&auto_subscribe=1&access_token={pass}"), default);
        for (var i = 0; i < 50 && (await _admin.ListAsync(room)).All(p => p.UserId != user); i++) await Task.Delay(100);
        return ws;
    }

    [Fact]
    public async Task Lists_restricts_restores_and_removes_someone()
    {
        var (room, user) = (Guid.NewGuid(), Guid.NewGuid());
        using var ws = await Join(room, user, new VoiceGrants(true, true));

        Assert.Contains(room, await _admin.ListRoomsAsync());
        var person = Assert.Single(await _admin.ListAsync(room));
        Assert.Equal(user, person.UserId);
        Assert.StartsWith("PA_", person.Sid);
        Assert.Equal(new VoiceGrants(true, true), person.Grants);

        foreach (var grants in new[] { new VoiceGrants(false, true), new VoiceGrants(false, false), new VoiceGrants(true, true) })
        {
            await _admin.SetPermissionsAsync(room, user, grants);
            Assert.Equal(grants, Assert.Single(await _admin.ListAsync(room)).Grants);
        }

        await _admin.RemoveAsync(room, user);
        Assert.Empty(await _admin.ListAsync(room));
    }

    /// <summary>Why moderation asks LiveKit where someone is, instead of remembering one place.</summary>
    [Fact]
    public async Task One_person_can_be_in_two_rooms_and_each_is_restricted_separately()
    {
        var (first, second, user) = (Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid());
        using var one = await Join(first, user, new VoiceGrants(true, true));
        using var two = await Join(second, user, new VoiceGrants(true, true));
        await _admin.SetPermissionsAsync(first, user, new VoiceGrants(false, true));
        Assert.Equal(new VoiceGrants(false, true), Assert.Single(await _admin.ListAsync(first)).Grants);
        Assert.Equal(new VoiceGrants(true, true), Assert.Single(await _admin.ListAsync(second)).Grants);
    }

    [Fact]
    public async Task A_restricted_pass_joins_restricted()
    {
        var (room, user) = (Guid.NewGuid(), Guid.NewGuid());
        using var ws = await Join(room, user, new VoiceGrants(false, false));
        Assert.Equal(new VoiceGrants(false, false), Assert.Single(await _admin.ListAsync(room)).Grants);
    }

    [Fact]
    public async Task The_device_travels_with_them_and_stays_known()
    {
        var (room, user, device) = (Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid());
        using var ws = await Join(room, user, new VoiceGrants(true, true), device);
        Assert.Equal(device, Assert.Single(await _admin.ListAsync(room)).DeviceId);
        await _admin.SetPermissionsAsync(room, user, new VoiceGrants(false, true));
        Assert.Equal(device, Assert.Single(await _admin.ListAsync(room)).DeviceId);
        using var other = await Join(room, Guid.NewGuid(), new VoiceGrants(true, true));
        Assert.Contains(await _admin.ListAsync(room), p => p.DeviceId is null);
        Assert.All(await _admin.ListAsync(room), p => Assert.InRange(p.PassAt!.Value, DateTime.UtcNow.AddMinutes(-1), DateTime.UtcNow.AddSeconds(5)));
    }

    [Fact]
    public async Task The_join_only_mark_travels_with_them_and_stays_known()
    {
        var (room, joiner, starter, device) = (Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid(), Guid.NewGuid());
        async Task<LiveParticipant> Seen(Guid user) => Assert.Single(await _admin.ListAsync(room), p => p.UserId == user);
        using var one = await Join(room, joiner, new VoiceGrants(true, true), device, joinOnly: true);
        using var two = await Join(room, starter, new VoiceGrants(true, true), device);
        var seen = await Seen(joiner);
        Assert.Equal((true, device), (seen.JoinOnly, seen.DeviceId));
        Assert.InRange(seen.PassAt!.Value, DateTime.UtcNow.AddMinutes(-1), DateTime.UtcNow.AddSeconds(5));
        Assert.False((await Seen(starter)).JoinOnly); // the two-part form, as before
        await _admin.SetPermissionsAsync(room, joiner, new VoiceGrants(false, true));
        Assert.True((await Seen(joiner)).JoinOnly);

        using var three = await Join(room, Guid.NewGuid(), new VoiceGrants(true, true), joinOnly: true);
        Assert.Contains(await _admin.ListAsync(room), p => p is { JoinOnly: true, DeviceId: null });
    }

    [Fact]
    public async Task Somebody_who_is_not_there_is_not_an_error()
    {
        var (room, user) = (Guid.NewGuid(), Guid.NewGuid());
        Assert.Empty(await _admin.ListAsync(room));
        await _admin.SetPermissionsAsync(room, user, new VoiceGrants(false, true));
        await _admin.RemoveAsync(room, user);

        using var ws = await Join(room, Guid.NewGuid(), new VoiceGrants(true, true));
        await _admin.SetPermissionsAsync(room, user, new VoiceGrants(false, true));
        await _admin.RemoveAsync(room, user);
    }

    [Fact]
    public async Task Wrong_keys_or_no_server_say_so()
    {
        LiveKitRoomAdmin With(string url, string secret) => new(Options.Create(new LiveKitOptions
        {
            Url = url, ApiKey = _options.ApiKey, ApiSecret = secret,
        }), new HttpClient(), NullLogger<LiveKitRoomAdmin>.Instance);

        await Assert.ThrowsAsync<VoiceServerUnavailableException>(() =>
            With(_options.Url, new string('x', 64)).ListRoomsAsync());
        await Assert.ThrowsAsync<VoiceServerUnavailableException>(() =>
            With("ws://127.0.0.1:1", _options.ApiSecret).RemoveAsync(Guid.NewGuid(), Guid.NewGuid()));
    }
}
