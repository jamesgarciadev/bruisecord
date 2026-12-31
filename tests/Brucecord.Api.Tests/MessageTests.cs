using System.Net.Http.Json;
using System.Text.Json;
using Brucecord.Application.Messages;
using Brucecord.Domain;
using Brucecord.Infrastructure;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using Microsoft.Extensions.DependencyInjection;

namespace Brucecord.Api.Tests;

/// <summary>docs/messages-design.md, section 2: messages in text channels, over the real API and database.</summary>
[Collection("moderation")]
public class MessageTests(ModerationWorld w)
{
    private async Task<(TestGuild Guild, Guid Channel)> Setup(params GuildRole[] roles)
    {
        var g = await w.NewGuild(roles);
        return (g, await w.NewChannel(g, "text"));
    }
    private static string Url(Guid channel, string rest = "messages") => $"/api/conversations/{channel}/{rest}";
    private Task<HttpResponseMessage> Post(User user, Guid channel, string? content, Guid? nonce = null) =>
        w.Client(user).PostAsJsonAsync(Url(channel), new { nonce = nonce ?? Guid.NewGuid(), content });
    private Task<HttpResponseMessage> Edit(User user, Guid channel, Guid id, string content) =>
        w.Client(user).PatchAsJsonAsync(Url(channel, $"messages/{id}"), new { content });
    private Task<HttpResponseMessage> Delete(User user, Guid channel, Guid id) => w.Client(user).DeleteAsync(Url(channel, $"messages/{id}"));
    private async Task<Guid> Sent(User user, Guid channel, string content) => (await ModerationWorld.Json(await Post(user, channel, content))).GetProperty("id").GetGuid();
    private async Task<JsonElement> Page(User user, Guid channel, string query = "") => await ModerationWorld.Json(await w.Client(user).GetAsync(Url(channel) + query));
    private static List<string> Texts(JsonElement page) => page.GetProperty("messages").EnumerateArray().Select(m => m.GetProperty("content").GetString()!).ToList();
    private static async Task Is(int status, Task<HttpResponseMessage> res) => Assert.Equal(status, (int)(await res).StatusCode);
    private Task Settings(TestGuild g, Guid channel, object body) => Is(200, w.Client(g.Owner).PatchAsJsonAsync($"/api/channels/{channel}", body));
    /// <summary>Straight into the database, because writing them takes a while at ten in ten seconds.</summary>
    private Task Fill(User author, Guid channel, int count) => w.Db(async db =>
    {
        var c = await db.Conversations.SingleAsync(x => x.Id == channel);
        for (var i = 0; i < count; i++)
            db.Messages.Add(new Message { ConversationId = channel, AuthorId = author.Id, Nonce = Guid.NewGuid(), Content = $"m{c.LastSeq + 1}", Seq = ++c.LastSeq, Rev = ++c.Rev });
        await db.SaveChangesAsync();
    });

    // ---- who may do what ----

    [Fact]
    public async Task Members_read_and_write_and_everyone_in_the_server_is_told()
    {
        var (g, channel) = await Setup(GuildRole.Member, GuildRole.Member);
        await using var bob = await w.Gateway(g.Members[1]);
        var id = await Sent(g.Members[0], channel, "hello");
        var told = await bob.Expect("message.created");
        Assert.Equal((id, "hello", 1, 1), (told.GetProperty("id").GetGuid(), told.GetProperty("content").GetString(), told.GetProperty("seq").GetInt64(), told.GetProperty("rev").GetInt64()));
        Assert.Equal(g.Members[0].Username, told.GetProperty("author").GetProperty("username").GetString());
        Assert.Equal(["hello"], Texts(await Page(g.Members[1], channel)));
    }

