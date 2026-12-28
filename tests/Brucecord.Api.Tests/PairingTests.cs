using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.RegularExpressions;
using Brucecord.Application.Auth;
using Brucecord.Application.Pairing;
using Brucecord.Domain;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.Routing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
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

    private static Task<HttpResponseMessage> Pair(HttpClient c, string code, string type = "windows") =>
        c.PostAsJsonAsync("/api/pairing", new { code, name = "Test device", type });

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
        await Is(200, Register(c, "olga"));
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
        var raw = cookie.Split(';')[0].Split('=')[1];
        Assert.False(await w.Read(db => db.Devices.AnyAsync(d => d.TokenHash == raw)));
        Assert.True((await ModerationWorld.Json(await c.GetAsync("/api/pairing"))).GetProperty("paired").GetBoolean());
        await Is(401, c.GetAsync("/api/guilds")); // let in, but not logged in
        var forged = Visitor();
        forged.DefaultRequestHeaders.Add("Cookie", $"bruisecord.device={raw[..^1]}{(raw[^1] == 'A' ? 'B' : 'A')}");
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

    // ---- P3b registration ----

    [Fact]
    public async Task P3b_one_new_account_per_code_within_a_day()
    {
        var owner = await Owner();
        var c = await Friend(owner);
        await Is(400, c.PostAsJsonAsync("/api/auth/register", new { email = "fred@example.com", username = "fred", password = "short", dateOfBirth = "1990-01-01", agreeTerms = true }));
        await Is(409, Register(c, "olga")); // a taken name doesn't use it up
        await Is(200, Register(c, "fred"));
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
