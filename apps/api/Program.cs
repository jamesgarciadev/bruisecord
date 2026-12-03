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

// Mint a LiveKit access token for a room participant.
// Dev keys come from appsettings.Development.json (gitignored); defaults are LiveKit's public dev credentials.
var livekitApiKey = builder.Configuration["LiveKit:ApiKey"] ?? "devkey";
var livekitApiSecret = builder.Configuration["LiveKit:ApiSecret"] ?? "devsecret";

app.MapGet("/api/token", (string? room, string? identity) =>
{
    var roomId = string.IsNullOrWhiteSpace(room) ? "test" : room;
    var participantId = string.IsNullOrWhiteSpace(identity) ? Guid.NewGuid().ToString("N") : identity;
    var token = new AccessToken(livekitApiKey, livekitApiSecret)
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
        .ToJwt();
    return Results.Ok(new { room = roomId, identity = participantId, token });
});

app.Run();
