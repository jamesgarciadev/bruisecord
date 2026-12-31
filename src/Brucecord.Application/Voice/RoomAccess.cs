using Brucecord.Application.Common;
using Brucecord.Application.Guilds;
using Brucecord.Domain;

namespace Brucecord.Application.Voice;

/// <summary>Someone allowed in a room, and what moderators took from them there.</summary>
public record RoomAccess(Guid GuildId, bool ServerMuted, bool ServerDeafened, bool RoomMuted)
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
}

/// <summary>For someone who wants in: the same question, and an error that says why not.</summary>
public class RoomDoor(IRoomAccess rooms, IGuildsRepository repo)
{
    /// <summary>Throws <see cref="AppException"/> 404 (no channel), 400 (not a voice channel), 403 (not a member, or disabled).</summary>
    public async Task<RoomAccess> RequireAsync(Guid roomId, Guid userId, CancellationToken ct = default)
    {
        if (await rooms.FindAsync(roomId, userId, ct) is { } access) return access;
        // They stay out in any case; this only chooses the words.
        var channel = await repo.FindChannelAsync(roomId, ct) ?? throw new AppException(404, "Channel not found.");
        throw channel.Type == ChannelType.Voice
            ? new AppException(403, "You are not a member of this guild.")
            : new AppException(400, "That channel is not a voice channel.");
    }
}
