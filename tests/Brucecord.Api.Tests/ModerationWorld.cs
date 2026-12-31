using System.Collections.Concurrent;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Brucecord.Api.Realtime;
using System.Reflection;
using Brucecord.Application.Auth;
using Brucecord.Application.Guilds;
using Brucecord.Application.Voice;
using Brucecord.Domain;
using Brucecord.Infrastructure;
using Brucecord.Infrastructure.Voice;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http.Connections;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.SignalR.Client;
using Microsoft.AspNetCore.TestHost;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Options;
using Microsoft.Net.Http.Headers;
using Testcontainers.PostgreSql;
using Testcontainers.Redis;

namespace Brucecord.Api.Tests;

[CollectionDefinition("moderation")]
public class ModerationCollection : ICollectionFixture<ModerationWorld>;

/// <summary>The real API over real Postgres and Redis; only the voice server is a fake.</summary>
public class ModerationWorld : IAsyncLifetime
{
    private readonly PostgreSqlContainer _postgres = new PostgreSqlBuilder("postgres:17").Build();
    private readonly RedisContainer _redis = new RedisBuilder("redis:7").Build();
    public WebApplicationFactory<Program> Api { get; protected set; } = null!;
    public FakeVoiceServer Voice { get; } = new();
    public FlakyLiveStore Live { get; private set; } = null!;
    /// <summary>The real limits, five times faster.</summary>
    public static readonly VoiceMoveTimings Timings = new(new VoiceMoveTimings().Leave / 5, new VoiceMoveTimings().Arrive / 5, TimeSpan.FromMilliseconds(40));

