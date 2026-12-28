using System.Text.Json;
using Brucecord.Application.Pairing;
using StackExchange.Redis;

namespace Brucecord.Infrastructure.Auth;

/// <summary>Codes expire by themselves here. Setup codes are kept as a hash; an admin can see their own 6 digits again.</summary>
public class RedisPairingCodeStore(IConnectionMultiplexer redis) : IPairingCodeStore
{
    private const string Setup = "pair:setup";
    private static string Code(string code) => $"pair:code:{code}";
    private static string Admin(Guid id) => $"pair:admin:{id}";
    private IDatabase Db => redis.GetDatabase();

    public async Task<bool> TrySetAsync(Guid adminId, PairingCode code)
    {
        var life = code.ExpiresAt - DateTime.UtcNow;
        if (!await Db.StringSetAsync(Code(code.Code), adminId.ToString(), life, When.NotExists)) return false;
        var old = await Db.StringGetSetAsync(Admin(adminId), JsonSerializer.Serialize(code));
        await Db.KeyExpireAsync(Admin(adminId), life);
        if (old.HasValue) await RemoveCodeAsync(adminId, JsonSerializer.Deserialize<PairingCode>((string)old!)!.Code);
        return true;
    }

    public async Task<PairingCode?> GetAsync(Guid adminId)
    {
        var saved = await Db.StringGetAsync(Admin(adminId));
        return saved.HasValue ? JsonSerializer.Deserialize<PairingCode>((string)saved!) : null;
    }

    public async Task<Guid?> TakeAsync(string code)
    {
        var admin = await Db.StringGetDeleteAsync(Code(code));
        if (!admin.HasValue) return null;
        var id = Guid.Parse((string)admin!);
        if ((await GetAsync(id))?.Code == code) await Db.KeyDeleteAsync(Admin(id));
        return id;
    }

    public async Task RemoveAsync(Guid adminId)
    {
        var saved = await Db.StringGetDeleteAsync(Admin(adminId));
        if (saved.HasValue) await RemoveCodeAsync(adminId, JsonSerializer.Deserialize<PairingCode>((string)saved!)!.Code);
    }

    /// <summary>Only while it is still theirs: once used, the same digits can belong to another admin.</summary>
    private Task RemoveCodeAsync(Guid adminId, string code) => DeleteIfAsync(Code(code), adminId.ToString());

    public Task SetSetupAsync(string code, TimeSpan validFor) => Db.StringSetAsync(Setup, PairingService.Hash(code), validFor);
    public Task<bool> TakeSetupAsync(string code) => DeleteIfAsync(Setup, PairingService.Hash(code));
    public Task<bool> HasSetupAsync() => Db.KeyExistsAsync(Setup);

    private async Task<bool> DeleteIfAsync(string key, string value) => (long)await Db.ScriptEvaluateAsync(
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
        [key], [value]) == 1;
}
