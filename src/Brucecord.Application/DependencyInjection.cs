using Brucecord.Application.Auth;
using Brucecord.Application.Guilds;
using Brucecord.Application.Messages;
using Brucecord.Application.Pairing;
using Brucecord.Application.Voice;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace Brucecord.Application;

public static class DependencyInjection
{
    /// <summary>Registers auth use cases. AuthPolicy reuses the "App" section (RegistrationMode lives there per §6.1).</summary>
    public static IServiceCollection AddBrucecordApplication(this IServiceCollection services, IConfiguration configuration)
    {
        services.Configure<JwtishOptions>(configuration.GetSection(JwtishOptions.SectionName));
        services.Configure<AuthPolicyOptions>(configuration.GetSection("App"));
        services.AddSingleton<IPasswordHasher, Pbkdf2PasswordHasher>();
        services.Configure<PairingOptions>(configuration.GetSection(PairingOptions.SectionName));
        services.AddSingleton<PairingGuard>();
        services.AddScoped<CurrentDevice>();
        services.AddScoped<PairingService>();
        services.AddScoped<DeviceRights>();
        services.AddScoped<OwnerPage>();
        services.AddScoped<AuthService>();
        services.AddScoped<AccountService>();
        services.AddScoped<GuildService>();
        services.AddScoped<ChannelService>();
        services.AddScoped<VoiceService>();
        services.AddScoped<RoomDoor>();
        services.AddScoped<VoiceNews>();
        services.AddScoped<VoiceStateService>();
        services.AddScoped<VoiceEnforcer>();
        services.AddScoped<IVoiceCalls>(sp => sp.GetRequiredService<VoiceEnforcer>());
        services.AddScoped<ModerationService>();
        services.AddScoped<VoiceMover>();
        services.AddSingleton(new VoiceMoveTimings());
        services.AddSingleton<UserLocks>();
        services.AddScoped<LockInService>();
        services.AddSingleton<LockInGate>();
        services.AddSingleton<CallService>();
        services.AddScoped<InviteService>();
        services.AddSingleton(new MessageLimits());
        services.AddSingleton(TimeProvider.System);
        services.AddSingleton<MessagePace>();
        services.AddScoped<MessageService>();
        services.AddScoped<ConversationService>();
        services.AddSingleton<PresenceService>();
        services.AddScoped<StatusService>();
        services.AddScoped<ReadyService>();
        return services;
    }
}
