namespace Brucecord.Application.Guilds;

public record GuildDto(Guid Id, string Name, string? IconKey, Guid OwnerId);

/// <summary>§8.2 guild.joined — personal event to the joiner: the new guild + its channels, so the sidebar hydrates without a refresh.</summary>
public record GuildJoinedDto(GuildDto Guild, IReadOnlyList<ChannelDto> Channels);

/// <summary>Response of POST /api/invites/{code}/accept — guildId lets the client navigate/open immediately.</summary>
public record InviteAcceptedDto(Guid GuildId, MemberDto Member);
public record ChannelDto(Guid Id, Guid GuildId, Guid? ParentId, string Type, string Name, int Position,
    int? UserLimit, int Bitrate, bool IsLocked, bool VideoEnabled, bool StreamingEnabled,
    bool SoundboardEnabled, bool RequirePushToTalk, int SlowModeSeconds, bool IsReadOnly, Guid? ConversationId);
public record MemberDto(Guid GuildId, Guid UserId, string Username, string? DisplayName, string? Nickname,
    string Role, string Presence, string? AvatarKey, DateTime JoinedAt, bool ServerMuted, bool ServerDeafened);
/// <summary>Someone who shares a server with you.</summary>
public record FriendDto(Guid Id, string Username, string? DisplayName, string? AvatarKey, string Presence);
/// <summary>What others see. `CustomStatusText` is always null until there is a screen for it.</summary>
public record PresenceDto(Guid UserId, string Presence, string? CustomStatusText);
/// <summary>What someone chose, for their own windows.</summary>
public record UserStatusDto(string Status);

/// <summary>§5.8 VoiceState — ephemeral (Redis, ADR-006). Wire format for the §8.2
/// `voice.state.updated` event; `ChannelId: null` means the user left voice (§6.3).</summary>
/// <summary>In a server, or in a private conversation or group; then `ChannelId` is the conversation too, until they leave.</summary>
public record VoiceStateDto(Guid UserId, Guid? GuildId, Guid? ChannelId, string SessionId,
    bool SelfMute, bool SelfDeaf, bool SelfVideo, bool SelfStream,
    bool ServerMute, bool ServerDeaf, DateTime JoinedAt, bool RoomMute = false, Guid? ConversationId = null)
{
    public Voice.Place Place() => new(GuildId, ConversationId);
}

// Request DTOs
public record CreateGuildRequest(string Name);
public record UpdateGuildRequest(string Name);
public record UpdateMemberRequest(string? Nickname, string? Role, bool? ServerMuted, bool? ServerDeafened);
public record CreateChannelRequest(string Name, string Type, Guid? ParentId, int? Position, int? UserLimit, int? Bitrate);
public record UpdateChannelRequest(string? Name, Guid? ParentId, int? Position, int? UserLimit, int? Bitrate,
    bool? IsLocked, bool? VideoEnabled, bool? StreamingEnabled, bool? SoundboardEnabled,
    bool? RequirePushToTalk, int? SlowModeSeconds, bool? IsReadOnly);
public record ReorderChannelItem(Guid Id, int Position, Guid? ParentId);
public record CreateInviteRequest(int? MaxUses, int? ExpiresInDays);

// §9: invite preview (guild name, icon, member count)
public record InvitePreviewDto(string Code, string GuildName, string? GuildIconKey, int MemberCount);
public record InviteDto(Guid Id, string Code, Guid GuildId, int? MaxUses, int Uses, DateTime? ExpiresAt, DateTime CreatedAt);

// §8.2 ready payload
public record ReadyDto(Brucecord.Application.Auth.PublicUser User, IReadOnlyList<GuildDto> Guilds,
    IReadOnlyList<ChannelDto> Channels, IReadOnlyList<VoiceStateDto> VoiceStates, IReadOnlyList<PresenceDto> Presences,
    IReadOnlyList<Brucecord.Application.Voice.LockInChannelDto> LockIns,
    IReadOnlyList<Brucecord.Application.Voice.RingDto> Rings);
