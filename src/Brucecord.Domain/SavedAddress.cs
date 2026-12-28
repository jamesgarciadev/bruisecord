namespace Brucecord.Domain;

/// <summary>Where someone registered, logged in or paired from. Only the Owner sees it; deleted after 90 days.</summary>
public class SavedAddress
{
    public Guid Id { get; set; }
    public string Address { get; set; } = null!;
    /// <summary>Null when pairing: there is no account yet.</summary>
    public Guid? UserId { get; set; }
    public User? User { get; set; }
    /// <summary>Null if the device wasn't let in with a code.</summary>
    public Guid? DeviceId { get; set; }
    public Device? Device { get; set; }
    public DateTime At { get; set; }
}
