using Brucecord.Application.Voice;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace Brucecord.Api.Controllers;

/// <summary>Shared Lock In (docs/shared-lock-in-design.md): who is in which group. Volumes are never sent here.</summary>
[ApiController]
[Authorize]
[Route("api/channels/{channelId:guid}/lock-in")]
public class LockInController(LockInService lockIn) : BrucecordControllerBase
{
    [HttpPost]
    public Task<IActionResult> Start(Guid channelId, [FromBody] LockInPickRequest req, CancellationToken ct) =>
        AttemptAsync(async () => Ok(await lockIn.StartAsync(CurrentUserId, channelId, req.UserIds, ct)));

    [HttpPost("{groupId:guid}/invites")]
    public Task<IActionResult> Invite(Guid channelId, Guid groupId, [FromBody] LockInPickRequest req, CancellationToken ct) =>
        AttemptAsync(async () => Ok(await lockIn.InviteAsync(CurrentUserId, channelId, groupId, req.UserIds, ct)));

    [HttpPost("{groupId:guid}/join")]
    public Task<IActionResult> Join(Guid channelId, Guid groupId, CancellationToken ct) =>
        AttemptAsync(async () => { await lockIn.JoinAsync(CurrentUserId, channelId, groupId, ct); return NoContent(); });

    [HttpPost("{groupId:guid}/decline")]
    public Task<IActionResult> Decline(Guid channelId, Guid groupId) =>
        AttemptAsync(async () => { await lockIn.DeclineAsync(CurrentUserId, channelId, groupId); return NoContent(); });

    // Both also work for someone who is no longer in the channel or the server.
    [HttpDelete("{groupId:guid}/me")]
    public Task<IActionResult> Leave(Guid channelId, Guid groupId) =>
        AttemptAsync(async () => { await lockIn.LeaveAsync(CurrentUserId, channelId, groupId); return NoContent(); });

    [HttpDelete("{groupId:guid}/people/{userId:guid}")]
    public Task<IActionResult> Remove(Guid channelId, Guid groupId, Guid userId) =>
        AttemptAsync(async () => { await lockIn.RemoveAsync(CurrentUserId, channelId, groupId, userId); return NoContent(); });
}
