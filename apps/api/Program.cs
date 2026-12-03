using System.Security.Cryptography;
using Livekit.Server.Sdk.Dotnet;
using Npgsql;

var builder = WebApplication.CreateBuilder(args);

// Add services to the container.
// Learn more about configuring OpenAPI at https://aka.ms/aspnet/openapi
builder.Services.AddOpenApi();
builder.Services.AddHealthChecks();

var app = builder.Build();

// Configure the HTTP request pipeline.
if (app.Environment.IsDevelopment())
{
    app.MapOpenApi();
}

// Only redirect when a real https port exists (dev runs behind the Vite http proxy).
if (!app.Environment.IsDevelopment())
{
    app.UseHttpsRedirection();
}

app.MapHealthChecks("/api/health");

// LiveKit configuration: environment variables win (set on the gateway container),
// then the appsettings "LiveKit" section, then dev defaults.
string Cfg(string envName, string cfgKey, string fallback) =>
    Environment.GetEnvironmentVariable(envName) ?? builder.Configuration[cfgKey] ?? fallback;

var livekitApiKey = Cfg("LIVEKIT_API_KEY", "LiveKit:ApiKey", "devkey");
var livekitApiSecret = Cfg("LIVEKIT_API_SECRET", "LiveKit:ApiSecret", "secret");
// URL the BROWSER uses to reach LiveKit (published on the host); returned with every token.
var livekitPublicUrl = Cfg("LIVEKIT_PUBLIC_URL", "LiveKit:PublicUrl", "ws://localhost:7880");

// The .NET SDK refuses secrets shorter than 256 bits, but LiveKit's built-in dev credentials
// (devkey/secret) are exactly that. For those we sign HS256 manually — the server validates them
// fine. With real keys (>=256-bit secret) the SDK path is used instead.
var useSdkSigner = livekitApiSecret.Length * 8 >= 256;
if (!useSdkSigner)
{
    app.Logger.LogWarning(
        "LiveKit API secret is {Bits} bits (<256): using built-in HS256 dev-token signer. Set a real key pair (LIVEKIT_KEYS on the livekit container + LIVEKIT_API_KEY/LIVEKIT_API_SECRET here) to use the SDK.",
        livekitApiSecret.Length * 8);
}

static string B64UrlJson(object obj) =>
    Convert.ToBase64String(System.Text.Json.JsonSerializer.SerializeToUtf8Bytes(obj))
        .TrimEnd('=').Replace('+', '-').Replace('/', '_');

string MintDevToken(string identity, string room)
{
    var now = DateTimeOffset.UtcNow;
    var header = new Dictionary<string, string> { ["alg"] = "HS256" };
    var payload = new Dictionary<string, object>
    {
        ["iss"] = livekitApiKey,
        ["sub"] = identity,
        ["nbf"] = now.ToUnixTimeSeconds(),
        ["exp"] = now.AddHours(1).ToUnixTimeSeconds(),
        ["name"] = identity,
        ["video"] = new Dictionary<string, object>
        {
            ["roomJoin"] = true,
            ["room"] = room,
            ["canPublish"] = true,
            ["canSubscribe"] = true,
        },
    };
    var signingInput = B64UrlJson(header) + "." + B64UrlJson(payload);
    using var hmac = new HMACSHA256(System.Text.Encoding.UTF8.GetBytes(livekitApiSecret));
    var signature = Convert.ToBase64String(hmac.ComputeHash(System.Text.Encoding.UTF8.GetBytes(signingInput)))
        .TrimEnd('=').Replace('+', '-').Replace('/', '_');
    return signingInput + "." + signature;
}

app.MapGet("/api/token", (string? room, string? identity) =>
{
    var roomId = string.IsNullOrWhiteSpace(room) ? "test" : room;
    var participantId = string.IsNullOrWhiteSpace(identity) ? Guid.NewGuid().ToString("N") : identity;
    var token = useSdkSigner
        ? new AccessToken(livekitApiKey, livekitApiSecret)
            .WithIdentity(participantId)
            .WithName(participantId)
            .WithExpiration(DateTimeOffset.UtcNow.AddHours(1))
            .WithGrants(new VideoGrants
            {
                RoomJoin = true,
                Room = roomId,
                CanPublish = true,
                CanSubscribe = true,
            })
            .ToJwt()
        : MintDevToken(participantId, roomId);
    return Results.Ok(new { room = roomId, identity = participantId, token, url = livekitPublicUrl });
});

