using Brucecord.Application.Guilds;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace Brucecord.Api.Controllers;

[ApiController]
[Authorize]
public class ChannelsController(ChannelService channels) : BrucecordControllerBase
{
    // PATCH /api/channels/{id} — rename / move / settings (Admin+)
    [HttpPatch("api/channels/{channelId:guid}")]
    public Task<IActionResult> Update(Guid channelId, [FromBody] UpdateChannelRequest req, CancellationToken ct) =>
        AttemptAsync(async () => Ok(await channels.UpdateAsync(CurrentUserId, channelId, req, ct)));

    // DELETE /api/channels/{id} — Admin+
    [HttpDelete("api/channels/{channelId:guid}")]
    public Task<IActionResult> Delete(Guid channelId, CancellationToken ct) =>
        AttemptAsync(async () => { await channels.DeleteAsync(CurrentUserId, channelId, ct); return NoContent(); });
}
