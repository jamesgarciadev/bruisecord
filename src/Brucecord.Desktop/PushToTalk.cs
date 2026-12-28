using System.Runtime.InteropServices;

namespace Brucecord.Desktop;

/// <summary>
/// Asks Windows whether one key is down, and only during a call. No keyboard hook: that would receive everything
/// someone types. The key is chosen in <see cref="KeyWindow"/> and never by the page.
/// </summary>
public sealed class PushToTalk : IDisposable
{
    private const int TailMs = 200; // so that the last word isn't cut off
    private const int RepeatMs = 200; // the page goes silent by itself a second after the last "held"

    private readonly string _file;
    private readonly Func<Keys, bool> _isDown;
    private readonly System.Windows.Forms.Timer _timer = new() { Interval = 15 };
    private bool _inCall, _held;
    private long _lastDown, _lastSent;

    /// <summary>Held or released; "held" is repeated for as long as it lasts.</summary>
    public event Action<bool>? Talk;
    /// <summary>The key was changed or turned off.</summary>
    public event Action? Changed;

    /// <param name="isDown">For tests.</param>
    public PushToTalk(string folder, Func<Keys, bool>? isDown = null)
    {
        _file = Path.Combine(folder, "push-to-talk.txt");
        _isDown = isDown ?? (key => (GetAsyncKeyState((int)key) & 0x8000) != 0);
        try { if (Enum.TryParse<Keys>(File.ReadAllText(_file), out var key) && CanBe(key)) Key = key; }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
        _timer.Tick += (_, _) => Look();
    }

    /// <summary>None: push-to-talk is off.</summary>
    public Keys Key { get; private set; }

    /// <summary>One key or a side button. Not the two normal mouse buttons, which are always in use.</summary>
    public static bool CanBe(Keys key) => (int)key is > 2 and < 255;

    /// <summary>Only for the app's own window.</summary>
    public void Choose(Keys key)
    {
        if (key != Keys.None && !CanBe(key)) return;
        Release();
        Key = key;
        Directory.CreateDirectory(Path.GetDirectoryName(_file)!);
        File.WriteAllText(_file, key.ToString());
        _timer.Enabled = _inCall && Key != Keys.None;
        Changed?.Invoke();
    }

    public void Call(bool on)
    {
        _inCall = on;
        if (!on) Release();
        _timer.Enabled = _inCall && Key != Keys.None;
    }

    public static string Name(Keys key) => key switch
    {
        Keys.None => "",
        Keys.MButton => "Middle mouse button",
        Keys.XButton1 => "Mouse 4",
        Keys.XButton2 => "Mouse 5",
        Keys.ControlKey => "Ctrl",
        Keys.ShiftKey => "Shift",
        Keys.Menu => "Alt",
        Keys.Capital => "Caps Lock",
        >= Keys.D0 and <= Keys.D9 => ((char)key).ToString(),
        _ => key.ToString(),
    };

    public void Dispose() => _timer.Dispose();

    private void Look()
    {
        var now = Environment.TickCount64;
        if (_isDown(Key)) _lastDown = now;
        else if (!_held) return;
        if (now - _lastDown >= TailMs) Release();
        else if (!_held || now - _lastSent >= RepeatMs)
        {
            _held = true;
            _lastSent = now;
            Talk?.Invoke(true);
        }
    }

    private void Release()
    {
        if (!_held) return;
        _held = false;
        Talk?.Invoke(false);
    }

    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int key);
}
