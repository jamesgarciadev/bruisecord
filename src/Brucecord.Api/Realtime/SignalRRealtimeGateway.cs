using Brucecord.Application.Guilds;
using Brucecord.Application.Messages;
using Brucecord.Application.Voice;
using Brucecord.Api.Hubs;
using Microsoft.AspNetCore.SignalR;

namespace Brucecord.Api.Realtime;

/// <summary>
/// IRealtimeGateway over SignalR — broadcasts §8.2 events to guild:{id} groups.
/// Event names are the wire contract (§0.2 rule 4): domain.entity.action, past tense.
/// </summary>
public class SignalRRealtimeGateway(IHubContext<GatewayHub> hub, UserConnections connections) : IRealtimeGateway
{
    private IClientProxy Guild(Guid id) => hub.Clients.Group($"guild:{id}");

    public Task GuildCreatedAsync(GuildDto guild) => Guild(guild.Id).SendAsync("guild.created", guild);
    public Task GuildUpdatedAsync(GuildDto guild) => Guild(guild.Id).SendAsync("guild.updated", guild);
    public Task GuildDeletedAsync(Guid guildId) => Guild(guildId).SendAsync("guild.deleted", new { id = guildId });
    public Task GuildJoinedAsync(Guid userId, GuildJoinedDto payload) =>
        hub.Clients.Group($"user:{userId}").SendAsync("guild.joined", payload);

    public Task VoiceDisconnectedAsync(Guid userId, Guid channelId, string reason) =>
        hub.Clients.Group($"user:{userId}").SendAsync("voice.disconnected", new { channelId, reason });

    public Task VoiceMovedAsync(Guid userId, Guid fromChannelId, Guid toChannelId) =>
        hub.Clients.Group($"user:{userId}").SendAsync("voice.moved", new { fromChannelId, toChannelId });

    public Task LockInUpdatedAsync(Guid guildId, LockInChannelDto channel) => Guild(guildId).SendAsync("lockin.updated", channel);
    public Task LockInInvitedAsync(Guid userId, LockInInvitedDto invitation) =>
        hub.Clients.Group($"user:{userId}").SendAsync("lockin.invited", invitation);

    public Task MessageAsync(Guid guildId, string notice, MessageDto message) => Guild(guildId).SendAsync(notice, message);
    public Task ConversationResetAsync(Guid guildId, Guid conversationId) => Guild(guildId).SendAsync("conversation.reset", new { conversationId });

    public Task AuditEntryCreatedAsync(IReadOnlyCollection<Guid> userIds, AuditLogEntryDto entry) =>
        hub.Clients.Groups(userIds.Select(id => $"user:{id}")).SendAsync("audit.entry.created", entry);

    public Task JoinGuildAsync(Guid userId, Guid guildId) => Task.WhenAll(
        connections.Of(userId).Select(c => hub.Groups.AddToGroupAsync(c, $"guild:{guildId}")));
    public Task LeaveGuildAsync(Guid userId, Guid guildId) => Task.WhenAll(
        connections.Of(userId).Select(c => hub.Groups.RemoveFromGroupAsync(c, $"guild:{guildId}")));

    public Task MemberAddedAsync(Guid guildId, MemberDto member) => Guild(guildId).SendAsync("guild.member.added", member);
    public Task MemberUpdatedAsync(Guid guildId, MemberDto member) => Guild(guildId).SendAsync("guild.member.updated", member);
    public Task MemberRemovedAsync(Guid guildId, MemberDto member) => Guild(guildId).SendAsync("guild.member.removed", member);

    public Task ChannelCreatedAsync(ChannelDto channel) => Guild(channel.GuildId).SendAsync("channel.created", channel);
    public Task ChannelUpdatedAsync(ChannelDto channel) => Guild(channel.GuildId).SendAsync("channel.updated", channel);
    public Task ChannelDeletedAsync(Guid guildId, Guid channelId) => Guild(guildId).SendAsync("channel.deleted", new { id = channelId, guildId });

    public Task PresenceUpdatedAsync(Guid guildId, PresenceDto presence) => Guild(guildId).SendAsync("presence.updated", presence);

    public Task VoiceStateUpdatedAsync(Guid guildId, VoiceStateDto state) => Guild(guildId).SendAsync("voice.state.updated", state);
}