    // Made once: a second server from the same factory (WithWebHostBuilder) runs the setup below again, and has to accept
    // the logins of the first. A developer's own appsettings.Local.json hides it when it doesn't.
    private readonly string _loginKey = Convert.ToBase64String(RandomNumberGenerator.GetBytes(48));
    private readonly string _voiceKey = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));

    public async Task InitializeAsync()
    {
        await Task.WhenAll(_postgres.StartAsync(), _redis.StartAsync());
        Api = new WebApplicationFactory<Program>().WithWebHostBuilder(b =>
        {
            b.UseSetting("Jwt:SigningKey", _loginKey);
            b.UseSetting("LiveKit:ApiKey", "test");
            b.UseSetting("LiveKit:ApiSecret", _voiceKey);
            b.UseSetting("ConnectionStrings:Postgres", _postgres.GetConnectionString());
            b.UseSetting("Redis:ConnectionString", _redis.GetConnectionString());
            Configure(b);
            b.ConfigureTestServices(s =>
            {
                s.RemoveAll<IVoiceRoomAdmin>();
                s.AddSingleton<IVoiceRoomAdmin>(Voice);
                s.RemoveAll<VoiceMoveTimings>();
                s.AddSingleton(Timings);
                s.RemoveAll<IRealtimeGateway>();
                s.AddSingleton(sp => FlakyGateway.Around(ActivatorUtilities.CreateInstance<SignalRRealtimeGateway>(sp)));
                s.RemoveAll<IVoiceLiveStore>();
                s.AddSingleton<IVoiceLiveStore>(sp => Live = new FlakyLiveStore(ActivatorUtilities.CreateInstance<RedisVoiceLiveStore>(sp)));
                // The periodic sweep is called by the tests that need it.
                foreach (var d in s.Where(d => d.ServiceType == typeof(IHostedService)
                                               && d.ImplementationType?.Assembly == typeof(Program).Assembly).ToList())
                    s.Remove(d);
            });
        });
        await Db(db => db.Database.MigrateAsync());
        Api.Services.GetRequiredService<IVoiceLiveStore>(); // sets Live
    }

    protected virtual void Configure(IWebHostBuilder b) { }

    public virtual async Task DisposeAsync()
    {
        await Api.DisposeAsync();
        await Task.WhenAll(_postgres.DisposeAsync().AsTask(), _redis.DisposeAsync().AsTask());
    }

    public async Task<T> Read<T>(Func<BrucecordDbContext, Task<T>> use)
    {
        using var scope = Api.Services.CreateScope();
        return await use(scope.ServiceProvider.GetRequiredService<BrucecordDbContext>());
    }

    public async Task Db(Func<BrucecordDbContext, Task> use)
    {
        using var scope = Api.Services.CreateScope();
        await use(scope.ServiceProvider.GetRequiredService<BrucecordDbContext>());
    }

    public async Task<User> NewUser()
    {
        var name = "u" + Guid.NewGuid().ToString("N")[..12];
        var user = new User { Username = name, Email = $"{name}@example.com", PasswordHash = "x" };
        await Db(async db => { db.Users.Add(user); await db.SaveChangesAsync(); });
        return user;
    }

    /// <summary>A server with an owner, a voice channel and one member per given role.</summary>
    public async Task<TestGuild> NewGuild(params GuildRole[] roles)
    {
        var owner = await NewUser();
        var res = await Client(owner).PostAsJsonAsync("/api/guilds", new { name = "Test guild" });
        var id = (await Json(res)).GetProperty("id").GetGuid();
        var channel = await Read(db => db.Channels.SingleAsync(c => c.GuildId == id && c.Type == ChannelType.Voice));
        var members = new List<User>();
        foreach (var role in roles) members.Add(await Join(id, role));
        return new TestGuild(id, channel.Id, owner, members);
    }

    public async Task<User> Join(Guid guildId, GuildRole role = GuildRole.Member, User? user = null)
    {
        user ??= await NewUser();
        await Db(async db =>
        {
            db.GuildMembers.Add(new GuildMember { GuildId = guildId, UserId = user.Id, Role = role });
            await db.SaveChangesAsync();
        });
        return user;
    }

    public HttpClient Client(User user)
    {
        var client = Api.CreateClient();
        client.DefaultRequestHeaders.TryAddWithoutValidation(HeaderNames.Authorization, $"Bearer {Jwt(user)}");
        return client;
    }

    private string Jwt(User user)
    {
        using var scope = Api.Services.CreateScope();
        return scope.ServiceProvider.GetRequiredService<IAccessTokenProvider>().Create(user).Token;
    }

    /// <summary>An open gateway connection that records every event.</summary>
    public async Task<TestGateway> Gateway(User user)
    {
        var hub = new HubConnectionBuilder().WithUrl("http://localhost/hubs/gateway", o =>
        {
            o.HttpMessageHandlerFactory = _ => Api.Server.CreateHandler();
            o.Transports = HttpTransportType.LongPolling;
            o.AccessTokenProvider = () => Task.FromResult<string?>(Jwt(user));
        }).Build();
        var gateway = new TestGateway(hub);
        await hub.StartAsync();
        await gateway.Expect("ready");
        return gateway;
    }

    public Task<HttpResponseMessage> Patch(User actor, TestGuild g, User target, object body, string? reason = null)
    {
        var req = new HttpRequestMessage(HttpMethod.Patch, $"/api/guilds/{g.Id}/members/{target.Id}") { Content = JsonContent.Create(body) };
        if (reason is not null) req.Headers.Add("X-Audit-Reason", Uri.EscapeDataString(reason));
        return Client(actor).SendAsync(req);
    }

    public Task<HttpResponseMessage> Disconnect(User actor, TestGuild g, User target) =>
        Client(actor).PostAsync($"/api/guilds/{g.Id}/members/{target.Id}/voice/disconnect", null);

    public Task<HttpResponseMessage> Move(User actor, TestGuild g, User target, Guid from, Guid to) =>
        Client(actor).PostAsJsonAsync($"/api/guilds/{g.Id}/members/{target.Id}/voice/move", new { fromChannelId = from, toChannelId = to });

    public Task<HttpResponseMessage> RoomMute(User actor, TestGuild g, User target, Guid? channel = null, bool on = true) =>
        Client(actor).PutAsJsonAsync($"/api/guilds/{g.Id}/channels/{channel ?? g.VoiceChannelId}/members/{target.Id}/room-mute", new { muted = on });

    public Task<HttpResponseMessage> Kick(User actor, TestGuild g, User target) =>
        Client(actor).DeleteAsync($"/api/guilds/{g.Id}/members/{target.Id}");

    public async Task<List<JsonElement>> Audit(User actor, TestGuild g, string query = "") =>
        [.. (await Json(await Client(actor).GetAsync($"/api/guilds/{g.Id}/audit-log{query}"))).EnumerateArray()];

    public static async Task<JsonElement> Json(HttpResponseMessage res)
    {
        var text = await res.Content.ReadAsStringAsync();
        Assert.True(res.IsSuccessStatusCode, $"{(int)res.StatusCode} {text}");
        return JsonDocument.Parse(text).RootElement;
    }

    // ---- voice ----

    /// <summary>Connects to the fake voice server with these grants, and delivers its webhook.</summary>
    public async Task<string> Connect(User user, Guid channelId, VoiceGrants? grants = null, bool webhook = true, bool joinOnly = false)
    {
        var sid = "PA_" + Guid.NewGuid().ToString("N")[..8];
        Voice.Calls[(channelId, user.Id)] = new LiveParticipant(user.Id, sid, grants ?? new VoiceGrants(true, true), JoinOnly: joinOnly);
        if (webhook) await Webhook("participant_joined", channelId, user, sid);
        return sid;
    }

    /// <summary>What a token minted right now would let this person do.</summary>
    public async Task<VoiceGrants> NewTokenGrants(User user, Guid channelId)
    {
        var res = await Json(await Client(user).PostAsync($"/api/voice/{channelId}/token", null));
        var part = res.GetProperty("token").GetString()!.Split('.')[1].Replace('-', '+').Replace('_', '/');
        var json = Encoding.UTF8.GetString(Convert.FromBase64String(part.PadRight((part.Length + 3) / 4 * 4, '=')));
        var video = JsonDocument.Parse(json).RootElement.GetProperty("video");
        return new VoiceGrants(video.GetProperty("canPublish").GetBoolean(), video.GetProperty("canSubscribe").GetBoolean());
    }

    public async Task Sweep()
    {
        using var scope = Api.Services.CreateScope();
        await VoiceMaintenance.SweepAsync(scope.ServiceProvider, default);
    }

    public async Task<Guid> NewChannel(TestGuild g, string type = "voice") =>
        (await Json(await Client(g.Owner).PostAsJsonAsync($"/api/guilds/{g.Id}/channels",
            new { name = "c" + Guid.NewGuid().ToString("N")[..6], type }))).GetProperty("id").GetGuid();

    /// <summary>Leaves the fake voice server, and delivers its webhook unless it got lost.</summary>
    public async Task Drop(User user, Guid channelId, bool webhook = true)
    {
        Voice.Calls.TryRemove((channelId, user.Id), out var was);
        if (webhook) await Webhook("participant_left", channelId, user, was!.Sid);
    }

    /// <summary>What the client itself reports over the gateway.</summary>
    public async Task ReportVoiceState(User user, Guid? channelId)
    {
        using var scope = Api.Services.CreateScope();
        await scope.ServiceProvider.GetRequiredService<VoiceStateService>()
            .UpdateAsync(user.Id, "test", channelId, false, false, false, false);
    }

    public Task<VoiceStateDto?> VoiceState(User user) =>
        Api.Services.GetRequiredService<IVoiceStateStore>().GetAsync(user.Id);

    public async Task Webhook(string name, Guid channelId, User user, string sid)
    {
        var body = JsonSerializer.Serialize(new
        {
            @event = name,
            room = new { name = channelId.ToString() },
            participant = new { identity = user.Id.ToString(), sid },
        });
        var key = Api.Services.GetRequiredService<IOptions<LiveKitOptions>>().Value;
        var unsigned = B64(JsonSerializer.SerializeToUtf8Bytes(new { alg = "HS256" })) + "." + B64(JsonSerializer.SerializeToUtf8Bytes(new
        {
            iss = key.ApiKey,
            exp = DateTimeOffset.UtcNow.ToUnixTimeSeconds() + 60,
            sha256 = Convert.ToBase64String(SHA256.HashData(Encoding.UTF8.GetBytes(body))),
        }));
        var signed = unsigned + "." + B64(HMACSHA256.HashData(Encoding.UTF8.GetBytes(key.ApiSecret), Encoding.UTF8.GetBytes(unsigned)));
        var req = new HttpRequestMessage(HttpMethod.Post, "/api/webhooks/livekit") { Content = new StringContent(body) };
        req.Headers.TryAddWithoutValidation(HeaderNames.Authorization, signed);
        Assert.Equal(200, (int)(await Api.CreateClient().SendAsync(req)).StatusCode);

        static string B64(byte[] b) => Convert.ToBase64String(b).TrimEnd('=').Replace('+', '-').Replace('/', '_');
    }
}

