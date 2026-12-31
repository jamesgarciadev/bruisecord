using System.Collections.Concurrent;
using System.Net.Http.Json;
using System.Reflection;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Brucecord.Application.Voice;
using Brucecord.Domain;
using Brucecord.Infrastructure.Voice;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

namespace Brucecord.Api.Tests;

[CollectionDefinition("ringing")]
public class RingCollection : ICollectionFixture<RingWorld>;

/// <summary>A server whose clock stands still until a test moves it. The database still stamps rows with the real time.</summary>
public class RingWorld : ModerationWorld
{
    public StoppedClock Time { get; } = new();
    public Logbook Log { get; } = new();

    protected override void Configure(IWebHostBuilder b) => b.ConfigureTestServices(s =>
    {
        s.AddSingleton<ILoggerProvider>(Log);
        s.RemoveAll<TimeProvider>();
        s.AddSingleton<TimeProvider>(Time);
        s.RemoveAll<IRoomAccess>();
        s.AddScoped(sp => HookedRooms.Around(ActivatorUtilities.CreateInstance<EfRoomAccess>(sp)));
    });

    public class StoppedClock : TimeProvider
    {
        public DateTimeOffset Now = DateTimeOffset.UtcNow;
        public override DateTimeOffset GetUtcNow() => Now;
        public void Pass(double seconds) => Now += TimeSpan.FromSeconds(seconds);
    }

    /// <summary>What <see cref="CallService"/> wrote to the log.</summary>
    public sealed class Logbook : ILoggerProvider, ILogger
    {
        public ConcurrentQueue<(LogLevel Level, string Text)> Lines { get; } = new();
        public ILogger CreateLogger(string category) => category == typeof(CallService).FullName ? this : NullLogger.Instance;
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel level) => true;
        public void Log<TState>(LogLevel level, EventId id, TState state, Exception? e, Func<TState, Exception?, string> text) => Lines.Enqueue((level, text(state, e)));
        public void Dispose() { }
    }
}

/// <summary>The real room check, where something can happen right after it answered.</summary>
public class HookedRooms : DispatchProxy
{
    public static Func<Guid, Guid, Task>? AfterFind { get; set; }
    private IRoomAccess _real = null!;

    public static IRoomAccess Around(IRoomAccess real)
    {
        var proxy = Create<IRoomAccess, HookedRooms>();
        ((HookedRooms)(object)proxy)._real = real;
        return proxy;
    }

    protected override object? Invoke(MethodInfo? method, object?[]? args)
    {
        var result = method!.Invoke(_real, args);
        return method.Name == nameof(IRoomAccess.FindAsync) && AfterFind is { } then ? Then((Task<RoomAccess?>)result!, () => then((Guid)args![0]!, (Guid)args[1]!)) : result;
    }

    private static async Task<RoomAccess?> Then(Task<RoomAccess?> found, Func<Task> then)
    {
        var access = await found;
        await then();
        return access;
    }
}

/// <summary>docs/messages-design.md, section 3: who is rung, for how long, and the line that says who called.</summary>
[Collection("ringing")]
public class CallRingTests : IAsyncLifetime
{
    private const string Api = "/api/conversations";
    private readonly RingWorld _w;
    public CallRingTests(RingWorld w) => _w = w;
    public Task InitializeAsync() { Reset(); return Task.CompletedTask; }
    public Task DisposeAsync() { Reset(); return Task.CompletedTask; }
    private void Reset() { _w.Voice.Reset(); _w.Time.Now = DateTimeOffset.UtcNow; HookedRooms.AfterFind = null; _w.Log.Lines.Clear(); }

    // ---- what people do ----

    private async Task<Guid> Private(User a, User b) =>
        (await ModerationWorld.Json(await _w.Client(a).PostAsync($"{Api}/private/{b.Id}", null))).GetProperty("id").GetGuid();
    private async Task<Guid> Group(User by, params User[] others) =>
        (await ModerationWorld.Json(await _w.Client(by).PostAsJsonAsync($"{Api}/groups", new { userIds = others.Select(u => u.Id) }))).GetProperty("id").GetGuid();
    private async Task<(User Ann, User Bob, User Cat, Guid Id, TestGuild Guild)> GroupOfThree()
    {
        var g = await _w.NewGuild(GuildRole.Member, GuildRole.Member, GuildRole.Member);
        return (g.Members[0], g.Members[1], g.Members[2], await Group(g.Members[0], g.Members[1], g.Members[2]), g);
    }
    private Task<HttpResponseMessage> Answer(User who, Guid id) => _w.Client(who).PostAsync($"{Api}/{id}/ring/answer", null);
    private Task<HttpResponseMessage> Decline(User who, Guid id) => _w.Client(who).PostAsync($"{Api}/{id}/ring/decline", null);
    private async Task<bool> AnswerLeavesCall(User who, Guid id) => (await ModerationWorld.Json(await Answer(who, id))).GetProperty("leavesCall").GetBoolean();
    private async Task Declined(User who, Guid id) => Assert.Equal(204, (int)(await Decline(who, id)).StatusCode);
    private async Task Remove(User by, Guid group, User who) => Assert.Equal(204, (int)(await _w.Client(by).DeleteAsync($"{Api}/{group}/members/{who.Id}")).StatusCode);
    private Task Disable(User who, bool disabled) => _w.Db(db => db.Users.Where(u => u.Id == who.Id)
        .ExecuteUpdateAsync(s => s.SetProperty(u => u.DisabledAt, disabled ? DateTime.UtcNow : null)));
    private Task Tick() => _w.Api.Services.GetRequiredService<CallService>().EndExpiredAsync();
    private bool InCall(User who, Guid id) => _w.Voice.Calls.ContainsKey((id, who.Id));

    // ---- what they see ----

    private static List<JsonElement> Heard(TestGateway who, string name) => who.Events.Where(e => e.Name == name).Select(e => e.Payload).ToList();
    private static Guid RingId(JsonElement e) => e.GetProperty("ringId").GetGuid();
    private static async Task Until(Func<bool> done, string what)
    {
        for (var i = 0; i < 80 && !done(); i++) await Task.Delay(50);
        Assert.True(done(), what);
    }
    /// <summary>Long enough for a notice that shouldn't come.</summary>
    private static Task Settle() => Task.Delay(300);
    private static Task Rings(TestGateway who, int times = 1) => Until(() => Heard(who, "call.ringing").Count == times, $"rings {times}, was {Heard(who, "call.ringing").Count}");
    private static Task Stops(TestGateway who, int times = 1) => Until(() => Heard(who, "call.ring.ended").Count == times, $"stops {times}, was {Heard(who, "call.ring.ended").Count}");
    private static void Nothing(TestGateway who) => Assert.DoesNotContain(who.Events, e => e.Name.StartsWith("call."));

    /// <summary>What a window that opens now is told.</summary>
    private async Task<List<JsonElement>> RingsOnConnect(User who)
    {
        await using var window = await _w.Gateway(who);
        return [.. (await window.Expect("ready")).GetProperty("rings").EnumerateArray()];
    }

