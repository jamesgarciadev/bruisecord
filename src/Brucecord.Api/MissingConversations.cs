using Brucecord.Application.Messages;

namespace Brucecord.Api;

/// <summary>
/// Once at the start: a text channel made while an older version was running has no place for its messages
/// (docs/messages-design.md, 2.1). Keeps trying while the database isn't there, and doesn't hold up the server.
/// </summary>
public class MissingConversations(IServiceScopeFactory scopes, ILogger<MissingConversations> log) : BackgroundService
{
    public static async Task AddAsync(IServiceProvider services, ILogger log)
    {
        var added = await services.GetRequiredService<IMessageRepository>().AddMissingAsync();
        if (added > 0) log.LogInformation("Added a place for messages to {Count} text channels", added);
    }

    protected override async Task ExecuteAsync(CancellationToken stop)
    {
        while (!stop.IsCancellationRequested)
        {
            try
            {
                using var scope = scopes.CreateScope();
                await AddAsync(scope.ServiceProvider, log);
                return;
            }
            catch (Exception e)
            {
                log.LogError(e, "Could not look for text channels without a place for messages; trying again in 10 seconds");
                await Task.Delay(TimeSpan.FromSeconds(10), stop);
            }
        }
    }
}