    [Fact]
    public async Task For_anyone_else_it_does_not_exist_also_for_the_owner_of_the_app()
    {
        var (g, channel) = await Setup();
        var id = await Sent(g.Owner, channel, "secret");
        var stranger = await w.NewUser();
        await using var hears = await w.Gateway(stranger);
        Task Role(Guid id, InstanceRole role) => w.Db(db => db.Users.Where(u => u.Id == id).ExecuteUpdateAsync(s => s.SetProperty(u => u.InstanceRole, role)));
        var owner = await w.Read(db => db.Users.Where(u => u.InstanceRole == InstanceRole.Owner).Select(u => u.Id).SingleOrDefaultAsync()); // of another test
        await Role(owner, InstanceRole.Member);
        await Role(stranger.Id, InstanceRole.Owner);
        try
        {
            foreach (var place in new[] { channel, Guid.NewGuid(), g.VoiceChannelId })
            {
                var answers = new[]
                {
                    await w.Client(stranger).GetAsync(Url(place)), await w.Client(stranger).GetAsync(Url(place, "changes?since=0")),
                    await Post(stranger, place, "x"), await Edit(stranger, place, id, "x"), await Delete(stranger, place, id),
                };
                foreach (var a in answers)
                {
                    Assert.Equal(404, (int)a.StatusCode);
                    Assert.Equal("Not found.", JsonDocument.Parse(await a.Content.ReadAsStringAsync()).RootElement.GetProperty("detail").GetString());
                }
            }
        }
        finally
        {
            await Role(stranger.Id, InstanceRole.Member);
            await Role(owner, InstanceRole.Owner);
        }
        await Is(401, w.Api.CreateClient().GetAsync(Url(channel)));
        await Sent(g.Owner, channel, "still secret");
        Assert.DoesNotContain(hears.Events, e => e.Name.StartsWith("message."));
    }

    [Fact]
    public async Task Someone_removed_while_the_page_is_open_reads_and_hears_nothing_more()
    {
        var (g, channel) = await Setup(GuildRole.Member);
        var ann = g.Members[0];
        await using var open = await w.Gateway(ann);
        var id = await Sent(ann, channel, "mine");
        await open.Expect("message.created");
        await Is(204, w.Kick(g.Owner, g, ann));
        await Is(404, w.Client(ann).GetAsync(Url(channel)));
        await Is(404, w.Client(ann).GetAsync(Url(channel, "changes?since=0")));
        await Is(404, Post(ann, channel, "x"));
        await Is(404, Edit(ann, channel, id, "x"));
        await Is(404, Delete(ann, channel, id));
        await Sent(g.Owner, channel, "after");
        await Task.Delay(300);
        Assert.Single(open.Events, e => e.Name.StartsWith("message."));
    }

    [Fact]
    public async Task A_read_only_channel_is_for_moderators_and_up()
    {
        var (g, channel) = await Setup(GuildRole.Member, GuildRole.Moderator, GuildRole.Admin);
        await Settings(g, channel, new { isReadOnly = true });
        await Is(403, Post(g.Members[0], channel, "x"));
        await Is(200, Post(g.Members[1], channel, "x"));
        await Is(200, Post(g.Members[2], channel, "x"));
        await Is(200, Post(g.Owner, channel, "x"));
        Assert.Equal(3, Texts(await Page(g.Members[0], channel)).Count);
    }

    [Fact]
    public async Task Slow_mode_holds_members_back_and_says_how_long()
    {
        var (g, channel) = await Setup(GuildRole.Member, GuildRole.Moderator);
        await Settings(g, channel, new { slowModeSeconds = 30 });
        var nonce = Guid.NewGuid();
        await Is(200, Post(g.Members[0], channel, "one", nonce));
        var refused = await Post(g.Members[0], channel, "two");
        Assert.Equal(429, (int)refused.StatusCode);
        Assert.InRange(refused.Headers.RetryAfter!.Delta!.Value.TotalSeconds, 25, 30);
        await Is(200, Post(g.Members[0], channel, "one", nonce)); // the same one again isn't a new one
        await Is(200, Post(g.Members[1], channel, "a"));
        await Is(200, Post(g.Members[1], channel, "b"));
    }

    [Fact]
    public async Task Only_the_author_edits()
    {
        var (g, channel) = await Setup(GuildRole.Member, GuildRole.Moderator);
        await using var open = await w.Gateway(g.Owner);
        var id = await Sent(g.Members[0], channel, "befor");
        await Is(403, Edit(g.Members[1], channel, id, "x"));
        await Is(403, Edit(g.Owner, channel, id, "x"));
        await Is(200, Edit(g.Members[0], channel, id, "before"));
        var told = await open.Expect("message.updated");
        Assert.Equal((1, 2, "before"), (told.GetProperty("seq").GetInt64(), told.GetProperty("rev").GetInt64(), told.GetProperty("content").GetString()));
        Assert.NotEqual(JsonValueKind.Null, told.GetProperty("editedAt").ValueKind);
        await Is(200, Edit(g.Members[0], channel, id, "before")); // nothing changed
        Assert.Equal(2, (await Page(g.Owner, channel)).GetProperty("rev").GetInt64());
        await Is(404, Edit(g.Members[0], await w.NewChannel(g, "text"), id, "x")); // it is in another channel
    }

