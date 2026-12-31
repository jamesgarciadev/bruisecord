using System.Net.Http.Json;
using System.Text.Json;
using Brucecord.Domain;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.DependencyInjection;

namespace Brucecord.Api.Tests;

/// <summary>docs/messages-design.md, section 3: calls in private conversations and groups. Who may be in one is in RoomAccessTests.</summary>
[Collection("moderation")]
public class FriendCallTests : IAsyncLifetime
{
    private const string Api = "/api/conversations";
    private readonly ModerationWorld _w;
    public FriendCallTests(ModerationWorld w) => _w = w;
    public Task InitializeAsync() { _w.Voice.Reset(); return Task.CompletedTask; }
    public Task DisposeAsync() { _w.Voice.Reset(); return Task.CompletedTask; }

    private async Task<Guid> Private(User a, User b) =>
        (await ModerationWorld.Json(await _w.Client(a).PostAsync($"{Api}/private/{b.Id}", null))).GetProperty("id").GetGuid();
    private async Task<Guid> Group(User by, params User[] others) =>
        (await ModerationWorld.Json(await _w.Client(by).PostAsJsonAsync($"{Api}/groups", new { userIds = others.Select(u => u.Id) }))).GetProperty("id").GetGuid();
    private async Task Add(User by, Guid group, User who) => await ModerationWorld.Json(await _w.Client(by).PutAsync($"{Api}/{group}/members/{who.Id}", null));
    private async Task Remove(User by, Guid group, User who) => Assert.Equal(204, (int)(await _w.Client(by).DeleteAsync($"{Api}/{group}/members/{who.Id}")).StatusCode);

    /// <summary>Connected to the voice server, and shown to the others.</summary>
    private async Task Join(User user, Guid room)
    {
        await _w.Connect(user, room);
        await _w.ReportVoiceState(user, room);
    }
    private bool InCall(User user) => _w.Voice.Calls.Keys.Any(k => k.User == user.Id);
    private async Task Ended(User user)
    {
        Assert.False(InCall(user));
        Assert.Null(await _w.VoiceState(user));
    }

    private static List<(Guid User, Guid? Conversation, Guid? Room)> States(TestGateway who) => who.Events.Where(e => e.Name == "voice.state.updated").Select(e =>
        (e.Payload.GetProperty("userId").GetGuid(), Id(e.Payload, "conversationId"), Id(e.Payload, "channelId"))).ToList();
    private static Guid? Id(JsonElement e, string name) => e.GetProperty(name).ValueKind == JsonValueKind.Null ? null : e.GetProperty(name).GetGuid();
    private static async Task Until(Func<bool> done)
    {
        for (var i = 0; i < 60 && !done(); i++) await Task.Delay(50);
        Assert.True(done());
    }

    // ---- who is told ----

    [Fact]
    public async Task Only_the_people_in_the_conversation_learn_of_the_call()
    {
        var g = await _w.NewGuild(GuildRole.Member, GuildRole.Member);
        var (ann, bob, outsider) = (g.Members[0], g.Members[1], g.Owner);
        var id = await Private(ann, bob);
        await using var bobs = await _w.Gateway(bob);
        await using var others = await _w.Gateway(outsider);
        await Join(ann, id);
        var told = await bobs.Expect("voice.state.updated");
        Assert.Equal((ann.Id, id, id, JsonValueKind.Null), (told.GetProperty("userId").GetGuid(), told.GetProperty("channelId").GetGuid(),
            told.GetProperty("conversationId").GetGuid(), told.GetProperty("guildId").ValueKind));

        await using var bobAgain = await _w.Gateway(bob);
        await using var outsiderAgain = await _w.Gateway(outsider);
        Assert.Equal(id, Assert.Single((await bobAgain.Expect("ready")).GetProperty("voiceStates").EnumerateArray()).GetProperty("channelId").GetGuid());
        Assert.Empty((await outsiderAgain.Expect("ready")).GetProperty("voiceStates").EnumerateArray());
        await _w.ReportVoiceState(ann, null);
        await Until(() => States(bobs).Contains((ann.Id, id, null)));
        Assert.Empty(States(others));
    }

