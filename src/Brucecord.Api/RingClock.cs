using Brucecord.Application.Voice;

namespace Brucecord.Api;

/// <summary>Tells devices that the time to answer is over. Whatever depends on that time checks it itself, so a late tick changes nothing.</summary>
public class RingClock(IServiceProvider services, ILogger<RingClock> log) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stop)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(1));
        var failing = false;
        while (await timer.WaitForNextTickAsync(stop))
        {
            try
            {
                // Not in the constructor: it needs Redis, and the server has to start without it.
                await services.GetRequiredService<CallService>().EndExpiredAsync();
                failing = false;
            }
            catch (Exception e) when (!stop.IsCancellationRequested)
            {
                if (!failing) log.LogError(e, "Could not end rings; trying again every second");
                failing = true;
            }
        }
    }
}
