using System.Net.Http.Json;
using System.Reflection;
using System.Text.Json;
using Brucecord.Application.Guilds;
using Brucecord.Application.Messages;
using Brucecord.Domain;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace Brucecord.Api.Tests;

/// <summary>
/// The random histories of docs/models/messages_model.py against the real server and database: three people in one channel or group,
/// with notices lost, repeated, late and in any order, lost answers, and an account that is deleted. In the end everyone sees
/// what is in the database. The client here follows the rules in docs/messages-design.md, 2.3; the page's own is tested in web.
/// </summary>
[Collection("moderation")]
public class MessageHistoryTests(ModerationWorld w)
{
    private static readonly JsonSerializerOptions Web = new(JsonSerializerDefaults.Web);

    /// <summary>In a group, one of them is also removed and added again, and must then see only what came after.</summary>
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Everyone_ends_up_with_the_same_messages(bool group)
    {
        var told = new Told();
        await using var api = w.Api.WithWebHostBuilder(b => b.ConfigureTestServices(s =>
        {
            s.RemoveAll<MessageLimits>();
            s.AddSingleton(new MessageLimits(Page: 3, Changes: 4, PerWindow: 100_000)); // tiny, so that every history crosses them
            s.RemoveAll<IRealtimeGateway>();
            s.AddSingleton(Told.Gateway(told));
        }));
        var loads = 0;
        for (var seed = 1; seed <= 60; seed++) loads += await new History(w, api, told, seed, group).Run();
        Assert.True(loads > 60, "the limits were never crossed"); // or this would prove little
    }

    /// <summary>A late notice must not bring back what a reload removed.</summary>
    [Fact]
    public async Task A_late_notice_about_a_removed_message_is_ignored()
    {
        var g = await w.NewGuild(GuildRole.Member);
        var channel = await w.NewChannel(g, "text");
        var ann = g.Members[0];
        var client = new Client(w.Client(g.Owner), channel);
        await client.Connect();
        var late = await new Client(w.Client(ann), channel).Send(Guid.NewGuid(), "hers");
        Assert.Equal(204, (int)(await w.Client(ann).DeleteAsync("/api/users/@me")).StatusCode);
        await client.CatchUp(client.Rev);
        await client.Event(late!);
        Assert.Empty(client.Rows);
    }

    /// <summary>Stands in for the gateway and only writes down what it was asked to tell.</summary>
    public class Told : DispatchProxy
    {
        public readonly Queue<(Audience To, MessageDto? Message)> Notices = new(); // null: load again
        private Told? _into;
        public static IRealtimeGateway Gateway(Told into)
        {
            var proxy = Create<IRealtimeGateway, Told>();
            ((Told)(object)proxy)._into = into;
            return proxy;
        }

        protected override object? Invoke(MethodInfo? method, object?[]? args)
        {
            if (method!.Name == nameof(IRealtimeGateway.MessageAsync)) _into!.Notices.Enqueue(((Audience)args![0]!, (MessageDto)args[2]!));
            if (method.Name == nameof(IRealtimeGateway.ConversationResetAsync)) _into!.Notices.Enqueue(((Audience)args![0]!, null));
            return Task.CompletedTask;
        }
    }

    private sealed class Client(HttpClient http, Guid channel, Guid userId = default)
    {
        public readonly Guid UserId = userId;
        /// <summary>Out: removed from the group for now.</summary>
        public bool Connected, Gone, Out;
        public readonly List<MessageDto?> Inbox = [];
        public readonly Queue<(Guid Nonce, string Text)> Unsent = new();
        public SortedDictionary<long, MessageDto> Rows = [];
        public long Rev;
        public int Loads;
        private long? _low;
        private (long Low, MessagePageDto Page)? _latePage;
        private string Url => $"/api/conversations/{channel}";

        private async Task<T> Get<T>(string path)
        {
            var res = await http.GetAsync(Url + path);
            Assert.True(res.IsSuccessStatusCode, $"{path}: {(int)res.StatusCode}");
            return (await res.Content.ReadFromJsonAsync<T>(Web))!;
        }

