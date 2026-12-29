using System.Net;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using Brucecord.Desktop;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Brucecord.Desktop.Tests;

/// <summary>The real WebView2 against small local servers. Off the screen, muted, and with a made-up microphone.</summary>
public sealed class MistBrowserTests : IAsyncLifetime
{
    private readonly string _folder = Directory.CreateTempSubdirectory("mist-browser-").FullName;
    private readonly List<string> _asked = [];
    private readonly List<Uri> _opened = []; // instead of the normal browser
    private WebApplication _app = null!;
    private Uri _mist = null!, _other = null!;

    public async Task InitializeAsync()
    {
        using var key = RSA.Create(2048);
        var request = new CertificateRequest("CN=localhost", key, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        var names = new SubjectAlternativeNameBuilder();
        names.AddDnsName("localhost");
        request.CertificateExtensions.Add(names.Build());
        using var made = request.CreateSelfSigned(DateTimeOffset.Now.AddDays(-1), DateTimeOffset.Now.AddDays(1));
        var certificate = X509CertificateLoader.LoadPkcs12(made.Export(X509ContentType.Pfx), null);

        var builder = WebApplication.CreateSlimBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseKestrelHttpsConfiguration().ConfigureKestrel(k =>
        {
            for (var i = 0; i < 2; i++) k.Listen(IPAddress.Loopback, 0, l => l.UseHttps(certificate));
        });
        _app = builder.Build();
        _app.Run(ctx =>
        {
            lock (_asked) _asked.Add($"{ctx.Request.Host.Port}{ctx.Request.Path}");
            if (ctx.Request.Path == "/moved") ctx.Response.Redirect(_other.AbsoluteUri);
            if (ctx.Request.Path == "/broken") ctx.Response.StatusCode = 502;
            if (ctx.Request.Path == "/file") ctx.Response.Headers.ContentDisposition = "attachment; filename=a.txt";
            if (ctx.Request.Path == "/gone") { ctx.Abort(); return Task.CompletedTask; }
            if (ctx.Request.Path == "/slow.js") return Task.Delay(TimeSpan.FromMinutes(1), ctx.RequestAborted);
            ctx.Response.ContentType = "text/html";
            return ctx.Response.WriteAsync("<!doctype html><title>page</title><body>hello" + (ctx.Request.Path == "/slow" ? "<script async src='/slow.js'></script>" : "") + "<script>fetch('/ran' + location.pathname)</script>");
        });
        await _app.StartAsync();
        var urls = _app.Urls.Select(u => new Uri($"https://localhost:{new Uri(u).Port}/")).ToList();
        (_mist, _other) = (urls[0], urls[1]);
    }

    public async Task DisposeAsync()
    {
        await _app.DisposeAsync();
        for (var i = 0; i < 40; i++)
        {
            try { Directory.Delete(_folder, true); return; }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { await Task.Delay(250); } // Edge lets go of it a little later
        }
    }

    private bool Asked(Uri server, string path = "/")
    {
        lock (_asked) return _asked.Contains($"{server.Port}{path}");
    }

    private sealed class Seen
    {
        public TaskCompletionSource<string> Next = new();
        public readonly List<string> Outside = [];
        /// <summary>"" when the page opened, otherwise the message.</summary>
        public async Task<string> Result()
        {
            var result = await Next.Task.WaitAsync(TimeSpan.FromSeconds(20));
            Next = new();
            return result;
        }
    }

    private sealed class Quiet : Form
    {
        protected override bool ShowWithoutActivation => true;
    }

    private Task Run(bool trust, Func<MistBrowser, Seen, Task> test) => OnUi(async () =>
    {
        var seen = new Seen();
        // Far outside the screen and never active: a page that isn't "visible" isn't asked for permissions.
        using var window = new Quiet { StartPosition = FormStartPosition.Manual, Location = new(-30000, -30000), ShowInTaskbar = false };
        using var browser = new MistBrowser(link => seen.Outside.Add(link.AbsoluteUri));
        window.Controls.Add(browser.View);
        window.Show();
        browser.Opened += () => seen.Next.TrySetResult("");
        browser.Failed += why => seen.Next.TrySetResult(why);
        var arguments = "--mute-audio --use-fake-device-for-media-stream" + (trust ? " --ignore-certificate-errors" : "");
        await browser.StartAsync(_folder, new CoreWebView2EnvironmentOptions(arguments));
        await test(browser, seen);
    });

    /// <summary>The address of a server that is down: a port that was free a moment ago.</summary>
    private static string Down()
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        return $"localhost:{((IPEndPoint)listener.LocalEndpoint).Port}";
    }

