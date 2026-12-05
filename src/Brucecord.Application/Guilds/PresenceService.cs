using Brucecord.Domain;

namespace Brucecord.Application.Guilds;

/// <summary>§6.9: presence = Offline when no gateway session, else the user's chosen status (Invisible shows as Offline to others).</summary>
public class PresenceService(IPresenceStore store)
{
    public Task ConnectAsync(Guid userId, CancellationToken ct = default) => store.ConnectAsync(userId);
    public Task<bool> DisconnectAsync(Guid userId, CancellationToken ct = default) => store.DisconnectAsync(userId);

    public async Task SetStatusAsync(Guid userId, UserStatus status, string? customStatusText, CancellationToken ct = default)
        => await store.SetStatusAsync(userId, status, customStatusText, ct);

    /// <summary>§6.1 client-reported auto-idle: Idle in, back to Online out (never clobbers DND).</summary>
    public async Task SetIdleAsync(Guid userId, bool idle, CancellationToken ct = default)
    {
        var current = await store.GetAsync(userId, ct);
        if (current is null || !current.Connected || current.Status == UserStatus.DoNotDisturb || current.Status == UserStatus.Invisible) return;
        await store.SetStatusAsync(userId, idle ? UserStatus.Idle : UserStatus.Online, current.CustomStatusText, ct);
    }

    public async Task<Dictionary<Guid, PresenceSnapshot>> GetManyAsync(IReadOnlyCollection<Guid> userIds, CancellationToken ct = default)
    {
        var list = await store.GetManyAsync(userIds, ct);
        return list.ToDictionary(p => p.UserId);
    }

    public static string Compute(PresenceSnapshot? snapshot) => snapshot switch
    {
        { Connected: true, Status: UserStatus.Invisible } => "Offline",
        { Connected: true } => snapshot.Status.ToString(),
        _ => "Offline",
    };
}