    [Fact]
    public async Task Deleting_removes_the_text_at_once_and_the_mod_log_never_has_it()
    {
        var (g, channel) = await Setup(GuildRole.Member, GuildRole.Member, GuildRole.Moderator);
        await using var open = await w.Gateway(g.Owner);
        var own = await Sent(g.Members[0], channel, "text-to-forget-1");
        var other = await Sent(g.Members[0], channel, "text-to-forget-2");
        await Is(403, Delete(g.Members[1], channel, own));
        await Is(204, Delete(g.Members[0], channel, own));
        Assert.Empty(await w.Audit(g.Owner, g, "?action=message.delete"));
        await Is(204, Delete(g.Members[2], channel, other));
        await Is(204, Delete(g.Members[2], channel, other)); // again: nothing happens

        Assert.All(await w.Read(db => db.Messages.Where(m => m.ConversationId == channel).ToListAsync()), m => Assert.True(m.IsDeleted && m.Content == ""));
        var entry = Assert.Single(await w.Audit(g.Owner, g, "?action=message.delete"));
        Assert.Equal((g.Members[2].Id, g.Members[0].Id, channel), (entry.GetProperty("actorId").GetGuid(), entry.GetProperty("targetUserId").GetGuid(), entry.GetProperty("channelId").GetGuid()));
        Assert.Equal(g.Members[0].Username, entry.GetProperty("changes").GetProperty("target").GetString());
        Assert.DoesNotContain("forget", entry.GetRawText());
        await open.Expect("audit.entry.created");
        Assert.All(open.Events.Where(e => e.Name == "message.deleted"), e => Assert.DoesNotContain("forget", e.Payload.GetRawText()));
        Assert.Equal(2, open.Events.Count(e => e.Name == "message.deleted"));
        await Is(404, Edit(g.Members[0], channel, own, "back"));
        Assert.Equal(4, (await Page(g.Owner, channel)).GetProperty("rev").GetInt64());
    }

    [Fact]
    public async Task A_voice_mute_does_not_stop_anyone_from_typing()
    {
        var (g, channel) = await Setup(GuildRole.Member);
        await Is(200, w.Patch(g.Owner, g, g.Members[0], new { serverMuted = true }));
        await Is(200, Post(g.Members[0], channel, "x"));
    }

    // ---- what is sent ----

    [Theory]
    [InlineData("  hi  ", "hi")]
    [InlineData("a\r\nb\rc", "a\nb\nc")]
    [InlineData("a\u0000b\u0007c\u202Ed\u2066e\u200Ff", "abcdef")]
    [InlineData("\U0001F468\u200D\U0001F469", "\U0001F468\u200D\U0001F469")] // an emoji of several parts stays whole
    [InlineData("<img src=x onerror=alert(1)>", "<img src=x onerror=alert(1)>")] // kept as text; the page shows it as text
    [InlineData("   \n ", null)]
    [InlineData("\u200B\u200D\u202E", null)]
    [InlineData("", null)]
    [InlineData(null, null)]
    public async Task Text_is_cleaned_and_must_be_visible(string? typed, string? kept)
    {
        var (g, channel) = await Setup();
        var res = await Post(g.Owner, channel, typed);
        if (kept is null) Assert.Equal(400, (int)res.StatusCode);
        else Assert.Equal(kept, (await ModerationWorld.Json(res)).GetProperty("content").GetString());
    }

    [Fact]
    public async Task At_most_2000_characters_and_never_without_a_nonce()
    {
        var (g, channel) = await Setup();
        await Is(200, Post(g.Owner, channel, new string('x', 2000)));
        await Is(400, Post(g.Owner, channel, new string('x', 2001)));
        await Is(400, Post(g.Owner, channel, "x", Guid.Empty));
        Assert.Single(Texts(await Page(g.Owner, channel)));
    }

