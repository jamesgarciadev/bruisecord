using System.Security.Cryptography;
using System.Text;
using Brucecord.Application.Common;
using Brucecord.Application.Voice;
using Brucecord.Domain;
using Microsoft.Extensions.Options;

namespace Brucecord.Application.Pairing;

/// <summary>Who may reach this server at all (docs/phase5-clients-design.md). Logging in comes after that.</summary>
public class PairingService(IDeviceRepository devices, IPairingCodeStore codes, PairingGuard guard, IOptions<PairingOptions> options,
    IOpenConnections connections, VoiceEnforcer voice)
{
    public static readonly TimeSpan CodeLife = TimeSpan.FromMinutes(3);
    public static readonly TimeSpan SetupCodeLife = TimeSpan.FromMinutes(15);
    private static readonly TimeSpan AfterPairing = TimeSpan.FromHours(24);
    private const int SetupCodeLength = 16;
    private const string SetupCodeLetters = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // without I, O, 0 and 1

    public static string Hash(string raw) => Convert.ToBase64String(SHA256.HashData(Encoding.UTF8.GetBytes(raw)));

    // ---- codes ----

    /// <summary>For the command on the server. Works for a first setup and for an Owner who lost their devices.</summary>
    public async Task<string> CreateSetupCodeAsync()
    {
        var code = RandomNumberGenerator.GetString(SetupCodeLetters, SetupCodeLength);
        await codes.SetSetupAsync(code, SetupCodeLife);
        return code;
    }

    public async Task<PairingCode?> FindCodeAsync(Guid adminId, CancellationToken ct = default)
    {
        await RequireAdminAsync(adminId, ct);
        return await codes.GetAsync(adminId);
    }

    /// <summary>The admin's previous code stops working.</summary>
    public async Task<PairingCode> CreateCodeAsync(Guid adminId, CancellationToken ct = default)
    {
        await RequireAdminAsync(adminId, ct);
        while (true)
        {
            var code = new PairingCode(RandomNumberGenerator.GetInt32(1_000_000).ToString("D6"), DateTime.UtcNow + CodeLife);
            if (await codes.TrySetAsync(adminId, code)) return code;
        }
    }

    private async Task RequireAdminAsync(Guid userId, CancellationToken ct)
    {
        if (await devices.FindRoleAsync(userId, ct) is null or InstanceRole.Member)
            throw new AppException(403, "Only the owner and admins of this server can do that.");
    }

    // ---- pairing ----

    public async Task<bool> NeedsSetupAsync(CancellationToken ct = default) => await devices.FindOwnerAsync(ct) is null;

    /// <summary>Lets a device in. Returns its new cookie, or null if <paramref name="current"/> keeps the one it has.</summary>
    public async Task<string?> PairAsync(PairRequest req, string address, Device? current, CancellationToken ct = default)
    {
        var code = new string((req.Code ?? "").Where(char.IsLetterOrDigit).ToArray()).ToUpperInvariant();
        var setup = code.Length == SetupCodeLength;
        if (!setup && (code.Length != 6 || !code.All(char.IsAsciiDigit)))
            throw new AppException(400, "Enter the 6 digits of the code.");
        var type = req.Type is "windows" or "android" ? req.Type : "browser";
        if (setup && type == "browser" && !options.Value.SetupInBrowser)
            throw new AppException(403, "Use the Windows or Android app to set up this server.");

        var attempt = guard.TryBegin(address, setup) ?? throw new AppException(429, "Too many wrong codes. Try again in a few minutes.");
        Guid? madeBy = null;
        if (setup)
        {
            if (!await codes.TakeSetupAsync(code)) throw Wrong();
        }
        else
        {
            madeBy = await codes.TakeAsync(code) ?? throw Wrong();
        }
        attempt.Right();
        // They may have lost the role, or their account, since making it.
        if (madeBy is { } admin && await devices.FindRoleAsync(admin, ct) is null or InstanceRole.Member) throw Wrong();

        var now = DateTime.UtcNow;
        if (!setup && current is not null)
        {
            current.RegisterUntil = now + AfterPairing; // for one more account on the same device
            await devices.SaveAsync(ct);
            return null;
        }

        var cookie = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
        (List<Guid> Devices, Guid User)? removed = null;
        await devices.TogetherAsync(async () =>
        {
            var owner = await devices.FindOwnerAsync(ct);
            if (setup && owner is { } lost)
            {
                removed = (await devices.RevokeAllOfAsync(lost, now, ct), lost); // before adding the new one, which has to keep working
                await codes.RemoveAsync(lost);
            }
            var name = req.Name?.Trim();
            await devices.AddAsync(new Device
            {
                TokenHash = Hash(cookie),
                Name = string.IsNullOrEmpty(name) ? "Unnamed device" : name[..Math.Min(name.Length, 40)],
                Type = type,
                PairedById = madeBy,
                RegisterUntil = setup && owner is not null ? null : now + AfterPairing,
                SetupUntil = setup && owner is null ? now + AfterPairing : null,
                LastUsedAt = now,
            }, ct);
            return true;
        }, ct);
        if (removed is { } r) await CutAsync(r.Devices, r.User);
        return cookie;
    }

    private static AppException Wrong() => new(403, "That code is wrong, or it was used or has expired.");

    // ---- removing a device ----

    public async Task RemoveDeviceAsync(Guid ownerId, Guid deviceId, CancellationToken ct = default)
    {
        await devices.TogetherAsync(async () =>
        {
            await devices.LockOwnerAsync(ct); // two devices removing each other must not leave none
            if (await devices.FindRoleAsync(ownerId, ct) is not InstanceRole.Owner)
                throw new AppException(403, "Only the owner of this server can do that.");
            var now = DateTime.UtcNow;
            if (await devices.ListLoggedInAsync(ownerId, now, ct) is [var only] && only == deviceId)
                throw new AppException(409, "This is your only device. Connect another one first.");
            if (!await devices.RevokeAsync(deviceId, now, ct)) throw new AppException(404, "Device not found.");
            return true;
        }, ct);
        await CutAsync([deviceId], null);
    }

    /// <summary>After saving: new requests are refused by now. Whoever slips in meanwhile is checked when they arrive.</summary>
    private Task CutAsync(List<Guid> removed, Guid? userId)
    {
        connections.Close(removed, userId);
        return voice.EndOnDevicesAsync(removed, userId);
    }

    // ---- logging in and registering ----

    /// <summary>Checks and uses up the device's one registration. Call it inside the same transaction as adding the account.</summary>
    public async Task UseRegistrationAsync(Device? device, CancellationToken ct = default)
    {
        if (!options.Value.Required && device?.SetupUntil is null) return;
        var now = DateTime.UtcNow;
        if (device is null || !await devices.TryUseRegistrationAsync(device.Id, now, ct))
            throw new AppException(403, "A new account needs a new code. Ask an admin of this server for one.");
        if (await NeedsSetupAsync(ct) && !(device.SetupUntil > now)) throw new AppException(403, "This server isn't set up yet.");
    }

    /// <summary>The first account on a device with the setup code becomes Owner, if there is none yet.</summary>
    public async Task ClaimOwnerAsync(Device? device, User user, CancellationToken ct = default)
    {
        if (!(device?.SetupUntil > DateTime.UtcNow)) return;
        await devices.TryClaimOwnerAsync(user, ct);
        device.SetupUntil = null;
        await devices.SaveAsync(ct);
    }

    // ---- starting ----

    /// <summary>Stops a server with accounts from locking everybody out: it has to have a way in.</summary>
    public async Task CheckBeforeStartAsync(CancellationToken ct = default)
    {
        if (!options.Value.Required || !await NeedsSetupAsync(ct) || !await devices.HasAccountsAsync(ct) || await codes.HasSetupAsync()) return;
        throw new InvalidOperationException(
            "Pairing:Required is on, but this server has accounts and no Owner, so nobody could get in. Run it once with the argument 'setup-code', then start it within 15 minutes.");
    }
}
