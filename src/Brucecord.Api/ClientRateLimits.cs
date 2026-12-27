using System.Net;
using System.Net.Sockets;
using System.Threading.RateLimiting;
using Microsoft.AspNetCore.HttpOverrides;

namespace Brucecord.Api;

/// <summary>Auth rate limits per client address (bible §6.1), and how that address is determined.</summary>
public static class ClientRateLimits
{
    public const string Login = "auth-login";
    public const string Register = "auth-register";

    public static IServiceCollection AddClientRateLimits(this IServiceCollection services, IConfiguration config)
    {
        // Browsers reach the API through our own proxy, so the connection's address is the proxy's.
        // X-Forwarded-For is believed only as far as it was written by a trusted proxy: this machine
        // (the framework default), plus any network listed here. Anything a client puts in the
        // header itself sits to the left of its real address and is never reached.
        services.Configure<ForwardedHeadersOptions>(o =>
        {
            o.ForwardedHeaders = ForwardedHeaders.XForwardedFor;
            o.ForwardLimit = 2; // Tailscale Serve -> Vite is the longest chain
            foreach (var network in config.GetSection("ReverseProxy:TrustedNetworks").Get<string[]>() ?? [])
                o.KnownIPNetworks.Add(System.Net.IPNetwork.Parse(network));
        });

        return services.AddRateLimiter(o =>
        {
            o.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
            o.AddPolicy(Login, ctx => PerClient(ctx, 5, TimeSpan.FromMinutes(1)));
            o.AddPolicy(Register, ctx => PerClient(ctx, 3, TimeSpan.FromHours(1)));
        });
    }

    private static RateLimitPartition<string> PerClient(HttpContext ctx, int permits, TimeSpan window) =>
        RateLimitPartition.GetFixedWindowLimiter(ClientKey(ctx.Connection.RemoteIpAddress), _ =>
            new FixedWindowRateLimiterOptions { PermitLimit = permits, Window = window, QueueLimit = 0 });

    /// <summary>IPv4: the address. IPv6: its /64, because one home or server is handed a whole /64.</summary>
    private static string ClientKey(IPAddress? ip)
    {
        if (ip is null) return "unknown";
        if (ip.IsIPv4MappedToIPv6) ip = ip.MapToIPv4();
        return ip.AddressFamily == AddressFamily.InterNetworkV6
            ? Convert.ToHexString(ip.GetAddressBytes(), 0, 8)
            : ip.ToString();
    }
}
