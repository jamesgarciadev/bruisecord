using System.Collections.Concurrent;
using Brucecord.Application.Guilds;

namespace Brucecord.Infrastructure.Guilds;

/// <summary>
/// In-memory presence for the single-server dev setup. Swap for the Redis implementation (ADR-006)
/// when the backplane/voice lands — IPresenceStore is the seam. The status someone chose isn't here but in the database.
/// </summary>
public class MemoryPresenceStore : IPresenceStore
{
    private readonly record struct Entry(int Connections, bool Idle);

    private readonly ConcurrentDictionary<Guid, Entry> _entries = new();

    public Task ConnectAsync(Guid userId, CancellationToken ct = default)
    {
        _entries.AddOrUpdate(userId, _ => new Entry(1, false), (_, e) => e with { Connections = e.Connections + 1 });
        return Task.CompletedTask;
    }

    public Task<bool> DisconnectAsync(Guid userId, CancellationToken ct = default)
    {
        var left = _entries.AddOrUpdate(userId, _ => default, (_, e) => e.Connections > 1 ? e with { Connections = e.Connections - 1 } : default);
        return Task.FromResult(left.Connections == 0);
    }

    public Task SetIdleAsync(Guid userId, bool idle, CancellationToken ct = default)
    {
        _entries.AddOrUpdate(userId, _ => default, (_, e) => e with { Idle = idle && e.Connections > 0 });
        return Task.CompletedTask;
    }

    public Task<List<PresenceSnapshot>> GetManyAsync(IReadOnlyCollection<Guid> userIds, CancellationToken ct = default)
    {
        var found = new List<PresenceSnapshot>();
        foreach (var id in userIds)
            if (_entries.TryGetValue(id, out var e)) found.Add(new PresenceSnapshot(id, e.Connections > 0, e.Idle));
        return Task.FromResult(found);
    }
}
