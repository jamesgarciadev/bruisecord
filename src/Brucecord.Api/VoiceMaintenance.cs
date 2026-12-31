using Brucecord.Application.Guilds;
using Brucecord.Application.Pairing;
using Brucecord.Application.Voice;

namespace Brucecord.Api;

/// <summary>Every 30 s: makes calls match the database, and Lock In groups, rings and call lines match the calls. Once a day: drops audit entries (§10.7) and saved addresses older than 90 days.</summary>
public class VoiceMaintenance(IServiceScopeFactory scopes, ILogger<VoiceMaintenance> log) : BackgroundService
{
    private static readonly TimeSpan Every = TimeSpan.FromSeconds(30);
    private static readonly TimeSpan Retention = TimeSpan.FromDays(90);

    public static async Task SweepAsync(IServiceProvider services, CancellationToken stop)
    {
        await services.GetRequiredService<VoiceEnforcer>().SweepAsync(stop);
        await services.GetRequiredService<LockInService>().SweepAsync(stop);
        await services.GetRequiredService<CallService>().SweepAsync(stop);
    }

    public static async Task PurgeAsync(IServiceProvider services, CancellationToken stop)
    {
        var cutoff = DateTime.UtcNow - Retention;
        await services.GetRequiredService<IModerationRepository>().DeleteAuditBeforeAsync(cutoff, stop);
        await services.GetRequiredService<IDeviceRepository>().DeleteAddressesBeforeAsync(cutoff, stop);
    }

    protected override async Task ExecuteAsync(CancellationToken stop)
    {
        var purgeAt = DateTime.UtcNow;
        using var timer = new PeriodicTimer(Every);
        while (await timer.WaitForNextTickAsync(stop))
        {
            try
            {
                using var scope = scopes.CreateScope();
                await SweepAsync(scope.ServiceProvider, stop);
                if (DateTime.UtcNow < purgeAt) continue;
                await PurgeAsync(scope.ServiceProvider, stop);
                purgeAt = DateTime.UtcNow.AddDays(1);
            }
            catch (Exception e) when (!stop.IsCancellationRequested)
            {
                log.LogError(e, "Voice maintenance failed; trying again in {Every}", Every); // e.g. the database is down
            }
        }
    }
}
