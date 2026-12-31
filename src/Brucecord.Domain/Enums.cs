namespace Brucecord.Domain;

// Canonical enums — bible §5.9. Use these exact names everywhere; do not invent synonyms.

public enum ChannelType
{
    Category = 0,
    Text = 1,
    Voice = 2,
}

public enum ConversationKind
{
    Channel = 0,
    Private = 1,
    Group = 2,
}

/// <summary>A line in a conversation that nobody typed.</summary>
public enum MessageEvent
{
    None = 0,
    Added = 1,
    Left = 2,
    Removed = 3,
    Renamed = 4,
    /// <summary>The author called. The text is empty while the call is on, then its length in whole seconds.</summary>
    Call = 5,
}

public enum GuildRole
{
    Member = 0,
    Moderator = 1,
    Admin = 2,
    Owner = 3,
}

/// <summary>User-chosen status (bible §5.1). What others see is the computed <see cref="Presence"/>.</summary>
public enum UserStatus
{
    Online = 0,
    Idle = 1,
    DoNotDisturb = 2,
    Invisible = 3,
}

/// <summary>Computed presence — what other users see (bible §7.9).</summary>
public enum Presence
{
    Offline = 0,
    Online = 1,
    Idle = 2,
    DoNotDisturb = 3,
}

/// <summary>Matches LiveKit TrackSource + our Soundboard (bible §5.9, ADR-009).</summary>
public enum TrackSource
{
    Microphone = 0,
    Camera = 1,
    ScreenShare = 2,
    ScreenShareAudio = 3,
    Soundboard = 4,
}

public enum RegistrationMode
{
    Open = 0,
    InviteOnly = 1,
    Closed = 2,
}