    internal static Task OnUi(Func<Task> test, int seconds = 120)
    {
        OpensWindows.Check();
        var done = new TaskCompletionSource();
        var ui = new Thread(() =>
        {
            SynchronizationContext.SetSynchronizationContext(new WindowsFormsSynchronizationContext());
            SynchronizationContext.Current!.Post(async _ =>
            {
                try { await test(); done.SetResult(); }
                catch (Exception e) { done.SetException(e); }
                finally { Application.ExitThread(); }
            }, null);
            Application.Run();
        });
        ui.SetApartmentState(ApartmentState.STA);
        ui.Start();
        return done.Task.WaitAsync(TimeSpan.FromSeconds(seconds));
    }

    /// <summary>Runs it as if the user had clicked, and waits for the answer.</summary>
    private static Task<string> Js(MistBrowser b, string expression) => Js(b.View, expression);

    internal static async Task<string> Js(WebView2 view, string expression)
    {
        var answer = await view.CoreWebView2.CallDevToolsProtocolMethodAsync("Runtime.evaluate", System.Text.Json.JsonSerializer.Serialize(
            new { expression = $"(async () => String(await ({expression})))().catch((e) => e.name)", awaitPromise = true, returnByValue = true, userGesture = true }));
        return System.Text.Json.JsonDocument.Parse(answer).RootElement.GetProperty("result").GetProperty("value").GetString()!;
    }

    [WindowFact]
    public Task Opens_the_server_and_tells_the_page_it_is_the_app() => Run(true, async (b, seen) =>
    {
        b.Open(_mist);
        Assert.Equal("", await seen.Result());
        Assert.Matches(@" MistWindows/\d+\.\d+\.\d+$", await Js(b, "navigator.userAgent"));
    });

    [WindowFact]
    public Task The_window_asks_for_a_server_and_explains_a_wrong_address() => OnUi(async () =>
    {
        using var window = new MistWindow(_folder, _opened.Add)
        {
            StartPosition = FormStartPosition.Manual, Location = new(-30000, -30000), ShowInTaskbar = false, Confirm = _ => false, Inform = _told.Add,
        };
        window.Show();
        var all = Below(window).ToList();
        var go = all.OfType<Button>().Single();
        for (var i = 0; i < 200 && !go.Enabled; i++) await Task.Delay(50);
        Assert.True(go.Enabled);
        Assert.Contains(all.OfType<Label>(), l => l.Text == "Connect to a server");
        all.OfType<TextBox>().Single().Text = "http://mist.example.com";
        go.PerformClick();
        Assert.Contains(all.OfType<Label>(), l => l.Text.Contains("has to start with https://"));
        if (Environment.GetEnvironmentVariable("MIST_PICTURE") is { Length: > 0 } file)
        {
            using var picture = new Bitmap(window.Width, window.Height);
            window.DrawToBitmap(picture, new Rectangle(Point.Empty, window.Size));
            picture.Save(file);
        }
        Assert.Null(new ServerStore(_folder).Read());
        if (Environment.GetEnvironmentVariable("MIST_ICONS") is { Length: > 0 } icons)
        {
            using var both = new Bitmap(320, 160);
            using var g = Graphics.FromImage(both);
            g.DrawIcon(Tray.Draw(false), new Rectangle(0, 0, 128, 128));
            g.DrawIcon(Tray.Draw(true), new Rectangle(160, 0, 128, 128));
            g.DrawIcon(Tray.Draw(false), new Rectangle(0, 136, 16, 16));
            g.DrawIcon(Tray.Draw(true), new Rectangle(160, 136, 16, 16));
            both.Save(icons);
        }
        var down = Down();
        all.OfType<TextBox>().Single().Text = down;
        go.PerformClick();
        for (var i = 0; i < 200 && !all.OfType<Label>().Any(l => l.Text.StartsWith("Can't reach")); i++) await Task.Delay(50);
        Assert.Contains(all.OfType<Label>(), l => l.Text.StartsWith($"Can't reach {down}"));
        Assert.Equal($"https://{down}/", new ServerStore(_folder).Read()!.AbsoluteUri);
    });

