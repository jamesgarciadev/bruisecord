using System.Net.Http.Json;
using System.Text.Json;
using Brucecord.Domain;
using Microsoft.EntityFrameworkCore;

namespace Brucecord.Api.Tests;

/// <summary>docs/messages-design.md, 2.2: private conversations and groups, over the real API and database.</summary>
[Collection("moderation")]
public class ConversationTests(ModerationWorld w)
{
    private const string Api = "/api/conversations";
    private static async Task Is(int status, Task<HttpResponseMessage> res) => Assert.Equal(status, (int)(await res).StatusCode);
    private async Task<JsonElement> Get(User user, string path = "") => await ModerationWorld.Json(await w.Client(user).GetAsync(Api + path));
    private static Guid Id(JsonElement e) => e.GetProperty("id").GetGuid();
    private static List<Guid> People(JsonElement c) => c.GetProperty("people").EnumerateArray().Select(Id).Order().ToList();
    private static List<Guid> Ids(params User[] users) => users.Select(u => u.Id).Order().ToList();

    private Task<HttpResponseMessage> OpenPrivate(User a, User b) => w.Client(a).PostAsync($"{Api}/private/{b.Id}", null);
    private async Task<Guid> Private(User a, User b) => Id(await ModerationWorld.Json(await OpenPrivate(a, b)));
    private Task<HttpResponseMessage> MakeGroup(User by, string? name, params User[] others) =>
        w.Client(by).PostAsJsonAsync($"{Api}/groups", new { userIds = others.Select(u => u.Id), name });
    private async Task<Guid> Group(User by, params User[] others) => Id(await ModerationWorld.Json(await MakeGroup(by, null, others)));
    private Task<HttpResponseMessage> Add(User by, Guid group, User who) => w.Client(by).PutAsync($"{Api}/{group}/members/{who.Id}", null);
    private Task<HttpResponseMessage> Remove(User by, Guid group, User who) => w.Client(by).DeleteAsync($"{Api}/{group}/members/{who.Id}");
    private Task<HttpResponseMessage> Post(User user, Guid c, string content) =>
        w.Client(user).PostAsJsonAsync($"{Api}/{c}/messages", new { nonce = Guid.NewGuid(), content });
    private async Task<Guid> Sent(User user, Guid c, string content) => Id(await ModerationWorld.Json(await Post(user, c, content)));
    private Task<HttpResponseMessage> Edit(User user, Guid c, Guid m, string content) => w.Client(user).PatchAsJsonAsync($"{Api}/{c}/messages/{m}", new { content });

    /// <summary>What someone sees, oldest first: the text, or who did what to whom.</summary>
    private async Task<List<string>> Seen(User user, Guid c) => (await Get(user, $"/{c}/messages")).GetProperty("messages").EnumerateArray().Reverse().Select(m =>
        m.GetProperty("event").ValueKind == JsonValueKind.Null ? m.GetProperty("content").GetString()!
        : $"{m.GetProperty("event")}:{(m.GetProperty("target").ValueKind == JsonValueKind.Null ? m.GetProperty("content").GetString() : m.GetProperty("target").GetProperty("username").GetString())}").ToList();

    /// <summary>Everyone here is a friend of everyone else.</summary>
    private async Task<List<User>> Friends(int count) => (await w.NewGuild(Enumerable.Repeat(GuildRole.Member, count).ToArray())).Members;

