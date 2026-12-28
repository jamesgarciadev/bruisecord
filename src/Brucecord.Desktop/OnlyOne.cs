using System.Runtime.InteropServices;

namespace Brucecord.Desktop;

/// <summary>Starting Mist again opens the one that already runs, which may be hidden near the clock.</summary>
public sealed class OnlyOne : IDisposable
{
    private readonly EventWaitHandle _open;
    private RegisteredWaitHandle? _wait;

    /// <summary>False if another one runs; it has then been asked to open.</summary>
    public bool First { get; }

    public OnlyOne(string name)
    {
        _open = new EventWaitHandle(false, EventResetMode.AutoReset, $@"Local\{name}", out var first);
        First = first;
        if (first) return;
        AllowSetForegroundWindow(-1); // or Windows would only let it blink in the taskbar
        _open.Set();
    }

    /// <summary>Called on another thread.</summary>
    public void WhenAsked(Action open) => _wait = ThreadPool.RegisterWaitForSingleObject(_open, (_, _) => open(), null, -1, false);

    public void Dispose()
    {
        _wait?.Unregister(null);
        _open.Dispose();
    }

    [DllImport("user32.dll")]
    private static extern bool AllowSetForegroundWindow(int processId);
}
