using Microsoft.Win32;

namespace Brucecord.Desktop;

/// <summary>Off unless the user turns it on. The uninstaller removes it (installer/Mist.iss).</summary>
/// <param name="path">For tests.</param>
public class StartWithWindows(string path = @"Software\Microsoft\Windows\CurrentVersion\Run")
{
    private const string Name = "Mist";

    public bool On
    {
        get
        {
            using var key = Registry.CurrentUser.OpenSubKey(path);
            return key?.GetValue(Name) is string;
        }
        set
        {
            using var key = Registry.CurrentUser.CreateSubKey(path);
            if (value) key.SetValue(Name, $"\"{Environment.ProcessPath}\"");
            else key.DeleteValue(Name, false);
        }
    }
}
