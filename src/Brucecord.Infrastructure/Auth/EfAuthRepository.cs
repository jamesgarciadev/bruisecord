using Brucecord.Application.Auth;
using Brucecord.Domain;
using Microsoft.EntityFrameworkCore;
using Npgsql;

namespace Brucecord.Infrastructure.Auth;

public class EfAuthRepository(BrucecordDbContext db) : IAuthRepository
{
    public Task<User?> FindByIdentifierAsync(string identifier, CancellationToken ct = default) =>
        db.Users.FirstOrDefaultAsync(u => u.Email == identifier || u.Username == identifier, ct);

    public Task<User?> FindByIdAsync(Guid id, CancellationToken ct = default) =>
        db.Users.FirstOrDefaultAsync(u => u.Id == id, ct);

    public Task<bool> ExistsUsernameAsync(string username, CancellationToken ct = default) =>
        db.Users.AnyAsync(u => u.Username == username, ct);

    public Task<bool> ExistsEmailAsync(string email, CancellationToken ct = default) =>
        db.Users.AnyAsync(u => u.Email == email, ct);

    public async Task AddUserAsync(User user, CancellationToken ct = default)
    {
        db.Users.Add(user);
        try
        {
            await db.SaveChangesAsync(ct);
        }
        catch (DbUpdateException e) when (e.InnerException is PostgresException { SqlState: PostgresErrorCodes.UniqueViolation })
        {
            throw new AuthException(409, "That username or email is taken."); // by someone registering at the same moment
        }
    }

    public Task<Invite?> FindInviteByCodeAsync(string code, CancellationToken ct = default) =>
        db.Invites.FirstOrDefaultAsync(i => i.Code == code, ct);

    public async Task AddRefreshTokenAsync(RefreshToken token, CancellationToken ct = default) =>
        await db.RefreshTokens.AddAsync(token, ct);

    public Task<RefreshToken?> FindRefreshTokenByHashAsync(string hash, CancellationToken ct = default) =>
        db.RefreshTokens.FirstOrDefaultAsync(t => t.TokenHash == hash, ct);

    public async Task RevokeFamilyAsync(Guid familyId, DateTime utcNow, CancellationToken ct = default)
    {
        await db.RefreshTokens
            .Where(t => t.FamilyId == familyId && t.RevokedAt == null)
            .ExecuteUpdateAsync(s => s.SetProperty(t => t.RevokedAt, utcNow), ct);
    }

    public Task<int> SaveChangesAsync(CancellationToken ct = default) => db.SaveChangesAsync(ct);

    // NO KEY UPDATE: rows that merely point at the account can still be added, so two logins can't block each other for good.
    public Task<User?> LockAsync(Guid userId, CancellationToken ct = default) =>
        db.Users.FromSql($"SELECT * FROM \"Users\" WHERE \"Id\" = {userId} FOR NO KEY UPDATE").AsNoTracking().SingleOrDefaultAsync(ct);

    public Task<bool> IsFamilyOpenAsync(Guid familyId, CancellationToken ct = default) =>
        db.RefreshTokens.AnyAsync(t => t.FamilyId == familyId && t.RevokedAt == null, ct);

    // --- Account lifecycle (disable / delete) ---

    public async Task<List<Guild>> ListOwnedGuildsAsync(Guid userId, CancellationToken ct = default) =>
        await db.Guilds.Where(g => g.OwnerId == userId).ToListAsync(ct);

    public async Task<List<GuildMember>> ListMembershipsForUserAsync(Guid userId, CancellationToken ct = default) =>
        await db.GuildMembers.Include(m => m.Guild).Where(m => m.UserId == userId).ToListAsync(ct);

    public async Task<List<GuildMember>> ListGuildMembersAsync(Guid guildId, CancellationToken ct = default) =>
        await db.GuildMembers.Include(m => m.User).Where(m => m.GuildId == guildId).ToListAsync(ct);

    public Task<List<Guid>> ListLoginsEndPendingAsync(CancellationToken ct = default) =>
        db.Users.Where(u => u.LoginsEndPending).Select(u => u.Id).ToListAsync(ct);

    public Task ClearLoginsEndPendingAsync(Guid userId, CancellationToken ct = default) =>
        db.Users.Where(u => u.Id == userId).ExecuteUpdateAsync(s => s.SetProperty(u => u.LoginsEndPending, false), ct);

    public async Task RevokeUserTokensAsync(Guid userId, DateTime utcNow, CancellationToken ct = default) =>
        await db.RefreshTokens
            .Where(t => t.UserId == userId && t.RevokedAt == null)
            .ExecuteUpdateAsync(s => s.SetProperty(t => t.RevokedAt, utcNow), ct);

    public async Task RevokeOtherFamiliesAsync(Guid userId, Guid? exceptFamilyId, DateTime utcNow, CancellationToken ct = default) =>
        await db.RefreshTokens
            .Where(t => t.UserId == userId && t.RevokedAt == null
                && (exceptFamilyId == null || t.FamilyId != exceptFamilyId))
            .ExecuteUpdateAsync(s => s.SetProperty(t => t.RevokedAt, utcNow), ct);

    public async Task DeleteGuildAsync(Guid guildId, CancellationToken ct = default)
    {
        var guild = await db.Guilds.FindAsync([guildId], ct);
        if (guild is not null) db.Guilds.Remove(guild);
    }

    public async Task DeleteUserAsync(Guid userId, CancellationToken ct = default)
    {
        var user = await db.Users.FindAsync([userId], ct);
        if (user is not null) db.Users.Remove(user);
    }
}
