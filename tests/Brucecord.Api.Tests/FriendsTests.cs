using System.Net.Http.Json;
using System.Text.Json;
using Brucecord.Domain;

namespace Brucecord.Api.Tests;

/// <summary>The home page (docs/messages-design.md, section 1): friends are whoever shares a server with you.</summary>
[Collection("moderation")]
public class FriendsTests(ModerationWorld w)
{
    private async Task<List<JsonElement>> Friends(User user) =>
        [.. (await ModerationWorld.Json(await w.Client(user).GetAsync("/api/friends"))).EnumerateArray()];
    private async Task<List<string>> Names(User user) =>
        (await Friends(user)).Select(f => f.GetProperty("username").GetString()!).Order().ToList();
    private static List<string> Sorted(params User[] users) => users.Select(u => u.Username).Order().ToList();

    [Fact]
    public async Task Everyone_in_a_shared_server_once_and_nobody_else()
    {
        var a = await w.NewGuild(GuildRole.Member, GuildRole.Member);
        var (ann, bob) = (a.Members[0], a.Members[1]);
        var b = await w.NewGuild(GuildRole.Member);
        await w.Join(b.Id, user: ann);
        await w.Join(b.Id, user: a.Owner); // ann and this owner share both
        Assert.Equal(Sorted(a.Owner, bob, b.Owner, b.Members[0]), await Names(ann));
        Assert.Equal(Sorted(a.Owner, ann), await Names(bob)); // not the friends of a friend
        Assert.Empty(await Names(await w.NewUser()));
    }

    [Fact]
    public async Task It_ends_with_the_last_shared_server()
    {
        var a = await w.NewGuild(GuildRole.Member);
        var ann = a.Members[0];
        var b = await w.NewGuild();
        await w.Join(b.Id, user: a.Owner);
        await w.Join(b.Id, user: ann);
        Assert.Equal(204, (int)(await w.Client(ann).DeleteAsync($"/api/guilds/{a.Id}/members/@me")).StatusCode);
        Assert.Contains(a.Owner.Username, await Names(ann));
        Assert.Equal(204, (int)(await w.Client(ann).DeleteAsync($"/api/guilds/{b.Id}/members/@me")).StatusCode);
        Assert.Empty(await Names(ann));
        Assert.DoesNotContain(ann.Username, await Names(a.Owner));
    }

    [Fact]
    public async Task A_disabled_account_is_left_out_and_the_others_are_told()
    {
        var g = await w.NewGuild(GuildRole.Member);
        await using var owner = await w.Gateway(g.Owner);
        Assert.Equal(204, (int)(await w.Client(g.Members[0]).PostAsync("/api/users/@me/disable", null)).StatusCode);
        Assert.Equal(g.Members[0].Id, (await owner.Expect("guild.member.updated")).GetProperty("userId").GetGuid());
        Assert.Empty(await Names(g.Owner));
    }

    [Fact]
    public async Task Says_who_is_online_and_nothing_private()
    {
        var g = await w.NewGuild(GuildRole.Member, GuildRole.Member);
        await using var ann = await w.Gateway(g.Members[0]);
        var friends = await Friends(g.Owner);
        string Presence(User u) => friends.Single(f => f.GetProperty("id").GetGuid() == u.Id).GetProperty("presence").GetString()!;
        Assert.Equal("Online", Presence(g.Members[0]));
        Assert.Equal("Offline", Presence(g.Members[1]));
        Assert.Equal(["avatarKey", "displayName", "id", "presence", "username"], friends[0].EnumerateObject().Select(p => p.Name).Order());
    }

    [Fact]
    public async Task An_invisible_person_looks_offline_also_after_being_idle()
    {
        var g = await w.NewGuild(GuildRole.Member);
        await using var owner = await w.Gateway(g.Owner);
        await using var ann = await w.Gateway(g.Members[0]);
        await ann.Tell("PresenceUpdate", "Invisible", null);
        await ann.Tell("PresenceActivity", true);
        await ann.Tell("PresenceActivity", false);
        await ann.Tell("Heartbeat");
        Assert.Equal("Offline", (await Friends(g.Owner))[0].GetProperty("presence").GetString());
        for (var i = 0; i < 100 && Told().Count < 4; i++) await Task.Delay(50); // coming online, and the three above
        Assert.Equal(["Online", "Offline", "Offline", "Offline"], Told());

        List<string> Told() => owner.Events.Where(e => e.Name == "presence.updated" && e.Payload.GetProperty("userId").GetGuid() == g.Members[0].Id)
            .Select(e => e.Payload.GetProperty("presence").GetString()!).ToList();
    }

    [Fact]
    public async Task Nobody_without_a_login() =>
        Assert.Equal(401, (int)(await w.Api.CreateClient().GetAsync("/api/friends")).StatusCode);

    /// <summary>Otherwise Active Now keeps showing them there, and people of that server learn of a channel they can't see.</summary>
    [Fact]
    public async Task Changing_to_a_call_in_another_server_ends_it_in_the_first()
    {
        var a = await w.NewGuild(GuildRole.Member);
        var b = await w.NewGuild();
        var ann = a.Members[0];
        await w.Join(b.Id, user: ann);
        await w.ReportVoiceState(ann, a.VoiceChannelId);
        await using var watcher = await w.Gateway(a.Owner);
        await w.ReportVoiceState(ann, b.VoiceChannelId);
        var left = await watcher.Expect("voice.state.updated");
        Assert.Equal(JsonValueKind.Null, left.GetProperty("channelId").ValueKind);
        await using var later = await w.Gateway(a.Owner);
        Assert.Empty((await later.Expect("ready")).GetProperty("voiceStates").EnumerateArray());
        await using var there = await w.Gateway(b.Owner);
        Assert.Single((await there.Expect("ready")).GetProperty("voiceStates").EnumerateArray());
    }
}
