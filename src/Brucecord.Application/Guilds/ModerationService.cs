using System.Text.Json;
using Brucecord.Application.Common;
using Brucecord.Application.Voice;
using Brucecord.Domain;

namespace Brucecord.Application.Guilds;

/// <summary>Someone allowed in a voice channel, and what they may do there.</summary>
public record VoiceAccess(VoiceGrants Grants);

/// <summary>`Applied` false: saved, but the voice server couldn't be reached yet. The sweep retries.</summary>
public record MemberUpdateResult(MemberDto Member, bool Applied);

public record AuditLogEntryDto(Guid Id, Guid ActorId, string Action, Guid? TargetUserId, Guid? ChannelId,
    string? Reason, JsonElement Changes, DateTime CreatedAt);

public record AuditQuery(Guid? Actor, string? Action, Guid? ChannelId, Guid? Before);

/// <summary>Shares its unit of work with <see cref="IGuildsRepository"/>: that one's SaveChanges saves both.</summary>
public interface IModerationRepository
{
    /// <summary>Always reads the database. Null: no such channel, not a member, or a disabled account.</summary>
    Task<VoiceAccess?> FindVoiceAccessAsync(Guid channelId, Guid userId);
    /// <summary>Those of <paramref name="channelIds"/> that belong to this guild.</summary>
    Task<List<Guid>> OnlyChannelsOfAsync(Guid guildId, List<Guid> channelIds);
    void AddAudit(AuditLogEntry entry);
    /// <summary>Newest first. <paramref name="limitedTo"/>: only voice actions and this person's own.</summary>
    Task<List<AuditLogEntry>> ListAuditAsync(Guid guildId, AuditQuery query, Guid? limitedTo, int limit, CancellationToken ct = default);
    Task<int> DeleteAuditBeforeAsync(DateTime cutoff, CancellationToken ct = default);
    Task<MemberRestriction?> FindRestrictionAsync(Guid guildId, Guid userId, CancellationToken ct = default);
    void AddRestriction(MemberRestriction restriction);
    void RemoveRestriction(MemberRestriction restriction);
    Task RemoveInvitesByAsync(Guid guildId, Guid creatorId, CancellationToken ct = default);
}

/// <summary>§10.7 action names.</summary>
public static class AuditActions
{
    public const string Mute = "member.server_mute";
    public const string Unmute = "member.server_unmute";
    public const string Deafen = "member.server_deafen";
    public const string Undeafen = "member.server_undeafen";
    public const string Disconnect = "member.voice_disconnect";
    public const string Kick = "member.kick";
    public const string RoleUpdate = "member.role_update";

    public static readonly string[] Voice = [Mute, Unmute, Deafen, Undeafen, Disconnect];
}

