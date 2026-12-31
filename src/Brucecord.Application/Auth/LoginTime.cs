using System.Globalization;

namespace Brucecord.Application.Auth;

/// <summary>When a token was issued. The usual "iat" counts whole seconds, too coarse for logging in right after a reset.</summary>
public static class LoginTime
{
    public const string Claim = "issued";

    /// <summary>Rounded up, so a token never looks older than it is.</summary>
    public static string Now() => (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 1).ToString(CultureInfo.InvariantCulture);

    /// <summary>Tokens without it are from before this existed, so older than any reset.</summary>
    public static DateTime Read(string? value) =>
        long.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var ms) && ms < 253402300799999 ? DateTime.UnixEpoch.AddMilliseconds(ms) : DateTime.UnixEpoch;
}
