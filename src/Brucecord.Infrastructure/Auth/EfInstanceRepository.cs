using Brucecord.Application.Pairing;
using Brucecord.Domain;
using Microsoft.EntityFrameworkCore;

namespace Brucecord.Infrastructure.Auth;

public class EfInstanceRepository(BrucecordDbContext db) : IInstanceRepository
{
    public async Task<InstanceOverviewDto> ReadAsync(CancellationToken ct = default)
    {
        // An open app renews its login every 15 minutes, so the newest one tells when they were last here.
        var accounts = await db.Users.OrderBy(u => u.Username).Select(u => new InstanceAccountDto(u.Id, u.Username, u.DisplayName,
            u.InstanceRole.ToString(), u.DisabledAt != null, u.CreatedAt,
            db.RefreshTokens.Where(t => t.UserId == u.Id).Max(t => (DateTime?)t.CreatedAt))).ToListAsync(ct);
        var devices = await db.Devices.Where(d => d.RevokedAt == null).OrderByDescending(d => d.LastUsedAt)
            .Select(d => new InstanceDeviceDto(d.Id, d.Name, d.Type, d.PairedById, d.CreatedAt, d.LastUsedAt,
                db.RefreshTokens.Where(t => t.DeviceId == d.Id).Select(t => t.UserId).Distinct().ToList())).ToListAsync(ct);
        var addresses = await db.SavedAddresses.GroupBy(a => new { a.Address, a.UserId, a.DeviceId })
            .Select(g => new { g.Key, LastAt = g.Max(a => a.At) }).OrderByDescending(a => a.LastAt)
            .Select(a => new InstanceAddressDto(a.Key.Address, a.Key.UserId, a.Key.DeviceId, a.LastAt)).ToListAsync(ct);
        return new InstanceOverviewDto(accounts, devices, addresses);
    }

    public async Task<bool> TrySetRoleAsync(Guid userId, InstanceRole role, CancellationToken ct = default) =>
        await db.Users.Where(u => u.Id == userId && u.InstanceRole != InstanceRole.Owner)
            .ExecuteUpdateAsync(s => s.SetProperty(u => u.InstanceRole, role), ct) == 1;
}
