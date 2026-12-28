namespace Brucecord.Application.Pairing;

/// <summary>
/// Limits guessing. A wrong code doesn't say whose it was aimed at, so it never cancels a code; that would let any
/// stranger cancel everyone's. In memory: one API instance.
/// </summary>
public class PairingGuard
{
    private const int PerAddress = 5;
    private const int InTotal = 50;
    private static readonly TimeSpan AddressWindow = TimeSpan.FromMinutes(10);
    private static readonly TimeSpan TotalWindow = TimeSpan.FromMinutes(3);
    private static readonly TimeSpan Pause = TimeSpan.FromMinutes(3);

    private readonly Lock _lock = new();
    private readonly List<(string Address, DateTime At, bool Counts)> _wrong = [];
    private DateTime _pausedUntil;

    /// <summary>The clock, for tests.</summary>
    public Func<DateTime> Now { get; set; } = () => DateTime.UtcNow;

    /// <summary>
    /// Null if they may not try now. Otherwise the attempt counts as wrong until <see cref="Attempt.Right"/>, so that
    /// many at the same moment can't slip through. Setup codes can't be guessed, so they ignore and don't cause the pause:
    /// strangers can't use it to keep the Owner out.
    /// </summary>
    public Attempt? TryBegin(string address, bool setup)
    {
        lock (_lock)
        {
            var now = Now();
            _wrong.RemoveAll(w => w.At <= now - AddressWindow);
            if (!setup && now < _pausedUntil) return null;
            if (_wrong.Count(w => w.Address == address) >= PerAddress) return null;
            var entry = (address, now, !setup);
            _wrong.Add(entry);
            if (!setup && _wrong.Count(w => w.Counts && w.At > now - TotalWindow) >= InTotal) _pausedUntil = now + Pause;
            return new Attempt(this, entry);
        }
    }

    public class Attempt(PairingGuard guard, (string, DateTime, bool) entry)
    {
        public void Right()
        {
            lock (guard._lock) guard._wrong.Remove(entry);
        }
    }
}
