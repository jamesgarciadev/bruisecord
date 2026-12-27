using Brucecord.Application.Auth;
using Brucecord.Application.Common;
using Brucecord.Domain;

namespace Brucecord.Application.Guilds;

public class GuildService(IGuildsRepository repo, IRealtimeGateway gateway, PresenceService presence)
{
    public Task<List<Guid>> GetGuildIdsAsync(Guid userId, CancellationToken ct = default) =>
        repo.ListGuildsForUserAsync(userId, ct).ContinueWith(t => t.Result.Select(g => g.Id).ToList(), ct);

    public async Task<List<GuildDto>> ListMineAsync(Guid userId, CancellationToken ct = default)
    {
        var guilds = await repo.ListGuildsForUserAsync(userId, ct);
        return guilds.Select(g => g.ToDto()).ToList();
    }

    /// <summary>§6.2: creator becomes Owner; seeded with category "Text Channels" → #general and category "Voice Channels" → "General" (voice).</summary>
    public async Task<GuildDto> CreateAsync(Guid actorId, CreateGuildRequest req, CancellationToken ct = default)
    {
        var name = (req.Name ?? "").Trim();
        if (name.Length is < 2 or > 100) throw new AppException(400, "Guild name must be 2–100 characters.");

        var guild = new Guild { Name = name, OwnerId = actorId };
        await repo.AddGuildAsync(guild, ct);
        await repo.AddMembershipAsync(new GuildMember
        {
            GuildId = guild.Id, UserId = actorId, Role = GuildRole.Owner, JoinedAt = DateTime.UtcNow,
        }, ct);
        await repo.SaveChangesAsync(ct);   // stamps UUIDv7 ids

        var textCat = new Channel { GuildId = guild.Id, Type = ChannelType.Category, Name = "Text Channels", Position = 0 };
        var voiceCat = new Channel { GuildId = guild.Id, Type = ChannelType.Category, Name = "Voice Channels", Position = 1 };
        await repo.AddChannelAsync(textCat, ct);
        await repo.AddChannelAsync(voiceCat, ct);
        await repo.SaveChangesAsync(ct);
        await repo.AddChannelAsync(new Channel
        {
            GuildId = guild.Id, Type = ChannelType.Text, Name = "general",
            Position = 0, ParentId = textCat.Id,
        }, ct);
        await repo.AddChannelAsync(new Channel
        {
            GuildId = guild.Id, Type = ChannelType.Voice, Name = "General",
            Position = 0, ParentId = voiceCat.Id, Bitrate = 64000,
        }, ct);
        await repo.SaveChangesAsync(ct);

        await gateway.GuildCreatedAsync(guild.ToDto());
        return guild.ToDto();
    }

    public async Task<GuildDto> UpdateAsync(Guid actorId, Guid guildId, UpdateGuildRequest req, CancellationToken ct = default)
    {
        var name = (req.Name ?? "").Trim();
        if (name.Length is < 2 or > 100) throw new AppException(400, "Guild name must be 2–100 characters.");
        var guild = await RequireAdminAsync(actorId, guildId, ct);
        guild.Name = name;
        await repo.SaveChangesAsync(ct);
        await gateway.GuildUpdatedAsync(guild.ToDto());
        return guild.ToDto();
    }

    /// <summary>§10.2: delete guild — Owner only.</summary>
    public async Task DeleteAsync(Guid actorId, Guid guildId, CancellationToken ct = default)
    {
        await RequireRoleAsync(actorId, guildId, GuildRole.Owner, ct);
        var guild = await repo.FindGuildAsync(guildId, ct) ?? throw new AppException(404, "Guild not found.");
        repo.RemoveGuild(guild);
        await repo.SaveChangesAsync(ct);
        await gateway.GuildDeletedAsync(guildId);
    }

    // --- members ---

    public async Task<List<MemberDto>> ListMembersAsync(Guid actorId, Guid guildId, CancellationToken ct = default)
    {
        if (await RequireMembershipAsync(actorId, guildId, ct) is null)
            throw new AppException(403, "You are not a member of this guild.");
        var members = await repo.ListMembersAsync(guildId, ct);
        var presences = await presence.GetManyAsync(members.Select(m => m.UserId).ToList(), ct);
        return members
            .Select(m => m.ToDto(presences.TryGetValue(m.UserId, out var p) ? PresenceService.Compute(p) : "Offline"))
            .OrderByDescending(m => m.Presence != "Offline")
            .ThenBy(m => m.Nickname ?? m.DisplayName ?? m.Username, StringComparer.OrdinalIgnoreCase)
            .ToList();
    }

