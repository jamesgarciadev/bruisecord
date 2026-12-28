using System.Text.Json.Serialization;

namespace Brucecord.Application.Voice;

[JsonConverter(typeof(JsonStringEnumConverter<LockInState>))]
public enum LockInState
{
    /// <summary>Picked, no answer yet.</summary>
    [JsonStringEnumMemberName("invited")] Invited,
    [JsonStringEnumMemberName("joined")] Joined,
    /// <summary>"Not now". The group still hears them, and they can still join.</summary>
    [JsonStringEnumMemberName("declined")] Declined,
}

public class LockInPerson
{
    public required Guid UserId { get; init; }
    public required LockInState State { get; set; }
    public DateTime? JoinedAt { get; set; }
    /// <summary>When they disappeared from the call without saying they left. They keep their place for a while.</summary>
    public DateTime? DroppedAt { get; set; }
}

public class LockInGroup
{
    public required Guid Id { get; init; }
    public required Guid StarterId { get; set; }
    public required List<LockInPerson> People { get; init; }
}

/// <summary>The Lock In groups of one voice channel, as saved.</summary>
public class LockInChannel
{
    public required Guid ChannelId { get; init; }
    public required Guid GuildId { get; init; }
    public required List<LockInGroup> Groups { get; init; }
}

public interface ILockInStore
{
    /// <summary>Every channel that has a group.</summary>
    Task<List<LockInChannel>> ListAsync();
    /// <summary>All of them in one step. A channel without groups is deleted.</summary>
    Task SaveAsync(IReadOnlyCollection<LockInChannel> channels);
}

// ---- API and gateway ----

/// <summary>`Away`: dropped out of the call; their place is held for a while, but doesn't keep them from joining another group.</summary>
public record LockInPersonDto(Guid UserId, LockInState State, bool Away);
public record LockInGroupDto(Guid Id, Guid StarterId, IReadOnlyList<LockInPersonDto> People)
{
    public static LockInGroupDto From(LockInGroup g) => new(g.Id, g.StarterId, g.People.Select(p => new LockInPersonDto(p.UserId, p.State, p.DroppedAt is not null)).ToList());
}
public record LockInChannelDto(Guid ChannelId, IReadOnlyList<LockInGroupDto> Groups)
{
    public static LockInChannelDto From(LockInChannel c) => new(c.ChannelId, c.Groups.Select(LockInGroupDto.From).ToList());
}
public record LockInInvitedDto(Guid ChannelId, Guid GroupId, Guid FromUserId);

public record LockInPickRequest(IReadOnlyList<Guid> UserIds);
/// <summary>Why: `not_here` (left the channel or the server), `in_another` (joined another group), `already_listed`.</summary>
public record LockInSkipped(Guid UserId, string Reason);
/// <summary>`Group` is null if nobody picked could be added, so there is no group.</summary>
public record LockInResult(LockInGroupDto? Group, IReadOnlyList<LockInSkipped> Skipped);
