using System.Diagnostics;
using System.Net;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;
using Microsoft.Win32;

namespace Brucecord.Desktop.Tests;

/// <summary>
/// Only on the throwaway machines of GitHub: it installs programs and trusts a certificate. MIST_SETUP_OLD and
/// MIST_SETUP_NEW are two installers, versions 0.1.1 and 0.2.0.
/// </summary>
public sealed class ThrowawayMachineFactAttribute : FactAttribute
{
    public ThrowawayMachineFactAttribute()
    {
        if (!OpensWindows.OnGitHub || Environment.GetEnvironmentVariable("MIST_SETUP_OLD") is null) Skip = "Only on a throwaway machine of GitHub.";
    }
}

public sealed class InstallTests : IAsyncLifetime
{
    private const string Uninstall = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\{6B0E3C1F-7D0B-4C0E-9B57-1C1D0A4E52F3}_is1";
    private const string Run = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private static readonly string Local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
    private static readonly string Installed = Path.Combine(Local, "Programs", "Mist"), Data = Path.Combine(Local, "Mist");
    private static readonly string Program = Path.Combine(Installed, "Mist.exe");
    private static readonly string Shortcut = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Mist.lnk");

    /// <summary>Every time the page was opened: the version of the app, and whether this device was known.</summary>
    private readonly List<string> _visits = [];
    private bool _inCall;
    private WebApplication? _server;

    public Task InitializeAsync() => Task.CompletedTask;
    public async Task DisposeAsync()
    {
        // After a failure Mist may still be running. First write down what there is to see, then close it.
        var left = Running();
        try
        {
            if (left.Length > 0) File.WriteAllLines(Log("STATE"), [$"visits: {string.Join(", ", _visits)}", .. left.Select(About), "windows:", .. Windows()]);
        }
        finally
        {
            foreach (var p in left.Where(p => !p.HasExited)) p.Kill(entireProcessTree: true);
            if (_server is not null) await _server.DisposeAsync();
        }
    }

    /// <summary>The workflow shows these.</summary>
    private static string Log(string what) => Path.Combine(Path.GetTempPath(), $"MIST_SETUP_{what}.log");
    private static string About(Process p) => $"Mist {p.Id}: started {p.StartTime:HH:mm:ss}, answers: {p.Responding}, window: \"{p.MainWindowTitle}\"";

    private static List<string> Windows()
    {
        var all = new List<string>();
        for (nint window = 0; (window = FindWindowEx(0, window, null, null)) != 0;)
        {
            if (!IsWindowVisible(window) || TitleOf(window) is not { Length: > 0 } title) continue;
            GetWindowThreadProcessId(window, out var id);
            string program;
            try { program = Process.GetProcessById(id).ProcessName; } catch (ArgumentException) { program = "gone"; }
            all.Add($"  {program} {id}: \"{title}\"");
        }
        return all;
    }

    /// <summary>A stand-in for Mist that remembers a device by a cookie, as the real one does.</summary>
    private async Task<Uri> Serve()
    {
        using var key = RSA.Create(2048);
        var request = new CertificateRequest("CN=localhost", key, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        var names = new SubjectAlternativeNameBuilder();
        names.AddDnsName("localhost");
        request.CertificateExtensions.Add(names.Build());
        using var made = request.CreateSelfSigned(DateTimeOffset.Now.AddDays(-1), DateTimeOffset.Now.AddDays(1));
        using (var trusted = new X509Store(StoreName.Root, StoreLocation.LocalMachine)) // the installed app accepts nothing else
        {
            trusted.Open(OpenFlags.ReadWrite);
            trusted.Add(X509CertificateLoader.LoadCertificate(made.Export(X509ContentType.Cert)));
        }
        var certificate = X509CertificateLoader.LoadPkcs12(made.Export(X509ContentType.Pfx), null);
        var builder = WebApplication.CreateSlimBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseKestrelHttpsConfiguration().ConfigureKestrel(k => k.Listen(IPAddress.Loopback, 0, l => l.UseHttps(certificate)));
        _server = builder.Build();
        _server.Run(ctx =>
        {
            if (ctx.Request.Path != "/") { ctx.Response.StatusCode = 404; return Task.CompletedTask; }
            var agent = ctx.Request.Headers.UserAgent.ToString();
            lock (_visits) _visits.Add($"{agent[(agent.LastIndexOf('/') + 1)..]} {(ctx.Request.Cookies.ContainsKey("__Host-device") ? "known" : "new")}");
            ctx.Response.Cookies.Append("__Host-device", "1", new CookieOptions { Secure = true, HttpOnly = true, Path = "/", MaxAge = TimeSpan.FromDays(300) });
            ctx.Response.ContentType = "text/html";
            return ctx.Response.WriteAsync($"<!doctype html><title>page</title><script>chrome.webview.postMessage('{(_inCall ? "call-on" : "call-off")}')</script>");
        });
        await _server.StartAsync();
        return new Uri($"https://localhost:{new Uri(_server.Urls.Single()).Port}/");
    }

    private static async Task<int> Start(string file, params string[] arguments)
    {
        using var process = Process.Start(new ProcessStartInfo(file, arguments) { UseShellExecute = false })!;
        await process.WaitForExitAsync().WaitAsync(TimeSpan.FromMinutes(4));
        return process.ExitCode;
    }

    private static Task<int> Setup(string which) =>
        Start(Environment.GetEnvironmentVariable(which)!, "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", $"/LOG={Path.Combine(Path.GetTempPath(), which + ".log")}");

    private static Task Remove(string? more = null) =>
        Remove(["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", .. more is null ? [] : new[] { more }]);

    private static async Task Remove(string[] arguments)
    {
        Assert.Equal(0, await Start(Path.Combine(Installed, "unins000.exe"), arguments));
        await Until("the program is gone", () => !Directory.Exists(Installed)); // the uninstaller finishes in a copy of itself
        Assert.False(File.Exists(Shortcut));
        using var entry = Registry.CurrentUser.OpenSubKey(Uninstall);
        Assert.Null(entry);
        Assert.Empty(Running());
    }

    /// <summary>Only the one installed here, never another Mist.</summary>
    private static Process[] Running() => [.. Process.GetProcessesByName("Mist").Where(p =>
    {
        try { return string.Equals(p.MainModule?.FileName, Program, StringComparison.OrdinalIgnoreCase); }
        catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception) { return false; } // it just ended
    })];

