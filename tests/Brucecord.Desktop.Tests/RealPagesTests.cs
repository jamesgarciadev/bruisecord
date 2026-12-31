using System.Diagnostics;
using System.Text.Json;
using System.Text.RegularExpressions;
using Brucecord.Desktop;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Brucecord.Desktop.Tests;

/// <summary>
/// Skipped unless MIST_TEST_COPY=1. It needs the test copy with an EMPTY database, and opens windows, so ask the user of
/// the PC first.
/// </summary>
public sealed class TestCopyFactAttribute : FactAttribute
{
    public TestCopyFactAttribute()
    {
        if (!OpensWindows.TestCopy) Skip = "Needs `bash deploy/test-env.sh up <commit>` and MIST_TEST_COPY=1.";
    }
}

/// <summary>
/// The whole app on the real pages: first-time setup, a call, reloading, and starting it again. Only against the test copy,
/// never a live server: a setup code there would take it over. Off the screen, muted, with a made-up microphone.
/// </summary>
public class RealPagesTests(Xunit.Abstractions.ITestOutputHelper output)
{
    private const string Server = "https://mist-test.localhost:15443"; // fixed on purpose
    private static readonly CoreWebView2EnvironmentOptions Options = // the test copy makes its own certificate
        new("--mute-audio --use-fake-device-for-media-stream --ignore-certificate-errors");

    private static MistWindow Window(string folder, Func<Keys, bool>? isDown = null) => new(folder, _ => { }, Options, isDown)
    {
        StartPosition = FormStartPosition.Manual, Location = new(-30000, -30000), ShowInTaskbar = false, Confirm = _ => true, Inform = _ => { },
    };

    /// <summary>Printed only here and kept in memory.</summary>
    private static string SetupCode()
    {
        using var docker = Process.Start(new ProcessStartInfo("docker", "exec bruisecord-test-api-1 dotnet Brucecord.Api.dll setup-code")
        { RedirectStandardOutput = true, RedirectStandardError = true, UseShellExecute = false, CreateNoWindow = true })!;
        var match = Regex.Match(docker.StandardOutput.ReadToEnd(), "[A-Z2-9]{4}(-[A-Z2-9]{4}){3}");
        Assert.True(match.Success, "no setup code");
        return match.Value;
    }

    private static async Task Sees(WebView2 page, string what, string condition)
    {
        for (var i = 0; i < 150; i++)
        {
            if (page.Visible && await MistBrowserTests.Js(page, condition) == "true") return;
            await Task.Delay(100);
        }
        var text = await MistBrowserTests.Js(page, "location.pathname + ' ' + document.body.innerText.slice(0, 400).replaceAll('\\n', ' | ')");
        Assert.Fail($"{what}, visible: {page.Visible}, at {Regex.Replace(text, @"\b\d{6}\b", "<code>")}");
    }

    private static string Quote(string text) => JsonSerializer.Serialize(text);
    private static string Says(string text) => $"document.body.innerText.includes({Quote(text)})";
    private static Task Type(WebView2 page, string selector, string text) => MistBrowserTests.Js(page,
        $"void ((e) => {{ e.value = {Quote(text)}; e.dispatchEvent(new Event('input')) }})(document.querySelector({Quote(selector)}))");
    private static async Task Click(WebView2 page, string selector, string? text = null)
    {
        var element = $"[...document.querySelectorAll({Quote(selector)})].find((e) => !e.disabled && ({(text is null ? "true" : $"e.textContent.trim() === {Quote(text)}")}))";
        await Sees(page, $"nothing to click: {selector} {text}", $"!!{element}");
        await MistBrowserTests.Js(page, $"void {element}.click()");
    }

    /// <summary>
    /// Listens to the track that is being sent, and keeps when it last had sound, on the audio clock. The browser's own
    /// statistics are no use for this: their level fades for half a second after the sound has stopped.
    /// </summary>
    private static Task Listen(WebView2 page) => MistBrowserTests.Js(page, """
        void (() => {
          const track = window.sent.map((s) => s.track).filter((t) => t?.kind === 'audio' && t.readyState === 'live').at(-1)
          const ctx = (window.probe ??= new AudioContext())
          window.ear?.disconnect()
          window.source = ctx.createMediaStreamSource(new MediaStream([track]))
          window.ear = ctx.createScriptProcessor(512, 1, 1)
          window.lastSound = -1000
          window.ear.onaudioprocess = (e) => { if (e.inputBuffer.getChannelData(0).some((v) => Math.abs(v) > 0.001)) window.lastSound = e.playbackTime }
          window.source.connect(window.ear)
          window.ear.connect(ctx.destination)
        })()
        """);