// ---------- Room registry (Postgres) ----------
// Connection string: ConnectionStrings__Db env var / appsettings on the user's machine;
// container-friendly default here (postgres service on the host docker network).
var connectionString = builder.Configuration.GetConnectionString("Db")
    ?? "Host=postgres;Port=5432;Database=voice;Username=voice;Password=***";

using var dataSource = new NpgsqlDataSourceBuilder(connectionString).Build();

// Dev-phase schema bootstrap (idempotent); proper migrations later.
// If Postgres is unreachable or auth fails, the API still serves /api/token —
// only the room registry degrades to 503 until the database connection is fixed.
// Room registry availability flag — see bootstrap below (degrades to 503 when Postgres is down).
var dbAvailable = true;
try
{
    await using var conn = await dataSource.OpenConnectionAsync();
    await using var cmd = conn.CreateCommand();
    cmd.CommandText = """
        CREATE TABLE IF NOT EXISTS rooms (
            name TEXT PRIMARY KEY,
            is_private BOOLEAN NOT NULL DEFAULT FALSE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        """;
    await cmd.ExecuteNonQueryAsync();
}
catch (Exception ex)
{
    dbAvailable = false;
    app.Logger.LogError(ex, "Room registry disabled: could not reach Postgres ({Conn}). /api/token still works.", connectionString);
}

static IResult RegistryUnavailable() => Results.Json(
    new { error = "room registry unavailable — Postgres unreachable or auth failed (see API logs)" }, statusCode: 503);

app.MapGet("/api/rooms", async (bool? includePrivate) =>
{
    if (!dbAvailable) return RegistryUnavailable();
    var inc = includePrivate ?? false;
    await using var conn = await dataSource.OpenConnectionAsync();
    await using var cmd = conn.CreateCommand();
    cmd.CommandText = inc
        ? "SELECT name, is_private, created_at FROM rooms ORDER BY name"
        : "SELECT name, is_private, created_at FROM rooms WHERE NOT is_private ORDER BY name";
    await using var reader = await cmd.ExecuteReaderAsync();
    var list = new List<RoomDto>();
    while (await reader.ReadAsync())
    {
        list.Add(new RoomDto(reader.GetString(0), reader.GetBoolean(1), reader.GetDateTime(2)));
    }
    return Results.Ok(list);
});

app.MapPost("/api/rooms", async (CreateRoomRequest req) =>
{
    if (!dbAvailable) return RegistryUnavailable();
    var name = req.Name?.Trim() ?? "";
    if (name.Length == 0 || name.Length > 64)
    {
        return Results.BadRequest(new { error = "room name must be 1-64 characters" });
    }
    await using var conn = await dataSource.OpenConnectionAsync();
    try
    {
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = "INSERT INTO rooms (name, is_private) VALUES (@name, @isPrivate) RETURNING created_at";
        cmd.Parameters.AddWithValue("@name", name);
        cmd.Parameters.AddWithValue("@isPrivate", req.IsPrivate);
        var createdAt = (DateTime)(await cmd.ExecuteScalarAsync())!;
        return Results.Created($"/api/rooms/{Uri.EscapeDataString(name)}", new RoomDto(name, req.IsPrivate, createdAt));
    }
    catch (PostgresException e) when (e.SqlState == "23505") // unique_violation
    {
        return Results.Conflict(new { error = $"room '{name}' already exists" });
    }
});

app.MapDelete("/api/rooms/{name}", async (string name) =>
{
    if (!dbAvailable) return RegistryUnavailable();
    await using var conn = await dataSource.OpenConnectionAsync();
    await using var cmd = conn.CreateCommand();
    cmd.CommandText = "DELETE FROM rooms WHERE name = @name";
    cmd.Parameters.AddWithValue("@name", name);
    var deleted = await cmd.ExecuteNonQueryAsync();
    return deleted > 0 ? Results.NoContent() : Results.NotFound(new { error = $"room '{name}' not found" });
});

app.Run();

record RoomDto(string Name, bool IsPrivate, DateTime CreatedAt);
record CreateRoomRequest(string? Name, bool IsPrivate);
