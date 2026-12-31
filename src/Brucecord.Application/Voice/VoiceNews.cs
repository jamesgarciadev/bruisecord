using Brucecord.Application.Guilds;
using Brucecord.Application.Messages;

namespace Brucecord.Application.Voice;

/// <summary>
/// Tells people who is in a call. Who they are is looked up every time: a saved list would leave out someone who was added since,
/// and go on telling someone who was removed (docs/messages-design.md, section 3).
/// </summary>
public class VoiceNews(IRoomAccess rooms, IVoiceStateStore states, IRealtimeGateway gateway)
{
    public async Task TellAsync(VoiceStateDto state) => await gateway.VoiceStateUpdatedAsync(
        state.GuildId is { } guildId ? Audience.Of(guildId) : new Audience(null, await rooms.ListPeopleAsync(state.ConversationId!.Value)), state);

    /// <summary>Someone was just added to a group: who is in its call now?</summary>
    public async Task ShowAsync(Guid userId, Guid conversationId)
    {
        var to = new Audience(null, [userId]);
        foreach (var state in await states.GetManyAsync([new Place(null, conversationId)]))
        {
            await gateway.VoiceStateUpdatedAsync(to, state);
            // If they left while we were reading, that news may have gone out before ours.
            if ((await states.GetAsync(state.UserId))?.ConversationId != conversationId)
                await gateway.VoiceStateUpdatedAsync(to, state with { ChannelId = null });
        }
    }
}