    [Fact]
    public async Task Ten_in_ten_seconds_over_all_channels_and_only_for_that_account()
    {
        var (g, channel) = await Setup(GuildRole.Member);
        var second = await w.NewChannel(g, "text");
        for (var i = 0; i < 10; i++) await Is(200, Post(g.Members[0], i % 2 == 0 ? channel : second, $"{i}"));
        var refused = await Post(g.Members[0], channel, "one too many");
        Assert.Equal(429, (int)refused.StatusCode);
        Assert.InRange(refused.Headers.RetryAfter!.Delta!.Value.TotalSeconds, 1, 10);
        await Is(200, Post(g.Owner, channel, "someone else"));
    }

    // ---- keeping every screen right ----

    [Fact]
    public async Task The_same_nonce_is_one_message_also_at_once()
    {
        var (g, channel) = await Setup(GuildRole.Member);
        await using var open = await w.Gateway(g.Owner);
        var nonce = Guid.NewGuid();
        var answers = await Task.WhenAll(Enumerable.Range(0, 8).Select(_ => Post(g.Members[0], channel, "once", nonce)));
        var ids = new HashSet<Guid>();
        foreach (var a in answers) ids.Add((await ModerationWorld.Json(a)).GetProperty("id").GetGuid());
        Assert.Single(ids);
        await Is(200, Post(g.Owner, channel, "once", nonce)); // someone else's is their own
        Assert.Equal(2, Texts(await Page(g.Owner, channel)).Count);
        await Task.Delay(300);
        Assert.Equal(2, open.Events.Count(e => e.Name == "message.created"));
    }

    [Fact]
    public async Task Many_writing_at_once_get_numbers_without_gaps_and_none_is_visible_early()
    {
        var (g, channel) = await Setup(Enumerable.Repeat(GuildRole.Member, 6).ToArray());
        var done = false;
        var watching = Task.Run(async () =>
        {
            // Whatever is visible is complete: a gap would be a number that shows before a lower one.
            while (!done)
            {
                var c = await ModerationWorld.Json(await w.Client(g.Owner).GetAsync(Url(channel, "changes?since=0")));
                var revs = c.GetProperty("messages").EnumerateArray().Select(m => m.GetProperty("rev").GetInt64()).ToList();
                Assert.Equal(Enumerable.Range(1, (int)c.GetProperty("rev").GetInt64()).Select(i => (long)i), revs);
            }
        });
        var sent = await Task.WhenAll(g.Members.SelectMany(m => Enumerable.Range(0, 8).Select(i => Post(m, channel, $"{i}"))));
        done = true;
        await watching;
        foreach (var s in sent) Assert.Equal(200, (int)s.StatusCode);
        var rows = await w.Read(db => db.Messages.Where(m => m.ConversationId == channel).OrderBy(m => m.Seq).ToListAsync());
        Assert.Equal(Enumerable.Range(1, 48).Select(i => (long)i), rows.Select(m => m.Seq));
    }

    [Fact]
    public async Task Pages_go_back_by_place_and_changes_have_a_limit()
    {
        var (g, channel) = await Setup();
        await Fill(g.Owner, channel, 101);
        var first = await Page(g.Owner, channel);
        Assert.Equal((50, "m101", true, 101), (Texts(first).Count, Texts(first)[0], first.GetProperty("more").GetBoolean(), first.GetProperty("rev").GetInt64()));
        var last = await Page(g.Owner, channel, "?before=2");
        Assert.Equal(["m1"], Texts(last));
        Assert.False(last.GetProperty("more").GetBoolean());
        Assert.False((await Page(g.Owner, channel, "?before=51")).GetProperty("more").GetBoolean()); // exactly 50 left

        Assert.Equal((false, 100), await Since(1));
        Assert.Equal((true, 0), await Since(0));   // 101 is too many
        Assert.Equal((false, 0), await Since(101));
        Assert.Equal((true, 0), await Since(102)); // the server went back to a backup

        async Task<(bool, int)> Since(long rev)
        {
            var c = await ModerationWorld.Json(await w.Client(g.Owner).GetAsync(Url(channel, $"changes?since={rev}")));
            return (c.GetProperty("reset").GetBoolean(), c.GetProperty("messages").GetArrayLength());
        }
    }