    private static async Task Until(string what, Func<bool> condition)
    {
        for (var i = 0; i < 450; i++)
        {
            if (condition()) return;
            await Task.Delay(100);
        }
        Assert.Fail("never: " + what);
    }

    /// <summary>Starts the installed app and says how the server saw it.</summary>
    private async Task<string> Open()
    {
        int before;
        lock (_visits) before = _visits.Count;
        // Through Windows, as a person does it. Started directly, Mist and its browser would also hold on to the output of this
        // test, and whoever reads that waits until they are closed.
        var clock = Stopwatch.StartNew();
        Process.Start(new ProcessStartInfo(Program) { UseShellExecute = true })?.Dispose();
        try { await Until("the app opens the page", () => { lock (_visits) return _visits.Count > before; }); }
        finally { File.AppendAllText(Log("TIMES"), $"page {before + 1}: {clock.Elapsed.TotalSeconds:0.0} s\n"); }
        await Until("its window is there", () => Running().Any(p => p.MainWindowHandle != 0));
        await Task.Delay(1500);
        lock (_visits) return _visits[^1];
    }

    private static string? Version()
    {
        using var entry = Registry.CurrentUser.OpenSubKey(Uninstall);
        Assert.Equal(entry?.GetValue("DisplayVersion") as string, FileVersionInfo.GetVersionInfo(Program).ProductVersion);
        return entry?.GetValue("DisplayVersion") as string;
    }

    private static object? StartsWithWindows()
    {
        using var run = Registry.CurrentUser.OpenSubKey(Run);
        return run?.GetValue("Mist");
    }

