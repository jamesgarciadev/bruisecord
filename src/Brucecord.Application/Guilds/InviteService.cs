using System.Security.Cryptography;
using Brucecord.Application.Common;
using Brucecord.Application.Voice;
using Brucecord.Domain;

namespace Brucecord.Application.Guilds;

public class InviteService(IGuildsRepository repo, IRealtimeGateway gateway, GuildService guilds,
    IModerationRepository moderation, UserLocks locks, StatusService status)
{
    // URL-safe, unambiguous alphabet (§5.5: string(8))
    private const string Alphabet = "ABCDEFGHJKMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";

    public async Task<InviteDto> CreateAsync(Guid actorId, Guid guildId, CreateInviteRequest? req, CancellationToken ct = default)
    {
        if (await guilds.RequireMembershipAsync(actorId, guildId, ct) is null)
            throw new AppException(403, "You are not a member of this guild.");

        var code = await GenerateCodeAsync(ct);
        var invite = new Invite
        {
            Code = code,
            GuildId = guildId,
            CreatedById = actorId,
            MaxUses = req?.MaxUses is > 0 ? req.MaxUses : null,
            ExpiresAt = DateTime.UtcNow.AddDays(req?.ExpiresInDays is > 0 ? Math.Min(req.ExpiresInDays.Value, 365) : 7),  // §5.5 default 7 days
        };
        await repo.AddInviteAsync(invite, ct);
        await repo.SaveChangesAsync(ct);
        return ToDto(invite);
    }

    /// <summary>§9 preview: guild name, icon, member count. Anonymous allowed (like Discord).</summary>
    public async Task<InvitePreviewDto> PreviewAsync(string code, CancellationToken ct = default)
    {
        var invite = await repo.FindInviteByCodeAsync(code.Trim(), ct) ?? throw new AppException(404, "Invite not found.");
        ValidateUsable(invite);
        return new InvitePreviewDto(invite.Code, invite.Guild.Name, invite.Guild.IconKey,
            await repo.CountMembersAsync(invite.GuildId, ct));
    }

    /// <summary>Join via invite; joiner gets Member role (§5.3).</summary>
    public async Task<InviteAcceptedDto> AcceptAsync(Guid actorId, string code, CancellationToken ct = default)
    {
        using var _ = await locks.AcquireAsync(actorId, ct);
        var invite = await repo.FindInviteByCodeAsync(code.Trim(), ct) ?? throw new AppException(404, "Invite not found.");
        ValidateUsable(invite);
        var guildId = invite.GuildId;

        if (await repo.FindMembershipAsync(guildId, actorId, ct) is not null)
            throw new AppException(409, "You are already a member of this guild.");

        invite.Uses++;
        var member = new GuildMember
        {
            GuildId = guildId, UserId = actorId, Role = GuildRole.Member, JoinedAt = DateTime.UtcNow,
        };
        // Leaving doesn't shake off a server mute.
        if (await moderation.FindRestrictionAsync(guildId, actorId, ct) is { } kept)
        {
            (member.IsServerMuted, member.IsServerDeafened) = (kept.IsServerMuted, kept.IsServerDeafened);
            moderation.RemoveRestriction(kept);
        }
        await repo.AddMembershipAsync(member, ct);
        await repo.SaveChangesAsync(ct);
        await gateway.JoinGuildAsync(actorId, guildId);

        var user = await repo.FindUserAsync(actorId, ct) ?? throw new AppException(404, "User not found.");
        member.User = user;
        MemberDto dto = null!;
        await status.TellShownAsync(actorId, shown => gateway.MemberAddedAsync(guildId, dto = member.ToDto(shown)));

        // Personal event to the joiner (§8.2 guild.joined): guild + its channels, so every
        // open tab of the joiner hydrates the sidebar without a page refresh.
        var guild = await repo.FindGuildAsync(guildId, ct);
        if (guild is not null)
        {
            var guildChannels = await repo.ListChannelsAsync(new[] { guildId }, ct);
            await gateway.GuildJoinedAsync(actorId, new GuildJoinedDto(
                guild.ToDto(),
                guildChannels.Select(c => c.ToDto()).OrderBy(c => c.Type).ThenBy(c => c.Position).ToList()));
        }
        return new InviteAcceptedDto(guildId, dto);
    }

    private static void ValidateUsable(Invite invite)
    {
        if (invite.ExpiresAt is not null && invite.ExpiresAt < DateTime.UtcNow)
            throw new AppException(410, "This invite has expired.");
        if (invite.MaxUses is not null && invite.Uses >= invite.MaxUses.Value)
            throw new AppException(410, "This invite has reached its max uses.");
    }

    private async Task<string> GenerateCodeAsync(CancellationToken ct)
    {
        for (var attempt = 0; attempt < 10; attempt++)
        {
            var chars = new char[8];
            for (var i = 0; i < 8; i++) chars[i] = Alphabet[RandomNumberGenerator.GetInt32(Alphabet.Length)];
            var code = new string(chars);
            if (!await repo.InviteCodeExistsAsync(code, ct)) return code;
        }
        throw new AppException(500, "Could not generate a unique invite code.");
    }

    private static InviteDto ToDto(Invite i) => new(i.Id, i.Code, i.GuildId, i.MaxUses, i.Uses, i.ExpiresAt, i.CreatedAt);
}
