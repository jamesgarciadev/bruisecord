using System.Collections.Concurrent;
using Brucecord.Application.Common;
using Brucecord.Application.Guilds;

namespace Brucecord.Application.Voice;

/// <summary>Where the voice server last saw someone, reported by its own webhooks, never by the client.</summary>
public record LiveLocation(Guid ChannelId, string Sid);

public interface IVoiceLiveStore
{
    Task SetAsync(Guid userId, LiveLocation location, CancellationToken ct = default);
    Task<LiveLocation?> GetAsync(Guid userId, CancellationToken ct = default);
    Task RemoveAsync(Guid userId, CancellationToken ct = default);
}

/// <summary>
/// One change per person at a time. Everything that decides on or changes someone's permissions reads
/// the database inside this lock, so the last saved value is the one applied. In-process: one API instance.
/// </summary>
public class UserLocks
{
    private readonly ConcurrentDictionary<Guid, SemaphoreSlim> _locks = new();

    public async Task<IDisposable> AcquireAsync(Guid userId, CancellationToken ct = default)
    {
        var gate = _locks.GetOrAdd(userId, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync(ct);
        return new Release(gate);
    }

    private sealed class Release(SemaphoreSlim gate) : IDisposable
    {
        public void Dispose() => gate.Release();
    }
}

/// <summary>Ends calls in channels that no longer exist.</summary>
public interface IVoiceCalls
{
    Task EndInChannelsAsync(Guid guildId, IReadOnlyCollection<Guid> channelIds, string reason);
}

/// <summary>
/// Makes the voice server match the database (docs/moderation-design.md, "Reconcile"). Safe to repeat.
/// Methods ending in <c>Locked</c> expect the caller to hold the person's <see cref="UserLocks"/> lock.
/// </summary>
public class VoiceEnforcer(
    IModerationRepository repo,
    IVoiceRoomAdmin server,
    IVoiceLiveStore live,
    IVoiceStateStore states,
    IRealtimeGateway gateway,
    UserLocks locks) : IVoiceCalls
{
    // ---- webhooks ----

    /// <summary>Someone connected: remember where, and correct them if an old token let in too much.</summary>
    public async Task HandleJoinedAsync(Guid userId, Guid channelId, string sid)
    {
        using var _ = await locks.AcquireAsync(userId);
        await live.SetAsync(userId, new LiveLocation(channelId, sid));
        await TryAsync(() => ReconcileLockedAsync(userId, channelId));
    }

    /// <summary>
    /// Someone disconnected. False if it was an earlier connection that has since been replaced (a second
    /// tab in the same room), in which case they are still in the call.
    /// </summary>
    public async Task<bool> HandleLeftAsync(Guid userId, Guid channelId, string? sid)
    {
        using var _ = await locks.AcquireAsync(userId);
        var known = await live.GetAsync(userId);
        if (known is not null && (sid is null ? known.ChannelId != channelId : known.Sid != sid)) return false;
        await live.RemoveAsync(userId);
        return true;
    }

    // ---- moderation ----

    /// <summary>
    /// After a flag change in <paramref name="guildId"/>: applies it to the person's call there, if any,
    /// and updates what others see. False if the voice server couldn't be reached; the sweep retries.
    /// </summary>
    public async Task<bool> ApplyFlagsLockedAsync(Guid userId, Guid guildId, bool muted, bool deafened)
    {
        var channelId = await LocateAsync(userId, guildId);
        var applied = channelId is null || await TryAsync(() => ReconcileLockedAsync(userId, channelId.Value));

        var state = await states.GetAsync(userId);
        if (state?.GuildId == guildId)
        {
            var updated = state with { ServerMute = muted || deafened, ServerDeaf = deafened };
            if (updated != state)
            {
                await states.UpsertAsync(updated);
                await gateway.VoiceStateUpdatedAsync(guildId, updated);
            }
        }
        return applied;
    }

    /// <summary>
    /// The voice channel of this server the person is in, or null. The voice server's own record wins over
    /// what the client reported.
    /// </summary>
    public async Task<Guid?> LocateAsync(Guid userId, Guid guildId)
    {
        var channelId = (await live.GetAsync(userId))?.ChannelId ?? (await states.GetAsync(userId))?.ChannelId;
        return channelId is { } id && await repo.FindChannelGuildAsync(id) == guildId ? id : null;
    }

    /// <summary>Removes the person from a channel. Throws if the voice server can't be reached.</summary>
    public async Task RemoveLockedAsync(Guid userId, Guid channelId, string reason)
    {
        await server.RemoveAsync(channelId, userId);
        await ForgetLockedAsync(userId, channelId, reason);
    }

    /// <summary>Ends the person's call in this server, e.g. after a kick. The sweep retries if it fails.</summary>
    public async Task EndInGuildLockedAsync(Guid userId, Guid guildId, string reason)
    {
        if (await LocateAsync(userId, guildId) is not { } channelId) return;
        await TryAsync(() => server.RemoveAsync(channelId, userId));
        await ForgetLockedAsync(userId, channelId, reason);
    }

    public async Task EndInChannelsAsync(Guid guildId, IReadOnlyCollection<Guid> channelIds, string reason)
    {
        var reported = await states.GetManyForGuildsAsync([guildId]);
        foreach (var channelId in channelIds)
        {
            var users = reported.Where(s => s.ChannelId == channelId).Select(s => s.UserId).ToHashSet();
            await TryAsync(async () => users.UnionWith((await server.ListAsync(channelId)).Select(p => p.UserId)));
            foreach (var userId in users)
            {
                using var _ = await locks.AcquireAsync(userId);
                await TryAsync(() => server.RemoveAsync(channelId, userId));
                await ForgetLockedAsync(userId, channelId, reason);
            }
        }
    }

    /// <summary>Re-checks someone wherever they are, e.g. after their account was disabled or deleted.</summary>
    public async Task RecheckAsync(Guid userId)
    {
        using var _ = await locks.AcquireAsync(userId);
        var channelId = (await live.GetAsync(userId))?.ChannelId ?? (await states.GetAsync(userId))?.ChannelId;
        if (channelId is { } id) await TryAsync(() => ReconcileLockedAsync(userId, id));
    }

    // ---- sweep ----

    /// <summary>
    /// Compares everyone in every call with the database and corrects the differences. Repairs failed calls
    /// and missed webhooks without any help from the person's own app.
    /// </summary>
    public async Task SweepAsync(CancellationToken ct = default)
    {
        await TryAsync(async () =>
        {
            foreach (var channelId in await server.ListRoomsAsync(ct))
                foreach (var person in await server.ListAsync(channelId, ct))
                {
                    ct.ThrowIfCancellationRequested();
                    await CheckAsync(channelId, person);
                }
        });
    }

    private async Task CheckAsync(Guid channelId, LiveParticipant person)
    {
        using var _ = await locks.AcquireAsync(person.UserId);
        var access = await repo.FindVoiceAccessAsync(channelId, person.UserId);
        if (access?.Grants != person.Grants) await TryAsync(() => ReconcileLockedAsync(person.UserId, channelId));
        if (access is null) return;

        // Our list may be older than the last webhook, so only replace a record that is really wrong.
        var seen = new LiveLocation(channelId, person.Sid);
        var known = await live.GetAsync(person.UserId);
        if (known is not null && known != seen
            && (await server.ListAsync(known.ChannelId)).Any(p => p.Sid == known.Sid)) return;
        await live.SetAsync(person.UserId, seen); // also renews its expiry
    }

    // ---- helpers ----

    private async Task ReconcileLockedAsync(Guid userId, Guid channelId)
    {
        var access = await repo.FindVoiceAccessAsync(channelId, userId);
        if (access is null) await RemoveLockedAsync(userId, channelId, "kicked");
        else await server.SetPermissionsAsync(channelId, userId, access.Grants);
    }

    private async Task ForgetLockedAsync(Guid userId, Guid channelId, string reason)
    {
        if ((await live.GetAsync(userId))?.ChannelId == channelId) await live.RemoveAsync(userId);
        // What the client reported may name another channel; they are in no call now, so it goes too.
        if (await states.GetAsync(userId) is { } state && await live.GetAsync(userId) is null)
        {
            await states.RemoveAsync(userId, state.GuildId);
            await gateway.VoiceStateUpdatedAsync(state.GuildId, state with { ChannelId = null });
        }
        await gateway.VoiceDisconnectedAsync(userId, reason);
    }

    private static async Task<bool> TryAsync(Func<Task> action)
    {
        try
        {
            await action();
            return true;
        }
        catch (VoiceServerUnavailableException)
        {
            return false; // logged where it was thrown
        }
    }
}
