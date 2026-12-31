using System.Collections.Concurrent;
using System.Collections.Immutable;
using Brucecord.Application.Common;
using Brucecord.Application.Guilds;
using Brucecord.Application.Messages;
using Brucecord.Domain;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Brucecord.Application.Voice;

/// <summary>`Sound`: may be heard. `Notify`: may be shown outside Mist, while its window is closed. Inside Mist a ring always shows.</summary>
public record RingAlert(bool Sound, bool Notify);

/// <summary>The only place that decides whether a ring may be heard. Pages and apps obey its answer and decide nothing themselves.</summary>
public static class RingRules
{
    public static RingAlert For(UserStatus status, bool inOtherCall) =>
        new(Sound: status != UserStatus.DoNotDisturb && !inOtherCall, Notify: status != UserStatus.DoNotDisturb);
}

/// <summary>One person's own view of a ring. `RemainingMs` and not a time, because their clock may be wrong. `LeavesCall`: answering ends the call they are in.</summary>
public record RingDto(Guid RingId, Guid ConversationId, AuthorDto Caller, int RemainingMs, bool Sound, bool Notify, bool LeavesCall);
public record RingAnswerDto(bool LeavesCall);

/// <summary>
/// Calls in private conversations and groups (docs/messages-design.md, section 3): rings the others for 30 seconds, and keeps the line
/// that says who called. In memory, so for one API instance; after a restart nothing rings, and the lines are still there.
/// Every change and its notices happen under the conversation's lock, or a stop could overtake its ring. Don't call this while holding
/// someone's <see cref="UserLocks"/> lock or in a database transaction.
/// </summary>
public class CallService(IServiceScopeFactory scopes, IVoiceRoomAdmin server, IVoiceLiveStore live, IRealtimeGateway gateway, TimeProvider time,
    ILogger<CallService> log)
{
    /// <summary>How long it rings, and how long the same caller has to wait before ringing the same people again.</summary>
    private static readonly TimeSpan RingTime = TimeSpan.FromSeconds(30);

    /// <param name="Waiting">Who is still being rung.</param>
    private sealed record Ring(Guid Id, Guid ConversationId, AuthorDto Caller, DateTimeOffset EndsAt, ImmutableHashSet<Guid> Waiting);

    private readonly ConcurrentDictionary<Guid, Ring> _rings = new(); // by conversation
    private readonly ConcurrentDictionary<(Guid Caller, Guid Conversation), DateTimeOffset> _lastRing = new();
    private readonly UserLocks _locks = new(); // of our own, by conversation
    private HashSet<Guid> _withoutLine = [];

    // ---- what the voice server reports ----

    public async Task HandleJoinedAsync(Guid userId, Guid roomId)
    {
        await InLockAsync(roomId, async use =>
        {
            if ((await use.Rooms.FindAsync(roomId, userId))?.Place.ConversationId is null) return; // a server's room, or they may not be here
            await StopAsync(roomId, userId);
            // Someone who was just thrown out calls nobody.
            if (await PeopleInAsync(roomId) is not { } people || people.Find(p => p.UserId == userId) is not { } arrived) return;
            if (await use.Repo.FindOpenCallAsync(roomId) is not null) return; // it is on already
            if (arrived.JoinOnly)
            {
                // The call ended while they were on their way. With others there, the news of who started it is still to come.
                if (people.All(p => p.UserId == userId)) await SendAwayAsync(roomId, userId);
                return;
            }
            if (await StartLineAsync(use, roomId, userId) is { } caller) await RingAsync(use, roomId, caller, people.Select(p => p.UserId).ToHashSet());
        });
        await RefreshAsync(userId);
    }

    /// <summary>
    /// What we remember about where they are is cleared when the voice server reports that they left, because that needs their
    /// <see cref="UserLocks"/> lock. If it fails they stay, and the sweep adds a line without a ring.
    /// </summary>
    private async Task SendAwayAsync(Guid conversationId, Guid userId)
    {
        try
        {
            await server.RemoveAsync(conversationId, userId);
        }
        catch (VoiceServerUnavailableException e)
        {
            log.LogWarning(e, "The call in {ConversationId} has ended, but {UserId} could not be removed from it", conversationId, userId);
            return;
        }
        await gateway.VoiceDisconnectedAsync(userId, conversationId, "call_ended");
    }

    public async Task HandleLeftAsync(Guid userId, Guid roomId)
    {
        await CheckAsync(roomId);
        await RefreshAsync(userId);
    }

    // ---- what people do ----

    /// <summary>Lets nobody in: they join with a pass, like everyone. 409 if the call is over, or a late answer would start a new one.</summary>
    public Task<RingAnswerDto> AnswerAsync(Guid userId, Guid conversationId) => AsMemberAsync(userId, conversationId, async use =>
    {
        await StopAsync(conversationId, userId);
        if (await use.Repo.FindOpenCallAsync(conversationId) is null) throw Ended();
        return new RingAnswerDto(await InOtherCallAsync(userId, conversationId));
    });

    /// <summary>
    /// For a pass that may join a call but not start one: 409 if no call is on. The caller of this has checked that they may be here.
    /// The call can still end before they arrive, so <see cref="HandleJoinedAsync"/> looks again.
    /// </summary>
    public Task RequireOnAsync(Guid conversationId, Guid userId) => InLockAsync(conversationId, async use =>
    {
        if (await use.Repo.FindOpenCallAsync(conversationId) is not null) return;
        // Somebody else there: it has just started. Null: unknown, and that isn't over.
        if (await PeopleInAsync(conversationId) is { } people && people.All(p => p.UserId == userId)) throw Ended();
    });

    private static AppException Ended() => new(409, "That call has ended.");

    /// <summary>Only the caller is told. Again, or too late: nobody is.</summary>
    public Task DeclineAsync(Guid userId, Guid conversationId) => AsMemberAsync(userId, conversationId, async use =>
    {
        var ring = Current(conversationId);
        if (!await StopAsync(conversationId, userId) || ring is null) return false;
        if (await use.Rooms.FindAsync(conversationId, ring.Caller.Id) is null) return false;
        await gateway.CallDeclinedAsync(ring.Caller.Id, ring.Id, conversationId, userId);
        return true;
    });

    /// <summary>What a new window of theirs has to show.</summary>
    public async Task<List<RingDto>> ListForAsync(Guid userId)
    {
        var rings = new List<RingDto>();
        using var scope = scopes.CreateScope();
        foreach (var id in _rings.Where(r => r.Value.Waiting.Contains(userId)).Select(r => r.Key).ToList())
            if (await scope.ServiceProvider.GetRequiredService<IRoomAccess>().FindAsync(id, userId) is not null
                && Current(id) is { } ring && ring.Waiting.Contains(userId))
                rings.Add(await ToDtoAsync(ring, userId, scope.ServiceProvider.GetRequiredService<IStatusRepository>()));
        return rings;
    }

    /// <summary>Their status changed, or they joined or left another call: a ring may have to become silent, or be heard after all.</summary>
    public async Task RefreshAsync(Guid userId)
    {
        foreach (var id in _rings.Where(r => r.Value.Waiting.Contains(userId)).Select(r => r.Key).ToList())
            await InLockAsync(id, async use =>
            {
                if (Current(id) is { } ring && ring.Waiting.Contains(userId) && await use.Rooms.FindAsync(id, userId) is not null)
                    await gateway.CallRingingAsync(userId, await ToDtoAsync(ring, userId, use.Statuses));
            });
    }

    // ---- when it ends ----

    /// <summary>After anything that can end a ring or a call here, also if nobody is in the call.</summary>
    public Task CheckAsync(Guid conversationId) => InLockAsync(conversationId, async use =>
    {
        var line = await use.Repo.FindOpenCallAsync(conversationId);
        if (line is null && !_rings.ContainsKey(conversationId)) return;
        var present = await PresentAsync(conversationId); // null: unknown, and that isn't gone
        if (_rings.TryGetValue(conversationId, out var ring))
        {
            if (present?.Contains(ring.Caller.Id) == false || await use.Rooms.FindAsync(conversationId, ring.Caller.Id) is null) await StopAllAsync(conversationId);
            else
                foreach (var userId in ring.Waiting)
                    if (present?.Contains(userId) == true || await use.Rooms.FindAsync(conversationId, userId) is null) await StopAsync(conversationId, userId);
        }
        if (line is not null && present is { Count: 0 }) await use.Messages.EndCallAsync(conversationId, time.GetUtcNow().UtcDateTime);
    });

    /// <summary>
    /// After an account was disabled or deleted. Looks at all their conversations and not only at the rings: one may be just starting,
    /// and then its lock is held until this person is in it.
    /// </summary>
    public async Task CheckForAsync(Guid userId)
    {
        List<Guid> theirs;
        using (var scope = scopes.CreateScope()) theirs = await scope.ServiceProvider.GetRequiredService<IRoomAccess>().ListConversationsAsync(userId);
        var rings = _rings.Values.Where(r => r.Caller.Id == userId || r.Waiting.Contains(userId)).Select(r => r.ConversationId);
        foreach (var id in theirs.Union(rings).ToList()) await CheckAsync(id);
    }

    /// <summary>Every second. Whoever joins, answers or connects later is told nothing of these anyway.</summary>
    public async Task EndExpiredAsync()
    {
        var now = time.GetUtcNow();
        foreach (var (id, ring) in _rings)
            if (ring.EndsAt <= now)
                using (await _locks.AcquireAsync(id))
                    if (Current(id) is null) await StopAllAsync(id);
        foreach (var last in _lastRing)
            if (now - last.Value >= RingTime) _lastRing.TryRemove(last);
    }

    /// <summary>Every 30 s: repairs what lost webhooks and a restart left behind.</summary>
    public async Task SweepAsync(CancellationToken ct = default)
    {
        List<Guid> open;
        using (var scope = scopes.CreateScope()) open = await scope.ServiceProvider.GetRequiredService<IMessageRepository>().ListOpenCallsAsync();
        foreach (var id in open.Union(_rings.Keys).ToList())
        {
            ct.ThrowIfCancellationRequested();
            await CheckAsync(id);
        }

        List<Guid> rooms;
        try
        {
            rooms = await server.ListRoomsAsync(ct);
        }
        catch (VoiceServerUnavailableException)
        {
            return;
        }
        // Only from the second time: the voice server lists someone a moment before it tells us, and with a line there it wouldn't ring.
        var without = new HashSet<Guid>();
        foreach (var id in rooms.Except(open))
        {
            ct.ThrowIfCancellationRequested();
            if (await AddMissingLineAsync(id, _withoutLine.Contains(id))) without.Add(id);
        }
        _withoutLine = without;
    }

    /// <summary>For a call whose start we missed. No ring: it may be long ago. True if there is no line and it wasn't added either.</summary>
    private async Task<bool> AddMissingLineAsync(Guid roomId, bool add)
    {
        var missing = false;
        await InLockAsync(roomId, async use =>
        {
            if (await use.Repo.FindOpenCallAsync(roomId) is not null || await PeopleInAsync(roomId) is not { } people) return;
            foreach (var userId in people.OrderBy(p => p.PassAt ?? DateTime.MinValue).Select(p => p.UserId))
            {
                if (await use.Rooms.FindAsync(roomId, userId) is not { } access) continue;
                if (access.Place.ConversationId is null) return; // a server's room
                missing = !add || await StartLineAsync(use, roomId, userId) is null;
                return;
            }
        });
        return missing;
    }

    // ---- helpers; all of them expect the conversation's lock ----

    private async Task RingAsync(Use use, Guid conversationId, AuthorDto caller, HashSet<Guid> present)
    {
        await StopAllAsync(conversationId);
        var now = time.GetUtcNow();
        if (_lastRing.TryGetValue((caller.Id, conversationId), out var last) && now - last < RingTime) return;
        _lastRing[(caller.Id, conversationId)] = now;

        var ring = new Ring(Guid.CreateVersion7(), conversationId, caller, now + RingTime, []);
        foreach (var userId in (await use.Rooms.ListPeopleAsync(conversationId)).Where(id => id != caller.Id && !present.Contains(id)))
        {
            if (await use.Rooms.FindAsync(conversationId, userId) is null) continue;
            _rings[conversationId] = ring = ring with { Waiting = ring.Waiting.Add(userId) };
            await gateway.CallRingingAsync(userId, await ToDtoAsync(ring, userId, use.Statuses));
        }
    }

    /// <summary>On all their devices. False if they weren't being rung.</summary>
    private async Task<bool> StopAsync(Guid conversationId, Guid userId)
    {
        if (!_rings.TryGetValue(conversationId, out var ring) || !ring.Waiting.Contains(userId)) return false;
        var left = ring.Waiting.Remove(userId);
        if (left.IsEmpty) _rings.TryRemove(conversationId, out _);
        else _rings[conversationId] = ring with { Waiting = left };
        await gateway.CallRingEndedAsync(userId, ring.Id, conversationId);
        return true;
    }

    private async Task StopAllAsync(Guid conversationId)
    {
        if (!_rings.TryRemove(conversationId, out var ring)) return;
        foreach (var userId in ring.Waiting) await gateway.CallRingEndedAsync(userId, ring.Id, conversationId);
    }

    /// <summary>The caller as others see them, or null if they lost access just now.</summary>
    private async Task<AuthorDto?> StartLineAsync(Use use, Guid conversationId, Guid callerId)
    {
        try
        {
            return (await use.Messages.StartCallAsync(callerId, conversationId, time.GetUtcNow().UtcDateTime - RingTime)).Author;
        }
        catch (AppException e) when (e.StatusCode == 404)
        {
            return null;
        }
    }

    /// <summary>The ring here, unless its time is over.</summary>
    private Ring? Current(Guid conversationId) => _rings.TryGetValue(conversationId, out var ring) && time.GetUtcNow() < ring.EndsAt ? ring : null;

    /// <summary>Asks for the saved status each time, after the ring is in <see cref="_rings"/>: a change either shows here or finds the ring.</summary>
    private async Task<RingDto> ToDtoAsync(Ring ring, Guid userId, IStatusRepository statuses)
    {
        var status = await statuses.FindAsync(userId) ?? UserStatus.Online;
        var inOtherCall = await InOtherCallAsync(userId, ring.ConversationId);
        var alert = RingRules.For(status, inOtherCall);
        var left = Math.Max(0, (int)(ring.EndsAt - time.GetUtcNow()).TotalMilliseconds);
        return new RingDto(ring.Id, ring.ConversationId, ring.Caller, left, alert.Sound, alert.Notify, inOtherCall);
    }

    private async Task<bool> InOtherCallAsync(Guid userId, Guid conversationId) => await live.GetAsync(userId) is { } at && at.ChannelId != conversationId;

    private async Task<HashSet<Guid>?> PresentAsync(Guid roomId) => (await PeopleInAsync(roomId))?.Select(p => p.UserId).ToHashSet();

    /// <summary>Null if the voice server can't be reached.</summary>
    private async Task<List<LiveParticipant>?> PeopleInAsync(Guid roomId)
    {
        try
        {
            return await server.ListAsync(roomId);
        }
        catch (VoiceServerUnavailableException)
        {
            return null;
        }
    }

    /// <summary>Made new for each change: a repository that has loaded the conversation before would give its old numbers again.</summary>
    private sealed record Use(IRoomAccess Rooms, IMessageRepository Repo, MessageService Messages, IStatusRepository Statuses);

    private async Task InLockAsync(Guid conversationId, Func<Use, Task> work)
    {
        using var _ = await _locks.AcquireAsync(conversationId);
        using var scope = scopes.CreateScope();
        var services = scope.ServiceProvider;
        await work(new Use(services.GetRequiredService<IRoomAccess>(), services.GetRequiredService<IMessageRepository>(), services.GetRequiredService<MessageService>(),
            services.GetRequiredService<IStatusRepository>()));
    }

    /// <summary>The same 404 for an outsider, a channel and an ID that doesn't exist.</summary>
    private async Task<T> AsMemberAsync<T>(Guid userId, Guid conversationId, Func<Use, Task<T>> work)
    {
        // Asked before too, so that a stranger can't make others wait for the lock.
        using (var scope = scopes.CreateScope()) await RequireAsync(scope.ServiceProvider.GetRequiredService<IRoomAccess>());
        T result = default!;
        await InLockAsync(conversationId, async use =>
        {
            await RequireAsync(use.Rooms);
            result = await work(use);
        });
        return result;

        async Task RequireAsync(IRoomAccess rooms)
        {
            if ((await rooms.FindAsync(conversationId, userId))?.Place.ConversationId is null) throw new AppException(404, "Not found.");
        }
    }
}
