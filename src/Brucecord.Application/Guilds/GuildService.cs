using Brucecord.Application.Auth;
using Brucecord.Application.Common;
using Brucecord.Application.Voice;
using Brucecord.Domain;

namespace Brucecord.Application.Guilds;

public class GuildService(IGuildsRepository repo, IRealtimeGateway gateway, PresenceService presence, IVoiceCalls voice)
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

        await gateway.JoinGuildAsync(actorId, guild.Id);
        await gateway.GuildCreatedAsync(guild.ToDto());
        // With its channels, as after accepting an invite; otherwise the owner sees none until reloading.
        var channels = await repo.ListChannelsAsync([guild.Id], ct);
        await gateway.GuildJoinedAsync(actorId, new GuildJoinedDto(guild.ToDto(),
            channels.Select(ch => ch.ToDto()).OrderBy(ch => ch.Type).ThenBy(ch => ch.Position).ToList()));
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
        var channels = (await repo.ListChannelsForGuildAsync(guildId, ct)).Select(c => c.Id).ToList();
        var members = (await repo.ListMembersAsync(guildId, ct)).Select(m => m.UserId).ToList();
        repo.RemoveGuild(guild);
        await repo.SaveChangesAsync(ct);
        await gateway.GuildDeletedAsync(guildId);
        await voice.EndInChannelsAsync(guildId, channels, "channel_deleted");
        await voice.RecheckPrivateAsync(members);
    }

    // --- members ---

    public async Task<List<MemberDto>> ListMembersAsync(Guid actorId, Guid guildId, CancellationToken ct = default)
    {
        if (await RequireMembershipAsync(actorId, guildId, ct) is null)
            throw new AppException(403, "You are not a member of this guild.");
        var members = await repo.ListMembersAsync(guildId, ct);
        var presences = await presence.GetManyAsync(members.Select(m => m.UserId).ToList(), ct);
        return members
            .Select(m => m.ToDto(PresenceService.Compute(presences.GetValueOrDefault(m.UserId), m.User.Status)))
            .OrderByDescending(m => m.Presence != "Offline")
            .ThenBy(m => m.Nickname ?? m.DisplayName ?? m.Username, StringComparer.OrdinalIgnoreCase)
            .ToList();
    }

    /// <summary>Not stored anywhere: it follows from the memberships (docs/messages-design.md, section 1).</summary>
    public async Task<List<FriendDto>> ListFriendsAsync(Guid userId, CancellationToken ct = default)
    {
        var friends = await repo.ListFriendsAsync(userId, ct);
        var presences = await presence.GetManyAsync(friends.Select(f => f.Id).ToList(), ct);
        return friends.Select(f => new FriendDto(f.Id, f.Username, f.DisplayName, f.AvatarKey,
            PresenceService.Compute(presences.GetValueOrDefault(f.Id), f.Status))).ToList();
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
