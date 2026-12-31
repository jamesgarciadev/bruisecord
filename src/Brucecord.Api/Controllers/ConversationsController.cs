using Brucecord.Application.Messages;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace Brucecord.Api.Controllers;

/// <summary>docs/messages-design.md, 2.4.</summary>
[ApiController]
[Route("api/conversations/{id:guid}")]
[Authorize]
public class ConversationsController(MessageService messages) : BrucecordControllerBase
{
    [HttpGet("messages")]
    public Task<IActionResult> Page(Guid id, [FromQuery] long? before) => AttemptAsync(async () => Ok(await messages.PageAsync(CurrentUserId, id, before)));

    [HttpGet("changes")]
    public Task<IActionResult> Changes(Guid id, [FromQuery] long since) => AttemptAsync(async () => Ok(await messages.ChangesAsync(CurrentUserId, id, since)));

    [HttpPost("messages")]
    public Task<IActionResult> Send(Guid id, [FromBody] SendMessageRequest req) => AttemptAsync(async () => Ok(await messages.SendAsync(CurrentUserId, id, req)));

    [HttpPatch("messages/{messageId:guid}")]
    public Task<IActionResult> Edit(Guid id, Guid messageId, [FromBody] EditMessageRequest req) =>
        AttemptAsync(async () => Ok(await messages.EditAsync(CurrentUserId, id, messageId, req)));

    [HttpDelete("messages/{messageId:guid}")]
    public Task<IActionResult> Delete(Guid id, Guid messageId) =>
        AttemptAsync(async () => { await messages.DeleteAsync(CurrentUserId, id, messageId); return NoContent(); });
}