    private async Task<List<JsonElement>> Lines(User reader, Guid id) =>
        [.. (await ModerationWorld.Json(await _w.Client(reader).GetAsync($"{Api}/{id}/messages"))).GetProperty("messages").EnumerateArray().Where(IsCall)];
    private static bool IsCall(JsonElement m) => m.GetProperty("event").ValueKind == JsonValueKind.String && m.GetProperty("event").GetString() == "call";
    private static string Text(JsonElement m) => m.GetProperty("content").GetString()!;

    // ---- R1, R2: thirty seconds, kept by the server ----

    [Fact]
    public async Task Calling_rings_the_others_for_thirty_seconds_and_the_call_goes_on()
    {
        var (ann, bob, cat, id, _) = await GroupOfThree();
        await using var anns = await _w.Gateway(ann);
        await using var bobs = await _w.Gateway(bob);
        await using var cats = await _w.Gateway(cat);
        await _w.Connect(ann, id);
        foreach (var other in new[] { bobs, cats })
        {
            await Rings(other);
            var ring = Heard(other, "call.ringing")[0];
            Assert.Equal((id, ann.Id, ann.Username, 30_000), (ring.GetProperty("conversationId").GetGuid(), ring.GetProperty("caller").GetProperty("id").GetGuid(),
                ring.GetProperty("caller").GetProperty("username").GetString(), ring.GetProperty("remainingMs").GetInt32()));
            Assert.Equal((true, true, false), (ring.GetProperty("sound").GetBoolean(), ring.GetProperty("notify").GetBoolean(), ring.GetProperty("leavesCall").GetBoolean()));
        }

        _w.Time.Pass(29.9);
        await Tick();
        await Settle();
        Assert.Empty(Heard(bobs, "call.ring.ended"));
        _w.Time.Pass(0.1);
        await Tick();
        foreach (var other in new[] { bobs, cats })
        {
            await Stops(other);
            Assert.Equal((RingId(Heard(other, "call.ringing")[0]), id), (RingId(Heard(other, "call.ring.ended")[0]), Heard(other, "call.ring.ended")[0].GetProperty("conversationId").GetGuid()));
        }
        Nothing(anns);
        Assert.True(InCall(ann, id));
        Assert.Equal("", Text(Assert.Single(await Lines(bob, id)))); // still on
        Assert.False(await AnswerLeavesCall(bob, id)); // and can still be joined
    }

    /// <summary>The other tests call the tick themselves; this one lets the server's own clock do it.</summary>
    [Fact]
    public async Task The_server_ends_it_by_itself()
    {
        var (ann, bob, _, id, _) = await GroupOfThree();
        await using var bobs = await _w.Gateway(bob);
        using var clock = ActivatorUtilities.CreateInstance<RingClock>(_w.Api.Services);
        await clock.StartAsync(default);
        await _w.Connect(ann, id);
        await Rings(bobs);
        _w.Time.Pass(30);
        await Stops(bobs);
        await clock.StopAsync(default);
    }

    [Fact]
    public async Task A_new_window_gets_only_the_time_that_is_left()
    {
        var (ann, bob, _, id, _) = await GroupOfThree();
        await using var bobs = await _w.Gateway(bob);
        await _w.Connect(ann, id);
        await Rings(bobs);
        _w.Time.Pass(12);
        var ring = Assert.Single(await RingsOnConnect(bob));
        Assert.Equal((RingId(Heard(bobs, "call.ringing")[0]), 18_000), (RingId(ring), ring.GetProperty("remainingMs").GetInt32()));
        Assert.Empty(await RingsOnConnect(ann));
        _w.Time.Pass(17.9);
        Assert.Equal(100, Assert.Single(await RingsOnConnect(bob)).GetProperty("remainingMs").GetInt32());
    }

    [Theory]
    [InlineData("the time is over")] // without a tick
    [InlineData("answered")]
    [InlineData("declined")]
    [InlineData("joined")]
    [InlineData("the caller left")]
    public async Task A_new_window_does_not_ring_again_once(string how)
    {
        var (ann, bob, _, id, _) = await GroupOfThree();
        await _w.Connect(ann, id);
        Assert.Single(await RingsOnConnect(bob));
        switch (how)
        {
            case "the time is over": _w.Time.Pass(30); break;
            case "answered": await AnswerLeavesCall(bob, id); break;
            case "declined": await Declined(bob, id); break;
            case "joined": await _w.Connect(bob, id); break;
            default: await _w.Drop(ann, id); break;
        }
        Assert.Empty(await RingsOnConnect(bob));
    }

    // ---- R5: one ring per caller and conversation in thirty seconds ----

    [Fact]
    public async Task Calling_again_within_thirty_seconds_does_not_ring_but_the_call_is_on()
    {
        var (ann, bob, _, id, g) = await GroupOfThree();
        var other = await Private(ann, bob);
        await using var bobs = await _w.Gateway(bob);
        await _w.Connect(ann, id);
        await Rings(bobs);
        await _w.Drop(ann, id);
        await Stops(bobs);

        _w.Time.Pass(10);
        await Tick(); // doesn't forget the limit
        await _w.Connect(ann, id);
        await Settle();
        Assert.Single(Heard(bobs, "call.ringing"));
        Assert.Empty(await RingsOnConnect(bob));
        Assert.True(InCall(ann, id));
        Assert.Equal("", Text(Assert.Single(await Lines(bob, id)))); // the same line, open again
        await _w.Drop(ann, id);

        await _w.Connect(ann, other); // another conversation has a limit of its own
        await Rings(bobs, 2);
        await _w.Drop(ann, other);

        _w.Time.Pass(19.9);
        await _w.Connect(ann, id);
        await Settle();
        Assert.Equal(2, Heard(bobs, "call.ringing").Count);
        await _w.Drop(ann, id);
        _w.Time.Pass(0.1);
        await _w.Connect(ann, id);
        await Rings(bobs, 3);
        Assert.Equal(3, Heard(bobs, "call.ringing").Select(RingId).Distinct().Count());
    }

