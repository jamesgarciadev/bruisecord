using Brucecord.Application.Common;
using Brucecord.Application.Guilds;
using Brucecord.Application.Messages;
using Brucecord.Application.Pairing;
using Brucecord.Application.Voice;
using Brucecord.Domain;

namespace Brucecord.Application.Auth;

/// <summary>
/// Account lifecycle use cases (settings ▸ Account):
///  • DisableAsync — reversible: flags the user and ends everything they have open. Every request checks the
///    flag, so an access token doesn't outlive it.
///  • DeleteAsync — permanent: owned guilds are transferred to the most senior remaining member
///    (Admin ▸ Moderator ▸ Member, oldest join first) or deleted when the user is the last one;
///    every other guild gets a member-removed broadcast; the user row is deleted and DB cascades
///    remove memberships, messages, invites, soundboard uploads and refresh tokens.
/// </summary>
public class AccountService(IAuthRepository repo, IRealtimeGateway gateway, VoiceEnforcer voice, IOpenConnections connections,
    IMessageRepository messages, ConversationService conversations, PresenceService presence)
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
        RefuseOwner(user);

        user.DisabledAt = DateTime.UtcNow;
        await repo.SaveChangesAsync(ct); // first: this waits for a login that is just being made, and refuses later ones
        await repo.RevokeUserTokensAsync(userId, DateTime.UtcNow, ct);
        connections.Close([], userId);
        await voice.RecheckAsync(userId); // ends their call
        await voice.RecheckPrivateAsync([userId]); // and that of whoever they were talking to
        await TellGuildsAsync(userId, ct);
    }

    /// <summary>They stop or start being someone's friend.</summary>
    private async Task TellGuildsAsync(Guid userId, CancellationToken ct)
    {
        foreach (var m in await repo.ListMembershipsForUserAsync(userId, ct))
            await gateway.MemberUpdatedAsync(m.GuildId, m.ToDto("Offline"));
    }

    /// <summary>By the Owner of the server. Doing it again changes nothing.</summary>
    public async Task SetDisabledAsync(Guid userId, bool disabled, CancellationToken ct = default)
    {
        var user = await repo.FindByIdAsync(userId, ct) ?? throw new AppException(404, "Account not found.");
        if (user.DisabledAt is not null == disabled) return;
        if (disabled)
        {
            await DisableAsync(userId, ct);
            return;
        }
        user.DisabledAt = null;
        await repo.SaveChangesAsync(ct);
        await TellGuildsAsync(userId, ct);
    }

    /// <summary>Getting the server back takes logging in as its Owner, so that account has to stay usable.</summary>
    private static void RefuseOwner(User user)
    {
        if (user.InstanceRole == InstanceRole.Owner)
            throw new AppException(409, "You own this server, so this account can't be disabled or deleted.");
    }

    public async Task DeleteAsync(Guid userId, CancellationToken ct = default)
    {
        var user = await repo.FindByIdAsync(userId, ct)
                   ?? throw new AppException(404, "User not found.");
        RefuseOwner(user);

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
                await gateway.MemberUpdatedAsync(guild.Id, successor.ToDto(await presence.ShownAsync(successor.UserId, successor.User.Status)));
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
        var purged = await messages.TogetherAsync(async () =>
        {
            var gone = await messages.PurgeAsync(userId);
            await repo.RevokeUserTokensAsync(userId, DateTime.UtcNow, ct);
            await repo.DeleteUserAsync(userId, ct);
            await repo.SaveChangesAsync(ct);
            return gone;
        });
        connections.Close([], userId);
        await conversations.TellPurgedAsync(purged);
        await voice.RecheckAsync(userId); // ends their call
        await voice.RecheckRoomsAsync(purged.Where(p => p.Gone).Select(p => p.ConversationId).ToList()); // and that of the others
    }
}
