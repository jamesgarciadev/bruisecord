using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using Brucecord.Application.Voice;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace Brucecord.Infrastructure.Voice;

/// <summary>
/// LiveKit's RoomService over its HTTP (Twirp) API. Rooms are named by channel id and identities are user
/// ids; anything else in there isn't ours and is ignored. 3 s per attempt, one retry.
/// </summary>
public class LiveKitRoomAdmin(IOptions<LiveKitOptions> options, HttpClient http, ILogger<LiveKitRoomAdmin> log) : IVoiceRoomAdmin
{
    private static readonly TimeSpan AttemptLimit = TimeSpan.FromSeconds(3);
    private readonly LiveKitOptions _options = options.Value;

    public async Task<List<Guid>> ListRoomsAsync(CancellationToken ct = default)
    {
        var res = await CallAsync("ListRooms", new { }, new { roomList = true }, ct);
        return Items(res, "rooms").Select(r => Id(r, "name")).OfType<Guid>().ToList();
    }

    public async Task<List<LiveParticipant>> ListAsync(Guid channelId, CancellationToken ct = default)
    {
        var res = await CallAsync("ListParticipants", new { room = channelId.ToString() }, Admin(channelId), ct);
        return (from p in Items(res, "participants")
                let id = Id(p, "identity")
                where id is not null
                let note = PassNote.Read(p.TryGetProperty("metadata", out var m) ? m.GetString() : null)
                select new LiveParticipant(id.Value, p.GetProperty("sid").GetString()!, GrantsOf(p), note.DeviceId, note.At, note.JoinOnly)).ToList();
    }

    // Replaces the whole permission set, so every field we use is sent.
    public Task SetPermissionsAsync(Guid channelId, Guid userId, VoiceGrants grants, CancellationToken ct = default) =>
        CallAsync("UpdateParticipant", new
        {
            room = channelId.ToString(),
            identity = userId.ToString(),
            permission = new { canPublish = grants.CanPublish, canSubscribe = grants.CanSubscribe, canPublishData = true },
        }, Admin(channelId), ct);

    public Task RemoveAsync(Guid channelId, Guid userId, CancellationToken ct = default) =>
        CallAsync("RemoveParticipant", new { room = channelId.ToString(), identity = userId.ToString() }, Admin(channelId), ct);

    private static object Admin(Guid channelId) => new { roomAdmin = true, room = channelId.ToString() };

    /// <summary>The response, or null for "not found": no such room or person.</summary>
    private async Task<JsonElement?> CallAsync(string method, object body, object grants, CancellationToken ct)
    {
        for (var attempt = 1; ; attempt++)
        {
            string problem;
            Exception? cause = null;
            try
            {
                using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
                limit.CancelAfter(AttemptLimit);
                var baseUrl = _options.Url.Replace("ws://", "http://").Replace("wss://", "https://").TrimEnd('/');
                using var req = new HttpRequestMessage(HttpMethod.Post, $"{baseUrl}/twirp/livekit.RoomService/{method}")
                {
                    Content = JsonContent.Create(body),
                };
                req.Headers.Authorization = new AuthenticationHeaderValue("Bearer",
                    LiveKitJwt.Sign(_options, identity: null, TimeSpan.FromSeconds(60), grants));
                using var res = await http.SendAsync(req, limit.Token);
                var text = await res.Content.ReadAsStringAsync(limit.Token);
                if (res.IsSuccessStatusCode) return JsonSerializer.Deserialize<JsonElement>(text);
                if (res.StatusCode == HttpStatusCode.NotFound && text.Contains("\"not_found\"")) return null;
                problem = $"{(int)res.StatusCode} {text}";
                if ((int)res.StatusCode < 500) attempt = 2; // it won't change its mind
            }
            catch (Exception e) when (e is HttpRequestException or JsonException
                                      || (e is OperationCanceledException && !ct.IsCancellationRequested))
            {
                (problem, cause) = (e.Message, e);
            }
            if (attempt < 2) continue;
            log.LogWarning(cause, "Voice server call {Method} failed: {Problem}", method, problem);
            throw new VoiceServerUnavailableException($"{method}: {problem}", cause);
        }
    }

    // LiveKit leaves out fields that are false or empty.
    private static VoiceGrants GrantsOf(JsonElement participant) =>
        participant.TryGetProperty("permission", out var p)
            ? new VoiceGrants(Flag(p, "canPublish", "can_publish"), Flag(p, "canSubscribe", "can_subscribe"))
            : new VoiceGrants(false, false);

    private static bool Flag(JsonElement e, params string[] names) =>
        names.Any(n => e.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.True);

    private static IEnumerable<JsonElement> Items(JsonElement? res, string name) =>
        res is { } r && r.TryGetProperty(name, out var list) ? list.EnumerateArray() : [];

    private static Guid? Id(JsonElement e, string name) =>
        e.TryGetProperty(name, out var v) && Guid.TryParse(v.GetString(), out var id) ? id : null;
}
