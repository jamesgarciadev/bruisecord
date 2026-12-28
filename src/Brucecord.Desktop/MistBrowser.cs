using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Brucecord.Desktop;

/// <summary>Shows the page of one server and keeps it there. Everything it may do is decided here.</summary>
public sealed class MistBrowser : IDisposable
{
    /// <summary>In the user agent, so that the page knows it is in the app. Not a proof of anything.</summary>
    public const string Mark = "MistWindows/1";
    private const string Blank = "about:blank";
    private const string Restart = "The page stopped working. Close Mist and start it again.";

    private readonly Action<Uri> _openOutside;
    private Uri? _server;
    private bool _badCertificate;

    public WebView2 View { get; } = new() { Dock = DockStyle.Fill };
    public event Action? Opened;
    /// <summary>The page could not be shown; says why.</summary>
    public event Action<string>? Failed;

    /// <param name="openOutside">Opens a link in the normal browser.</param>
    public MistBrowser(Action<Uri> openOutside) => _openOutside = openOutside;

    /// <param name="folder">Where logins and the device cookie are kept.</param>
    public async Task StartAsync(string folder, CoreWebView2EnvironmentOptions? options = null)
    {
        await View.EnsureCoreWebView2Async(await CoreWebView2Environment.CreateAsync(null, folder, options));
        var web = View.CoreWebView2;

        web.Settings.AreHostObjectsAllowed = false;
        web.Settings.IsWebMessageEnabled = false;
        web.Settings.IsBuiltInErrorPageEnabled = false;
        web.Settings.AreBrowserAcceleratorKeysEnabled = false;
        web.Settings.IsStatusBarEnabled = false;
        web.Settings.IsGeneralAutofillEnabled = false;
#if !DEBUG
        web.Settings.AreDevToolsEnabled = false;
#endif
        web.Settings.UserAgent += " " + Mark;

        web.NavigationStarting += (_, e) =>
        {
            if (e.Uri == Blank || PageRules.IsServer(_server, e.Uri)) return;
            e.Cancel = true;
            if (e.IsRedirected) Failed?.Invoke($"This address leads to another server: {Host(e.Uri)}. If that is the right one, enter that address.");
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
            e.State = needed && PageRules.IsServer(_server, e.Uri) ? CoreWebView2PermissionState.Allow : CoreWebView2PermissionState.Deny;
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
        web.NavigationCompleted += (_, e) =>
        {
            if (_server is null) return;
            if (e.IsSuccess) Opened?.Invoke();
            else if (e.WebErrorStatus != CoreWebView2WebErrorStatus.OperationCanceled) Failed?.Invoke(Explain(e));
        };
        web.ProcessFailed += (_, e) =>
        {
            if (e.ProcessFailedKind is CoreWebView2ProcessFailedKind.RenderProcessExited) Failed?.Invoke("The page stopped working. Connect again.");
            if (e.ProcessFailedKind is CoreWebView2ProcessFailedKind.BrowserProcessExited) Failed?.Invoke(Restart);
        };
    }

    public void Open(Uri server)
    {
        _server = server;
        _badCertificate = false;
        try { View.CoreWebView2.Navigate(server.AbsoluteUri); }
        catch (InvalidOperationException) { Failed?.Invoke(Restart); } // its browser process is gone
    }

    /// <summary>Ends the page, and with it any call. Logins stay, so coming back needs no new code.</summary>
    public void Close()
    {
        _server = null;
        View.CoreWebView2.Navigate(Blank);
    }

    public void Dispose() => View.Dispose();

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
