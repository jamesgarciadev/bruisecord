namespace Brucecord.Application.Voice;

/// <summary>A parsed LiveKit webhook event — only the fields the §6.3 cleanup fast path needs.</summary>
/// <param name="Event">Event name, e.g. <c>participant_left</c> (snake_case per LiveKit).</param>
/// <param name="RoomName">LiveKit room name — our rooms are named by voice channel id.</param>
/// <param name="ParticipantIdentity">Participant identity — our identities are user ids.</param>
/// <param name="ParticipantSid">Unique per connection: tells two tabs of the same person apart.</param>
public record LiveKitWebhookEvent(string Event, string? RoomName, string? ParticipantIdentity,
    string? ParticipantSid = null);

/// <summary>
/// Verifies an incoming LiveKit webhook request (bible §6.3 cleanup fast path). The
/// <c>Authorization</c> header carries an HS256 JWT signed with the LiveKit API secret whose
/// <c>sha256</c> claim binds the raw body (standard base64 of SHA-256). The endpoint is
/// anonymous by design — authenticity comes from this signature, not from user auth — so
/// implementations must reject anything unverified with <see cref="Common.AppException"/> 401.
/// </summary>
public interface IVoiceWebhookVerifier
{
    /// <summary>
    /// Verifies the token signature, <c>iss</c>/<c>exp</c> claims and the body checksum, then
    /// parses the event. Throws <see cref="Common.AppException"/>: 500 (LiveKit not configured),
    /// 401 (missing/malformed/expired token, wrong issuer, checksum mismatch), 400 (payload not JSON).
    /// </summary>
    LiveKitWebhookEvent Verify(string rawBody, string? authorizationHeader);
}