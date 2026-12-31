namespace Brucecord.Domain;

// Entity definitions — bible §5.1–§5.7. Field names/types are contracts (§0.2 rule 4).

public class User : BaseEntity
{
    public string Username { get; set; } = null!;        // unique, lowercase [a-z0-9_.]
    public string? DisplayName { get; set; }
    public string Email { get; set; } = null!;           // unique, private
    public string PasswordHash { get; set; } = null!;    // Argon2id (ADR-008)
    public string? AvatarKey { get; set; }               // MinIO object key
    public UserStatus Status { get; set; } = UserStatus.Online;
    public string? CustomStatusText { get; set; }
    public InstanceRole InstanceRole { get; set; }       // on the whole server; guild roles are separate
    public DateTime? DisabledAt { get; set; }           // non-null = disabled: login + refresh blocked, data preserved

    public DateTime? LoginsEndedAt { get; set; }        // logins, connections and calls from before this no longer count
    public bool LoginsEndPending { get; set; }          // the running server still has to cut them (Api/EndedLogins.cs)

    public ICollection<GuildMember> GuildMemberships { get; set; } = new List<GuildMember>();
}

public class Guild : BaseEntity
{
    public string Name { get; set; } = null!;            // 2–100
    public string? IconKey { get; set; }
    public Guid OwnerId { get; set; }
    public User Owner { get; set; } = null!;

    public ICollection<GuildMember> Members { get; set; } = new List<GuildMember>();
    public ICollection<Channel> Channels { get; set; } = new List<Channel>();
    public ICollection<Invite> Invites { get; set; } = new List<Invite>();
    public ICollection<SoundboardSound> SoundboardSounds { get; set; } = new List<SoundboardSound>();
}

public class GuildMember
{
    public Guid GuildId { get; set; }
    public Guild Guild { get; set; } = null!;
    public Guid UserId { get; set; }
    public User User { get; set; } = null!;

    public string? Nickname { get; set; }                // 1–32
    public GuildRole Role { get; set; } = GuildRole.Member;
    public bool IsServerMuted { get; set; }
    public bool IsServerDeafened { get; set; }
    public DateTime JoinedAt { get; set; } = DateTime.UtcNow;
}

public class Channel : BaseEntity
{
    public Guid GuildId { get; set; }
    public Guild Guild { get; set; } = null!;
    public Guid? ParentId { get; set; }                  // points to a Category
    public Channel? Parent { get; set; }
    public ICollection<Channel> Children { get; set; } = new List<Channel>();

    public ChannelType Type { get; set; }
    public string Name { get; set; } = null!;            // text: lowercase-kebab; voice: free text
    public int Position { get; set; }

    // Voice-only
    public int? UserLimit { get; set; }                  // 0/null = unlimited, max 99
    public int Bitrate { get; set; } = 64000;            // 8000–128000
    public bool IsLocked { get; set; }
    public bool VideoEnabled { get; set; } = true;
    public bool StreamingEnabled { get; set; } = true;
    public bool SoundboardEnabled { get; set; } = true;
    public bool RequirePushToTalk { get; set; }

    // Shared / text-only
    public bool IsPrivate { get; set; }
    public int SlowModeSeconds { get; set; }
    public bool IsReadOnly { get; set; }
    public bool PermissionsSynced { get; set; } = true;

    public Conversation? Conversation { get; set; }      // text only; made with the channel (BrucecordDbContext)
}

public class Invite : BaseEntity
{
    public string Code { get; set; } = null!;            // unique, 8 chars, URL-safe
    public Guid GuildId { get; set; }
    public Guild Guild { get; set; } = null!;
    public Guid CreatedById { get; set; }
    public User CreatedBy { get; set; } = null!;
    public int? MaxUses { get; set; }                    // null = unlimited
    public int Uses { get; set; }
    public DateTime? ExpiresAt { get; set; }             // default 7 days
}

