using Brucecord.Application.Auth;
using Brucecord.Application.Common;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace Brucecord.Api.Controllers;

/// <summary>Current-user account lifecycle (settings ▸ Account): disable (reversible) and delete (permanent).</summary>
[ApiController]
[Route("api/users")]
[Authorize]
public class UsersController(AccountService accounts) : BrucecordControllerBase
{
    /// <summary>Flags the account disabled and revokes all refresh-token sessions. Data is preserved.</summary>
    [HttpPost("@me/disable")]
    public Task<IActionResult> Disable(CancellationToken ct) =>
        AttemptAsync(async () =>
        {
            await accounts.DisableAsync(CurrentUserId, ct);
            return NoContent();
        });

    /// <summary>Updates profile fields (display name). Returns the refreshed public user.</summary>
    [HttpPatch("@me")]
    public Task<IActionResult> UpdateProfile([FromBody] UpdateProfileRequest? req, CancellationToken ct) =>
        AttemptAsync(async () => Ok(await accounts.UpdateProfileAsync(CurrentUserId,
            req ?? throw new AppException(400, "Body required."), ct)));

    /// <summary>Permanently deletes the account. Owned guilds transfer to the most senior member or are deleted.</summary>
    [HttpDelete("@me")]
    public Task<IActionResult> Delete(CancellationToken ct) =>
        AttemptAsync(async () =>
        {
            await accounts.DeleteAsync(CurrentUserId, ct);
            return NoContent();
        });
}
