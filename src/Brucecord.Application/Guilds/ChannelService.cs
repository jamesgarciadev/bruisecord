using System.Text.RegularExpressions;
using Brucecord.Application.Common;
using Brucecord.Application.Voice;
using Brucecord.Domain;

namespace Brucecord.Application.Guilds;

public partial class ChannelService(IGuildsRepository repo, IRealtimeGateway gateway, GuildService guilds, IVoiceCalls voice)
{
    // Text channels: lowercase-kebab (§5.4). Voice/category: free text 1–100.
    [GeneratedRegex("^[a-z0-9]+(-[a-z0-9]+)*$")]
    private static partial Regex KebabRegex();

    public async Task<List<ChannelDto>> ListAsync(Guid actorId, Guid guildId, CancellationToken ct = default)
    {
        if (await guilds.RequireMembershipAsync(actorId, guildId, ct) is null)
            throw new AppException(403, "You are not a member of this guild.");
        var channels = await repo.ListChannelsForGuildAsync(guildId, ct);
        return channels.Select(c => c.ToDto()).OrderBy(c => c.Type).ThenBy(c => c.Position).ToList();
    }

    /// <summary>§10.2: create channels — Admin+.</summary>
    public async Task<ChannelDto> CreateAsync(Guid actorId, Guid guildId, CreateChannelRequest req, CancellationToken ct = default)
    {
        await RequireAdminOfGuildAsync(actorId, guildId, ct);
        if (!TryParseType(req.Type, out var type))
            throw new AppException(400, "Channel type must be 'text', 'voice', or 'category'.");

        var name = ValidateName(req.Name, type);
        var all = await repo.ListChannelsForGuildAsync(guildId, ct);
        var position = req.Position ?? (all.Where(c => c.Type == type).DefaultIfEmpty().Max(c => c?.Position ?? -1) + 1);

        var channel = new Channel
        {
            GuildId = guildId, Type = type, Name = name, Position = position, ParentId = req.ParentId,
            Bitrate = req.Bitrate is > 0 ? Math.Clamp(req.Bitrate.Value, 8000, 128000) : 64000,
            UserLimit = type == ChannelType.Voice ? (req.UserLimit is > 0 ? Math.Min(req.UserLimit.Value, 99) : null) : null,
        };
        await repo.AddChannelAsync(channel, ct);
        await repo.SaveChangesAsync(ct);
        await gateway.ChannelCreatedAsync(channel.ToDto());
        return channel.ToDto();
    }

    public async Task<ChannelDto> UpdateAsync(Guid actorId, Guid channelId, UpdateChannelRequest req, CancellationToken ct = default)
    {
        var channel = await repo.FindChannelAsync(channelId, ct) ?? throw new AppException(404, "Channel not found.");
        await RequireAdminOfGuildAsync(actorId, channel.GuildId, ct);

        if (req.Name is not null) channel.Name = ValidateName(req.Name, channel.Type);
        if (req.ParentId.HasValue) channel.ParentId = req.ParentId;
        if (req.Position.HasValue) channel.Position = req.Position.Value;
        if (channel.Type == ChannelType.Voice)
        {
            if (req.UserLimit.HasValue) channel.UserLimit = req.UserLimit.Value > 0 ? Math.Min(req.UserLimit.Value, 99) : null;
            if (req.Bitrate.HasValue) channel.Bitrate = Math.Clamp(req.Bitrate.Value, 8000, 128000);
            if (req.IsLocked.HasValue) channel.IsLocked = req.IsLocked.Value;
            if (req.VideoEnabled.HasValue) channel.VideoEnabled = req.VideoEnabled.Value;
            if (req.StreamingEnabled.HasValue) channel.StreamingEnabled = req.StreamingEnabled.Value;
            if (req.SoundboardEnabled.HasValue) channel.SoundboardEnabled = req.SoundboardEnabled.Value;
            if (req.RequirePushToTalk.HasValue) channel.RequirePushToTalk = req.RequirePushToTalk.Value;
        }
        if (channel.Type == ChannelType.Text)
        {
            if (req.SlowModeSeconds.HasValue) channel.SlowModeSeconds = Math.Max(0, req.SlowModeSeconds.Value);
            if (req.IsReadOnly.HasValue) channel.IsReadOnly = req.IsReadOnly.Value;
        }
        await repo.SaveChangesAsync(ct);
        await gateway.ChannelUpdatedAsync(channel.ToDto());
        return channel.ToDto();
    }

