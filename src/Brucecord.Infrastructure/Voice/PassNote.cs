using Brucecord.Application.Auth;

namespace Brucecord.Infrastructure.Voice;

/// <summary>
/// What a pass for a call says about itself: the device it was given to, when, and "join" if it may not start a call.
/// Others in the call can read it.
/// </summary>
internal static class PassNote
{
    private const string Join = "join";

    public static string Write(Guid? deviceId, bool joinOnly) => $"{deviceId}|{LoginTime.Now()}{(joinOnly ? "|" + Join : "")}";

    public static (Guid? DeviceId, DateTime? At, bool JoinOnly) Read(string? note)
    {
        var parts = (note ?? "").Split('|');
        return (Guid.TryParse(parts[0], out var id) ? id : null, parts.Length > 1 ? LoginTime.Read(parts[1]) : null, parts.Length > 2 && parts[2] == Join);
    }
}