    // ---- the icon near the clock: with the window closed, it shows a call or the microphone is off ----

    private readonly List<string> _told = [], _asks = [], _notes = [];

    private static Task Say(WebView2 page, string message) => Js(page, $"window.chrome.webview.postMessage('{message}')");
    private static void Pick(Tray tray, string item) => tray.Menu.Items.Cast<ToolStripItem>().Single(i => i.Text == item).PerformClick();

    private Task WithTray(Func<MistWindow, WebView2, Tray, Task> test) => InCall(async (window, page) =>
    {
        using var tray = new Tray(window, show: false) { Notify = _notes.Add };
        await test(window, page, tray);
    }, question => { _asks.Add(question); return _asks.Count > 1; });

    [WindowFact]
    public Task A_call_goes_on_with_the_window_closed_and_the_icon_says_so() => WithTray(async (window, page, tray) =>
    {
        Assert.Equal("Mist", tray.Text);
        await Say(page, "call-on");
        await Task.Delay(300);
        for (var i = 0; i < 2; i++)
        {
            window.Close();
            Assert.False(window.Visible);
            Assert.Equal("Mist: in a call", tray.Text);
            Assert.True(await MicrophoneOn());
            Pick(tray, "Open Mist");
            Assert.True(window.Visible);
            Assert.True(page.Visible);
        }
        Assert.Contains("still running", Assert.Single(_told)); // only the first time
        window.Close();
        Pick(tray, "Quit");
        Assert.Contains("call ends", Assert.Single(_asks));
        Assert.False(window.IsDisposed); // the first answer is no
        Pick(tray, "Quit");
        Assert.True(window.IsDisposed);
        Assert.False(await MicrophoneOn());
        Assert.Empty(_notes);
    });

    [WindowTheory]
    [InlineData(false)]
    [InlineData(true)]
    public Task A_page_that_hides_its_use_of_the_microphone_loses_it(bool resists) => WithTray(async (window, page, tray) =>
    {
        if (resists) await Js(page, "void (window.onbeforeunload = (e) => { e.preventDefault(); return 'stay' })");
        window.Close(); // it never said that a call is on
        await Task.Delay(1500);
        Assert.False(await MicrophoneOn());
        Assert.Equal("Mist", tray.Text);
        Assert.Empty(_notes); // there was no call
        Assert.Equal("NotAllowedError", await Js(page, "navigator.mediaDevices.getUserMedia({ audio: true })")); // nobody can see it ask
        await Say(page, "call-on");
        await Task.Delay(200);
        Assert.Equal("Mist: in a call", tray.Text);
        Assert.Equal("live", await Js(page, "navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => s.getTracks()[0].readyState)"));
    });

    [WindowFact]
    public Task When_a_call_ends_behind_a_closed_window_the_microphone_is_off_before_the_sign_is() => WithTray(async (window, page, tray) =>
    {
        await Say(page, "call-on");
        await Task.Delay(300);
        window.Close();
        await Say(page, "call-off"); // moving to another channel
        await Task.Delay(500);
        await Say(page, "call-on");
        await Task.Delay(10500);
        Assert.True(await MicrophoneOn());
        await Say(page, "call-off"); // but it keeps the microphone
        await Task.Delay(1000);
        Assert.Equal("Mist: in a call", tray.Text);
        Assert.Empty(_notes);
        await Task.Delay(10500);
        Assert.Equal("Mist", tray.Text);
        Assert.False(await MicrophoneOn());
        Assert.Equal(["Your call ended"], _notes);
    });

