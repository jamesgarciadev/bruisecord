using Brucecord.Application.Auth;
using System.Security.Claims;
using System.Text;
using Brucecord.Api;
using Brucecord.Api.Hubs;
using Brucecord.Api.Realtime;
using Brucecord.Application;
using Brucecord.Application.Guilds;
using Brucecord.Application.Pairing;
using Brucecord.Infrastructure;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.IdentityModel.Tokens;

var builder = WebApplication.CreateBuilder(args);

// appsettings.Local.json (gitignored, real credentials) loads last and wins — old-repo pattern.
var localSettings = Path.Combine(builder.Environment.ContentRootPath, "appsettings.Local.json");
if (File.Exists(localSettings)) builder.Configuration.AddJsonFile(localSettings, optional: false);


// Layered app per bible §12.6: Api -> Application -> Domain, Api -> Infrastructure.
// Phase 0: DI + health + CORS only. Auth (Phase 1), SignalR gateway (Phase 1),
// LiveKit token minting (Phase 2) land on top of this.

builder.Services.AddControllers();
builder.Services.AddBrucecordInfrastructure(builder.Configuration);
builder.Services.AddBrucecordApplication(builder.Configuration);

// AuthN/AuthZ — HS256 JWT bearer (§6.1, ADR-008)
var jwtOpts = builder.Configuration.GetSection(JwtOptions.SectionName).Get<JwtOptions>() ?? new JwtOptions();
if (string.IsNullOrWhiteSpace(jwtOpts.SigningKey))
    throw new InvalidOperationException("Jwt:SigningKey must be configured (env Jwt__SigningKey or appsettings.Local.json).");
builder.Services.AddAuthentication(JwtBearerDefaults.AuthenticationScheme)
    .AddJwtBearer(o =>
    {
        o.TokenValidationParameters = new TokenValidationParameters
        {
            ValidateIssuer = true, ValidIssuer = jwtOpts.Issuer,
            ValidateAudience = true, ValidAudience = jwtOpts.Audience,
            ValidateIssuerSigningKey = true,
            IssuerSigningKey = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(jwtOpts.SigningKey)),
            ValidateLifetime = true,
            ClockSkew = TimeSpan.FromSeconds(30),
        };
        // SignalR WebSocket transport can't set Authorization headers — accept ?access_token= query param (§6.1).
        o.Events = new JwtBearerEvents
        {
            OnMessageReceived = ctx =>
            {
                var token = ctx.Request.Query["access_token"];
                if (ctx.HttpContext.Request.Path.StartsWithSegments("/hubs") && !string.IsNullOrEmpty(token))
                    ctx.Token = token;
                return Task.CompletedTask;
            },
            // Disabled, deleted or logged out everywhere: takes effect now, not when the token runs out.
            OnTokenValidated = async ctx =>
            {
                var devices = ctx.HttpContext.RequestServices.GetRequiredService<IDeviceRepository>();
                if (!Guid.TryParse(ctx.Principal?.FindFirstValue(ClaimTypes.NameIdentifier) ?? ctx.Principal?.FindFirstValue("sub"), out var id)
                    || !await devices.IsLoginValidAsync(id, LoginTime.Read(ctx.Principal?.FindFirstValue(LoginTime.Claim)), ctx.HttpContext.RequestAborted))
                    ctx.Fail("This account is disabled or gone, or this login was ended.");
            },
        };
    });
builder.Services.AddAuthorization();

// SignalR gateway (§8) + realtime broadcast implementation
builder.Services.AddSignalR();
builder.Services.AddSingleton<UserConnections>();
builder.Services.AddSingleton<IOpenConnections>(sp => sp.GetRequiredService<UserConnections>());
builder.Services.AddSingleton<IRealtimeGateway, SignalRRealtimeGateway>();
builder.Services.AddHostedService<VoiceMaintenance>();
builder.Services.AddHostedService<EndedLogins>();
builder.Services.AddHostedService<RingClock>();
builder.Services.AddHostedService<MissingConversations>();

// Rate limits (§6.1): login 5/min/IP, register 3/hour/IP
builder.Services.AddClientRateLimits(builder.Configuration);

// CORS — vite dev server origin (never hardcode ports in frontend code; see vite.config.ts proxy).
var appOptions = builder.Configuration.GetSection(AppOptions.SectionName).Get<AppOptions>() ?? new AppOptions();
builder.Services.AddCors(o => o.AddDefaultPolicy(policy =>
    policy.WithOrigins(appOptions.CorsOrigins)
          .AllowAnyHeader()
          .AllowAnyMethod()
          .AllowCredentials()));

var app = builder.Build();

// `Brucecord.Api setup-code`: for whoever installs the server. Printed here and never logged, because logs get shared.
if (args is ["setup-code"])
{
    using var scope = app.Services.CreateScope();
    var code = await scope.ServiceProvider.GetRequiredService<PairingService>().CreateSetupCodeAsync();
    Console.WriteLine($"Setup code, valid for 15 minutes, works once: {string.Join('-', code.Chunk(4).Select(c => new string(c)))}");
    return;
}
if (args is ["reset-password", ..])
{
    using var scope = app.Services.CreateScope();
    Environment.ExitCode = await ResetPassword.RunAsync(scope.ServiceProvider.GetRequiredService<AuthService>(), args[1..], Console.WriteLine,
        Console.IsInputRedirected ? null : () => Console.ReadKey(intercept: true));
    return;
}
if (app.Configuration.GetValue<bool>("Pairing:Required"))
{
    using var scope = app.Services.CreateScope();
    await scope.ServiceProvider.GetRequiredService<PairingService>().CheckBeforeStartAsync();
}

app.UseForwardedHeaders(); // first: everything after sees the real client address
app.UseCors();
app.UseRateLimiter();
app.UseMiddleware<DeviceGate>(); // before logging in: unknown devices get no further
app.UseAuthentication();
app.UseAuthorization();
app.MapControllers();
app.MapHub<GatewayHub>("/hubs/gateway");
app.MapHealthChecks("/health");

app.Run();
