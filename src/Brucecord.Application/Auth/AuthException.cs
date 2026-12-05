namespace Brucecord.Application.Auth;

/// <summary>Carries an HTTP status; the API layer renders it as RFC 7807 Problem Details (bible §9).</summary>
public class AuthException(int statusCode, string message) : Exception(message)
{
    public int StatusCode { get; } = statusCode;
}
