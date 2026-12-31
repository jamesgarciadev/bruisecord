using Brucecord.Application.Guilds;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace Brucecord.Api.Controllers;

[ApiController]
[Route("api/friends")]
[Authorize]
public class FriendsController(GuildService guilds) : BrucecordControllerBase
{
    [HttpGet]
    public Task<IActionResult> List(CancellationToken ct) => AttemptAsync(async () => Ok(await guilds.ListFriendsAsync(CurrentUserId, ct)));
}
