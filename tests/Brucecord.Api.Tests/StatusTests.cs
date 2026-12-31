using System.Net.Http.Json;
using System.Text.Json;
using Brucecord.Domain;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;

namespace Brucecord.Api.Tests;

[CollectionDefinition("status")]
public class StatusCollection : ICollectionFixture<StatusWorld>;

/// <summary>A world of its own, because a second server from a shared one replaces what other tests hold on to.</summary>
public class StatusWorld : ModerationWorld
{
    private WebApplicationFactory<Program>? _first;

    /// <summary>From here on everything goes to a new server: the same database, and an empty memory.</summary>
    public void Restart()
    {
        _first ??= Api;
        Api = _first.WithWebHostBuilder(_ => { });
    }

    public override Task DisposeAsync()
    {
        Api = _first ?? Api; // takes the later ones with it
        return base.DisposeAsync();
    }
}

/// <summary>Bible 6.9: the status someone chose is saved with the account; only connected and idle are kept in memory.</summary>
[Collection("status")]
public class StatusTests(StatusWorld w) : IAsyncLifetime
{
    public Task InitializeAsync() { w.Voice.Reset(); return Task.CompletedTask; }
    public Task DisposeAsync() { w.Voice.Reset(); return Task.CompletedTask; }

    // ---- what people do ----

    private static Task Choose(TestGateway window, string status) => window.Tell("PresenceUpdate", status, null);
    private static Task Idle(TestGateway window, bool idle) => window.Tell("PresenceActivity", idle);
    private async Task JoinByInvite(TestGuild g, User who)
    {
        var invite = await ModerationWorld.Json(await w.Client(g.Owner).PostAsJsonAsync($"/api/guilds/{g.Id}/invites", new { }));
        await ModerationWorld.Json(await w.Client(who).PostAsync($"/api/invites/{invite.GetProperty("code").GetString()}/accept", null));
    }

    // ---- what they see ----

    private Task<UserStatus> Saved(User who) => w.Read(db => db.Users.Where(u => u.Id == who.Id).Select(u => u.Status).SingleAsync());

    private static List<string> Told(TestGateway window) =>
        [.. window.Events.Where(e => e.Name == "user.status.updated").Select(e => e.Payload.GetProperty("status").GetString()!)];

    /// <summary>What this window shows for its own account. A notice has to come after `ready`, or it shows what it had before.</summary>
    private static string Own(TestGateway window)
    {
        var (name, e) = window.Events.Last(e => e.Name is "ready" or "user.status.updated");
        return name == "ready" ? $"only ready: {e.GetProperty("user").GetProperty("status").GetString()}" : e.GetProperty("status").GetString()!;
    }

    private static List<string> ToldOf(TestGateway window, User who) =>
        [.. window.Events.Where(e => e.Name == "presence.updated" && e.Payload.GetProperty("userId").GetGuid() == who.Id).Select(e => e.Payload.GetProperty("presence").GetString()!)];

    /// <summary>The dot this window shows next to someone else.</summary>
    private static string Dot(TestGateway window, User who) => ToldOf(window, who).LastOrDefault()
        ?? window.Events.First(e => e.Name == "ready").Payload.GetProperty("presences").EnumerateArray()
            .Single(p => p.GetProperty("userId").GetGuid() == who.Id).GetProperty("presence").GetString()!;

    private async Task<string> InFriends(User viewer, User who) => Of(await ModerationWorld.Json(await w.Client(viewer).GetAsync("/api/friends")), "id", who);
    private async Task<string> InMembers(TestGuild g, User who) => Of(await ModerationWorld.Json(await w.Client(g.Owner).GetAsync($"/api/guilds/{g.Id}/members")), "userId", who);
    private static string Of(JsonElement list, string id, User who) =>
        list.EnumerateArray().Single(e => e.GetProperty(id).GetGuid() == who.Id).GetProperty("presence").GetString()!;

    private static async Task Until(Func<bool> done, Func<string> what)
    {
        for (var i = 0; i < 80 && !done(); i++) await Task.Delay(50);
        Assert.True(done(), what());
    }
    /// <summary>Long enough for a notice that shouldn't come.</summary>
    private static Task Settle() => Task.Delay(300);
    private static Task Shows(TestGateway window, string status) => Until(() => Own(window) == status, () => $"own status {status}, was {Own(window)}");
    private static Task ShowsDot(TestGateway window, User who, string presence) => Until(() => Dot(window, who) == presence, () => $"dot {presence}, was {Dot(window, who)}");

