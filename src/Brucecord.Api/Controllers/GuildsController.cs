using Brucecord.Application.Common;
using Brucecord.Application.Guilds;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace Brucecord.Api.Controllers;

[ApiController]
[Authorize]
public class GuildsController(GuildService guilds, ChannelService channels, InviteService invites,
    ModerationService moderation)
    : BrucecordControllerBase
{
    // GET /api/guilds — list mine
    [HttpGet("api/guilds")]
    public Task<IActionResult> ListMine(CancellationToken ct) => AttemptAsync(async () =>
        Ok(await guilds.ListMineAsync(CurrentUserId, ct)));

    // POST /api/guilds — create (creator becomes Owner; seeded per §6.2)
    [HttpPost("api/guilds")]
    public Task<IActionResult> Create([FromBody] CreateGuildRequest req, CancellationToken ct) =>
        AttemptAsync(async () => Ok(await guilds.CreateAsync(CurrentUserId, req, ct)));

    // GET /api/guilds/{id}/members
    [HttpGet("api/guilds/{guildId:guid}/members")]
    public Task<IActionResult> Members(Guid guildId, CancellationToken ct) => AttemptAsync(async () =>
        Ok(await guilds.ListMembersAsync(CurrentUserId, guildId, ct)));

    // PATCH /api/guilds/{id} — rename (Admin+)
    [HttpPatch("api/guilds/{guildId:guid}")]
    public Task<IActionResult> Update(Guid guildId, [FromBody] UpdateGuildRequest req, CancellationToken ct) =>
        AttemptAsync(async () => Ok(await guilds.UpdateAsync(CurrentUserId, guildId, req, ct)));

    // DELETE /api/guilds/{id} — Owner only
    [HttpDelete("api/guilds/{guildId:guid}")]
    public Task<IActionResult> Delete(Guid guildId, CancellationToken ct) =>
        AttemptAsync(async () => { await guilds.DeleteAsync(CurrentUserId, guildId, ct); return NoContent(); });

    // PATCH /api/guilds/{id}/members/{userId} — nickname, role, serverMute, serverDeaf (§10 rules inside)
    [HttpPatch("api/guilds/{guildId:guid}/members/{userId:guid}")]
    public Task<IActionResult> UpdateMember(Guid guildId, Guid userId, [FromBody] UpdateMemberRequest req, CancellationToken ct) =>
        AttemptAsync(async () => Ok(await moderation.UpdateMemberAsync(CurrentUserId, guildId, userId, req, AuditReason(), ct)));

    // DELETE /api/guilds/{id}/members/@me — leave (Owner must transfer/delete first, §6.2)
    [HttpDelete("api/guilds/{guildId:guid}/members/@me")]
    public Task<IActionResult> Leave(Guid guildId, CancellationToken ct) =>
        AttemptAsync(async () => { await moderation.LeaveAsync(CurrentUserId, guildId, ct); return NoContent(); });

    // DELETE /api/guilds/{id}/members/{userId} — kick (Admin+)
    [HttpDelete("api/guilds/{guildId:guid}/members/{userId:guid}")]
    public Task<IActionResult> Kick(Guid guildId, Guid userId, CancellationToken ct) =>
        AttemptAsync(async () => { await moderation.KickAsync(CurrentUserId, guildId, userId, AuditReason(), ct); return NoContent(); });

    // PUT /api/guilds/{id}/channels/{channelId}/members/{userId}/room-mute — Moderator+
    [HttpPut("api/guilds/{guildId:guid}/channels/{channelId:guid}/members/{userId:guid}/room-mute")]
    public Task<IActionResult> RoomMute(Guid guildId, Guid channelId, Guid userId, [FromBody] RoomMuteRequest req, CancellationToken ct) =>
        AttemptAsync(async () => Ok(await moderation.SetRoomMuteAsync(CurrentUserId, guildId, channelId, userId, req.Muted, AuditReason(), ct)));

    // POST /api/guilds/{id}/members/{userId}/voice/disconnect — Moderator+
    [HttpPost("api/guilds/{guildId:guid}/members/{userId:guid}/voice/disconnect")]
    public Task<IActionResult> Disconnect(Guid guildId, Guid userId, CancellationToken ct) =>
        AttemptAsync(async () => { await moderation.DisconnectAsync(CurrentUserId, guildId, userId, AuditReason(), ct); return NoContent(); });

    // POST /api/guilds/{id}/members/{userId}/voice/move — Moderator+. Answers when the move is over (up to 10 s).
    [HttpPost("api/guilds/{guildId:guid}/members/{userId:guid}/voice/move")]
    public Task<IActionResult> Move(Guid guildId, Guid userId, [FromBody] MoveMemberRequest req, CancellationToken ct) =>
        AttemptAsync(async () =>
        {
            var outcome = await moderation.MoveAsync(CurrentUserId, guildId, userId, req.FromChannelId, req.ToChannelId, AuditReason(), ct);
            return Ok(new MoveMemberResult(outcome.ToString().ToLowerInvariant()));
        });

    // GET /api/guilds/{id}/audit-log?actor=&action=&channelId=&before= — Moderator+, newest first, 50 at a time
    [HttpGet("api/guilds/{guildId:guid}/audit-log")]
    public Task<IActionResult> AuditLog(Guid guildId, [FromQuery] Guid? actor, [FromQuery(Name = "action")] string? auditAction,
        [FromQuery] Guid? channelId, [FromQuery] Guid? before, CancellationToken ct) => AttemptAsync(async () =>
        Ok(await moderation.ListAuditAsync(CurrentUserId, guildId, new AuditQuery(actor, auditAction, channelId, before), ct)));

    /// <summary>§9 X-Audit-Reason: percent-encoded, because headers can't carry accents or emoji.</summary>
    private string? AuditReason()
    {
        var reason = Uri.UnescapeDataString(Request.Headers["X-Audit-Reason"].ToString()).Trim();
        if (reason.Length > 512) throw new AppException(400, "The reason must be 512 characters or fewer.");
        return reason.Length == 0 ? null : reason;
    }

    // GET /api/guilds/{id}/channels
    [HttpGet("api/guilds/{guildId:guid}/channels")]
    public Task<IActionResult> Channels(Guid guildId, CancellationToken ct) => AttemptAsync(async () =>
        Ok(await channels.ListAsync(CurrentUserId, guildId, ct)));

    // POST /api/guilds/{id}/channels — Admin+
    [HttpPost("api/guilds/{guildId:guid}/channels")]
    public Task<IActionResult> CreateChannel(Guid guildId, [FromBody] CreateChannelRequest req, CancellationToken ct) =>
        AttemptAsync(async () => Ok(await channels.CreateAsync(CurrentUserId, guildId, req, ct)));

    // PATCH /api/guilds/{id}/channels/positions — bulk reorder [{id, position, parentId}]
    [HttpPatch("api/guilds/{guildId:guid}/channels/positions")]
    public Task<IActionResult> ReorderChannels(Guid guildId, [FromBody] List<ReorderChannelItem> items, CancellationToken ct) =>
        AttemptAsync(async () => Ok(await channels.ReorderAsync(CurrentUserId, guildId, items, ct)));

    // POST /api/guilds/{id}/invites — any member may create invites (§10.2)
    [HttpPost("api/guilds/{guildId:guid}/invites")]
    public Task<IActionResult> CreateInvite(Guid guildId, [FromBody] CreateInviteRequest? req, CancellationToken ct) =>
        AttemptAsync(async () => Ok(await invites.CreateAsync(CurrentUserId, guildId, req, ct)));
}
