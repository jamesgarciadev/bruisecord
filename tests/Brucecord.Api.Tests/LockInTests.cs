using System.Net.Http.Json;
using System.Text.Json;
using Brucecord.Application.Voice;
using Brucecord.Domain;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Brucecord.Api.Tests;

/// <summary>docs/shared-lock-in-design.md, the server part: who is in which group. What anyone hears is up to the web app.</summary>
[Collection("moderation")]
public class LockInTests : IDisposable
{
    private readonly ModerationWorld _w;
    private readonly LockInGate _gate;

    public LockInTests(ModerationWorld world)
    {
        _w = world;
        _w.Voice.Reset();
        _gate = _w.Api.Services.GetRequiredService<LockInGate>();
    }

    public void Dispose() => _gate.Now = () => DateTime.UtcNow;

    private void Later(double seconds)
    {
        var before = _gate.Now;
        _gate.Now = () => before().AddSeconds(seconds);
    }

    // ---- requests ----

    private static string Url(Guid channel) => $"/api/channels/{channel}/lock-in";
    private static object Ids(params User[] users) => new { userIds = users.Select(u => u.Id) };

    private Task<HttpResponseMessage> TryStart(User by, Guid channel, params User[] picked) =>
        _w.Client(by).PostAsJsonAsync(Url(channel), Ids(picked));
    private Task<HttpResponseMessage> TryInvite(User by, Guid channel, Guid group, params User[] picked) =>
        _w.Client(by).PostAsJsonAsync($"{Url(channel)}/{group}/invites", Ids(picked));
    private Task<HttpResponseMessage> TryJoin(User by, Guid channel, Guid group) =>
        _w.Client(by).PostAsync($"{Url(channel)}/{group}/join", null);
    private Task<HttpResponseMessage> Decline(User by, Guid channel, Guid group) =>
        _w.Client(by).PostAsync($"{Url(channel)}/{group}/decline", null);
    private Task<HttpResponseMessage> Leave(User by, Guid channel, Guid group) =>
        _w.Client(by).DeleteAsync($"{Url(channel)}/{group}/me");
    private Task<HttpResponseMessage> Remove(User by, Guid channel, Guid group, User who) =>
        _w.Client(by).DeleteAsync($"{Url(channel)}/{group}/people/{who.Id}");

    private async Task<Guid> Start(User by, Guid channel, params User[] picked) =>
        (await ModerationWorld.Json(await TryStart(by, channel, picked))).GetProperty("group").GetProperty("id").GetGuid();
    private async Task Join(User by, Guid channel, Guid group) => await Ok(TryJoin(by, channel, group));
    private static async Task Ok(Task<HttpResponseMessage> request)
    {
        var res = await request;
        Assert.True(res.IsSuccessStatusCode, $"{(int)res.StatusCode} {await res.Content.ReadAsStringAsync()}");
    }
    private static async Task<int> Status(Task<HttpResponseMessage> request) => (int)(await request).StatusCode;
    private static List<string> Skipped(JsonElement result) =>
        [.. result.GetProperty("skipped").EnumerateArray().Select(s => s.GetProperty("reason").GetString()!)];

    // ---- what is saved ----

    private async Task<List<LockInGroup>> Groups(Guid channel) =>
        (await _w.Api.Services.GetRequiredService<ILockInStore>().ListAsync()).SingleOrDefault(c => c.ChannelId == channel)?.Groups ?? [];

    /// <summary>"joined", "invited" or "declined" per person, in the order given; "-" if not listed.</summary>
    private async Task<string> States(Guid channel, Guid group, params User[] users)
    {
        var people = (await Groups(channel)).SingleOrDefault(g => g.Id == group)?.People ?? [];
        return string.Join(" ", users.Select(u => people.SingleOrDefault(p => p.UserId == u.Id)?.State.ToString().ToLower() ?? "-"));
    }

    /// <summary>A server where everyone, the owner included, is in the voice channel.</summary>
    private async Task<(TestGuild G, Guid Channel, User[] All)> Call(int members)
    {
        var g = await _w.NewGuild(Enumerable.Repeat(GuildRole.Member, members).ToArray());
        User[] all = [g.Owner, .. g.Members];
        foreach (var u in all) await _w.Connect(u, g.VoiceChannelId);
        return (g, g.VoiceChannelId, all);
    }

