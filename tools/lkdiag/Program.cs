using System.Reflection;
using System.Text.Json;
using Livekit.Server.Sdk.Dotnet;

// lkdiag — read-only inspector for the bruisecord LiveKit Cloud instance.
// Lists rooms, participants and their track publications (source/muted state).
// Usage: dotnet run -- [roomName] [--config <path to appsettings.Local.json>]
// Config defaults to apps/api/appsettings.Local.json (gitignored) — no secrets in this file.

string? configPath = null;
string? roomArg = null;
for (int i = 0; i < args.Length; i++) {
    if (args[i] == "--config" && i + 1 < args.Length) configPath = args[++i];
    else roomArg ??= args[i];
}

var candidates = new List<string>();
if (configPath != null) candidates.Add(configPath);
candidates.Add(Path.Combine(Directory.GetCurrentDirectory(), "..", "..", "apps", "api", "appsettings.Local.json"));
candidates.Add(Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", "apps", "api", "appsettings.Local.json")));
var cfgFile = candidates.FirstOrDefault(File.Exists);
if (cfgFile == null) { Console.WriteLine("config not found; tried:\n  " + string.Join("\n  ", candidates)); return 1; }

string host, key, secret;
using (var doc = JsonDocument.Parse(File.ReadAllText(cfgFile))) {
    var lk = doc.RootElement.GetProperty("LiveKit");
    host = lk.GetProperty("ServerUrl").GetString()!.Replace("wss://", "").Replace("ws://", "");
    key = lk.GetProperty("ApiKey").GetString()!;
    secret = lk.GetProperty("ApiSecret").GetString()!;
}

var client = new RoomServiceClient($"https://{host}", key, secret);

List<Room> rooms;
try { rooms = (await client.ListRooms(new ListRoomsRequest())).Rooms.ToList(); }
catch (Exception e) { Console.WriteLine("ListRooms failed: " + e.Message); return 1; }
Console.WriteLine($"ROOMS ({rooms.Count}):");
foreach (var r in rooms) Console.WriteLine($"  - '{r.Name}' created={r.CreationTime}");

var targets = roomArg != null ? new[] { roomArg } : rooms.Select(r => r.Name).ToArray();
foreach (var name in targets) {
    try {
        var parts = await client.ListParticipants(new ListParticipantsRequest { Room = name });
        Console.WriteLine($"PARTICIPANTS in '{name}' ({parts.Participants.Count}):");
        foreach (var p in parts.Participants) {
            Console.WriteLine($"  identity={p.Identity} name='{p.Name}' state={p.State} joinedAt={p.JoinedAt} isPublisher={p.IsPublisher}");
            foreach (var pi in p.GetType().GetProperties(BindingFlags.Public | BindingFlags.Instance)) {
                if (!pi.CanRead || pi.GetIndexParameters().Length > 0) continue;
                var name2 = pi.Name;
                if (name2 is "Identity" or "Name" or "State" or "JoinedAt" or "IsPublisher") continue; // already printed
                try {
                    var v = pi.GetValue(p);
                    if (v == null) continue;
                    if (v is System.Collections.IDictionary d && d.Count > 0) {
                        foreach (System.Collections.DictionaryEntry de in d) {
                            Console.Write($"    [{name2}] key={de.Key}: ");
                            var vals = new List<string>();
                            foreach (var ipi in de.Value.GetType().GetProperties(BindingFlags.Public | BindingFlags.Instance)) {
                                if (!ipi.CanRead || ipi.GetIndexParameters().Length > 0) continue;
                                try {
                                    var iv = ipi.GetValue(de.Value);
                                    if (iv is string s && s.Length == 0) continue;
                                    if (iv is bool b && !b) continue; // skip false noise, keep true flags
                                    vals.Add($"{ipi.Name}={iv}");
                                } catch { }
                            }
                            Console.WriteLine(string.Join(" ", vals));
                        }
                    } else if (!(v is string s2 && s2.Length == 0)) {
                        Console.WriteLine($"    {name2} = {v}");
                    }
                } catch { }
            }
        }
    } catch (Exception e) { Console.WriteLine($"ListParticipants('{name}') failed: " + e.Message); }
}
return 0;
