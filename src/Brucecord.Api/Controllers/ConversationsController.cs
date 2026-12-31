using Brucecord.Application.Messages;
using Brucecord.Application.Voice;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace Brucecord.Api.Controllers;

/// <summary>docs/messages-design.md, 2.4.</summary>
[ApiController]
[Route("api/conversations")]
[Authorize]
public class ConversationsController(MessageService messages, ConversationService conversations, CallService calls) : BrucecordControllerBase
{
    /// <summary>Private ones and groups. Those of channels come with the server.</summary>
    [HttpGet]
    public Task<IActionResult> List() => AttemptAsync(async () => Ok(await conversations.ListAsync(CurrentUserId)));

    [HttpGet("{id:guid}")]
    public Task<IActionResult> Get(Guid id) => AttemptAsync(async () => Ok(await conversations.GetAsync(CurrentUserId, id)));

    [HttpPost("private/{userId:guid}")]
    public Task<IActionResult> OpenPrivate(Guid userId) => AttemptAsync(async () => Ok(await conversations.OpenPrivateAsync(CurrentUserId, userId)));

    [HttpPost("groups")]
    public Task<IActionResult> CreateGroup([FromBody] CreateGroupRequest req) => AttemptAsync(async () => Ok(await conversations.CreateGroupAsync(CurrentUserId, req)));

    [HttpPatch("{id:guid}")]
    public Task<IActionResult> Rename(Guid id, [FromBody] RenameGroupRequest req) => AttemptAsync(async () => Ok(await conversations.RenameAsync(CurrentUserId, id, req)));

    [HttpPut("{id:guid}/members/{userId:guid}")]
    public Task<IActionResult> AddMember(Guid id, Guid userId) => AttemptAsync(async () => Ok(await conversations.AddAsync(CurrentUserId, id, userId)));

    [HttpDelete("{id:guid}/members/{userId:guid}")]
    public Task<IActionResult> RemoveMember(Guid id, Guid userId) =>
        AttemptAsync(async () => { await conversations.RemoveAsync(CurrentUserId, id, userId); return NoContent(); });

    /// <summary>Stops the ring on all their devices. It lets nobody in: the page then asks for a pass, like anyone who joins.</summary>
    [HttpPost("{id:guid}/ring/answer")]
    public Task<IActionResult> AnswerRing(Guid id) => AttemptAsync(async () => Ok(await calls.AnswerAsync(CurrentUserId, id)));

    [HttpPost("{id:guid}/ring/decline")]
    public Task<IActionResult> DeclineRing(Guid id) => AttemptAsync(async () => { await calls.DeclineAsync(CurrentUserId, id); return NoContent(); });

    [HttpGet("{id:guid}/messages")]
    public Task<IActionResult> Page(Guid id, [FromQuery] long? before) => AttemptAsync(async () => Ok(await messages.PageAsync(CurrentUserId, id, before)));

    [HttpGet("{id:guid}/changes")]
    public Task<IActionResult> Changes(Guid id, [FromQuery] long since) => AttemptAsync(async () => Ok(await messages.ChangesAsync(CurrentUserId, id, since)));

    [HttpPost("{id:guid}/messages")]
    public Task<IActionResult> Send(Guid id, [FromBody] SendMessageRequest req) => AttemptAsync(async () => Ok(await messages.SendAsync(CurrentUserId, id, req)));

    [HttpPatch("{id:guid}/messages/{messageId:guid}")]
    public Task<IActionResult> Edit(Guid id, Guid messageId, [FromBody] EditMessageRequest req) =>
        AttemptAsync(async () => Ok(await messages.EditAsync(CurrentUserId, id, messageId, req)));

    [HttpDelete("{id:guid}/messages/{messageId:guid}")]
    public Task<IActionResult> Delete(Guid id, Guid messageId) =>
        AttemptAsync(async () => { await messages.DeleteAsync(CurrentUserId, id, messageId); return NoContent(); });
}