    [Fact]
    public async Task Deleting_an_account_removes_its_messages_and_everyone_loads_again()
    {
        var (g, channel) = await Setup(GuildRole.Member);
        var ann = g.Members[0];
        await Sent(ann, channel, "hers");
        await Sent(g.Owner, channel, "his");
        await using var open = await w.Gateway(g.Owner);
        var writing = Enumerable.Range(0, 6).Select(i => Post(ann, channel, $"late {i}")).ToList(); // must neither survive nor get stuck
        await Is(204, w.Client(ann).DeleteAsync("/api/users/@me"));
        foreach (var r in await Task.WhenAll(writing)) Assert.Contains((int)r.StatusCode, new[] { 200, 401, 404 });
        Assert.Equal(channel, (await open.Expect("conversation.reset")).GetProperty("conversationId").GetGuid());
        Assert.Equal(["his"], Texts(await Page(g.Owner, channel)));
        Assert.True((await ModerationWorld.Json(await w.Client(g.Owner).GetAsync(Url(channel, "changes?since=2")))).GetProperty("reset").GetBoolean());
        await Is(200, Post(g.Owner, channel, "goes on"));
    }

    [Fact]
    public async Task Deleting_an_account_waits_for_its_message_that_is_just_being_sent()
    {
        var (g, channel) = await Setup(GuildRole.Member);
        var ann = g.Members[0];
        Task<HttpResponseMessage> deleting = null!;
        await w.Db(async db =>
        {
            await using var step = await db.Database.BeginTransactionAsync();
            var c = (await new Brucecord.Infrastructure.Messages.EfMessageRepository(db).LockAsync(channel, ann.Id))!;
            deleting = Task.Run(() => w.Client(ann).DeleteAsync("/api/users/@me"));
            await Task.Delay(1500);
            Assert.False(deleting.IsCompleted);
            db.Messages.Add(new Message { ConversationId = channel, AuthorId = ann.Id, Nonce = Guid.NewGuid(), Content = "last", Seq = ++c.LastSeq, Rev = ++c.Rev });
            await db.SaveChangesAsync();
            await step.CommitAsync();
        });
        await Is(204, deleting);
        var after = await w.Read(db => db.Conversations.SingleAsync(c => c.Id == channel));
        Assert.Equal((2, 2), (after.Rev, after.ResetRev)); // someone may have that message on their screen
        Assert.Empty(Texts(await Page(g.Owner, channel)));
    }

    // ---- channels ----

    [Fact]
    public async Task Only_text_channels_have_one_and_it_goes_with_the_channel()
    {
        var (g, channel) = await Setup();
        await Sent(g.Owner, channel, "x");
        var channels = (await ModerationWorld.Json(await w.Client(g.Owner).GetAsync($"/api/guilds/{g.Id}/channels"))).EnumerateArray().ToList();
        Assert.All(channels, c => Assert.Equal(c.GetProperty("type").GetString() == "text", c.GetProperty("conversationId").ValueKind == JsonValueKind.String));
        foreach (var c in channels.Where(c => c.GetProperty("type").GetString() == "text")) await Page(g.Owner, c.GetProperty("conversationId").GetGuid());
        await Is(204, w.Client(g.Owner).DeleteAsync($"/api/channels/{channel}"));
        Assert.Equal(0, await w.Read(db => db.Conversations.CountAsync(c => c.Id == channel)) + await w.Read(db => db.Messages.CountAsync(m => m.ConversationId == channel)));
    }

    [Fact]
    public async Task A_channel_made_by_an_older_version_gets_its_place_at_the_next_start_and_the_others_keep_theirs()
    {
        var (g, channel) = await Setup();
        await Sent(g.Owner, channel, "stays");
        var made = await w.NewChannel(g, "text");
        await w.Db(db => db.Conversations.Where(c => c.Id == made).ExecuteDeleteAsync()); // as the older version leaves it
        await Is(404, Post(g.Owner, made, "x"));
        for (var i = 0; i < 2; i++)
            using (var scope = w.Api.Services.CreateScope())
                await MissingConversations.AddAsync(scope.ServiceProvider, Microsoft.Extensions.Logging.Abstractions.NullLogger.Instance);
        await Is(200, Post(g.Owner, made, "x"));
        Assert.Equal(["stays"], Texts(await Page(g.Owner, channel)));
        Assert.Equal(0, await w.Read(db => db.Conversations.CountAsync(c => c.ChannelId == g.VoiceChannelId)));
    }

