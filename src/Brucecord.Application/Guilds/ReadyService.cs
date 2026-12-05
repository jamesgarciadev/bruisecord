using Brucecord.Application.Auth;
using Brucecord.Application.Common;
using Brucecord.Domain;

namespace Brucecord.Application.Guilds;

/// <summary>Builds the §8.2 `ready` payload for a connecting gateway client. VoiceStates is empty until Phase 2 (Redis-backed).</summary>
public class ReadyService(IGuildsRepository repo, PresenceService presence)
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

        return new ReadyDto(
            AuthService.ToPublic(user),
            guilds.Select(g => g.ToDto()).ToList(),
            channels.Select(c => c.ToDto()).OrderBy(c => c.Type).ThenBy(c => c.Position).ToList(),
            [],   // voiceStates — Phase 2
            userIds.Select(id => new PresenceDto(id, PresenceService.Compute(presenceMap.TryGetValue(id, out var p) ? p : null),
                presenceMap.TryGetValue(id, out var pp) ? pp.CustomStatusText : null)).ToList());
    }
}
