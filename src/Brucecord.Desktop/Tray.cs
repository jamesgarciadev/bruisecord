using System.Drawing.Drawing2D;

namespace Brucecord.Desktop;

/// <summary>The icon near the clock. It keeps Mist running when the window is closed, and shows when you are in a call.</summary>
public sealed class Tray : IDisposable
{
    private readonly MistWindow _window;
    private readonly NotifyIcon _icon;
    private readonly ToolStripItem _mute, _leave;
    private bool _offersMute = true, _open;
    private readonly Icon _quiet = Draw(false), _call = Draw(true);

    /// <param name="show">For tests.</param>
    public Tray(MistWindow window, bool show = true)
    {
        _window = window;
        Menu.Items.Add("Open Mist", null, (_, _) => window.Open());
        _mute = Menu.Items.Add("Mute", null, (_, _) => window.Mute(_offersMute));
        _leave = Menu.Items.Add("Leave call", null, (_, _) => window.LeaveCall());
        Menu.Items.Add(new ToolStripSeparator());
        Menu.Items.Add("Quit", null, (_, _) => window.Quit());
        Menu.Opening += (_, _) => { Offer(); _open = true; };
        Menu.Closed += (_, _) => _open = false;
        _icon = new NotifyIcon { ContextMenuStrip = Menu };
        _icon.MouseClick += (_, e) => { if (e.Button == MouseButtons.Left) window.Open(); };
        _icon.BalloonTipClicked += (_, _) => window.Open();
        window.CallLost += TellLost;
        window.InCallChanged += Update;
        Update();
        _icon.Visible = show;
        Notify = text => _icon.ShowBalloonTip(5000, "Mist", text, ToolTipIcon.None);
        window.CloseHides = true;
    }

    /// <summary>A Windows notification.</summary>
    public Action<string> Notify { get; init; }
    public ContextMenuStrip Menu { get; } = new();
    public string Text => _icon.Text;

    public void Dispose()
    {
        _window.CloseHides = false;
        _window.CallLost -= TellLost;
        _window.InCallChanged -= Update;
        _icon.Dispose();
        Menu.Dispose();
        _quiet.Dispose();
        _call.Dispose();
    }

    private void TellLost() => Notify("Your call ended");

    private void Update()
    {
        _icon.Icon = _window.InCall ? _call : _quiet;
        _icon.Text = _window.InCall ? _window.Muted ? "Mist: in a call, muted" : "Mist: in a call" : "Mist";
        _mute.Available = _leave.Available = _window.InCall;
        if (!_open) Offer(); // an open menu does what it said when it opened, or a click could unmute by mistake
    }

    private void Offer()
    {
        _offersMute = !_window.Muted;
        _mute.Text = _offersMute ? "Mute" : "Unmute";
    }

    /// <summary>An M; in a call on green with a red dot, so that it doesn't rest on one colour alone.</summary>
    public static Icon Draw(bool inCall)
    {
        using var picture = new Bitmap(32, 32);
        using (var g = Graphics.FromImage(picture))
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            using var back = new SolidBrush(inCall ? Color.FromArgb(0x24, 0x80, 0x46) : Color.FromArgb(0x58, 0x65, 0xf2));
            g.FillEllipse(back, 0, 0, 31, 31);
            using var pen = new Pen(Color.White, 3.5f) { LineJoin = LineJoin.Round };
            g.DrawLines(pen, [new PointF(9, 23), new PointF(9, 10), new PointF(15.5f, 18), new PointF(22, 10), new PointF(22, 23)]);
            if (inCall)
            {
                g.FillEllipse(Brushes.White, 17, 17, 15, 15);
                g.FillEllipse(Brushes.Red, 19, 19, 11, 11);
            }
        }
        return Icon.FromHandle(picture.GetHicon());
    }
}