    /// <summary>For how long sound went out, in milliseconds from now; -1 if none did.</summary>
    private static async Task<long> HeardFor(WebView2 page, int watchMs)
    {
        var clock = Stopwatch.StartNew();
        await Task.Delay(watchMs);
        var quietFor = double.Parse(await MistBrowserTests.Js(page, "(window.probe.currentTime - window.lastSound) * 1000"), System.Globalization.CultureInfo.InvariantCulture);
        return Math.Max(-1, clock.ElapsedMilliseconds - (long)quietFor);
    }

    private static async Task PushToTalk(MistWindow window, WebView2 page, Action<bool> hold)
    {
        await Listen(page);
        Assert.True(await HeardFor(page, 3000) > 1500, "the made-up microphone isn't heard, so this can't tell anything");

        await Click(page, "button[title='User settings']");
        await Click(page, "button", "Choose a key"); // settings open on Voice & Video
        for (var i = 0; i < 50 && window.OwnedForms.Length == 0; i++) await Task.Delay(50);
        var ask = (KeyWindow)window.OwnedForms.Single();
        var press = Message.Create(ask.Handle, 0x100, (int)Keys.F24, 0);
        ask.PreFilterMessage(ref press);
        MistBrowserTests.Below(ask).OfType<Button>().Single(b => b.Text == "Use this key").PerformClick();
        await Sees(page, "the key in settings", Says("hold F24 to talk"));
        await Click(page, "button[title='Close settings (Esc)']");
        await Task.Delay(1500); // the microphone starts again, silent
        await Listen(page);

        var report = new List<string>();
        foreach (var state in new[] { "shown", "minimised", "hidden" })
        {
            // Hidden is the worst case: the browser then slows the page's timers down, more so after five minutes.
            var hidden = state == "hidden";
            window.WindowState = state == "minimised" ? FormWindowState.Minimized : FormWindowState.Normal;
            page.Visible = !hidden;
            await Task.Delay(500);
            var said = await MistBrowserTests.Js(page, "document.hidden");
            if (hidden) Assert.Equal("true", said);
            if (hidden && double.TryParse(Environment.GetEnvironmentVariable("MIST_HIDDEN_MINUTES"), out var minutes)) await Task.Delay(TimeSpan.FromMinutes(minutes));

            Assert.Equal(-1, await HeardFor(page, 2500));
            hold(true);
            var during = await HeardFor(page, 4000);
            Assert.True(during > 3000, $"held for 4 s, heard for {during} ms, {state}");
            hold(false);
            var tail = await HeardFor(page, 2500);
            Assert.True(tail < 400, $"still heard {tail} ms after release, {state}");
            // The app says "held" once and then nothing more, as if it had hung.
            page.CoreWebView2.PostWebMessageAsJson("{\"type\":\"talk\",\"held\":true}");
            var alone = await HeardFor(page, 3000);
            Assert.True(alone is > 0 and < 1200, $"heard for {alone} ms after the last \"held\", {state}");
            report.Add($"{state} (page hidden: {said}): held {during} ms, after release {tail} ms, after the last \"held\" {alone} ms");
        }
        page.Visible = true;
        if (Environment.GetEnvironmentVariable("MIST_REPORT") is { Length: > 0 } file) File.WriteAllLines(file, report);
    }

    /// <summary>With the window closed: still heard, muted, heard again, and out of the call.</summary>
    private static async Task FromTheIcon(MistWindow window, WebView2 page, Action<bool> hold)
    {
        var notes = new List<string>();
        using var tray = new Tray(window, show: false) { Notify = notes.Add };
        void Pick(string item) => tray.Menu.Items.Cast<ToolStripItem>().Single(i => i.Text == item && i.Available).PerformClick();
        window.Close();
        Assert.False(window.Visible);
        Assert.Equal("Mist: in a call", tray.Text);
        hold(true);
        Assert.True(await HeardFor(page, 3000) > 2000, "not heard with the window closed");
        Pick("Mute");
        await Task.Delay(1000);
        Assert.Equal("Mist: in a call, muted", tray.Text);
        Assert.True(await HeardFor(page, 2500) < 0, "heard while muted, with the key held");
        Pick("Unmute");
        await Task.Delay(2000);
        Assert.Equal("Mist: in a call", tray.Text);
        await Listen(page);
        Assert.True(await HeardFor(page, 3000) > 2000, "not heard after unmuting");
        Pick("Leave call");
        await Task.Delay(4500);
        hold(false);
        Assert.Equal("Mist", tray.Text);
        Assert.Empty(notes);
        window.Open();
        await Sees(page, "out of the call, still signed in", $"{Says("App check")} && !{Says("Voice Connected")}");
    }

