using Brucecord.Domain;

namespace Brucecord.Infrastructure;

// Configuration binding targets — bible §12.4. Secrets come from env / appsettings.Local.json, never committed.

public class JwtOptions
{
    public const string SectionName = "Jwt";
    public string SigningKey { get; set; } = "";
    public string Issuer { get; set; } = "bruisecord";
    public string Audience { get; set; } = "bruisecord-web";
    public int AccessTokenMinutes { get; set; } = 15;      // ADR-008
    public int RefreshTokenDays { get; set; } = 30;
}

public class LiveKitOptions
{
    public const string SectionName = "LiveKit";
    public string Url { get; set; } = "http://localhost:7880";       // server URL the API mints tokens against
    public string PublicUrl { get; set; } = "";                       // optional; URL returned to clients
    public string ApiKey { get; set; } = "";
    public string ApiSecret { get; set; } = "";
    public string WebhookKey { get; set; } = "";
}

public class StorageOptions
{
    public const string SectionName = "Storage";
    public string Endpoint { get; set; } = "http://localhost:9000";  // MinIO (S3 API) — ADR-007
    public string AccessKey { get; set; } = "";
    public string SecretKey { get; set; } = "";
    public string Bucket { get; set; } = "bruisecord";
    public bool ForcePathStyle { get; set; } = true;                  // MinIO requires path-style
}

public class AppOptions
{
    public const string SectionName = "App";
    public RegistrationMode RegistrationMode { get; set; } = RegistrationMode.InviteOnly;
    public string PublicBaseUrl { get; set; } = "http://localhost:5173";
    public string[] CorsOrigins { get; set; } = ["http://localhost:5173"];
}
