using System.ComponentModel;
using System.Diagnostics;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Brucecord.Desktop;

/// <summary>Shows the page of one server and keeps it there. Everything it may do is decided here.</summary>
public sealed class MistBrowser : IDisposable
{
    /// <summary>
    /// In the user agent, so that the page knows it is in the app, and in which version: a page that needs a newer one can
    /// say so. Not a proof of anything.
    /// </summary>
    public static readonly string Mark = "MistWindows/" + typeof(MistBrowser).Assembly.GetName().Version!.ToString(3);
    private const string Blank = "about:blank";
    private const string Restart = "The page stopped working. Close Mist and start it again.";

    private readonly Action<Uri> _openOutside;
    private Uri? _server;
    private readonly System.Windows.Forms.Timer _mustGo = new() { Interval = 5_000 };
    private bool _badCertificate;
    private bool _running; // a page of the server is loaded, and may be in a call

    public WebView2 View { get; } = new() { Dock = DockStyle.Fill };
    /// <summary>A page of the server started running. Show it now: what runs has to be visible.</summary>
    public event Action? Opened;
    /// <summary>There is no page any more; says why.</summary>
    public event Action<string>? Failed;
    /// <summary>Something was refused, but the page is still running.</summary>
    public event Action<string>? Refused;

    /// <summary>The page says that a call started or ended. A new page has no call.</summary>
    public event Action<bool>? Call;
    /// <summary>This page was given the microphone. WebView2 can't say whether it still uses it.</summary>
    public bool MicrophoneGiven { get; private set; }
    /// <summary>Whether the page may have the microphone right now.</summary>
    public Func<bool> MicrophoneAllowed { get; set; } = () => true;

    /// <summary>A message or question of the page itself; the answer is yes or no.</summary>
    public Func<string, bool, bool> Dialog { get; set; } = (_, _) => false;

    /// <summary>The page says whether you are muted, for the menu of the icon.</summary>
    public event Action<bool>? Muted;

    /// <summary>The page asks for the window where the push-to-talk key is chosen.</summary>
    public event Action? KeyWindowAsked;

    /// <param name="openOutside">Opens a link in the normal browser.</param>
    public MistBrowser(Action<Uri> openOutside) => _openOutside = openOutside;

    /// <param name="folder">Where logins and the device cookie are kept.</param>
    public async Task StartAsync(string folder, CoreWebView2EnvironmentOptions? options = null)
    {
        await View.EnsureCoreWebView2Async(await CoreWebView2Environment.CreateAsync(null, folder, options));
        var web = View.CoreWebView2;

        web.Settings.AreHostObjectsAllowed = false;
        web.WebMessageReceived += (_, e) =>
        {
            // Everything the page can ask of the app. It can't choose the key: it could read along with what is typed.
            if (!_running || !PageRules.IsServer(_server, e.Source)) return;
            switch (e.WebMessageAsJson)
            {
                case "\"call-on\"": Call?.Invoke(true); break;
                case "\"call-off\"": Call?.Invoke(false); break;
                case "\"muted\"": Muted?.Invoke(true); break;
                case "\"unmuted\"": Muted?.Invoke(false); break;
                case "\"key-window\"": KeyWindowAsked?.Invoke(); break;
            }
        };
        web.Settings.IsBuiltInErrorPageEnabled = false;
        web.Settings.AreBrowserAcceleratorKeysEnabled = false;
        web.Settings.IsStatusBarEnabled = false;
        web.Settings.AreDefaultScriptDialogsEnabled = false; // or a page could refuse to be left, and go on unseen
        web.ScriptDialogOpening += (_, e) =>
        {
            if (e.Kind == CoreWebView2ScriptDialogKind.Beforeunload) { e.Accept(); return; }
            if (e.Kind == CoreWebView2ScriptDialogKind.Prompt || !_running || !PageRules.IsServer(_server, e.Uri)) return;
            var (message, question, later) = ($"{_server!.Authority} says:\n\n{e.Message}", e.Kind == CoreWebView2ScriptDialogKind.Confirm, e.GetDeferral());
            View.BeginInvoke(() =>
            {
                using (later) if (Dialog(message, question)) e.Accept();
            });
        };
        web.Settings.IsGeneralAutofillEnabled = false;
#if !DEBUG
        web.Settings.AreDevToolsEnabled = false;
#endif
        web.Settings.UserAgent += " " + Mark;

        web.NavigationStarting += (_, e) =>
        {
            if (e.Uri == Blank || PageRules.IsServer(_server, e.Uri))
            {
                _badCertificate = false;
                return;
            }
            e.Cancel = true;
            if (e.IsRedirected) Problem($"This address leads to another server: {Host(e.Uri)}. If that is the right one, enter that address.");
            else if (e.IsUserInitiated) OpenOutside(e.Uri);
        };
        web.FrameNavigationStarting += (_, e) => e.Cancel = !e.Uri.StartsWith("about:", StringComparison.Ordinal) && !PageRules.IsServer(_server, e.Uri);
        web.NewWindowRequested += (_, e) =>
        {
            e.Handled = true; // never a second window
            if (e.IsUserInitiated) OpenOutside(e.Uri);
        };
        web.PermissionRequested += (_, e) =>
        {
            // Autoplay: hearing the others without clicking first.
            var needed = e.PermissionKind is CoreWebView2PermissionKind.Microphone or CoreWebView2PermissionKind.Autoplay;
            var microphone = e.PermissionKind == CoreWebView2PermissionKind.Microphone;
            needed = needed && PageRules.IsServer(_server, e.Uri) && (!microphone || MicrophoneAllowed());
            if (needed && microphone) MicrophoneGiven = true;
            e.State = needed ? CoreWebView2PermissionState.Allow : CoreWebView2PermissionState.Deny;
            e.SavesInProfile = false; // decided here every time
            e.Handled = true;
        };
        web.ServerCertificateErrorDetected += (_, e) =>
        {
            e.Action = CoreWebView2ServerCertificateErrorAction.Cancel; // no "continue anyway"
            _badCertificate = true; // the navigation itself only reports that it was cut off
        };
        web.LaunchingExternalUriScheme += (_, e) => e.Cancel = true;
        web.DownloadStarting += (_, e) => e.Cancel = true;
        web.ScreenCaptureStarting += (_, e) => e.Cancel = true; // Mist doesn't share screens yet
        _mustGo.Tick += (_, _) => EndProcess();
        web.ContentLoading += (_, e) =>
        {
            MicrophoneGiven = false; // the page that had it is gone
            _mustGo.Stop();
            _running = !e.IsErrorPage && PageRules.IsServer(_server, web.Source);
            Call?.Invoke(false);
            if (_running) Opened?.Invoke();
        };
        web.NavigationCompleted += (_, e) =>
        {
            if (_server is null || e.IsSuccess || e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled) return;
            if (e.HttpStatusCode >= 400) _running = false; // what loaded is only the error
            Problem(Explain(e));
        };
        web.ProcessFailed += (_, e) =>
        {
            // The others, such as graphics, come back by themselves while the page keeps running.
            if (e.ProcessFailedKind is not (CoreWebView2ProcessFailedKind.RenderProcessExited or CoreWebView2ProcessFailedKind.BrowserProcessExited)) return;
            _running = MicrophoneGiven = false;
            Call?.Invoke(false);
            Failed?.Invoke(e.ProcessFailedKind is CoreWebView2ProcessFailedKind.BrowserProcessExited ? Restart : "The page stopped working. Connect again.");
        };
    }

