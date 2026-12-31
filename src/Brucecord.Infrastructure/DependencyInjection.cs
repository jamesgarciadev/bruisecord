using Amazon.S3;
using Brucecord.Domain;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Brucecord.Application.Auth;
using Brucecord.Application.Guilds;
using Brucecord.Application.Messages;
using Brucecord.Application.Pairing;
using Brucecord.Application.Voice;
using Brucecord.Infrastructure.Auth;
using Brucecord.Infrastructure.Guilds;
using Brucecord.Infrastructure.Messages;
using Brucecord.Infrastructure.Voice;
using StackExchange.Redis;

namespace Brucecord.Infrastructure;

public static class DependencyInjection
{
    /// <summary>Registers EF Core (Npgsql), Redis, S3/MinIO client and all options sections (bible §12.4).</summary>
    public static IServiceCollection AddBrucecordInfrastructure(this IServiceCollection services, IConfiguration configuration)
    {
        // Options
        services.Configure<JwtOptions>(configuration.GetSection(JwtOptions.SectionName));
        services.Configure<LiveKitOptions>(configuration.GetSection(LiveKitOptions.SectionName));
        services.Configure<StorageOptions>(configuration.GetSection(StorageOptions.SectionName));
        services.Configure<AppOptions>(configuration.GetSection(AppOptions.SectionName));

        // PostgreSQL — ADR-005
        var postgres = configuration.GetConnectionString("Postgres")
            ?? throw new InvalidOperationException("ConnectionStrings:Postgres is not configured.");
        services.AddDbContext<BrucecordDbContext>(o => o.UseNpgsql(postgres));

        // Redis — ADR-006 (presence, voice state; SignalR backplane later)
        services.AddSingleton<IConnectionMultiplexer>(_ =>
            ConnectionMultiplexer.Connect(configuration["Redis:ConnectionString"] ?? "localhost:6379"));

        // MinIO / S3 — ADR-007
        services.AddSingleton<IAmazonS3>(sp =>
        {
            var storage = sp.GetRequiredService<Microsoft.Extensions.Options.IOptions<StorageOptions>>().Value;
            var config = new AmazonS3Config
            {
                ServiceURL = storage.Endpoint,
                ForcePathStyle = storage.ForcePathStyle,
            };
            return new AmazonS3Client(storage.AccessKey, storage.SecretKey, config);
        });

        // Auth (Phase 1)
        services.AddScoped<IAuthRepository, EfAuthRepository>();
        services.AddScoped<IDeviceRepository, EfDeviceRepository>();
        services.AddScoped<IInstanceRepository, EfInstanceRepository>();
        services.AddSingleton<IPairingCodeStore, RedisPairingCodeStore>();
        services.AddScoped<IAccessTokenProvider, JwtAccessTokenProvider>();
        services.AddScoped<IVoiceTokenProvider, LiveKitTokenProvider>();
        services.AddScoped<IVoiceWebhookVerifier, LiveKitWebhookVerifier>();
        services.AddSingleton(new HttpClient(new SocketsHttpHandler { PooledConnectionLifetime = TimeSpan.FromMinutes(5) }));
        services.AddSingleton<IVoiceRoomAdmin, LiveKitRoomAdmin>();
        services.AddScoped<IRoomAccess, EfRoomAccess>();

        // Guilds / channels / invites / presence (Phase 1)
        services.AddScoped<IGuildsRepository, EfGuildsRepository>();
        services.AddScoped<IModerationRepository, EfModerationRepository>();
        services.AddSingleton<IPresenceStore, MemoryPresenceStore>();
        services.AddScoped<IStatusRepository, EfStatusRepository>();
        services.AddScoped<IMessageRepository, EfMessageRepository>();

        // Voice state (§5.8/ADR-006) — Redis with TTL heartbeat cleanup (§6.3)
        services.AddSingleton<IVoiceStateStore, RedisVoiceStateStore>();
        services.AddSingleton<IVoiceLiveStore, RedisVoiceLiveStore>();
        services.AddSingleton<ILockInStore, RedisLockInStore>();

        // Health checks
        services.AddHealthChecks()
            .AddCheck("postgres", new PostgresHealthCheck(postgres), tags: ["ready"])
            .AddCheck<RedisHealthCheck>("redis", tags: ["ready"]);

        return services;
    }
}
