using System.Text;
using Brucecord.Api.Hubs;
using Brucecord.Api.Realtime;
using Brucecord.Application;
using Brucecord.Application.Guilds;
using Brucecord.Infrastructure;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.IdentityModel.Tokens;
using System.Threading.RateLimiting;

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
        };
    });
builder.Services.AddAuthorization();

// SignalR gateway (§8) + realtime broadcast implementation
builder.Services.AddSignalR();
builder.Services.AddSingleton<IRealtimeGateway, SignalRRealtimeGateway>();

// Rate limits (§6.1): login 5/min/IP, register 3/hour/IP
builder.Services.AddRateLimiter(o =>
{
    o.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
    o.AddFixedWindowLimiter("auth-login", w =>
    { w.PermitLimit = 5; w.Window = TimeSpan.FromMinutes(1); w.QueueLimit = 0; });
    o.AddFixedWindowLimiter("auth-register", w =>
    { w.PermitLimit = 3; w.Window = TimeSpan.FromHours(1); w.QueueLimit = 0; });
});

// CORS — vite dev server origin (never hardcode ports in frontend code; see vite.config.ts proxy).
var appOptions = builder.Configuration.GetSection(AppOptions.SectionName).Get<AppOptions>() ?? new AppOptions();
builder.Services.AddCors(o => o.AddDefaultPolicy(policy =>
    policy.WithOrigins(appOptions.CorsOrigins)
          .AllowAnyHeader()
          .AllowAnyMethod()
          .AllowCredentials()));

var app = builder.Build();

app.UseCors();
app.UseRateLimiter();
app.UseAuthentication();
app.UseAuthorization();
app.MapControllers();
app.MapHub<GatewayHub>("/hubs/gateway");
app.MapHealthChecks("/health");

app.Run();
