using System.Text;
using Brucecord.Application.Voice;
using Microsoft.AspNetCore.Mvc;

namespace Brucecord.Api.Controllers;

/// <summary>
/// LiveKit webhook receiver (bible §6.3 cleanup fast path). Anonymous by design — authenticity
/// comes from the LiveKit-signed Authorization JWT (HS256 + sha256 body claim) verified in
/// <see cref="LiveKitWebhookVerifier"/>, not from user auth. The body content type is
/// application/webhook+json, so the raw body is read manually (no model binding/formatters).
/// </summary>
[ApiController]
public class WebhooksController(IVoiceWebhookVerifier verifier, VoiceStateService voiceStates, VoiceEnforcer voice, LockInService lockIn,
    CallService calls) : BrucecordControllerBase
{
    // POST /api/webhooks/livekit — participant_joined re-checks what the person may do (their token may
    // be older than a mute or kick). participant_left removes the user's voice state immediately
    // instead of waiting out the 70 s Redis TTL (§6.3). Other events are acked with 200:
    // LiveKit retries non-2xx, and events we don't handle will never succeed on retry.
    [HttpPost("api/webhooks/livekit")]
    public Task<IActionResult> LiveKit(CancellationToken ct) => AttemptAsync(async () =>
    {
        using var reader = new StreamReader(Request.Body, Encoding.UTF8);
        var rawBody = await reader.ReadToEndAsync(ct);

        var evt = verifier.Verify(rawBody, Request.Headers.Authorization);
        if (evt.Event is not ("participant_joined" or "participant_left")) return Ok();

        // Our rooms are named by voice channel id and identities by user id (LiveKitTokenProvider).
        // A webhook that doesn't parse as our pair isn't ours — ack rather than retry forever.
        if (!Guid.TryParse(evt.RoomName, out var channelId)
            || !Guid.TryParse(evt.ParticipantIdentity, out var userId))
            return Ok();

        if (evt.Event == "participant_joined")
        {
            if (evt.ParticipantSid is { } sid) await voice.HandleJoinedAsync(userId, channelId, sid);
            await lockIn.HandleJoinedAsync(userId, channelId);
            await calls.HandleJoinedAsync(userId, channelId);
        }
        else
        {
            if (await voice.HandleLeftAsync(userId, channelId, evt.ParticipantSid))
                await voiceStates.HandleParticipantLeftAsync(userId, channelId, ct);
            await lockIn.HandleLeftAsync(channelId); // asks for itself: the answer above remembers one call per person
            await calls.HandleLeftAsync(userId, channelId); // so does this
        }
        return Ok();
    });
}