/// <summary>
/// Changes to members (§10). Each works under the target's lock, saves the change and its audit entry
/// together, and only then touches the voice server. Once saved, it no longer stops if the request is cancelled.
/// </summary>
public class ModerationService(
    IGuildsRepository repo,
    IModerationRepository moderation,
    IRealtimeGateway gateway,
    PresenceService presence,
    VoiceEnforcer voice,
    UserLocks locks)
{
    private const int AuditPage = 50;

    /// <summary>Nickname (self or Moderator+), role (Admin+), server mute/deafen (Moderator+).</summary>
    public async Task<MemberUpdateResult> UpdateMemberAsync(Guid actorId, Guid guildId, Guid targetId,
        UpdateMemberRequest req, string? reason, CancellationToken ct = default)
    {
        using var _ = await locks.AcquireAsync(targetId, ct);
        var (actor, target) = await LoadAsync(actorId, guildId, targetId, ct);

        if (req.Nickname is not null)
        {
            if (targetId != actorId) RequireRank(actor, target, GuildRole.Moderator);
            var nick = req.Nickname.Trim();
            if (nick.Length is < 1 or > 32) throw new AppException(400, "Nickname must be 1–32 characters.");
            target.Nickname = nick;
        }

        if (req.Role is not null)
        {
            if (!Enum.TryParse<GuildRole>(req.Role, ignoreCase: true, out var role) || !Enum.IsDefined(role) || role == GuildRole.Owner)
                throw new AppException(400, "Invalid role. Owner cannot be assigned here.");
            RequireRank(actor, target, GuildRole.Admin);
            if (!GuildPerms.CanGrant(actor.Role, role)) throw new AppException(403, "You can only grant roles lower than your own.");
            if (role != target.Role)
            {
                Log(actor, target, AuditActions.RoleUpdate, reason, new { before = target.Role.ToString(), after = role.ToString() });
                target.Role = role;
            }
        }

        // Applied even when nothing changed, so repeating a request retries it and `Applied` is always true to life.
        var flagsSent = req.ServerMuted is not null || req.ServerDeafened is not null;
        if (flagsSent)
        {
            RequireRank(actor, target, GuildRole.Moderator);
            if (req.ServerMuted is { } mute && mute != target.IsServerMuted)
            {
                target.IsServerMuted = mute;
                Log(actor, target, mute ? AuditActions.Mute : AuditActions.Unmute, reason);
            }
            if (req.ServerDeafened is { } deafen && deafen != target.IsServerDeafened)
            {
                target.IsServerDeafened = deafen;
                Log(actor, target, deafen ? AuditActions.Deafen : AuditActions.Undeafen, reason);
            }
        }

        var changed = await repo.SaveChangesAsync(ct) > 0;
        var applied = !flagsSent
            || await voice.ApplyFlagsLockedAsync(targetId, guildId, target.IsServerMuted, target.IsServerDeafened);
        var dto = await ToDtoAsync(target);
        if (changed) await gateway.MemberUpdatedAsync(guildId, dto);
        return new MemberUpdateResult(dto, applied);
    }

    /// <summary>Removes someone from their call. Not a ban: they can come straight back.</summary>
    public async Task DisconnectAsync(Guid actorId, Guid guildId, Guid targetId, string? reason, CancellationToken ct = default)
    {
        using var _ = await locks.AcquireAsync(targetId, ct);
        var (actor, target) = await LoadAsync(actorId, guildId, targetId, ct);
        RequireRank(actor, target, GuildRole.Moderator);
        var (ended, complete) = await voice.EndInGuildLockedAsync(targetId, guildId, "disconnected");
        foreach (var channelId in ended)
        {
            var channel = await repo.FindChannelAsync(channelId, CancellationToken.None);
            Log(actor, target, AuditActions.Disconnect, reason, new { channel = channel?.Name }, channelId);
        }
        await repo.SaveChangesAsync(CancellationToken.None);
        if (!complete) throw new AppException(502, "The voice server can't be reached. They may still be in the call.");
        if (ended.Count == 0) throw new AppException(409, "That person isn't in a voice channel here.");
    }

    /// <summary>Removes the member and the invites they made. Also not a ban.</summary>
    public async Task KickAsync(Guid actorId, Guid guildId, Guid targetId, string? reason, CancellationToken ct = default)
    {
        using var _ = await locks.AcquireAsync(targetId, ct);
        var (actor, target) = await LoadAsync(actorId, guildId, targetId, ct);
        RequireRank(actor, target, GuildRole.Admin);
        await moderation.RemoveInvitesByAsync(guildId, targetId, ct);
        Log(actor, target, AuditActions.Kick, reason);
        await RemoveAsync(target, "kicked", ct);
    }

    /// <summary>§6.2: the Owner must transfer ownership or delete the guild instead.</summary>
    public async Task LeaveAsync(Guid userId, Guid guildId, CancellationToken ct = default)
    {
        using var _ = await locks.AcquireAsync(userId, ct);
        var member = await repo.FindMembershipAsync(guildId, userId, ct)
                     ?? throw new AppException(404, "You are not a member of this guild.");
        if (member.Role == GuildRole.Owner)
            throw new AppException(400, "Owner cannot leave — transfer ownership or delete the guild first.");
        await RemoveAsync(member, "left", ct);
    }

    /// <summary>§10.2: Admin+ sees everything; a Moderator sees voice actions and their own.</summary>
    public async Task<List<AuditLogEntryDto>> ListAuditAsync(Guid actorId, Guid guildId, AuditQuery query, CancellationToken ct = default)
    {
        var actor = await repo.FindMembershipAsync(guildId, actorId, ct);
        if (actor is null || !GuildPerms.AtLeast(actor.Role, GuildRole.Moderator))
            throw new AppException(403, "Only Moderator+ can view the audit log.");
        var limitedTo = GuildPerms.AtLeast(actor.Role, GuildRole.Admin) ? (Guid?)null : actorId;
        var entries = await moderation.ListAuditAsync(guildId, query, limitedTo, AuditPage, ct);
        return entries.Select(e => new AuditLogEntryDto(e.Id, e.ActorId, e.Action, e.TargetUserId, e.ChannelId,
            e.Reason, JsonSerializer.Deserialize<JsonElement>(e.Changes), e.CreatedAt)).ToList();
    }

    // ---- helpers ----

    private async Task<(GuildMember Actor, GuildMember Target)> LoadAsync(Guid actorId, Guid guildId, Guid targetId, CancellationToken ct)
    {
        var actor = await repo.FindMembershipAsync(guildId, actorId, ct)
                    ?? throw new AppException(403, "You are not a member of this guild.");
        var target = await repo.FindMembershipAsync(guildId, targetId, ct)
                     ?? throw new AppException(404, "Member not found.");
        return (actor, target);
    }

    private static void RequireRank(GuildMember actor, GuildMember target, GuildRole min)
    {
        if (!GuildPerms.AtLeast(actor.Role, min)) throw new AppException(403, $"Requires {min} role.");
        if (actor.UserId == target.UserId || !GuildPerms.CanActOn(actor.Role, target.Role))
            throw new AppException(403, "You can only act on lower-ranked members.");
    }

    private async Task RemoveAsync(GuildMember member, string reason, CancellationToken ct)
    {
        var (guildId, userId) = (member.GuildId, member.UserId);
        // A mute must not be shaken off by leaving and coming back (InviteService restores it).
        if (member.IsServerMuted || member.IsServerDeafened)
            moderation.AddRestriction(new MemberRestriction
            {
                GuildId = guildId, UserId = userId,
                IsServerMuted = member.IsServerMuted, IsServerDeafened = member.IsServerDeafened,
            });
        var dto = member.ToDto("Offline");
        repo.RemoveMembership(member);
        await repo.SaveChangesAsync(ct);

        await gateway.MemberRemovedAsync(guildId, dto); // they hear this too, and nothing after it
        await gateway.LeaveGuildAsync(userId, guildId);
        await voice.EndInGuildLockedAsync(userId, guildId, reason);
    }

    private async Task<MemberDto> ToDtoAsync(GuildMember member)
    {
        var seen = await presence.GetManyAsync([member.UserId]);
        return member.ToDto(PresenceService.Compute(seen.GetValueOrDefault(member.UserId)));
    }

    /// <summary>Names are kept as they are now, so the entry still reads well after an account is deleted.</summary>
    private void Log(GuildMember actor, GuildMember target, string action, string? reason, object? details = null, Guid? channelId = null)
    {
        var changes = new Dictionary<string, object?> { ["actor"] = NameOf(actor), ["target"] = NameOf(target) };
        foreach (var p in details?.GetType().GetProperties() ?? []) changes[p.Name] = p.GetValue(details);
        moderation.AddAudit(new AuditLogEntry
        {
            GuildId = target.GuildId, ActorId = actor.UserId, Action = action, TargetUserId = target.UserId,
            ChannelId = channelId, Reason = reason, Changes = JsonSerializer.Serialize(changes),
        });
    }

    private static string NameOf(GuildMember m) => m.Nickname ?? m.User.DisplayName ?? m.User.Username;
}