    // ---- one choice for the whole account ----

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task All_windows_of_the_account_show_a_change_and_nobody_else_is_told(bool inAServer)
    {
        var g = await w.NewGuild(GuildRole.Member);
        var ann = inAServer ? g.Members[0] : await w.NewUser();
        await using var one = await w.Gateway(ann);
        await using var two = await w.Gateway(ann);
        await using var other = await w.Gateway(g.Owner);
        await Shows(one, "Online");
        await Shows(two, "Online");
        await Shows(other, "Online");
        foreach (var status in new[] { "DoNotDisturb", "Online", "Invisible" })
        {
            await Choose(one, status);
            await Shows(one, status);
            await Shows(two, status);
            Assert.Equal(status, (await Saved(ann)).ToString());
        }
        await Settle();
        Assert.Equal(["Online", "DoNotDisturb", "Online", "Invisible"], Told(two));
        Assert.Equal(["Online"], Told(other)); // their own, from when they connected
        Assert.Equal(["status"], (await two.Expect("user.status.updated")).EnumerateObject().Select(p => p.Name));
    }

    /// <summary>Windows open, close, choose and report idle, all at the same time. Afterwards everybody has to see what was saved.</summary>
    [Fact]
    public async Task Random_histories_end_with_every_window_showing_what_is_saved()
    {
        string[] choices = ["Online", "DoNotDisturb", "Invisible"];
        for (var seed = 1; seed <= 8; seed++)
        {
            var random = new Random(seed);
            var g = await w.NewGuild(GuildRole.Member);
            var ann = g.Members[0];
            await using var friend = await w.Gateway(g.Owner);
            var windows = new List<TestGateway> { await w.Gateway(ann), await w.Gateway(ann) };
            for (var step = 0; step < 7; step++)
            {
                var now = new List<Task>();
                var opening = new List<Task<TestGateway>>();
                for (var i = random.Next(3); i > 0; i--) opening.Add(w.Gateway(ann));
                for (var i = random.Next(3); i > 0 && windows.Count > 0; i--)
                {
                    now.Add(windows[0].DisposeAsync().AsTask());
                    windows.RemoveAt(0);
                }
                foreach (var window in windows)
                {
                    now.Add(Choose(window, choices[random.Next(3)]));
                    if (random.Next(3) == 0) now.Add(Idle(window, random.Next(2) == 0));
                }
                await Task.WhenAll([.. now, .. opening]).WaitAsync(TimeSpan.FromSeconds(30));
                foreach (var opened in opening) windows.Add(await opened);

                await Settle();
                var saved = await Saved(ann);
                var where = $"seed {seed}, step {step}, saved {saved}, {windows.Count} open";
                await Until(() => windows.All(x => Own(x) == saved.ToString()), () => $"{where}: own windows show {string.Join(", ", windows.Select(Own))}");
                var dot = windows.Count == 0 || saved == UserStatus.Invisible ? "Offline" : saved.ToString();
                if (dot == "Online" && await InFriends(g.Owner, ann) == "Idle") dot = "Idle";
                await Until(() => Dot(friend, ann) == dot, () => $"{where}: the friend sees {Dot(friend, ann)} instead of {dot}");
                Assert.True(await InFriends(g.Owner, ann) == dot, where);
            }
            foreach (var window in windows) await window.DisposeAsync();
        }
    }

    // ---- until it is turned off ----

    [Fact]
    public async Task It_stays_after_a_new_connection_and_a_restart_and_so_does_turning_it_off()
    {
        var g = await w.NewGuild(GuildRole.Member);
        var ann = g.Members[0];
        await using (var window = await w.Gateway(ann)) await Choose(window, "DoNotDisturb");
        await Everywhere("DoNotDisturb");
        w.Restart();
        await Everywhere("DoNotDisturb");
        await using (var window = await w.Gateway(ann)) await Choose(window, "Online");
        w.Restart();
        await Everywhere("Online");

        async Task Everywhere(string status)
        {
            await using var before = await w.Gateway(g.Owner);
            await using var window = await w.Gateway(ann);
            Assert.Equal(status, (await window.Expect("ready")).GetProperty("user").GetProperty("status").GetString());
            await Shows(window, status);
            await ShowsDot(before, ann, status);
            await using var after = await w.Gateway(g.Owner);
            Assert.Equal(status, Dot(after, ann));
            Assert.Equal((status, status), (await InFriends(g.Owner, ann), await InMembers(g, ann)));
        }
    }

