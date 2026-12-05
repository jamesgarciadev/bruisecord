using System.Collections.Concurrent;
using Brucecord.Application.Guilds;
using Brucecord.Domain;

namespace Brucecord.Infrastructure.Guilds;

/// <summary>
/// In-memory presence for the single-server dev setup. Swap for the Redis implementation (ADR-006)
/// when the backplane/voice lands — IPresenceStore is the seam.
/// </summary>
public class MemoryPresenceStore : IPresenceStore
{
    private sealed class Entry
    {
        public int Connections;
        public UserStatus Status = UserStatus.Online;
        public string? CustomStatusText;
    }

    private readonly ConcurrentDictionary<Guid, Entry> _entries = new();

    public Task ConnectAsync(Guid userId, CancellationToken ct = default)
    {
        _entries.AddOrUpdate(userId, _ => { var e = new Entry { Connections = 1 }; return e; },
            (_, e) => { e.Connections++; return e; });
        return Task.CompletedTask;
    }

    public Task<bool> DisconnectAsync(Guid userId, CancellationToken ct = default)
    {
        var wentOffline = false;
        _entries.AddOrUpdate(userId, new Entry(), (_, e) =>
        {
            e.Connections = Math.Max(0, e.Connections - 1);
            wentOffline = e.Connections == 0;
            return e;
        });
        return Task.FromResult(wentOffline);
    }

    public Task SetStatusAsync(Guid userId, UserStatus status, string? customStatusText, CancellationToken ct = default)
    {
        _entries.AddOrUpdate(userId, _ => new Entry { Connections = 1, Status = status, CustomStatusText = customStatusText },
            (_, e) => { e.Status = status; e.CustomStatusText = customStatusText; return e; });
        return Task.CompletedTask;
    }

    public Task<PresenceSnapshot?> GetAsync(Guid userId, CancellationToken ct = default) =>
        Task.FromResult(_entries.TryGetValue(userId, out var e)
            ? new PresenceSnapshot(userId, e.Connections > 0, e.Status, e.CustomStatusText)
            : null);

    public Task<List<PresenceSnapshot>> GetManyAsync(IReadOnlyCollection<Guid> userIds, CancellationToken ct = default) =>
        Task.FromResult(userIds
            .Where(id => _entries.TryGetValue(id, out _))
            .Select(id => { var e = _entries[id]; return new PresenceSnapshot(id, e.Connections > 0, e.Status, e.CustomStatusText); })
            .ToList());
}
