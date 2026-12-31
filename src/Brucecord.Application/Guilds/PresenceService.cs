using Brucecord.Application.Voice;
using Brucecord.Domain;

namespace Brucecord.Application.Guilds;

/// <summary>
/// What others see of someone (bible 6.9): the status they chose, which the database keeps, together with what only the memory
/// knows, connected and idle. To change any of it, use <see cref="StatusService"/>.
/// </summary>
public class PresenceService(IPresenceStore store)
{
    private readonly UserLocks _locks = new(); // of our own; here because this lives as long as the server

    /// <summary>One change per account at a time, with its notices. Never take a conversation's lock while holding it.</summary>
    public Task<IDisposable> LockAsync(Guid userId) => _locks.AcquireAsync(userId);

    public Task ConnectAsync(Guid userId) => store.ConnectAsync(userId);
    public Task<bool> DisconnectAsync(Guid userId) => store.DisconnectAsync(userId);
    public Task SetIdleAsync(Guid userId, bool idle) => store.SetIdleAsync(userId, idle);

    public async Task<Dictionary<Guid, PresenceSnapshot>> GetManyAsync(IReadOnlyCollection<Guid> userIds, CancellationToken ct = default)
    {
        var list = await store.GetManyAsync(userIds, ct);
        return list.ToDictionary(p => p.UserId);
    }

    /// <param name="chosen">As saved.</param>
    public async Task<string> ShownAsync(Guid userId, UserStatus chosen) => Compute((await GetManyAsync([userId])).GetValueOrDefault(userId), chosen);

    public static string Compute(PresenceSnapshot? now, UserStatus chosen) => (now, chosen) switch
    {
        (not { Connected: true }, _) or (_, UserStatus.Invisible) => nameof(Presence.Offline),
        (_, UserStatus.DoNotDisturb) => nameof(Presence.DoNotDisturb),
        ({ Idle: true }, _) => nameof(Presence.Idle),
        _ => nameof(Presence.Online),
    };
}
