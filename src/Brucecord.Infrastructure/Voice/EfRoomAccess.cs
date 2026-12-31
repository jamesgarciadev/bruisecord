using Brucecord.Application.Voice;
using Brucecord.Domain;
using Microsoft.EntityFrameworkCore;

namespace Brucecord.Infrastructure.Voice;

public class EfRoomAccess(BrucecordDbContext db) : IRoomAccess
{
    // One projection: it reads the database and not entities this request already loaded, and everything from one moment.
    public async Task<RoomAccess?> FindAsync(Guid roomId, Guid userId, CancellationToken ct = default) =>
        await (from c in db.Channels
         join m in db.GuildMembers on c.GuildId equals m.GuildId
         where c.Id == roomId && c.Type == ChannelType.Voice && m.UserId == userId && m.User.DisabledAt == null
         select new RoomAccess(new Place(c.GuildId, null), m.IsServerMuted, m.IsServerDeafened,
             db.ChannelRestrictions.Any(r => r.ChannelId == roomId && r.UserId == userId))).SingleOrDefaultAsync(ct)
        // Text channels have a conversation too, and that is not a call. Two people need what they need to write to each other.
        ?? await (from c in db.Conversations
         join m in db.ConversationMembers on c.Id equals m.ConversationId
         where c.Id == roomId && m.UserId == userId && m.User.DisabledAt == null
               && (c.Kind == ConversationKind.Group || (c.Kind == ConversationKind.Private && c.People.Any(o => o.UserId != userId
                   && o.User.DisabledAt == null && o.User.GuildMemberships.Any(g => g.Guild.Members.Any(x => x.UserId == userId)))))
         select new RoomAccess(new Place(null, c.Id), false, false, false)).SingleOrDefaultAsync(ct);

    public Task<List<Guid>> ListPeopleAsync(Guid conversationId) =>
        db.ConversationMembers.Where(m => m.ConversationId == conversationId).Select(m => m.UserId).ToListAsync();

    public Task<List<Guid>> ListConversationsAsync(Guid userId, CancellationToken ct = default) =>
        db.ConversationMembers.Where(m => m.UserId == userId).Select(m => m.ConversationId).ToListAsync(ct);

    public Task<List<Guid>> ListPrivateAsync(IReadOnlyCollection<Guid> userIds) =>
        db.Conversations.Where(c => c.Kind == ConversationKind.Private && c.People.Any(p => userIds.Contains(p.UserId))).Select(c => c.Id).ToListAsync();
}
