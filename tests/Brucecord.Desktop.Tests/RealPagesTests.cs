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

    private static MistWindow Window(string folder) => new(folder, Options)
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

    [TestCopyFact]
    public async Task Set_up_a_server_in_the_app_join_a_call_and_start_the_app_again()
    {
        var folder = Directory.CreateTempSubdirectory("mist-real-").FullName;
        try
        {
            await MistBrowserTests.OnUi(async () =>
            {
                using var window = Window(folder);
                window.Show();
                var all = MistBrowserTests.Below(window).ToList();
                var (go, page) = (all.OfType<Button>().Single(), all.OfType<WebView2>().Single());
                for (var i = 0; i < 200 && !go.Enabled; i++) await Task.Delay(50);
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

                ((ToolStripMenuItem)window.MainMenuStrip!.Items[0]).DropDownItems[0].PerformClick(); // Reload
                await Task.Delay(1500);
                await Sees(page, "still signed in after reloading", $"location.pathname.startsWith('/guild/') && {Says("App check")} && !{Says("Voice Connected")}");
            });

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
