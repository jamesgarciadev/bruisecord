using System.Security.Claims;
using Brucecord.Application.Common;
using Microsoft.AspNetCore.Mvc;

namespace Brucecord.Api.Controllers;

/// <summary>Shared helpers: current user id (JWT sub) and RFC 7807 error mapping (§9).</summary>
public abstract class BrucecordControllerBase : ControllerBase
{
    protected Guid CurrentUserId =>
        Guid.Parse(User.FindFirstValue(ClaimTypes.NameIdentifier)
            ?? User.FindFirstValue("sub")
            ?? throw new AppException(401, "Unauthorized"));

    /// <summary>Runs an action, translating AppException/AuthException into ProblemDetails.</summary>
    protected async Task<IActionResult> AttemptAsync(Func<Task<IActionResult>> action)
    {
        try { return await action(); }
        catch (AppException ex)
        {
            if (ex.RetryAfter is { } seconds) Response.Headers.RetryAfter = seconds.ToString();
            return Problem(statusCode: ex.StatusCode, detail: ex.Message);
        }
    }
}