    public void Open(Uri server)
    {
        _server = server;
        try { View.CoreWebView2.Navigate(server.AbsoluteUri); }
        catch (InvalidOperationException) { Failed?.Invoke(Restart); } // its browser process is gone
    }

    /// <summary>Loads the current page again. Ends any call.</summary>
    /// <param name="mustGo">Even if the page is frozen, or its server too slow to replace it.</param>
    public void Reload(bool mustGo = false)
    {
        if (mustGo) _mustGo.Start();
        try { View.CoreWebView2.Reload(); }
        catch (InvalidOperationException) { Failed?.Invoke(Restart); }
    }

    /// <summary>Ends the page, and with it any call. Logins stay, so coming back needs no new code.</summary>
    public void Close()
    {
        _server = null;
        _running = false;
        Call?.Invoke(false);
        if (View.CoreWebView2 is not null) _mustGo.Start();
        try { View.CoreWebView2?.Navigate(Blank); }
        catch (InvalidOperationException) { } // its browser process is gone, and the page with it
    }

    public void TellPushToTalk(bool on, string keyName) => Send(new { type = "push-to-talk", on, key = keyName });
    /// <summary>Says what it should be, not "switch", so that an old menu can't turn the microphone on by mistake.</summary>
    public void TellMute(bool on) => Send(new { type = "mute", on });
    public void TellLeave() => Send(new { type = "leave" });
    public void TellTalk(bool held) => Send(new { type = "talk", held });

    public void Dispose()
    {
        _mustGo.Dispose();
        View.Dispose();
    }

    private void EndProcess()
    {
        _mustGo.Stop();
        foreach (var process in View.CoreWebView2.Environment.GetProcessInfos().Where(p => p.Kind == CoreWebView2ProcessKind.Renderer))
        {
            try { Process.GetProcessById(process.ProcessId).Kill(); }
            catch (Exception e) when (e is ArgumentException or InvalidOperationException or Win32Exception) { } // gone already
        }
    }

    private void Send(object message)
    {
        if (!_running) return;
        try { View.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(message)); }
        catch (InvalidOperationException) { } // its browser process is gone, and the microphone with it
    }

    private void Problem(string why)
    {
        if (_running) Refused?.Invoke(why);
        else Failed?.Invoke(why);
    }

    private void OpenOutside(string address)
    {
        if (PageRules.TryReadOutside(address, out var link)) _openOutside(link);
    }

    private static string Host(string address) => Uri.TryCreate(address, UriKind.Absolute, out var uri) ? uri.GetLeftPart(UriPartial.Authority) : "unknown";

    private string Explain(CoreWebView2NavigationCompletedEventArgs e) => e switch
    {
        _ when _badCertificate =>
            $"{_server!.Authority} can't prove that it is the right server: its certificate is wrong or has expired. Mist didn't connect, to keep your password safe. Tell the owner of the server.",
        _ when e.HttpStatusCode >= 400 => $"{_server!.Authority} answered with an error ({e.HttpStatusCode}). Try again in a moment.",
        _ => $"Can't reach {_server!.Authority}. Check the address and your internet connection.",
    };
}
