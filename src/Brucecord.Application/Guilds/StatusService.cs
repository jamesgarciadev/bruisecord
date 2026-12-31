using Brucecord.Application.Common;
using Brucecord.Application.Voice;
using Brucecord.Domain;

namespace Brucecord.Application.Guilds;

/// <summary>The status someone chose, kept in `Users.Status`. Always reads the database.</summary>
public interface IStatusRepository
{
    /// <summary>Null: no such account.</summary>
    Task<UserStatus?> FindAsync(Guid userId);
    /// <summary>Touches nothing else. False: no such account.</summary>
    Task<bool> SaveAsync(Guid userId, UserStatus status);
}

/// <summary>
/// Choosing a status, being idle, and windows that open and close (bible 6.9). Each works and tells under the account's lock and
/// reads again what is true then, so the last notice anyone gets is right.
/// </summary>
public class StatusService(IStatusRepository statuses, IGuildsRepository repo, PresenceService presence, IRealtimeGateway gateway, CallService calls)
{
    private static readonly UserStatus[] Choices = [UserStatus.Online, UserStatus.DoNotDisturb, UserStatus.Invisible];

    /// <summary>Stays until they choose again, on all their devices and after a restart.</summary>
    public async Task ChooseAsync(Guid userId, string name)
    {
        // By name only: Enum.TryParse also takes "3" and "Online, DoNotDisturb".
        var index = Array.FindIndex(Choices, c => c.ToString() == name);
        if (index < 0) throw new AppException(400, "That status can't be chosen.");
        var status = Choices[index];
        using (await presence.LockAsync(userId))
        {
            if (!await statuses.SaveAsync(userId, status)) throw new AppException(404, "User not found.");
            if (status == UserStatus.Online) await presence.SetIdleAsync(userId, false); // whoever chooses is there
            await gateway.UserStatusUpdatedAsync(userId, new UserStatusDto(status.ToString()));
            await AnnounceAsync(userId, status);
        }
        // Do Not Disturb also silences a call that is ringing already. Takes locks of conversations, so not inside ours.
        await calls.RefreshAsync(userId);
    }

    /// <summary>Reported by the page. Only shows while they are Online.</summary>
    public async Task SetIdleAsync(Guid userId, bool idle)
    {
        using var _ = await presence.LockAsync(userId);
        await presence.SetIdleAsync(userId, idle);
        await AnnounceAsync(userId, await ChosenAsync(userId));
    }

    /// <summary>A window opens. <see cref="WelcomeAsync"/> tells about it, once it has its `ready`.</summary>
    public async Task ConnectAsync(Guid userId)
    {
        using var _ = await presence.LockAsync(userId);
        await presence.ConnectAsync(userId);
    }

    /// <param name="tellWindow">Sends to the new window only. Its `ready` may be older than a change it has already heard of.</param>
    public async Task WelcomeAsync(Guid userId, Func<UserStatusDto, Task> tellWindow)
    {
        using var _ = await presence.LockAsync(userId);
        var status = await ChosenAsync(userId);
        await tellWindow(new UserStatusDto(status.ToString()));
        await AnnounceAsync(userId, status);
    }

    public async Task DisconnectAsync(Guid userId)
    {
        using var _ = await presence.LockAsync(userId);
        if (await presence.DisconnectAsync(userId)) await AnnounceAsync(userId, await ChosenAsync(userId));
    }

    /// <summary>For a notice that says what others see of someone; a change can't overtake it.</summary>
    public async Task TellShownAsync(Guid userId, Func<string, Task> tell)
    {
        using var _ = await presence.LockAsync(userId);
        await tell(await presence.ShownAsync(userId, await ChosenAsync(userId)));
    }

    private async Task<UserStatus> ChosenAsync(Guid userId) => await statuses.FindAsync(userId) ?? UserStatus.Online;

    private async Task AnnounceAsync(Guid userId, UserStatus status)
    {
        var dto = new PresenceDto(userId, await presence.ShownAsync(userId, status), null);
        foreach (var guild in await repo.ListGuildsForUserAsync(userId)) await gateway.PresenceUpdatedAsync(guild.Id, dto);
    }
}
