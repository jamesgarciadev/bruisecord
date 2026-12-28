using System.Collections.Concurrent;
using Brucecord.Application.Pairing;

namespace Brucecord.Api.Realtime;

/// <summary>Open gateway connections. In memory: with a second API instance this belongs in Redis.</summary>
public class UserConnections : IOpenConnections
{
    private readonly ConcurrentDictionary<string, (Guid User, Guid? Device, Action Close)> _open = new();

    public void Add(string connectionId, Guid userId, Guid? deviceId, Action close) => _open[connectionId] = (userId, deviceId, close);
    public void Remove(string connectionId) => _open.TryRemove(connectionId, out _);
    public IEnumerable<string> Of(Guid userId) => _open.Where(c => c.Value.User == userId).Select(c => c.Key);

    public void Close(IReadOnlyCollection<Guid> devices, Guid? userId)
    {
        foreach (var (user, device, close) in _open.Values)
            if (user == userId || (device is { } d && devices.Contains(d))) close();
    }
}
