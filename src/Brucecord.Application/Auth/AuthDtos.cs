using Brucecord.Domain;

namespace Brucecord.Application.Auth;

public record RegisterRequest(string Email, string Username, string? DisplayName, string Password, DateTime DateOfBirth, bool AgreeTerms, string? InviteCode);
public record LoginRequest(string Identifier, string Password);

public record UpdateProfileRequest(string? DisplayName);
public record ChangePasswordRequest(string CurrentPassword, string NewPassword);

public record PublicUser(Guid Id, string Username, string? DisplayName, string Email, string Status, string? AvatarKey, string? CustomStatusText,
    string InstanceRole);
public record TokenPair(string AccessToken, DateTime ExpiresAt, string RefreshToken);
public record AuthResult(PublicUser User, TokenPair Tokens);