    // ---- nobody else ----

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task For_anyone_else_it_does_not_exist_whatever_their_role(bool group)
    {
        var g = await w.NewGuild(GuildRole.Member, GuildRole.Member, GuildRole.Moderator, GuildRole.Admin);
        var (ann, bob) = (g.Members[0], g.Members[1]);
        var id = group ? await Group(ann, bob) : await Private(ann, bob);
        var message = await Sent(ann, id, "secret");
        var appOwner = await w.NewUser();
        await w.Join(g.Id, user: appOwner);
        Task Role(Guid user, InstanceRole role) => w.Db(db => db.Users.Where(u => u.Id == user).ExecuteUpdateAsync(s => s.SetProperty(u => u.InstanceRole, role)));
        var before = await w.Read(db => db.Users.Where(u => u.InstanceRole == InstanceRole.Owner).Select(u => u.Id).SingleOrDefaultAsync());
        await Role(before, InstanceRole.Member);
        await Role(appOwner.Id, InstanceRole.Owner);
        try
        {
            foreach (var outsider in new[] { g.Members[2], g.Members[3], g.Owner, appOwner })
            {
                await using var hears = await w.Gateway(outsider);
                var http = w.Client(outsider);
                foreach (var place in new[] { id, Guid.NewGuid() }) // the same answers for one that really doesn't exist
                    foreach (var res in new[]
                    {
                        await http.GetAsync($"{Api}/{place}"), await http.GetAsync($"{Api}/{place}/messages"), await http.GetAsync($"{Api}/{place}/changes?since=0"),
                        await Post(outsider, place, "x"), await Edit(outsider, place, message, "x"), await http.DeleteAsync($"{Api}/{place}/messages/{message}"),
                        await Add(outsider, place, outsider), await Remove(outsider, place, ann), await Remove(outsider, place, outsider),
                        await http.PatchAsJsonAsync($"{Api}/{place}", new { name = "x" }),
                    })
                    {
                        Assert.Equal(404, (int)res.StatusCode);
                        Assert.Equal("Not found.", JsonDocument.Parse(await res.Content.ReadAsStringAsync()).RootElement.GetProperty("detail").GetString());
                    }
                Assert.Empty((await Get(outsider)).EnumerateArray());
                await Sent(bob, id, "more");
                await Task.Delay(200);
                Assert.DoesNotContain(hears.Events, e => e.Name.StartsWith("message.") || e.Name.StartsWith("conversation."));
            }
        }
        finally
        {
            await Role(appOwner.Id, InstanceRole.Member);
            await Role(before, InstanceRole.Owner);
        }
        Assert.Empty(await w.Audit(g.Owner, g, "?action=message.delete"));
        await Is(401, w.Api.CreateClient().GetAsync(Api));
    }

    [Fact]
    public async Task Only_the_author_deletes()
    {
        var p = await Friends(2);
        var id = await Private(p[0], p[1]);
        var message = await Sent(p[0], id, "x");
        await Is(403, w.Client(p[1]).DeleteAsync($"{Api}/{id}/messages/{message}"));
        await Is(403, Edit(p[1], id, message, "y"));
        await Is(204, w.Client(p[0]).DeleteAsync($"{Api}/{id}/messages/{message}"));
    }

    // ---- two people ----

    [Fact]
    public async Task Both_starting_at_once_get_the_same_one()
    {
        var p = await Friends(2);
        var opened = await Task.WhenAll(Enumerable.Range(0, 12).Select(i => i % 2 == 0 ? OpenPrivate(p[0], p[1]) : OpenPrivate(p[1], p[0])));
        var ids = new HashSet<Guid>();
        foreach (var o in opened)
        {
            var c = await ModerationWorld.Json(o);
            ids.Add(Id(c));
            Assert.Equal(Ids(p[0], p[1]), People(c));
        }
        Assert.Single(ids);
    }

    [Fact]
    public async Task The_other_person_knows_of_it_only_once_there_is_a_message()
    {
        var p = await Friends(2);
        await using var bob = await w.Gateway(p[1]);
        var id = await Private(p[0], p[1]);
        Assert.Empty((await Get(p[1])).EnumerateArray());
        await Task.Delay(200);
        Assert.DoesNotContain(bob.Events, e => e.Name.StartsWith("conversation."));
        await Sent(p[0], id, "hi");
        Assert.Equal(id, Id(await bob.Expect("conversation.updated")));
        Assert.Equal("hi", (await bob.Expect("message.created")).GetProperty("content").GetString());
        var listed = Assert.Single((await Get(p[1])).EnumerateArray());
        Assert.Equal(("private", "hi"), (listed.GetProperty("kind").GetString(), listed.GetProperty("last").GetProperty("content").GetString()));
    }

    [Fact]
    public async Task Only_with_a_friend_and_writing_ends_with_the_last_shared_server()
    {
        var g = await w.NewGuild(GuildRole.Member, GuildRole.Member);
        var (ann, bob) = (g.Members[0], g.Members[1]);
        var stranger = await w.NewUser();
        await Is(404, OpenPrivate(ann, stranger));
        await Is(404, OpenPrivate(ann, ann));
        await Is(404, w.Client(ann).PostAsync($"{Api}/private/{Guid.NewGuid()}", null));

        var id = await Private(ann, bob);
        await Sent(ann, id, "hi");
        await Is(204, w.Client(bob).DeleteAsync($"/api/guilds/{g.Id}/members/@me"));
        foreach (var someone in new[] { ann, bob })
        {
            await Is(403, Post(someone, id, "x"));
            Assert.Equal(["hi"], await Seen(someone, id));
            Assert.Single((await Get(someone)).EnumerateArray());
        }
        Assert.Equal(id, await Private(ann, bob)); // still opens
        await w.Join(g.Id, user: bob);
        await Is(200, Post(bob, id, "back"));
        await Is(204, w.Client(bob).PostAsync("/api/users/@me/disable", null));
        await Is(403, Post(ann, id, "x"));
    }

