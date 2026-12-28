using System.Diagnostics;
using System.Runtime.InteropServices;

namespace Brucecord.Desktop;

/// <summary>
/// Starting Mist again opens the one that already runs, which may be hidden near the clock. The installer uses the same way
/// to ask it to quit.
/// </summary>
public sealed class OnlyOne : IDisposable
{
    private readonly EventWaitHandle _open, _quit, _stay;
    private readonly List<RegisteredWaitHandle> _waits = [];

    /// <summary>False if another one runs; it has then been asked to open.</summary>
    public bool First { get; }

    public OnlyOne(string name)
    {
        _open = Handle(name, out var first);
        _quit = Handle(name + "-quit", out _);
        _stay = Handle(name + "-stay", out _);
        First = first;
        if (first) return;
        AllowSetForegroundWindow(-1); // or Windows would only let it blink in the taskbar
        _open.Set();
    }

    /// <summary>Both are called on another thread. After being asked to quit, either end or call <see cref="Stay"/>.</summary>
    public void WhenAsked(Action open, Action quit)
    {
        _waits.Add(ThreadPool.RegisterWaitForSingleObject(_open, (_, _) => open(), null, -1, false));
        _waits.Add(ThreadPool.RegisterWaitForSingleObject(_quit, (_, _) => quit(), null, -1, false));
    }

    /// <summary>The user wants to stay.</summary>
    public void Stay() => _stay.Set();

    /// <summary>For the installer. True once no Mist runs any more, false if the user wants to stay or it doesn't answer.</summary>
    public static bool AskToQuit(string name, TimeSpan patience)
    {
        if (!Runs(name)) return true;
        using var stay = Handle(name + "-stay", out _);
        stay.Reset();
        AllowSetForegroundWindow(-1);
        using (var quit = Handle(name + "-quit", out _)) quit.Set();
        for (var clock = Stopwatch.StartNew(); clock.Elapsed < patience;)
        {
            if (stay.WaitOne(200)) return false;
            if (!Runs(name)) return true;
        }
        return false;
    }

    public void Dispose()
    {
        foreach (var wait in _waits) wait.Unregister(null);
        _quit.Dispose();
        _stay.Dispose();
        _open.Dispose(); // last: this is what says that it runs
    }

    private static bool Runs(string name)
    {
        if (!EventWaitHandle.TryOpenExisting($@"Local\{name}", out var running)) return false;
        running.Dispose();
        return true;
    }

    private static EventWaitHandle Handle(string name, out bool isNew) => new(false, EventResetMode.AutoReset, $@"Local\{name}", out isNew);

    [DllImport("user32.dll")]
    private static extern bool AllowSetForegroundWindow(int processId);
}