    /// <summary>§10.1/§10.2: nickname (self or Mod+ on lower roles), role changes (Admin+ per matrix), server mute/deafen (Mod+).</summary>
    public async Task<MemberDto> UpdateMemberAsync(Guid actorId, Guid guildId, Guid targetId, UpdateMemberRequest req, CancellationToken ct = default)
    {
        var actor = await RequireMembershipAsync(actorId, guildId, ct)
                    ?? throw new AppException(403, "You are not a member of this guild.");
        var target = await repo.FindMembershipAsync(guildId, targetId, ct)
                     ?? throw new AppException(404, "Member not found.");
        if (target.Role == GuildRole.Owner && req.Role is not null)
            throw new AppException(400, "Owner role cannot be changed (ownership transfer is not in v1).");

        if (req.Nickname is not null)
        {
            if (targetId != actorId)
            {
                if (!GuildPerms.AtLeast(actor.Role, GuildRole.Moderator) || !GuildPerms.CanActOn(actor.Role, target.Role))
                    throw new AppException(403, "Not enough permissions to change this member's nickname.");
            }
            var nick = req.Nickname.Trim();
            if (nick.Length is < 1 or > 32) throw new AppException(400, "Nickname must be 1–32 characters.");
            target.Nickname = nick;
        }

        if (req.Role is not null)
        {
            if (!GuildPerms.AtLeast(actor.Role, GuildRole.Admin))
                throw new AppException(403, "Only Admin+ can change roles.");
            if (!Enum.TryParse<GuildRole>(req.Role, ignoreCase: true, out var newRole) || newRole == GuildRole.Owner)
                throw new AppException(400, "Invalid role. Owner cannot be assigned here.");
            if (targetId == actorId) throw new AppException(400, "You cannot change your own role.");
            if (!GuildPerms.CanActOn(actor.Role, target.Role)) throw new AppException(403, "You can only act on lower-ranked members.");
            if (!GuildPerms.CanGrant(actor.Role, newRole)) throw new AppException(403, "You can only grant roles lower than your own.");
            target.Role = newRole;
        }

        if (req.ServerMuted is not null || req.ServerDeafened is not null)
        {
            if (!GuildPerms.AtLeast(actor.Role, GuildRole.Moderator) || !GuildPerms.CanActOn(actor.Role, target.Role))
                throw new AppException(403, "Only Moderator+ can server-mute/deafen.");
            if (req.ServerMuted is not null) target.IsServerMuted = req.ServerMuted.Value;
            if (req.ServerDeafened is not null) target.IsServerDeafened = req.ServerDeafened.Value;
        }

        await repo.SaveChangesAsync(ct);
        var dto = (await repo.FindMembershipAsync(guildId, targetId, ct))!.ToDto("Online"); // presence refreshed by caller list
        await gateway.MemberUpdatedAsync(guildId, dto);
        return dto;
    }

    /// <summary>§6.2: Owner must transfer ownership or delete the guild — cannot leave.</summary>
    public async Task LeaveAsync(Guid actorId, Guid guildId, CancellationToken ct = default)
    {
        var member = await RequireMembershipAsync(actorId, guildId, ct)
                     ?? throw new AppException(404, "You are not a member of this guild.");
        if (member.Role == GuildRole.Owner)
            throw new AppException(400, "Owner cannot leave — transfer ownership or delete the guild first.");
        var dto = member.ToDto("Offline");
        repo.RemoveMembership(member);
        await repo.SaveChangesAsync(ct);
        await gateway.MemberRemovedAsync(guildId, dto);
    }

    /// <summary>§10.2: kick — Admin+.</summary>
    public async Task KickAsync(Guid actorId, Guid guildId, Guid targetId, CancellationToken ct = default)
    {
        var actor = await RequireMembershipAsync(actorId, guildId, ct)
                    ?? throw new AppException(403, "You are not a member of this guild.");
        if (!GuildPerms.AtLeast(actor.Role, GuildRole.Admin))
            throw new AppException(403, "Only Admin+ can kick members.");
        var target = await repo.FindMembershipAsync(guildId, targetId, ct)
                     ?? throw new AppException(404, "Member not found.");
        if (!GuildPerms.CanActOn(actor.Role, target.Role))
            throw new AppException(403, "You can only kick lower-ranked members.");
        var dto = target.ToDto("Offline");
        repo.RemoveMembership(target);
        await repo.SaveChangesAsync(ct);
        await gateway.MemberRemovedAsync(guildId, dto);
    }

    // --- helpers ---

    public async Task<GuildMember?> RequireMembershipAsync(Guid userId, Guid guildId, CancellationToken ct = default) =>
        await repo.FindMembershipAsync(guildId, userId, ct);

    private async Task<GuildMember> RequireRoleAsync(Guid userId, Guid guildId, GuildRole min, CancellationToken ct)
    {
        var member = await repo.FindMembershipAsync(guildId, userId, ct)
                     ?? throw new AppException(403, "You are not a member of this guild.");
        if (!GuildPerms.AtLeast(member.Role, min))
            throw new AppException(403, $"Requires {min} role.");
        return member;
    }

    private async Task<Guild> RequireAdminAsync(Guid userId, Guid guildId, CancellationToken ct)
    {
        await RequireRoleAsync(userId, guildId, GuildRole.Admin, ct);
        return await repo.FindGuildAsync(guildId, ct) ?? throw new AppException(404, "Guild not found.");
    }
}