    [ThrowawayMachineFact]
    public async Task Install_update_and_remove_keep_the_login_until_told_otherwise()
    {
        Assert.False(Directory.Exists(Installed) || Directory.Exists(Data));
        var server = await Serve();

        Assert.Equal(0, await Setup("MIST_SETUP_OLD"));
        Assert.Equal("0.1.1", Version());
        Assert.True(File.Exists(Shortcut));
        Assert.Null(StartsWithWindows());
        Assert.False(Directory.Exists(Data));

        new ServerStore(Data).Write(server);
        File.WriteAllText(Path.Combine(Data, "told-still-running.txt"), "");
        Assert.Equal("0.1.1 new", await Open());

        // Over a running Mist, whose window is closed: only the icon near the clock is left.
        PostMessage(Running().Single().MainWindowHandle, 0x112, 0xF060, 0); // the X; CloseMainWindow is like End task and really ends it
        await Task.Delay(1500);
        Assert.Single(Running());
        Assert.Equal(0, await Setup("MIST_SETUP_NEW"));
        Assert.Empty(Running());
        Assert.Equal("0.2.0", Version());
        Assert.Equal("0.2.0 known", await Open()); // no new code

        // In a call it asks first. No: nothing changes. Yes: the call ends.
        Assert.Equal(0, await Start(Program, "--quit"));
        _inCall = true;
        await Open();
        var id = Running().Single().Id;
        var setup = Setup("MIST_SETUP_NEW");
        await Answer(2);
        Assert.NotEqual(0, await setup);
        Assert.Equal(id, Running().Single().Id);
        setup = Setup("MIST_SETUP_NEW");
        await Answer(1);
        Assert.Equal(0, await setup);
        Assert.Empty(Running());
        _inCall = false;

        // Removing keeps the login, also with Mist running, and stops it from starting with Windows.
        Assert.Equal("0.2.0 known", await Open());
        using (var run = Registry.CurrentUser.CreateSubKey(Run)) run.SetValue("Mist", $"\"{Program}\"");
        await Remove();
        Assert.Null(StartsWithWindows());
        Assert.True(File.Exists(Path.Combine(Data, "server.txt")));

        Assert.Equal(0, await Setup("MIST_SETUP_NEW"));
        Assert.Equal("0.2.0 known", await Open());
        await Remove("/DELETELOGIN");
        await Until("the login is gone", () => !Directory.Exists(Data)); // the last thing the uninstaller does, once WebView2 lets go of it

        // Something keeps a file of the login open: Mist is still removed, and it says that the login is still there.
        Assert.Equal(0, await Setup("MIST_SETUP_NEW"));
        new ServerStore(Data).Write(server);
        var log = Path.Combine(Path.GetTempPath(), "MIST_SETUP_REMOVE.log");
        using (File.Open(Path.Combine(Data, "server.txt"), FileMode.Open, FileAccess.Read, FileShare.None))
        {
            var removing = Remove(["/VERYSILENT", "/NORESTART", $"/LOG={log}", "/DELETELOGIN"]);
            nint message = 0;
            await Until("the uninstaller says so", () => (message = UninstallerMessage()) != 0);
            PostMessage(message, 0x10, 0, 0); // OK
            await removing;
            await Until("the message is gone", () => UninstallerMessage() == 0);
            Assert.True(File.Exists(Path.Combine(Data, "server.txt")));
        }
        var said = File.ReadAllText(log);
        Assert.Contains("your saved login is still on this PC", said);
        Assert.Contains(Data, said);
        Directory.Delete(Data, true);

        // A damaged Mist can't start, so it can't answer --quit either. Installing again repairs it, and it can be removed.
        Assert.Equal(0, await Setup("MIST_SETUP_NEW"));
        foreach (var needed in new[] { "Mist.dll", "hostfxr.dll", "System.Windows.Forms.dll" })
        {
            File.Delete(Path.Combine(Installed, needed));
            Assert.Equal(0, await Setup("MIST_SETUP_NEW"));
            Assert.True(File.Exists(Path.Combine(Installed, needed)), needed);
        }
        new ServerStore(Data).Write(server);
        Assert.Equal("0.2.0 new", await Open());
        Assert.Equal(0, await Start(Program, "--quit"));
        File.Delete(Path.Combine(Installed, "Mist.dll"));
        await Remove();
    }

    /// <summary>Clicks a button (1 OK, 2 Cancel) of the question that the app asks.</summary>
    private static async Task Answer(int button)
    {
        await Until("the app asks", () => FindWindow("#32770", "Mist") != 0);
        await Task.Delay(300);
        PostMessage(FindWindow("#32770", "Mist"), 0x111, button, 0);
    }

    /// <summary>A message box of the uninstaller, or 0. In these tests it shows no others.</summary>
    private static nint UninstallerMessage()
    {
        for (nint window = 0; (window = FindWindowEx(0, window, "#32770", null)) != 0;)
        {
            if (IsWindowVisible(window) && TitleOf(window).Contains("Uninstall")) return window;
        }
        return 0;
    }

    private static string TitleOf(nint window)
    {
        var title = new char[100];
        return new string(title, 0, GetWindowText(window, title, title.Length));
    }

    [DllImport("user32.dll")]
    private static extern int GetWindowThreadProcessId(nint window, out int process);
    [DllImport("user32.dll", EntryPoint = "FindWindowExW", CharSet = CharSet.Unicode)]
    private static extern nint FindWindowEx(nint parent, nint after, string? kind, string? title);
    [DllImport("user32.dll", EntryPoint = "GetWindowTextW", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(nint window, [Out] char[] text, int length);
    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(nint window);
    [DllImport("user32.dll", EntryPoint = "FindWindowW", CharSet = CharSet.Unicode)]
    private static extern nint FindWindow(string kind, string title);
    [DllImport("user32.dll", EntryPoint = "PostMessageW")]
    private static extern bool PostMessage(nint window, int message, nint w, nint l);
}