        public async Task<MessageDto?> Send(Guid nonce, string text)
        {
            var res = await http.PostAsJsonAsync(Url + "/messages", new { nonce, content = text });
            Assert.True(res.IsSuccessStatusCode, $"send: {(int)res.StatusCode}");
            return await res.Content.ReadFromJsonAsync<MessageDto>(Web);
        }
        public Task<HttpResponseMessage> Edit(Guid id, string text) => http.PatchAsJsonAsync($"{Url}/messages/{id}", new { content = text });
        public Task<HttpResponseMessage> Delete(Guid id) => http.DeleteAsync($"{Url}/messages/{id}");

        public async Task Reload()
        {
            var p = await Get<MessagePageDto>("/messages");
            Rows = new(p.Messages.ToDictionary(m => m.Seq));
            (Rev, _latePage, _low) = (p.Rev, null, p.More ? Rows.Keys.First() : 0);
            Loads++;
        }

        private void Put(MessageDto m) { if (m.Seq >= _low) Rows[m.Seq] = m; }

        public async Task CatchUp(long since)
        {
            var c = await Get<MessageChangesDto>($"/changes?since={since}");
            if (c.Reset) { await Reload(); return; }
            foreach (var m in c.Messages) Put(m);
            Rev = Math.Max(Rev, c.Rev);
        }

        public async Task Connect()
        {
            Connected = true;
            Inbox.Clear();
            if (_low is null) await Reload();
            else await CatchUp(Rev);
        }

        public async Task Event(MessageDto? m)
        {
            if (m is null) { await CatchUp(Rev); return; }
            if (m.Rev <= Rev) return;
            if (m.Rev > Rev + 1) { await CatchUp(Rev); return; }
            Put(m);
            Rev = m.Rev;
        }

        public bool AtTop => _low == 0;
        public async Task AskOlder()
        {
            if (Connected && _low > 0 && _latePage is null) _latePage = (_low.Value, await Get<MessagePageDto>($"/messages?before={_low}"));
        }

        public async Task GetOlder()
        {
            if (_latePage is not var (low, p)) return;
            _latePage = null;
            if (low != _low) return;
            foreach (var m in p.Messages) Rows.TryAdd(m.Seq, m);
            _low = p.More ? p.Messages.Min(m => m.Seq) : 0;
            if (p.Rev < Rev) await CatchUp(p.Rev);
        }
    }

    private sealed class History(ModerationWorld w, WebApplicationFactory<Program> api, Told told, int seed, bool group)
    {
        private readonly Random _rng = new(seed);
        private readonly List<Client> _clients = [];
        private readonly HashSet<string> _intended = [];
        private HttpClient _owner = null!;

        public async Task<int> Run()
        {
            var g = await w.NewGuild(GuildRole.Moderator, GuildRole.Moderator); // so that anyone can delete anything
            var channel = await w.NewChannel(g, "text");
            if (group)
            {
                var made = await w.Client(g.Owner).PostAsJsonAsync("/api/conversations/groups", new { userIds = g.Members.Select(m => m.Id) });
                channel = (await ModerationWorld.Json(made)).GetProperty("id").GetGuid();
            }
            foreach (var user in new[] { g.Members[0], g.Owner, g.Members[1] })
            {
                var http = api.CreateClient();
                http.DefaultRequestHeaders.TryAddWithoutValidation("Authorization", w.Client(user).DefaultRequestHeaders.GetValues("Authorization"));
                _clients.Add(new Client(http, channel, user.Id));
                if (user == g.Owner) _owner = http;
            }
            _channel = channel;
            told.Notices.Clear();
            try
            {
                for (var step = _rng.Next(20, 80); step > 0; step--) await Step(channel, g.Members[0]);
                await Settle();
                await Check(channel, g.Members[0]);
            }
            catch (Exception e) { throw new Xunit.Sdk.XunitException($"history {seed}: {e}"); }
            return _clients.Sum(c => c.Loads);
        }

        private Guid _channel;
        private bool Chance(double p) => _rng.NextDouble() < p;