public record TestGuild(Guid Id, Guid VoiceChannelId, User Owner, List<User> Members);

public sealed class TestGateway : IAsyncDisposable
{
    private static readonly string[] Names =
    [
        "ready", "guild.created", "guild.updated", "guild.deleted", "guild.joined", "guild.member.added",
        "guild.member.updated", "guild.member.removed", "channel.created", "channel.updated",
        "channel.deleted", "voice.state.updated", "voice.disconnected", "voice.moved", "audit.entry.created",
        "lockin.updated", "lockin.invited", "presence.updated", "user.status.updated", "call.ringing", "call.ring.ended", "call.declined",
        "message.created", "message.updated", "message.deleted", "conversation.reset", "conversation.updated", "conversation.removed",
    ];

    private readonly HubConnection _hub;
    public ConcurrentQueue<(string Name, JsonElement Payload)> Events { get; } = new();

    public TestGateway(HubConnection hub)
    {
        _hub = hub;
        foreach (var name in Names) hub.On<JsonElement>(name, p => Events.Enqueue((name, p)));
    }

    public async Task<JsonElement> Expect(string name)
    {
        for (var i = 0; i < 100; i++)
        {
            foreach (var e in Events) if (e.Name == name) return e.Payload;
            await Task.Delay(50);
        }
        throw new Xunit.Sdk.XunitException($"no {name}; got {string.Join(", ", Events.Select(e => e.Name))}");
    }

