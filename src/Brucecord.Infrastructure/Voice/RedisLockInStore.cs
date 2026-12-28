using System.Text.Json;
using Brucecord.Application.Voice;
using StackExchange.Redis;

namespace Brucecord.Infrastructure.Voice;

/// <summary>One hash, `voice:lockin`, with a field per channel: a change to several channels is saved in one step.</summary>
public class RedisLockInStore(IConnectionMultiplexer redis) : ILockInStore
{
    private const string Key = "voice:lockin";

    public async Task<List<LockInChannel>> ListAsync() =>
        (await redis.GetDatabase().HashValuesAsync(Key)).Select(v => JsonSerializer.Deserialize<LockInChannel>((string)v!)!).ToList();

    public async Task SaveAsync(IReadOnlyCollection<LockInChannel> channels)
    {
        var step = redis.GetDatabase().CreateTransaction();
        foreach (var c in channels)
            _ = c.Groups.Count == 0
                ? step.HashDeleteAsync(Key, c.ChannelId.ToString())
                : (Task)step.HashSetAsync(Key, c.ChannelId.ToString(), JsonSerializer.Serialize(c));
        await step.ExecuteAsync();
    }
}
