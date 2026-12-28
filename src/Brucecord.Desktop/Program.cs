namespace Brucecord.Desktop;

internal static class Program
{
    [STAThread]
    private static void Main()
    {
        using var only = new OnlyOne("Mist");
        if (!only.First) return;
        ApplicationConfiguration.Initialize();
        using var window = new MistWindow(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Mist"));
        using var tray = new Tray(window);
        _ = window.Handle; // so that it can be reached from the other thread
        only.WhenAsked(() => window.BeginInvoke(window.Open));
        Application.Run(window);
    }
}