    [WindowTheory]
    [InlineData("obeys", true)]
    [InlineData("obeys", false)]
    [InlineData("ignores", true)]
    [InlineData("ignores", false)]
    [InlineData("keeps the microphone", true)]
    [InlineData("hangs", true)]
    public Task Leave_call_works_whatever_the_page_does(string page_, bool closed) => WithTray(async (window, page, tray) =>
    {
        ToolStripItem Item(string text) => tray.Menu.Items.Cast<ToolStripItem>().Single(i => i.Text == text);
        Assert.False(Item("Leave call").Available);
        await Say(page, "call-on");
        await Task.Delay(300);
        Assert.True(Item("Leave call").Available);
        await Js(page, "void (window.kept = true)");
        if (page_ is "obeys" or "keeps the microphone")
            await Js(page, "void window.chrome.webview.addEventListener('message', (e) => { if (e.data.type === 'leave') window.chrome.webview.postMessage('call-off') })");
        if (closed) window.Close();
        if (page_ == "hangs") _ = Js(page, "void setTimeout(() => { while (true); }, 0)");
        await Task.Delay(200);
        Item("Leave call").PerformClick();
        await Task.Delay(page_ == "hangs" ? 12000 : 4500);
        Assert.Equal("Mist", tray.Text);
        if (closed || page_ == "ignores") Assert.False(await MicrophoneOn());
        else Assert.Equal("true", await Js(page, "window.kept")); // it obeyed and is still in sight, so it wasn't reloaded
        Assert.Empty(_notes);
    });

    [WindowFact]
    public Task Mute_says_what_it_means() => WithTray(async (window, page, tray) =>
    {
        await Js(page, "void (window.got = [], window.chrome.webview.addEventListener('message', (e) => { if (e.data.type === 'mute') got.push(e.data.on) }))");
        await Say(page, "call-on");
        await Task.Delay(300);
        Pick(tray, "Mute");
        Pick(tray, "Mute"); // the page hasn't answered yet
        await Say(page, "muted");
        await Task.Delay(300);
        Assert.Equal("Mist: in a call, muted", tray.Text);
        Pick(tray, "Unmute");
        await Task.Delay(300);
        Assert.Equal("true,true,false", await Js(page, "got.join()"));
        // Muted by something else while the menu is open: it still does what it said when it opened.
        await Say(page, "unmuted");
        await Task.Delay(300);
        typeof(ContextMenuStrip).GetMethod("OnOpening", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic)!
            .Invoke(tray.Menu, [new System.ComponentModel.CancelEventArgs()]);
        await Say(page, "muted");
        await Task.Delay(300);
        Pick(tray, "Mute");
        await Task.Delay(300);
        Assert.Equal("true,true,false,true", await Js(page, "got.join()"));
        await Say(page, "call-off");
        await Task.Delay(300);
        Assert.Equal("Mist", tray.Text);
        Assert.Empty(_notes); // the window is open
    });

    [WindowFact]
    public Task The_page_can_not_open_the_key_window_unseen() => WithTray(async (window, page, _) =>
    {
        window.Close();
        await Say(page, "key-window");
        await Task.Delay(300);
        Assert.Empty(window.OwnedForms);
        window.Open();
        window.WindowState = FormWindowState.Minimized;
        await Say(page, "key-window");
        await Task.Delay(300);
        Assert.Empty(window.OwnedForms);
    });

    [WindowFact]
    public Task A_page_can_not_refuse_to_be_left() => WithTray(async (window, page, _) =>
    {
        _asks.Add(""); // yes from now on
        await Js(page, "void (window.onbeforeunload = (e) => { e.preventDefault(); return 'stay' })");
        ((ToolStripMenuItem)window.MainMenuStrip!.Items[0]).DropDownItems.Cast<ToolStripItem>().Single(i => i.Text == "Change server…").PerformClick();
        await Task.Delay(1500);
        Assert.Equal("about:blank", page.Source.AbsoluteUri);
    });

