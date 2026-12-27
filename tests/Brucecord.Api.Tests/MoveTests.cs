using System.Net.Http.Json;
using System.Text.Json;
using Brucecord.Application.Voice;
using Brucecord.Domain;

namespace Brucecord.Api.Tests;

/// <summary>docs/moderation-design.md, slice C: moving someone to another voice channel.</summary>
[Collection("moderation")]
public class MoveTests
{
    private readonly ModerationWorld _w;

    public MoveTests(ModerationWorld world)
    {
        _w = world;
        _w.Voice.Reset();
        _w.Live.FailRemovals = 0;
    }

    private Task<Guid> NewChannel(TestGuild g, string type = "voice") => _w.NewChannel(g, type);

    private void Drop(User user, Guid channel) => _w.Voice.Calls.TryRemove((channel, user.Id), out _);
    private bool In(User user, Guid channel) => _w.Voice.Calls.ContainsKey((channel, user.Id));

    private static async Task<string> Outcome(Task<HttpResponseMessage> move) =>
        (await ModerationWorld.Json(await move)).GetProperty("outcome").GetString()!;

    /// <summary>What a normal app does when told to move.</summary>
    private async Task Follow(TestGateway gateway, User user, TimeSpan? connecting = null)
    {
        var e = await gateway.Expect("voice.moved");
        Drop(user, e.GetProperty("fromChannelId").GetGuid());
        await Task.Delay(connecting ?? TimeSpan.Zero);
        await _w.Connect(user, e.GetProperty("toChannelId").GetGuid());
    }

    [Fact]
    public void The_limits_are_5_seconds_to_leave_and_10_to_arrive() =>
        Assert.Equal((TimeSpan.FromSeconds(5), TimeSpan.FromSeconds(10)), (new VoiceMoveTimings().Leave, new VoiceMoveTimings().Arrive));

    [Fact]
    public async Task A_move_is_logged_once_with_both_channels_and_the_result()
    {
        var g = await _w.NewGuild(GuildRole.Moderator, GuildRole.Member);
        var (mod, target) = (g.Members[0], g.Members[1]);
        var to = await NewChannel(g);
        await _w.Connect(target, g.VoiceChannelId);
        await using var gateway = await _w.Gateway(target);
        var move = _w.Move(mod, g, target, g.VoiceChannelId, to);
        await Follow(gateway, target);
        Assert.Equal("moved", await Outcome(move));
        Assert.Equal(to, Assert.Single(_w.Voice.Calls.Keys).Channel);

        var entry = Assert.Single(await _w.Audit(mod, g)); // a voice action, so a Moderator sees it
        Assert.Equal("member.voice_move", entry.GetProperty("action").GetString());
        Assert.Equal(g.VoiceChannelId, entry.GetProperty("channelId").GetGuid());
        var changes = entry.GetProperty("changes");
        Assert.Equal("moved", changes.GetProperty("outcome").GetString());
        Assert.NotEqual(changes.GetProperty("from").GetString(), changes.GetProperty("to").GetString());
    }

    [Fact]
    public async Task What_makes_no_sense_or_is_not_allowed_is_refused_and_the_person_hears_nothing()
    {
        var g = await _w.NewGuild(GuildRole.Moderator, GuildRole.Member, GuildRole.Moderator);
        var other = await _w.NewGuild();
        var (mod, target, peer) = (g.Members[0], g.Members[1], g.Members[2]);
        var (here, to, text) = (g.VoiceChannelId, await NewChannel(g), await NewChannel(g, "text"));
        await _w.Connect(target, here);
        await _w.Connect(peer, here);
        await using var gateway = await _w.Gateway(target);

        async Task<int> Status(User actor, User who, Guid from, Guid dest) => (int)(await _w.Move(actor, g, who, from, dest)).StatusCode;
        Assert.Equal(403, await Status(target, mod, here, to));
        Assert.Equal(403, await Status(mod, peer, here, to));
        Assert.Equal(403, await Status(mod, mod, here, to));
        Assert.Equal(403, await Status(other.Owner, target, here, to));
        Assert.Equal(400, await Status(mod, target, here, here));
        Assert.Equal(400, await Status(mod, target, here, text));
        Assert.Equal(400, await Status(mod, target, here, other.VoiceChannelId));
        Assert.Equal(400, await Status(mod, target, other.VoiceChannelId, to));
        Assert.Equal(409, await Status(mod, target, to, here)); // not in that one
        _w.Voice.Down = true;
        Assert.Equal(502, await Status(mod, target, here, to));
        _w.Voice.Down = false;

        Assert.True(In(target, here));
        Assert.DoesNotContain(gateway.Events, e => e.Name == "voice.moved");
        Assert.Empty(await _w.Audit(g.Owner, g));
    }

