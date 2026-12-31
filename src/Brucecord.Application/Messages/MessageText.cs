using System.Globalization;
using System.Text;

namespace Brucecord.Application.Messages;

public static class MessageText
{
    public const int MaxLength = 2000;

    /// <summary>
    /// Without control characters and invisible direction marks, which can make text look like something else.
    /// Null if nothing visible is left.
    /// </summary>
    public static string? Clean(string? raw)
    {
        var text = new StringBuilder();
        foreach (var c in (raw ?? "").Replace("\r\n", "\n").Replace('\r', '\n'))
            if (c is '\n' or '\t' || (!char.IsControl(c) && !IsDirectionMark(c)))
                text.Append(c);
        var clean = text.ToString().Trim();
        return clean.Any(c => !char.IsWhiteSpace(c) && char.GetUnicodeCategory(c) != UnicodeCategory.Format) ? clean : null;
    }

    private static bool IsDirectionMark(char c) => c is '\u061C' or '\u200E' or '\u200F' or (>= '\u202A' and <= '\u202E') or (>= '\u2066' and <= '\u2069');
}
