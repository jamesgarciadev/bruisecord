using System.Collections.Concurrent;
using Brucecord.Application.Common;
using Brucecord.Application.Guilds;
using Brucecord.Application.Pairing;
using Microsoft.Extensions.Options;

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
    private readonly ConcurrentDictionary<(Guid Guild, Guid User), byte> _moves = new();

    public async Task<IDisposable> AcquireAsync(Guid userId, CancellationToken ct = default)
    {
        var gate = _locks.GetOrAdd(userId, _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync(ct);
        return new Release(gate);
    }

    /// <summary>
    /// Claims the right to move someone within a guild until <see cref="EndMove"/>. A move outlasts the lock,
    /// and two at once would send the person to two places.
    /// </summary>
    public bool TryBeginMove(Guid guildId, Guid userId) => _moves.TryAdd((guildId, userId), 0);
    public void EndMove(Guid guildId, Guid userId) => _moves.TryRemove((guildId, userId), out byte _);

    private sealed class Release(SemaphoreSlim gate) : IDisposable
    {
        public void Dispose() => gate.Release();
    }
}

/// <summary>Ends calls that can't go on after a server or its channels changed.</summary>
public interface IVoiceCalls
{
    Task EndInChannelsAsync(Guid guildId, IReadOnlyCollection<Guid> channelIds, string reason);
    /// <summary>
    /// After anything that can end the last server two people share: checks both sides of each private call these people have.
    /// Don't hold anyone's lock; this takes the other person's too.
    /// </summary>
    Task RecheckPrivateAsync(IReadOnlyCollection<Guid> userIds);
}