    public Task Tell(string method, params object?[] args) => _hub.InvokeCoreAsync(method, args);

    public ValueTask DisposeAsync() => _hub.DisposeAsync();
}

/// <summary>The real gateway, whose announcements of audit entries can be made to fail.</summary>
public class FlakyGateway : DispatchProxy
{
    public static bool FailAudit { get; set; }
    private IRealtimeGateway _real = null!;

    public static IRealtimeGateway Around(IRealtimeGateway real)
    {
        var proxy = Create<IRealtimeGateway, FlakyGateway>();
        ((FlakyGateway)(object)proxy)._real = real;
        return proxy;
    }

    protected override object? Invoke(MethodInfo? method, object?[]? args) =>
        FailAudit && method!.Name == nameof(IRealtimeGateway.AuditEntryCreatedAsync)
            ? Task.FromException(new InvalidOperationException("test"))
            : method!.Invoke(_real, args);
}

/// <summary>The real Redis store, whose removals can be made to fail.</summary>
public class FlakyLiveStore(IVoiceLiveStore real) : IVoiceLiveStore
{
    /// <summary>How many of the next removals fail.</summary>
    public int FailRemovals { get; set; }

    public Task SetAsync(Guid userId, LiveLocation location, CancellationToken ct = default) => real.SetAsync(userId, location, ct);
    public Task<LiveLocation?> GetAsync(Guid userId, CancellationToken ct = default) => real.GetAsync(userId, ct);

    public Task RemoveAsync(Guid userId, CancellationToken ct = default)
    {
        if (FailRemovals <= 0) return real.RemoveAsync(userId, ct);
        FailRemovals--;
        throw new StackExchange.Redis.RedisConnectionException(StackExchange.Redis.ConnectionFailureType.SocketFailure, "test");
    }
}

/// <summary>Behaves like LiveKit's room service, and can be unreachable or slow.</summary>
public class FakeVoiceServer : IVoiceRoomAdmin
{
    public ConcurrentDictionary<(Guid Channel, Guid User), LiveParticipant> Calls { get; } = new();
    public bool Down { get; set; }
    /// <summary>Changes in this room fail; everything else works.</summary>
    public Guid? FailIn { get; set; }

    /// <summary>When set, the next SetPermissions waits here before taking effect.</summary>
    public TaskCompletionSource? HoldNext { get; set; }
    public TaskCompletionSource Held { get; private set; } = new();

    public VoiceGrants? GrantsOf(User user) => Calls.Values.SingleOrDefault(p => p.UserId == user.Id)?.Grants;

    private void Reach(Guid? changing = null)
    {
        if (Down || (changing is not null && changing == FailIn)) throw new VoiceServerUnavailableException("down");
    }

    public Task<List<Guid>> ListRoomsAsync(CancellationToken ct = default)
    {
        Reach();
        return Task.FromResult(Calls.Keys.Select(k => k.Channel).Distinct().ToList());
    }

    public Task<List<LiveParticipant>> ListAsync(Guid channelId, CancellationToken ct = default)
    {
        Reach();
        return Task.FromResult(Calls.Where(c => c.Key.Channel == channelId).Select(c => c.Value).ToList());
    }

    public async Task SetPermissionsAsync(Guid channelId, Guid userId, VoiceGrants grants, CancellationToken ct = default)
    {
        Reach(channelId);
        if (HoldNext is { } hold)
        {
            HoldNext = null;
            Held.TrySetResult();
            await hold.Task;
        }
        if (Calls.TryGetValue((channelId, userId), out var p)) Calls[(channelId, userId)] = p with { Grants = grants };
    }

    public Task RemoveAsync(Guid channelId, Guid userId, CancellationToken ct = default)
    {
        Reach(channelId);
        Calls.TryRemove((channelId, userId), out _);
        return Task.CompletedTask;
    }

    public void Reset()
    {
        Calls.Clear();
        Down = false;
        FailIn = null;
        HoldNext = null;
        Held = new TaskCompletionSource();
    }
}