    [Fact]
    public async Task From_one_friend_call_to_another_and_on_to_a_server_each_place_learns_only_its_part()
    {
        var g = await _w.NewGuild(GuildRole.Member, GuildRole.Member, GuildRole.Member);
        var (ann, bob, cat, dan) = (g.Members[0], g.Members[1], g.Members[2], g.Owner);
        var (first, second) = (await Private(ann, bob), await Private(ann, cat));
        await using var bobs = await _w.Gateway(bob);
        await using var cats = await _w.Gateway(cat);
        await using var dans = await _w.Gateway(dan);
        await Join(ann, first);
        await Join(ann, second);
        await _w.ReportVoiceState(ann, g.VoiceChannelId);
        await Until(() => States(dans).Count == 1 && States(bobs).Count == 3 && States(cats).Count == 3);
        (Guid, Guid?, Guid?) server = (ann.Id, null, g.VoiceChannelId);
        Assert.Equal([(ann.Id, first, first), (ann.Id, first, null), server], States(bobs));
        Assert.Equal([(ann.Id, second, second), (ann.Id, second, null), server], States(cats));
        Assert.Equal([server], States(dans));
    }

    [Fact]
    public async Task Someone_added_sees_who_is_in_and_that_they_leave_and_someone_removed_learns_nothing_more()
    {
        var g = await _w.NewGuild(GuildRole.Member, GuildRole.Member, GuildRole.Member);
        var (ann, bob, cat) = (g.Members[0], g.Members[1], g.Members[2]);
        var id = await Group(ann, bob);
        await Join(ann, id);
        await using var cats = await _w.Gateway(cat);
        await Add(ann, id, cat);
        await Until(() => States(cats).Contains((ann.Id, id, id)));
        await _w.ReportVoiceState(ann, null);
        await Until(() => States(cats).Contains((ann.Id, id, null)));

        await Join(cat, id);
        await Remove(ann, id, cat);
        await Ended(cat);
        Assert.Equal(id, (await cats.Expect("voice.disconnected")).GetProperty("channelId").GetGuid());
        var heard = States(cats).Count;
        await Join(bob, id);
        await Task.Delay(300);
        Assert.Equal(heard, States(cats).Count);
        Assert.True(InCall(bob));
    }

    // ---- when it ends ----

    [Theory]
    [InlineData("leaves the server")]
    [InlineData("is kicked")]
    [InlineData("server deleted")]
    [InlineData("disabled")]
    [InlineData("account deleted")]
    public async Task A_private_call_ends_for_both_at_once_when_they_can_not_write_to_each_other_any_more(string how)
    {
        // In one server only, or it wouldn't end.
        var g = await _w.NewGuild(GuildRole.Member, GuildRole.Member);
        var (ann, bob) = (g.Members[0], g.Members[1]);
        var id = await Private(ann, bob);
        await using var bobs = await _w.Gateway(bob);
        await Join(ann, id);
        await Join(bob, id);
        var status = (int)(how switch
        {
            "leaves the server" => await _w.Client(ann).DeleteAsync($"/api/guilds/{g.Id}/members/@me"),
            "is kicked" => await _w.Kick(g.Owner, g, ann),
            "server deleted" => await _w.Client(g.Owner).DeleteAsync($"/api/guilds/{g.Id}"),
            "disabled" => await _w.Client(ann).PostAsync("/api/users/@me/disable", null),
            _ => await _w.Client(ann).DeleteAsync("/api/users/@me"),
        }).StatusCode;
        Assert.Equal(204, status);
        await Ended(ann);
        await Ended(bob);
        Assert.Equal(id, (await bobs.Expect("voice.disconnected")).GetProperty("channelId").GetGuid());
    }

    [Fact]
    public async Task It_also_ends_for_someone_who_was_waiting_in_it_alone()
    {
        var g = await _w.NewGuild(GuildRole.Member, GuildRole.Member);
        await Join(g.Members[1], await Private(g.Members[0], g.Members[1]));
        Assert.Equal(204, (int)(await _w.Kick(g.Owner, g, g.Members[0])).StatusCode);
        await Ended(g.Members[1]);
    }

    [Fact]
    public async Task It_goes_on_with_another_shared_server_and_in_a_group()
    {
        var g = await _w.NewGuild(GuildRole.Member, GuildRole.Member);
        var (ann, bob) = (g.Members[0], g.Members[1]);
        var other = await _w.NewGuild();
        await _w.Join(other.Id, user: ann);
        await _w.Join(other.Id, user: bob);
        var id = await Private(ann, bob);
        await Join(ann, id);
        await Join(bob, id);
        Assert.Equal(204, (int)(await _w.Kick(g.Owner, g, ann)).StatusCode);
        Assert.True(InCall(ann) && InCall(bob));

        _w.Voice.Reset();
        var group = await Group(ann, bob);
        await Join(ann, group);
        await Join(bob, group);
        Assert.Equal(204, (int)(await _w.Kick(other.Owner, other, ann)).StatusCode); // the last one
        await _w.Sweep();
        Assert.True(InCall(ann) && InCall(bob));
    }