/// <summary>
/// Makes the voice server match the database (docs/moderation-design.md, "Reconcile"). Safe to repeat.
/// Methods ending in <c>Locked</c> expect the caller to hold the person's <see cref="UserLocks"/> lock.
/// </summary>
public class VoiceEnforcer(
    IRoomAccess access,
    IModerationRepository repo,
    IVoiceRoomAdmin server,
    IVoiceLiveStore live,
    IVoiceStateStore states,
    VoiceNews news,
    IRealtimeGateway gateway,
    IDeviceRepository devices,
    IOptions<PairingOptions> pairing,
    UserLocks locks,
    CallService rings) : IVoiceCalls
{
    // ---- webhooks ----

    /// <summary>Someone connected: remember where, and correct them if an old token let in too much.</summary>
    public async Task HandleJoinedAsync(Guid userId, Guid channelId, string sid)
    {
        using var _ = await locks.AcquireAsync(userId);
        await live.SetAsync(userId, new LiveLocation(channelId, sid));
        await TryAsync(async () =>
        {
            // A pass outlives its device by up to two minutes.
            var person = (await server.ListAsync(channelId)).FirstOrDefault(p => p.UserId == userId);
            if (person is not null && !await MayStayAsync(person)) await RemoveLockedAsync(userId, channelId, DeviceRemoved);
            else await ReconcileLockedAsync(userId, channelId);
        });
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
    /// The person's calls right now, asked from the voice server: they can be in several rooms at once, so
    /// remembering one place isn't enough. Someone joining after this is checked by their joined webhook.
    /// </summary>
    private async Task<List<Guid>> FindCallsAsync(Guid userId, Guid? guildId = null)
    {
        var rooms = await server.ListRoomsAsync();
        if (guildId is { } id) rooms = await repo.OnlyChannelsOfAsync(id, rooms);
        var calls = new List<Guid>();
        foreach (var room in rooms)
            if ((await server.ListAsync(room)).Any(p => p.UserId == userId)) calls.Add(room);
        return calls;
    }

    /// <summary>
    /// After a flag change in <paramref name="guildId"/>: applies it to every call the person is in there,
    /// and updates what others see. True only if every call to the voice server worked; the sweep retries.
    /// </summary>
    public async Task<bool> ApplyFlagsLockedAsync(Guid userId, Guid guildId, bool muted, bool deafened)
    {
        var applied = await ForEachCallAsync(userId, guildId, channelId => ReconcileLockedAsync(userId, channelId));

        await UpdateStateAsync(userId, s => s.GuildId == guildId, s => s with { ServerMute = muted || deafened, ServerDeaf = deafened });
        return applied;
    }

    /// <summary>After a Room Mute change: the same, for that channel only. Their other calls are left alone.</summary>
    public async Task<bool> ApplyRoomMuteLockedAsync(Guid userId, Guid channelId, bool muted)
    {
        var applied = await TryAsync(() => ReconcileLockedAsync(userId, channelId)); // fine if they aren't in it
        await UpdateStateAsync(userId, s => s.ChannelId == channelId, s => s with { RoomMute = muted });
        return applied;
    }

    /// <summary>Changes what others see about someone in a call.</summary>
    private async Task UpdateStateAsync(Guid userId, Func<VoiceStateDto, bool> matches, Func<VoiceStateDto, VoiceStateDto> change)
    {
        if (await states.GetAsync(userId) is not { } state || !matches(state)) return;
        var updated = change(state);
        if (updated == state) return;
        await states.UpsertAsync(updated);
        await news.TellAsync(updated);
    }

    /// <summary>
    /// Ends every call the person is in in this server. Returns the channels they were removed from, and
    /// whether that was all of them; the sweep only retries for people who no longer have access.
    /// </summary>
    public async Task<(List<Guid> Ended, bool Complete)> EndInGuildLockedAsync(Guid userId, Guid guildId, string reason)
    {
        var ended = new List<Guid>();
        var complete = await ForEachCallAsync(userId, guildId, async channelId =>
        {
            await RemoveLockedAsync(userId, channelId, reason);
            ended.Add(channelId);
        });
        // What the client reported may name another channel here; they are in no call here now.
        if (complete) await ForgetStateAsync(userId, s => s.GuildId == guildId);
        return (ended, complete);
    }

    /// <summary>Ends one particular connection, if it is still the one in that channel.</summary>
    public async Task RemoveConnectionAsync(Guid userId, Guid channelId, string sid, string reason)
    {
        using var _ = await locks.AcquireAsync(userId);
        if ((await server.ListAsync(channelId)).Any(p => p.UserId == userId && p.Sid == sid))
            await RemoveLockedAsync(userId, channelId, reason);
    }

    /// <summary>Ends calls made from these devices, and all of <paramref name="userId"/>'s. The sweep retries failures.</summary>
    public Task EndOnDevicesAsync(IReadOnlyCollection<Guid> removed, Guid? userId) => TryAsync(async () =>
    {
        bool Affected(LiveParticipant p) => p.UserId == userId || (p.DeviceId is { } d && removed.Contains(d));
        foreach (var channelId in await server.ListRoomsAsync())
            foreach (var person in (await server.ListAsync(channelId)).Where(Affected))
            {
                using var _ = await locks.AcquireAsync(person.UserId);
                // Again inside the lock: they may be back from another device by now.
                if ((await server.ListAsync(channelId)).Any(p => p.UserId == person.UserId && Affected(p)))
                    await TryAsync(() => RemoveLockedAsync(person.UserId, channelId, DeviceRemoved));
            }
    });

    /// <summary>Tries every call even if one fails. True if all worked.</summary>
    private async Task<bool> ForEachCallAsync(Guid userId, Guid? guildId, Func<Guid, Task> action)
    {
        var calls = new List<Guid>();
        var ok = await TryAsync(async () => calls = await FindCallsAsync(userId, guildId));
        foreach (var channelId in calls) ok &= await TryAsync(() => action(channelId));
        return ok;
    }

    public async Task EndInChannelsAsync(Guid guildId, IReadOnlyCollection<Guid> channelIds, string reason)
    {
        var reported = await states.GetManyAsync([new Place(guildId, null)]);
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

    /// <summary>Re-checks someone in every call they are in, e.g. after their account was disabled or deleted.</summary>
    public async Task RecheckAsync(Guid userId)
    {
        using (await locks.AcquireAsync(userId))
            await ForEachCallAsync(userId, null, channelId => ReconcileLockedAsync(userId, channelId));
        await rings.CheckForAsync(userId);
    }

    // ---- private conversations and groups ----

    public async Task RecheckPrivateAsync(IReadOnlyCollection<Guid> userIds) => await RecheckRoomsAsync(await access.ListPrivateAsync(userIds));

    /// <summary>Everyone in the calls of these conversations, also ones that were deleted.</summary>
    public async Task RecheckRoomsAsync(IReadOnlyCollection<Guid> conversationIds)
    {
        if (conversationIds.Count == 0) return;
        var open = new List<Guid>();
        await TryAsync(async () => open = await server.ListRoomsAsync());
        foreach (var id in conversationIds)
        {
            var users = (await states.GetManyAsync([new Place(null, id)])).Select(s => s.UserId).ToHashSet();
            if (open.Contains(id)) await TryAsync(async () => users.UnionWith((await server.ListAsync(id)).Select(p => p.UserId)));
            foreach (var userId in users) await EndUnlessAllowedAsync(userId, id);
            await rings.CheckAsync(id); // also if nobody is in the call: someone may be rung
        }
    }

    /// <summary>Ends their call in this conversation, and its ring, unless they may be in it.</summary>
    public async Task RecheckInAsync(Guid userId, Guid conversationId)
    {
        await EndUnlessAllowedAsync(userId, conversationId);
        await rings.CheckAsync(conversationId);
    }

    private async Task EndUnlessAllowedAsync(Guid userId, Guid conversationId)
    {
        using var _ = await locks.AcquireAsync(userId);
        if (await access.FindAsync(conversationId, userId) is not null) return;
        if (!await TryAsync(() => RemoveLockedAsync(userId, conversationId, "kicked")))
            await ForgetStateAsync(userId, s => s.ConversationId == conversationId); // the sweep ends the call itself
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
        if (!await MayStayAsync(person))
        {
            await TryAsync(() => RemoveLockedAsync(person.UserId, channelId, DeviceRemoved));
            return;
        }
        var allowed = await access.FindAsync(channelId, person.UserId);
        if (allowed?.Grants != person.Grants) await TryAsync(() => ReconcileLockedAsync(person.UserId, channelId));
        if (allowed is null) return;

        // Our list may be older than the last webhook, so only replace a record that is really wrong.
        var seen = new LiveLocation(channelId, person.Sid);
        var known = await live.GetAsync(person.UserId);
        if (known is not null && known != seen
            && (await server.ListAsync(known.ChannelId)).Any(p => p.Sid == known.Sid)) return;
        await live.SetAsync(person.UserId, seen); // also renews its expiry
    }

    // ---- helpers ----

    private const string DeviceRemoved = "device_removed";

    private async Task<bool> MayStayAsync(LiveParticipant person) =>
        (person.DeviceId is { } id ? await devices.IsActiveAsync(id) : !pairing.Value.Required)
        && !await devices.WereLoginsEndedAsync(person.UserId, person.PassAt ?? DateTime.UnixEpoch);

    private async Task ReconcileLockedAsync(Guid userId, Guid channelId)
    {
        var allowed = await access.FindAsync(channelId, userId);
        if (allowed is null) await RemoveLockedAsync(userId, channelId, "kicked");
        else await server.SetPermissionsAsync(channelId, userId, allowed.Grants);
    }

    private async Task RemoveLockedAsync(Guid userId, Guid channelId, string reason)
    {
        await server.RemoveAsync(channelId, userId);
        await ForgetLockedAsync(userId, channelId, reason);
    }

    private async Task ForgetLockedAsync(Guid userId, Guid channelId, string reason)
    {
        if ((await live.GetAsync(userId))?.ChannelId == channelId) await live.RemoveAsync(userId);
        await ForgetStateAsync(userId, s => s.ChannelId == channelId);
        await gateway.VoiceDisconnectedAsync(userId, channelId, reason);
    }

    private async Task ForgetStateAsync(Guid userId, Func<VoiceStateDto, bool> matches)
    {
        if (await states.GetAsync(userId) is not { } state || !matches(state)) return;
        await states.RemoveAsync(userId, state.Place());
        await news.TellAsync(state with { ChannelId = null });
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
