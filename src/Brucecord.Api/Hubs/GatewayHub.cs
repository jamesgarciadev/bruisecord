using System.Security.Claims;
using Brucecord.Application.Guilds;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.SignalR;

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
    ILogger<GatewayHub> logger) : Hub
{
    private Guid UserId => Guid.Parse(Context.User!.FindFirstValue(ClaimTypes.NameIdentifier)
        ?? throw new HubException("unauthenticated"));

    public override async Task OnConnectedAsync()
    {
        var uid = UserId;
        await Groups.AddToGroupAsync(Context.ConnectionId, $"user:{uid}");

        var guildIds = await guilds.GetGuildIdsAsync(uid);
        foreach (var gid in guildIds)
            await Groups.AddToGroupAsync(Context.ConnectionId, $"guild:{gid}");

        await presence.ConnectAsync(uid);

        // §8.2 ready payload
        var snapshot = await ready.BuildAsync(uid);
        await Clients.Caller.SendAsync("ready", snapshot);

        // Tell guild-mates this user came online
        await AnnouncePresenceAsync(uid, snapshot.User.Status, snapshot.User.CustomStatusText);
        logger.LogInformation("Gateway connected: {User} ({Conn})", uid, Context.ConnectionId);
    }

    public override async Task OnDisconnectedAsync(Exception? exception)
    {
        var uid = UserId;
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
    }

    /// <summary>presence.activity { idle }</summary>
    public async Task PresenceActivity(bool idle)
    {
        var uid = UserId;
        await presence.SetIdleAsync(uid, idle);
        var guildIds = await guilds.GetGuildIdsAsync(uid);
        foreach (var gid in guildIds)
            await Clients.Group($"guild:{gid}").SendAsync("presence.updated",
                new PresenceDto(uid, idle ? "Idle" : "Online", null));
    }

    /// <summary>heartbeat {} — client every 15 s; connection liveness is SignalR's job, this just acks.</summary>
    public Task Heartbeat() => Task.CompletedTask;

    // Voice (§6.3) and typing/soundboard (§6.8) hub methods land in Phase 2/3 — left out deliberately,
    // clients must not call them yet.

    private async Task AnnouncePresenceAsync(Guid uid, string status, string? text)
    {
        // Invisible users appear Offline to others (§6.9)
        var visible = string.Equals(status, "Invisible", StringComparison.OrdinalIgnoreCase) ? "Offline" : status;
        var guildIds = await guilds.GetGuildIdsAsync(uid);
        foreach (var gid in guildIds)
            await Clients.Group($"guild:{gid}").SendAsync("presence.updated", new PresenceDto(uid, visible, text));
    }
}
