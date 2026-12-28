using System.Drawing.Drawing2D;

namespace Brucecord.Desktop;

/// <summary>The icon near the clock. It keeps Mist running when the window is closed, and shows when you are in a call.</summary>
public sealed class Tray : IDisposable
{
    private readonly MistWindow _window;
    private readonly NotifyIcon _icon;
    private readonly Icon _quiet = Draw(false), _call = Draw(true);

    /// <param name="show">For tests.</param>
    public Tray(MistWindow window, bool show = true)
    {
        _window = window;
        Menu.Items.Add("Open Mist", null, (_, _) => window.Open());
        Menu.Items.Add(new ToolStripSeparator());
        Menu.Items.Add("Quit", null, (_, _) => window.Quit());
        _icon = new NotifyIcon { ContextMenuStrip = Menu };
        _icon.MouseClick += (_, e) => { if (e.Button == MouseButtons.Left) window.Open(); };
        window.InCallChanged += Update;
        Update();
        _icon.Visible = show;
        window.CloseHides = true;
    }

    public ContextMenuStrip Menu { get; } = new();
    public string Text => _icon.Text;

    public void Dispose()
    {
        _window.CloseHides = false;
        _window.InCallChanged -= Update;
        _icon.Dispose();
        Menu.Dispose();
        _quiet.Dispose();
        _call.Dispose();
    }

    private void Update()
    {
        _icon.Icon = _window.InCall ? _call : _quiet;
        _icon.Text = _window.InCall ? "Mist: in a call" : "Mist";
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