    [Fact]
    public async Task Nobody_joins_or_leaves_a_private_one()
    {
        var p = await Friends(3);
        var id = await Private(p[0], p[1]);
        await Is(400, Add(p[0], id, p[2]));
        await Is(400, Remove(p[0], id, p[1]));
        await Is(400, Remove(p[0], id, p[0]));
        await Is(400, w.Client(p[0]).PatchAsJsonAsync($"{Api}/{id}", new { name = "x" }));
    }

    // ---- groups ----

    [Fact]
    public async Task Someone_added_sees_nothing_older_by_page_change_or_notice()
    {
        var p = await Friends(3);
        var id = await Group(p[0], p[1]);
        var old = await Sent(p[0], id, "old");
        var gone = await Sent(p[0], id, "gone");
        await using var cat = await w.Gateway(p[2]);
        await Is(200, Add(p[1], id, p[2]));
        Assert.Equal(Ids([.. p]), People(await cat.Expect("conversation.updated")));
        await Is(200, Edit(p[0], id, old, "old, changed"));
        await Is(204, w.Client(p[0]).DeleteAsync($"{Api}/{id}/messages/{gone}"));
        await Sent(p[0], id, "new");

        string[] visible = [$"added:{p[2].Username}", "new"];
        Assert.Equal(visible, await Seen(p[2], id));
        Assert.Equal(["old, changed", "", .. visible], await Seen(p[1], id));
        Assert.Empty((await Get(p[2], $"/{id}/messages?before=3")).GetProperty("messages").EnumerateArray());
        Assert.False((await Get(p[2], $"/{id}/messages")).GetProperty("more").GetBoolean());
        var changes = await Get(p[2], $"/{id}/changes?since=2");
        Assert.Equal((false, 2), (changes.GetProperty("reset").GetBoolean(), changes.GetProperty("messages").GetArrayLength()));
        await Task.Delay(300);
        Assert.DoesNotContain(cat.Events, e => e.Name.StartsWith("message.") && e.Payload.GetProperty("seq").GetInt64() <= 2);
        Assert.Equal(2, cat.Events.Count(e => e.Name.StartsWith("message.")));
        Assert.Equal("new", Assert.Single((await Get(p[2])).EnumerateArray()).GetProperty("last").GetProperty("content").GetString());
    }

    /// <summary>With an account go its lines, also "Bob added Cat", and then the newest message left can be one from before Cat.</summary>
    [Fact]
    public async Task The_list_shows_a_newcomer_nothing_older_either()
    {
        var p = await Friends(3);
        var id = await Group(p[0], p[1]);
        await Sent(p[0], id, "old");
        await Is(200, Add(p[1], id, p[2]));
        await Is(204, w.Client(p[1]).DeleteAsync("/api/users/@me"));
        Assert.Equal(JsonValueKind.Null, Assert.Single((await Get(p[2])).EnumerateArray()).GetProperty("last").ValueKind);
        Assert.Equal("old", Assert.Single((await Get(p[0])).EnumerateArray()).GetProperty("last").GetProperty("content").GetString());
    }

    [Fact]
    public async Task Leaving_ends_it_at_once_and_coming_back_starts_anew()
    {
        var p = await Friends(3);
        var id = await Group(p[0], p[1], p[2]);
        await Sent(p[0], id, "before");
        await using var cat = await w.Gateway(p[2]);
        var was = (await Get(p[2], $"/{id}/messages")).GetProperty("rev").GetInt64();
        await Is(204, Remove(p[2], id, p[2]));
        Assert.Equal(id, (await cat.Expect("conversation.removed")).GetProperty("conversationId").GetGuid());
        await Sent(p[0], id, "while away");
        await Is(404, w.Client(p[2]).GetAsync($"{Api}/{id}/messages"));
        await Is(404, Post(p[2], id, "x"));
        Assert.Empty((await Get(p[2])).EnumerateArray());
        await Task.Delay(300);
        Assert.DoesNotContain(cat.Events, e => e.Name.StartsWith("message."));

        await Is(200, Add(p[1], id, p[2]));
        Assert.Equal([$"added:{p[2].Username}"], await Seen(p[2], id));
        Assert.True((await Get(p[2], $"/{id}/changes?since={was}")).GetProperty("reset").GetBoolean()); // a page left open from before
    }