    private static List<JsonElement> Seen(TestGateway gateway, string name) =>
        [.. gateway.Events.Where(e => e.Name == name).Select(e => e.Payload)];

    // ---- tests ----

    [Fact]
    public async Task G1_start_invites_the_picked_and_tells_them_and_the_server()
    {
        var (g, ch, all) = await Call(3);
        var (ann, bob, cy, stranger) = (all[0], all[1], all[2], (await _w.NewGuild()).Owner);
        await using var bobs = await _w.Gateway(bob);
        await using var cys = await _w.Gateway(cy);
        await using var strangers = await _w.Gateway(stranger);

        var group = await Start(ann, ch, bob);
        Assert.Equal("joined invited -", await States(ch, group, ann, bob, cy));

        var invited = await bobs.Expect("lockin.invited");
        Assert.Equal((ch, group, ann.Id), (invited.GetProperty("channelId").GetGuid(), invited.GetProperty("groupId").GetGuid(), invited.GetProperty("fromUserId").GetGuid()));
        var updated = await cys.Expect("lockin.updated");
        Assert.Equal(ch, updated.GetProperty("channelId").GetGuid());
        var seen = Assert.Single(updated.GetProperty("groups").EnumerateArray());
        Assert.Equal(ann.Id, seen.GetProperty("starterId").GetGuid());
        Assert.Equal(["joined", "invited"], seen.GetProperty("people").EnumerateArray().Select(p => p.GetProperty("state").GetString()));
        Assert.Empty(Seen(cys, "lockin.invited"));
        Assert.Empty(strangers.Events.Where(e => e.Name.StartsWith("lockin")));

        await Join(bob, ch, group);
        Assert.Equal("joined joined", await States(ch, group, ann, bob));
        await Join(bob, ch, group); // twice is fine
    }

    [Fact]
    public async Task The_groups_are_in_ready_for_a_reload_but_not_another_servers()
    {
        var (_, ch, all) = await Call(1);
        var group = await Start(all[0], ch, all[1]);
        await using var bob = await _w.Gateway(all[1]);
        var saved = Assert.Single((await bob.Expect("ready")).GetProperty("lockIns").EnumerateArray());
        Assert.Equal(ch, saved.GetProperty("channelId").GetGuid());
        Assert.Equal(group, saved.GetProperty("groups")[0].GetProperty("id").GetGuid());
        await using var stranger = await _w.Gateway((await _w.NewGuild()).Owner);
        Assert.Empty((await stranger.Expect("ready")).GetProperty("lockIns").EnumerateArray());
    }

