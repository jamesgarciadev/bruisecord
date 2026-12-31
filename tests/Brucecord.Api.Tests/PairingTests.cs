using System.Net;
using System.Net.Http.Json;
using System.Reflection;
using System.Text.Json;
using System.Text.RegularExpressions;
using Brucecord.Application.Auth;
using Brucecord.Application.Pairing;
using Brucecord.Application.Voice;
using Brucecord.Domain;
using Brucecord.Infrastructure.Auth;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.Routing;
using Microsoft.AspNetCore.SignalR.Client;
using Microsoft.AspNetCore.TestHost;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Microsoft.Net.Http.Headers;
using StackExchange.Redis;

namespace Brucecord.Api.Tests;

[CollectionDefinition("pairing")]
public class PairingCollection : ICollectionFixture<PairingWorld>;

/// <summary>A server that only lets known devices in.</summary>
public class PairingWorld : ModerationWorld
{
    protected override void Configure(IWebHostBuilder b)
    {
        b.ConfigureTestServices(s =>
        {
            // Not as a setting: starting with that checks the database, which has no tables yet here.
            s.Configure<PairingOptions>(o => o.Required = true);
            s.AddSingleton<IStartupFilter, Addresses>();
            s.RemoveAll<IDeviceRepository>();
            s.AddScoped(sp => HookedDevices.Around(ActivatorUtilities.CreateInstance<EfDeviceRepository>(sp)));
            s.RemoveAll<IAuthRepository>();
            s.AddScoped(sp => HookedAuth.Around(ActivatorUtilities.CreateInstance<EfAuthRepository>(sp)));
            s.RemoveAll<IPasswordHasher>();
            s.AddSingleton<IPasswordHasher, HookedHasher>();
        });
    }

    private class Addresses : IStartupFilter
    {
        public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
        {
            app.Use((ctx, go) =>
            {
                if (ctx.Request.Headers["Test-Address"].FirstOrDefault() is { } ip) ctx.Connection.RemoteIpAddress = IPAddress.Parse(ip);
                return go(ctx);
            });
            next(app);
        };
    }
}

/// <summary>The real repository, where something can happen right after a device was looked up.</summary>
public class HookedDevices : DispatchProxy
{
    public static Func<Device?, Task>? AfterFind { get; set; }
    private IDeviceRepository _real = null!;

    public static IDeviceRepository Around(IDeviceRepository real)
    {
        var proxy = Create<IDeviceRepository, HookedDevices>();
        ((HookedDevices)(object)proxy)._real = real;
        return proxy;
    }

    protected override object? Invoke(MethodInfo? method, object?[]? args)
    {
        var result = method!.Invoke(_real, args);
        return method.Name == nameof(IDeviceRepository.FindActiveAsync) && AfterFind is { } then ? Then((Task<Device?>)result!, then) : result;
    }

    private static async Task<Device?> Then(Task<Device?> found, Func<Device?, Task> then)
    {
        var device = await found;
        await then(device);
        return device;
    }
}

/// <summary>Something can happen once, right after a password was checked.</summary>
public class HookedHasher : IPasswordHasher
{
    public static Func<Task>? AfterVerify;
    private readonly Pbkdf2PasswordHasher _real = new();
    public string Hash(string password) => _real.Hash(password);

    public bool Verify(string password, string storedHash)
    {
        var ok = _real.Verify(password, storedHash);
        if (Interlocked.Exchange(ref AfterVerify, null) is { } then) Task.Run(then).GetAwaiter().GetResult();
        return ok;
    }
}

/// <summary>The same, right after an account was looked up by its ID: the last step before a refreshed login is made.</summary>
public class HookedAuth : DispatchProxy
{
    public static Func<Task>? AfterFindById;
    private IAuthRepository _real = null!;

    public static IAuthRepository Around(IAuthRepository real)
    {
        var proxy = Create<IAuthRepository, HookedAuth>();
        ((HookedAuth)(object)proxy)._real = real;
        return proxy;
    }

    protected override object? Invoke(MethodInfo? method, object?[]? args)
    {
        var result = method!.Invoke(_real, args);
        return method.Name == nameof(IAuthRepository.FindByIdAsync) && Interlocked.Exchange(ref AfterFindById, null) is { } then
            ? Then((Task<User?>)result!, then) : result;
    }

    private static async Task<User?> Then(Task<User?> found, Func<Task> then)
    {
        var user = await found;
        await then();
        return user;
    }
}

/// <summary>docs/phase5-clients-design.md, P1 to P3b, over the real API, Postgres and Redis.</summary>
[Collection("pairing")]
public class PairingTests(PairingWorld w) : IAsyncLifetime
{
    private const string Pass = "Correct-Horse-7";
    private readonly PairingGuard _guard = w.Api.Services.GetRequiredService<PairingGuard>();
    private static int _address;

    /// <summary>Every test starts with a server nobody owns.</summary>
    public async Task InitializeAsync()
    {
        await w.Db(db => db.Database.ExecuteSqlRawAsync("TRUNCATE \"Users\", \"Devices\" CASCADE"));
        var redis = w.Api.Services.GetRequiredService<IConnectionMultiplexer>();
        w.Voice.Reset();
        foreach (var key in redis.GetServers()[0].Keys(pattern: "pair:*")) await redis.GetDatabase().KeyDeleteAsync(key);
        _guard.Now = () => DateTime.UtcNow.AddDays(1); // forgets the wrong codes of the test before
        _guard.TryBegin("x", false)!.Right();
        _guard.Now = () => DateTime.UtcNow;
    }

    public Task DisposeAsync() => Task.CompletedTask;

    /// <summary>Someone with their own address and cookies.</summary>
    private HttpClient Visitor(string? address = null)
    {
        var c = w.Api.CreateClient(new WebApplicationFactoryClientOptions { BaseAddress = new Uri("https://localhost") });
        var n = Interlocked.Increment(ref _address);
        c.DefaultRequestHeaders.Add("Test-Address", address ?? $"198.51.{n / 250}.{n % 250 + 1}");
        return c;
    }

    private async Task<string> SetupCode()
    {
        using var scope = w.Api.Services.CreateScope();
        return await scope.ServiceProvider.GetRequiredService<PairingService>().CreateSetupCodeAsync();
    }

    /// <summary>The device cookie each visitor got.</summary>
    private readonly System.Collections.Concurrent.ConcurrentDictionary<HttpClient, string> _cookies = new();

    private async Task<HttpResponseMessage> Pair(HttpClient c, string code, string type = "windows")
    {
        var res = await c.PostAsJsonAsync("/api/pairing", new { code, name = "Test device", type });
        if (res.IsSuccessStatusCode && res.Headers.TryGetValues("Set-Cookie", out var set)) _cookies[c] = set.Single().Split(';')[0];
        return res;
    }

    private Guid DeviceOf(HttpClient c)
    {
        var hash = PairingService.Hash(_cookies[c].Split('=')[1]);
        return w.Read(db => db.Devices.Where(d => d.TokenHash == hash).Select(d => d.Id).SingleAsync()).Result;
    }

    private static async Task<HttpResponseMessage> Register(HttpClient c, string name)
    {
        var res = await c.PostAsJsonAsync("/api/auth/register", new
        {
            email = $"{name}@example.com", username = name, password = Pass, dateOfBirth = "1990-01-01", agreeTerms = true,
        });
        return await Use(c, res);
    }

    private static async Task<HttpResponseMessage> Login(HttpClient c, string name) =>
        await Use(c, await c.PostAsJsonAsync("/api/auth/login", new { identifier = name, password = Pass }));

