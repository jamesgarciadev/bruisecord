using System.Diagnostics.CodeAnalysis;

namespace Brucecord.Desktop;

/// <summary>What the page may do (docs/phase5-clients-design.md). It comes from a server, so it is never trusted.</summary>
public static class PageRules
{
    /// <summary>What someone typed, as the address of a server. "https://" may be left out; a path is ignored.</summary>
    public static bool TryReadServer(string? typed, [NotNullWhen(true)] out Uri? server)
    {
        server = null;
        var text = (typed ?? "").Trim();
        if (!text.Contains("://")) text = "https://" + text;
        if (!Uri.TryCreate(text, UriKind.Absolute, out var uri)) return false;
        if (uri.Scheme != Uri.UriSchemeHttps || uri.Host.Length == 0 || uri.UserInfo.Length > 0) return false;
        server = new Uri(uri.GetLeftPart(UriPartial.Authority) + "/");
        return true;
    }

    /// <summary>The same scheme, host and port. A neighbour such as another port or subdomain is somewhere else.</summary>
    public static bool IsServer(Uri? server, string? address) =>
        server is not null
        && Uri.TryCreate(address, UriKind.Absolute, out var uri)
        && uri.Scheme == Uri.UriSchemeHttps
        && uri.Port == server.Port
        && uri.UserInfo.Length == 0
        && string.Equals(uri.IdnHost, server.IdnHost, StringComparison.OrdinalIgnoreCase);

    /// <summary>For the normal browser. Anything but a web address could start a program.</summary>
    public static bool TryReadOutside(string? address, [NotNullWhen(true)] out Uri? link) =>
        Uri.TryCreate(address, UriKind.Absolute, out link) && (link.Scheme == Uri.UriSchemeHttps || link.Scheme == Uri.UriSchemeHttp);
}
