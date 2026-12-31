using Brucecord.Application.Guilds;
using Brucecord.Application.Voice;
using Brucecord.Domain;
using Microsoft.EntityFrameworkCore;

namespace Brucecord.Infrastructure.Guilds;

public class EfModerationRepository(BrucecordDbContext db) : IModerationRepository
{
    public Task<List<Guid>> OnlyChannelsOfAsync(Guid guildId, List<Guid> channelIds) =>
        db.Channels.Where(c => c.GuildId == guildId && channelIds.Contains(c.Id)).Select(c => c.Id).ToListAsync();

    public void AddAudit(AuditLogEntry entry) => db.AuditLogEntries.Add(entry);

    public async Task<List<AuditLogEntry>> ListAuditAsync(Guid guildId, AuditQuery query, int limit, CancellationToken ct = default)
    {
        var q = db.AuditLogEntries.AsNoTracking().Where(e => e.GuildId == guildId);
        if (query.Actor is { } actor) q = q.Where(e => e.ActorId == actor);
        if (query.Action is { } action) q = q.Where(e => e.Action == action);
        if (query.ChannelId is { } channel) q = q.Where(e => e.ChannelId == channel);
        if (query.Before is { } before)
        {
            var at = await db.AuditLogEntries.Where(e => e.GuildId == guildId && e.Id == before)
                .Select(e => (DateTime?)e.CreatedAt).FirstOrDefaultAsync(ct);
            if (at is null) return [];
            q = q.Where(e => e.CreatedAt < at || (e.CreatedAt == at && e.Id < before));
        }
        return await q.OrderByDescending(e => e.CreatedAt).ThenByDescending(e => e.Id).Take(limit).ToListAsync(ct);
    }

    public Task<List<Guid>> ListModeratorsAsync(Guid guildId) =>
        db.GuildMembers.Where(m => m.GuildId == guildId && m.Role >= GuildRole.Moderator && m.User.DisabledAt == null)
            .Select(m => m.UserId).ToListAsync();

    public Task<int> DeleteAuditBeforeAsync(DateTime cutoff, CancellationToken ct = default) =>
        db.AuditLogEntries.Where(e => e.CreatedAt < cutoff).ExecuteDeleteAsync(ct);

    public Task<MemberRestriction?> FindRestrictionAsync(Guid guildId, Guid userId, CancellationToken ct = default) =>
        db.MemberRestrictions.FirstOrDefaultAsync(r => r.GuildId == guildId && r.UserId == userId, ct);

    public void AddRestriction(MemberRestriction restriction) => db.MemberRestrictions.Add(restriction);

    public void RemoveRestriction(MemberRestriction restriction) => db.MemberRestrictions.Remove(restriction);

    public Task<ChannelRestriction?> FindRoomMuteAsync(Guid channelId, Guid userId, CancellationToken ct = default) =>
        db.ChannelRestrictions.FirstOrDefaultAsync(r => r.ChannelId == channelId && r.UserId == userId, ct);

    public void AddRoomMute(ChannelRestriction roomMute) => db.ChannelRestrictions.Add(roomMute);

    public void RemoveRoomMute(ChannelRestriction roomMute) => db.ChannelRestrictions.Remove(roomMute);

    // Tracked, so it is saved together with the kick.
    public async Task RemoveInvitesByAsync(Guid guildId, Guid creatorId, CancellationToken ct = default) =>
        db.Invites.RemoveRange(await db.Invites.Where(i => i.GuildId == guildId && i.CreatedById == creatorId).ToListAsync(ct));
}
