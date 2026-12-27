using System.Net.Http.Json;
using Brucecord.Application.Voice;
using Brucecord.Domain;
using Microsoft.EntityFrameworkCore;

namespace Brucecord.Api.Tests;

/// <summary>docs/room-mute-and-lock-in-design.md, part D: a moderator's mute in one voice channel.</summary>
[Collection("moderation")]
public class RoomMuteTests
{
    private static readonly VoiceGrants Everything = new(true, true);
    private static readonly VoiceGrants Muted = new(false, true);

    private readonly ModerationWorld _w;

    public RoomMuteTests(ModerationWorld world)
    {
        _w = world;
        _w.Voice.Reset();
    }

    private VoiceGrants In(User user, Guid channel) => _w.Voice.Calls[(channel, user.Id)].Grants;
    private Task<HttpResponseMessage> ServerMute(TestGuild g, User target, bool on = true) => _w.Patch(g.Owner, g, target, new { serverMuted = on });
    private static async Task<bool> Applied(Task<HttpResponseMessage> res) => (await ModerationWorld.Json(await res)).GetProperty("applied").GetBoolean();

    [Fact]
    public async Task M25_silent_in_that_room_only_also_with_two_tabs()
    {
        var g = await _w.NewGuild(GuildRole.Moderator, GuildRole.Member);
        var (mod, target) = (g.Members[0], g.Members[1]);
        var (a, b) = (g.VoiceChannelId, await _w.NewChannel(g));
        await _w.Connect(target, a);
        await _w.Connect(target, b);
        Assert.True(await Applied(_w.RoomMute(mod, g, target, a)));
        Assert.Equal((Muted, Everything), (In(target, a), In(target, b)));
        Assert.Equal((Muted, Everything), (await _w.NewTokenGrants(target, a), await _w.NewTokenGrants(target, b)));
        await _w.Sweep();
        Assert.Equal((Muted, Everything), (In(target, a), In(target, b)));

        Assert.True(await Applied(_w.RoomMute(mod, g, target, a, on: false)));
        Assert.Equal(Everything, In(target, a));
    }

    [Fact]
    public async Task M25_nobody_else_in_the_room_is_affected()
    {
        var g = await _w.NewGuild(GuildRole.Member, GuildRole.Member);
        var (target, bystander) = (g.Members[0], g.Members[1]);
        await _w.Connect(target, g.VoiceChannelId);
        await _w.Connect(bystander, g.VoiceChannelId);
        await _w.RoomMute(g.Owner, g, target);
        await _w.Sweep();
        await _w.ReportVoiceState(bystander, g.VoiceChannelId);
        Assert.Equal((Muted, Everything), (In(target, g.VoiceChannelId), In(bystander, g.VoiceChannelId)));
        Assert.Equal(Everything, await _w.NewTokenGrants(bystander, g.VoiceChannelId));
        Assert.False((await _w.VoiceState(bystander))!.RoomMute);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task M26_with_a_server_mute_too_lifting_one_leaves_them_muted(bool roomFirst)
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        await _w.Connect(target, g.VoiceChannelId);
        await _w.ReportVoiceState(target, g.VoiceChannelId);
        await _w.RoomMute(g.Owner, g, target);
        await ServerMute(g, target);
        var state = (await _w.VoiceState(target))!;
        Assert.Equal((true, true), (state.RoomMute, state.ServerMute));

        if (roomFirst) await _w.RoomMute(g.Owner, g, target, on: false); else await ServerMute(g, target, on: false);
        Assert.Equal(Muted, In(target, g.VoiceChannelId));
        Assert.Equal(Muted, await _w.NewTokenGrants(target, g.VoiceChannelId));
        state = (await _w.VoiceState(target))!;
        Assert.Equal((!roomFirst, roomFirst), (state.RoomMute, state.ServerMute));

        if (roomFirst) await ServerMute(g, target, on: false); else await _w.RoomMute(g.Owner, g, target, on: false);
        Assert.Equal(Everything, In(target, g.VoiceChannelId));
    }