    [Fact]
    public async Task At_most_ten_also_when_two_are_added_at_once()
    {
        var p = await Friends(12);
        await Is(400, MakeGroup(p[0], null));
        await Is(400, MakeGroup(p[0], null, p[0]));
        await Is(409, MakeGroup(p[0], null, [.. p[1..11]]));
        var id = await Group(p[0], [.. p[1..9]]); // nine
        var both = await Task.WhenAll(Add(p[0], id, p[9]), Add(p[1], id, p[10]));
        Assert.Equal([200, 409], both.Select(r => (int)r.StatusCode).Order());
        await Is(409, Add(p[2], id, p[11]));
        Assert.Equal(10, People(await Get(p[0], $"/{id}")).Count);
    }

    [Fact]
    public async Task Everyone_adds_only_their_own_friends()
    {
        var p = await Friends(3);
        var other = await w.NewGuild(GuildRole.Member);
        var dan = other.Members[0];
        await w.Join(other.Id, user: p[1]); // only this one knows dan
        await Is(400, MakeGroup(p[0], null, p[1], dan));
        var id = await Group(p[0], p[1]);
        await Is(400, Add(p[0], id, dan));
        await Is(400, w.Client(p[0]).PutAsync($"{Api}/{id}/members/{Guid.NewGuid()}", null));
        await Is(200, Add(p[1], id, dan));
        await Is(200, Post(dan, id, "hello")); // in a group you needn't all be friends
        await Is(200, Add(p[1], id, dan)); // again: nothing happens
        Assert.Equal([$"added:{dan.Username}", "hello"], await Seen(p[0], id));
    }

    [Fact]
    public async Task Whoever_made_it_removes_people_and_the_longest_member_takes_over()
    {
        var p = await Friends(4);
        var id = await Group(p[0], p[1]);
        await Is(200, Add(p[0], id, p[2]));
        await Is(200, Add(p[0], id, p[3]));
        await Is(403, Remove(p[1], id, p[2]));
        await Is(204, Remove(p[0], id, p[2]));
        await Is(204, Remove(p[0], id, p[2])); // again: nothing happens
        await Is(204, Remove(p[0], id, p[0]));
        Assert.Equal(p[1].Id, (await Get(p[1], $"/{id}")).GetProperty("creatorId").GetGuid());
        await Is(403, Remove(p[3], id, p[1]));
        await Is(204, Remove(p[1], id, p[3]));
        Assert.Equal([$"added:{p[2].Username}", $"added:{p[3].Username}", $"removed:{p[2].Username}", "left:", $"removed:{p[3].Username}"], await Seen(p[1], id));
        await Is(204, Remove(p[1], id, p[1]));
        Assert.Equal(0, await w.Read(db => db.Conversations.CountAsync(c => c.Id == id)) + await w.Read(db => db.Messages.CountAsync(m => m.ConversationId == id)));
    }

    [Fact]
    public async Task Names_are_cleaned_and_lines_nobody_typed_can_not_be_changed()
    {
        var p = await Friends(2);
        var id = await Group(p[0], p[1]);
        Task<HttpResponseMessage> Rename(string? name) => w.Client(p[1]).PatchAsJsonAsync($"{Api}/{id}", new { name });
        Assert.Equal("Movie night", (await ModerationWorld.Json(await Rename(" Movie\n\u202Enight "))).GetProperty("name").GetString());
        await Is(200, Rename("Movie night")); // the same: nothing happens
        await Is(400, Rename(new string('x', 101)));
        await Is(200, Rename("  "));
        Assert.Equal(JsonValueKind.Null, (await Get(p[0], $"/{id}")).GetProperty("name").ValueKind);
        Assert.Equal(["renamed:Movie night", "renamed:"], await Seen(p[0], id));
        var line = Id((await Get(p[1], $"/{id}/messages")).GetProperty("messages")[0]);
        await Is(400, Edit(p[1], id, line, "x"));
        await Is(400, w.Client(p[1]).DeleteAsync($"{Api}/{id}/messages/{line}"));
    }

    [Fact]
    public async Task The_list_has_the_newest_first()
    {
        var p = await Friends(3);
        var first = await Private(p[0], p[1]);
        await Sent(p[0], first, "1");
        var second = await Private(p[0], p[2]);
        await Sent(p[2], second, "2");
        var group = await Group(p[1], p[0]);
        async Task<List<Guid>> List() => (await Get(p[0])).EnumerateArray().Select(Id).ToList();
        Assert.Equal([group, second, first], await List());
        await Sent(p[1], first, "3");
        Assert.Equal([first, group, second], await List());
    }

