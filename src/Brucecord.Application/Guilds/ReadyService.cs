using Brucecord.Application.Auth;
using Brucecord.Application.Common;
using Brucecord.Application.Voice;
using Brucecord.Domain;

namespace Brucecord.Application.Guilds;

/// <summary>Builds the §8.2 `ready` payload for a connecting gateway client. VoiceStates comes from the Redis voice-state store (§5.8).</summary>
public class ReadyService(IGuildsRepository repo, PresenceService presence, IVoiceStateStore voiceStates, IRoomAccess rooms, LockInService lockIn,
    CallService calls)
{
    public async Task<ReadyDto> BuildAsync(Guid userId, CancellationToken ct = default)
    {
        var user = await repo.FindUserAsync(userId, ct) ?? throw new AppException(401, "User no longer exists.");
        var guilds = await repo.ListGuildsForUserAsync(userId, ct);
        var guildIds = guilds.Select(g => g.Id).ToList();

        var channels = guildIds.Count == 0
            ? new List<Channel>()
            : await repo.ListChannelsAsync(guildIds, ct);

        var members = guildIds.Count == 0
            ? new List<GuildMember>()
            : await repo.ListMembersForGuildsAsync(guildIds, ct);

        var userIds = members.Select(m => m.UserId).Distinct().ToList();
        if (!userIds.Contains(userId)) userIds.Add(userId);
        var presenceMap = await presence.GetManyAsync(userIds, ct);
        var voiceStateList = await voiceStates.GetManyAsync(
            [.. guildIds.Select(id => new Place(id, null)), .. (await rooms.ListConversationsAsync(userId, ct)).Select(id => new Place(null, id))], ct);

        return new ReadyDto(
            AuthService.ToPublic(user),
            guilds.Select(g => g.ToDto()).ToList(),
            channels.Select(c => c.ToDto()).OrderBy(c => c.Type).ThenBy(c => c.Position).ToList(),
            voiceStateList,
            userIds.Select(id => new PresenceDto(id, PresenceService.Compute(presenceMap.TryGetValue(id, out var p) ? p : null),
                presenceMap.TryGetValue(id, out var pp) ? pp.CustomStatusText : null)).ToList(),
            await lockIn.ListForGuildsAsync(guildIds),
            await calls.ListForAsync(userId)); // last, so that the time left is right
    }
}
