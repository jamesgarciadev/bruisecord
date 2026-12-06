using Brucecord.Application.Voice;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace Brucecord.Api.Controllers;

/// <summary>LiveKit token minting for guild voice channels (bible §6.3, Phase 2 voice core).</summary>
[ApiController]
[Authorize]
public class VoiceController(VoiceService voice) : BrucecordControllerBase
{
    // POST /api/voice/{channelId}/token — mint a LiveKit token to join this voice channel.
    // Authorized by guild membership (see VoiceService); returns { livekitUrl, token }.
    [HttpPost("api/voice/{channelId:guid}/token")]
    public Task<IActionResult> Token(Guid channelId, CancellationToken ct) =>
        AttemptAsync(async () => Ok(await voice.MintTokenAsync(CurrentUserId, channelId, ct)));
}