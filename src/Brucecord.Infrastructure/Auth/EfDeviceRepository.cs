using Brucecord.Application.Pairing;
using Brucecord.Domain;
using Microsoft.EntityFrameworkCore;

namespace Brucecord.Infrastructure.Auth;

public class EfDeviceRepository(BrucecordDbContext db) : IDeviceRepository
{
    private const long OwnerLock = 0x4D495354; // any number, used for nothing else

    public async Task<T> TogetherAsync<T>(Func<Task<T>> work, CancellationToken ct = default)
    {
        await using var step = await db.Database.BeginTransactionAsync(ct);
        var result = await work();
        await step.CommitAsync(ct);
        return result;
    }

    public Task<Device?> FindActiveAsync(string tokenHash, CancellationToken ct = default) =>
        db.Devices.SingleOrDefaultAsync(d => d.TokenHash == tokenHash && d.RevokedAt == null, ct);

    public Task AddAsync(Device device, CancellationToken ct = default)
    {
        db.Devices.Add(device);
        return db.SaveChangesAsync(ct);
    }

    public Task SaveAsync(CancellationToken ct = default) => db.SaveChangesAsync(ct);

    public async Task<bool> TryUseRegistrationAsync(Guid deviceId, DateTime now, CancellationToken ct = default) =>
        await db.Devices.Where(d => d.Id == deviceId && d.RevokedAt == null && d.RegisterUntil > now)
            .ExecuteUpdateAsync(s => s.SetProperty(d => d.RegisterUntil, (DateTime?)null), ct) == 1;

    public async Task<bool> TryClaimOwnerAsync(User user, CancellationToken ct = default)
    {
        await db.Database.ExecuteSqlAsync($"SELECT pg_advisory_xact_lock({OwnerLock})", ct); // one at a time
        if (await FindOwnerAsync(ct) is not null) return false;
        user.InstanceRole = InstanceRole.Owner;
        await db.SaveChangesAsync(ct);
        return true;
    }

    public Task<Guid?> FindOwnerAsync(CancellationToken ct = default) =>
        db.Users.Where(u => u.InstanceRole == InstanceRole.Owner).Select(u => (Guid?)u.Id).SingleOrDefaultAsync(ct);

    public Task<bool> HasAccountsAsync(CancellationToken ct = default) => db.Users.AnyAsync(ct);

    public Task<InstanceRole?> FindRoleAsync(Guid userId, CancellationToken ct = default) =>
        db.Users.Where(u => u.Id == userId && u.DisabledAt == null).Select(u => (InstanceRole?)u.InstanceRole).SingleOrDefaultAsync(ct);

    public async Task RevokeAllOfAsync(Guid userId, DateTime now, CancellationToken ct = default)
    {
        var used = db.RefreshTokens.Where(t => t.UserId == userId && t.DeviceId != null).Select(t => t.DeviceId);
        await db.RefreshTokens.Where(t => t.RevokedAt == null && (t.UserId == userId || used.Contains(t.DeviceId)))
            .ExecuteUpdateAsync(s => s.SetProperty(t => t.RevokedAt, now), ct);
        await db.Devices.Where(d => d.RevokedAt == null && used.Contains(d.Id))
            .ExecuteUpdateAsync(s => s.SetProperty(d => d.RevokedAt, now), ct);
    }
}
