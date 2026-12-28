using Brucecord.Desktop;

namespace Brucecord.Desktop.Tests;

public class OnlyOneTests
{
    [Fact]
    public void Starting_it_again_opens_the_first_one()
    {
        var name = "Mist-test-" + Guid.NewGuid();
        using var asked = new SemaphoreSlim(0);
        using (var first = new OnlyOne(name))
        {
            Assert.True(first.First);
            first.WhenAsked(() => asked.Release(), () => { });
            Assert.False(asked.Wait(200));
            for (var i = 0; i < 2; i++)
            {
                using var second = new OnlyOne(name);
                Assert.False(second.First);
                Assert.True(asked.Wait(2000));
            }
        }
        using var later = new OnlyOne(name);
        Assert.True(later.First);
    }

    [Fact]
    public async Task The_installer_waits_until_it_is_gone_or_the_user_wants_to_stay()
    {
        var name = "Mist-test-" + Guid.NewGuid();
        bool Ask(int seconds = 10) => OnlyOne.AskToQuit(name, TimeSpan.FromSeconds(seconds));
        Assert.True(Ask()); // none runs
        var running = new OnlyOne(name);
        Assert.False(Ask(1)); // it doesn't answer
        var stays = true;
        var opened = false;
        running.WhenAsked(() => opened = true, () =>
        {
            if (stays) running.Stay();
            else _ = Task.Delay(700).ContinueWith(_ => running.Dispose());
        });
        await Task.Delay(300); // the question from before is answered now; that must not count for the next one
        Assert.False(Ask());
        stays = false;
        var clock = System.Diagnostics.Stopwatch.StartNew();
        Assert.True(Ask());
        Assert.InRange(clock.ElapsedMilliseconds, 600, 5000);
        Assert.False(opened);
    }

    [Fact]
    public void Starting_with_Windows_is_off_until_turned_on()
    {
        var path = @"Software\Mist-test-" + Guid.NewGuid();
        try
        {
            var start = new StartWithWindows(path);
            Assert.False(start.On);
            start.On = true;
            Assert.True(start.On);
            using (var key = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(path)) Assert.Equal($"\"{Environment.ProcessPath}\"", key!.GetValue("Mist"));
            start.On = false;
            Assert.False(start.On);
        }
        finally { Microsoft.Win32.Registry.CurrentUser.DeleteSubKeyTree(path, false); }
    }
}
