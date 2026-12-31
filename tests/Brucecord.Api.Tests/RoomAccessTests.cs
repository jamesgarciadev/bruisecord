using System.Net.Http.Json;
using Brucecord.Application.Common;
using Brucecord.Application.Voice;
using Brucecord.Domain;
using Microsoft.EntityFrameworkCore;

namespace Brucecord.Api.Tests;

/// <summary>
/// docs/messages-design.md, section 3: one question decides who may be in a room. Everything that lets someone in, keeps them in
/// or shows them there has to give the same answer.
/// </summary>
[Collection("moderation")]
public class RoomAccessTests(ModerationWorld w)
{
    private static readonly VoiceGrants Everything = new(true, true), Silent = new(false, true), Nothing = new(false, false);

    [Theory]
    [InlineData("member")]
    [InlineData("server muted")]
    [InlineData("server deafened")]
    [InlineData("room muted")]
    [InlineData("muted in another room")]
    [InlineData("muted in another server")]
    [InlineData("stranger")]
    [InlineData("was removed")]
    [InlineData("disabled")]
    [InlineData("text channel")]
    [InlineData("no such room")]
    [InlineData("private conversation")]
    [InlineData("private conversation, muted in the server")]
    [InlineData("private conversation of others")]
    [InlineData("private conversation, no shared server left")]
    [InlineData("private conversation, the other one disabled")]
    [InlineData("private conversation, disabled")]
    [InlineData("group")]
    [InlineData("group, no shared server left")]
    [InlineData("group of others")]
    [InlineData("group, was removed")]
    public async Task Pass_arrival_sweep_and_voice_state_agree(string who)
    {
        w.Voice.Reset();
        var g = await w.NewGuild(GuildRole.Member);
        var (person, room, expected) = (g.Members[0], g.VoiceChannelId, (VoiceGrants?)Everything);
        Task Flags(Guid guild, bool muted, bool deafened) => w.Db(db => db.GuildMembers.Where(m => m.GuildId == guild && m.UserId == person.Id)
            .ExecuteUpdateAsync(s => s.SetProperty(m => m.IsServerMuted, muted).SetProperty(m => m.IsServerDeafened, deafened)));
        switch (who)
        {
            case "server muted": await Flags(g.Id, true, false); expected = Silent; break;
            case "server deafened": await Flags(g.Id, false, true); expected = Nothing; break;
            case "room muted": await ModerationWorld.Json(await w.RoomMute(g.Owner, g, person)); expected = Silent; break;
            case "muted in another room": await ModerationWorld.Json(await w.RoomMute(g.Owner, g, person, await w.NewChannel(g))); break;
            case "muted in another server":
                var other = await w.NewGuild();
                await w.Join(other.Id, user: person);
                await Flags(other.Id, true, true);
                break;
            case "stranger": person = await w.NewUser(); expected = null; break;
            case "was removed": Assert.Equal(204, (int)(await w.Kick(g.Owner, g, person)).StatusCode); expected = null; break;
            case "disabled": await w.Db(db => db.Users.Where(u => u.Id == person.Id).ExecuteUpdateAsync(s => s.SetProperty(u => u.DisabledAt, DateTime.UtcNow))); expected = null; break;
            case "text channel": room = await w.NewChannel(g, "text"); expected = null; break;
            case "no such room": room = Guid.NewGuid(); expected = null; break;
        }
        if (who.StartsWith("private") || who.StartsWith("group"))
        {
            var made = who.StartsWith("private")
                ? await w.Client(person).PostAsync($"/api/conversations/private/{g.Owner.Id}", null)
                : await w.Client(g.Owner).PostAsJsonAsync("/api/conversations/groups", new { userIds = new[] { person.Id } });
            room = (await ModerationWorld.Json(made)).GetProperty("id").GetGuid();
            Task Disable(User user) => w.Db(db => db.Users.Where(u => u.Id == user.Id).ExecuteUpdateAsync(s => s.SetProperty(u => u.DisabledAt, DateTime.UtcNow)));
            if (who.EndsWith("muted in the server")) await Flags(g.Id, true, true);
            if (who.EndsWith("no shared server left")) await w.Kick(g.Owner, g, person);
            if (who.EndsWith("of others")) await w.Join(g.Id, user: person = await w.NewUser()); // being in the same server isn't enough
            if (who.EndsWith("the other one disabled")) await Disable(g.Owner);
            if (who.EndsWith("conversation, disabled")) await Disable(person);
            if (who.EndsWith("was removed")) Assert.Equal(204, (int)(await w.Client(g.Owner).DeleteAsync($"/api/conversations/{room}/members/{person.Id}")).StatusCode);
            expected = who is "private conversation" or "private conversation, muted in the server" or "group" or "group, no shared server left" ? Everything : null;
        }

        // The pass.
        if (expected is null) Assert.False((await w.Client(person).PostAsync($"/api/voice/{room}/token", null)).IsSuccessStatusCode);
        else Assert.Equal(expected, await w.NewTokenGrants(person, room));

        // On arrival, with a pass from before that allowed everything; and by the sweep, if the news of the arrival got lost.
        foreach (var webhook in new[] { true, false })
        {
            await w.Connect(person, room, Everything, webhook);
            if (!webhook) await w.Sweep();
            Assert.Equal(expected, w.Voice.GrantsOf(person));
            w.Voice.Reset();
        }

        // What others see.
        if (expected is null)
        {
            await Assert.ThrowsAsync<AppException>(() => w.ReportVoiceState(person, room));
            Assert.Null(await w.VoiceState(person));
            return;
        }
        await w.ReportVoiceState(person, room);
        var state = (await w.VoiceState(person))!;
        var inServer = !who.StartsWith("private") && !who.StartsWith("group");
        Assert.Equal((inServer ? new Place(g.Id, null) : new Place(null, room), room), (state.Place(), state.ChannelId!.Value));
        Assert.Equal(expected, new VoiceGrants(!state.ServerMute && !state.RoomMute, !state.ServerDeaf));
        Assert.Equal((who.StartsWith("server"), who == "room muted"), (state.ServerMute, state.RoomMute));
    }
}
