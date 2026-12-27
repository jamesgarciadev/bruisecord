using System.Diagnostics;
using Brucecord.Application.Common;
using Brucecord.Application.Guilds;
using Microsoft.Extensions.Logging;

namespace Brucecord.Application.Voice;

/// <summary>How long someone has, from being told to move, to leave the old channel and to appear in the new one.</summary>
public record VoiceMoveTimings(TimeSpan Leave, TimeSpan Arrive, TimeSpan Poll)
{
    public VoiceMoveTimings() : this(TimeSpan.FromSeconds(5), TimeSpan.FromSeconds(10), TimeSpan.FromMilliseconds(250)) { }
}

/// <summary>
/// How a move ended, according to the voice server. Left: out of the old channel but never arrived.
/// Returned: they left and came back to the old channel. Unknown: the voice server couldn't be asked.
/// </summary>
public enum MoveOutcome { Moved, Left, Returned, Unknown }

/// <summary>
/// Moves someone by telling their app to switch (docs/moderation-design.md, slice C). Self-hosted LiveKit
/// can't move people itself. The wait happens without the person's lock, because the check that runs when they
/// join the new channel needs it.
/// </summary>
public class VoiceMover(IVoiceRoomAdmin server, IRealtimeGateway gateway, VoiceEnforcer enforcer, VoiceMoveTimings timings,
    ILogger<VoiceMover> log)
{
    /// <param name="FromSid">The connection being moved. Any other one in the old channel is left alone.</param>
    /// <param name="ToSid">A connection that was already in the target (another tab), so not an arrival.</param>
    public record Move(Guid UserId, Guid From, Guid To, string FromSid, string? ToSid, long SentAt);

    /// <summary>Tells the person to move. Null if they aren't in <paramref name="from"/>.</summary>
    public async Task<Move?> StartLockedAsync(Guid userId, Guid from, Guid to)
    {
        if (await SidInAsync(from, userId) is not { } fromSid) return null;
        var toSid = await SidInAsync(to, userId);
        await gateway.VoiceMovedAsync(userId, from, to);
        return new Move(userId, from, to, fromSid, toSid, Stopwatch.GetTimestamp());
    }

    /// <summary>Waits for the result, ending the old connection if it outstays its time. Don't hold the lock.</summary>
    public async Task<MoveOutcome> FinishAsync(Move move)
    {
        while (true)
        {
            var elapsed = Stopwatch.GetElapsedTime(move.SentAt); // before looking, so the last look is a full one
            var outcome = MoveOutcome.Unknown;
            try
            {
                if (elapsed >= timings.Leave)
                    await enforcer.RemoveConnectionAsync(move.UserId, move.From, move.FromSid, "disconnected");
                var inFrom = await SidInAsync(move.From, move.UserId);
                var inTo = await SidInAsync(move.To, move.UserId);
                if (inFrom != move.FromSid)
                {
                    if (inTo is not null && inTo != move.ToSid) return MoveOutcome.Moved;
                    outcome = inFrom is null ? MoveOutcome.Left : MoveOutcome.Returned;
                }
            }
            catch (Exception e)
            {
                // The person has been told to move, so whatever fails here (LiveKit, Redis), keep looking until
                // time is up and give an answer: an error would leave the move out of the log.
                log.LogWarning(e, "Following a move of {UserId} failed; looking again", move.UserId);
            }
            if (elapsed >= timings.Arrive) return outcome;
            await Task.Delay(timings.Poll);
        }
    }

    private async Task<string?> SidInAsync(Guid channelId, Guid userId) =>
        (await server.ListAsync(channelId)).FirstOrDefault(p => p.UserId == userId)?.Sid;
}
