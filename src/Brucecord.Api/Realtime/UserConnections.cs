using System.Collections.Concurrent;

namespace Brucecord.Api.Realtime;

/// <summary>Open gateway connections per user. In memory: with a second API instance this belongs in Redis.</summary>
public class UserConnections
{
    private readonly ConcurrentDictionary<string, Guid> _users = new();

    public void Add(Guid userId, string connectionId) => _users[connectionId] = userId;
    public void Remove(string connectionId) => _users.TryRemove(connectionId, out _);
    public IEnumerable<string> Of(Guid userId) => _users.Where(c => c.Value == userId).Select(c => c.Key);
}