    // ---- idle, and Invisible ----

    [Fact]
    public async Task Being_idle_never_overrides_do_not_disturb()
    {
        var g = await w.NewGuild(GuildRole.Member);
        var ann = g.Members[0];
        await using var friend = await w.Gateway(g.Owner);
        await using var window = await w.Gateway(ann);
        await Choose(window, "DoNotDisturb");
        await Idle(window, true);
        Assert.Equal("DoNotDisturb", await InFriends(g.Owner, ann));
        await Idle(window, false);
        await Idle(window, true);
        await Settle();
        Assert.Equal(["Online", "DoNotDisturb", "DoNotDisturb", "DoNotDisturb", "DoNotDisturb"], ToldOf(friend, ann));
        Assert.Equal(["Online", "DoNotDisturb"], Told(window));
        Assert.Equal(UserStatus.DoNotDisturb, await Saved(ann));
        await Choose(window, "Online"); // whoever chooses is there
        await ShowsDot(friend, ann, "Online");
        Assert.Equal("Online", await InFriends(g.Owner, ann));
    }

    [Fact]
    public async Task Someone_online_still_turns_idle_and_back_and_nothing_is_saved()
    {
        var g = await w.NewGuild(GuildRole.Member);
        var ann = g.Members[0];
        await using var friend = await w.Gateway(g.Owner);
        await using (var window = await w.Gateway(ann))
        {
            await Idle(window, true);
            await ShowsDot(friend, ann, "Idle");
            Assert.Equal(("Idle", "Idle"), (await InFriends(g.Owner, ann), await InMembers(g, ann)));
            Assert.Equal((UserStatus.Online, "Online"), (await Saved(ann), Own(window)));
            await Idle(window, false);
            await ShowsDot(friend, ann, "Online");
            await Idle(window, true);
            await ShowsDot(friend, ann, "Idle");
        }
        await ShowsDot(friend, ann, "Offline");
        await using var back = await w.Gateway(ann);
        await ShowsDot(friend, ann, "Online"); // the window that was idle is gone
        Assert.Equal("Online", await InFriends(g.Owner, ann));
    }

    [Fact]
    public async Task Invisible_is_never_given_away()
    {
        var g = await w.NewGuild(GuildRole.Member);
        var elsewhere = await w.NewGuild();
        var ann = g.Members[0];
        await using (var window = await w.Gateway(ann)) await Choose(window, "Invisible");
        w.Restart();
        await using var friend = await w.Gateway(g.Owner);
        await using var there = await w.Gateway(elsewhere.Owner);
        await using var one = await w.Gateway(ann);
        await using (var two = await w.Gateway(ann)) await Idle(two, true);
        await Idle(one, false);
        await JoinByInvite(elsewhere, ann);
        await w.Patch(g.Owner, g, ann, new { nickname = "Annie" });
        Assert.Equal("Offline", (await there.Expect("guild.member.added")).GetProperty("presence").GetString());
        Assert.Equal("Offline", (await friend.Expect("guild.member.updated")).GetProperty("presence").GetString());
        await Shows(one, "Invisible");
        await Settle();
        Assert.All(ToldOf(friend, ann).Concat(ToldOf(there, ann)), p => Assert.Equal("Offline", p));
        Assert.Equal(("Offline", "Offline", "Offline"), (Dot(friend, ann), await InFriends(g.Owner, ann), await InMembers(elsewhere, ann)));
    }

    // ---- what friends see ----

    [Fact]
    public async Task Friends_see_do_not_disturb_everywhere_also_after_joining_by_invite()
    {
        var g = await w.NewGuild(GuildRole.Member);
        var elsewhere = await w.NewGuild();
        var ann = g.Members[0];
        await using var friend = await w.Gateway(g.Owner);
        await using var there = await w.Gateway(elsewhere.Owner);
        await using var window = await w.Gateway(ann);
        await Choose(window, "DoNotDisturb");
        await ShowsDot(friend, ann, "DoNotDisturb");
        Assert.Equal(("DoNotDisturb", "DoNotDisturb"), (await InFriends(g.Owner, ann), await InMembers(g, ann)));
        await JoinByInvite(elsewhere, ann);
        Assert.Equal("DoNotDisturb", (await there.Expect("guild.member.added")).GetProperty("presence").GetString());
        Assert.Equal(("DoNotDisturb", "DoNotDisturb"), (await InFriends(elsewhere.Owner, ann), await InMembers(elsewhere, ann)));
        await w.Patch(g.Owner, g, ann, new { nickname = "Annie" });
        Assert.Equal("DoNotDisturb", (await friend.Expect("guild.member.updated")).GetProperty("presence").GetString());
    }

