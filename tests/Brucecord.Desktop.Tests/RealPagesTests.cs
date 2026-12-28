using System.Diagnostics;
using System.Text.Json;
using System.Text.RegularExpressions;
using Brucecord.Desktop;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Brucecord.Desktop.Tests;

/// <summary>Skipped unless MIST_TEST_COPY=1, because it needs the test copy with an EMPTY database.</summary>
public sealed class TestCopyFactAttribute : FactAttribute
{
    public TestCopyFactAttribute()
    {
        if (Environment.GetEnvironmentVariable("MIST_TEST_COPY") != "1") Skip = "Needs `bash deploy/test-env.sh up <commit>` and MIST_TEST_COPY=1.";
    }
}

/// <summary>
/// The whole app on the real pages: first-time setup, a call, reloading, and starting it again. Only against the test copy,
/// never a live server: a setup code there would take it over. Off the screen, muted, with a made-up microphone.
/// </summary>
public class RealPagesTests
{
    private const string Server = "https://mist-test.localhost:15443"; // fixed on purpose
    private static readonly CoreWebView2EnvironmentOptions Options = // the test copy makes its own certificate
        new("--mute-audio --use-fake-device-for-media-stream --ignore-certificate-errors");

    private static MistWindow Window(string folder, Func<Keys, bool>? isDown = null) => new(folder, Options, isDown)
    {
        StartPosition = FormStartPosition.Manual, Location = new(-30000, -30000), ShowInTaskbar = false, Confirm = _ => true,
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

    /// <summary>The energy of all sound sent so far. It only grows while the microphone is really heard.</summary>
    private static async Task<double> Sent(WebView2 page) => double.Parse(await MistBrowserTests.Js(page,
        "Promise.all((window.sent ?? []).filter((s) => s.track?.kind === 'audio').map(async (s) => [...(await s.getStats()).values()].find((r) => r.type === 'media-source')?.totalAudioEnergy ?? 0)).then((a) => a.reduce((x, y) => x + y, 0))"),
        System.Globalization.CultureInfo.InvariantCulture);

    /// <summary>For how long sound went out, in milliseconds from now; -1 if none did. Not timed by the page, whose timers are slow when hidden.</summary>
    private static async Task<long> HeardFor(WebView2 page, int watchMs)
    {
        var clock = Stopwatch.StartNew();
        var (before, last) = (await Sent(page), -1L);
        while (clock.ElapsedMilliseconds < watchMs)
        {
            await Task.Delay(40);
            var now = await Sent(page);
            if (now > before + 1e-7) last = clock.ElapsedMilliseconds;
            before = now;
        }
        return last;
    }

    private static async Task PushToTalk(MistWindow window, WebView2 page, Action<bool> hold)
    {
        Assert.True(await HeardFor(page, 3000) > 1500, "the made-up microphone isn't heard, so this can't tell anything");

        await Click(page, "button[title='User settings']");
        await Click(page, "nav button", "Voice & Video");
        await Click(page, "button", "Choose a key");
        for (var i = 0; i < 50 && window.OwnedForms.Length == 0; i++) await Task.Delay(50);
        var ask = (KeyWindow)window.OwnedForms.Single();
        var press = Message.Create(ask.Handle, 0x100, (int)Keys.F24, 0);
        ask.PreFilterMessage(ref press);
        MistBrowserTests.Below(ask).OfType<Button>().Single(b => b.Text == "Use this key").PerformClick();
        await Sees(page, "the key in settings", Says("hold F24 to talk"));
        await Click(page, "button[title='Close settings (Esc)']");
        await Task.Delay(1500); // the microphone starts again, silent

        var report = new List<string>();
        foreach (var hidden in new[] { false, true })
        {
            page.Visible = !hidden;
            await Task.Delay(500);
            Assert.Equal(hidden ? "true" : "false", await MistBrowserTests.Js(page, "document.hidden"));
            if (hidden && double.TryParse(Environment.GetEnvironmentVariable("MIST_HIDDEN_MINUTES"), out var minutes)) await Task.Delay(TimeSpan.FromMinutes(minutes));

            Assert.Equal(-1, await HeardFor(page, 2500));
            hold(true);
            var during = await HeardFor(page, 4000);
            Assert.True(during > 3000, $"held for 4 s, heard for {during} ms, hidden: {hidden}");
            hold(false);
            var tail = await HeardFor(page, 2500);
            Assert.True(tail < 700, $"still heard {tail} ms after release, hidden: {hidden}");
            // The app says "held" once and then nothing more, as if it had hung.
            page.CoreWebView2.PostWebMessageAsJson("{\"type\":\"talk\",\"held\":true}");
            var alone = await HeardFor(page, 4000);
            Assert.True(alone is > 0 and < 1400, $"heard for {alone} ms after the last \"held\", hidden: {hidden}");
            report.Add($"hidden {hidden}: held {during} ms, after release {tail} ms, after the last \"held\" {alone} ms");
        }
        page.Visible = true;
        if (Environment.GetEnvironmentVariable("MIST_REPORT") is { Length: > 0 } file) File.WriteAllLines(file, report);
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
                await Sees(page, "signed in", Says("No servers yet"));

                await Click(page, "button[title='User settings']");
                await Click(page, "nav button", "People & devices");
                await Sees(page, "listed as a Windows device", $"/Mist on Windows · this device\\s+windows ·/.test(document.querySelector('[data-account=olga]')?.innerText)");
                await Click(page, "button[title='Close settings (Esc)']");

                await Type(page, "input[placeholder='Server name']", "App check");
                await Click(page, "button", "Create");
                await Sees(page, "in the new server", "location.pathname.startsWith('/guild/')");
                var channel = "[...document.querySelectorAll('button')].find((e) => e.textContent.includes('🔊') && e.textContent.includes('General'))";
                await Sees(page, "its voice channel, without reloading", $"!!{channel}");
                await MistBrowserTests.Js(page, $"void {channel}.click()");
                await Sees(page, "in a call", Says("Voice Connected"));

                await PushToTalk(window, page, down => held = down);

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
