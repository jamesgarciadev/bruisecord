using System.Collections.Concurrent;
using Brucecord.Application.Common;

namespace Brucecord.Application.Messages;

/// <summary>How fast one account may write, over all conversations. Editing counts too: everyone is told of that as well.</summary>
public class MessagePace(MessageLimits limits, TimeProvider time)
{
    private readonly ConcurrentDictionary<Guid, Queue<DateTimeOffset>> _recent = new();

    public void Take(Guid userId)
    {
        var recent = _recent.GetOrAdd(userId, _ => new());
        lock (recent)
        {
            var now = time.GetUtcNow();
            var window = TimeSpan.FromSeconds(limits.WindowSeconds);
            while (recent.TryPeek(out var at) && now - at >= window) recent.Dequeue();
            if (recent.Count >= limits.PerWindow) throw TooFast(recent.Peek() + window - now);
            recent.Enqueue(now);
        }
    }

    public static AppException TooFast(TimeSpan wait)
    {
        var seconds = Math.Max(1, (int)Math.Ceiling(wait.TotalSeconds));
        return new AppException(429, $"You're writing too fast. Try again in {seconds} {(seconds == 1 ? "second" : "seconds")}.") { RetryAfter = seconds };
    }
}