    /// <summary>§6.2: deleting a category deletes its children and ends the calls in them.</summary>
    public async Task DeleteAsync(Guid actorId, Guid channelId, CancellationToken ct = default)
    {
        var channel = await repo.FindChannelAsync(channelId, ct) ?? throw new AppException(404, "Channel not found.");
        await RequireAdminOfGuildAsync(actorId, channel.GuildId, ct);
        var guildId = channel.GuildId;
        var removed = new List<Channel> { channel };
        if (channel.Type == ChannelType.Category)
        {
            var children = (await repo.ListChannelsForGuildAsync(guildId, ct)).Where(c => c.ParentId == channelId).ToList();
            foreach (var child in children) { repo.RemoveChannel(child); removed.Add(child); }
        }
        repo.RemoveChannel(channel);
        await repo.SaveChangesAsync(ct);
        // Notify clients about every removed row — a category cascade used to
        // leave child channels visible until the next refresh.
        foreach (var c in removed) await gateway.ChannelDeletedAsync(guildId, c.Id);
        await voice.EndInChannelsAsync(guildId,
            removed.Where(c => c.Type == ChannelType.Voice).Select(c => c.Id).ToList(), "channel_deleted");
    }

    /// <summary>§9: bulk reorder [{id, position, parentId}].</summary>
    public async Task<List<ChannelDto>> ReorderAsync(Guid actorId, Guid guildId, List<ReorderChannelItem> items, CancellationToken ct = default)
    {
        await RequireAdminOfGuildAsync(actorId, guildId, ct);
        var channels = (await repo.ListChannelsForGuildAsync(guildId, ct)).ToDictionary(c => c.Id);
        var updated = new List<ChannelDto>();
        foreach (var item in items)
        {
            if (!channels.TryGetValue(item.Id, out var channel))
                throw new AppException(400, $"Channel {item.Id} not found in this guild.");
            channel.Position = item.Position;
            if (item.ParentId != channel.ParentId) channel.ParentId = item.ParentId;
            updated.Add(channel.ToDto());
        }
        await repo.SaveChangesAsync(ct);
        foreach (var dto in updated) await gateway.ChannelUpdatedAsync(dto);
        return updated;
    }

    // --- helpers ---

    private static bool TryParseType(string? raw, out ChannelType type)
    {
        switch ((raw ?? "").Trim().ToLowerInvariant())
        {
            case "text": type = ChannelType.Text; return true;
            case "voice": type = ChannelType.Voice; return true;
            case "category": type = ChannelType.Category; return true;
            default: type = ChannelType.Text; return false;
        }
    }

    private static string ValidateName(string? raw, ChannelType type)
    {
        var name = (raw ?? "").Trim();
        if (type == ChannelType.Text)
        {
            name = name.ToLowerInvariant();
            if (!KebabRegex().IsMatch(name) || name.Length is < 1 or > 100)
                throw new AppException(400, "Text channel names must be lowercase-kebab (e.g. 'general-chat').");
        }
        else if (name.Length is < 1 or > 100)
            throw new AppException(400, "Channel name must be 1–100 characters.");
        return name;
    }

    private async Task RequireAdminOfGuildAsync(Guid userId, Guid guildId, CancellationToken ct)
    {
        var member = await guilds.RequireMembershipAsync(userId, guildId, ct)
                     ?? throw new AppException(403, "You are not a member of this guild.");
        if (!GuildPerms.AtLeast(member.Role, GuildRole.Admin))
            throw new AppException(403, "Channel management requires Admin+.");
    }
}
