using System.Text;
using Brucecord.Application.Auth;

namespace Brucecord.Api;

/// <summary>`Brucecord.Api reset-password name`: asks for the new password twice, without showing it.</summary>
public static class ResetPassword
{
    /// <param name="readKey">Null if nobody is typing, for example without a terminal.</param>
    /// <returns>The exit code.</returns>
    public static async Task<int> RunAsync(AuthService auth, string[] args, Action<string> say, Func<ConsoleKeyInfo>? readKey)
    {
        if (args is not [var name])
        {
            say("Use: reset-password <username>. Don't put the password there; you are asked for it.");
            return 1;
        }
        if (readKey is null)
        {
            say("This has to be typed in a terminal, so that the password isn't saved anywhere.");
            return 1;
        }
        try
        {
            var user = await auth.FindForResetAsync(name);
            say($"New password for {user.Username} (you won't see what you type), then Enter:");
            var password = Read(readKey);
            say("The same again:");
            if (Read(readKey) != password)
            {
                say("Those weren't the same. Nothing was changed.");
                return 1;
            }
            var disabled = await auth.ResetPasswordAsync(user.Username, password);
            say($"Done. {user.Username} is logged out everywhere and can log in with the new password. Devices stay connected.");
            if (disabled) say("This account is disabled and stays that way, so it can't log in until the Owner enables it.");
            return 0;
        }
        catch (AuthException e)
        {
            say($"{e.Message} Nothing was changed.");
            return 1;
        }
    }

    private static string Read(Func<ConsoleKeyInfo> readKey)
    {
        var typed = new StringBuilder();
        while (true)
        {
            var key = readKey();
            if (key.Key == ConsoleKey.Enter) return typed.ToString();
            if (key.Key == ConsoleKey.Backspace) typed.Length = Math.Max(0, typed.Length - 1);
            else if (!char.IsControl(key.KeyChar)) typed.Append(key.KeyChar);
        }
    }
}
