using System.Diagnostics;

namespace Brucecord.Desktop;

internal static class Program
{
    private const string Name = "Mist";
    /// <summary>Only this stops the installer (installer/Mist.iss). A damaged Mist fails with other codes, and has to stay repairable.</summary>
    private const int StillRunning = 20;

    [STAThread]
    private static int Main(string[] args)
    {
        if (args is ["--quit"]) return Quit() ? 0 : StillRunning;
        using var only = new OnlyOne(Name);
        if (!only.First) return 0;
        ApplicationConfiguration.Initialize();
        using var window = new MistWindow(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Mist"),
            link => Process.Start(new ProcessStartInfo(link.AbsoluteUri) { UseShellExecute = true })?.Dispose());
        using var tray = new Tray(window);
        _ = window.Handle; // so that it can be reached from the other thread
        only.WhenAsked(() => window.BeginInvoke(window.Open), () => window.BeginInvoke(() =>
        {
            if (window.InCall) window.Open(); // so that the question is seen
            if (!window.Quit()) only.Stay();
        }));
        Application.Run(window);
        return 0;
    }

    /// <summary>For the installer, before it replaces or removes the program.</summary>
    private static bool Quit()
    {
        if (!OnlyOne.AskToQuit(Name, TimeSpan.FromMinutes(2))) return false;
        using var self = Process.GetCurrentProcess();
        foreach (var other in Process.GetProcessesByName(self.ProcessName))
        {
            using (other)
            {
                // It has said goodbye; its files are free only once it is gone.
                if (other.Id != self.Id && other.SessionId == self.SessionId && !other.WaitForExit(10_000)) return false;
            }
        }
        return true;
    }
}
