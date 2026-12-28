using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Brucecord.Application.Voice;
using Brucecord.Domain;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace Brucecord.Api.Tests;

/// <summary>docs/moderation-design.md, slice A. M11 and M12 need a real voice server and live in the browser harness.</summary>
[Collection("moderation")]
public class ModerationTests
{
    private static readonly VoiceGrants Everything = new(true, true);
    private static readonly VoiceGrants Muted = new(false, true);
    private static readonly VoiceGrants Deafened = new(false, false);

    private readonly ModerationWorld _w;

    public ModerationTests(ModerationWorld world)
    {
        _w = world;
        _w.Voice.Reset();
    }

    private Task<HttpResponseMessage> Mute(User actor, TestGuild g, User target, bool on = true) =>
        _w.Patch(actor, g, target, new { serverMuted = on });

    private Task<HttpResponseMessage> Deafen(User actor, TestGuild g, User target, bool on = true) =>
        _w.Patch(actor, g, target, new { serverDeafened = on });

    private Task Sweep() => _w.Sweep();
    private Task<VoiceGrants> NewTokenGrants(User user, Guid channelId) => _w.NewTokenGrants(user, channelId);

    // ---- M1 ----

    public static TheoryData<GuildRole, GuildRole, string> RolePairs()
    {
        var data = new TheoryData<GuildRole, GuildRole, string>();
        foreach (var actor in Enum.GetValues<GuildRole>())
            foreach (var target in Enum.GetValues<GuildRole>())
                foreach (var action in new[] { "mute", "deafen", "disconnect", "kick" })
                    data.Add(actor, target, action);
        return data;
    }

    /// <summary>There is one owner, so owner/owner is the owner acting on themselves.</summary>
    [Theory, MemberData(nameof(RolePairs))]
    public async Task M1_only_a_high_enough_rank_acts_on_a_lower_one(GuildRole actorRole, GuildRole targetRole, string action)
    {
        var g = await _w.NewGuild();
        var actor = actorRole == GuildRole.Owner ? g.Owner : await _w.Join(g.Id, actorRole);
        var target = targetRole == GuildRole.Owner ? g.Owner : await _w.Join(g.Id, targetRole);
        await _w.Connect(target, g.VoiceChannelId);

        var res = action switch
        {
            "mute" => await Mute(actor, g, target),
            "deafen" => await Deafen(actor, g, target),
            "disconnect" => await _w.Disconnect(actor, g, target),
            _ => await _w.Kick(actor, g, target),
        };

        var allowed = actorRole > targetRole && actorRole >= (action == "kick" ? GuildRole.Admin : GuildRole.Moderator);
        if (allowed) Assert.True(res.IsSuccessStatusCode, $"{(int)res.StatusCode}");
        else Assert.Equal(403, (int)res.StatusCode);
        Assert.Equal(allowed, _w.Voice.GrantsOf(target) != Everything);
        Assert.Equal(allowed ? 1 : 0, (await _w.Audit(g.Owner, g)).Count);
    }

    [Theory]
    [InlineData("mute")]
    [InlineData("disconnect")]
    [InlineData("kick")]
    public async Task M1_nobody_acts_on_themselves(string action)
    {
        var g = await _w.NewGuild(GuildRole.Admin);
        var me = g.Members[0];
        await _w.Connect(me, g.VoiceChannelId);
        var res = action switch
        {
            "mute" => await Mute(me, g, me),
            "disconnect" => await _w.Disconnect(me, g, me),
            _ => await _w.Kick(me, g, me),
        };
        Assert.Equal(403, (int)res.StatusCode);
    }