    [WindowFact]
    public Task A_frozen_page_is_ended_when_changing_server() => WithTray(async (window, page, tray) =>
    {
        _asks.Add(""); // yes from now on
        var before = page.CoreWebView2.Environment.GetProcessInfos().Single(p => p.Kind == CoreWebView2ProcessKind.Renderer).ProcessId;
        _ = Js(page, "void setTimeout(() => { while (true); }, 0)");
        await Task.Delay(300);
        ((ToolStripMenuItem)window.MainMenuStrip!.Items[0]).DropDownItems.Cast<ToolStripItem>().Single(i => i.Text == "Change server…").PerformClick();
        await Task.Delay(7000);
        Assert.DoesNotContain(page.CoreWebView2.Environment.GetProcessInfos(), p => p.ProcessId == before);
        Assert.False(page.Visible);
    });

    [WindowFact]
    public Task Questions_of_the_page_are_shown_by_the_app_with_its_address() => WithTray(async (window, page, _) =>
    {
        Assert.Equal("false", await Js(page, "confirm('Remove Fred?')"));
        Assert.Equal("true", await Js(page, "confirm('Remove Olga?')"));
        Assert.All(_asks, a => Assert.Contains($"localhost:{_mist.Port}", a));
        Assert.Contains("Remove Olga?", _asks[1]);
        window.Hide();
        Assert.Equal("false", await Js(page, "confirm('Unseen?')")); // nobody is there to answer
        Assert.Equal(2, _asks.Count);
    });

    [WindowTheory]
    [InlineData(0x112, 0xF060, true)] // the X, or Alt+F4
    [InlineData(0x10, 0, false)] // End task in Task Manager
    public Task The_X_hides_the_window_but_ending_the_task_ends_Mist(int message, int w, bool stays) => WithTray((window, _, _) =>
    {
        SendMessage(window.Handle, message, w, 0);
        Assert.Equal(stays, !window.IsDisposed);
        if (stays) Assert.False(window.Visible);
        return Task.CompletedTask;
    });

    [WindowFact]
    public Task Windows_can_still_shut_down() => WithTray((window, _, _) =>
    {
        Assert.NotEqual(0, SendMessage(window.Handle, 0x11, 0, 0)); // "may I?"
        Assert.Empty(_told);
        return Task.CompletedTask;
    });

    [System.Runtime.InteropServices.DllImport("user32.dll", EntryPoint = "SendMessageW")]
    private static extern nint SendMessage(nint window, int message, nint w, nint l);

    // ---- push-to-talk: the page may ask for the window and say that a call is on, nothing else ----

    [WindowFact]
    public Task The_page_can_not_choose_the_key() => WithKeys(async (window, page, keys) =>
    {
        await Js(page, "window.chrome.webview.postMessage('call-on')");
        foreach (var message in new[]
        {
            "{ type: 'push-to-talk', on: true, key: 'A' }", "{ type: 'key', key: 65 }", "'key:A'", "'A'", "['call-on', 'A']", "{ 'key-window': 'A' }",
        }) await Js(page, $"window.chrome.webview.postMessage({message})");
        await Task.Delay(400);
        Assert.NotEmpty(keys.Asked);
        Assert.All(keys.Asked, key => Assert.Equal(Keys.F24, key));
        Assert.Equal("F24", File.ReadAllText(Path.Combine(_folder, "push-to-talk.txt")));
        Assert.Empty(window.OwnedForms);
    });

    [WindowFact]
    public Task The_key_is_only_looked_at_during_a_call() => WithKeys(async (window, page, keys) =>
    {
        await Task.Delay(300);
        Assert.Empty(keys.Asked);
        await Js(page, "window.chrome.webview.postMessage('call-on')");
        await Task.Delay(300);
        Assert.NotEmpty(keys.Asked);
        await Js(page, "window.chrome.webview.postMessage('call-off')");
        await Task.Delay(200);
        keys.Asked.Clear();
        await Task.Delay(300);
        Assert.Empty(keys.Asked);
        await Js(page, "window.chrome.webview.postMessage('call-on')"); // a page that goes away has no call
        ((ToolStripMenuItem)window.MainMenuStrip!.Items[0]).DropDownItems.Cast<ToolStripItem>().Single(i => i.Text == "Reload…").PerformClick();
        await Task.Delay(1500);
        keys.Asked.Clear();
        await Task.Delay(300);
        Assert.Empty(keys.Asked);
    });

