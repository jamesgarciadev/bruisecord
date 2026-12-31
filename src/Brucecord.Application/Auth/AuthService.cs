using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Brucecord.Application.Pairing;
using Brucecord.Domain;
using Microsoft.Extensions.Options;

namespace Brucecord.Application.Auth;

/// <summary>Auth & registration use cases (bible §6.1). Tokens: access JWT 15 min; refresh 30 days, rotating, family reuse detection.</summary>
public partial class AuthService(
    IAuthRepository repo,
    IPasswordHasher hasher,
    IAccessTokenProvider tokens,
    IOptions<JwtishOptions> jwtOptions,
    IOptions<AuthPolicyOptions> policy,
    IOptions<PairingOptions> pairingOptions,
    DeviceRights rights,
    IDeviceRepository devices,
    CurrentDevice current)
{
    // --- Username rules (§5.1): 2–32, lowercase [a-z0-9_.], no consecutive dots ---
    [GeneratedRegex("^[a-z0-9](?:[a-z0-9_.]*[a-z0-9])?$")]
    private static partial Regex UsernameRegex();

    // Small built-in common-password deny list (full HIBP k-anonymity check can come later; §6.1 just says "common-password list").
    private static readonly HashSet<string> CommonPasswords = new(StringComparer.OrdinalIgnoreCase)
    {
        "password", "password1", "password123", "12345678", "123456789", "qwerty123", "letmein1",
        "welcome1", "admin123", "iloveyou", "monkey123", "football1", "dragon123", "sunshine1",
        "princess1", "qwertyuiop", "1q2w3e4r", "abc123456", "changeme", "trustno1",
    };

    public async Task<bool> UsernameAvailableAsync(string username, CancellationToken ct = default)
    {
        username = NormalizeUsername(username);
        if (!IsValidUsername(username)) return false;
        return !await repo.ExistsUsernameAsync(username, ct);
    }

    public static string NormalizeUsername(string raw) => raw.Trim().ToLowerInvariant();
    public static bool IsValidUsername(string username) =>
        UsernameRegex().IsMatch(username) && username.Length is >= 2 and <= 32 && !username.Contains("..");

    public async Task<AuthResult> RegisterAsync(RegisterRequest req, CancellationToken ct = default)
    {
        var username = NormalizeUsername(req.Username);
        var email = req.Email.Trim().ToLowerInvariant();

        if (!IsValidUsername(username))
            throw new AuthException(400, "Username must be 2–32 chars: lowercase letters, digits, dots or underscores, no consecutive dots.");
        if (!email.Contains('@') || email.Length is < 5 or > 254)
            throw new AuthException(400, "A valid email address is required.");
        ValidatePassword(req.Password);

        var age = AgeFrom(req.DateOfBirth);
        if (age < policy.Value.MinAgeYears)
            throw new AuthException(400, $"You must be at least {policy.Value.MinAgeYears} years old to register.");
        if (!req.AgreeTerms)
            throw new AuthException(400, "You must agree to the Terms of Service.");

        switch (policy.Value.RegistrationMode)
        {
            case RegistrationMode.Closed:
                throw new AuthException(403, "Registration is currently closed.");
            case RegistrationMode.InviteOnly when !pairingOptions.Value.Required: // else the pairing code is the invitation
                if (string.IsNullOrWhiteSpace(req.InviteCode))
                    throw new AuthException(403, "Registration is invite-only — a valid invite code is required.");
                var invite = await repo.FindInviteByCodeAsync(req.InviteCode.Trim(), ct);
                if (invite is null || (invite.ExpiresAt is not null && invite.ExpiresAt < DateTime.UtcNow)
                    || (invite.MaxUses is not null && invite.Uses >= invite.MaxUses.Value))
                    throw new AuthException(403, "The invite code is invalid or expired.");
                invite.Uses++;
                break;
        }

        if (await repo.ExistsUsernameAsync(username, ct)) throw new AuthException(409, "That username is taken.");
        if (await repo.ExistsEmailAsync(email, ct)) throw new AuthException(409, "That email is already registered.");

        var user = new User
        {
            Username = username,
            Email = email,
            DisplayName = string.IsNullOrWhiteSpace(req.DisplayName) ? null : req.DisplayName.Trim(),
            PasswordHash = hasher.Hash(req.Password),
            Status = UserStatus.Online,
        };
        return await devices.TogetherAsync(async () =>
        {
            await rights.UseRegistrationAsync(current.Device, ct);
            await repo.AddUserAsync(user, ct);
            await rights.ClaimOwnerAsync(current.Device, user, ct);
            await devices.AddAddressAsync(current.Address, user.Id, current.Device?.Id, DateTime.UtcNow, ct);
            return await IssueTokensAsync(user, ct);
        }, ct);
    }

    public async Task<AuthResult> LoginAsync(LoginRequest req, CancellationToken ct = default)
    {
        var identifier = req.Identifier.Trim().ToLowerInvariant();
        var user = await repo.FindByIdentifierAsync(identifier, ct)
                   ?? throw new AuthException(401, "Invalid credentials.");
        if (!hasher.Verify(req.Password, user.PasswordHash))
            throw new AuthException(401, "Invalid credentials.");
        if (user.DisabledAt is not null)
            throw new AuthException(403, "This account has been disabled.");
        return await devices.TogetherAsync(async () =>
        {
            await rights.ClaimOwnerAsync(current.Device, user, ct);
            await devices.AddAddressAsync(current.Address, user.Id, current.Device?.Id, DateTime.UtcNow, ct);
            return await IssueTokensAsync(user, ct);
        }, ct);
    }

    /// <summary>Rotates the refresh token. Presents-of-an-already-revoked token = theft: revoke whole family (§6.1).</summary>
    public async Task<AuthResult> RefreshAsync(string presentedRaw, CancellationToken ct = default)
    {
        var hash = HashToken(presentedRaw);
        var stored = await repo.FindRefreshTokenByHashAsync(hash, ct)
                     ?? throw new AuthException(401, "Invalid refresh token.");

        // Before the reuse check: a copied cookie on another device must not log the real one out.
        if (stored.DeviceId is not null && stored.DeviceId != current.Device?.Id)
            throw new AuthException(401, "This login belongs to another device.");
        if (stored.RevokedAt is not null)
        {
            // Reuse detected → revoke the entire family, force fresh login.
            await repo.RevokeFamilyAsync(stored.FamilyId, DateTime.UtcNow, ct);
            await repo.SaveChangesAsync(ct);
            throw new AuthException(401, "Refresh token reuse detected — all sessions in this family were revoked.");
        }
        if (stored.ExpiresAt < DateTime.UtcNow)
            throw new AuthException(401, "Refresh token expired.");

        var user = await repo.FindByIdAsync(stored.UserId, ct)
                   ?? throw new AuthException(401, "Account no longer exists.");
        if (user.DisabledAt is not null)
        {
            // Disabled account presenting a valid refresh token: kill the family, force fresh login.
            await repo.RevokeFamilyAsync(stored.FamilyId, DateTime.UtcNow, ct);
            await repo.SaveChangesAsync(ct);
            throw new AuthException(403, "This account has been disabled.");
        }
        return await devices.TogetherAsync(() => IssueTokensAsync(user, ct, familyId: stored.FamilyId, rotateFrom: stored), ct);
    }

    /// <summary>
    /// Changes the password after verifying the current one. All other session families are revoked;
    /// the family backing the presented refresh cookie (if any) survives, so this device stays signed in.
    /// </summary>
    public async Task ChangePasswordAsync(
        Guid userId, ChangePasswordRequest req, string? presentedRefreshRaw, CancellationToken ct = default)
    {
        var user = await repo.FindByIdAsync(userId, ct) ?? throw new AuthException(404, "User not found.");
        if (!hasher.Verify(req.CurrentPassword, user.PasswordHash))
            throw new AuthException(400, "Current password is incorrect.");
        if (req.NewPassword == req.CurrentPassword)
            throw new AuthException(400, "New password must be different from the current one.");
        ValidatePassword(req.NewPassword);

        var hash = hasher.Hash(req.NewPassword);
        await devices.TogetherAsync(async () =>
        {
            await LockUnchangedAsync(user, ct);
            user.PasswordHash = hash;
            Guid? exceptFamily = null;
            if (!string.IsNullOrEmpty(presentedRefreshRaw))
            {
                var stored = await repo.FindRefreshTokenByHashAsync(HashToken(presentedRefreshRaw), ct);
                exceptFamily = stored?.FamilyId;
            }
            await repo.SaveChangesAsync(ct);
            await repo.RevokeOtherFamiliesAsync(userId, exceptFamily, DateTime.UtcNow, ct);
            return true;
        }, ct);
    }

    /// <summary>
    /// For whoever runs the server: a new password without knowing the old one. Ends every login; devices stay connected.
    /// Works for the Owner too, and leaves a disabled account disabled. This runs in a program of its own, so the running
    /// server cuts what is open (Api/EndedLogins.cs).
    /// </summary>
    /// <returns>Whether the account is disabled.</returns>
    public async Task<bool> ResetPasswordAsync(string username, string password, CancellationToken ct = default)
    {
        var user = await FindForResetAsync(username, ct);
        ValidatePassword(password);
        var hash = hasher.Hash(password);
        return await devices.TogetherAsync(async () =>
        {
            await repo.LockAsync(user.Id, ct); // a login being made right now is finished first, and then ended below
            var now = DateTime.UtcNow;
            user.PasswordHash = hash;
            user.LoginsEndedAt = now;
            user.LoginsEndPending = true;
            await repo.SaveChangesAsync(ct);
            await repo.RevokeUserTokensAsync(user.Id, now, ct);
            await repo.SaveChangesAsync(ct);
            return user.DisabledAt is not null;
        }, ct);
    }

    public async Task<User> FindForResetAsync(string username, CancellationToken ct = default) =>
        await repo.FindByIdentifierAsync(username.Trim().ToLowerInvariant(), ct) ?? throw new AuthException(404, "There is no account with that name.");

    /// <summary>Password standard (project decision 2026-12): ≥10 chars, ≥1 capital, ≥1 digit, ≥1 symbol, not common.</summary>
    private void ValidatePassword(string password)
    {
        var minLen = Math.Max(10, policy.Value.MinPasswordLength);
        if (password.Length < minLen)
            throw new AuthException(400, $"Password must be at least {minLen} characters.");
        if (!password.Any(char.IsUpper))
            throw new AuthException(400, "Password must contain at least 1 capital letter.");
        if (!password.Any(char.IsDigit))
            throw new AuthException(400, "Password must contain at least 1 number.");
        if (!password.Any(c => !char.IsLetterOrDigit(c)))
            throw new AuthException(400, "Password must contain at least 1 symbol.");
        if (CommonPasswords.Contains(password))
            throw new AuthException(400, "That password is too common — pick something less guessable.");
    }

    public async Task LogoutAsync(string presentedRaw, CancellationToken ct = default)
    {
        var stored = await repo.FindRefreshTokenByHashAsync(HashToken(presentedRaw), ct);
        if (stored is null) return;
        await devices.TogetherAsync(async () =>
        {
            await repo.LockAsync(stored.UserId, ct); // a refresh that is just being made is finished first, and then ended too
            await repo.RevokeFamilyAsync(stored.FamilyId, DateTime.UtcNow, ct);
            return true;
        }, ct);
    }

    public async Task<PublicUser?> GetMeAsync(Guid userId, CancellationToken ct = default)
    {
        var user = await repo.FindByIdAsync(userId, ct);
        return user is null ? null : ToPublic(user);
    }

    // --- internals ---

    /// <summary>
    /// Checking a password takes a moment, in which it can be reset. So right before acting on it: is the account still as
    /// it was? From here to the end of the transaction it stays that way.
    /// </summary>
    private async Task LockUnchangedAsync(User user, CancellationToken ct)
    {
        var saved = await repo.LockAsync(user.Id, ct);
        if (saved is null || saved.DisabledAt is not null || saved.PasswordHash != user.PasswordHash || saved.LoginsEndedAt != user.LoginsEndedAt)
            throw new AuthException(401, "This account was just changed. Log in again.");
    }

    private async Task<AuthResult> IssueTokensAsync(User user, CancellationToken ct, Guid? familyId = null, RefreshToken? rotateFrom = null)
    {
        await LockUnchangedAsync(user, ct);
        // Revoked meanwhile is fine if another tab just refreshed it, but not if the whole login was ended.
        if (rotateFrom is not null && !await repo.IsFamilyOpenAsync(rotateFrom.FamilyId, ct))
            throw new AuthException(401, "This login was ended.");
        var (accessToken, expiresAt) = tokens.Create(user);

        if (rotateFrom is not null) rotateFrom.RevokedAt = DateTime.UtcNow;
        var raw = Convert.ToBase64String(RandomNumberGenerator.GetBytes(48));
        var refresh = new RefreshToken
        {
            UserId = user.Id,
            TokenHash = HashToken(raw),
            FamilyId = familyId ?? Guid.NewGuid(),
            DeviceId = current.Device?.Id,
            ExpiresAt = DateTime.UtcNow.AddDays(jwtOptions.Value.RefreshTokenDays),
        };
        await repo.AddRefreshTokenAsync(refresh, ct);
        await repo.SaveChangesAsync(ct);
        return new AuthResult(ToPublic(user), new TokenPair(accessToken, expiresAt, raw));
    }

    private static string HashToken(string raw) =>
        Convert.ToBase64String(SHA256.HashData(Encoding.UTF8.GetBytes(raw)));

    private static int AgeFrom(DateTime dob)
    {
        var today = DateTime.UtcNow.Date;
        var age = today.Year - dob.Year;
        if (dob.Date > today.AddYears(-age)) age--;
        return age;
    }

    public static PublicUser ToPublic(User u) =>
        new(u.Id, u.Username, u.DisplayName, u.Email, u.Status.ToString(), u.AvatarKey, u.CustomStatusText, u.InstanceRole.ToString());
}

/// <summary>Auth-side view of JWT settings (lives in Application to avoid a Dependency on Infrastructure types).</summary>
public class JwtishOptions
{
    public const string SectionName = "Jwt";
    public int AccessTokenMinutes { get; set; } = 15;
    public int RefreshTokenDays { get; set; } = 30;
}

public class AuthPolicyOptions
{
    public const string SectionName = "AuthPolicy";
    public RegistrationMode RegistrationMode { get; set; } = RegistrationMode.InviteOnly; // §6.1 default
    public int MinAgeYears { get; set; } = 13;
    public int MinPasswordLength { get; set; } = 10; // project standard: ≥10, 1 capital, 1 digit, 1 symbol
}
