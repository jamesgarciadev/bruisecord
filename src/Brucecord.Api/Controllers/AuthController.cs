using System.Security.Claims;
using Brucecord.Application.Auth;
using Brucecord.Application.Common;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;

namespace Brucecord.Api.Controllers;

/// <summary>Auth routes per bible §9. Refresh token lives in an httpOnly; Secure; SameSite=Strict cookie (§6.1).</summary>
[ApiController]
[Route("api/auth")]
public class AuthController(AuthService auth, IAccessTokenProvider tokens) : ControllerBase
{
    private const string RefreshCookie = "bruisecord.refresh";

    [HttpPost("register")]
    [EnableRateLimiting(ClientRateLimits.Register)]   // 3/hour/IP (§6.1)
    [AllowAnonymous]
    public async Task<IActionResult> Register([FromBody] RegisterRequest req, CancellationToken ct)
        => await AuthenticateAsync(req is null ? throw new AuthException(400, "Body required.") : req, ct);

    [HttpPost("login")]
    [EnableRateLimiting(ClientRateLimits.Login)] // 5/min/IP (§6.1)
    [AllowAnonymous]
    public async Task<IActionResult> Login([FromBody] LoginRequest req, CancellationToken ct)
    {
        try
        {
            var result = await auth.LoginAsync(req, ct);
            return Ok(await BuildResponseAsync(result));
        }
        catch (AuthException ex) { return Problem(statusCode: ex.StatusCode, detail: ex.Message); }
    }

    [HttpPost("refresh")]
    [AllowAnonymous]
    public async Task<IActionResult> Refresh(CancellationToken ct)
    {
        try
        {
            var raw = Request.Cookies[RefreshCookie]
                      ?? throw new AuthException(401, "No refresh token cookie.");
            var result = await auth.RefreshAsync(raw, ct);
            return Ok(await BuildResponseAsync(result));
        }
        catch (AuthException ex) { return Problem(statusCode: ex.StatusCode, detail: ex.Message); }
    }

    [HttpPost("logout")]
    [Authorize]
    public async Task<IActionResult> Logout(CancellationToken ct)
    {
        var raw = Request.Cookies[RefreshCookie];
        if (raw is not null) await auth.LogoutAsync(raw, ct);
        Response.Cookies.Delete(RefreshCookie, new CookieOptions { Path = "/api/auth" });
        return NoContent();
    }

    [HttpGet("username-available")]
    [AllowAnonymous]
    public async Task<IActionResult> UsernameAvailable([FromQuery(Name = "u")] string? u, CancellationToken ct)
        => Ok(new { available = await auth.UsernameAvailableAsync(u ?? "", ct) });

    // --- helpers ---

    private async Task<IActionResult> AuthenticateAsync(RegisterRequest req, CancellationToken ct)
    {
        try
        {
            var result = await auth.RegisterAsync(req, ct);
            return Ok(await BuildResponseAsync(result));   // §6.1: register → auto-login
        }
        catch (AuthException ex) { return Problem(statusCode: ex.StatusCode, detail: ex.Message); }
        catch (AppException ex) { return Problem(statusCode: ex.StatusCode, detail: ex.Message); }
    }

    /// <summary>Change password (current password required, project standard enforced).
    /// Every other device's session family is revoked; this device stays signed in via its cookie family.</summary>
    [HttpPost("change-password")]
    [Authorize]
    public async Task<IActionResult> ChangePassword([FromBody] ChangePasswordRequest? req, CancellationToken ct)
    {
        try
        {
            var userId = Guid.Parse(User.FindFirstValue(ClaimTypes.NameIdentifier)
                ?? User.FindFirstValue("sub")
                ?? throw new AuthException(401, "Unauthorized"));
            Request.Cookies.TryGetValue(RefreshCookie, out var presented);
            await auth.ChangePasswordAsync(userId,
                req ?? throw new AuthException(400, "Body required."), presented, ct);
            return NoContent();
        }
        catch (AuthException ex) { return Problem(statusCode: ex.StatusCode, detail: ex.Message); }
    }

    private async Task<object> BuildResponseAsync(AuthResult result)
    {
        Response.Cookies.Append(RefreshCookie, result.Tokens.RefreshToken, new CookieOptions
        {
            HttpOnly = true,
            Secure = true, // not Request.IsHttps: behind Caddy the API itself only sees plain HTTP
            SameSite = SameSiteMode.Strict,
            Path = "/api/auth",
            MaxAge = TimeSpan.FromDays(30),
        });
        return new { user = result.User, accessToken = result.Tokens.AccessToken, expiresAt = result.Tokens.ExpiresAt };
    }
}