    [Fact]
    public async Task M1_an_outsider_or_another_servers_admin_can_do_nothing()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var other = await _w.NewGuild(GuildRole.Admin);
        await _w.Connect(g.Members[0], g.VoiceChannelId);
        Assert.Equal(403, (int)(await Mute(other.Members[0], g, g.Members[0])).StatusCode);
        Assert.Equal(403, (int)(await _w.Disconnect(other.Members[0], g, g.Members[0])).StatusCode);
        Assert.Equal(403, (int)(await _w.Client(other.Members[0]).GetAsync($"/api/guilds/{g.Id}/audit-log")).StatusCode);
    }

    // ---- M2, M3 ----

    [Fact]
    public async Task M2_mute_and_deafen_apply_live_and_undeafen_keeps_a_separate_mute()
    {
        var g = await _w.NewGuild(GuildRole.Moderator, GuildRole.Member);
        var (mod, target) = (g.Members[0], g.Members[1]);
        await _w.Connect(target, g.VoiceChannelId);
        await _w.ReportVoiceState(target, g.VoiceChannelId);

        var res = await ModerationWorld.Json(await Mute(mod, g, target));
        Assert.True(res.GetProperty("applied").GetBoolean());
        Assert.True(res.GetProperty("member").GetProperty("serverMuted").GetBoolean());
        Assert.Equal(Muted, _w.Voice.GrantsOf(target));
        Assert.True((await _w.VoiceState(target))!.ServerMute);

        await Deafen(mod, g, target);
        Assert.Equal(Deafened, _w.Voice.GrantsOf(target));
        await Deafen(mod, g, target, on: false);
        Assert.Equal(Muted, _w.Voice.GrantsOf(target));
        await Mute(mod, g, target, on: false);
        Assert.Equal(Everything, _w.Voice.GrantsOf(target));

        var state = (await _w.VoiceState(target))!;
        Assert.False(state.ServerMute || state.ServerDeaf);
        Assert.False(state.SelfMute); // rule 5: their own setting is never touched
    }

    [Fact]
    public async Task M2_deafen_alone_counts_as_muted_everywhere()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        await _w.Connect(target, g.VoiceChannelId);
        await _w.ReportVoiceState(target, g.VoiceChannelId);
        await Deafen(g.Owner, g, target);
        Assert.Equal(Deafened, _w.Voice.GrantsOf(target));
        var state = (await _w.VoiceState(target))!;
        Assert.True(state.ServerMute && state.ServerDeaf);
    }

    [Fact]
    public async Task M2_a_mute_only_reaches_calls_in_that_server()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var other = await _w.NewGuild();
        var target = g.Members[0];
        await _w.Join(other.Id, user: target);
        await _w.Connect(target, other.VoiceChannelId);
        await Mute(g.Owner, g, target);
        Assert.Equal(Everything, _w.Voice.GrantsOf(target));
        Assert.Equal(409, (int)(await _w.Disconnect(g.Owner, g, target)).StatusCode);
        Assert.NotNull(_w.Voice.GrantsOf(target));
    }

    [Fact]
    public async Task M3_a_new_token_carries_the_restriction()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        Assert.Equal(Everything, await NewTokenGrants(target, g.VoiceChannelId));
        await Mute(g.Owner, g, target);
        Assert.Equal(Muted, await NewTokenGrants(target, g.VoiceChannelId));
        await Deafen(g.Owner, g, target);
        Assert.Equal(Deafened, await NewTokenGrants(target, g.VoiceChannelId));
    }

    [Fact]
    public async Task A_new_server_reaches_its_owner_together_with_its_channels()
    {
        var owner = await _w.NewUser();
        await using var gateway = await _w.Gateway(owner);
        await gateway.Expect("ready");
        var made = await ModerationWorld.Json(await _w.Client(owner).PostAsJsonAsync("/api/guilds", new { name = "Fresh" }));
        var sent = await gateway.Expect("guild.joined");
        Assert.Equal(made.GetProperty("id").GetGuid(), sent.GetProperty("guild").GetProperty("id").GetGuid());
        Assert.Equal(["Text Channels", "Voice Channels", "general", "General"],
            sent.GetProperty("channels").EnumerateArray().Select(c => c.GetProperty("name").GetString()));
    }

    [Fact]
    public async Task M3_outsiders_and_disabled_accounts_get_no_token()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var path = $"/api/voice/{g.VoiceChannelId}/token";
        Assert.Equal(403, (int)(await _w.Client(await _w.NewUser()).PostAsync(path, null)).StatusCode);
        await Disable(g.Members[0]);
        Assert.Equal(401, (int)(await _w.Client(g.Members[0]).PostAsync(path, null)).StatusCode); // refused before it gets that far
    }

    // ---- M4 ----

    [Fact]
    public async Task M4_joining_with_an_old_token_is_corrected()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        await Mute(g.Owner, g, g.Members[0]);
        await _w.Connect(g.Members[0], g.VoiceChannelId, Everything);
        Assert.Equal(Muted, _w.Voice.GrantsOf(g.Members[0]));

        var outsider = await _w.NewUser();
        await _w.Connect(outsider, g.VoiceChannelId, Everything);
        Assert.Null(_w.Voice.GrantsOf(outsider));
    }

    // ---- M5 ----

    [Fact]
    public async Task M5_a_mute_saved_while_the_voice_server_is_down_is_applied_by_the_sweep()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        await _w.Connect(target, g.VoiceChannelId);
        _w.Voice.Down = true;
        var res = await ModerationWorld.Json(await Mute(g.Owner, g, target));
        Assert.False(res.GetProperty("applied").GetBoolean());
        Assert.True(res.GetProperty("member").GetProperty("serverMuted").GetBoolean());

        await Sweep(); // still down: must not throw
        _w.Voice.Down = false;
        Assert.Equal(Everything, _w.Voice.GrantsOf(target));
        await Sweep();
        Assert.Equal(Muted, _w.Voice.GrantsOf(target));
    }

    [Fact]
    public async Task M5_repeating_a_mute_reports_and_retries_the_real_state()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        await _w.Connect(target, g.VoiceChannelId);
        _w.Voice.Down = true;
        await Mute(g.Owner, g, target);

        var stillDown = await ModerationWorld.Json(await Mute(g.Owner, g, target));
        Assert.False(stillDown.GetProperty("applied").GetBoolean());
        _w.Voice.Down = false;
        var back = await ModerationWorld.Json(await Mute(g.Owner, g, target));
        Assert.True(back.GetProperty("applied").GetBoolean());
        Assert.Equal(Muted, _w.Voice.GrantsOf(target));
        Assert.Single(await _w.Audit(g.Owner, g));
    }

    [Fact]
    public async Task M5_the_sweep_catches_missed_webhooks()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        await Mute(g.Owner, g, target);
        var outsider = await _w.NewUser();
        await _w.Connect(target, g.VoiceChannelId, webhook: false);
        await _w.Connect(outsider, g.VoiceChannelId, webhook: false);
        await Sweep();
        Assert.Equal(Muted, _w.Voice.GrantsOf(target));
        Assert.Null(_w.Voice.GrantsOf(outsider));
        // It also learned where the target is, so acting on them works.
        Assert.True((await _w.Disconnect(g.Owner, g, target)).IsSuccessStatusCode);
        Assert.Null(_w.Voice.GrantsOf(target));
    }

    [Fact]
    public async Task M5_a_disconnect_that_cannot_reach_the_voice_server_is_502_and_leaves_no_trace()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        await _w.Connect(g.Members[0], g.VoiceChannelId);
        await _w.ReportVoiceState(g.Members[0], g.VoiceChannelId);
        _w.Voice.Down = true;
        Assert.Equal(502, (int)(await _w.Disconnect(g.Owner, g, g.Members[0])).StatusCode);
        Assert.Empty(await _w.Audit(g.Owner, g));
        Assert.NotNull(await _w.VoiceState(g.Members[0]));
    }

    [Fact]
    public async Task M5_a_kick_works_while_the_voice_server_is_down_and_the_sweep_finishes_it()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        await _w.Connect(g.Members[0], g.VoiceChannelId);
        _w.Voice.Down = true;
        Assert.True((await _w.Kick(g.Owner, g, g.Members[0])).IsSuccessStatusCode);
        _w.Voice.Down = false;
        await Sweep();
        Assert.Null(_w.Voice.GrantsOf(g.Members[0]));
    }

    // ---- M6 ----

    [Fact]
    public async Task M6_disconnect_uses_the_voice_servers_room_not_the_clients_claim()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        var second = await ModerationWorld.Json(await _w.Client(g.Owner)
            .PostAsJsonAsync($"/api/guilds/{g.Id}/channels", new { name = "Second", type = "voice" }));
        await _w.Connect(target, g.VoiceChannelId);
        await _w.ReportVoiceState(target, second.GetProperty("id").GetGuid());
        await using var gateway = await _w.Gateway(target);

        Assert.True((await _w.Disconnect(g.Owner, g, target)).IsSuccessStatusCode);

        Assert.Null(_w.Voice.GrantsOf(target));
        Assert.Null(await _w.VoiceState(target));
        Assert.Equal("disconnected", (await gateway.Expect("voice.disconnected")).GetProperty("reason").GetString());
        var entry = Assert.Single(await _w.Audit(g.Owner, g));
        Assert.Equal("member.voice_disconnect", entry.GetProperty("action").GetString());
        Assert.Equal(g.VoiceChannelId, entry.GetProperty("channelId").GetGuid());
    }

    // ---- M7 ----

    [Fact]
    public async Task M7_kick_ends_everything()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        var code = (await ModerationWorld.Json(await _w.Client(target)
            .PostAsJsonAsync($"/api/guilds/{g.Id}/invites", new { }))).GetProperty("code").GetString();
        await _w.Connect(target, g.VoiceChannelId);
        await _w.ReportVoiceState(target, g.VoiceChannelId);
        await using var kicked = await _w.Gateway(target);
        await using var owner = await _w.Gateway(g.Owner);

        Assert.True((await _w.Kick(g.Owner, g, target)).IsSuccessStatusCode);
        await _w.Client(g.Owner).PatchAsJsonAsync($"/api/guilds/{g.Id}", new { name = "After the kick" });

        await owner.Expect("guild.updated");
        await kicked.Expect("guild.member.removed"); // the last thing they hear about this server
        Assert.DoesNotContain(kicked.Events, e => e.Name == "guild.updated");
        Assert.Null(_w.Voice.GrantsOf(target));
        Assert.Null(await _w.VoiceState(target));
        Assert.Equal(404, (int)(await _w.Client(target).PostAsync($"/api/invites/{code}/accept", null)).StatusCode);
    }

    [Fact]
    public async Task M7_leaving_and_deleting_also_end_the_calls()
    {
        var g = await _w.NewGuild(GuildRole.Member, GuildRole.Member);
        var (leaver, other) = (g.Members[0], g.Members[1]);
        await _w.Connect(leaver, g.VoiceChannelId);
        await _w.Client(leaver).DeleteAsync($"/api/guilds/{g.Id}/members/@me");
        Assert.Null(_w.Voice.GrantsOf(leaver));

        await _w.Connect(other, g.VoiceChannelId);
        await _w.ReportVoiceState(other, g.VoiceChannelId);
        await using var gateway = await _w.Gateway(other);
        await _w.Client(g.Owner).DeleteAsync($"/api/channels/{g.VoiceChannelId}");
        Assert.Null(_w.Voice.GrantsOf(other));
        Assert.Null(await _w.VoiceState(other));
        Assert.Equal("channel_deleted", (await gateway.Expect("voice.disconnected")).GetProperty("reason").GetString());

        var g2 = await _w.NewGuild(GuildRole.Member);
        await _w.Connect(g2.Members[0], g2.VoiceChannelId);
        await _w.Client(g2.Owner).DeleteAsync($"/api/guilds/{g2.Id}");
        Assert.Null(_w.Voice.GrantsOf(g2.Members[0]));
    }

    // ---- M8 ----

    [Fact]
    public async Task M8_every_change_is_logged_once_with_names_and_reason()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        await _w.Patch(g.Owner, g, target, new { serverMuted = true }, "läuft 🎉");
        await Mute(g.Owner, g, target); // no change
        await _w.Patch(g.Owner, g, target, new { role = "Moderator" });
        await _w.Patch(g.Owner, g, target, new { role = "Moderator" }); // no change

        var log = await _w.Audit(g.Owner, g);
        Assert.Equal(["member.role_update", "member.server_mute"], log.Select(e => e.GetProperty("action").GetString()));
        Assert.Equal("läuft 🎉", log[1].GetProperty("reason").GetString());
        Assert.Equal(target.Username, log[1].GetProperty("changes").GetProperty("target").GetString());
        Assert.Equal(g.Owner.Username, log[1].GetProperty("changes").GetProperty("actor").GetString());
        Assert.Equal("Moderator", log[0].GetProperty("changes").GetProperty("after").GetString());
        Assert.Equal(400, (int)(await _w.Patch(g.Owner, g, target, new { serverMuted = false }, new string('é', 513))).StatusCode);
        Assert.True((await _w.Patch(g.Owner, g, target, new { serverMuted = false }, new string('é', 512))).IsSuccessStatusCode);
    }

    [Fact]
    public async Task M8_a_change_that_cannot_be_logged_is_not_made()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        await _w.Connect(g.Members[0], g.VoiceChannelId);
        await _w.Db(db => db.Database.ExecuteSqlRawAsync("""ALTER TABLE "AuditLogEntries" RENAME TO "Gone" """));
        try
        {
            await Assert.ThrowsAnyAsync<Exception>(async () => (await Mute(g.Owner, g, g.Members[0])).EnsureSuccessStatusCode());
        }
        finally
        {
            await _w.Db(db => db.Database.ExecuteSqlRawAsync("""ALTER TABLE "Gone" RENAME TO "AuditLogEntries" """));
        }
        Assert.False(await _w.Read(db => db.GuildMembers.AnyAsync(m => m.GuildId == g.Id && m.IsServerMuted)));
        Assert.Equal(Everything, _w.Voice.GrantsOf(g.Members[0]));
    }

    // ---- M9 ----

    [Fact]
    public async Task L2_a_moderator_sees_every_entry_and_a_member_none()
    {
        var g = await _w.NewGuild(GuildRole.Moderator, GuildRole.Member, GuildRole.Admin);
        var (mod, member, admin) = (g.Members[0], g.Members[1], g.Members[2]);
        await Mute(admin, g, member);
        await _w.Patch(admin, g, member, new { role = "Moderator" });
        await _w.Kick(admin, g, member);

        foreach (var reader in new[] { mod, admin, g.Owner })
            Assert.Equal(["member.kick", "member.role_update", "member.server_mute"], (await _w.Audit(reader, g)).Select(e => e.GetProperty("action").GetString()));
        Assert.Equal(403, (int)(await _w.Client(await _w.Join(g.Id)).GetAsync($"/api/guilds/{g.Id}/audit-log")).StatusCode);
    }

    [Fact]
    public async Task M9_the_log_can_be_filtered_and_paged()
    {
        var g = await _w.NewGuild(GuildRole.Member, GuildRole.Admin);
        for (var i = 0; i < 51; i++) await Mute(i % 2 == 0 ? g.Owner : g.Members[1], g, g.Members[0], on: i % 2 == 0);
        var first = await _w.Audit(g.Owner, g);
        Assert.Equal(50, first.Count);
        var rest = await _w.Audit(g.Owner, g, $"?before={first[^1].GetProperty("id").GetGuid()}");
        Assert.Equal("member.server_mute", Assert.Single(rest).GetProperty("action").GetString());
        Assert.Equal(25, (await _w.Audit(g.Owner, g, $"?actor={g.Members[1].Id}")).Count);
        Assert.Equal(25, (await _w.Audit(g.Owner, g, "?action=member.server_unmute")).Count);
    }

    // ---- M10 ----

    [Fact]
    public async Task M10_two_moderators_at_once_end_in_agreement()
    {
        var g = await _w.NewGuild(GuildRole.Moderator, GuildRole.Moderator, GuildRole.Member);
        var target = g.Members[2];
        await _w.Connect(target, g.VoiceChannelId);
        await _w.ReportVoiceState(target, g.VoiceChannelId);

        var hold = _w.Voice.HoldNext = new TaskCompletionSource();
        var mute = Mute(g.Members[0], g, target);
        await _w.Voice.Held.Task.WaitAsync(TimeSpan.FromSeconds(10));
        var unmute = Mute(g.Members[1], g, target, on: false);
        await Task.Delay(300);
        hold.SetResult();
        await Task.WhenAll(mute, unmute);

        Assert.False(await _w.Read(db => db.GuildMembers.AnyAsync(m => m.GuildId == g.Id && m.IsServerMuted)));
        Assert.Equal(Everything, _w.Voice.GrantsOf(target));
        Assert.False((await _w.VoiceState(target))!.ServerMute);
        Assert.Equal(2, (await _w.Audit(g.Owner, g)).Count);
    }

    // ---- M13 to M16 ----

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task M13_a_mute_survives_leaving_or_being_kicked(bool kicked)
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        await Mute(g.Owner, g, target);
        if (kicked) await _w.Kick(g.Owner, g, target);
        else await _w.Client(target).DeleteAsync($"/api/guilds/{g.Id}/members/@me");
        await Rejoin(g, target);
        Assert.Equal(Muted, await NewTokenGrants(target, g.VoiceChannelId));

        // Once lifted it stays lifted, also after leaving again.
        await Mute(g.Owner, g, target, on: false);
        await _w.Client(target).DeleteAsync($"/api/guilds/{g.Id}/members/@me");
        await Rejoin(g, target);
        Assert.Equal(Everything, await NewTokenGrants(target, g.VoiceChannelId));
    }

    private async Task Rejoin(TestGuild g, User user)
    {
        var code = (await ModerationWorld.Json(await _w.Client(g.Owner)
            .PostAsJsonAsync($"/api/guilds/{g.Id}/invites", new { }))).GetProperty("code").GetString();
        Assert.True((await _w.Client(user).PostAsync($"/api/invites/{code}/accept", null)).IsSuccessStatusCode);
    }

    [Fact]
    public async Task M14_the_first_tabs_late_goodbye_does_not_hide_the_second_tab()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        var first = await _w.Connect(target, g.VoiceChannelId);
        await _w.ReportVoiceState(target, g.VoiceChannelId);
        var second = await _w.Connect(target, g.VoiceChannelId);

        await _w.Webhook("participant_left", g.VoiceChannelId, target, first);
        Assert.NotNull(await _w.VoiceState(target));
        await Mute(g.Owner, g, target);
        Assert.Equal(Muted, _w.Voice.GrantsOf(target));

        _w.Voice.Calls.Clear();
        await _w.Webhook("participant_left", g.VoiceChannelId, target, second);
        Assert.Null(await _w.VoiceState(target));
        Assert.Equal(409, (int)(await _w.Disconnect(g.Owner, g, target)).StatusCode);
    }

    [Fact]
    public async Task M15_member_events_say_which_server_and_who_is_muted()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        await using var gateway = await _w.Gateway(g.Owner);
        await Mute(g.Owner, g, g.Members[0]);
        var e = await gateway.Expect("guild.member.updated");
        Assert.Equal(g.Id, e.GetProperty("guildId").GetGuid());
        Assert.True(e.GetProperty("serverMuted").GetBoolean());
        Assert.Equal("Offline", e.GetProperty("presence").GetString()); // muting nobody makes them online
    }

    [Fact]
    public async Task M15_someone_who_accepts_an_invite_gets_events_without_reconnecting()
    {
        var g = await _w.NewGuild();
        var joiner = await _w.NewUser();
        await using var gateway = await _w.Gateway(joiner);
        await Rejoin(g, joiner);
        await _w.Client(g.Owner).PatchAsJsonAsync($"/api/guilds/{g.Id}", new { name = "Renamed" });
        await gateway.Expect("guild.updated");
    }

    [Fact]
    public async Task M16_disabling_an_account_ends_its_call()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        await _w.Connect(g.Members[0], g.VoiceChannelId);
        await _w.ReportVoiceState(g.Members[0], g.VoiceChannelId);
        await Disable(g.Members[0]);
        Assert.Null(_w.Voice.GrantsOf(g.Members[0]));
        Assert.Null(await _w.VoiceState(g.Members[0]));
    }

    // ---- M17, M18: one person in two rooms, which LiveKit allows ----

    [Theory]
    [InlineData("mute")]
    [InlineData("deafen")]
    [InlineData("disconnect")]
    [InlineData("kick")]
    public async Task M17_acts_at_once_on_the_call_in_this_server_even_if_they_joined_another_later(string action)
    {
        var a = await _w.NewGuild(GuildRole.Member);
        var b = await _w.NewGuild();
        var target = a.Members[0];
        await _w.Join(b.Id, user: target);
        await _w.Connect(target, a.VoiceChannelId);
        await _w.Connect(target, b.VoiceChannelId);
        await _w.ReportVoiceState(target, b.VoiceChannelId);
        await using var gateway = await _w.Gateway(target);

        var res = action switch
        {
            "mute" => await Mute(a.Owner, a, target),
            "deafen" => await Deafen(a.Owner, a, target),
            "disconnect" => await _w.Disconnect(a.Owner, a, target),
            _ => await _w.Kick(a.Owner, a, target),
        };

        Assert.True(res.IsSuccessStatusCode, $"{(int)res.StatusCode}");
        var inA = _w.Voice.Calls.GetValueOrDefault((a.VoiceChannelId, target.Id))?.Grants;
        Assert.Equal(action switch { "mute" => Muted, "deafen" => Deafened, _ => null }, inA);
        Assert.Equal(Everything, _w.Voice.Calls[(b.VoiceChannelId, target.Id)].Grants);
        Assert.Equal(b.VoiceChannelId, (await _w.VoiceState(target))!.ChannelId);
        if (inA is null) // M18: the event names the call that ended
            Assert.Equal(a.VoiceChannelId, (await gateway.Expect("voice.disconnected")).GetProperty("channelId").GetGuid());
    }

    [Fact]
    public async Task M17_two_calls_in_the_same_server_are_both_muted_and_both_ended()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        var second = (await ModerationWorld.Json(await _w.Client(g.Owner)
            .PostAsJsonAsync($"/api/guilds/{g.Id}/channels", new { name = "Second", type = "voice" }))).GetProperty("id").GetGuid();
        await _w.Connect(target, g.VoiceChannelId);
        await _w.Connect(target, second);

        await Mute(g.Owner, g, target);
        Assert.All(_w.Voice.Calls.Values, p => Assert.Equal(Muted, p.Grants));
        await _w.Disconnect(g.Owner, g, target);
        Assert.Empty(_w.Voice.Calls);
    }

    [Fact]
    public async Task M17_when_one_of_two_calls_fails_the_other_is_still_handled_and_the_answer_says_so()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        var target = g.Members[0];
        var second = (await ModerationWorld.Json(await _w.Client(g.Owner)
            .PostAsJsonAsync($"/api/guilds/{g.Id}/channels", new { name = "Second", type = "voice" }))).GetProperty("id").GetGuid();
        await _w.Connect(target, g.VoiceChannelId);
        await _w.Connect(target, second);
        foreach (var failing in new[] { g.VoiceChannelId, second }) // whichever comes first
        {
            _w.Voice.FailIn = null;
            await Mute(g.Owner, g, target, on: false);
            _w.Voice.FailIn = failing;
            var res = await ModerationWorld.Json(await Mute(g.Owner, g, target));
            Assert.False(res.GetProperty("applied").GetBoolean());
            var other = failing == second ? g.VoiceChannelId : second;
            Assert.Equal(Muted, _w.Voice.Calls[(other, target.Id)].Grants);
        }

        Assert.Equal(502, (int)(await _w.Disconnect(g.Owner, g, target)).StatusCode);
        Assert.Equal(second, Assert.Single(_w.Voice.Calls.Keys).Channel);
        Assert.Equal(g.VoiceChannelId, Assert.Single(await _w.Audit(g.Owner, g, "?action=member.voice_disconnect"))
            .GetProperty("channelId").GetGuid()); // what did happen is logged
    }

    [Fact]
    public async Task M17_a_disabled_account_leaves_every_call()
    {
        var a = await _w.NewGuild(GuildRole.Member);
        var b = await _w.NewGuild();
        await _w.Join(b.Id, user: a.Members[0]);
        await _w.Connect(a.Members[0], a.VoiceChannelId);
        await _w.Connect(a.Members[0], b.VoiceChannelId);
        await Disable(a.Members[0]);
        Assert.Empty(_w.Voice.Calls);
    }

    private async Task Disable(User user)
    {
        using var scope = _w.Api.Services.CreateScope();
        await scope.ServiceProvider.GetRequiredService<Application.Auth.AccountService>().DisableAsync(user.Id);
    }
}
