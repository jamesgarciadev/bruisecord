using Brucecord.Application.Voice;
using Brucecord.Domain;
using Microsoft.EntityFrameworkCore;

namespace Brucecord.Infrastructure.Voice;

public class EfRoomAccess(BrucecordDbContext db) : IRoomAccess
{
    // One projection: it reads the database and not entities this request already loaded, and everything from one moment.
    public Task<RoomAccess?> FindAsync(Guid roomId, Guid userId, CancellationToken ct = default) =>
        (from c in db.Channels
         join m in db.GuildMembers on c.GuildId equals m.GuildId
         where c.Id == roomId && c.Type == ChannelType.Voice && m.UserId == userId && m.User.DisabledAt == null
         select new RoomAccess(c.GuildId, m.IsServerMuted, m.IsServerDeafened,
             db.ChannelRestrictions.Any(r => r.ChannelId == roomId && r.UserId == userId))).SingleOrDefaultAsync(ct);
}