    [Fact]
    public async Task Someone_else_may_ring_right_away()
    {
        var (ann, bob, _, id, _) = await GroupOfThree();
        await using var anns = await _w.Gateway(ann);
        await _w.Connect(ann, id);
        await _w.Drop(ann, id);
        await _w.Connect(bob, id);
        await Rings(anns);
        Assert.Equal(bob.Id, Heard(anns, "call.ringing")[0].GetProperty("caller").GetProperty("id").GetGuid());
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Two_starts_at_once_ring_once(bool samePerson)
    {
        for (var round = 0; round < 5; round++)
        {
            var (ann, bob, cat, id, _) = await GroupOfThree();
            await using var cats = await _w.Gateway(cat);
            var second = samePerson ? ann : bob;
            await _w.Connect(ann, id, webhook: false);
            await _w.Connect(second, id, webhook: false);
            var sids = (_w.Voice.Calls[(id, ann.Id)].Sid, _w.Voice.Calls[(id, second.Id)].Sid);
            await Task.WhenAll(_w.Webhook("participant_joined", id, ann, sids.Item1), _w.Webhook("participant_joined", id, second, sids.Item2)).WaitAsync(TimeSpan.FromSeconds(20));
            await Rings(cats);
            await Settle();
            Assert.Single(Heard(cats, "call.ringing"));
            Assert.Single(await Lines(cat, id));
            _w.Voice.Reset();
        }
    }

    // ---- R6: declining ----

    [Fact]
    public async Task Only_the_caller_learns_that_someone_declined()
    {
        var g = await _w.NewGuild(GuildRole.Member, GuildRole.Member, GuildRole.Member, GuildRole.Member);
        var (ann, bob, cat, dan) = (g.Members[0], g.Members[1], g.Members[2], g.Members[3]);
        var id = await Group(ann, bob, cat, dan);
        await using var anns = await _w.Gateway(ann);
        await using var bobs = await _w.Gateway(bob);
        await using var cats = await _w.Gateway(cat);
        await using var dans = await _w.Gateway(dan);
        await _w.Connect(ann, id);
        await _w.Connect(dan, id); // someone in the call isn't told either
        await Rings(bobs);
        await Rings(cats);
        await Stops(dans);
        async Task<string> Seen(User who) => string.Join('\n', await Task.WhenAll(new[] { Api, $"{Api}/{id}", $"{Api}/{id}/messages", $"{Api}/{id}/changes?since=0" }
            .Select(async path => await (await _w.Client(who).GetAsync(path)).Content.ReadAsStringAsync())));
        // Somebody's window opening or closing is no news about the call.
        List<string> Told() => [.. cats.Events.Concat(dans.Events).Where(e => e.Name != "presence.updated").Select(e => $"{e.Name} {e.Payload.GetRawText()}")];
        await Settle();
        var (events, seen, ring) = (Told(), await Seen(cat), (await RingsOnConnect(cat)).Single().GetRawText());

        await Declined(bob, id);
        await Stops(bobs);
        var told = await anns.Expect("call.declined");
        Assert.Equal((id, bob.Id, RingId(Heard(bobs, "call.ringing")[0])), (told.GetProperty("conversationId").GetGuid(), told.GetProperty("userId").GetGuid(), RingId(told)));
        await Settle();
        Assert.Equal(events, Told());
        Assert.Equal((seen, ring), (await Seen(cat), (await RingsOnConnect(cat)).Single().GetRawText()));
        Assert.DoesNotContain(bob.Id.ToString(), ring);
        Assert.Empty(Heard(bobs, "call.declined"));

        // Again, or too late: nobody is told anything.
        await Declined(bob, id);
        _w.Time.Pass(30);
        await Declined(cat, id);
        await Declined(ann, id);
        await Settle();
        Assert.Single(Heard(anns, "call.declined"));
    }

    // ---- R8: on every device ----

    [Theory]
    [InlineData("answer")]
    [InlineData("decline")]
    [InlineData("join")]
    public async Task On_one_device_stops_it_on_the_others_and_other_people_go_on_ringing(string how)
    {
        var (ann, bob, cat, id, _) = await GroupOfThree();
        await using var phone = await _w.Gateway(bob);
        await using var pc = await _w.Gateway(bob);
        await using var cats = await _w.Gateway(cat);
        await _w.Connect(ann, id);
        await Rings(phone);
        await Rings(pc);
        await Rings(cats);
        if (how == "answer") await AnswerLeavesCall(bob, id);
        else if (how == "decline") await Declined(bob, id);
        else await _w.Connect(bob, id);
        await Stops(phone);
        await Stops(pc);
        await Settle();
        Assert.Empty(Heard(cats, "call.ring.ended"));
        Assert.Single(await RingsOnConnect(cat));
    }

    [Fact]
    public async Task The_caller_leaving_stops_it_for_everyone_even_if_others_are_talking()
    {
        var g = await _w.NewGuild(GuildRole.Member, GuildRole.Member, GuildRole.Member, GuildRole.Member);
        var (ann, bob, cat, dan) = (g.Members[0], g.Members[1], g.Members[2], g.Members[3]);
        var id = await Group(ann, bob, cat, dan);
        await using var cats = await _w.Gateway(cat);
        await using var dans = await _w.Gateway(dan);
        await _w.Connect(ann, id);
        await _w.Connect(bob, id);
        await Rings(cats);
        await Rings(dans);
        await _w.Drop(ann, id);
        await Stops(cats);
        await Stops(dans);
        Assert.True(InCall(bob, id));
        Assert.Equal("", Text(Assert.Single(await Lines(cat, id))));
    }

    // ---- R9: only the people in it, now ----

    [Fact]
    public async Task Everyone_else_gets_the_same_404_and_no_notice()
    {
        var (ann, bob, _, id, g) = await GroupOfThree();
        var outsider = g.Owner;
        await using var outsiders = await _w.Gateway(outsider);
        await using var bobs = await _w.Gateway(bob);
        await _w.Connect(ann, id);
        await Rings(bobs);
        foreach (var room in new[] { id, Guid.NewGuid(), g.VoiceChannelId, await _w.NewChannel(g, "text") })
            foreach (var res in new[] { await Answer(outsider, room), await Decline(outsider, room) })
            {
                Assert.Equal(404, (int)res.StatusCode);
                Assert.Equal("Not found.", JsonDocument.Parse(await res.Content.ReadAsStringAsync()).RootElement.GetProperty("detail").GetString());
            }
        await _w.Connect(outsider, g.VoiceChannelId); // a server's room never rings
        await _w.Drop(ann, id);
        await Stops(bobs);
        await Settle();
        Nothing(outsiders);
        Assert.Single(Heard(bobs, "call.ringing"));
    }

    [Theory]
    [InlineData("is removed")]
    [InlineData("leaves")]
    [InlineData("is disabled")]
    [InlineData("deletes the account")]
    public async Task In_a_group_it_stops_at_once_for_someone_who(string how)
    {
        var (ann, bob, cat, id, _) = await GroupOfThree();
        await using var bobs = await _w.Gateway(bob);
        await using var cats = await _w.Gateway(cat);
        await _w.Connect(ann, id);
        await Rings(bobs);
        await Rings(cats);
        switch (how)
        {
            case "is removed": await Remove(ann, id, bob); await Stops(bobs); break;
            case "leaves": await Remove(bob, id, bob); await Stops(bobs); break;
            case "is disabled":
                Assert.Equal(204, (int)(await _w.Client(bob).PostAsync("/api/users/@me/disable", null)).StatusCode);
                await Disable(bob, false); // or it would be hidden from them anyway
                break;
            default: Assert.Equal(204, (int)(await _w.Client(bob).DeleteAsync("/api/users/@me")).StatusCode); break;
        }
        if (how != "deletes the account") Assert.Empty(await RingsOnConnect(bob));
        await Settle();
        Assert.Empty(Heard(cats, "call.ring.ended")); // it goes on for the others
        Assert.Single(await RingsOnConnect(cat));
        Assert.True(InCall(ann, id));
    }

    [Theory]
    [InlineData("is removed")]
    [InlineData("is disabled")]
    [InlineData("deletes the account")]
    public async Task In_a_group_it_stops_for_everyone_when_the_caller(string how)
    {
        var (ann, bob, cat, id, _) = await GroupOfThree();
        await using var cats = await _w.Gateway(cat);
        await _w.Connect(ann, id);
        await _w.Connect(bob, id);
        await Rings(cats);
        if (how == "is removed") await Remove(ann, id, ann);
        else if (how == "is disabled") Assert.Equal(204, (int)(await _w.Client(ann).PostAsync("/api/users/@me/disable", null)).StatusCode);
        else Assert.Equal(204, (int)(await _w.Client(ann).DeleteAsync("/api/users/@me")).StatusCode);
        await Stops(cats);
        Assert.Empty(await RingsOnConnect(cat));
        Assert.True(InCall(bob, id));
    }

    [Theory]
    [InlineData("the caller leaves the server")]
    [InlineData("the other is kicked")]
    [InlineData("the server is deleted")]
    [InlineData("the caller is disabled")]
    [InlineData("the caller deletes the account")]
    public async Task Between_two_people_it_stops_at_once_when(string how)
    {
        var g = await _w.NewGuild(GuildRole.Member, GuildRole.Member);
        var (ann, bob) = (g.Members[0], g.Members[1]);
        var id = await Private(ann, bob);
        await using var bobs = await _w.Gateway(bob);
        await _w.Connect(ann, id);
        await Rings(bobs);
        Assert.Equal(204, (int)(how switch
        {
            "the caller leaves the server" => await _w.Client(ann).DeleteAsync($"/api/guilds/{g.Id}/members/@me"),
            "the other is kicked" => await _w.Kick(g.Owner, g, bob),
            "the server is deleted" => await _w.Client(g.Owner).DeleteAsync($"/api/guilds/{g.Id}"),
            "the caller is disabled" => await _w.Client(ann).PostAsync("/api/users/@me/disable", null),
            _ => await _w.Client(ann).DeleteAsync("/api/users/@me"),
        }).StatusCode);
        await Stops(bobs);
        Assert.Empty(await RingsOnConnect(bob));
        Assert.Equal(404, (int)(await Answer(bob, id)).StatusCode);
        Assert.Equal(404, (int)(await Decline(bob, id)).StatusCode);
    }

    [Fact]
    public async Task Someone_added_while_it_rings_is_not_rung_and_never_sees_the_line()
    {
        var g = await _w.NewGuild(GuildRole.Member, GuildRole.Member, GuildRole.Member);
        var (ann, bob, cat) = (g.Members[0], g.Members[1], g.Members[2]);
        var id = await Group(ann, bob);
        await using var cats = await _w.Gateway(cat);
        await using var bobs = await _w.Gateway(bob);
        await _w.Connect(ann, id);
        await Rings(bobs);
        await ModerationWorld.Json(await _w.Client(ann).PutAsync($"{Api}/{id}/members/{cat.Id}", null));
        await _w.Drop(ann, id);
        await Stops(bobs);
        await Until(() => Heard(bobs, "message.updated").Count == 1, "bob sees the end of the call");
        await Settle();
        Nothing(cats);
        Assert.Empty(Heard(cats, "message.updated"));
        Assert.Empty(await Lines(cat, id));
        Assert.Single(await Lines(bob, id));
    }

    /// <summary>The check says yes, then they lose access, then they are told: whoever ends their access has to find that ring.</summary>
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Gone_between_the_check_and_the_notice_does_not_ring_on(bool disabled)
    {
        var (ann, bob, _, id, _) = await GroupOfThree();
        await using var bobs = await _w.Gateway(bob);
        Task? removal = null;
        HookedRooms.AfterFind = async (room, user) =>
        {
            if (room != id || user != bob.Id || removal is not null) return;
            removal = disabled ? _w.Client(bob).PostAsync("/api/users/@me/disable", null) : Remove(ann, id, bob);
            for (var i = 0; i < 100 && await _w.Read(db => db.ConversationMembers.AnyAsync(m => m.ConversationId == id && m.UserId == bob.Id && m.User.DisabledAt == null)); i++) await Task.Delay(20);
            await Task.Delay(300); // it is waiting for us now
        };
        await _w.Connect(ann, id);
        Assert.NotNull(removal);
        await removal.WaitAsync(TimeSpan.FromSeconds(20));
        if (disabled)
        {
            await Disable(bob, false); // or it would be hidden from them anyway
            Assert.Empty(await RingsOnConnect(bob));
            return;
        }
        await Rings(bobs);
        await Stops(bobs);
        Assert.Equal(["call.ringing", "call.ring.ended"], bobs.Events.Where(e => e.Name.StartsWith("call.")).Select(e => e.Name));
    }

    /// <summary>Changed in the database only, so nothing else had a chance to stop the ring first.</summary>
    [Fact]
    public async Task Who_may_know_is_looked_up_for_every_notice()
    {
        var g = await _w.NewGuild(GuildRole.Member, GuildRole.Member, GuildRole.Member, GuildRole.Member);
        var (ann, bob, cat, dan) = (g.Members[0], g.Members[1], g.Members[2], g.Members[3]);
        var id = await Group(ann, bob, cat, dan);
        Task Gone(User who) => _w.Db(db => db.ConversationMembers.Where(m => m.ConversationId == id && m.UserId == who.Id).ExecuteDeleteAsync());
        await using var anns = await _w.Gateway(ann);
        await using var bobs = await _w.Gateway(bob);
        await using var cats = await _w.Gateway(cat);
        await Disable(dan, true);
        await _w.Connect(ann, id);
        await Rings(bobs);
        await Rings(cats);
        await Disable(dan, false); // while disabled, no window of his could have shown it
        Assert.Empty(await RingsOnConnect(dan));

        await Gone(bob);
        await bobs.Tell("PresenceUpdate", "DoNotDisturb", null); // would show it again
        Assert.Empty(await RingsOnConnect(bob));
        Assert.Equal(404, (int)(await Answer(bob, id)).StatusCode);
        Assert.Equal(404, (int)(await Decline(bob, id)).StatusCode);
        await Gone(ann);
        await Declined(cat, id);
        await Stops(cats);
        await Settle();
        Assert.Single(Heard(bobs, "call.ringing"));
        Nothing(anns);
        await _w.Sweep();
        await Stops(bobs);
    }

    [Fact]
    public async Task Removed_while_declining_counts_as_removed()
    {
        var (ann, bob, _, id, _) = await GroupOfThree();
        await using var anns = await _w.Gateway(ann);
        await _w.Connect(ann, id);
        var asked = 0;
        HookedRooms.AfterFind = async (room, user) =>
        {
            if (room == id && user == bob.Id && ++asked == 1)
                await _w.Db(db => db.ConversationMembers.Where(m => m.ConversationId == id && m.UserId == bob.Id).ExecuteDeleteAsync());
        };
        Assert.Equal(404, (int)(await Decline(bob, id)).StatusCode);
        Assert.Equal(2, asked);
        await Settle();
        Nothing(anns);
    }

    // ---- R10: answering ----

    [Fact]
    public async Task Answering_lets_nobody_in_and_the_usual_pass_does()
    {
        var (ann, bob, cat, id, g) = await GroupOfThree();
        await using var bobs = await _w.Gateway(bob);
        await _w.Connect(ann, id);
        await Rings(bobs);
        var body = await ModerationWorld.Json(await Answer(bob, id));
        Assert.Equal(["leavesCall"], body.EnumerateObject().Select(p => p.Name)); // no pass
        Assert.False(InCall(bob, id));
        Assert.Equal(new VoiceGrants(true, true), await _w.NewTokenGrants(bob, id));

        // Removed after answering: the same check says no.
        await Remove(ann, id, bob);
        Assert.Equal(404, (int)(await Answer(bob, id)).StatusCode);
        Assert.Equal(404, (int)(await _w.Client(bob).PostAsync($"/api/voice/{id}/token", null)).StatusCode);

        _w.Time.Pass(300); // long after the ring, the call is on
        Assert.False(await AnswerLeavesCall(cat, id));
    }

    [Theory]
    [InlineData("a server's room")]
    [InlineData("another friend call")]
    public async Task The_notice_says_that_answering_leaves_another_call(string where)
    {
        var (ann, bob, cat, id, g) = await GroupOfThree();
        await using var bobs = await _w.Gateway(bob);
        await using var cats = await _w.Gateway(cat);
        var room = where == "a server's room" ? g.VoiceChannelId : await Private(bob, g.Owner);
        await _w.Connect(bob, room);
        await _w.Connect(ann, id);
        await Rings(bobs);
        await Rings(cats);
        static (bool, bool, bool) Read(JsonElement r) => (r.GetProperty("leavesCall").GetBoolean(), r.GetProperty("sound").GetBoolean(), r.GetProperty("notify").GetBoolean());
        Assert.Equal((true, false, true), Read(Heard(bobs, "call.ringing")[0])); // seen, not heard
        Assert.Equal((false, true, true), Read(Heard(cats, "call.ringing")[0]));
        Assert.Equal((true, false, true), Read(Assert.Single(await RingsOnConnect(bob))));

        await _w.Drop(bob, room); // now it may be heard
        await Rings(bobs, 2);
        Assert.Equal((false, true, true), Read(Heard(bobs, "call.ringing")[1]));
        await _w.Connect(bob, room);
        await Rings(bobs, 3);
        Assert.Equal((true, false, true), Read(Heard(bobs, "call.ringing")[2]));
        Assert.Single(Heard(bobs, "call.ringing").Select(RingId).Distinct());
        Assert.Single(Heard(cats, "call.ringing"));
        Assert.True(await AnswerLeavesCall(bob, id));
        Assert.False(await AnswerLeavesCall(cat, id));
    }

    [Fact]
    public async Task Answering_a_call_that_is_over_says_so_and_rings_nobody()
    {
        var (ann, bob, _, id, _) = await GroupOfThree();
        await using var anns = await _w.Gateway(ann);
        Assert.Equal(409, (int)(await Answer(bob, id)).StatusCode); // there never was one
        await _w.Connect(ann, id);
        await _w.Drop(ann, id);
        var res = await Answer(bob, id);
        Assert.Equal((409, "That call has ended."), ((int)res.StatusCode, JsonDocument.Parse(await res.Content.ReadAsStringAsync()).RootElement.GetProperty("detail").GetString()));
        await Settle();
        Nothing(anns);
    }

    // ---- a pass that may join a call, but not start one ----

    private Task<HttpResponseMessage> AskPass(User who, Guid room, string query = "?join=true") => _w.Client(who).PostAsync($"/api/voice/{room}/token{query}", null);
    private static async Task<(int Status, string? Why)> Refusal(HttpResponseMessage res)
    {
        Assert.False(res.IsSuccessStatusCode, "the pass was given");
        return ((int)res.StatusCode, JsonDocument.Parse(await res.Content.ReadAsStringAsync()).RootElement.GetProperty("detail").GetString());
    }

    /// <summary>What the pass says about itself: device, time, and the mark if it has one.</summary>
    private async Task<string[]> NoteOfPass(User who, Guid room, string query = "?join=true")
    {
        var part = (await ModerationWorld.Json(await AskPass(who, room, query))).GetProperty("token").GetString()!.Split('.')[1].Replace('-', '+').Replace('_', '/');
        var claims = Encoding.UTF8.GetString(Convert.FromBase64String(part.PadRight((part.Length + 3) / 4 * 4, '=')));
        return JsonDocument.Parse(claims).RootElement.GetProperty("metadata").GetString()!.Split('|');
    }
    private static bool HasMark(string[] note) => note.Length == 3 && note[2] == "join";
    private static List<string> CallNews(TestGateway who) =>
        [.. who.Events.Where(e => e.Name.StartsWith("call.") || e.Name.StartsWith("message.") || e.Name.StartsWith("voice.")).Select(e => $"{e.Name} {e.Payload.GetRawText()}")];

    [Fact]
    public async Task A_join_only_pass_is_refused_when_the_call_is_over()
    {
        var (ann, bob, _, id, _) = await GroupOfThree();
        (int, string?) ended = (409, "That call has ended.");
        Assert.Equal(ended, await Refusal(await AskPass(bob, id))); // there never was one
        await _w.Connect(ann, id);
        Assert.True(HasMark(await NoteOfPass(bob, id)));
        await _w.Drop(ann, id);
        Assert.Equal(ended, await Refusal(await AskPass(bob, id)));
        await _w.Connect(bob, id, webhook: false);
        Assert.Equal(ended, await Refusal(await AskPass(bob, id))); // only their own other window

        // On, although its line isn't there yet.
        await _w.Connect(ann, id, webhook: false);
        Assert.True(HasMark(await NoteOfPass(bob, id)));
    }

    /// <summary>Whether a call is on is nobody else's business, so access comes first.</summary>
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task An_outsider_gets_the_same_404_with_and_without_join(bool on)
    {
        var (ann, _, _, id, g) = await GroupOfThree();
        if (on) await _w.Connect(ann, id);
        var usual = await Refusal(await AskPass(g.Owner, id, ""));
        Assert.Equal(404, usual.Status);
        Assert.Equal(usual, await Refusal(await AskPass(g.Owner, id)));
        Assert.Equal(usual, await Refusal(await AskPass(g.Owner, Guid.NewGuid())));
    }

    /// <summary>Unknown isn't over, and they are checked again on arrival.</summary>
    [Fact]
    public async Task If_the_voice_server_can_not_be_asked_the_pass_is_given()
    {
        var (_, bob, _, id, _) = await GroupOfThree();
        _w.Voice.Down = true;
        Assert.True(HasMark(await NoteOfPass(bob, id)));
    }

    [Fact]
    public async Task Without_join_a_pass_is_as_before_and_starts_a_call_and_servers_ignore_it()
    {
        var (ann, bob, _, id, g) = await GroupOfThree();
        await using var bobs = await _w.Gateway(bob);
        foreach (var query in new[] { "", "?join=false" })
        {
            var note = await NoteOfPass(ann, id, query);
            Assert.Equal(2, note.Length);
            Assert.True(long.TryParse(note[1], out _));
        }
        await _w.Connect(ann, id);
        await Rings(bobs);
        Assert.Equal(ann.Id, Assert.Single(await Lines(bob, id)).GetProperty("author").GetProperty("id").GetGuid());

        Assert.Equal(2, (await NoteOfPass(bob, g.VoiceChannelId)).Length); // nobody is in it, and that is fine
        await _w.Connect(bob, g.VoiceChannelId, joinOnly: true); // such a pass doesn't exist; it wouldn't matter either
        await Settle();
        Assert.True(InCall(bob, g.VoiceChannelId));
        Assert.Empty(Heard(bobs, "voice.disconnected"));
    }

    [Fact]
    public async Task If_the_caller_hangs_up_before_they_arrive_they_are_sent_away_and_nobody_is_rung()
    {
        var (ann, bob, cat, id, _) = await GroupOfThree();
        await using var anns = await _w.Gateway(ann);
        await using var bobs = await _w.Gateway(bob);
        await using var cats = await _w.Gateway(cat);
        await _w.Connect(ann, id);
        await Rings(bobs);
        await AnswerLeavesCall(bob, id);
        var mark = HasMark(await NoteOfPass(bob, id));
        _w.Time.Pass(5);
        await _w.Drop(ann, id);
        await Until(() => Heard(anns, "message.updated").Count == 1 && Heard(cats, "message.updated").Count == 1, "the end is told");
        await Stops(cats);
        await Settle();
        var (annHeard, catHeard, line) = (CallNews(anns), CallNews(cats), Assert.Single(await Lines(ann, id)).GetRawText());

        var sid = await _w.Connect(bob, id, joinOnly: mark);
        Assert.False(InCall(bob, id));
        var told = await bobs.Expect("voice.disconnected");
        Assert.Equal((id, "call_ended"), (told.GetProperty("channelId").GetGuid(), told.GetProperty("reason").GetString()));
        await _w.Webhook("participant_left", id, bob, sid); // what the voice server reports next
        await _w.Sweep();
        await _w.Sweep();
        await Settle();
        Assert.Equal(annHeard, CallNews(anns));
        Assert.Equal(catHeard, CallNews(cats));
        Assert.Equal(line, Assert.Single(await Lines(ann, id)).GetRawText());
        Assert.Single(Heard(bobs, "voice.disconnected"));

        // Calling back on purpose still rings, at once.
        await _w.Connect(bob, id);
        await Rings(anns);
        Assert.Equal(bob.Id, Heard(anns, "call.ringing")[0].GetProperty("caller").GetProperty("id").GetGuid());
    }

    [Fact]
    public async Task If_the_news_of_the_starter_is_late_they_stay_and_the_starter_is_the_caller()
    {
        var (ann, bob, cat, id, _) = await GroupOfThree();
        await using var bobs = await _w.Gateway(bob);
        await using var cats = await _w.Gateway(cat);
        var sid = await _w.Connect(ann, id, webhook: false);
        await _w.Connect(bob, id, joinOnly: HasMark(await NoteOfPass(bob, id)));
        await Settle();
        Assert.True(InCall(bob, id));
        Assert.Empty(await Lines(cat, id));
        Nothing(cats);

        await _w.Webhook("participant_joined", id, ann, sid);
        await Rings(cats);
        Assert.Equal(ann.Id, Heard(cats, "call.ringing")[0].GetProperty("caller").GetProperty("id").GetGuid());
        Assert.Equal(ann.Id, Assert.Single(await Lines(cat, id)).GetProperty("author").GetProperty("id").GetGuid());
        await Settle();
        Nothing(bobs);
        Assert.Empty(Heard(bobs, "voice.disconnected"));
        Assert.True(InCall(bob, id));
    }

    /// <summary>The news is about their first connection. What counts is the one they have now.</summary>
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task The_mark_is_read_from_the_connection_that_is_there_now(bool nowJoinOnly)
    {
        var (_, bob, cat, id, _) = await GroupOfThree();
        await using var cats = await _w.Gateway(cat);
        var first = await _w.Connect(bob, id, webhook: false, joinOnly: !nowJoinOnly);
        await _w.Connect(bob, id, webhook: false, joinOnly: nowJoinOnly);
        await _w.Webhook("participant_joined", id, bob, first);
        if (nowJoinOnly) await Settle();
        else await Rings(cats);
        Assert.Equal(!nowJoinOnly, InCall(bob, id));
        Assert.Equal(nowJoinOnly ? 0 : 1, Heard(cats, "call.ringing").Count);
        Assert.Equal(nowJoinOnly ? 0 : 1, (await Lines(cat, id)).Count);
    }

    [Fact]
    public async Task If_they_can_not_be_sent_away_it_is_logged_and_everything_goes_on()
    {
        var (ann, bob, cat, id, _) = await GroupOfThree();
        await using var bobs = await _w.Gateway(bob);
        await using var cats = await _w.Gateway(cat);
        _w.Voice.FailIn = id;
        await _w.Connect(bob, id, joinOnly: true); // the voice server still gets its 200
        var logged = Assert.Single(_w.Log.Lines);
        Assert.Equal(LogLevel.Warning, logged.Level);
        Assert.Contains(id.ToString(), logged.Text);
        Assert.True(InCall(bob, id));
        await _w.Sweep();
        await _w.Sweep();
        Assert.Equal(bob.Id, Assert.Single(await Lines(cat, id)).GetProperty("author").GetProperty("id").GetGuid());
        await Settle();
        Nothing(cats);
        Assert.Empty(Heard(bobs, "voice.disconnected")); // they are still in it

        _w.Voice.FailIn = null;
        await _w.Connect(ann, id);
        await _w.Drop(bob, id);
        await _w.Drop(ann, id);
        Assert.NotEqual("", Text(Assert.Single(await Lines(cat, id))));
    }

    /// <summary>Whoever holds a person's lock may be waiting for the conversation's.</summary>
    [Fact]
    public async Task Sending_them_away_does_not_wait_for_their_lock()
    {
        var (_, bob, _, id, _) = await GroupOfThree();
        await _w.Connect(bob, id, webhook: false, joinOnly: true);
        using (await _w.Api.Services.GetRequiredService<UserLocks>().AcquireAsync(bob.Id))
            await _w.Api.Services.GetRequiredService<CallService>().HandleJoinedAsync(bob.Id, id).WaitAsync(TimeSpan.FromSeconds(10));
        Assert.False(InCall(bob, id));
    }

    // ---- R11: the line ----

    [Fact]
    public async Task The_line_says_who_called_and_when_and_later_how_long()
    {
        var g = await _w.NewGuild(GuildRole.Member, GuildRole.Member);
        var (ann, bob) = (g.Members[0], g.Members[1]);
        var id = await Private(ann, bob);
        await using var bobs = await _w.Gateway(bob);
        await bobs.Tell("PresenceUpdate", "DoNotDisturb", null);
        await _w.Connect(ann, id);
        await Rings(bobs);
        // The conversation first, because until now Bob didn't have it; then the line; then the ring.
        Assert.Equal(["conversation.updated", "message.created", "call.ringing"], bobs.Events.Select(e => e.Name).Where(n => n is "conversation.updated" or "message.created" or "call.ringing"));
        var line = Heard(bobs, "message.created")[0];
        Assert.Equal((true, "", ann.Id), (IsCall(line), Text(line), line.GetProperty("author").GetProperty("id").GetGuid()));
        Assert.InRange(line.GetProperty("createdAt").GetDateTime(), DateTime.UtcNow.AddMinutes(-1), DateTime.UtcNow.AddSeconds(5));

        await _w.Connect(bob, id);
        _w.Time.Pass(700);
        await _w.Drop(ann, id);
        Assert.Equal("", Text(Assert.Single(await Lines(bob, id)))); // Bob is still in it
        _w.Time.Pass(54);
        await _w.Drop(bob, id);
        await Until(() => Heard(bobs, "message.updated").Count == 1, "the end is told");
        var ended = Heard(bobs, "message.updated")[0];
        Assert.InRange(int.Parse(Text(ended)), 740, 754); // the row has the real time, a little after our clock
        Assert.Equal(line.GetProperty("rev").GetInt64() + 1, ended.GetProperty("rev").GetInt64());
        Assert.Equal((line.GetProperty("id").GetGuid(), JsonValueKind.Null), (ended.GetProperty("id").GetGuid(), ended.GetProperty("editedAt").ValueKind));

        var message = $"{Api}/{id}/messages/{line.GetProperty("id").GetGuid()}";
        Assert.Equal(400, (int)(await _w.Client(ann).PatchAsJsonAsync(message, new { content = "1" })).StatusCode);
        Assert.Equal(400, (int)(await _w.Client(ann).DeleteAsync(message)).StatusCode);

        await _w.Connect(ann, id); // a new call, a new line
        Assert.Equal(["", Text(ended)], (await Lines(bob, id)).Select(Text));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_message_in_between_stays_and_starts_a_new_line(bool byTheCaller)
    {
        var (ann, bob, _, id, _) = await GroupOfThree();
        await _w.Connect(ann, id);
        await _w.Drop(ann, id);
        var message = await ModerationWorld.Json(await _w.Client(byTheCaller ? ann : bob).PostAsJsonAsync($"{Api}/{id}/messages", new { nonce = Guid.NewGuid(), content = "Hello?" }));
        await _w.Connect(ann, id);
        Assert.Equal(2, (await Lines(bob, id)).Count);
        var page = await ModerationWorld.Json(await _w.Client(bob).GetAsync($"{Api}/{id}/messages"));
        Assert.Equal("Hello?", Text(page.GetProperty("messages").EnumerateArray().Single(m => m.GetProperty("id").GetGuid() == message.GetProperty("id").GetGuid())));
    }

    // ---- the sweep repairs ----

    [Fact]
    public async Task If_the_news_that_the_last_one_left_got_lost_the_sweep_ends_the_ring_and_the_line()
    {
        var (ann, bob, _, id, _) = await GroupOfThree();
        await using var bobs = await _w.Gateway(bob);
        await _w.Connect(ann, id);
        await Rings(bobs);
        await _w.Sweep();
        await Settle();
        Assert.Empty(Heard(bobs, "call.ring.ended")); // nothing to repair yet
        await _w.Drop(ann, id, webhook: false);
        _w.Time.Pass(20);
        await _w.Sweep();
        await Stops(bobs);
        Assert.InRange(int.Parse(Text(Assert.Single(await Lines(bob, id)))), 5, 20);

        // The same long after the ring.
        _w.Time.Pass(40);
        await _w.Connect(ann, id);
        _w.Time.Pass(100);
        await Tick();
        await _w.Drop(ann, id, webhook: false);
        await _w.Sweep();
        Assert.DoesNotContain("", (await Lines(bob, id)).Select(Text));
    }

    [Fact]
    public async Task If_the_news_that_someone_joined_got_lost_they_are_not_rung_in_the_call()
    {
        var (ann, bob, cat, id, _) = await GroupOfThree();
        await using var bobs = await _w.Gateway(bob);
        await using var cats = await _w.Gateway(cat);
        await _w.Connect(bob, id, webhook: false); // in it before the news of the caller
        await _w.Connect(ann, id);
        await Rings(cats);
        await Settle();
        Nothing(bobs);
        await _w.Connect(cat, id, webhook: false); // and while it rings
        await _w.Sweep();
        await Stops(cats);
    }

    /// <summary>For a moment while an account is being deleted: its lines are gone, and its ring isn't yet.</summary>
    [Theory]
    [InlineData("someone else calls")]
    [InlineData("the sweep comes by")]
    public async Task A_ring_without_its_line_is_ended_when(string what)
    {
        var (ann, bob, cat, id, _) = await GroupOfThree();
        await using var cats = await _w.Gateway(cat);
        await _w.Connect(ann, id);
        await Rings(cats);
        await _w.Db(db => db.Messages.Where(m => m.ConversationId == id).ExecuteDeleteAsync());
        _w.Voice.Reset();
        if (what == "the sweep comes by") await _w.Sweep();
        else
        {
            await _w.Connect(bob, id);
            await Rings(cats, 2);
        }
        await Stops(cats);
        Assert.Equal(RingId(Heard(cats, "call.ringing")[0]), RingId(Heard(cats, "call.ring.ended")[0]));
    }

    [Fact]
    public async Task If_the_news_that_it_started_got_lost_it_gets_its_line_but_no_late_ring()
    {
        var (ann, bob, _, id, g) = await GroupOfThree();
        await using var bobs = await _w.Gateway(bob);
        await _w.Connect(ann, id, webhook: false);
        await _w.Connect(g.Owner, g.VoiceChannelId, webhook: false);
        await _w.Sweep();
        await _w.Sweep();
        Assert.Equal(("", ann.Id), (Text(Assert.Single(await Lines(bob, id))), (await Lines(bob, id))[0].GetProperty("author").GetProperty("id").GetGuid()));
        await Settle();
        Nothing(bobs);
        await _w.Sweep();
        Assert.Single(await Lines(bob, id));
    }

    /// <summary>The voice server lists someone a moment before it tells us.</summary>
    [Fact]
    public async Task A_sweep_just_before_the_news_of_the_start_does_not_swallow_the_ring()
    {
        var (ann, bob, _, id, _) = await GroupOfThree();
        await using var bobs = await _w.Gateway(bob);
        var sid = await _w.Connect(ann, id, webhook: false);
        await _w.Sweep();
        await _w.Webhook("participant_joined", id, ann, sid);
        await Rings(bobs);
        Assert.Single(await Lines(bob, id));
    }

    [Fact]
    public async Task If_the_voice_server_can_not_be_reached_nobody_counts_as_gone_but_a_removal_does()
    {
        var (ann, bob, cat, id, _) = await GroupOfThree();
        await using var bobs = await _w.Gateway(bob);
        await using var cats = await _w.Gateway(cat);
        await _w.Connect(ann, id);
        await Rings(bobs);
        await Rings(cats);
        _w.Voice.Down = true;
        await Remove(ann, id, bob);
        await _w.Sweep();
        await Stops(bobs);
        await Settle();
        Assert.Empty(Heard(cats, "call.ring.ended"));
        Assert.Equal("", Text(Assert.Single(await Lines(cat, id))));
        await Remove(ann, id, ann); // the caller: it can't be her call any more
        await Stops(cats);
        _w.Voice.Down = false;
        await _w.Sweep();
        Assert.False(InCall(ann, id));
        Assert.NotEqual("", Text(Assert.Single(await Lines(cat, id))));
    }

    [Fact]
    public async Task Someone_thrown_out_on_arrival_calls_nobody()
    {
        var (ann, bob, _, id, _) = await GroupOfThree();
        await using var bobs = await _w.Gateway(bob);
        await _w.Webhook("participant_joined", id, ann, "PA_gone"); // the voice server doesn't have them any more
        await Settle();
        Nothing(bobs);
        Assert.Empty(await Lines(bob, id));
    }

    // ---- sound, and what the caller sees ----

    [Theory]
    [InlineData(UserStatus.Online, false, true, true)]
    [InlineData(UserStatus.Idle, false, true, true)]
    [InlineData(UserStatus.Invisible, false, true, true)]
    [InlineData(UserStatus.DoNotDisturb, false, false, false)]
    [InlineData(UserStatus.Online, true, false, true)]
    [InlineData(UserStatus.DoNotDisturb, true, false, false)]
    public void One_place_decides_on_sound(UserStatus status, bool inOtherCall, bool sound, bool notify) =>
        Assert.Equal(new RingAlert(sound, notify), RingRules.For(status, inOtherCall));

    [Fact]
    public async Task Do_not_disturb_silences_a_ring_that_is_on_already()
    {
        var (ann, bob, cat, id, _) = await GroupOfThree();
        await using var bobs = await _w.Gateway(bob);
        await using var cats = await _w.Gateway(cat);
        await _w.Connect(ann, id);
        await Rings(bobs);
        _w.Time.Pass(5);
        await bobs.Tell("PresenceUpdate", "DoNotDisturb", null);
        await Rings(bobs, 2);
        var (first, now) = (Heard(bobs, "call.ringing")[0], Heard(bobs, "call.ringing")[1]);
        Assert.Equal((RingId(first), false, false, 25_000), (RingId(now), now.GetProperty("sound").GetBoolean(), now.GetProperty("notify").GetBoolean(), now.GetProperty("remainingMs").GetInt32()));
        await Settle();
        Assert.Single(Heard(cats, "call.ringing"));
    }

    [Fact]
    public async Task The_caller_can_not_tell_busy_from_no_answer()
    {
        var seen = new List<string>();
        foreach (var how in new[] { "online", "do not disturb", "in another call", "offline" })
        {
            _w.Voice.Reset();
            var g = await _w.NewGuild(GuildRole.Member, GuildRole.Member);
            var (ann, bob) = (g.Members[0], g.Members[1]);
            var id = await Private(ann, bob);
            await using var bobs = how == "offline" ? null : await _w.Gateway(bob);
            if (how == "do not disturb") await bobs!.Tell("PresenceUpdate", "DoNotDisturb", null);
            if (how == "in another call") await _w.Connect(bob, g.VoiceChannelId);
            await using var anns = await _w.Gateway(ann);
            await _w.Connect(ann, id);
            _w.Time.Pass(30);
            await Tick();
            await Settle();
            var text = string.Join('\n', anns.Events.Where(e => e.Name is not "ready" and not "presence.updated").Select(e => $"{e.Name} {e.Payload.GetRawText()}"));
            text += "\n" + await (await _w.Client(ann).GetAsync($"{Api}/{id}/messages")).Content.ReadAsStringAsync();
            foreach (var (user, name) in new[] { (ann, "ann"), (bob, "bob") }) text = text.Replace(user.Id.ToString(), name).Replace(user.Username, name);
            text = Regex.Replace(text.Replace(id.ToString(), "here"), "[0-9a-f]{8}-[0-9a-f-]{27}", "id");
            seen.Add(Regex.Replace(text, @"\d{4}-\d\d-\d\dT[\d:.]+Z", "then"));
        }
        Assert.Contains("message.created", seen[0]);
        Assert.All(seen, s => Assert.Equal(seen[0], s));
    }

    // ---- everything at once ----

    /// <summary>People join, leave, answer, decline, and are removed and added, all at the same time. In the end nothing rings and no line is open.</summary>
    [Fact]
    public async Task Random_histories_never_leave_a_ring_behind()
    {
        for (var seed = 1; seed <= 12; seed++)
        {
            var random = new Random(seed);
            var g = await _w.NewGuild(GuildRole.Member, GuildRole.Member, GuildRole.Member, GuildRole.Member);
            var id = await Group(g.Members[0], [.. g.Members.Skip(1)]);
            var windows = new List<TestGateway>();
            foreach (var m in g.Members) windows.Add(await _w.Gateway(m));
            for (var step = 0; step < 6; step++)
            {
                await Task.WhenAll(Enumerable.Range(0, 5).Select(_ => (g.Members[random.Next(4)], random.Next(7))).ToList().Select(async a =>
                {
                    var (who, what) = a;
                    if (what <= 1) await _w.Connect(who, id);
                    else if (what == 2) { if (_w.Voice.Calls.TryRemove((id, who.Id), out var was)) await _w.Webhook("participant_left", id, who, was.Sid); }
                    else if (what == 3) await Answer(who, id);
                    else if (what == 4) await Decline(who, id);
                    else if (what == 5 && who != g.Members[0]) await _w.Client(g.Members[0]).DeleteAsync($"{Api}/{id}/members/{who.Id}");
                    else if (who != g.Members[0]) await _w.Client(g.Members[0]).PutAsync($"{Api}/{id}/members/{who.Id}", null);
                })).WaitAsync(TimeSpan.FromSeconds(30));
                _w.Time.Pass(random.Next(20));
            }
            foreach (var m in g.Members)
                if (_w.Voice.Calls.TryRemove((id, m.Id), out var was)) await _w.Webhook("participant_left", id, m, was.Sid);
            await Settle();
            foreach (var window in windows)
            {
                var (on, over) = (new HashSet<Guid>(), new HashSet<Guid>()); // the page's rules in section 3 of the design
                foreach (var (name, e) in window.Events)
                {
                    if (name == "call.ringing" && !over.Contains(RingId(e))) on.Add(RingId(e));
                    if (name == "call.ring.ended") { on.Remove(RingId(e)); over.Add(RingId(e)); }
                }
                Assert.True(on.Count == 0, $"seed {seed}: still rings");
                await window.DisposeAsync();
            }
            var open = await _w.Read(db => db.Messages.CountAsync(m => m.ConversationId == id && m.Event == MessageEvent.Call && m.Content == ""));
            Assert.True(open == 0, $"seed {seed}: {open} open lines");
        }
    }

    [Fact]
    public async Task The_database_did_not_change() => Assert.False(await _w.Read(db => Task.FromResult(db.Database.HasPendingModelChanges())));
}
