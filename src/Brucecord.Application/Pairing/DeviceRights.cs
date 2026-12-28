using Brucecord.Application.Common;
using Brucecord.Domain;
using Microsoft.Extensions.Options;

namespace Brucecord.Application.Pairing;

/// <summary>What the device in use may do when logging in. Only needs the database, so logging in works without Redis.</summary>
public class DeviceRights(IDeviceRepository devices, IOptions<PairingOptions> options)
{
    /// <summary>Checks and uses up the device's one registration. Call it inside the same transaction as adding the account.</summary>
    public async Task UseRegistrationAsync(Device? device, CancellationToken ct = default)
    {
        if (!options.Value.Required && device?.SetupUntil is null) return;
        var now = DateTime.UtcNow;
        if (device is null || !await devices.TryUseRegistrationAsync(device.Id, now, ct))
            throw new AppException(403, "A new account needs a new code. Ask an admin of this server for one.");
        if (await devices.FindOwnerAsync(ct) is null && !(device.SetupUntil > now)) throw new AppException(403, "This server isn't set up yet.");
    }

    /// <summary>The first account on a device with the setup code becomes Owner, if there is none yet.</summary>
    public async Task ClaimOwnerAsync(Device? device, User user, CancellationToken ct = default)
    {
        if (!(device?.SetupUntil > DateTime.UtcNow)) return;
        await devices.TryClaimOwnerAsync(user, ct);
        device.SetupUntil = null;
        await devices.SaveAsync(ct);
    }
}
