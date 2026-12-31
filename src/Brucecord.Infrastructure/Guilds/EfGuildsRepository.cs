using Brucecord.Application.Guilds;
using Brucecord.Domain;
using Microsoft.EntityFrameworkCore;

namespace Brucecord.Infrastructure.Guilds;

public class EfGuildsRepository(BrucecordDbContext db) : IGuildsRepository
{
    public Task<User?> FindUserAsync(Guid id, CancellationToken ct = default) =>
        db.Users.FirstOrDefaultAsync(u => u.Id == id, ct);

    public Task<bool> IsRoomMutedAsync(Guid channelId, Guid userId, CancellationToken ct = default) =>
        db.ChannelRestrictions.AnyAsync(r => r.ChannelId == channelId && r.UserId == userId, ct);

    public Task<List<Guild>> ListGuildsForUserAsync(Guid userId, CancellationToken ct = default) =>
        db.GuildMembers.Where(m => m.UserId == userId).Select(m => m.Guild).ToListAsync(ct);

    public Task<Guild?> FindGuildAsync(Guid id, CancellationToken ct = default) =>
        db.Guilds.FirstOrDefaultAsync(g => g.Id == id, ct);

    public async Task AddGuildAsync(Guild guild, CancellationToken ct = default) =>
        await db.Guilds.AddAsync(guild, ct);

    public void RemoveGuild(Guild guild) => db.Guilds.Remove(guild);

    public Task<GuildMember?> FindMembershipAsync(Guid guildId, Guid userId, CancellationToken ct = default) =>
        db.GuildMembers.Include(m => m.User).FirstOrDefaultAsync(m => m.GuildId == guildId && m.UserId == userId, ct);

    public Task<List<GuildMember>> ListMembersAsync(Guid guildId, CancellationToken ct = default) =>
        db.GuildMembers.Include(m => m.User).Where(m => m.GuildId == guildId).ToListAsync(ct);

    public Task<List<GuildMember>> ListMembersForGuildsAsync(IReadOnlyCollection<Guid> guildIds, CancellationToken ct = default) =>
        db.GuildMembers.Include(m => m.User).Where(m => guildIds.Contains(m.GuildId)).ToListAsync(ct);

    public Task<List<User>> ListFriendsAsync(Guid userId, CancellationToken ct = default) =>
        db.Users.AsNoTracking()
            .Where(u => u.Id != userId && u.DisabledAt == null && u.GuildMemberships.Any(m => m.Guild.Members.Any(o => o.UserId == userId)))
            .ToListAsync(ct);

    public Task<int> CountMembersAsync(Guid guildId, CancellationToken ct = default) =>
        db.GuildMembers.CountAsync(m => m.GuildId == guildId, ct);

    public async Task AddMembershipAsync(GuildMember member, CancellationToken ct = default) =>
        await db.GuildMembers.AddAsync(member, ct);

    public void RemoveMembership(GuildMember member) => db.GuildMembers.Remove(member);

    public Task<List<Channel>> ListChannelsAsync(IReadOnlyCollection<Guid> guildIds, CancellationToken ct = default) =>
        db.Channels.Where(c => guildIds.Contains(c.GuildId)).ToListAsync(ct);

    public Task<List<Channel>> ListChannelsForGuildAsync(Guid guildId, CancellationToken ct = default) =>
        db.Channels.Where(c => c.GuildId == guildId).OrderBy(c => c.Position).ToListAsync(ct);

    public Task<Channel?> FindChannelAsync(Guid id, CancellationToken ct = default) =>
        db.Channels.FirstOrDefaultAsync(c => c.Id == id, ct);

    public async Task AddChannelAsync(Channel channel, CancellationToken ct = default) =>
        await db.Channels.AddAsync(channel, ct);

    public void RemoveChannel(Channel channel) => db.Channels.Remove(channel);

    public Task<Invite?> FindInviteByCodeAsync(string code, CancellationToken ct = default) =>
        db.Invites.Include(i => i.Guild).FirstOrDefaultAsync(i => i.Code == code, ct);

    public Task<bool> InviteCodeExistsAsync(string code, CancellationToken ct = default) =>
        db.Invites.AnyAsync(i => i.Code == code, ct);

    public async Task AddInviteAsync(Invite invite, CancellationToken ct = default) =>
        await db.Invites.AddAsync(invite, ct);

    public Task<int> SaveChangesAsync(CancellationToken ct = default) => db.SaveChangesAsync(ct);
}