    /// <summary>2.3, rule 10: they can arrive in the wrong order, and only the number shows which one is newer.</summary>
    [Fact]
    public async Task Notices_about_who_is_in_it_count_up()
    {
        var p = await Friends(3);
        await using var cat = await w.Gateway(p[2]);
        async Task<List<long>> Revs(int count)
        {
            List<long> Now() => cat.Events.Where(e => e.Name is "conversation.updated" or "conversation.removed").Select(e => e.Payload.GetProperty("rev").GetInt64()).ToList();
            for (var i = 0; i < 60 && Now().Count < count; i++) await Task.Delay(50);
            return Now();
        }
        var id = await Group(p[0], p[1], p[2]);
        await Is(200, w.Client(p[0]).PatchAsJsonAsync($"{Api}/{id}", new { name = "x" }));
        await Is(204, Remove(p[0], id, p[2]));
        await Is(200, Add(p[0], id, p[2]));
        await Is(204, Remove(p[0], id, p[0]));
        await Is(204, w.Client(p[1]).DeleteAsync("/api/users/@me"));
        await Is(204, Remove(p[2], id, p[2])); // the last one
        var revs = await Revs(7);
        Assert.Equal(7, revs.Count);
        Assert.Equal(revs.Distinct().Order(), revs);
        Assert.Equal("conversation.removed", cat.Events.Last(e => e.Name.StartsWith("conversation.")).Name);
    }

    // ---- a deleted account ----

    [Fact]
    public async Task Deleting_an_account_removes_its_private_conversations_and_it_leaves_its_groups()
    {
        var p = await Friends(3);
        var pair = await Private(p[0], p[1]);
        await Sent(p[1], pair, "from the other one");
        var group = await Group(p[0], p[1], p[2]);
        await Sent(p[0], group, "hers");
        await Sent(p[1], group, "his");
        var alone = await Group(p[0], p[1]);
        await Is(204, Remove(p[1], alone, p[1]));
        await using var bob = await w.Gateway(p[1]);
        await Is(204, w.Client(p[0]).DeleteAsync("/api/users/@me"));
        Assert.Equal(pair, (await bob.Expect("conversation.removed")).GetProperty("conversationId").GetGuid());
        Assert.Equal(group, (await bob.Expect("conversation.reset")).GetProperty("conversationId").GetGuid());
        var now = await bob.Expect("conversation.updated");
        Assert.Equal((p[1].Id, 2), (now.GetProperty("creatorId").GetGuid(), People(now).Count));
        await Is(404, w.Client(p[1]).GetAsync($"{Api}/{pair}/messages"));
        Assert.Equal(["his"], await Seen(p[1], group));
        Assert.Equal([group], await w.Read(db => db.Conversations.Where(c => new[] { pair, group, alone }.Contains(c.Id)).Select(c => c.Id).ToListAsync()));
    }

    /// <summary>Each of these needs the account and the conversation. Taken in a different order, they would wait for each other for good.</summary>
    [Fact]
    public async Task Deleting_an_account_never_gets_stuck_with_changes_to_its_groups()
    {
        for (var round = 0; round < 6; round++)
        {
            var p = await Friends(4);
            var id = await Group(p[0], p[1], p[2]);
            await Sent(p[1], id, "x");
            var others = new[]
            {
                Remove(p[0], id, p[1]), Add(p[0], id, p[1]), Post(p[1], id, "y"), OpenPrivate(p[2], p[1]), MakeGroup(p[2], null, p[1], p[3]),
                w.Client(p[1]).PatchAsJsonAsync($"{Api}/{id}", new { name = "z" }), Remove(p[0], id, p[0]),
            };
            var both = await Task.WhenAll(w.Client(p[1]).DeleteAsync("/api/users/@me"), w.Client(p[2]).DeleteAsync("/api/users/@me"));
            Assert.All(both, r => Assert.Equal(204, (int)r.StatusCode));
            foreach (var r in await Task.WhenAll(others)) Assert.True((int)r.StatusCode < 500, $"{r.RequestMessage}: {(int)r.StatusCode}");
            Assert.Equal(0, await w.Read(db => db.ConversationMembers.CountAsync(m => m.UserId == p[1].Id || m.UserId == p[2].Id)));
            Assert.Equal(0, await w.Read(db => db.Conversations.CountAsync(c => c.Kind != ConversationKind.Channel && c.People.Count == 0)));
        }
    }
}