    [TestCopyFact]
    public async Task Set_up_a_server_in_the_app_join_a_call_and_start_the_app_again()
    {
        var folder = Directory.CreateTempSubdirectory("mist-real-").FullName;
        try
        {
            await MistBrowserTests.OnUi(async () =>
            {
                var held = false;
                using var window = Window(folder, _ => held);
                window.FormClosed += (_, e) => output.WriteLine($"{DateTime.Now:T} something closed the window: {e.CloseReason}");
                window.Show();
                var all = MistBrowserTests.Below(window).ToList();
                var (go, page) = (all.OfType<Button>().Single(), all.OfType<WebView2>().Single());
                for (var i = 0; i < 200 && !go.Enabled; i++) await Task.Delay(50);
                // Lets the test measure the sound that is really sent.
                await page.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(
                    "{ const P = RTCPeerConnection.prototype, real = P.addTransceiver; P.addTransceiver = function (...a) { const t = real.apply(this, a); (window.sent ??= []).push(t.sender); return t } }");
                all.OfType<TextBox>().Single().Text = Server;
                go.PerformClick();

                await Sees(page, "asked for the setup code", Says("Set up Mist"));
                Assert.Equal("Mist on Windows", await MistBrowserTests.Js(page, "document.querySelector('input[name=device]').value"));
                await Type(page, "input[name=code]", SetupCode());
                await Click(page, "button[type=submit]");
                await Click(page, "a", "Create an account");
                await Sees(page, "sign-up page", "location.pathname === '/register'");
                await Type(page, "input[type=email]", "olga@example.com");
                await Type(page, "input[autocomplete=username]", "olga");
                await Type(page, "input[type=password]", Guid.NewGuid() + "aA1!");
                await Type(page, "input[type=date]", "1990-01-01");
                await MistBrowserTests.Js(page, "void document.querySelector('input[type=checkbox]').click()");
                await Click(page, "button[type=submit]");
                await Sees(page, "signed in", Says("No friends yet"));

                await Click(page, "button[title='User settings']");
                await Click(page, "nav button", "People & devices");
                await Sees(page, "listed as a Windows device", $"/Mist on Windows · this device\\s+windows ·/.test(document.querySelector('[data-account=olga]')?.innerText)");
                await Click(page, "button[title='Close settings (Esc)']");

                await Click(page, "button[title='Add a server']");
                await Type(page, "input[placeholder='Server name']", "App check");
                await Click(page, "button", "Create");
                await Sees(page, "in the new server", "location.pathname.startsWith('/guild/')");
                var channel = "[...document.querySelectorAll('button')].find((e) => e.textContent.includes('🔊') && e.textContent.includes('General'))";
                await Sees(page, "its voice channel, without reloading", $"!!{channel}");
                await MistBrowserTests.Js(page, $"void {channel}.click()");
                await Sees(page, "in a call", Says("Voice Connected"));

                await PushToTalk(window, page, down => held = down);
                await FromTheIcon(window, page, down => held = down);

                ((ToolStripMenuItem)window.MainMenuStrip!.Items[0]).DropDownItems.Cast<ToolStripItem>().Single(i => i.Text == "Reload…").PerformClick();
                await Task.Delay(1500);
                await Sees(page, "still signed in after reloading", $"location.pathname.startsWith('/guild/') && {Says("App check")} && !{Says("Voice Connected")}");
            }, seconds: 900);

            await MistBrowserTests.OnUi(async () =>
            {
                using var window = Window(folder);
                window.Show();
                var page = MistBrowserTests.Below(window).OfType<WebView2>().Single();
                for (var i = 0; i < 200 && !page.Visible; i++) await Task.Delay(50);
                await Sees(page, "straight in, without an address or a code", $"location.pathname === '/' && {Says("App check")}");
            });
        }
        finally
        {
            for (var i = 0; i < 40 && Directory.Exists(folder); i++)
            {
                try { Directory.Delete(folder, true); }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException) { await Task.Delay(250); }
            }
        }
    }
}