    /// <summary>Later requests are made as this account.</summary>
    private static async Task<HttpResponseMessage> Use(HttpClient c, HttpResponseMessage res)
    {
        if (!res.IsSuccessStatusCode) return res;
        var jwt = (await res.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("accessToken").GetString();
        c.DefaultRequestHeaders.Remove(HeaderNames.Authorization);
        c.DefaultRequestHeaders.TryAddWithoutValidation(HeaderNames.Authorization, $"Bearer {jwt}");
        return res;
    }

    private static async Task Is(int status, Task<HttpResponseMessage> request)
    {
        var res = await request;
        Assert.True(status == (int)res.StatusCode, $"expected {status}, got {(int)res.StatusCode} {await res.Content.ReadAsStringAsync()}");
    }

    private static async Task<string?> Problem(HttpResponseMessage res) =>
        res.StatusCode == HttpStatusCode.Forbidden && (await res.Content.ReadFromJsonAsync<JsonElement>()).TryGetProperty("code", out var code) ? code.GetString() : null;

    private async Task<HttpClient> Owner()
    {
        var c = Visitor();
        await Is(204, Pair(c, await SetupCode()));
        await Is(200, Register(c, "olga"));
        return c;
    }

    private static async Task<string> Code(HttpClient admin) =>
        (await ModerationWorld.Json(await admin.PostAsync("/api/instance/pairing-code", null))).GetProperty("code").GetString()!;

    private async Task<HttpClient> Friend(HttpClient admin, string? name = null)
    {
        var c = Visitor();
        await Is(204, Pair(c, await Code(admin)));
        if (name is not null) await Is(200, Register(c, name));
        return c;
    }

    private Task<InstanceRole> Role(string name) => w.Read(db => db.Users.Where(u => u.Username == name).Select(u => u.InstanceRole).SingleAsync());

    // ---- P1 first run ----

    [Fact]
    public async Task P1_without_an_owner_nobody_gets_in_without_the_setup_code()
    {
        var c = Visitor();
        var status = await ModerationWorld.Json(await c.GetAsync("/api/pairing"));
        Assert.Equal((true, false, true), (status.GetProperty("required").GetBoolean(), status.GetProperty("paired").GetBoolean(), status.GetProperty("needsSetup").GetBoolean()));
        await Is(403, Pair(c, "123456"));
        await Is(403, Pair(c, "ABCDEFGHJKLMNPQR"));
        Assert.Equal("device_required", await Problem(await Register(c, "mallory")));
        Assert.Equal("device_required", await Problem(await Login(c, "mallory")));
    }

    [Fact]
    public async Task P1_the_setup_code_makes_one_owner_and_works_once()
    {
        var code = await SetupCode();
        var c = Visitor();
        await Is(204, Pair(c, string.Join('-', code.Chunk(4).Select(x => new string(x))).ToLowerInvariant())); // as printed, typed carelessly
        var me = await ModerationWorld.Json(await Register(c, "olga"));
        Assert.Equal("Owner", me.GetProperty("user").GetProperty("instanceRole").GetString());
        Assert.Equal(InstanceRole.Owner, await Role("olga"));
        Assert.False((await ModerationWorld.Json(await c.GetAsync("/api/pairing"))).GetProperty("needsSetup").GetBoolean());
        await Is(403, Pair(Visitor(), code));
        await Is(403, Register(c, "second")); // one account per code
    }

    [Fact]
    public async Task P1_two_people_using_the_setup_code_at_once_gives_one_device()
    {
        for (var i = 0; i < 5; i++)
        {
            var code = await SetupCode();
            var results = await Task.WhenAll(Enumerable.Range(0, 4).Select(_ => Pair(Visitor(), code)));
            Assert.Equal(1, results.Count(r => r.IsSuccessStatusCode));
        }
    }

    [Fact]
    public async Task P1_two_setup_devices_registering_at_once_give_one_owner()
    {
        for (var i = 0; i < 5; i++)
        {
            await InitializeAsync();
            var (a, b) = (Visitor(), Visitor());
            await Is(204, Pair(a, await SetupCode()));
            await Is(204, Pair(b, await SetupCode()));
            foreach (var res in await Task.WhenAll(Register(a, "ann"), Register(b, "bob"))) Assert.True(res.IsSuccessStatusCode); // the other is a member
            Assert.Equal(1, await w.Read(db => db.Users.CountAsync(u => u.InstanceRole == InstanceRole.Owner)));
        }
    }

    [Fact]
    public async Task P1_an_existing_account_can_become_owner_by_logging_in()
    {
        await w.Db(async db =>
        {
            db.Users.Add(new User { Username = "james", Email = "james@example.com", PasswordHash = new Pbkdf2PasswordHasher().Hash(Pass) });
            await db.SaveChangesAsync();
        });
        var c = Visitor();
        await Is(204, Pair(c, await SetupCode()));
        await Is(401, c.PostAsJsonAsync("/api/auth/login", new { identifier = "james", password = "Wrong-Horse-7" }));
        Assert.Equal(InstanceRole.Member, await Role("james"));
        await Is(200, Login(c, "james"));
        Assert.Equal(InstanceRole.Owner, await Role("james"));
    }

    [Fact]
    public async Task P1_a_browser_is_sent_to_the_app_and_does_not_use_up_the_code()
    {
        var code = await SetupCode();
        var c = Visitor();
        await Is(403, Pair(c, code, "browser"));
        await Is(204, Pair(c, code));
    }

    [Fact]
    public async Task P1_a_new_setup_code_replaces_the_old_one_and_expires()
    {
        var old = await SetupCode();
        var code = await SetupCode();
        await Is(403, Pair(Visitor(), old));
        var redis = w.Api.Services.GetRequiredService<IConnectionMultiplexer>().GetDatabase();
        Assert.InRange((await redis.KeyTimeToLiveAsync("pair:setup"))!.Value.TotalMinutes, 14, 15);
        Assert.DoesNotContain(code, (string)(await redis.StringGetAsync("pair:setup"))!);
    }

    [Fact]
    public async Task Recovery_removes_every_old_device_of_the_owner_but_not_the_one_doing_it()
    {
        var lost = await Owner();
        var second = await Friend(lost);
        await Is(200, Login(second, "olga"));
        var friend = await Friend(lost, "fred");
        var stolen = await Code(lost);

        var found = Visitor();
        await Is(204, Pair(found, await SetupCode()));
        await Is(200, Login(found, "olga"));
        await Is(200, found.GetAsync("/api/guilds"));
        Assert.Equal(InstanceRole.Owner, await Role("olga"));
        foreach (var old in new[] { lost, second })
        {
            Assert.Equal("device_required", await Problem(await old.GetAsync("/api/guilds")));
            Assert.Equal("device_required", await Problem(await old.PostAsync("/api/auth/refresh", null)));
        }
        await Is(403, Pair(Visitor(), stolen)); // a code made on the lost one is gone too
        await Is(200, friend.GetAsync("/api/guilds"));
        await Is(200, found.PostAsync("/api/auth/refresh", null));
        await Is(403, Register(found, "extra"));
    }

    [Fact]
    public async Task P1_a_setup_that_was_never_finished_runs_out()
    {
        var c = Visitor();
        await Is(204, Pair(c, await SetupCode()));
        var hash = new Pbkdf2PasswordHasher().Hash(Pass);
        await w.Db(async db =>
        {
            db.Users.Add(new User { Username = "james", Email = "james@example.com", PasswordHash = hash });
            await db.SaveChangesAsync();
            await db.Devices.ExecuteUpdateAsync(s => s.SetProperty(d => d.SetupUntil, DateTime.UtcNow.AddMinutes(-1)));
        });
        await Is(200, Login(c, "james"));
        Assert.Equal(InstanceRole.Member, await Role("james"));
    }

    [Fact]
    public async Task P2_a_household_can_use_many_right_codes_from_one_address()
    {
        var owner = await Owner();
        for (var i = 0; i < 7; i++) await Is(204, Pair(Visitor("203.0.113.50"), await Code(owner)));
    }

    [Fact]
    public async Task The_server_does_not_start_locked_with_accounts_inside_and_no_way_in()
    {
        async Task Start()
        {
            using var scope = w.Api.Services.CreateScope();
            await scope.ServiceProvider.GetRequiredService<PairingService>().CheckBeforeStartAsync();
        }
        await Start(); // a new, empty server
        await w.NewUser();
        await Assert.ThrowsAsync<InvalidOperationException>(Start);
        await SetupCode();
        await Start();
        await InitializeAsync();
        await Owner();
        await Start();
    }

    // ---- P2 codes ----

    [Fact]
    public async Task P2_a_code_works_once_also_at_the_same_moment()
    {
        var owner = await Owner();
        for (var i = 0; i < 5; i++)
        {
            var code = await Code(owner);
            Assert.Matches("^[0-9]{6}$", code);
            var results = await Task.WhenAll(Enumerable.Range(0, 4).Select(_ => Pair(Visitor(), code)));
            Assert.Equal(1, results.Count(r => r.IsSuccessStatusCode));
        }
    }

    [Fact]
    public async Task P2_the_admin_can_see_the_live_code_again_and_a_new_one_replaces_it()
    {
        var owner = await Owner();
        await Is(204, owner.GetAsync("/api/instance/pairing-code"));
        var made = await owner.PostAsync("/api/instance/pairing-code", null);
        Assert.Equal("no-store", made.Headers.CacheControl!.ToString());
        var code = (await ModerationWorld.Json(made)).GetProperty("code").GetString()!;
        var again = await ModerationWorld.Json(await owner.GetAsync("/api/instance/pairing-code"));
        Assert.Equal(code, again.GetProperty("code").GetString());
        Assert.InRange((again.GetProperty("expiresAt").GetDateTime() - DateTime.UtcNow).TotalSeconds, 150, 180);
        var redis = w.Api.Services.GetRequiredService<IConnectionMultiplexer>().GetDatabase();
        Assert.InRange((await redis.KeyTimeToLiveAsync($"pair:code:{code}"))!.Value.TotalSeconds, 150, 180);

        var next = await Code(owner);
        if (next != code) await Is(403, Pair(Visitor(), code));
        await Is(204, Pair(Visitor(), next));
        await Is(204, owner.GetAsync("/api/instance/pairing-code")); // used, so nothing to show
    }

    [Fact]
    public async Task P2_only_the_owner_and_admins_of_the_server_make_codes()
    {
        var owner = await Owner();
        var fred = await Friend(owner, "fred");
        await Is(201, fred.PostAsJsonAsync("/api/guilds", new { name = "Freds" }), 200); // owning a guild changes nothing
        await Is(403, fred.PostAsync("/api/instance/pairing-code", null));
        await Is(403, fred.GetAsync("/api/instance/pairing-code"));
        await SetRole("fred", InstanceRole.Admin);
        var code = await Code(fred);
        await SetRole("fred", InstanceRole.Member);
        await Is(403, Pair(Visitor(), code)); // made while he was admin
    }

    private Task SetRole(string name, InstanceRole role) =>
        w.Db(db => db.Users.Where(u => u.Username == name).ExecuteUpdateAsync(s => s.SetProperty(u => u.InstanceRole, role)));

    private static async Task Is(int status, Task<HttpResponseMessage> request, int or)
    {
        var got = (int)(await request).StatusCode;
        Assert.True(got == status || got == or, $"got {got}");
    }

    [Fact]
    public async Task P2_five_wrong_codes_stop_that_address_only_and_never_cancel_a_code()
    {
        var owner = await Owner();
        var code = await Code(owner);
        var wrong = code == "000000" ? "000001" : "000000";
        var stranger = Visitor("203.0.113.9");
        for (var i = 0; i < 5; i++) await Is(403, Pair(stranger, wrong));
        await Is(429, Pair(stranger, code));
        await Is(400, Pair(Visitor(), "12"));
        await Is(204, Pair(Visitor(), code));
        _guard.Now = () => DateTime.UtcNow.AddMinutes(11);
        await Is(403, Pair(stranger, wrong));
    }

    [Fact]
    public void P2_limits_in_total_and_at_the_same_moment()
    {
        var now = DateTime.UtcNow;
        var guard = new PairingGuard { Now = () => now };
        for (var i = 0; i < 100; i++) guard.TryBegin("friends", false)!.Right(); // right ones don't count
        for (var i = 0; i < 49; i++) Assert.NotNull(guard.TryBegin($"a{i}", false));
        now = now.AddMinutes(3.1);
        for (var i = 0; i < 50; i++) Assert.NotNull(guard.TryBegin($"b{i}", false)); // the first 49 are too old to add up
        Assert.Null(guard.TryBegin("anyone", false));
        Assert.NotNull(guard.TryBegin("installer", true)); // strangers can't keep the Owner out
        now = now.AddMinutes(2.9);
        Assert.Null(guard.TryBegin("anyone", false));
        now = now.AddMinutes(0.2);
        Assert.NotNull(guard.TryBegin("anyone", false));

        var results = new int[1];
        Parallel.For(0, 40, _ => { if (guard.TryBegin("burst", false) is not null) Interlocked.Increment(ref results[0]); });
        Assert.Equal(5, results[0]);
    }

    // ---- P3 the gate ----

    [Fact]
    public async Task P3_every_route_refuses_an_unknown_device()
    {
        var owner = await Owner();
        var jwt = owner.DefaultRequestHeaders.GetValues(HeaderNames.Authorization).Single(); // even with a good login
        var stranger = Visitor();
        stranger.DefaultRequestHeaders.TryAddWithoutValidation(HeaderNames.Authorization, jwt);
        var routes = w.Api.Services.GetServices<EndpointDataSource>().SelectMany(s => s.Endpoints).OfType<RouteEndpoint>()
            .SelectMany(e => (e.Metadata.GetMetadata<HttpMethodMetadata>()?.HttpMethods ?? ["GET"]).Select(m => (Method: m, Path: "/" + e.RoutePattern.RawText!.TrimStart('/'))))
            .Distinct().ToList();
        Assert.True(routes.Count > 40, $"only {routes.Count}");
        var open = new List<string>();
        foreach (var (method, path) in routes)
        {
            var url = Regex.Replace(path, @"\{[^}]*\}", Guid.NewGuid().ToString());
            var res = await stranger.SendAsync(new HttpRequestMessage(new HttpMethod(method), url));
            if (await Problem(res) != "device_required") open.Add($"{method} {path}");
        }
        Assert.Equal(["GET /api/pairing", "GET /health", "POST /api/pairing", "POST /api/webhooks/livekit"], open.Order());
        foreach (var trick in new[] { "/API/guilds", "/api//guilds", "/api/pairing/../guilds", "/api/pairing/x", "/Hubs/gateway" })
            Assert.False((await stranger.GetAsync(trick)).IsSuccessStatusCode, trick);
        Assert.Equal("device_required", await Problem(await stranger.GetAsync("/api/pairing/x")));
    }

    [Fact]
    public async Task P3_the_cookie_lets_in_and_is_protected()
    {
        var owner = await Owner();
        var c = Visitor();
        var res = await Pair(c, await Code(owner), "android");
        var cookie = Assert.Single(res.Headers.GetValues("Set-Cookie"));
        foreach (var part in new[] { "httponly", "secure", "samesite=strict", "path=/;" }) Assert.Contains(part, cookie + ";", StringComparison.OrdinalIgnoreCase);
        // Browsers refuse to let a neighbouring address set a cookie with this prefix, and refuse it with a domain.
        Assert.StartsWith("__Host-", cookie);
        Assert.DoesNotContain("domain=", cookie, StringComparison.OrdinalIgnoreCase);
        var raw = cookie.Split(';')[0].Split('=')[1];
        Assert.False(await w.Read(db => db.Devices.AnyAsync(d => d.TokenHash == raw)));
        Assert.True((await ModerationWorld.Json(await c.GetAsync("/api/pairing"))).GetProperty("paired").GetBoolean());
        await Is(401, c.GetAsync("/api/guilds")); // let in, but not logged in
        var forged = Visitor();
        forged.DefaultRequestHeaders.Add("Cookie", $"__Host-bruisecord.device={raw[..^1]}{(raw[^1] == 'A' ? 'B' : 'A')}");
        Assert.Equal("device_required", await Problem(await forged.GetAsync("/api/guilds")));
    }

    [Fact]
    public async Task P3_a_login_works_only_on_the_device_it_was_made_on()
    {
        var owner = await Owner();
        var fred = await Friend(owner, "fred");
        var login = (await Login(fred, "fred")).Headers.GetValues("Set-Cookie").Single(x => x.StartsWith("bruisecord.refresh")).Split(';')[0];
        var paired = (await Pair(Visitor(), await Code(owner))).Headers.GetValues("Set-Cookie").Single().Split(';')[0];
        var thief = w.Api.CreateClient(new WebApplicationFactoryClientOptions { BaseAddress = new Uri("https://localhost"), HandleCookies = false });
        thief.DefaultRequestHeaders.Add("Cookie", $"{login}; {paired}");
        await Is(401, thief.PostAsync("/api/auth/refresh", null));
        await Is(200, fred.PostAsync("/api/auth/refresh", null)); // and the real one isn't logged out by it
    }

    // ---- removing a device ----

    private static Task<HttpResponseMessage> Remove(HttpClient admin, Guid device) => admin.DeleteAsync($"/api/instance/devices/{device}");

    private async Task<HubConnection> Gateway(HttpClient c)
    {
        var jwt = c.DefaultRequestHeaders.GetValues(HeaderNames.Authorization).Single()["Bearer ".Length..];
        var hub = new HubConnectionBuilder().WithUrl("http://localhost/hubs/gateway", o =>
        {
            // As the apps do. Long polling would prove nothing: every poll passes the gate again.
            o.SkipNegotiation = true;
            o.Transports = Microsoft.AspNetCore.Http.Connections.HttpTransportType.WebSockets;
            o.WebSocketFactory = async (ctx, ct) =>
            {
                var ws = w.Api.Server.CreateWebSocketClient();
                ws.ConfigureRequest = r =>
                {
                    r.Headers.Cookie = _cookies[c];
                    r.Headers[HeaderNames.Authorization] = "Bearer " + jwt;
                };
                return await ws.ConnectAsync(ctx.Uri, ct);
            };
        }).Build();
        var ready = new TaskCompletionSource();
        hub.On<JsonElement>("ready", _ => ready.TrySetResult());
        hub.Closed += _ => { ready.TrySetException(new InvalidOperationException("closed")); return Task.CompletedTask; };
        await hub.StartAsync();
        await ready.Task.WaitAsync(TimeSpan.FromSeconds(5));
        return hub;
    }

    private static async Task Closes(HubConnection hub)
    {
        for (var i = 0; i < 100 && hub.State != HubConnectionState.Disconnected; i++) await Task.Delay(50);
        Assert.Equal(HubConnectionState.Disconnected, hub.State);
    }

    /// <summary>A guild with two voice channels, made by this account.</summary>
    private static async Task<(Guid One, Guid Two)> Rooms(HttpClient c)
    {
        var guild = (await ModerationWorld.Json(await c.PostAsJsonAsync("/api/guilds", new { name = "Rooms" }))).GetProperty("id").GetGuid();
        async Task<Guid> Room(string name) => (await ModerationWorld.Json(
            await c.PostAsJsonAsync($"/api/guilds/{guild}/channels", new { name, type = "voice" }))).GetProperty("id").GetGuid();
        return (await Room("one"), await Room("two"));
    }

    /// <summary>What the voice server would know about someone who joins with a pass made right now.</summary>
    private async Task<LiveParticipant> VoicePass(HttpClient c, Guid channel)
    {
        var pass = (await ModerationWorld.Json(await c.PostAsync($"/api/voice/{channel}/token", null))).GetProperty("token").GetString()!;
        var part = pass.Split('.')[1].Replace('-', '+').Replace('_', '/');
        var claims = JsonDocument.Parse(Convert.FromBase64String(part.PadRight((part.Length + 3) / 4 * 4, '='))).RootElement;
        return new LiveParticipant(claims.GetProperty("sub").GetGuid(), "PA_" + Guid.NewGuid().ToString("N")[..8], new VoiceGrants(true, true),
            Guid.TryParse(claims.GetProperty("metadata").GetString()!.Split('|')[0], out var device) ? device : null,
            DateTime.UnixEpoch.AddMilliseconds(long.Parse(claims.GetProperty("metadata").GetString()!.Split('|')[1])));
    }

    private async Task<(Guid, Guid)> Enter(LiveParticipant pass, Guid channel)
    {
        w.Voice.Calls[(channel, pass.UserId)] = pass;
        await w.Webhook("participant_joined", channel, await w.Read(db => db.Users.SingleAsync(u => u.Id == pass.UserId)), pass.Sid);
        return (channel, pass.UserId);
    }

    [Fact]
    public async Task P3_removing_a_device_cuts_everything_on_it_and_nothing_else()
    {
        var owner = await Owner();
        var phone = await Friend(owner, "fred");
        var laptop = await Friend(owner);
        await Is(200, Login(laptop, "fred"));
        var (one, two) = await Rooms(phone);
        await using var phoneLive = await Gateway(phone);
        await using var laptopLive = await Gateway(laptop);
        var phoneCall = await Enter(await VoicePass(phone, one), one);
        var laptopCall = await Enter(await VoicePass(laptop, two), two);
        Assert.True(w.Voice.Calls.ContainsKey(phoneCall) && w.Voice.Calls.ContainsKey(laptopCall));

        await Is(204, Remove(owner, DeviceOf(phone)));

        Assert.False(w.Voice.Calls.ContainsKey(phoneCall));
        await Closes(phoneLive);
        Assert.Equal("device_required", await Problem(await phone.GetAsync("/api/guilds")));
        Assert.Equal("device_required", await Problem(await phone.PostAsync("/api/auth/refresh", null)));
        Assert.True(w.Voice.Calls.ContainsKey(laptopCall));
        await Task.Delay(300);
        Assert.Equal(HubConnectionState.Connected, laptopLive.State);
        await Is(200, laptop.GetAsync("/api/guilds"));
        await Is(200, laptop.PostAsync("/api/auth/refresh", null));
        await Is(404, Remove(owner, DeviceOf(phone))); // already gone
        await Is(404, Remove(owner, Guid.NewGuid()));
    }

    [Fact]
    public async Task P3_a_device_removed_while_it_connects_does_not_stay_connected()
    {
        var owner = await Owner();
        var fred = await Friend(owner, "fred");
        var device = DeviceOf(fred);
        var seen = 0;
        HookedDevices.AfterFind = async found =>
        {
            // First the gate lets it in, then the gateway looks it up; remove it before that is registered.
            if (found?.Id == device && Interlocked.Increment(ref seen) == 2) await Is(204, Remove(owner, device));
        };
        try
        {
            HubConnection hub;
            try { hub = await Gateway(fred); }
            catch (InvalidOperationException) { return; } // closed before it was ready
            await using (hub) await Closes(hub);
        }
        finally
        {
            HookedDevices.AfterFind = null;
            Assert.Equal(2, seen);
        }
    }

    [Fact]
    public async Task P3_a_pass_from_a_removed_device_does_not_get_into_a_call()
    {
        var owner = await Owner();
        var fred = await Friend(owner, "fred");
        var (one, _) = await Rooms(fred);
        var pass = await VoicePass(fred, one); // good for two minutes at the voice server
        await Is(204, Remove(owner, DeviceOf(fred)));
        Assert.False(w.Voice.Calls.ContainsKey(await Enter(pass, one)));
        w.Voice.Calls[(one, pass.UserId)] = pass; // "joined" got lost
        await w.Sweep();
        Assert.False(w.Voice.Calls.ContainsKey((one, pass.UserId)));
        w.Voice.Calls[(one, pass.UserId)] = pass with { DeviceId = null }; // from before the requirement was on
        await w.Sweep();
        Assert.False(w.Voice.Calls.ContainsKey((one, pass.UserId)));
    }

    [Fact]
    public async Task P3_a_call_ends_later_if_the_voice_server_was_unreachable()
    {
        var owner = await Owner();
        var fred = await Friend(owner, "fred");
        var (one, _) = await Rooms(fred);
        var call = await Enter(await VoicePass(fred, one), one);
        w.Voice.Down = true;
        try { await Is(204, Remove(owner, DeviceOf(fred))); }
        finally { w.Voice.Down = false; }
        Assert.Equal("device_required", await Problem(await fred.GetAsync("/api/guilds")));
        await w.Sweep();
        Assert.False(w.Voice.Calls.ContainsKey(call));
    }

    [Fact]
    public async Task P3_only_the_owner_removes_devices_and_never_their_last_one()
    {
        var owner = await Owner();
        var fred = await Friend(owner, "fred");
        await SetRole("fred", InstanceRole.Admin);
        await Is(403, Remove(fred, DeviceOf(owner)));
        await Is(409, Remove(owner, DeviceOf(owner)));
        await Is(200, owner.GetAsync("/api/guilds"));

        var second = await Friend(owner);
        await Is(409, Remove(owner, DeviceOf(owner))); // paired, but the owner isn't logged in on it
        await Is(200, Login(second, "olga"));
        await Is(204, Remove(owner, DeviceOf(owner)));
        await Is(409, Remove(second, DeviceOf(second)));
        await Is(200, second.GetAsync("/api/guilds"));
    }

    [Fact]
    public async Task P3_two_owner_devices_removing_each_other_at_once_leave_one()
    {
        for (var i = 0; i < 5; i++)
        {
            await InitializeAsync();
            var one = await Owner();
            var two = await Friend(one);
            await Is(200, Login(two, "olga"));
            var (a, b) = (DeviceOf(one), DeviceOf(two));
            await Task.WhenAll(Remove(one, b), Remove(two, a));
            Assert.Equal(1, await w.Read(db => db.Devices.CountAsync(d => d.RevokedAt == null)));
        }
    }

    [Fact]
    public async Task Recovery_also_cuts_open_connections_and_calls()
    {
        var lost = await Owner();
        var (one, _) = await Rooms(lost);
        var friend = await Friend(lost, "fred");
        await using var live = await Gateway(lost);
        await using var friendLive = await Gateway(friend);
        var call = await Enter(await VoicePass(lost, one), one);
        await Is(204, Pair(Visitor(), await SetupCode()));
        Assert.False(w.Voice.Calls.ContainsKey(call));
        await Closes(live);
        Assert.Equal(HubConnectionState.Connected, friendLive.State);
    }

    // ---- resetting a password with the command ----

    /// <summary>Runs the command as a server of its own, like the real one: it shares only the database with the running server.</summary>
    private async Task<(int Code, string Said)> ResetCommand(string typed, params string[] args)
    {
        await using var other = w.Api.WithWebHostBuilder(_ => { });
        using var scope = other.Services.CreateScope();
        var said = new List<string>();
        var keys = new Queue<char>(typed);
        var code = await Brucecord.Api.ResetPassword.RunAsync(scope.ServiceProvider.GetRequiredService<AuthService>(), args, said.Add, () =>
        {
            var c = keys.Dequeue();
            return new ConsoleKeyInfo(c, c switch { '\n' => ConsoleKey.Enter, '\b' => ConsoleKey.Backspace, _ => ConsoleKey.NoName }, false, false, false);
        });
        return (code, string.Join("\n", said));
    }

    private sealed class Lines : ILogger
    {
        public readonly List<string> All = [];
        public IDisposable? BeginScope<T>(T state) where T : notnull => null;
        public bool IsEnabled(LogLevel level) => true;
        public void Log<T>(LogLevel level, EventId id, T state, Exception? e, Func<T, Exception?, string> text) => All.Add(text(state, e));
    }

    private async Task<List<string>> RunningServerLooks()
    {
        var log = new Lines();
        using var scope = w.Api.Services.CreateScope();
        await Brucecord.Api.EndedLogins.CutAsync(scope.ServiceProvider, log, default);
        return log.All;
    }

    private const string Fresh = "New-Battery-88";

    [Fact]
    public async Task Resetting_the_owners_password_ends_logins_connections_and_calls_but_keeps_the_device()
    {
        var owner = await Owner();
        var fred = await Friend(owner, "fred");
        await Is(200, Login(owner, "olga"));
        var (one, _) = await Rooms(owner);
        await using var live = await Gateway(owner);
        await using var fredLive = await Gateway(fred);
        var pass = await VoicePass(owner, one);
        var call = await Enter(pass, one);

        var (code, said) = await ResetCommand($"{Fresh}\n{Fresh}\n", "olga");
        Assert.Equal(0, code);
        Assert.DoesNotContain(Fresh, said);
        await Is(401, owner.GetAsync("/api/guilds")); // at once, also before the running server has looked
        await Is(401, owner.PostAsync("/api/auth/refresh", null));
        await Assert.ThrowsAnyAsync<Exception>(() => Gateway(owner));

        var id = await IdOf("olga");
        var line = Assert.Single(await RunningServerLooks());
        Assert.Matches($@"^\d{{4}}-\d\d-\d\d \d\d:\d\d:\d\dZ account {id}: password reset by server command$", line);
        Assert.False(w.Voice.Calls.ContainsKey(call));
        await Closes(live);
        Assert.Equal(HubConnectionState.Connected, fredLive.State);
        Assert.Empty(await RunningServerLooks()); // once

        Assert.False(w.Voice.Calls.ContainsKey(await Enter(pass, one))); // the pass would have lasted two minutes
        w.Voice.Calls[(one, pass.UserId)] = pass; // "joined" got lost
        await w.Sweep();
        Assert.False(w.Voice.Calls.ContainsKey((one, pass.UserId)));

        await Is(401, Login(owner, "olga"));
        await Is(200, owner.PostAsJsonAsync("/api/auth/login", new { identifier = "olga", password = Fresh })); // no new code
    }

    [Fact]
    public async Task A_login_in_progress_does_not_survive_a_reset()
    {
        var owner = await Owner();
        HookedHasher.AfterVerify = async () => Assert.Equal(0, (await ResetCommand($"{Fresh}\n{Fresh}\n", "olga")).Code);
        await Is(401, Login(owner, "olga")); // the old password was right when it was checked
        Assert.Null(HookedHasher.AfterVerify);
        await NothingIsOpen();
    }

    [Fact]
    public async Task A_refresh_in_progress_does_not_survive_a_reset()
    {
        var owner = await Owner();
        HookedAuth.AfterFindById = async () => Assert.Equal(0, (await ResetCommand($"{Fresh}\n{Fresh}\n", "olga")).Code);
        await Is(401, owner.PostAsync("/api/auth/refresh", null));
        Assert.Null(HookedAuth.AfterFindById);
        await NothingIsOpen();
    }

    [Fact]
    public async Task Changing_the_password_with_the_old_one_does_not_undo_a_reset()
    {
        var owner = await Owner();
        HookedHasher.AfterVerify = async () => Assert.Equal(0, (await ResetCommand($"{Fresh}\n{Fresh}\n", "olga")).Code);
        await Is(401, owner.PostAsJsonAsync("/api/auth/change-password", new { currentPassword = Pass, newPassword = "Stranger-Pass-9" }));
        await Is(401, owner.PostAsJsonAsync("/api/auth/login", new { identifier = "olga", password = "Stranger-Pass-9" }));
        await Is(200, owner.PostAsJsonAsync("/api/auth/login", new { identifier = "olga", password = Fresh }));
    }

    [Fact]
    public async Task A_refresh_in_progress_does_not_survive_logging_out()
    {
        var owner = await Owner();
        HookedAuth.AfterFindById = () => w.Db(db => db.RefreshTokens.ExecuteUpdateAsync(s => s.SetProperty(t => t.RevokedAt, DateTime.UtcNow)));
        await Is(401, owner.PostAsync("/api/auth/refresh", null));
        await NothingIsOpen();
    }

    /// <summary>Two tabs of one browser that start together must not log each other out.</summary>
    [Fact]
    public async Task Two_refreshes_at_once_both_work()
    {
        var owner = await Owner();
        var cookies = await w.Read(db => db.RefreshTokens.CountAsync(t => t.RevokedAt == null));
        Assert.Equal(1, cookies);
        HookedAuth.AfterFindById = async () => await Is(200, owner.PostAsync("/api/auth/refresh", null));
        await Is(200, owner.PostAsync("/api/auth/refresh", null));
    }

    [Fact]
    public async Task Many_logins_and_resets_at_once_never_get_stuck_and_leave_nothing_old()
    {
        var owner = await Owner();
        for (var i = 0; i < 5; i++)
        {
            await w.Db(async db => { (await db.Users.SingleAsync()).PasswordHash = new Pbkdf2PasswordHasher().Hash(Pass); await db.SaveChangesAsync(); });
            var tries = Enumerable.Range(0, 4).Select(_ => Visitor()).ToList();
            foreach (var t in tries) t.DefaultRequestHeaders.Add("Cookie", _cookies[owner]);
            var logins = tries.Select(t => t.PostAsJsonAsync("/api/auth/login", new { identifier = "olga", password = Pass })).ToList();
            var reset = ResetCommand($"{Fresh}\n{Fresh}\n", "olga");
            foreach (var r in await Task.WhenAll(logins)) Assert.Contains((int)r.StatusCode, new[] { 200, 401 });
            Assert.Equal(0, (await reset).Code);
            await NothingIsOpen();
        }
    }

    /// <summary>
    /// A login that is just being made holds the account. Ending logins has to wait for it and then include it: also its
    /// access token, which is only refused if it is older than the end.
    /// </summary>
    [Theory]
    [InlineData("reset")]
    [InlineData("log out")]
    [InlineData("disable")]
    public async Task Ending_logins_waits_for_one_that_is_just_being_made(string how)
    {
        var owner = await Owner();
        var fred = await Friend(owner, "fred");
        var id = await IdOf("fred");
        var family = await w.Read(db => db.RefreshTokens.Where(t => t.UserId == id && t.RevokedAt == null).Select(t => t.FamilyId).SingleAsync());
        Task ending = Task.CompletedTask;
        var made = DateTime.MinValue;
        await w.Db(async db =>
        {
            await using var step = await db.Database.BeginTransactionAsync();
            await new EfAuthRepository(db).LockAsync(id);
            ending = Task.Run<Task>(async () =>
            {
                if (how == "reset") Assert.Equal(0, (await ResetCommand($"{Fresh}\n{Fresh}\n", "fred")).Code);
                else if (how == "log out") await Is(204, fred.PostAsync("/api/auth/logout", null));
                else await Is(204, Change(owner, "fred", new { disabled = true }));
            }).Unwrap();
            await Task.Delay(1500);
            Assert.False(ending.IsCompleted);
            made = DateTime.UtcNow;
            db.RefreshTokens.Add(new RefreshToken { UserId = id, TokenHash = Guid.NewGuid().ToString(), FamilyId = family, ExpiresAt = made.AddDays(1) });
            await db.SaveChangesAsync();
            await step.CommitAsync();
        });
        await ending;
        Assert.Equal(0, await w.Read(db => db.RefreshTokens.CountAsync(t => t.UserId == id && t.RevokedAt == null)));
        if (how == "reset") Assert.True(await w.Read(db => db.Users.Where(u => u.Id == id).Select(u => u.LoginsEndedAt).SingleAsync()) >= made);
    }

    private async Task NothingIsOpen() => Assert.Equal(0, await w.Read(db => db.RefreshTokens.CountAsync(t => t.RevokedAt == null)));

    [Fact]
    public async Task After_a_reset_a_new_login_works_everywhere()
    {
        var owner = await Owner();
        Assert.Equal(0, (await ResetCommand($"{Fresh}\n{Fresh}\n", "olga")).Code);
        await RunningServerLooks();
        var res = await owner.PostAsJsonAsync("/api/auth/login", new { identifier = "olga", password = Fresh });
        owner.DefaultRequestHeaders.Remove(Microsoft.Net.Http.Headers.HeaderNames.Authorization);
        owner.DefaultRequestHeaders.TryAddWithoutValidation(Microsoft.Net.Http.Headers.HeaderNames.Authorization,
            "Bearer " + (await ModerationWorld.Json(res)).GetProperty("accessToken").GetString());
        var (one, _) = await Rooms(owner);
        await using var live = await Gateway(owner);
        var call = await Enter(await VoicePass(owner, one), one);
        await w.Sweep();
        Assert.True(w.Voice.Calls.ContainsKey(call));
        Assert.Equal(HubConnectionState.Connected, live.State);
    }

    [Fact]
    public async Task A_disabled_account_stays_disabled_and_the_command_says_so()
    {
        var owner = await Owner();
        var fred = await Friend(owner, "fred");
        await Is(204, Change(owner, "fred", new { disabled = true }));
        var (code, said) = await ResetCommand($"{Fresh}\n{Fresh}\n", "fred");
        Assert.Equal(0, code);
        Assert.Contains("stays that way", said);
        await Is(403, fred.PostAsJsonAsync("/api/auth/login", new { identifier = "fred", password = Fresh }));
    }

    [Theory]
    [InlineData("New-Battery-88\nNew-Battery-89\n", "weren't the same", "olga")]
    [InlineData("short\nshort\n", "at least 10", "olga")]
    [InlineData("", "no account", "nobody")]
    [InlineData("", "Use: reset-password", "olga", "New-Battery-88")]
    [InlineData("", "Use: reset-password")]
    public async Task A_reset_that_fails_changes_nothing(string typed, string why, params string[] args)
    {
        var owner = await Owner();
        var (code, said) = await ResetCommand(typed, args);
        Assert.Equal(1, code);
        Assert.Contains(why, said);
        Assert.Empty(await RunningServerLooks());
        await Is(200, owner.GetAsync("/api/guilds"));
        await Is(200, Login(owner, "olga"));
    }

    [Fact]
    public async Task Typing_mistakes_can_be_corrected()
    {
        var owner = await Owner();
        Assert.Equal(0, (await ResetCommand($"xy\b\b\b{Fresh}\n{Fresh}z\b\n", "OLGA")).Code);
        await Is(200, owner.PostAsJsonAsync("/api/auth/login", new { identifier = "olga", password = Fresh }));
    }

    // ---- P5 the Owner's page ----

    private async Task<JsonElement> Page(HttpClient c) => await ModerationWorld.Json(await c.GetAsync("/api/instance/accounts"));
    private Task<Guid> IdOf(string name) => w.Read(db => db.Users.Where(u => u.Username == name).Select(u => u.Id).SingleAsync());
    private async Task<HttpResponseMessage> Change(HttpClient c, string name, object change) =>
        await c.PatchAsJsonAsync($"/api/instance/accounts/{await IdOf(name)}", change);

    [Fact]
    public async Task P5_the_owner_sees_accounts_devices_and_addresses()
    {
        var owner = Visitor("203.0.113.1");
        await Is(204, Pair(owner, await SetupCode()));
        await Is(200, Register(owner, "olga"));
        var fred = Visitor("203.0.113.2");
        await Is(204, Pair(fred, await Code(owner), "android"));
        await Is(200, Register(fred, "fred"));
        fred.DefaultRequestHeaders.Remove("Test-Address");
        fred.DefaultRequestHeaders.Add("Test-Address", "::ffff:203.0.113.3"); // how a server may see an IPv4 address
        await Is(200, Login(fred, "fred"));
        await Is(200, Login(fred, "fred"));
        var waiting = Visitor("2001:db8::7");
        await Is(204, Pair(waiting, await Code(owner))); // nobody has logged in on it yet

        var res = await owner.GetAsync("/api/instance/accounts");
        Assert.Equal("no-store", res.Headers.CacheControl!.ToString());
        var text = await res.Content.ReadAsStringAsync();
        Assert.DoesNotContain("example.com", text);
        Assert.DoesNotContain("hash", text, StringComparison.OrdinalIgnoreCase);
        var page = await ModerationWorld.Json(res);

        var accounts = page.GetProperty("accounts").EnumerateArray().ToDictionary(a => a.GetProperty("username").GetString()!);
        Assert.Equal(["fred", "olga"], accounts.Keys.Order());
        Assert.Equal("Owner", accounts["olga"].GetProperty("role").GetString());
        Assert.Equal("Member", accounts["fred"].GetProperty("role").GetString());
        Assert.False(accounts["fred"].GetProperty("disabled").GetBoolean());
        Assert.InRange((DateTime.UtcNow - accounts["fred"].GetProperty("lastSeenAt").GetDateTime()).TotalSeconds, -1, 30);

        var (olgaId, fredId, phone) = (await IdOf("olga"), await IdOf("fred"), DeviceOf(fred));
        var devices = page.GetProperty("devices").EnumerateArray().ToDictionary(d => d.GetProperty("id").GetGuid());
        Assert.Equal(3, devices.Count);
        Assert.Equal(("Test device", "android"), (devices[phone].GetProperty("name").GetString(), devices[phone].GetProperty("type").GetString()));
        Assert.Equal(olgaId, devices[phone].GetProperty("pairedById").GetGuid());
        Assert.Equal([fredId], devices[phone].GetProperty("accountIds").EnumerateArray().Select(a => a.GetGuid()));
        Assert.Empty(devices[DeviceOf(waiting)].GetProperty("accountIds").EnumerateArray());

        // One line per address, account and device; pairing comes before there is an account.
        var seen = page.GetProperty("addresses").EnumerateArray().Select(a => (
            Address: a.GetProperty("address").GetString()!,
            User: a.GetProperty("userId") is { ValueKind: JsonValueKind.String } u ? u.GetGuid() : (Guid?)null,
            Device: a.GetProperty("deviceId").GetGuid())).ToHashSet();
        Assert.Equal(new HashSet<(string, Guid?, Guid)>
        {
            ("203.0.113.1", null, DeviceOf(owner)), ("203.0.113.1", olgaId, DeviceOf(owner)),
            ("203.0.113.2", null, phone), ("203.0.113.2", fredId, phone), ("203.0.113.3", fredId, phone),
            ("2001:db8::7", null, DeviceOf(waiting)),
        }, seen);
        Assert.Equal(seen.Count, page.GetProperty("addresses").GetArrayLength());

        await Is(204, Remove(owner, phone));
        Assert.DoesNotContain((await Page(owner)).GetProperty("devices").EnumerateArray(), d => d.GetProperty("id").GetGuid() == phone);
    }

    [Fact]
    public async Task P5_a_wrong_password_or_code_saves_no_address()
    {
        var owner = await Owner();
        var before = await w.Read(db => db.SavedAddresses.CountAsync());
        await Is(401, owner.PostAsJsonAsync("/api/auth/login", new { identifier = "olga", password = "Wrong-Horse-7" }));
        await Is(403, Pair(Visitor(), await Code(owner) == "000000" ? "000001" : "000000"));
        Assert.Equal(before, await w.Read(db => db.SavedAddresses.CountAsync()));
    }

    [Fact]
    public async Task P5_nobody_else_sees_or_changes_anything()
    {
        var owner = await Owner();
        var fred = await Friend(owner, "fred");
        await Is(201, fred.PostAsJsonAsync("/api/guilds", new { name = "Freds" }), 200);
        foreach (var role in new[] { InstanceRole.Member, InstanceRole.Admin })
        {
            await SetRole("fred", role);
            await Is(403, fred.GetAsync("/api/instance/accounts"));
            await Is(403, Change(fred, "fred", new { role = "Admin" }));
            await Is(403, Change(fred, "olga", new { disabled = true }));
        }
        Assert.Equal(InstanceRole.Owner, await Role("olga"));
    }

    [Fact]
    public async Task P5_the_owner_makes_and_removes_admins_but_no_second_owner()
    {
        var owner = await Owner();
        var fred = await Friend(owner, "fred");
        await Is(204, Change(owner, "fred", new { role = "Admin" }));
        await Is(200, fred.PostAsync("/api/instance/pairing-code", null));
        await Is(204, Change(owner, "fred", new { role = "Member" }));
        await Is(403, fred.PostAsync("/api/instance/pairing-code", null));
        foreach (var bad in new[] { "Owner", "2", "7", "" }) await Is(400, Change(owner, "fred", new { role = bad }));
        await Is(400, Change(owner, "fred", new { }));
        await Is(409, Change(owner, "olga", new { role = "Member" }));
        Assert.Equal((InstanceRole.Owner, InstanceRole.Member), (await Role("olga"), await Role("fred")));
        await Is(404, owner.PatchAsJsonAsync($"/api/instance/accounts/{Guid.NewGuid()}", new { role = "Admin" }));
    }

    [Fact]
    public async Task P5_disabling_an_account_cuts_it_at_once_and_can_be_undone()
    {
        var owner = await Owner();
        var fred = await Friend(owner, "fred");
        await Is(200, Login(owner, "olga"));
        var (one, _) = await Rooms(fred);
        await using var live = await Gateway(fred);
        await using var ownerLive = await Gateway(owner);
        var call = await Enter(await VoicePass(fred, one), one);

        await Is(204, Change(owner, "fred", new { disabled = true }));
        Assert.False(w.Voice.Calls.ContainsKey(call));
        await Closes(live);
        Assert.Equal(HubConnectionState.Connected, ownerLive.State);
        await Is(401, fred.GetAsync("/api/guilds")); // the access token would have lasted 15 more minutes
        await Assert.ThrowsAnyAsync<Exception>(() => Gateway(fred));
        await Is(403, Login(fred, "fred"));
        Assert.True((await Page(owner)).GetProperty("accounts").EnumerateArray()
            .Single(a => a.GetProperty("username").GetString() == "fred").GetProperty("disabled").GetBoolean());
        await Is(204, Change(owner, "fred", new { disabled = true })); // again changes nothing

        await Is(204, Change(owner, "fred", new { disabled = false }));
        await Is(200, Login(fred, "fred"));
        await Is(200, fred.GetAsync("/api/guilds"));
    }

    [Fact]
    public async Task P5_the_owner_cannot_lock_themselves_out()
    {
        var owner = await Owner();
        await Is(409, Change(owner, "olga", new { disabled = true }));
        await Is(409, owner.PostAsync("/api/users/@me/disable", null));
        await Is(409, owner.DeleteAsync("/api/users/@me"));
        await Is(200, owner.GetAsync("/api/instance/accounts"));
    }

    [Fact]
    public async Task P5_addresses_are_deleted_after_90_days_or_with_the_account()
    {
        var owner = await Owner();
        var fred = await Friend(owner, "fred");
        async Task Purge()
        {
            using var scope = w.Api.Services.CreateScope();
            await VoiceMaintenance.PurgeAsync(scope.ServiceProvider, default);
        }
        var fredId = await IdOf("fred");
        await w.Db(db => db.SavedAddresses.Where(a => a.UserId == fredId).ExecuteUpdateAsync(s => s.SetProperty(a => a.At, DateTime.UtcNow.AddDays(-89))));
        await w.Db(db => db.SavedAddresses.Where(a => a.UserId != fredId).ExecuteUpdateAsync(s => s.SetProperty(a => a.At, DateTime.UtcNow.AddDays(-91))));
        await Purge();
        Assert.Equal([fredId], await w.Read(db => db.SavedAddresses.Select(a => a.UserId).ToListAsync()));
        await Is(204, fred.DeleteAsync("/api/users/@me"));
        Assert.Empty(await w.Read(db => db.SavedAddresses.ToListAsync()));
    }

    // ---- P3b registration ----

    [Fact]
    public async Task P3b_two_people_taking_one_name_at_once_the_loser_keeps_the_registration()
    {
        var owner = await Owner();
        for (var i = 0; i < 5; i++)
        {
            var (a, b) = (await Friend(owner), await Friend(owner));
            var results = await Task.WhenAll(Register(a, $"same{i}"), Register(b, $"same{i}"));
            Assert.Equal([200, 409], results.Select(r => (int)r.StatusCode).Order());
            await Is(200, Register(results[0].IsSuccessStatusCode ? b : a, $"other{i}"));
        }
    }

    [Fact]
    public async Task P3b_one_new_account_per_code_within_a_day()
    {
        var owner = await Owner();
        var c = await Friend(owner);
        await Is(400, c.PostAsJsonAsync("/api/auth/register", new { email = "fred@example.com", username = "fred", password = "short", dateOfBirth = "1990-01-01", agreeTerms = true }));
        await Is(409, Register(c, "olga")); // a taken name doesn't use it up
        Assert.True((await ModerationWorld.Json(await c.GetAsync("/api/pairing"))).GetProperty("canRegister").GetBoolean());
        await Is(200, Register(c, "fred"));
        Assert.False((await ModerationWorld.Json(await c.GetAsync("/api/pairing"))).GetProperty("canRegister").GetBoolean());
        c.DefaultRequestHeaders.Remove("Test-Address"); // 3 attempts an hour per address
        c.DefaultRequestHeaders.Add("Test-Address", "203.0.113.77");
        Assert.Equal(InstanceRole.Member, await Role("fred"));
        await Is(403, Register(c, "gina"));
        await Is(204, Pair(c, await Code(owner))); // another code on the same device
        Assert.Equal(2, await w.Read(db => db.Devices.CountAsync())); // is still the same device
        await Is(200, Register(c, "gina"));

        var late = await Friend(owner);
        await w.Db(db => db.Devices.ExecuteUpdateAsync(s => s.SetProperty(d => d.RegisterUntil, d => d.RegisterUntil == null ? null : DateTime.UtcNow.AddMinutes(-1))));
        await Is(403, Register(late, "hank"));
    }

    [Fact]
    public async Task P3b_two_registrations_at_once_give_one_account()
    {
        var owner = await Owner();
        for (var i = 0; i < 3; i++)
        {
            var c = await Friend(owner);
            var results = await Task.WhenAll(
                c.PostAsJsonAsync("/api/auth/register", Body($"a{i}x")), c.PostAsJsonAsync("/api/auth/register", Body($"b{i}x")));
            Assert.Equal(1, results.Count(r => r.IsSuccessStatusCode));
        }
        static object Body(string n) => new { email = $"{n}@example.com", username = n, password = Pass, dateOfBirth = "1990-01-01", agreeTerms = true };
    }
}

/// <summary>The same with the requirement off, as on every server until its Owner turns it on.</summary>
[Collection("moderation")]
public class PairingOffTests(ModerationWorld w)
{
    [Fact]
    public async Task The_login_cookie_is_secure_even_when_a_proxy_ended_the_https()
    {
        await w.Db(async db =>
        {
            db.Users.Add(new User { Username = "secure", Email = "secure@example.com", PasswordHash = new Pbkdf2PasswordHasher().Hash("Correct-Horse-7") });
            await db.SaveChangesAsync();
        });
        var res = await w.Api.CreateClient().PostAsJsonAsync("/api/auth/login", new { identifier = "secure", password = "Correct-Horse-7" }); // http, as from Caddy
        Assert.Contains("; secure", res.Headers.GetValues("Set-Cookie").Single(), StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task Everything_works_without_a_device()
    {
        Assert.False(w.Api.Services.GetRequiredService<IOptions<PairingOptions>>().Value.Required);
        var user = await w.NewUser();
        Assert.True((await w.Client(user).GetAsync("/api/guilds")).IsSuccessStatusCode);
    }

    [Fact]
    public async Task The_owner_can_be_set_up_before_it_is_turned_on()
    {
        await w.Db(async db =>
        {
            db.Users.Add(new User { Username = "early", Email = "early@example.com", PasswordHash = new Pbkdf2PasswordHasher().Hash("Correct-Horse-7") });
            await db.SaveChangesAsync();
        });
        string code;
        using (var scope = w.Api.Services.CreateScope()) code = await scope.ServiceProvider.GetRequiredService<PairingService>().CreateSetupCodeAsync();
        var c = w.Api.CreateClient(new WebApplicationFactoryClientOptions { BaseAddress = new Uri("https://localhost") });
        Assert.True((await c.PostAsJsonAsync("/api/pairing", new { code, type = "windows" })).IsSuccessStatusCode);
        var res = await c.PostAsJsonAsync("/api/auth/login", new { identifier = "early", password = "Correct-Horse-7" });
        Assert.True(res.IsSuccessStatusCode, await res.Content.ReadAsStringAsync());
        Assert.Equal(InstanceRole.Owner, await w.Read(db => db.Users.Where(u => u.Username == "early").Select(u => u.InstanceRole).SingleAsync()));
    }
}