    /// <summary>Each needs a check of the other. Holding one person's lock while waiting for the other's would never end.</summary>
    [Fact]
    public async Task Both_removed_at_the_same_time_does_not_get_stuck()
    {
        for (var round = 0; round < 5; round++)
        {
            var g = await _w.NewGuild(GuildRole.Member, GuildRole.Member);
            var (ann, bob) = (g.Members[0], g.Members[1]);
            var id = await Private(ann, bob);
            await Join(ann, id);
            await Join(bob, id);
            var both = await Task.WhenAll(_w.Kick(g.Owner, g, ann), _w.Kick(g.Owner, g, bob)).WaitAsync(TimeSpan.FromSeconds(20));
            Assert.All(both, r => Assert.Equal(204, (int)r.StatusCode));
            await Ended(ann);
            await Ended(bob);
        }
    }

    [Fact]
    public async Task Leaving_a_group_ends_the_call_also_for_the_last_one()
    {
        var g = await _w.NewGuild(GuildRole.Member, GuildRole.Member);
        var (ann, bob) = (g.Members[0], g.Members[1]);
        var id = await Group(ann, bob);
        await Join(ann, id);
        await Join(bob, id);
        await Remove(ann, id, ann);
        await Ended(ann);
        Assert.True(InCall(bob));
        await Remove(bob, id, bob);
        await Ended(bob);
    }

    [Fact]
    public async Task If_the_voice_server_can_not_be_reached_the_sweep_ends_it_later()
    {
        var g = await _w.NewGuild(GuildRole.Member, GuildRole.Member);
        var (ann, bob) = (g.Members[0], g.Members[1]);
        var id = await Private(ann, bob);
        await Join(ann, id);
        await Join(bob, id);
        _w.Voice.Down = true;
        Assert.Equal(204, (int)(await _w.Kick(g.Owner, g, ann)).StatusCode);
        _w.Voice.Down = false;
        Assert.True(InCall(ann) && InCall(bob));
        Assert.Null(await _w.VoiceState(bob)); // others see it as ended already
        await _w.Sweep();
        await Ended(ann);
        await Ended(bob);
    }

    [Fact]
    public async Task A_password_reset_ends_only_their_own_part()
    {
        var g = await _w.NewGuild(GuildRole.Member, GuildRole.Member);
        var (ann, bob) = (g.Members[0], g.Members[1]);
        var id = await Private(ann, bob);
        await Join(ann, id);
        await Join(bob, id);
        await _w.Db(db => db.Users.Where(u => u.Id == ann.Id).ExecuteUpdateAsync(s => s.SetProperty(u => u.LoginsEndPending, true)));
        using (var scope = _w.Api.Services.CreateScope()) await EndedLogins.CutAsync(scope.ServiceProvider, NullLogger.Instance, default);
        await Ended(ann);
        Assert.True(InCall(bob));
    }

    // ---- no moderators ----

    [Fact]
    public async Task A_servers_mute_does_not_count_there_and_there_is_no_lock_in()
    {
        var g = await _w.NewGuild(GuildRole.Member, GuildRole.Member);
        var (ann, bob) = (g.Members[0], g.Members[1]);
        var id = await Private(ann, bob);
        await Join(ann, id);
        await ModerationWorld.Json(await _w.Patch(g.Owner, g, ann, new { serverMuted = true, serverDeafened = true }));
        await _w.Sweep();
        Assert.Equal(new Brucecord.Application.Voice.VoiceGrants(true, true), _w.Voice.GrantsOf(ann));
        var state = (await _w.VoiceState(ann))!;
        Assert.False(state.ServerMute || state.ServerDeaf || state.RoomMute);
        // Refused with the same answer as for a room that doesn't exist, so it doesn't give the conversation away.
        async Task<string> LockIn(Guid room) => await Answer(await _w.Client(ann).PostAsJsonAsync($"/api/channels/{room}/lock-in", new { userIds = new[] { bob.Id } }));
        async Task<string> RoomMute(Guid room) => await Answer(await _w.RoomMute(g.Owner, g, ann, room));
        Assert.Equal(await LockIn(Guid.NewGuid()), await LockIn(id));
        Assert.Equal(await RoomMute(Guid.NewGuid()), await RoomMute(id));
        await _w.Disconnect(g.Owner, g, ann); // a moderator of a server they share
        Assert.True(InCall(ann));

        static async Task<string> Answer(HttpResponseMessage res)
        {
            Assert.False(res.IsSuccessStatusCode);
            return $"{(int)res.StatusCode} {JsonDocument.Parse(await res.Content.ReadAsStringAsync()).RootElement.GetProperty("detail").GetString()}";
        }
    }
}
