namespace Brucecord.Application.Voice;

/// <summary>
/// Mints LiveKit access tokens for joining voice channels (bible §6.3). The implementation
/// lives in Infrastructure; this interface keeps the Application layer free of LiveKit SDK/crypto.
/// Mirrors the IAccessTokenProvider → JwtAccessTokenProvider precedent.
/// </summary>
public interface IVoiceTokenProvider
{
    /// <summary>
    /// Issues an HS256 LiveKit access token scoped to <paramref name="roomId"/> for <paramref name="identity"/>.
    /// Always grants roomJoin and canPublishData (bible §6.3); <paramref name="grants"/> decides the rest.
    /// <paramref name="deviceId"/> travels with them into the call, so that removing the device can end it.
    /// So does <paramref name="joinOnly"/>: a pass that may join a call, but not start one.
    /// </summary>
    VoiceTokenResult Mint(string roomId, string identity, VoiceGrants grants, Guid? deviceId = null, bool joinOnly = false);
}

/// <summary>
/// <param name="Token">The signed LiveKit access token (JWT).</param>
/// <param name="LivekitUrl">Server URL the client should connect to; <c>null</c> means "use the same-origin proxy".</param>
/// </summary>
public record VoiceTokenResult(string Token, string? LivekitUrl);