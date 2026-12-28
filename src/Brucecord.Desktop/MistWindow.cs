using System.Diagnostics;
using Microsoft.Web.WebView2.Core;

namespace Brucecord.Desktop;

/// <summary>The window: asks for a server once, then shows its page.</summary>
public class MistWindow : Form
{
    private static readonly Color Back = Color.FromArgb(0x1e, 0x1f, 0x22), Field = Color.FromArgb(0x38, 0x3a, 0x40), Text1 = Color.FromArgb(0xf2, 0xf3, 0xf5);

    private readonly string _folder;
    private readonly ServerStore _store;
    private readonly MistBrowser _browser = new(link => Process.Start(new ProcessStartInfo(link.AbsoluteUri) { UseShellExecute = true })?.Dispose());
    private readonly TextBox _address = new() { Width = 420, BackColor = Field, ForeColor = Text1, BorderStyle = BorderStyle.FixedSingle, AccessibleName = "Address of the server" };
    private readonly Label _title = Line(16), _hint = Line(10), _problem = Line(10);
    private readonly Button _go = new() { AutoSize = true, Padding = new Padding(12, 4, 12, 4), BackColor = Color.FromArgb(0x58, 0x65, 0xf2), ForeColor = Color.White, FlatStyle = FlatStyle.Flat };
    private readonly Panel _ask = new() { Dock = DockStyle.Fill, BackColor = Back };
    private readonly ToolStripMenuItem _reload = new("Reload"), _change = new("Change server…");

    /// <param name="folder">The user's own data: the address, logins and the device cookie. Updates must leave it alone.</param>
    public MistWindow(string folder)
    {
        _folder = folder;
        _store = new ServerStore(folder);
        Text = "Mist";
        BackColor = Back;
        ClientSize = new Size(1280, 800);
        MinimumSize = new Size(400, 500);
        StartPosition = FormStartPosition.CenterScreen;

        var column = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, WrapContents = false, AutoSize = true, Anchor = AnchorStyles.None };
        column.Controls.AddRange([_title, _hint, _address, _problem, _go]);
        var middle = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 1 };
        middle.Controls.Add(column);
        _ask.Controls.Add(middle);

        var menu = new MenuStrip();
        menu.Items.Add(new ToolStripMenuItem("Mist", null, _reload, _change));
        MainMenuStrip = menu;
        Controls.AddRange([_browser.View, _ask, menu]);

        AcceptButton = _go;
        _go.Click += (_, _) => Connect();
        _reload.Click += (_, _) => Connect();
        _change.Click += (_, _) => ChangeServer();
        _browser.Opened += () => Show(page: true);
        _browser.Failed += why => Ask(why);
        Ask(null);
    }

    protected override async void OnLoad(EventArgs e)
    {
        base.OnLoad(e);
        _go.Enabled = false;
        try
        {
            await _browser.StartAsync(Path.Combine(_folder, "WebView2"));
        }
        catch (WebView2RuntimeNotFoundException)
        {
            Ask("Mist needs the Microsoft Edge WebView2 Runtime. Install it from microsoft.com, then start Mist again.");
            return;
        }
        catch (Exception problem)
        {
            Ask($"Mist couldn't start its page: {problem.Message}");
            return;
        }
        _go.Enabled = true;
        if (_store.Read() is { } server)
        {
            _address.Text = server.AbsoluteUri;
            Connect();
        }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) _browser.Dispose();
        base.Dispose(disposing);
    }

    private void Connect()
    {
        if (!_go.Enabled) return;
        if (!PageRules.TryReadServer(_address.Text, out var server))
        {
            Ask("That isn't an address Mist can use. It looks like https://example.com and has to start with https://.");
            return;
        }
        _store.Write(server);
        _address.Text = server.AbsoluteUri;
        _problem.Text = $"Connecting to {server.Authority}…";
        _browser.Open(server);
    }

    private void ChangeServer()
    {
        if (!_browser.View.Visible) return;
        var answer = MessageBox.Show(this, "Go to another server?\n\nIf you are in a call, it ends. This device stays connected to the current server, so coming back needs no new code.",
            "Mist", MessageBoxButtons.OKCancel, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2);
        if (answer != DialogResult.OK) return;
        _browser.Close();
        Ask(null);
    }

    private void Ask(string? problem)
    {
        _title.Text = "Connect to a server";
        _hint.Text = "Enter the address you got from the owner of the server.";
        _problem.Text = problem ?? "";
        _go.Text = "Connect";
        Show(page: false);
        _address.Focus();
    }

    private void Show(bool page)
    {
        _browser.View.Visible = page;
        _ask.Visible = !page;
        _reload.Enabled = _change.Enabled = page;
        if (page) _browser.View.Focus();
    }

    private static Label Line(float size) => new()
    {
        AutoSize = true, MaximumSize = new Size(420, 0), Margin = new Padding(3, 6, 3, 6), ForeColor = Text1, Font = new Font("Segoe UI", size),
    };
}
