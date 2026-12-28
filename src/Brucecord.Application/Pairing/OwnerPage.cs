using Brucecord.Application.Auth;
using Brucecord.Application.Common;
using Brucecord.Domain;

namespace Brucecord.Application.Pairing;

public record InstanceAccountDto(Guid Id, string Username, string? DisplayName, string Role, bool Disabled, DateTime CreatedAt, DateTime? LastSeenAt);
/// <param name="AccountIds">Who has logged in on it.</param>
public record InstanceDeviceDto(Guid Id, string Name, string Type, Guid? PairedById, DateTime PairedAt, DateTime LastUsedAt, List<Guid> AccountIds);
/// <summary>The last time this address was used by this account on this device.</summary>
public record InstanceAddressDto(string Address, Guid? UserId, Guid? DeviceId, DateTime LastAt);
public record InstanceOverviewDto(List<InstanceAccountDto> Accounts, List<InstanceDeviceDto> Devices, List<InstanceAddressDto> Addresses);

/// <param name="Role">"Admin" or "Member"; null leaves it.</param>
public record ChangeAccountRequest(string? Role, bool? Disabled);

public interface IInstanceRepository
{
    Task<InstanceOverviewDto> ReadAsync(CancellationToken ct = default);
    /// <summary>False if there is no such account, or it is the Owner's.</summary>
    Task<bool> TrySetRoleAsync(Guid userId, InstanceRole role, CancellationToken ct = default);
}

/// <summary>Everyone and everything on this server, for its Owner only (docs/phase5-clients-design.md).</summary>
public class OwnerPage(IInstanceRepository instance, IDeviceRepository devices, AccountService accounts)
{
    public async Task<InstanceOverviewDto> ReadAsync(Guid callerId, CancellationToken ct = default)
    {
        await RequireOwnerAsync(callerId, ct);
        return await instance.ReadAsync(ct);
    }

    public async Task ChangeAsync(Guid callerId, Guid accountId, ChangeAccountRequest req, CancellationToken ct = default)
    {
        await RequireOwnerAsync(callerId, ct);
        InstanceRole? role = req.Role switch
        {
            null => null,
            "Admin" => InstanceRole.Admin,
            "Member" => InstanceRole.Member,
            _ => throw new AppException(400, "The role has to be Admin or Member."),
        };
        if (role is null && req.Disabled is null) throw new AppException(400, "Nothing to change.");
        if (accountId == callerId) throw new AppException(409, "You own this server, so your own account stays as it is.");

        if (role is { } r && !await instance.TrySetRoleAsync(accountId, r, ct)) throw new AppException(404, "Account not found.");
        if (req.Disabled is { } disabled) await accounts.SetDisabledAsync(accountId, disabled, ct);
    }

    private async Task RequireOwnerAsync(Guid userId, CancellationToken ct)
    {
        if (await devices.FindRoleAsync(userId, ct) is not InstanceRole.Owner)
            throw new AppException(403, "Only the owner of this server can do that.");
    }
}
