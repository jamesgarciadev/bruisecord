using System.Net;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using Brucecord.Desktop;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;
using Microsoft.Web.WebView2.Core;

namespace Brucecord.Desktop.Tests;

/// <summary>The real WebView2 against small local servers. Off the screen, muted, and with a made-up microphone.</summary>
public sealed class MistBrowserTests : IAsyncLifetime
{
    private readonly string _folder = Directory.CreateTempSubdirectory("mist-browser-").FullName;
    private readonly List<string> _asked = [];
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
            ctx.Response.ContentType = "text/html";
            return ctx.Response.WriteAsync("<!doctype html><title>page</title><body>hello<script>fetch('/ran' + location.pathname)</script>");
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

    private static Task OnUi(Func<Task> test)
    {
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
        return done.Task.WaitAsync(TimeSpan.FromSeconds(60));
    }

    /// <summary>Runs it as if the user had clicked, and waits for the answer.</summary>
    private static async Task<string> Js(MistBrowser b, string expression)
    {
        var answer = await b.View.CoreWebView2.CallDevToolsProtocolMethodAsync("Runtime.evaluate", System.Text.Json.JsonSerializer.Serialize(
            new { expression = $"(async () => String(await ({expression})))().catch((e) => e.name)", awaitPromise = true, returnByValue = true, userGesture = true }));
        return System.Text.Json.JsonDocument.Parse(answer).RootElement.GetProperty("result").GetProperty("value").GetString()!;
    }

    [Fact]
    public Task Opens_the_server_and_tells_the_page_it_is_the_app() => Run(true, async (b, seen) =>
    {
        b.Open(_mist);
        Assert.Equal("", await seen.Result());
        Assert.EndsWith(MistBrowser.Mark, await Js(b, "navigator.userAgent"));
        var messages = 0; // no way from the page into the app
        b.View.WebMessageReceived += (_, _) => messages++;
        await Js(b, "window.chrome.webview?.postMessage('hello')");
        await Task.Delay(500);
        Assert.Equal(0, messages);
    });

    [Fact]
    public Task The_window_asks_for_a_server_and_explains_a_wrong_address() => OnUi(async () =>
    {
        using var window = new MistWindow(_folder) { StartPosition = FormStartPosition.Manual, Location = new(-30000, -30000), ShowInTaskbar = false };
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
        all.OfType<TextBox>().Single().Text = "localhost:1";
        go.PerformClick();
        for (var i = 0; i < 200 && !all.OfType<Label>().Any(l => l.Text.StartsWith("Can't reach")); i++) await Task.Delay(50);
        Assert.Contains(all.OfType<Label>(), l => l.Text.StartsWith("Can't reach localhost:1"));
        Assert.Equal("https://localhost:1/", new ServerStore(_folder).Read()!.AbsoluteUri);
    });

    private static IEnumerable<Control> Below(Control c) => c.Controls.Cast<Control>().SelectMany(x => Below(x).Prepend(x));

    [Fact]
    public Task A_wrong_certificate_is_refused_with_a_clear_message() => Run(false, async (b, seen) =>
    {
        b.Open(_mist);
        Assert.Contains("certificate", await seen.Result());
        Assert.False(Asked(_mist)); // it never got as far as asking for the page
    });

    [Fact]
    public Task A_server_that_is_down_or_broken_is_explained() => Run(true, async (b, seen) =>
    {
        b.Open(new Uri("https://localhost:1/"));
        Assert.Contains("Can't reach localhost:1", await seen.Result());
        b.Open(new Uri(_mist, "/broken"));
        Assert.Contains("(502)", await seen.Result());
    });

    [Fact]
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

    [Fact]
    public Task A_server_that_sends_you_elsewhere_is_not_followed() => Run(true, async (b, seen) =>
    {
        b.Open(new Uri(_mist, "/moved"));
        Assert.Contains($"another server: https://localhost:{_other.Port}", await seen.Result());
        await Task.Delay(500);
        Assert.False(Asked(_other, "/ran/"));
        Assert.Empty(seen.Outside);
    });

    [Fact]
    public Task Only_the_microphone_is_allowed() => Run(true, async (b, seen) =>
    {
        b.Open(_mist);
        await seen.Result();
        Assert.Equal("live", await Js(b, "navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => s.getTracks()[0].readyState)"));
        Assert.Equal("NotAllowedError", await Js(b, "navigator.mediaDevices.getUserMedia({ video: true })"));
        Assert.Equal("denied", await Js(b, "Notification.requestPermission()"));
        Assert.Equal("1", await Js(b, "new Promise((ok) => navigator.geolocation.getCurrentPosition(() => ok('allowed'), (e) => ok(e.code)))"));
    });

    [Fact]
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
