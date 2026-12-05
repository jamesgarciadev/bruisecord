using Brucecord.Application.Guilds;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace Brucecord.Api.Controllers;

[ApiController]
public class InvitesController(InviteService invites) : BrucecordControllerBase
{
    // GET /api/invites/{code} — preview (guild name, icon, member count); anonymous so invite links work pre-login
    [HttpGet("api/invites/{code}")]
    [AllowAnonymous]
    public Task<IActionResult> Preview(string code, CancellationToken ct) => AttemptAsync(async () =>
        Ok(await invites.PreviewAsync(code, ct)));

    // POST /api/invites/{code}/accept — join (§6.2)
    [HttpPost("api/invites/{code}/accept")]
    [Authorize]
    public Task<IActionResult> Accept(string code, CancellationToken ct) => AttemptAsync(async () =>
        Ok(await invites.AcceptAsync(CurrentUserId, code, ct)));
}
