using System.Security.Cryptography;
using Livekit.Server.Sdk.Dotnet;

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

app.UseHttpsRedirection();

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

app.Run();