/// <summary>Where messages are (docs/messages-design.md, section 2). That of a text channel has the channel's ID.</summary>
public class Conversation : BaseEntity
{
    public ConversationKind Kind { get; set; }
    public Guid? ChannelId { get; set; }
    public Channel? Channel { get; set; }
    public string? PairKey { get; set; }                 // private only: both account IDs, so that two people have one
    public string? Name { get; set; }                    // group only
    public Guid? CreatorId { get; set; }                 // group only; no foreign key, so changing it can't wait for another account
    public ICollection<ConversationMember> People { get; set; } = new List<ConversationMember>(); // not for channels
    public long LastSeq { get; set; }
    public long Rev { get; set; }                        // up by one with every new, edited or deleted message
    public long ResetRev { get; set; }                   // whoever has less has to load again
}

/// <summary>Someone in a private conversation or a group. In a channel, the members of the server count.</summary>
public class ConversationMember
{
    public Guid ConversationId { get; set; }
    public Guid UserId { get; set; }
    public User User { get; set; } = null!;
    public long FromSeq { get; set; }                    // sees only messages above this
    public long FromRev { get; set; }                    // whoever has less was in it before, and has to load again
    public DateTime JoinedAt { get; set; }
}

public class Message : BaseEntity
{
    public Guid ConversationId { get; set; }
    public Conversation Conversation { get; set; } = null!;
    public long Seq { get; set; }                        // its place; never changes
    public long Rev { get; set; }                        // the conversation's Rev at its last change
    public Guid Nonce { get; set; }                      // made by the sender, so that sending again is safe
    public Guid AuthorId { get; set; }
    public User Author { get; set; } = null!;
    public string Content { get; set; } = null!;         // 1–2000; empty once deleted
    public MessageEvent Event { get; set; }              // then Content is empty, the group's new name, or how long a call was
    public Guid? TargetId { get; set; }                  // who was added or removed
    public User? Target { get; set; }
    public DateTime? EditedAt { get; set; }
    public bool IsDeleted { get; set; }
}

public class SoundboardSound : BaseEntity
{
    public Guid GuildId { get; set; }
    public Guild Guild { get; set; } = null!;
    public string Name { get; set; } = null!;            // 2–32
    public string? Emoji { get; set; }                   // Unicode emoji only
    public string FileKey { get; set; } = null!;         // MinIO key, .ogg (Opus) after transcode
    public int DurationMs { get; set; }                  // <= 5000
    public decimal Volume { get; set; } = 1.0m;          // 0.0–1.0
    public Guid UploadedById { get; set; }
    public User UploadedBy { get; set; } = null!;
}

/// <summary>
/// Who did what in a guild (§10.7). No foreign keys to users or channels: an entry outlives them, and
/// <see cref="Changes"/> keeps their names.
/// </summary>
public class AuditLogEntry : BaseEntity
{
    public Guid GuildId { get; set; }
    public Guild Guild { get; set; } = null!;
    public Guid ActorId { get; set; }
    public string Action { get; set; } = null!;          // §10.7 action names
    public Guid? TargetUserId { get; set; }
    public Guid? ChannelId { get; set; }
    public string? Reason { get; set; }                  // <= 512
    public string Changes { get; set; } = "{}";          // jsonb
}

/// <summary>
/// A Room Mute: the person may not talk in this voice channel. Not tied to membership, so leaving the guild
/// doesn't clear it.
/// </summary>
public class ChannelRestriction
{
    public Guid ChannelId { get; set; }
    public Channel Channel { get; set; } = null!;
    public Guid UserId { get; set; }
    public User User { get; set; } = null!;
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
}

/// <summary>A server mute/deafen kept while the person is out of the guild, so rejoining doesn't clear it.</summary>
public class MemberRestriction
{
    public Guid GuildId { get; set; }
    public Guild Guild { get; set; } = null!;
    public Guid UserId { get; set; }
    public User User { get; set; } = null!;
    public bool IsServerMuted { get; set; }
    public bool IsServerDeafened { get; set; }
}
