using System.Text.Json;
using Brucecord.Application.Guilds;
using Brucecord.Application.Voice;
using StackExchange.Redis;

namespace Brucecord.Infrastructure.Guilds;

/// <summary>
/// §5.8/ADR-006 voice state store: a per-user JSON key (with TTL) plus a per-guild index set.
/// TTL heartbeat cleanup (§6.3): the client re-sends `voice.state.update` every 30 s while in a
/// room; a closed tab stops heart-beating and its key expires, so ghosts never stick in the
/// sidebar. Stale index entries are pruned on read.
/// DECISION-NEEDED: the 70 s TTL is our choice — §6.3 fixes the 30 s heartbeat, not the TTL.
/// 70 s tolerates two missed beats before a ghost is reaped; the fast path (LiveKit webhook
/// `participant_left` cleanup, §6.3) is a follow-up.
/// </summary>
public class RedisVoiceStateStore(IConnectionMultiplexer redis) : IVoiceStateStore
{
    private static readonly TimeSpan Ttl = TimeSpan.FromSeconds(70);
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    private static string UserKey(Guid userId) => $"voice:user:{userId}";
    private static string Index(Place place) => place.GuildId is { } guildId ? $"voice:guild:{guildId}" : $"voice:conversation:{place.ConversationId}";

    private IDatabase Db => redis.GetDatabase();

    public async Task UpsertAsync(VoiceStateDto state, CancellationToken ct = default)
    {
        var db = Db;
        await db.StringSetAsync(UserKey(state.UserId), JsonSerializer.Serialize(state, Json), Ttl);
        await db.SetAddAsync(Index(state.Place()), state.UserId.ToString());
        await db.KeyExpireAsync(Index(state.Place()), Ttl);
    }

    public async Task<VoiceStateDto?> GetAsync(Guid userId, CancellationToken ct = default)
    {
        var json = await Db.StringGetAsync(UserKey(userId));
        return json.IsNullOrEmpty ? null : JsonSerializer.Deserialize<VoiceStateDto>((string)json!, Json);
    }

    public async Task<List<VoiceStateDto>> GetManyAsync(
        IReadOnlyCollection<Place> places, CancellationToken ct = default)
    {
        var db = Db;
        var results = new List<VoiceStateDto>();
        foreach (var place in places)
        {
            var members = await db.SetMembersAsync(Index(place));
            if (members.Length == 0) continue;

            var keys = members.Select(m => (RedisKey)UserKey(Guid.Parse(m.ToString()))).ToArray();
            var values = await db.StringGetAsync(keys);

            var stale = new List<RedisValue>();
            for (var i = 0; i < members.Length; i++)
            {
                var state = values[i].IsNull ? null : JsonSerializer.Deserialize<VoiceStateDto>((string)values[i]!, Json);
                if (state?.Place() == place) results.Add(state);
                else stale.Add(members[i]); // expired, or in a call somewhere else by now
            }
            if (stale.Count > 0)
                await db.SetRemoveAsync(Index(place), stale.ToArray());
        }
        return results;
    }

    public async Task RemoveAsync(Guid userId, Place place, CancellationToken ct = default)
    {
        var db = Db;
        await db.KeyDeleteAsync(UserKey(userId));
        await db.SetRemoveAsync(Index(place), userId.ToString());
    }
}