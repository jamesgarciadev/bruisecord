namespace Brucecord.Application.Voice;

/// <summary>What someone may do in a call. The voice server enforces it, not the client.</summary>
public record VoiceGrants(bool CanPublish, bool CanSubscribe)
{
    /// <summary>The only place that turns moderators' mutes and deafens into grants. Deafened always counts as muted.</summary>
    public static VoiceGrants For(bool serverMuted, bool serverDeafened, bool roomMuted) =>
        new(CanPublish: !serverMuted && !serverDeafened && !roomMuted, CanSubscribe: !serverDeafened);
}

/// <summary>Someone in a call, as the voice server sees them. <c>Sid</c> is unique per connection.</summary>
/// <param name="DeviceId">Where they joined from; null if that device wasn't let in with a code.</param>
/// <param name="PassAt">When their pass was issued; null for a pass from before this was kept.</param>
/// <param name="JoinOnly">Their pass was only for a call that is on; see <see cref="CallService"/>.</param>
public record LiveParticipant(Guid UserId, string Sid, VoiceGrants Grants, Guid? DeviceId = null, DateTime? PassAt = null, bool JoinOnly = false);

/// <summary>
/// Admin access to the voice server. "Not in that room" counts as success. Every method throws
/// <see cref="VoiceServerUnavailableException"/> when the server can't be reached or refuses.
/// </summary>
public interface IVoiceRoomAdmin
{
    Task<List<Guid>> ListRoomsAsync(CancellationToken ct = default);
    Task<List<LiveParticipant>> ListAsync(Guid channelId, CancellationToken ct = default);
    Task SetPermissionsAsync(Guid channelId, Guid userId, VoiceGrants grants, CancellationToken ct = default);
    Task RemoveAsync(Guid channelId, Guid userId, CancellationToken ct = default);
}

public class VoiceServerUnavailableException(string message, Exception? inner = null) : Exception(message, inner);