    [WindowFact]
    public Task Held_and_released_reach_the_page_and_held_is_repeated() => WithKeys(async (_, page, keys) =>
    {
        await Js(page, "void (window.got = [], window.chrome.webview.addEventListener('message', (e) => got.push([Math.round(performance.now()), JSON.stringify(e.data)])))");
        await Js(page, "window.chrome.webview.postMessage('call-on')");
        await Task.Delay(300);
        Assert.Equal("""{"key":"F24","on":true,"type":"push-to-talk"}""", await Js(page, "got.map((g) => g[1]).join()"));
        await Js(page, "void (got.length = 0)");
        keys.Down = true;
        await Task.Delay(1000);
        keys.Down = false;
        await Task.Delay(600);
        const string Held = """{"held":true,"type":"talk"}""", Released = """{"held":false,"type":"talk"}""";
        var got = (await Js(page, "got.map((g) => g[1]).join(';')")).Split(';');
        Assert.Equal(Released, got[^1]);
        Assert.All(got[..^1], g => Assert.Equal(Held, g));
        Assert.InRange(got.Length, 5, 9);
        // Often enough for the page, which goes silent after a second without one.
        Assert.InRange(int.Parse(await Js(page, "Math.max(...got.slice(1).map((g, i) => g[0] - got[i][0]))")), 100, 600);
    });

    [WindowFact]
    public Task Only_a_click_in_the_window_of_the_app_saves_a_key() => WithKeys(async (window, page, _) =>
    {
        for (var i = 0; i < 3; i++) await Js(page, "window.chrome.webview.postMessage('key-window')");
        await Task.Delay(300);
        var ask = Assert.IsType<KeyWindow>(Assert.Single(window.OwnedForms));
        var use = Below(ask).OfType<Button>().Single(b => b.Text == "Use this key");
        Assert.False(use.Enabled);
        bool Press(int message, int w)
        {
            var m = Message.Create(use.Handle, message, w, 0);
            return ask.PreFilterMessage(ref m);
        }
        Assert.False(Press(0x201, 1)); // a normal click still works the buttons
        Assert.True(Press(0x100, (int)Keys.Enter));
        Assert.True(Press(0x20B, 2 << 16));
        Assert.Contains(Below(ask).OfType<Label>(), l => l.Text == "Mouse 5");
        Assert.Equal("F24", File.ReadAllText(Path.Combine(_folder, "push-to-talk.txt")));
        if (Environment.GetEnvironmentVariable("MIST_PICTURE") is { Length: > 0 } file)
        {
            using var picture = new Bitmap(ask.Width, ask.Height);
            ask.DrawToBitmap(picture, new Rectangle(Point.Empty, ask.Size));
            picture.Save(file);
        }
        use.PerformClick();
        Assert.Equal("XButton2", File.ReadAllText(Path.Combine(_folder, "push-to-talk.txt")));
        Assert.Empty(window.OwnedForms);
    });

    private sealed class FakeKeys
    {
        public bool Down;
        public readonly List<Keys> Asked = [];
    }

    private Task WithKeys(Func<MistWindow, WebView2, FakeKeys, Task> test) => OnUi(async () =>
    {
        new ServerStore(_folder).Write(_mist);
        File.WriteAllText(Path.Combine(_folder, "push-to-talk.txt"), "F24");
        var keys = new FakeKeys();
        using var window = new MistWindow(_folder, _opened.Add, new CoreWebView2EnvironmentOptions("--mute-audio --ignore-certificate-errors"),
            key => { keys.Asked.Add(key); return keys.Down; })
        {
            StartPosition = FormStartPosition.Manual, Location = new(-30000, -30000), ShowInTaskbar = false, Confirm = _ => true,
        };
        window.Show();
        var page = Below(window).OfType<WebView2>().Single();
        await Appears(window, () => Asked(_mist, "/ran/"));
        await test(window, page, keys);
    });

    // ---- the app never hides a page that is still running ----

