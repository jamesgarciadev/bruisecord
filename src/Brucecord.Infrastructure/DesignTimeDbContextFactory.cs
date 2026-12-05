using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Design;

namespace Brucecord.Infrastructure;

/// <summary>Design-time factory so `dotnet ef migrations` works without a running API or database.</summary>
public class DesignTimeDbContextFactory : IDesignTimeDbContextFactory<BrucecordDbContext>
{
    public BrucecordDbContext CreateDbContext(string[] args)
    {
        var options = new DbContextOptionsBuilder<BrucecordDbContext>()
            // Host port 5433 in dev — 5432 belongs to webfunnelspa-db on this machine.
            .UseNpgsql("Host=localhost;Port=5433;Database=bruisecord;Username=bruisecord;Password=bruisecord")
            .Options;
        return new BrucecordDbContext(options);
    }
}
