using Brucecord.Application.Common;
using Brucecord.Application.Guilds;
using Brucecord.Application.Voice;
using Brucecord.Domain;

namespace Brucecord.Application.Auth;

/// <summary>
/// Account lifecycle use cases (settings ▸ Account):
///  • DisableAsync — reversible: flags the user, revokes all refresh-token sessions; login/refresh blocked.
///    Access JWTs remain valid until their 15-minute expiry (stateless by design, §6.1).
///  • DeleteAsync — permanent: owned guilds are transferred to the most senior remaining member
///    (Admin ▸ Moderator ▸ Member, oldest join first) or deleted when the user is the last one;
///    every other guild gets a member-removed broadcast; the user row is deleted and DB cascades
///    remove memberships, messages, invites, soundboard uploads and refresh tokens.
/// </summary>
public class AccountService(IAuthRepository repo, IRealtimeGateway gateway, VoiceEnforcer voice)
{
    /// <summary>Updates profile fields. Display name: trimmed; empty → null (initials fallback); 2–32 chars.</summary>
    public async Task<PublicUser> UpdateProfileAsync(Guid userId, UpdateProfileRequest req, CancellationToken ct = default)
    {
        var user = await repo.FindByIdAsync(userId, ct) ?? throw new AppException(404, "User not found.");
        var name = req.DisplayName?.Trim();
        if (name is { Length: > 32 })
            throw new AppException(400, "Display name must be 32 characters or fewer.");
        if (name is { Length: 1 })
            throw new AppException(400, "Display name must be at least 2 characters, or empty to clear it.");
        user.DisplayName = string.IsNullOrEmpty(name) ? null : name;
        await repo.SaveChangesAsync(ct);
        return AuthService.ToPublic(user);
    }

    public async Task DisableAsync(Guid userId, CancellationToken ct = default)
    {
        var user = await repo.FindByIdAsync(userId, ct)
                   ?? throw new AppException(404, "User not found.");
        if (user.DisabledAt is not null)
            throw new AppException(400, "Account is already disabled.");

        user.DisabledAt = DateTime.UtcNow;
        await repo.RevokeUserTokensAsync(userId, DateTime.UtcNow, ct);
        await repo.SaveChangesAsync(ct);
        await voice.RecheckAsync(userId); // ends their call
    }

    public async Task DeleteAsync(Guid userId, CancellationToken ct = default)
    {
        var user = await repo.FindByIdAsync(userId, ct)
                   ?? throw new AppException(404, "User not found.");

        var handledGuilds = new HashSet<Guid>();

        // 1) Owned guilds: transfer ownership or delete when the owner is the only member.
        foreach (var guild in await repo.ListOwnedGuildsAsync(userId, ct))
        {
            var members = await repo.ListGuildMembersAsync(guild.Id, ct);
            var others = members
                .Where(m => m.UserId != userId)
                .OrderByDescending(m => m.Role)
                .ThenBy(m => m.JoinedAt)
                .ToList();

            if (others.Count > 0)
            {
                var successor = others[0];
                successor.Role = GuildRole.Owner;
                guild.OwnerId = successor.UserId;
                await repo.SaveChangesAsync(ct);
                await gateway.GuildUpdatedAsync(guild.ToDto());
                await gateway.MemberUpdatedAsync(guild.Id, successor.ToDto("Online"));
            }
            else
            {
                await repo.DeleteGuildAsync(guild.Id, ct);
                await repo.SaveChangesAsync(ct);
                await gateway.GuildDeletedAsync(guild.Id);
            }
            handledGuilds.Add(guild.Id);
        }

        // 2) Remaining guilds: tell every member the account is gone (rows cascade-delete with the user).
        foreach (var m in await repo.ListMembershipsForUserAsync(userId, ct))
        {
            if (handledGuilds.Contains(m.GuildId)) continue;   // ownership broadcasts already covered these
            await gateway.MemberRemovedAsync(m.GuildId, m.ToDto("Offline"));
        }

        // 3) Kill sessions, then delete the user — Postgres cascades do the rest.
        await repo.RevokeUserTokensAsync(userId, DateTime.UtcNow, ct);
        await repo.DeleteUserAsync(userId, ct);
        await repo.SaveChangesAsync(ct);
        await voice.RecheckAsync(userId); // ends their call
    }
}
