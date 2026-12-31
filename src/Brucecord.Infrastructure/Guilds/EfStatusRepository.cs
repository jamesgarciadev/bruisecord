using Brucecord.Application.Guilds;
using Brucecord.Domain;
using Microsoft.EntityFrameworkCore;

namespace Brucecord.Infrastructure.Guilds;

public class EfStatusRepository(BrucecordDbContext db) : IStatusRepository
{
    public Task<UserStatus?> FindAsync(Guid userId) =>
        db.Users.Where(u => u.Id == userId).Select(u => (UserStatus?)u.Status).SingleOrDefaultAsync();

    public async Task<bool> SaveAsync(Guid userId, UserStatus status) =>
        await db.Users.Where(u => u.Id == userId).ExecuteUpdateAsync(s => s.SetProperty(u => u.Status, status)) > 0;
}
