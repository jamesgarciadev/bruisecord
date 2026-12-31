using Brucecord.Application.Common;
using Brucecord.Application.Guilds;
using Brucecord.Domain;

namespace Brucecord.Application.Voice;

/// <summary>
/// Where a room is: in a server, or in a private conversation or group. The same place only if both are equal; two friend calls
/// both have no server.
/// </summary>
public record Place(Guid? GuildId, Guid? ConversationId);

/// <summary>Someone allowed in a room, and what moderators took from them there; nothing in a friend call.</summary>
public record RoomAccess(Place Place, bool ServerMuted, bool ServerDeafened, bool RoomMuted)
{
    public VoiceGrants Grants => VoiceGrants.For(ServerMuted, ServerDeafened, RoomMuted);
}

/// <summary>
/// The one question about rooms: may this person be in it, and what may they do there? (docs/messages-design.md, section 3.)
/// Passes, the check on arrival, the sweep and what others see all ask it, so they can't disagree. Don't add a second way.
/// </summary>
public interface IRoomAccess
{
    /// <summary>Always reads the database. Null: they may not be in there, or there is no such room.</summary>
    Task<RoomAccess?> FindAsync(Guid roomId, Guid userId, CancellationToken ct = default);

    /// <summary>Who is in a private conversation or group now.</summary>
    Task<List<Guid>> ListPeopleAsync(Guid conversationId);
    /// <summary>The private conversations and groups of this person.</summary>
    Task<List<Guid>> ListConversationsAsync(Guid userId, CancellationToken ct = default);
    /// <summary>The private conversations, not groups, that any of these people is in.</summary>
    Task<List<Guid>> ListPrivateAsync(IReadOnlyCollection<Guid> userIds);
}

/// <summary>For someone who wants in: the same question, and an error that says why not.</summary>
public class RoomDoor(IRoomAccess rooms, IGuildsRepository repo)
{
    /// <summary>Throws <see cref="AppException"/> 404 (no channel), 400 (not a voice channel), 403 (not a member, or disabled).</summary>
    public async Task<RoomAccess> RequireAsync(Guid roomId, Guid userId, CancellationToken ct = default)
    {
        if (await rooms.FindAsync(roomId, userId, ct) is { } access) return access;
        // They stay out in any case; this only chooses the words. A conversation is never admitted to exist.
        var channel = await repo.FindChannelAsync(roomId, ct) ?? throw new AppException(404, "Channel not found.");
        throw channel.Type == ChannelType.Voice
            ? new AppException(403, "You are not a member of this guild.")
            : new AppException(400, "That channel is not a voice channel.");
    }
}