    [Fact]
    public async Task G3_three_groups_in_one_room()
    {
        var (_, ch, u) = await Call(5);
        var groups = new List<Guid>();
        for (var i = 0; i < 6; i += 2)
        {
            groups.Add(await Start(u[i], ch, u[i + 1]));
            await Join(u[i + 1], ch, groups[^1]);
        }
        Assert.Equal(3, (await Groups(ch)).Count);
        for (var i = 0; i < 3; i++) Assert.Equal("joined joined - -", await States(ch, groups[i], u[2 * i], u[2 * i + 1], u[(2 * i + 2) % 6], u[(2 * i + 3) % 6]));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task G4_joining_two_at_once_gives_one(bool twoRooms)
    {
        for (var round = 0; round < 5; round++)
        {
            var (g, a, u) = await Call(2);
            var b = a;
            if (twoRooms)
            {
                b = await _w.NewChannel(g);
                await _w.Connect(u[1], b);
                await _w.Connect(u[2], b);
            }
            var (first, second) = (await Start(u[0], a, u[2]), await Start(u[1], b, u[2]));
            var results = await Task.WhenAll(Status(TryJoin(u[2], a, first)), Status(TryJoin(u[2], b, second)));
            // The loser is a 409, or a 404/403 if the winner had already taken them off that list.
            Assert.Single(results, r => r < 300);
            var joined = (await Groups(a)).Concat(twoRooms ? await Groups(b) : []).Count(x => x.People.Any(p => p.UserId == u[2].Id));
            Assert.Equal(1, joined);
        }
    }

    [Fact]
    public async Task G4_a_member_cannot_join_or_start_another_until_they_leave()
    {
        var (_, ch, u) = await Call(3);
        var first = await Start(u[0], ch, u[2]);
        await Join(u[2], ch, first);
        Assert.Equal(409, await Status(TryStart(u[2], ch, u[3])));
        var second = await Start(u[1], ch, u[3]);
        var result = await ModerationWorld.Json(await TryInvite(u[1], ch, second, u[2]));
        Assert.Equal(["in_another"], Skipped(result));
        Assert.Equal("-", await States(ch, second, u[2]));
        await Ok(Leave(u[2], ch, first));
        await Ok(TryInvite(u[1], ch, second, u[2]));
        await Join(u[2], ch, second);
    }

    [Fact]
    public async Task G4_someone_in_a_group_gets_a_409_for_an_older_invitation()
    {
        // Can't happen through the API, which withdraws the others; a record saved by an older version could have it.
        var (g, ch, u) = await Call(2);
        LockInPerson P(User x, LockInState s) => new() { UserId = x.Id, State = s, JoinedAt = DateTime.UtcNow };
        var (one, two) = (Guid.NewGuid(), Guid.NewGuid());
        await _w.Api.Services.GetRequiredService<ILockInStore>().SaveAsync([new LockInChannel
        {
            ChannelId = ch, GuildId = g.Id, Groups =
            [
                new() { Id = one, StarterId = u[0].Id, People = [P(u[0], LockInState.Joined), P(u[2], LockInState.Joined)] },
                new() { Id = two, StarterId = u[1].Id, People = [P(u[1], LockInState.Joined), P(u[2], LockInState.Invited)] },
            ],
        }]);
        Assert.Equal(409, await Status(TryJoin(u[2], ch, two)));
        Assert.Equal("joined", await States(ch, one, u[2]));
    }

    [Fact]
    public async Task G4b_joining_one_takes_them_off_every_other_list_also_in_another_channel()
    {
        var (g, a, u) = await Call(4);
        var b = await _w.NewChannel(g);
        await _w.Connect(u[2], b);
        await _w.Connect(u[4], b);
        var first = await Start(u[0], a, u[4]);
        var second = await Start(u[1], a, u[4], u[3]);
        var third = await Start(u[2], b, u[4]);
        await using var gateway = await _w.Gateway(u[3]);
        await Join(u[4], a, first);
        Assert.Equal("joined joined", await States(a, first, u[0], u[4]));
        Assert.Equal("joined invited -", await States(a, second, u[1], u[3], u[4]));
        Assert.Empty(await Groups(b)); // its starter was alone in it, so it ended
        for (var i = 0; i < 60 && Seen(gateway, "lockin.updated").Count < 2; i++) await Task.Delay(50);
        Assert.Equal(new[] { a, b }.Order(), Seen(gateway, "lockin.updated").Select(e => e.GetProperty("channelId").GetGuid()).Order());
        Assert.Equal(404, await Status(TryJoin(u[4], b, third)));
    }

    [Fact]
    public async Task G4b_starting_your_own_also_withdraws_your_invitations()
    {
        var (_, ch, u) = await Call(3);
        var first = await Start(u[0], ch, u[1], u[2]);
        await Start(u[1], ch, u[3]);
        Assert.Equal("joined - invited", await States(ch, first, u[0], u[1], u[2]));
    }

    [Fact]
    public async Task G4b_joining_each_others_groups_at_once_does_not_hang()
    {
        for (var round = 0; round < 5; round++)
        {
            var (g, a, u) = await Call(3);
            var b = await _w.NewChannel(g);
            foreach (var x in u) await _w.Connect(x, b);
            var (first, second) = (await Start(u[0], a, u[2], u[3]), await Start(u[1], b, u[2], u[3]));
            await Task.WhenAll(Join(u[2], a, first), Join(u[3], b, second)).WaitAsync(TimeSpan.FromSeconds(10));
            Assert.Equal("joined joined -", await States(a, first, u[0], u[2], u[3]));
            Assert.Equal("joined - joined", await States(b, second, u[1], u[2], u[3]));
        }
    }

    [Fact]
    public async Task G5_the_eleventh_is_refused_also_when_two_invite_at_once()
    {
        var (_, ch, u) = await Call(12);
        Assert.Equal(400, await Status(TryStart(u[0], ch, u[1..11])));
        Assert.Empty(await Groups(ch));
        var group = await Start(u[0], ch, u[1..9]); // nine
        await Join(u[1], ch, group);
        var results = await Task.WhenAll(Status(TryInvite(u[0], ch, group, u[10])), Status(TryInvite(u[1], ch, group, u[11])));
        Assert.Equal([200, 400], results.Order());
        Assert.Equal(10, Assert.Single(await Groups(ch)).People.Count);
    }

    [Fact]
    public async Task G6_leaving_is_immediate_and_a_drop_keeps_the_place_for_60_seconds()
    {
        var (_, ch, u) = await Call(3);
        var group = await Start(u[0], ch, u[1], u[2], u[3]);
        await Join(u[1], ch, group);
        await Ok(Leave(u[2], ch, group));
        Assert.Equal("-", await States(ch, group, u[2]));

        await _w.Drop(u[0], ch); // the starter
        await _w.Drop(u[3], ch); // only invited
        Later(50);
        await _w.Sweep();
        Assert.Equal("joined joined invited", await States(ch, group, u[0], u[1], u[3]));
        await _w.Connect(u[0], ch);
        Later(15); // 65 s after the drop
        await _w.Sweep();
        Assert.Equal("joined joined -", await States(ch, group, u[0], u[1], u[3]));
        Assert.Equal(u[0].Id, Assert.Single(await Groups(ch)).StarterId);

        await _w.Drop(u[0], ch); // a new drop starts from zero
        Later(50);
        await _w.Sweep();
        Assert.Equal("joined", await States(ch, group, u[0]));
        Later(15);
        await _w.Sweep();
        Assert.Empty(await Groups(ch)); // u1 was left alone
    }

    [Fact]
    public async Task G6_a_second_drop_right_after_coming_back_gets_its_own_60_seconds()
    {
        var (_, ch, u) = await Call(1);
        var group = await Start(u[0], ch, u[1]);
        await _w.Drop(u[1], ch);
        Later(20);
        await _w.Connect(u[1], ch); // no sweep in between
        Later(20);
        await _w.Drop(u[1], ch);
        Later(30); // 70 s after the first
        await _w.Sweep();
        Assert.Equal("joined invited", await States(ch, group, u));
    }

    [Fact]
    public async Task G6_the_time_of_the_drop_survives_an_api_restart()
    {
        var (_, ch, u) = await Call(2);
        var group = await Start(u[0], ch, u[1], u[2]);
        await _w.Drop(u[1], ch);
        using var scope = _w.Api.Services.CreateScope();
        var restarted = ActivatorUtilities.CreateInstance<LockInService>(scope.ServiceProvider, new LockInGate { Now = () => DateTime.UtcNow.AddSeconds(61) });
        await restarted.SweepAsync(default);
        Assert.Equal("joined - invited", await States(ch, group, u[0], u[1], u[2]));
    }

    /// <summary>u1 is in u0's group in A, crashed, and came back in B, where u2 is.</summary>
    private async Task<(Guid A, Guid B, Guid Held, User[] U)> CrashedInAAndNowInB()
    {
        var (g, a, u) = await Call(3);
        var b = await _w.NewChannel(g);
        var held = await Start(u[0], a, u[1], u[3]);
        await Join(u[1], a, held);
        await _w.Drop(u[1], a);
        await _w.Connect(u[1], b);
        await _w.Connect(u[2], b);
        return (a, b, held, u);
    }

    [Fact]
    public async Task G13_a_held_place_does_not_stop_them_from_being_picked_or_joining_elsewhere()
    {
        var (a, b, held, u) = await CrashedInAAndNowInB();
        var result = await ModerationWorld.Json(await TryStart(u[2], b, u[1]));
        Assert.Empty(Skipped(result));
        var group = result.GetProperty("group").GetProperty("id").GetGuid();
        Assert.Equal("joined joined", await States(a, held, u[0], u[1])); // only asked so far
        await Join(u[1], b, group);
        Assert.Equal("joined joined", await States(b, group, u[1], u[2]));
        Assert.Equal("joined - invited", await States(a, held, u[0], u[1], u[3]));
    }

    [Fact]
    public async Task G13_or_from_starting_their_own()
    {
        var (a, b, held, u) = await CrashedInAAndNowInB();
        var group = await Start(u[1], b, u[2]);
        Assert.Equal("joined invited", await States(b, group, u[1], u[2]));
        Assert.Equal("-", await States(a, held, u[1]));
    }

    [Fact]
    public async Task G13_asked_elsewhere_but_going_back_they_still_have_their_place()
    {
        var (a, b, held, u) = await CrashedInAAndNowInB();
        var group = await Start(u[2], b, u[1]);
        await _w.Connect(u[1], a);
        Later(61);
        await _w.Sweep();
        Assert.Equal("joined", await States(a, held, u[1]));
        Assert.Equal(409, await Status(TryJoin(u[1], b, group))); // really in both rooms: still one group
    }

    [Fact]
    public async Task G13_everyone_is_told_who_is_away_and_who_is_back()
    {
        var (_, ch, u) = await Call(2);
        await Start(u[0], ch, u[1], u[2]);
        await using var gateway = await _w.Gateway(u[2]);
        async Task<string> Away(int updates)
        {
            for (var i = 0; i < 60 && Seen(gateway, "lockin.updated").Count < updates; i++) await Task.Delay(50);
            var seen = Seen(gateway, "lockin.updated");
            Assert.Equal(updates, seen.Count);
            return string.Join(" ", seen[^1].GetProperty("groups")[0].GetProperty("people").EnumerateArray().Select(p => p.GetProperty("away").GetBoolean() ? "away" : "here"));
        }
        await _w.Drop(u[1], ch);
        Assert.Equal("here away here", await Away(1));
        await _w.Connect(u[1], ch);
        Assert.Equal("here here here", await Away(2));
        await _w.Drop(u[1], ch, webhook: false);
        await _w.Sweep();
        Assert.Equal("here away here", await Away(3));
    }

    [Fact]
    public async Task G6_a_second_tab_in_another_room_hides_nothing()
    {
        var (g, a, u) = await Call(2);
        var group = await Start(u[0], a, u[1], u[2]);
        await _w.Connect(u[1], await _w.NewChannel(g)); // now the one place we remember
        await _w.Drop(u[1], a);
        Assert.NotNull(Assert.Single(await Groups(a)).People.Single(p => p.UserId == u[1].Id).DroppedAt);
        Later(61);
        await _w.Sweep();
        Assert.Equal("joined - invited", await States(a, group, u[0], u[1], u[2]));
    }

    [Fact]
    public async Task G6_replacing_a_connection_in_the_same_room_is_not_a_drop()
    {
        var (_, ch, u) = await Call(1);
        await Start(u[0], ch, u[1]);
        var old = _w.Voice.Calls[(ch, u[1].Id)].Sid;
        await _w.Connect(u[1], ch);
        await _w.Webhook("participant_left", ch, u[1], old);
        Assert.All(Assert.Single(await Groups(ch)).People, p => Assert.Null(p.DroppedAt));
    }

    [Fact]
    public async Task G7_the_earliest_member_takes_over_and_the_last_one_ends_it()
    {
        var (_, ch, u) = await Call(3);
        var group = await Start(u[0], ch, u[1], u[2], u[3]);
        await Join(u[3], ch, group);
        await Join(u[1], ch, group);
        await Ok(Leave(u[0], ch, group));
        Assert.Equal(u[3].Id, Assert.Single(await Groups(ch)).StarterId);
        Assert.Equal(403, await Status(Remove(u[1], ch, group, u[2]))); // not the starter
        await Ok(Remove(u[3], ch, group, u[2]));
        await Ok(Leave(u[3], ch, group));
        Assert.Empty(await Groups(ch));
        Assert.DoesNotContain(await _w.Api.Services.GetRequiredService<ILockInStore>().ListAsync(), c => c.ChannelId == ch);
        await Ok(Leave(u[1], ch, group)); // already gone is fine
    }

    [Fact]
    public async Task G7_it_ends_when_nobody_who_joined_is_left()
    {
        var (_, ch, u) = await Call(2);
        var group = await Start(u[0], ch, u[1], u[2]);
        await Ok(Leave(u[0], ch, group));
        Assert.Empty(await Groups(ch));
    }

    [Fact]
    public async Task G8_only_people_in_that_channel_and_on_the_list()
    {
        var (g, ch, u) = await Call(2);
        var outside = await _w.Join(g.Id); // a member who isn't in the call
        var stranger = (await _w.NewGuild()).Owner;
        await _w.Connect(stranger, ch, webhook: false); // in the call although they shouldn't be, before that is corrected
        var text = await _w.NewChannel(g, "text");

        Assert.Equal(403, await Status(TryStart(outside, ch, u[1])));
        Assert.Equal(403, await Status(TryStart(stranger, ch, u[1])));
        Assert.Equal(400, await Status(TryStart(u[0], text, u[1])));
        Assert.Equal(404, await Status(TryStart(u[0], Guid.NewGuid(), u[1])));
        Assert.Equal(400, await Status(TryStart(u[0], ch)));
        Assert.Equal(400, await Status(TryStart(u[0], ch, u[0])));

        var result = await ModerationWorld.Json(await TryStart(u[0], ch, outside, stranger));
        Assert.Equal(["not_here", "not_here"], Skipped(result));
        Assert.Equal(JsonValueKind.Null, result.GetProperty("group").ValueKind); // nobody left to lock in with
        Assert.Empty(await Groups(ch));

        result = await ModerationWorld.Json(await TryStart(u[0], ch, outside, u[1]));
        Assert.Equal(["not_here"], Skipped(result));
        var group = result.GetProperty("group").GetProperty("id").GetGuid();
        Assert.Equal(403, await Status(TryJoin(u[2], ch, group))); // not on the list
        Assert.Equal(403, await Status(TryInvite(u[1], ch, group, u[2]))); // invited, hasn't joined
        Assert.Equal(403, await Status(TryInvite(outside, ch, group, u[2])));
        Assert.Equal(404, await Status(TryJoin(u[1], ch, Guid.NewGuid())));
        await _w.Drop(u[1], ch);
        Assert.Equal(403, await Status(TryJoin(u[1], ch, group)));
        Assert.Equal("joined invited", await States(ch, group, u[0], u[1]));
    }

    [Fact]
    public async Task G8_someone_kicked_can_still_leave_the_list_but_not_join()
    {
        var (g, ch, u) = await Call(2);
        var group = await Start(u[0], ch, u[1], u[2]);
        Assert.True((await _w.Kick(u[0], g, u[1])).IsSuccessStatusCode);
        Assert.Equal(403, await Status(TryJoin(u[1], ch, group)));
        await Ok(Leave(u[1], ch, group));
        Assert.Equal("joined - invited", await States(ch, group, u[0], u[1], u[2]));
    }

    [Fact]
    public async Task G10_lost_webhooks_are_repaired_and_an_unreachable_voice_server_changes_nothing()
    {
        var (_, ch, u) = await Call(2);
        var group = await Start(u[0], ch, u[1], u[2]);
        await _w.Drop(u[1], ch);
        _w.Voice.Calls[(ch, u[1].Id)] = new LiveParticipant(u[1].Id, "PA_back", new VoiceGrants(true, true)); // "joined" got lost
        Later(61);
        await _w.Sweep();
        Assert.Equal("joined invited invited", await States(ch, group, u));

        foreach (var x in u) await _w.Drop(x, ch, webhook: false); // the whole room, and every "left" got lost
        await _w.Sweep(); // notices
        _w.Voice.Down = true;
        Later(300);
        await _w.Sweep();
        Assert.Equal("joined invited invited", await States(ch, group, u));
        Assert.Equal(503, await Status(TryStart(u[1], ch, u[2])));
        _w.Voice.Down = false;
        await _w.Sweep();
        Assert.Empty(await Groups(ch));
    }

    [Fact]
    public async Task G10_a_left_webhook_while_the_voice_server_is_unreachable_is_not_a_drop_yet()
    {
        var (_, ch, u) = await Call(1);
        await Start(u[0], ch, u[1]);
        var sid = _w.Voice.Calls[(ch, u[1].Id)].Sid;
        _w.Voice.Down = true;
        await _w.Webhook("participant_left", ch, u[1], sid);
        Assert.All(Assert.Single(await Groups(ch)).People, p => Assert.Null(p.DroppedAt));
    }

    [Fact]
    public async Task G12_not_now_keeps_them_listed_and_they_can_join_later()
    {
        var (_, ch, u) = await Call(1);
        var group = await Start(u[0], ch, u[1]);
        await Ok(Decline(u[1], ch, group));
        Assert.Equal("joined declined", await States(ch, group, u));
        await Join(u[1], ch, group);
        Assert.Equal("joined joined", await States(ch, group, u));
        Assert.Equal(409, await Status(Decline(u[1], ch, group))); // a member leaves instead
    }

    [Fact]
    public async Task Declined_removed_and_picked_again_is_not_asked_again_for_five_minutes()
    {
        var (_, ch, u) = await Call(2);
        var group = await Start(u[0], ch, u[1], u[2]);
        await using var gateway = await _w.Gateway(u[1]);
        await Ok(Decline(u[1], ch, group));
        await Ok(Remove(u[0], ch, group, u[1]));
        await Ok(TryInvite(u[0], ch, group, u[1]));
        Assert.Equal("declined", await States(ch, group, u[1]));
        await Ok(Remove(u[0], ch, group, u[1]));
        Later(301);
        await Ok(TryInvite(u[0], ch, group, u[1]));
        Assert.Equal("invited", await States(ch, group, u[1]));
        await gateway.Expect("lockin.invited");
        Assert.Single(Seen(gateway, "lockin.invited"));
    }

    [Fact]
    public async Task Every_change_is_logged_so_that_a_report_from_a_call_can_be_traced()
    {
        var (_, ch, u) = await Call(2);
        var log = new Lines();
        using var scope = _w.Api.Services.CreateScope();
        var service = ActivatorUtilities.CreateInstance<LockInService>(scope.ServiceProvider, log);
        var group = (await service.StartAsync(u[0].Id, ch, [u[1].Id])).Group!.Id;
        await service.JoinAsync(u[1].Id, ch, group);
        await service.JoinAsync(u[1].Id, ch, group); // changes nothing
        _w.Voice.Calls.TryRemove((ch, u[1].Id), out _);
        await service.HandleLeftAsync(ch);
        await service.LeaveAsync(u[0].Id, ch, group);
        Assert.Equal(
        [
            $"Lock In in {ch}: {group} [{u[0].Id} Joined, {u[1].Id} Invited]",
            $"Lock In in {ch}: {group} [{u[0].Id} Joined, {u[1].Id} Joined]",
            $"Lock In in {ch}: {group} [{u[0].Id} Joined, {u[1].Id} Joined away]",
            $"Lock In in {ch}: none",
        ], log);
    }

    private class Lines : List<string>, ILogger<LockInService>
    {
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel l, EventId id, TState state, Exception? e, Func<TState, Exception?, string> text) => Add(text(state, e));
    }

    [Fact]
    public async Task Twenty_invitations_a_minute()
    {
        var (_, ch, u) = await Call(2);
        var group = await Start(u[0], ch, u[2]); // 1
        for (var i = 0; i < 19; i++)
        {
            await Ok(TryInvite(u[0], ch, group, u[1]));
            await Ok(Remove(u[0], ch, group, u[1]));
        }
        Assert.Equal(429, await Status(TryInvite(u[0], ch, group, u[1])));
        Assert.Equal("-", await States(ch, group, u[1]));
        Later(61);
        await Ok(TryInvite(u[0], ch, group, u[1]));
        Assert.Equal(["already_listed"], Skipped(await ModerationWorld.Json(await TryInvite(u[0], ch, group, u[1]))));
    }
}
