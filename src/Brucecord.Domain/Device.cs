namespace Brucecord.Domain;

/// <summary>On the whole server, not in a guild (docs/phase5-clients-design.md). At most one Owner.</summary>
public enum InstanceRole
{
    Member = 0,
    Admin = 1,
    Owner = 2,
}

/// <summary>An app or browser that was let in with a code. It belongs to nobody: several accounts can use it.</summary>
public class Device : BaseEntity
{
    /// <summary>SHA-256 of the cookie; the cookie itself is never stored.</summary>
    public string TokenHash { get; set; } = null!;
    public string Name { get; set; } = null!;
    /// <summary>"browser", "windows" or "android", as it says itself.</summary>
    public string Type { get; set; } = null!;
    /// <summary>Who made the code. Null for a setup code, or if that account is gone.</summary>
    public Guid? PairedById { get; set; }
    public User? PairedBy { get; set; }
    /// <summary>Until then one new account can be registered on it. Null once used.</summary>
    public DateTime? RegisterUntil { get; set; }
    /// <summary>Paired with a setup code: until then the next account to log in becomes Owner, if there is none.</summary>
    public DateTime? SetupUntil { get; set; }
    public DateTime LastUsedAt { get; set; }
    public DateTime? RevokedAt { get; set; }
}
