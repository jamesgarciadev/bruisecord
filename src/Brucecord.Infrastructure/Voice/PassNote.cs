using Brucecord.Application.Auth;

namespace Brucecord.Infrastructure.Voice;

/// <summary>What a pass for a call says about itself: the device it was given to, and when. Others in the call can read it.</summary>
internal static class PassNote
{
    public static string Write(Guid? deviceId) => $"{deviceId}|{LoginTime.Now()}";

    public static (Guid? DeviceId, DateTime? At) Read(string? note)
    {
        var parts = (note ?? "").Split('|');
        return (Guid.TryParse(parts[0], out var id) ? id : null, parts.Length > 1 ? LoginTime.Read(parts[1]) : null);
    }
}
