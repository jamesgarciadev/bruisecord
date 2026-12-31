namespace Brucecord.Application.Common;

/// <summary>HTTP-status-carrying domain error; API renders as RFC 7807 Problem Details (bible §9).</summary>
public class AppException(int statusCode, string message) : Exception(message)
{
    public int StatusCode { get; } = statusCode;
    /// <summary>With a 429: how many seconds to wait.</summary>
    public int? RetryAfter { get; init; }
}