        private async Task Step(Guid channel, User first)
        {
            if (group && Chance(.06))
            {
                await InOrOut(channel, _clients[2]);
                Tell();
                return;
            }
            var c = _clients[_rng.Next(3)];
            if (c.Gone || c.Out) return;
            var what = _rng.NextDouble();
            if (what < .22)
            {
                var text = $"t{_intended.Count}";
                c.Unsent.Enqueue((Guid.NewGuid(), text));
                if (c != _clients[0]) _intended.Add(text); // those of the first may be removed with the account
                else _intended.Add("-" + text);
            }
            else if (what < .42 && c.Connected && c.Unsent.Count > 0) await SendOne(c);
            else if (what < .55 && c.Rows.Count > 0)
            {
                var m = c.Rows.Values.ElementAt(_rng.Next(c.Rows.Count));
                var res = Chance(.3) ? await c.Delete(m.Id) : await c.Edit(m.Id, $"e{_rng.Next()}");
                Assert.Contains((int)res.StatusCode, new[] { 200, 204, 400, 403, 404 });
            }
            else if (what < .61) { c.Connected = false; c.Inbox.Clear(); }
            else if (what < .72 && !c.Connected) await c.Connect();
            else if (what < .87 && c.Inbox.Count > 0) await Hear(c, _rng.Next(c.Inbox.Count)); // in any order
            else if (what < .92) await c.AskOlder();
            else if (what < .98) await c.GetOlder();
            else if (c == _clients[0] && Chance(.3))
            {
                c.Gone = true;
                using var scope = api.Services.CreateScope();
                await scope.ServiceProvider.GetRequiredService<Brucecord.Application.Auth.AccountService>().DeleteAsync(first.Id);
            }
            Tell();
        }

        private async Task InOrOut(Guid channel, Client c)
        {
            var path = $"/api/conversations/{channel}/members/{c.UserId}";
            var res = c.Out ? await _owner.PutAsync(path, null) : await _owner.DeleteAsync(path);
            Assert.True(res.IsSuccessStatusCode, $"in or out: {(int)res.StatusCode}");
            c.Out = !c.Out;
            c.Connected = false; // it still has what it had, as a page that missed the news
            c.Inbox.Clear();
        }

        private static async Task Hear(Client c, int at)
        {
            var m = c.Inbox[at];
            c.Inbox.RemoveAt(at);
            await c.Event(m);
        }

        private async Task SendOne(Client c)
        {
            var (nonce, text) = c.Unsent.Peek();
            await c.Send(nonce, text);
            if (Chance(.7)) c.Unsent.Dequeue(); // otherwise the answer is lost, and it is sent again
        }

        private void Tell()
        {
            while (told.Notices.TryDequeue(out var notice))
                foreach (var c in _clients.Where(c => c.Connected && !c.Gone && (!group || notice.To.UserIds.Contains(c.UserId)) && Chance(.85))) // some are lost
                    for (var i = Chance(.1) ? 2 : 1; i > 0; i--) c.Inbox.Add(notice.Message);              // and some come twice
        }

        private async Task Settle()
        {
            if (_clients[2].Out) await InOrOut(_channel, _clients[2]);
            foreach (var c in _clients.Where(c => !c.Gone))
            {
                if (!c.Connected) await c.Connect();
                while (c.Unsent.Count > 0) await SendOne(c);
            }
            Tell();
            foreach (var c in _clients.Where(c => !c.Gone))
            {
                while (c.Inbox.Count > 0) await Hear(c, 0);
                await c.GetOlder();
                await c.Connect();
                while (!c.AtTop) { await c.AskOlder(); await c.GetOlder(); }
            }
        }

        private async Task Check(Guid channel, User first)
        {
            var truth = await w.Read(db => db.Messages.Where(m => m.ConversationId == channel).OrderBy(m => m.Seq)
                .Select(m => new { m.Seq, m.Rev, m.Content, m.IsDeleted, m.Event }).ToListAsync());
            var from = await w.Read(db => db.ConversationMembers.Where(m => m.ConversationId == channel).ToDictionaryAsync(m => m.UserId, m => m.FromSeq));
            foreach (var c in _clients.Where(c => !c.Gone))
                Assert.Equal(truth.Where(m => m.Seq > from.GetValueOrDefault(c.UserId)).Select(m => (m.Seq, m.Rev, m.Content, m.IsDeleted)), c.Rows.Values.Select(m => (m.Seq, m.Rev, m.Content, m.IsDeleted)));
            Assert.All(truth.Where(m => m.IsDeleted), m => Assert.Equal("", m.Content));
            Assert.Equal(_clients[0].Gone ? _intended.Count(t => t[0] != '-') : _intended.Count, truth.Count(m => m.Event == MessageEvent.None)); // none lost, none twice
        }
    }
}