    [Fact]
    public async Task M26_a_deafen_on_top_is_kept_and_lifting_it_leaves_the_room_mute()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        await _w.Connect(target, g.VoiceChannelId);
        await _w.Patch(g.Owner, g, target, new { serverDeafened = true });
        await _w.RoomMute(g.Owner, g, target);
        Assert.Equal(new VoiceGrants(false, false), In(target, g.VoiceChannelId));
        await _w.Patch(g.Owner, g, target, new { serverDeafened = false });
        Assert.Equal(Muted, In(target, g.VoiceChannelId));
    }

    [Theory]
    [InlineData("room")]
    [InlineData("server")]
    [InlineData("kicked")]
    public async Task M27_leaving_and_coming_back_does_not_shake_it_off(string left)
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        var sid = await _w.Connect(target, g.VoiceChannelId);
        await _w.RoomMute(g.Owner, g, target);
        if (left == "room")
        {
            _w.Voice.Calls.Clear();
            await _w.Webhook("participant_left", g.VoiceChannelId, target, sid);
        }
        else
        {
            if (left == "server") Assert.True((await _w.Client(target).DeleteAsync($"/api/guilds/{g.Id}/members/@me")).IsSuccessStatusCode);
            else Assert.True((await _w.Kick(g.Owner, g, target)).IsSuccessStatusCode);
            var invite = await ModerationWorld.Json(await _w.Client(g.Owner).PostAsJsonAsync($"/api/guilds/{g.Id}/invites", new { }));
            await ModerationWorld.Json(await _w.Client(target).PostAsync($"/api/invites/{invite.GetProperty("code").GetString()}/accept", null));
        }
        Assert.Equal(Muted, await _w.NewTokenGrants(target, g.VoiceChannelId));
        await _w.Connect(target, g.VoiceChannelId);
        await _w.ReportVoiceState(target, g.VoiceChannelId);
        Assert.Equal(Muted, In(target, g.VoiceChannelId));
        Assert.True((await _w.VoiceState(target))!.RoomMute);
    }

    [Fact]
    public async Task M28_an_old_token_is_corrected_on_joining_and_the_sweep_repairs_a_failed_call()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        Assert.True(await Applied(_w.RoomMute(g.Owner, g, target))); // not in a call: nothing to apply
        await _w.Connect(target, g.VoiceChannelId, Everything);
        Assert.Equal(Muted, In(target, g.VoiceChannelId));

        _w.Voice.Down = true;
        Assert.False(await Applied(_w.RoomMute(g.Owner, g, target, on: false)));
        _w.Voice.Down = false;
        Assert.Equal(Muted, In(target, g.VoiceChannelId));
        await _w.Sweep();
        Assert.Equal(Everything, In(target, g.VoiceChannelId));
    }

    [Fact]
    public async Task Repeating_it_retries_the_voice_server_and_logs_once_with_the_channel()
    {
        var g = await _w.NewGuild(GuildRole.Moderator, GuildRole.Member);
        var (mod, target) = (g.Members[0], g.Members[1]);
        await _w.Connect(target, g.VoiceChannelId);
        _w.Voice.Down = true;
        Assert.False(await Applied(_w.RoomMute(mod, g, target)));
        _w.Voice.Down = false;
        Assert.True(await Applied(_w.RoomMute(mod, g, target)));
        Assert.Equal(Muted, In(target, g.VoiceChannelId));
        await _w.RoomMute(mod, g, target, on: false);
        await _w.RoomMute(mod, g, target, on: false);

        var log = await _w.Audit(mod, g); // a voice action, so a Moderator sees it
        Assert.Equal(["member.room_unmute", "member.room_mute"], log.Select(e => e.GetProperty("action").GetString()));
        Assert.All(log, e => Assert.Equal(g.VoiceChannelId, e.GetProperty("channelId").GetGuid()));
        var name = await _w.Read(db => db.Channels.Where(c => c.Id == g.VoiceChannelId).Select(c => c.Name).SingleAsync());
        Assert.All(log, e => Assert.Equal(name, e.GetProperty("changes").GetProperty("channel").GetString()));
    }

    public static TheoryData<GuildRole, GuildRole> RolePairs()
    {
        var data = new TheoryData<GuildRole, GuildRole>();
        foreach (var actor in Enum.GetValues<GuildRole>()) foreach (var target in Enum.GetValues<GuildRole>()) data.Add(actor, target);
        return data;
    }

    [Theory, MemberData(nameof(RolePairs))]
    public async Task M29_only_a_moderator_or_higher_and_only_on_a_lower_rank(GuildRole actorRole, GuildRole targetRole)
    {
        var g = await _w.NewGuild();
        var actor = actorRole == GuildRole.Owner ? g.Owner : await _w.Join(g.Id, actorRole);
        var target = targetRole == GuildRole.Owner ? g.Owner : await _w.Join(g.Id, targetRole);
        await _w.Connect(target, g.VoiceChannelId);
        var allowed = actorRole > targetRole && actorRole >= GuildRole.Moderator;
        Assert.Equal(allowed ? 200 : 403, (int)(await _w.RoomMute(actor, g, target)).StatusCode);
        Assert.Equal(allowed ? Muted : Everything, In(target, g.VoiceChannelId));
        Assert.Equal(allowed ? 1 : 0, (await _w.Audit(g.Owner, g)).Count);
    }

    [Fact]
    public async Task M29_nobody_lifts_their_own_and_other_servers_and_text_channels_are_refused()
    {
        var g = await _w.NewGuild(GuildRole.Moderator);
        var other = await _w.NewGuild();
        var mod = g.Members[0];
        await _w.RoomMute(g.Owner, g, mod);
        Assert.Equal(403, (int)(await _w.RoomMute(mod, g, mod, on: false)).StatusCode);
        Assert.Equal(403, (int)(await _w.RoomMute(other.Owner, g, mod, on: false)).StatusCode);
        Assert.Equal(400, (int)(await _w.RoomMute(g.Owner, g, mod, other.VoiceChannelId)).StatusCode);
        Assert.Equal(400, (int)(await _w.RoomMute(g.Owner, g, mod, await _w.NewChannel(g, "text"))).StatusCode);
        Assert.Equal(404, (int)(await _w.RoomMute(g.Owner, g, other.Owner)).StatusCode);
        Assert.Equal(Muted, await _w.NewTokenGrants(mod, g.VoiceChannelId));
    }

    [Fact]
    public async Task M30_their_own_mute_is_untouched_and_others_see_the_change_live()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        await _w.Connect(target, g.VoiceChannelId);
        await _w.ReportVoiceState(target, g.VoiceChannelId);
        await using var watcher = await _w.Gateway(g.Owner);
        await _w.RoomMute(g.Owner, g, target);
        var seen = await watcher.Expect("voice.state.updated");
        Assert.True(seen.GetProperty("roomMute").GetBoolean());
        Assert.False(seen.GetProperty("serverMute").GetBoolean());
        Assert.False(seen.GetProperty("selfMute").GetBoolean());
        await _w.ReportVoiceState(target, g.VoiceChannelId); // the app's heartbeat must not clear it
        Assert.True((await _w.VoiceState(target))!.RoomMute);
        await _w.RoomMute(g.Owner, g, target, on: false);
        var state = (await _w.VoiceState(target))!;
        Assert.Equal((false, false, false), (state.RoomMute, state.ServerMute, state.SelfMute));
    }

    [Fact]
    public async Task The_heartbeat_repairs_what_others_see()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        await _w.ReportVoiceState(target, g.VoiceChannelId);
        await _w.Db(async db => // saved, but the state was never updated: the API stopped in between
        {
            db.ChannelRestrictions.Add(new ChannelRestriction { ChannelId = g.VoiceChannelId, UserId = target.Id });
            await db.SaveChangesAsync();
        });
        await using var watcher = await _w.Gateway(g.Owner);
        await _w.ReportVoiceState(target, g.VoiceChannelId);
        Assert.True((await watcher.Expect("voice.state.updated")).GetProperty("roomMute").GetBoolean());
    }

    [Fact]
    public async Task A_state_for_another_channel_is_not_marked()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        var b = await _w.NewChannel(g);
        await _w.Connect(target, b);
        await _w.ReportVoiceState(target, b);
        await _w.RoomMute(g.Owner, g, target, g.VoiceChannelId);
        Assert.False((await _w.VoiceState(target))!.RoomMute);
        await _w.ReportVoiceState(target, g.VoiceChannelId);
        Assert.True((await _w.VoiceState(target))!.RoomMute);
    }

    [Fact]
    public async Task Moving_does_not_carry_it_along()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        var b = await _w.NewChannel(g);
        await _w.Connect(target, g.VoiceChannelId);
        await _w.RoomMute(g.Owner, g, target);
        await using var gateway = await _w.Gateway(target);
        var move = _w.Move(g.Owner, g, target, g.VoiceChannelId, b);
        await gateway.Expect("voice.moved");
        _w.Voice.Calls.TryRemove((g.VoiceChannelId, target.Id), out _);
        await _w.Connect(target, b);
        Assert.Equal("moved", (await ModerationWorld.Json(await move)).GetProperty("outcome").GetString());
        Assert.Equal(Everything, In(target, b));
    }

    [Fact]
    public async Task Deleting_the_channel_deletes_its_mutes()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var b = await _w.NewChannel(g);
        await _w.RoomMute(g.Owner, g, g.Members[0], b);
        Assert.True(await _w.Read(db => db.ChannelRestrictions.AnyAsync(r => r.ChannelId == b)));
        Assert.True((await _w.Client(g.Owner).DeleteAsync($"/api/channels/{b}")).IsSuccessStatusCode);
        Assert.False(await _w.Read(db => db.ChannelRestrictions.AnyAsync(r => r.ChannelId == b)));
    }
}
