using Brucecord.Application.Auth;
using System.Security.Claims;
using Brucecord.Api.Realtime;
using Brucecord.Application.Common;
using Brucecord.Application.Guilds;
using Brucecord.Application.Pairing;
using Brucecord.Application.Voice;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.SignalR;
using Microsoft.Extensions.Options;

namespace Brucecord.Api.Hubs;

/// <summary>
/// Real-time gateway (bible §8). Hub: /hubs/gateway. Groups: guild:{id}, user:{id}.
/// Server→client events use domain.entity.action names — see SignalRRealtimeGateway.
/// </summary>
[Authorize]
public class GatewayHub(
    ReadyService ready,
    GuildService guilds,
    PresenceService presence,
    VoiceStateService voiceStates,
    CallService calls,
    UserConnections connections,
    IDeviceRepository devices,
    IOptions<PairingOptions> pairing,
    ILogger<GatewayHub> logger) : Hub
{
    private Guid UserId => Guid.Parse(Context.User!.FindFirstValue(ClaimTypes.NameIdentifier)
        ?? throw new HubException("unauthenticated"));

    public override async Task OnConnectedAsync()
    {
        var uid = UserId;
        await Groups.AddToGroupAsync(Context.ConnectionId, $"user:{uid}");

        // Registered before reading the guilds, so a join or kick from here on reaches this connection.
        // Checked again afterwards, for a kick that landed while we were adding it.
        // The same for its device. A hub doesn't get the request's CurrentDevice, so it looks at the cookie itself.
        var cookie = Context.GetHttpContext()?.Request.Cookies[DeviceGate.CookieName];
        var device = cookie is null ? null : await devices.FindActiveAsync(PairingService.Hash(cookie));
        connections.Add(Context.ConnectionId, uid, device?.Id, Context.Abort);
        var guildIds = await guilds.GetGuildIdsAsync(uid);
        foreach (var gid in guildIds)
            await Groups.AddToGroupAsync(Context.ConnectionId, $"guild:{gid}");
        foreach (var gid in guildIds.Except(await guilds.GetGuildIdsAsync(uid)))
            await Groups.RemoveFromGroupAsync(Context.ConnectionId, $"guild:{gid}");

        await presence.ConnectAsync(uid);
        // After ConnectAsync, because closing always runs its counterpart.
        if ((device is null ? pairing.Value.Required : !await devices.IsActiveAsync(device.Id)) || !await devices.IsLoginValidAsync(uid, LoginTime.Read(Context.User?.FindFirst(LoginTime.Claim)?.Value)))
        {
            Context.Abort();
            return;
        }

        // §8.2 ready payload
        var snapshot = await ready.BuildAsync(uid);
        await Clients.Caller.SendAsync("ready", snapshot);

        // Tell guild-mates this user came online
        await AnnouncePresenceAsync(uid, snapshot.User.Status, snapshot.User.CustomStatusText);
        logger.LogInformation("Gateway connected: {User} ({Conn})", uid, Context.ConnectionId);
    }

    public override async Task OnDisconnectedAsync(Exception? exception)
    {
        connections.Remove(Context.ConnectionId);
        var uid = UserId;
        logger.LogInformation("Gateway disconnected: {User} ({Conn})", uid, Context.ConnectionId);
        var wentOffline = await presence.DisconnectAsync(uid);
        if (wentOffline)
        {
            var guildIds = await guilds.GetGuildIdsAsync(uid);
            foreach (var gid in guildIds)
                await Clients.Group($"guild:{gid}").SendAsync("presence.updated",
                    new PresenceDto(uid, "Offline", null));
        }
        await base.OnDisconnectedAsync(exception);
    }

    // ---- §8.1 client → server (Phase 1 subset) ----

    /// <summary>presence.update { status, customStatusText? }</summary>
    public async Task PresenceUpdate(string status, string? customStatusText)
    {
        if (!Enum.TryParse<Domain.UserStatus>(status, ignoreCase: true, out var parsed))
            throw new HubException($"invalid status '{status}'");
        await presence.SetStatusAsync(UserId, parsed, customStatusText);
        await AnnouncePresenceAsync(UserId, status, customStatusText);
        await calls.RefreshAsync(UserId); // Do Not Disturb also silences a call that is ringing already
    }

    /// <summary>presence.activity { idle }</summary>
    public async Task PresenceActivity(bool idle)
    {
        var uid = UserId;
        await presence.SetIdleAsync(uid, idle);
        // What it is now, not what was asked for: idle changes nothing for Do Not Disturb and Invisible.
        var now = (await presence.GetManyAsync([uid])).GetValueOrDefault(uid);
        await AnnouncePresenceAsync(uid, PresenceService.Compute(now), now?.CustomStatusText);
    }

    /// <summary>heartbeat {} — client every 15 s; connection liveness is SignalR's job, this just acks.</summary>
    public Task Heartbeat() => Task.CompletedTask;

    /// <summary>voice.state.update { channelId | null, selfMute, selfDeaf, selfVideo, selfStream } (§8.1).
    /// channelId null = leave (§6.3). Idempotent: an identical payload acts as the 30 s heartbeat —
    /// TTL refresh only, no broadcast. SessionId is this SignalR connection (one per tab, §5.8).</summary>
    public async Task<VoiceStateDto?> VoiceStateUpdate(Guid? channelId, bool selfMute, bool selfDeaf,
        bool selfVideo, bool selfStream)
    {
        try
        {
            return await voiceStates.UpdateAsync(UserId, Context.ConnectionId, channelId,
                selfMute, selfDeaf, selfVideo, selfStream);
        }
        catch (AppException ex)
        {
            throw new HubException(ex.Message);
        }
    }

    // Typing/soundboard (§6.8) hub methods land in Phase 3/4 — clients must not call them yet.
    // Voice state is deliberately NOT cleared on disconnect: SignalR reconnects are transient,
    // ghosts are reaped by the Redis TTL heartbeat (§6.3) and the client's explicit leave.

    private async Task AnnouncePresenceAsync(Guid uid, string status, string? text)
    {
        // Invisible users appear Offline to others (§6.9)
        var visible = string.Equals(status, "Invisible", StringComparison.OrdinalIgnoreCase) ? "Offline" : status;
        var guildIds = await guilds.GetGuildIdsAsync(uid);
        foreach (var gid in guildIds)
            await Clients.Group($"guild:{gid}").SendAsync("presence.updated", new PresenceDto(uid, visible, text));
    }
}
