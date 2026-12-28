using System.Text.Json;
using Brucecord.Application.Guilds;
using Brucecord.Domain;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace Brucecord.Api.Tests;

/// <summary>docs/room-mute-and-lock-in-design.md, part E: the moderation log, live.</summary>
[Collection("moderation")]
public class ModLogTests
{
    private readonly ModerationWorld _w;

    public ModLogTests(ModerationWorld world)
    {
        _w = world;
        _w.Voice.Reset();
        _w.Live.FailRemovals = 0;
    }

    private static List<JsonElement> Entries(TestGateway gateway) =>
        [.. gateway.Events.Where(e => e.Name == "audit.entry.created").Select(e => e.Payload)];

    private static async Task Reaches(TestGateway gateway, int count)
    {
        for (var i = 0; i < 100 && Entries(gateway).Count < count; i++) await Task.Delay(50);
        Assert.Equal(count, Entries(gateway).Count);
    }

    [Fact]
    public async Task L1_L2_moderators_and_up_get_each_entry_once_and_nobody_else_does()
    {
        var g = await _w.NewGuild(GuildRole.Moderator, GuildRole.Admin, GuildRole.Member, GuildRole.Member);
        var (mod, admin, target, member) = (g.Members[0], g.Members[1], g.Members[2], g.Members[3]);
        var other = await _w.NewGuild();
        var to = await _w.NewChannel(g);
        await _w.Connect(target, g.VoiceChannelId);
        await using var owner = await _w.Gateway(g.Owner);
        await using var modGateway = await _w.Gateway(mod);
        await using var adminGateway = await _w.Gateway(admin);
        await using var targetGateway = await _w.Gateway(target);
        await using var memberGateway = await _w.Gateway(member);
        await using var stranger = await _w.Gateway(other.Owner);

        await _w.Patch(mod, g, target, new { serverMuted = true }, "läuft 🎉");
        await _w.Patch(mod, g, target, new { serverMuted = true }); // nothing new, so no entry
        await _w.Patch(mod, g, target, new { serverDeafened = true });
        await _w.RoomMute(mod, g, target);
        await _w.Move(mod, g, target, g.VoiceChannelId, to); // ignored by the app: removed, and logged as "left"
        await _w.Connect(target, to);
        await _w.Disconnect(mod, g, target);
        await _w.Patch(admin, g, target, new { role = "Moderator" });
        await _w.Patch(admin, g, target, new { role = "Member" });
        await _w.Kick(admin, g, target);

        string[] actions = ["member.server_mute", "member.server_deafen", "member.room_mute", "member.voice_move",
            "member.voice_disconnect", "member.role_update", "member.role_update", "member.kick"];
        foreach (var gateway in new[] { owner, modGateway, adminGateway })
        {
            await Reaches(gateway, actions.Length);
            Assert.Equal(actions, Entries(gateway).Select(e => e.GetProperty("action").GetString()));
        }
        // The same as what a reload shows.
        var live = Entries(modGateway);
        var listed = await _w.Audit(mod, g);
        Assert.Equal(listed.Select(e => e.GetProperty("id").GetGuid()), live.Select(e => e.GetProperty("id").GetGuid()).Reverse());
        Assert.All(live, e => Assert.Equal(g.Id, e.GetProperty("guildId").GetGuid()));
        Assert.Equal("läuft 🎉", live[0].GetProperty("reason").GetString());
        Assert.Equal(listed[^1].GetProperty("changes").ToString(), live[0].GetProperty("changes").ToString());

        Assert.Empty(Entries(memberGateway));
        Assert.Empty(Entries(stranger));
        // Promoted for a moment: exactly the entry about that.
        Assert.Equal("Moderator", Assert.Single(Entries(targetGateway)).GetProperty("changes").GetProperty("after").GetString());
    }

