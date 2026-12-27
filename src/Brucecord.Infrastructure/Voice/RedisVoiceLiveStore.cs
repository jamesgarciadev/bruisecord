using System.Text.Json;
using Brucecord.Application.Voice;
using StackExchange.Redis;

namespace Brucecord.Infrastructure.Voice;

/// <summary>`voice:live:{userId}`. Renewed by the 30 s sweep; expires if we lose track of someone.</summary>
public class RedisVoiceLiveStore(IConnectionMultiplexer redis) : IVoiceLiveStore
{
    private static readonly TimeSpan Ttl = TimeSpan.FromMinutes(3);
    private static string Key(Guid userId) => $"voice:live:{userId}";

    public Task SetAsync(Guid userId, LiveLocation location, CancellationToken ct = default) =>
        redis.GetDatabase().StringSetAsync(Key(userId), JsonSerializer.Serialize(location), Ttl);

    public async Task<LiveLocation?> GetAsync(Guid userId, CancellationToken ct = default)
    {
        var json = await redis.GetDatabase().StringGetAsync(Key(userId));
        return json.IsNullOrEmpty ? null : JsonSerializer.Deserialize<LiveLocation>((string)json!);
    }

    public Task RemoveAsync(Guid userId, CancellationToken ct = default) =>
        redis.GetDatabase().KeyDeleteAsync(Key(userId));
}