    [Fact]
    public async Task The_migration_gives_old_text_channels_theirs_and_stops_if_there_are_messages()
    {
        var connection = new Npgsql.NpgsqlConnectionStringBuilder(await w.Read(db => Task.FromResult(db.Database.GetConnectionString()!))) { Database = "m" + Guid.NewGuid().ToString("N") }.ToString();
        await using var db = new BrucecordDbContext(new DbContextOptionsBuilder<BrucecordDbContext>().UseNpgsql(connection).Options);
        var migrator = db.GetService<IMigrator>();
        await migrator.MigrateAsync("EndLogins");
        await db.Database.ExecuteSqlRawAsync("""
            INSERT INTO "Users" ("Id","Username","Email","PasswordHash","Status","InstanceRole","LoginsEndPending","CreatedAt","UpdatedAt")
            VALUES ('00000000-0000-0000-0000-000000000001','a','a@b','x',0,0,false,now(),now());
            INSERT INTO "Guilds" ("Id","Name","OwnerId","CreatedAt","UpdatedAt") VALUES ('00000000-0000-0000-0000-000000000002','g','00000000-0000-0000-0000-000000000001',now(),now());
            """);
        foreach (var (id, type) in new[] { (3, 1), (4, 2), (5, 0) })
            await db.Database.ExecuteSqlRawAsync($"""
                INSERT INTO "Channels" ("Id","GuildId","Type","Name","Position","Bitrate","IsLocked","VideoEnabled","StreamingEnabled","SoundboardEnabled","RequirePushToTalk","IsPrivate","SlowModeSeconds","IsReadOnly","PermissionsSynced","CreatedAt","UpdatedAt")
                VALUES ('00000000-0000-0000-0000-00000000000{id}','00000000-0000-0000-0000-000000000002',{type},'c',0,64000,false,true,true,true,false,false,0,false,true,now(),now())
                """);
        const string old = """INSERT INTO "Messages" ("Id","ChannelId","AuthorId","Content","IsDeleted","CreatedAt","UpdatedAt") VALUES (gen_random_uuid(),'00000000-0000-0000-0000-000000000003','00000000-0000-0000-0000-000000000001','x',false,now(),now())""";
        await db.Database.ExecuteSqlRawAsync(old);
        Assert.Contains("already", (await Assert.ThrowsAsync<Npgsql.PostgresException>(() => migrator.MigrateAsync())).Message);
        await db.Database.ExecuteSqlRawAsync("""DELETE FROM "Messages" """);
        await migrator.MigrateAsync();
        Assert.Equal([Guid.Parse("00000000-0000-0000-0000-000000000003")], await db.Conversations.Select(c => c.ChannelId!.Value).ToListAsync());
        db.Messages.Add(new Message { ConversationId = Guid.Parse("00000000-0000-0000-0000-000000000003"), AuthorId = Guid.Parse("00000000-0000-0000-0000-000000000001"), Content = "x", Seq = 1, Rev = 1 });
        await db.SaveChangesAsync();
        await migrator.MigrateAsync("EndLogins"); // and back
        await db.Database.EnsureDeletedAsync();
    }

    [Fact]
    public void The_pace_lets_go_again()
    {
        var time = new Clock();
        var pace = new MessagePace(new MessageLimits(PerWindow: 2, WindowSeconds: 10), time);
        var ann = Guid.NewGuid();
        pace.Take(ann);
        time.Now += TimeSpan.FromSeconds(4);
        pace.Take(ann);
        Assert.Equal(6, Assert.Throws<Brucecord.Application.Common.AppException>(() => pace.Take(ann)).RetryAfter);
        time.Now += TimeSpan.FromSeconds(6);
        pace.Take(ann);
        Assert.Throws<Brucecord.Application.Common.AppException>(() => pace.Take(ann));
    }

    private sealed class Clock : TimeProvider
    {
        public DateTimeOffset Now = DateTimeOffset.UnixEpoch;
        public override DateTimeOffset GetUtcNow() => Now;
    }
}
