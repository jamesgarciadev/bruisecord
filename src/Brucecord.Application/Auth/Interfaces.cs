using Brucecord.Domain;

namespace Brucecord.Application.Auth;

public interface IPasswordHasher
{
    string Hash(string password);
    bool Verify(string password, string storedHash);
}

public interface IAccessTokenProvider
{
    (string Token, DateTime ExpiresAt) Create(User user);
}

/// <summary>Persistence seam — implemented by Infrastructure (EF Core). Application never touches DbContext.</summary>
public interface IAuthRepository
{
    Task<User?> FindByIdentifierAsync(string identifier, CancellationToken ct = default);   // email OR username
    Task<User?> FindByIdAsync(Guid id, CancellationToken ct = default);
    Task<bool> ExistsUsernameAsync(string username, CancellationToken ct = default);
    Task<bool> ExistsEmailAsync(string email, CancellationToken ct = default);
    /// <summary>Saves at once. Throws a 409 if the name or email was taken in the meantime.</summary>
    Task AddUserAsync(User user, CancellationToken ct = default);
    Task<Invite?> FindInviteByCodeAsync(string code, CancellationToken ct = default);
    Task AddRefreshTokenAsync(RefreshToken token, CancellationToken ct = default);
    Task<RefreshToken?> FindRefreshTokenByHashAsync(string hash, CancellationToken ct = default);
    Task RevokeFamilyAsync(Guid familyId, DateTime utcNow, CancellationToken ct = default);
    Task<int> SaveChangesAsync(CancellationToken ct = default);
    /// <summary>
    /// The account as it is saved right now, or null if it is gone. Until the end of the transaction nobody else can make a
    /// login for it or change its password, so whatever was decided on this holds.
    /// </summary>
    Task<User?> LockAsync(Guid userId, CancellationToken ct = default);
    Task<bool> IsFamilyOpenAsync(Guid familyId, CancellationToken ct = default);

    // --- Account lifecycle (disable / delete) ---
    Task<List<Guild>> ListOwnedGuildsAsync(Guid userId, CancellationToken ct = default);
    Task<List<GuildMember>> ListMembershipsForUserAsync(Guid userId, CancellationToken ct = default);   // includes Guild
    Task<List<GuildMember>> ListGuildMembersAsync(Guid guildId, CancellationToken ct = default);         // includes User
    /// <summary>Accounts whose connections and calls the running server still has to cut.</summary>
    Task<List<Guid>> ListLoginsEndPendingAsync(CancellationToken ct = default);
    Task ClearLoginsEndPendingAsync(Guid userId, CancellationToken ct = default);
    Task RevokeUserTokensAsync(Guid userId, DateTime utcNow, CancellationToken ct = default);
    Task RevokeOtherFamiliesAsync(Guid userId, Guid? exceptFamilyId, DateTime utcNow, CancellationToken ct = default);
    Task DeleteGuildAsync(Guid guildId, CancellationToken ct = default);   // DB cascades channels/members/invites
    Task DeleteUserAsync(Guid userId, CancellationToken ct = default);     // DB cascades memberships/messages/invites/uploads/tokens
}