    [Fact]
    public async Task L3_a_demoted_moderator_stops_getting_entries_at_once()
    {
        var g = await _w.NewGuild(GuildRole.Moderator, GuildRole.Member);
        var (mod, member) = (g.Members[0], g.Members[1]);
        await using var gateway = await _w.Gateway(mod);
        await using var owner = await _w.Gateway(g.Owner);
        await _w.Patch(g.Owner, g, member, new { serverMuted = true });
        await Reaches(gateway, 1);
        await _w.Patch(g.Owner, g, mod, new { role = "Member" });
        await _w.Patch(g.Owner, g, member, new { serverMuted = false });
        await Reaches(owner, 3);
        Assert.Single(Entries(gateway));
        Assert.Equal(403, (int)(await _w.Client(mod).GetAsync($"/api/guilds/{g.Id}/audit-log")).StatusCode);
    }

    [Fact]
    public async Task A_disabled_moderator_gets_nothing()
    {
        var g = await _w.NewGuild(GuildRole.Moderator, GuildRole.Member);
        await using var gateway = await _w.Gateway(g.Members[0]);
        await using var owner = await _w.Gateway(g.Owner);
        await _w.Db(db => db.Users.Where(u => u.Id == g.Members[0].Id).ExecuteUpdateAsync(u => u.SetProperty(x => x.DisabledAt, DateTime.UtcNow)));
        await _w.Patch(g.Owner, g, g.Members[1], new { serverMuted = true });
        await Reaches(owner, 1);
        Assert.Empty(Entries(gateway));
    }

    [Fact]
    public async Task A_kick_is_carried_out_and_logged_even_if_announcing_it_fails()
    {
        var g = await _w.NewGuild(GuildRole.Member);
        await _w.Connect(g.Members[0], g.VoiceChannelId);
        FlakyGateway.FailAudit = true;
        try { Assert.True((await _w.Kick(g.Owner, g, g.Members[0])).IsSuccessStatusCode); }
        finally { FlakyGateway.FailAudit = false; }
        Assert.Empty(_w.Voice.Calls);
        Assert.Equal("member.kick", Assert.Single(await _w.Audit(g.Owner, g)).GetProperty("action").GetString());
    }

    [Fact]
    public async Task Two_actions_in_one_request_are_each_announced_once()
    {
        // No endpoint does this today; the list of unannounced entries must still be emptied after each save.
        var g = await _w.NewGuild(GuildRole.Member);
        await using var owner = await _w.Gateway(g.Owner);
        using (var scope = _w.Api.Services.CreateScope())
        {
            var moderation = scope.ServiceProvider.GetRequiredService<ModerationService>();
            await moderation.SetRoomMuteAsync(g.Owner.Id, g.Id, g.VoiceChannelId, g.Members[0].Id, true, null);
            await moderation.SetRoomMuteAsync(g.Owner.Id, g.Id, g.VoiceChannelId, g.Members[0].Id, false, null);
        }
        await Reaches(owner, 2);
        await Task.Delay(300); // a repeat would come right behind
        Assert.Equal(["member.room_mute", "member.room_unmute"], Entries(owner).Select(e => e.GetProperty("action").GetString()));
    }

    [Fact]
    public async Task What_was_refused_or_not_saved_is_not_announced()
    {
        var g = await _w.NewGuild(GuildRole.Moderator, GuildRole.Member);
        await using var owner = await _w.Gateway(g.Owner);
        Assert.Equal(403, (int)(await _w.Kick(g.Members[0], g, g.Members[1])).StatusCode);
        Assert.Equal(403, (int)(await _w.Patch(g.Members[0], g, g.Members[1], new { serverMuted = true, role = "Admin" })).StatusCode);
        // The mute was logged but the bad role stopped it from being saved, whichever is checked first.
        await _w.Patch(g.Owner, g, g.Members[1], new { serverDeafened = true });
        await Reaches(owner, 1);
        Assert.Equal("member.server_deafen", Entries(owner)[0].GetProperty("action").GetString());
    }
}
