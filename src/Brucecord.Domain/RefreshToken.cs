namespace Brucecord.Domain;

/// <summary>Durable session backing refresh-token rotation + family reuse detection (bible §6.1, ADR-008).</summary>
public class RefreshToken : BaseEntity
{
    public Guid UserId { get; set; }
    public User User { get; set; } = null!;

    /// <summary>SHA-256 of the opaque token — raw token never touches the database.</summary>
    public string TokenHash { get; set; } = null!;

    /// <summary>All rotations of one login share a FamilyId; reuse detection revokes the whole family.</summary>
    public Guid FamilyId { get; set; }

    /// <summary>The device it was issued to; it works on no other. Null: from before devices existed.</summary>
    public Guid? DeviceId { get; set; }
    public Device? Device { get; set; }

    public DateTime ExpiresAt { get; set; }
    public DateTime? RevokedAt { get; set; }
}
