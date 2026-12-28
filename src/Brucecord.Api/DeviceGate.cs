using Brucecord.Application.Pairing;
using Microsoft.Extensions.Options;

namespace Brucecord.Api;

/// <summary>In front of all of /api and /hubs: finds the device, and refuses unknown ones if Pairing:Required is on.</summary>
public class DeviceGate(RequestDelegate next, IOptions<PairingOptions> options)
{
    /// <summary>With this prefix, browsers don't let a neighbouring address such as the voice one overwrite it.</summary>
    public const string CookieName = "__Host-bruisecord.device";
    private static readonly TimeSpan NoteUseEvery = TimeSpan.FromHours(1);

    /// <summary>Exact paths. The webhook has its own signature.</summary>
    private static readonly string[] Open = ["/api/pairing", "/api/webhooks/livekit"];

    public async Task InvokeAsync(HttpContext ctx, CurrentDevice current, IDeviceRepository devices)
    {
        var path = ctx.Request.Path;
        if (!path.StartsWithSegments("/api") && !path.StartsWithSegments("/hubs"))
        {
            await next(ctx);
            return;
        }
        var from = ctx.Connection.RemoteIpAddress;
        current.Address = (from is { IsIPv4MappedToIPv6: true } ? from.MapToIPv4() : from)?.ToString();
        if (ctx.Request.Cookies[CookieName] is { Length: > 0 } cookie)
        {
            current.Device = await devices.FindActiveAsync(PairingService.Hash(cookie), ctx.RequestAborted);
            if (current.Device is { } device && device.LastUsedAt < DateTime.UtcNow - NoteUseEvery)
            {
                device.LastUsedAt = DateTime.UtcNow;
                await devices.SaveAsync(ctx.RequestAborted);
                SetCookie(ctx.Response, cookie); // browsers forget a cookie after 400 days
            }
        }
        if (options.Value.Required && current.Device is null
            && !Open.Any(o => string.Equals(path.Value?.TrimEnd('/'), o, StringComparison.OrdinalIgnoreCase)))
        {
            await Results.Problem(statusCode: 403, detail: "This device needs a code from an admin of this server.",
                extensions: new Dictionary<string, object?> { ["code"] = "device_required" }).ExecuteAsync(ctx);
            return;
        }
        await next(ctx);
    }

    /// <summary>Always Secure: behind Caddy the API itself only sees plain HTTP.</summary>
    public static void SetCookie(HttpResponse response, string cookie) => response.Cookies.Append(CookieName, cookie, new CookieOptions
    {
        HttpOnly = true,
        Secure = true,
        SameSite = SameSiteMode.Strict,
        Path = "/",
        MaxAge = TimeSpan.FromDays(400),
    });
}
