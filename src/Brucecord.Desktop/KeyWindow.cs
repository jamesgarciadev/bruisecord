namespace Brucecord.Desktop;

/// <summary>
/// Where the push-to-talk key is chosen. It belongs to the app, so the page can ask for it but not answer it, and a
/// key only counts after a click: the page could open this while someone is typing.
/// </summary>
public class KeyWindow : Form, IMessageFilter
{
    private const int KeyDown_ = 0x100, SystemKeyDown = 0x104, MiddleDown = 0x207, SideDown = 0x20B;

    private readonly Label _shown = new() { AutoSize = true, Font = new Font("Segoe UI", 16), Margin = new Padding(3, 12, 3, 12) };
    private readonly Button _use = new() { Text = "Use this key", AutoSize = true, Enabled = false, TabStop = false };
    private Keys _picked;

    public KeyWindow(PushToTalk pushToTalk)
    {
        Text = "Mist: push-to-talk";
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = MinimizeBox = ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        AutoSize = true;
        AutoSizeMode = AutoSizeMode.GrowAndShrink;
        Padding = new Padding(16);
        Font = new Font("Segoe UI", 10);

        _shown.Text = pushToTalk.Key == Keys.None ? "Push-to-talk is off" : $"Now: {PushToTalk.Name(pushToTalk.Key)}";
        var off = new Button { Text = "Turn off", AutoSize = true, Enabled = pushToTalk.Key != Keys.None, TabStop = false };
        var cancel = new Button { Text = "Cancel", AutoSize = true, TabStop = false };
        _use.Click += (_, _) => { pushToTalk.Choose(_picked); Close(); };
        off.Click += (_, _) => { pushToTalk.Choose(Keys.None); Close(); };
        cancel.Click += (_, _) => Close();

        var buttons = new FlowLayoutPanel { AutoSize = true, Margin = new Padding(0, 12, 0, 0) };
        buttons.Controls.AddRange([_use, off, cancel]);
        var column = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, WrapContents = false, AutoSize = true, Dock = DockStyle.Fill };
        column.Controls.AddRange([
            Line("Press the key or mouse button you want to hold to talk, then click \"Use this key\"."), _shown,
            Line("Best is a side mouse button or a key you never type with. The key keeps its normal use too, so a letter would also turn your microphone on while you type in a call."),
            buttons]);
        Controls.Add(column);
    }

    protected override void OnLoad(EventArgs e)
    {
        base.OnLoad(e);
        if (Owner is { } o) Location = new Point(o.Left + (o.Width - Width) / 2, o.Top + (o.Height - Height) / 2);
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        Application.AddMessageFilter(this);
    }

    protected override void OnHandleDestroyed(EventArgs e)
    {
        Application.RemoveMessageFilter(this);
        base.OnHandleDestroyed(e);
    }

    /// <summary>Takes keys before the buttons do, so that Space or Enter can be chosen instead of clicking something.</summary>
    public bool PreFilterMessage(ref Message m)
    {
        if (FromChildHandle(m.HWnd)?.FindForm() != this) return false;
        var key = m.Msg switch
        {
            KeyDown_ or SystemKeyDown => (Keys)(int)m.WParam,
            MiddleDown => Keys.MButton,
            SideDown => ((long)m.WParam >> 16 & 0xffff) == 1 ? Keys.XButton1 : Keys.XButton2,
            _ => Keys.None,
        };
        if (key == Keys.None) return false;
        if (PushToTalk.CanBe(key))
        {
            _picked = key;
            _shown.Text = PushToTalk.Name(key);
            _use.Enabled = true;
        }
        return true;
    }

    private static Label Line(string text) => new() { Text = text, AutoSize = true, MaximumSize = new Size(400, 0) };
}
