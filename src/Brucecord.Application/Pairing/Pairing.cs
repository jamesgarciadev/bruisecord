using Brucecord.Domain;

namespace Brucecord.Application.Pairing;

public class PairingOptions
{
    public const string SectionName = "Pairing";
    /// <summary>Refuse devices that weren't let in with a code. Turn it on after the Owner is set up.</summary>
    public bool Required { get; set; }
    /// <summary>Development only: let a browser use the setup code, before the apps exist.</summary>
    public bool SetupInBrowser { get; set; }
}

/// <summary>Where this request comes from: the device, if it was let in, and the address. Set before anything else runs.</summary>
public class CurrentDevice
{
    public Device? Device { get; set; }
    public string? Address { get; set; }
}

/// <summary>A code an admin gives to a friend. Only that admin can see it again.</summary>
public record PairingCode(string Code, DateTime ExpiresAt);
public record PairRequest(string? Code, string? Name, string? Type);

/// <summary>Both kinds of code. Each works once: taking one removes it in the same step.</summary>
public interface IPairingCodeStore
{
    /// <summary>Replaces the admin's current code. False if someone else has the same one at the moment.</summary>
    Task<bool> TrySetAsync(Guid adminId, PairingCode code);
    Task<PairingCode?> GetAsync(Guid adminId);
    /// <summary>The admin who made it, or null if there is no such code.</summary>
    Task<Guid?> TakeAsync(string code);
    Task RemoveAsync(Guid adminId);

    /// <summary>Replaces the current setup code.</summary>
    Task SetSetupAsync(string code, TimeSpan validFor);
    Task<bool> TakeSetupAsync(string code);
    Task<bool> HasSetupAsync();
}

public interface IDeviceRepository
{
    /// <summary>All changes inside happen together or not at all.</summary>
    Task<T> TogetherAsync<T>(Func<Task<T>> work, CancellationToken ct = default);
    Task<Device?> FindActiveAsync(string tokenHash, CancellationToken ct = default);
    Task AddAsync(Device device, CancellationToken ct = default);
    Task SaveAsync(CancellationToken ct = default);
    /// <summary>Keeps an address for the Owner's page. Never put these in a log.</summary>
    Task AddAddressAsync(string? address, Guid? userId, Guid? deviceId, DateTime now, CancellationToken ct = default);
    Task DeleteAddressesBeforeAsync(DateTime cutoff, CancellationToken ct = default);
    /// <summary>Uses up the device's one registration. False if it has none, also when two ask at once.</summary>
    Task<bool> TryUseRegistrationAsync(Guid deviceId, DateTime now, CancellationToken ct = default);
    /// <summary>Makes them Owner if there is none, also when two ask at once. Only inside <see cref="TogetherAsync{T}"/>.</summary>
    Task<bool> TryClaimOwnerAsync(User user, CancellationToken ct = default);
    Task<Guid?> FindOwnerAsync(CancellationToken ct = default);
    Task<bool> IsActiveAsync(Guid deviceId, CancellationToken ct = default);
    /// <summary>One change to the Owner or their devices at a time, until the end of <see cref="TogetherAsync{T}"/>.</summary>
    Task LockOwnerAsync(CancellationToken ct = default);
    /// <summary>The active devices this account is logged in on.</summary>
    Task<List<Guid>> ListLoggedInAsync(Guid userId, DateTime now, CancellationToken ct = default);
    /// <summary>It stops working and every login on it ends. False if there is no such active device.</summary>
    Task<bool> RevokeAsync(Guid deviceId, DateTime now, CancellationToken ct = default);
    Task<bool> HasAccountsAsync(CancellationToken ct = default);
    /// <summary>Null if the account is gone or disabled.</summary>
    Task<InstanceRole?> FindRoleAsync(Guid userId, CancellationToken ct = default);
    /// <summary>All logins of this account were ended after that moment.</summary>
    Task<bool> WereLoginsEndedAsync(Guid userId, DateTime after, CancellationToken ct = default);
    /// <summary>False if the account is gone or disabled, or if all its logins were ended after this one was issued.</summary>
    Task<bool> IsLoginValidAsync(Guid userId, DateTime issuedAt, CancellationToken ct = default);
    /// <summary>Every device this account has used stops working, and all its logins end. Returns those devices.</summary>
    Task<List<Guid>> RevokeAllOfAsync(Guid userId, DateTime now, CancellationToken ct = default);
}

/// <summary>Open gateway connections.</summary>
public interface IOpenConnections
{
    /// <summary>Closes those from these devices, and all of <paramref name="userId"/>'s.</summary>
    void Close(IReadOnlyCollection<Guid> devices, Guid? userId);
}
