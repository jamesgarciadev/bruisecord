using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Brucecord.Application.Common;

namespace Brucecord.Infrastructure.Voice;

/// <summary>
/// Signs LiveKit access tokens (HS256). Hand-rolled because the .NET LiveKit SDK refuses API secrets shorter
/// than 256 bits, which LiveKit's built-in dev credentials are.
/// </summary>
internal static class LiveKitJwt
{
    public static string Sign(LiveKitOptions options, string? identity, TimeSpan lifetime, object grants, string? metadata = null)
    {
        if (string.IsNullOrWhiteSpace(options.ApiKey) || string.IsNullOrWhiteSpace(options.ApiSecret))
            throw new AppException(500, "LiveKit is not configured (set LiveKit:ApiKey and LiveKit:ApiSecret).");

        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var claims = new Dictionary<string, object>
        {
            ["iss"] = options.ApiKey,
            ["nbf"] = now,
            ["exp"] = now + (long)lifetime.TotalSeconds,
            ["video"] = grants,
        };
        if (identity is not null) (claims["sub"], claims["name"]) = (identity, identity);
        if (metadata is not null) claims["metadata"] = metadata; // clients can't change it: that takes canUpdateOwnMetadata

        var unsigned = B64Url(JsonSerializer.SerializeToUtf8Bytes(new { alg = "HS256" })) + "."
                       + B64Url(JsonSerializer.SerializeToUtf8Bytes(claims));
        return unsigned + "." + B64Url(HMACSHA256.HashData(
            Encoding.UTF8.GetBytes(options.ApiSecret), Encoding.UTF8.GetBytes(unsigned)));
    }

    private static string B64Url(byte[] bytes) =>
        Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');
}