    [Fact]
    public async Task M19_only_the_named_channel_is_left()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        var (second, to) = (await NewChannel(g), await NewChannel(g));
        await _w.Connect(target, g.VoiceChannelId);
        await _w.Connect(target, second);
        await using var gateway = await _w.Gateway(target);
        var move = _w.Move(g.Owner, g, target, g.VoiceChannelId, to);
        await Follow(gateway, target);
        Assert.Equal("moved", await Outcome(move));
        Assert.Equal((false, true, true), (In(target, g.VoiceChannelId), In(target, second), In(target, to)));
    }

    [Fact]
    public async Task M20_a_muted_person_arrives_muted_and_nothing_waits_for_the_move()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        var to = await NewChannel(g);
        await _w.Patch(g.Owner, g, target, new { serverMuted = true });
        await _w.Connect(target, g.VoiceChannelId);
        await using var gateway = await _w.Gateway(target);
        var move = _w.Move(g.Owner, g, target, g.VoiceChannelId, to);
        await gateway.Expect("voice.moved");

        // Still in the old channel, so the move is waiting. Joining and moderating must not.
        await _w.Connect(target, to).WaitAsync(ModerationWorld.Timings.Leave / 2);
        Assert.Equal(new VoiceGrants(false, true), _w.Voice.Calls[(to, target.Id)].Grants);
        await _w.Patch(g.Owner, g, target, new { serverDeafened = true }).WaitAsync(ModerationWorld.Timings.Leave / 2);
        Assert.False(move.IsCompleted);
        Assert.Equal(new VoiceGrants(false, false), _w.Voice.Calls[(to, target.Id)].Grants);
        Assert.Equal("moved", await Outcome(move));
        Assert.False(In(target, g.VoiceChannelId)); // this app never left by itself
    }

    [Fact]
    public async Task M21_an_app_that_ignores_the_move_is_removed_but_not_before_its_time()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        var to = await NewChannel(g);
        await _w.Connect(target, g.VoiceChannelId);
        var move = _w.Move(g.Owner, g, target, g.VoiceChannelId, to);
        await Task.Delay(ModerationWorld.Timings.Leave / 2);
        Assert.True(In(target, g.VoiceChannelId));
        await Task.Delay(ModerationWorld.Timings.Leave); // halfway between the two limits
        Assert.False(In(target, g.VoiceChannelId)); // removed when leaving is overdue, not when the move is over
        Assert.False(move.IsCompleted);
        Assert.Equal("left", await Outcome(move));
        Assert.Empty(_w.Voice.Calls);
        Assert.Equal("left", Assert.Single(await _w.Audit(g.Owner, g)).GetProperty("changes").GetProperty("outcome").GetString());
    }

    [Fact]
    public async Task M22_someone_who_left_and_came_back_is_left_alone()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        var to = await NewChannel(g);
        await _w.Connect(target, g.VoiceChannelId);
        await using var gateway = await _w.Gateway(target);
        var move = _w.Move(g.Owner, g, target, g.VoiceChannelId, to);
        await gateway.Expect("voice.moved");
        Drop(target, g.VoiceChannelId);
        var sid = await _w.Connect(target, g.VoiceChannelId);
        Assert.Equal("returned", await Outcome(move));
        Assert.Equal(sid, Assert.Single(_w.Voice.Calls.Values).Sid);
    }

    [Fact]
    public async Task M23_arriving_after_8_of_the_10_seconds_counts()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        var to = await NewChannel(g);
        await _w.Connect(target, g.VoiceChannelId);
        await using var gateway = await _w.Gateway(target);
        var move = _w.Move(g.Owner, g, target, g.VoiceChannelId, to);
        await Follow(gateway, target, ModerationWorld.Timings.Arrive * 0.8);
        Assert.Equal("moved", await Outcome(move));
    }

    [Fact]
    public async Task M24_two_moderators_at_once_give_one_move_and_two_true_answers()
    {
        var g = await _w.NewGuild(GuildRole.Moderator, GuildRole.Moderator, GuildRole.Member);
        var target = g.Members[2];
        Guid[] to = [await NewChannel(g), await NewChannel(g)];
        await _w.Connect(target, g.VoiceChannelId);
        await using var gateway = await _w.Gateway(target);
        Task<HttpResponseMessage>[] moves = [.. to.Select((t, i) => _w.Move(g.Members[i], g, target, g.VoiceChannelId, t))];
        await Follow(gateway, target);
        var answers = await Task.WhenAll(moves);

        var winner = Assert.Single(Enumerable.Range(0, 2), i => answers[i].IsSuccessStatusCode);
        Assert.Equal(409, (int)answers[1 - winner].StatusCode);
        Assert.Equal("moved", await Outcome(moves[winner]));
        Assert.Equal(to[winner], Assert.Single(_w.Voice.Calls.Keys).Channel);
        Assert.Single(gateway.Events, e => e.Name == "voice.moved");
        Assert.Single(await _w.Audit(g.Owner, g));

        // And it isn't stuck: the next move works.
        var back = _w.Move(g.Members[0], g, target, to[winner], g.VoiceChannelId);
        while (gateway.Events.Count(e => e.Name == "voice.moved") < 2 && !back.IsCompleted) await Task.Delay(20);
        await _w.Connect(target, g.VoiceChannelId);
        Drop(target, to[winner]);
        Assert.Equal("moved", await Outcome(back));
    }

    [Fact]
    public async Task Already_being_in_the_target_in_another_tab_is_not_an_arrival()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        var to = await NewChannel(g);
        await _w.Connect(target, g.VoiceChannelId);
        await _w.Connect(target, to);
        await using var gateway = await _w.Gateway(target);
        var move = _w.Move(g.Owner, g, target, g.VoiceChannelId, to);
        await gateway.Expect("voice.moved");
        Drop(target, g.VoiceChannelId);
        await Task.Delay(ModerationWorld.Timings.Leave / 2);
        Assert.False(move.IsCompleted);
        await _w.Connect(target, to);
        Assert.Equal("moved", await Outcome(move));
    }

    [Theory]
    [InlineData(1, "left")] // a hiccup: the next look finds out what really happened
    [InlineData(int.MaxValue, "left")]
    public async Task A_redis_failure_while_removing_the_old_connection_still_ends_in_one_log_entry(int failures, string outcome)
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        var to = await NewChannel(g);
        await _w.Connect(target, g.VoiceChannelId);
        _w.Live.FailRemovals = failures;
        Assert.Equal(outcome, await Outcome(_w.Move(g.Owner, g, target, g.VoiceChannelId, to)));
        Assert.NotEqual(failures, _w.Live.FailRemovals); // it did fail
        Assert.Empty(_w.Voice.Calls);
        Assert.Equal(outcome, Assert.Single(await _w.Audit(g.Owner, g)).GetProperty("changes").GetProperty("outcome").GetString());
    }

    [Fact]
    public async Task When_the_voice_server_goes_away_midway_the_answer_is_unknown()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        var to = await NewChannel(g);
        await _w.Connect(target, g.VoiceChannelId);
        await using var gateway = await _w.Gateway(target);
        var move = _w.Move(g.Owner, g, target, g.VoiceChannelId, to);
        await gateway.Expect("voice.moved");
        _w.Voice.Down = true;
        Assert.Equal("unknown", await Outcome(move));
        _w.Voice.Down = false;
    }
}