    /// <summary>The window on a page that is using the (made-up) microphone and says so ten times a second.</summary>
    private Task InCall(Func<MistWindow, WebView2, Task> test, Func<string, bool>? confirm = null) => OnUi(async () =>
    {
        new ServerStore(_folder).Write(_mist);
        using var window = new MistWindow(_folder, _opened.Add, new CoreWebView2EnvironmentOptions("--mute-audio --use-fake-device-for-media-stream --ignore-certificate-errors"))
        {
            StartPosition = FormStartPosition.Manual, Location = new(-30000, -30000), ShowInTaskbar = false, Confirm = confirm ?? (_ => true), Inform = _told.Add,
        };
        window.Show();
        var view = Below(window).OfType<WebView2>().Single();
        await Appears(window, () => view.Visible);
        Assert.Equal("live", await Js(view, "navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => { const t = s.getTracks()[0]; setInterval(() => t.readyState === 'live' && fetch('/mic'), 100); return t.readyState })"));
        Assert.True(await MicrophoneOn());
        await test(window, view);
    });

    /// <summary>Starting WebView2 can take long on a busy machine, such as those of GitHub.</summary>
    private static async Task Appears(MistWindow window, Func<bool> page)
    {
        for (var i = 0; i < 900 && !page(); i++) await Task.Delay(50);
        Assert.True(page(), $"no page after 45 seconds; the window says: {Shown(window)}");
    }

    private async Task<bool> MicrophoneOn()
    {
        int Count() { lock (_asked) return _asked.Count(a => a.EndsWith("/mic")); }
        await Task.Delay(300);
        var before = Count();
        await Task.Delay(2500); // a hidden page only gets to say so once a second
        return Count() > before;
    }

    internal static string Shown(Control window) => string.Join(" | ", Below(window).Where(c => c.Visible && c is Label).Select(c => c.Text));

    [WindowTheory]
    [InlineData("/moved", true, "another server")]
    [InlineData("/file", true, "")]
    [InlineData("/gone", false, "Can't reach")]
    [InlineData("/broken", false, "(502)")]
    public Task A_call_stays_visible_or_ends(string path, bool stays, string message) => InCall(async (window, view) =>
    {
        await Js(view, $"void (location.href = '{path}')");
        await Task.Delay(2500);
        var on = await MicrophoneOn();
        Assert.True(view.Visible || !on, "the microphone is on behind another screen");
        Assert.Equal((stays, stays), (view.Visible, on));
        Assert.Contains(message, Shown(window));
    });

    [WindowTheory]
    [InlineData("chrome://crash", false)]
    [InlineData("chrome://gpucrash", true)]
    public Task A_crash_of_the_page_is_not_mistaken_for_one_of_a_helper(string which, bool stays) => InCall(async (window, view) =>
    {
        await view.CoreWebView2.CallDevToolsProtocolMethodAsync(which == "chrome://crash" ? "Page.crash" : "Browser.crashGpuProcess", "{}")
            .WaitAsync(TimeSpan.FromSeconds(2)).ContinueWith(_ => { }, TaskScheduler.FromCurrentSynchronizationContext());
        await Task.Delay(2000);
        Assert.Equal(stays, view.Visible);
        Assert.Equal(stays, await MicrophoneOn());
        Assert.Contains(stays ? "" : "stopped working", Shown(window));
    });

    [WindowTheory]
    [InlineData("Reload…")]
    [InlineData("Change server…")]
    public async Task The_menu_asks_before_it_ends_a_call(string item)
    {
        var questions = new List<string>();
        var answer = false;
        await InCall(async (window, view) =>
        {
            var button = ((ToolStripMenuItem)window.MainMenuStrip!.Items[0]).DropDownItems.Cast<ToolStripItem>().Single(i => i.Text == item);
            button.PerformClick();
            Assert.Contains("call", Assert.Single(questions));
            Assert.True(await MicrophoneOn());
            Assert.True(view.Visible);
            answer = true;
            button.PerformClick();
            await Task.Delay(1500);
            Assert.False(await MicrophoneOn());
        }, question => { questions.Add(question); return answer; });
    }

    [WindowFact]
    public Task Reloading_stays_on_the_same_page() => InCall(async (window, view) =>
    {
        await Js(view, "void history.pushState({}, '', '/guild/1')");
        ((ToolStripMenuItem)window.MainMenuStrip!.Items[0]).DropDownItems[0].PerformClick();
        for (var i = 0; i < 100 && !Asked(_mist, "/guild/1"); i++) await Task.Delay(50);
        await Task.Delay(300);
        Assert.Equal(new Uri(_mist, "/guild/1"), view.Source);
        Assert.True(view.Visible);
    });

