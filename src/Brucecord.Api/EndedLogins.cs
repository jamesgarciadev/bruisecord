using Brucecord.Application.Auth;
using Brucecord.Application.Pairing;
using Brucecord.Application.Voice;

namespace Brucecord.Api;

/// <summary>
/// Cuts the open connections and calls of accounts whose password was reset. The command that resets it is a program of its
/// own and can't reach them, so it leaves a mark in the database. That also survives if the server isn't running.
/// </summary>
public class EndedLogins(IServiceScopeFactory scopes, ILogger<EndedLogins> log) : BackgroundService
{
    public static async Task CutAsync(IServiceProvider services, ILogger log, CancellationToken stop)
    {
        var repo = services.GetRequiredService<IAuthRepository>();
        foreach (var userId in await repo.ListLoginsEndPendingAsync(stop))
        {
            services.GetRequiredService<IOpenConnections>().Close([], userId);
            await services.GetRequiredService<VoiceEnforcer>().EndOnDevicesAsync([], userId); // the sweep retries failures
            await repo.ClearLoginsEndPendingAsync(userId, stop);
            // The only trace of it. Never the password, nor how long it is.
            log.LogWarning("{Time:u} account {User}: password reset by server command", DateTime.UtcNow, userId);
        }
    }

    protected override async Task ExecuteAsync(CancellationToken stop)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(1));
        var failing = false;
        while (await timer.WaitForNextTickAsync(stop))
        {
            try
            {
                using var scope = scopes.CreateScope();
                await CutAsync(scope.ServiceProvider, log, stop);
                failing = false;
            }
            catch (Exception e) when (!stop.IsCancellationRequested)
            {
                if (!failing) log.LogError(e, "Could not look for ended logins; trying again every second"); // e.g. the database is down
                failing = true;
            }
        }
    }
}
