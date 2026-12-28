namespace Brucecord.Desktop;

/// <summary>Remembers the address of the server. Nothing else is stored by the app itself.</summary>
public class ServerStore(string folder)
{
    private readonly string _file = Path.Combine(folder, "server.txt");

    /// <summary>Null on the first start, or if the file is unusable.</summary>
    public Uri? Read()
    {
        try { return PageRules.TryReadServer(File.ReadAllText(_file), out var server) ? server : null; }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return null; }
    }

    public void Write(Uri server)
    {
        Directory.CreateDirectory(folder);
        File.WriteAllText(_file, server.AbsoluteUri);
    }
}