    [WindowFact]
    public Task A_page_that_never_finishes_loading_is_shown_while_it_runs() => InCall(async (_, view) =>
    {
        view.Visible = false;
        await Js(view, "void (location.href = '/slow')");
        for (var i = 0; i < 100 && !Asked(_mist, "/ran/slow"); i++) await Task.Delay(50);
        await Task.Delay(300);
        Assert.True(view.Visible);
    });

    internal static IEnumerable<Control> Below(Control c) => c.Controls.Cast<Control>().SelectMany(x => Below(x).Prepend(x));

    [WindowFact]
    public Task A_wrong_certificate_is_refused_with_a_clear_message() => Run(false, async (b, seen) =>
    {
        b.Open(_mist);
        Assert.Contains("certificate", await seen.Result());
        Assert.False(Asked(_mist)); // it never got as far as asking for the page
    });

    [WindowFact]
    public Task A_server_that_is_down_is_explained() => Run(true, async (b, seen) =>
    {
        var down = Down();
        b.Open(new Uri($"https://{down}/"));
        Assert.Contains($"Can't reach {down}", await seen.Result());
    });

    [WindowFact]
    public Task The_page_can_not_go_anywhere_else() => Run(true, async (b, seen) =>
    {
        b.Open(_mist);
        await seen.Result();
        await Js(b, $"void (location.href = '{_other}')");
        await Js(b, $"void document.body.append(Object.assign(document.createElement('iframe'), {{ src: '{_other}frame' }}))");
        await Js(b, $"void window.open('{_other}window')");
        await Js(b, "void window.open('ms-settings:privacy')");
        await Task.Delay(1500);
        // WebView2 may already have sent the request when it is cancelled, but the other page must never run.
        Assert.True(Asked(_mist, "/ran/"));
        lock (_asked) Assert.DoesNotContain(_asked, a => a.StartsWith($"{_other.Port}/ran"));
        Assert.Equal("page", await Js(b, "document.title"));
        Assert.Equal(_mist.AbsoluteUri, b.View.Source.AbsoluteUri);
        Assert.Contains(_other + "window", seen.Outside);
        Assert.All(seen.Outside, link => Assert.StartsWith("https://", link));
    });

    [WindowFact]
    public Task A_server_that_sends_you_elsewhere_is_not_followed() => Run(true, async (b, seen) =>
    {
        b.Open(new Uri(_mist, "/moved"));
        Assert.Contains($"another server: https://localhost:{_other.Port}", await seen.Result());
        await Task.Delay(500);
        Assert.False(Asked(_other, "/ran/"));
        Assert.Empty(seen.Outside);
    });

    [WindowFact]
    public Task Only_the_microphone_is_allowed() => Run(true, async (b, seen) =>
    {
        b.Open(_mist);
        await seen.Result();
        Assert.Equal("live", await Js(b, "navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => s.getTracks()[0].readyState)"));
        Assert.Equal("NotAllowedError", await Js(b, "navigator.mediaDevices.getUserMedia({ video: true })"));
        Assert.Equal("denied", await Js(b, "Notification.requestPermission()"));
        Assert.Equal("1", await Js(b, "new Promise((ok) => navigator.geolocation.getCurrentPosition(() => ok('allowed'), (e) => ok(e.code)))"));
    });

    [WindowFact]
    public Task Changing_server_ends_the_page_but_keeps_its_login() => Run(true, async (b, seen) =>
    {
        b.Open(_mist);
        await seen.Result();
        await Js(b, "void (document.cookie = '__Host-test=1; Secure; Path=/; Max-Age=1000')");
        b.Close();
        for (var i = 0; i < 100 && b.View.Source.AbsoluteUri != "about:blank"; i++) await Task.Delay(50);
        Assert.Equal("about:blank", b.View.Source.AbsoluteUri);
        b.Open(_mist);
        Assert.Equal("", await seen.Result());
        Assert.Equal("__Host-test=1", await Js(b, "document.cookie"));
    });
}