    /// <summary>Whoever gets a server because its owner deleted their account.</summary>
    [Theory]
    [InlineData("DoNotDisturb", "DoNotDisturb")]
    [InlineData("Invisible", "Offline")]
    [InlineData(null, "Offline")] // not connected
    public async Task Inheriting_a_server_shows_the_real_status(string? chosen, string seen)
    {
        var g = await w.NewGuild(GuildRole.Admin, GuildRole.Member);
        await using var watcher = await w.Gateway(g.Members[1]);
        await using var window = chosen is null ? null : await w.Gateway(g.Members[0]);
        if (window is not null) await Choose(window, chosen!);
        Assert.Equal(204, (int)(await w.Client(g.Owner).DeleteAsync("/api/users/@me")).StatusCode);
        var heir = await watcher.Expect("guild.member.updated");
        Assert.Equal((g.Members[0].Id, "Owner", seen), (heir.GetProperty("userId").GetGuid(), heir.GetProperty("role").GetString(), heir.GetProperty("presence").GetString()));
    }

    // ---- ringing ----

    private async Task<(User Ann, User Bob, Guid Id)> TwoFriends()
    {
        var g = await w.NewGuild(GuildRole.Member, GuildRole.Member);
        var res = await w.Client(g.Members[0]).PostAsync($"/api/conversations/private/{g.Members[1].Id}", null);
        return (g.Members[0], g.Members[1], (await ModerationWorld.Json(res)).GetProperty("id").GetGuid());
    }
    private static (Guid Id, bool Sound, bool Notify) Read(JsonElement ring) =>
        (ring.GetProperty("ringId").GetGuid(), ring.GetProperty("sound").GetBoolean(), ring.GetProperty("notify").GetBoolean());

    [Fact]
    public async Task Turning_it_off_during_a_ring_lets_that_ring_be_heard()
    {
        var (ann, bob, id) = await TwoFriends();
        await using var window = await w.Gateway(bob);
        await Choose(window, "DoNotDisturb");
        await w.Connect(ann, id);
        var first = Read(await window.Expect("call.ringing"));
        Assert.Equal((false, false), (first.Sound, first.Notify));
        await Choose(window, "Online");
        List<JsonElement> Rings() => [.. window.Events.Where(e => e.Name == "call.ringing").Select(e => e.Payload)];
        await Until(() => Rings().Count == 2, () => $"rings twice, was {Rings().Count}");
        Assert.Equal((first.Id, true, true), Read(Rings()[1]));
    }

    [Theory]
    [InlineData("DoNotDisturb", false)]
    [InlineData("Online", true)]
    public async Task After_a_restart_a_window_opened_during_a_ring_obeys_it(string status, bool heard)
    {
        var (ann, bob, id) = await TwoFriends();
        await using (var window = await w.Gateway(bob)) await Choose(window, status);
        w.Restart();
        await w.Connect(ann, id);
        await using var opened = await w.Gateway(bob);
        var ring = Read(Assert.Single((await opened.Expect("ready")).GetProperty("rings").EnumerateArray()));
        Assert.Equal((heard, heard), (ring.Sound, ring.Notify));
    }

    // ---- what may be chosen ----

    [Theory]
    [InlineData("3")]
    [InlineData("Idle")]
    [InlineData("nonsense")]
    [InlineData("")]
    [InlineData("Online, DoNotDisturb")] // .NET reads this as one value
    public async Task Anything_else_is_refused_and_nobody_is_told(string status)
    {
        var g = await w.NewGuild(GuildRole.Member);
        var ann = g.Members[0];
        await using var friend = await w.Gateway(g.Owner);
        await using var window = await w.Gateway(ann);
        await Choose(window, "DoNotDisturb");
        await ShowsDot(friend, ann, "DoNotDisturb");
        await Assert.ThrowsAsync<HubException>(() => Choose(window, status));
        await Settle();
        Assert.Equal(UserStatus.DoNotDisturb, await Saved(ann));
        Assert.Equal(["Online", "DoNotDisturb"], Told(window));
        Assert.Equal(["Online", "DoNotDisturb"], ToldOf(friend, ann));
    }
}
