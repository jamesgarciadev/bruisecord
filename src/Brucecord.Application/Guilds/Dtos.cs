namespace Brucecord.Application.Guilds;

public record GuildDto(Guid Id, string Name, string? IconKey, Guid OwnerId);

/// <summary>§8.2 guild.joined — personal event to the joiner: the new guild + its channels, so the sidebar hydrates without a refresh.</summary>
public record GuildJoinedDto(GuildDto Guild, IReadOnlyList<ChannelDto> Channels);

/// <summary>Response of POST /api/invites/{code}/accept — guildId lets the client navigate/open immediately.</summary>
public record InviteAcceptedDto(Guid GuildId, MemberDto Member);
public record ChannelDto(Guid Id, Guid GuildId, Guid? ParentId, string Type, string Name, int Position,
    int? UserLimit, int Bitrate, bool IsLocked, bool VideoEnabled, bool StreamingEnabled,
    bool SoundboardEnabled, bool RequirePushToTalk, int SlowModeSeconds, bool IsReadOnly);
public record MemberDto(Guid UserId, string Username, string? DisplayName, string? Nickname,
    string Role, string Presence, string? AvatarKey, DateTime JoinedAt);
public record PresenceDto(Guid UserId, string Presence, string? CustomStatusText);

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
    IReadOnlyList<ChannelDto> Channels, IReadOnlyList<object> VoiceStates, IReadOnlyList<PresenceDto> Presences);
