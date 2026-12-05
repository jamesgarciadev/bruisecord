using Brucecord.Domain;

namespace Brucecord.Application.Guilds;

/// <summary>§10.1 hierarchy rules + §10.2 matrix (Phase 1 subset).</summary>
public static class GuildPerms
{
    public static bool AtLeast(GuildRole role, GuildRole min) => role >= min;

    /// <summary>Rule 1: act only on strictly-lower members; Owner acts on everyone. Rule 3: nobody acts on Owner.</summary>
    public static bool CanActOn(GuildRole actor, GuildRole target) =>
        target != GuildRole.Owner && (actor == GuildRole.Owner || actor > target);

    /// <summary>Rule 2: grant only roles lower than your own (Admin → Moderator/Member; Owner → any).</summary>
    public static bool CanGrant(GuildRole actor, GuildRole grant) => actor > grant && grant != GuildRole.Owner;
}
