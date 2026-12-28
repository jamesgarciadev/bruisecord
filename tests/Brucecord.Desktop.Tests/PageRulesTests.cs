using Brucecord.Desktop;

namespace Brucecord.Desktop.Tests;

public class PageRulesTests
{
    [Theory]
    [InlineData("https://mist.example.com", "https://mist.example.com/")]
    [InlineData("  mist.example.com ", "https://mist.example.com/")]
    [InlineData("https://192.168.1.5:5173/invite/abc?x=1#y", "https://192.168.1.5:5173/")]
    [InlineData("HTTPS://Mist.Example.com", "https://mist.example.com/")]
    public void A_server_address_can_be_typed_loosely(string typed, string expected)
    {
        Assert.True(PageRules.TryReadServer(typed, out var server));
        Assert.Equal(expected, server.AbsoluteUri);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("http://mist.example.com")]
    [InlineData("file:///C:/Windows/notepad.exe")]
    [InlineData("javascript://mist.example.com/%0aalert(1)")]
    [InlineData("https://mist.example.com@evil.example")]
    [InlineData("two words")]
    public void Anything_else_is_not_a_server(string? typed) => Assert.False(PageRules.TryReadServer(typed, out _));

    [Theory]
    [InlineData("https://mist.example.com/guild/1", true)]
    [InlineData("https://MIST.example.com:443/", true)]
    [InlineData("http://mist.example.com/", false)]
    [InlineData("https://mist.example.com:8443/", false)]
    [InlineData("https://rtc.mist.example.com/", false)]
    [InlineData("https://mist.example.com.evil.example/", false)]
    [InlineData("https://mist.example.com@evil.example/", false)]
    [InlineData("https://someone@mist.example.com/", false)]
    [InlineData("about:blank", false)]
    [InlineData("", false)]
    public void Only_the_exact_server_counts_as_the_server(string address, bool expected) =>
        Assert.Equal(expected, PageRules.IsServer(new Uri("https://mist.example.com/"), address));

    [Fact]
    public void Without_a_server_nothing_does() => Assert.False(PageRules.IsServer(null, "https://mist.example.com/"));

    [Theory]
    [InlineData("https://example.org/a", true)]
    [InlineData("http://example.org/a", true)]
    [InlineData("file:///C:/Windows/notepad.exe", false)]
    [InlineData("ms-settings:privacy", false)]
    [InlineData("mailto:a@example.org", false)]
    [InlineData("/relative", false)]
    public void Only_web_links_go_to_the_normal_browser(string address, bool expected) =>
        Assert.Equal(expected, PageRules.TryReadOutside(address, out _));

    [Fact]
    public void The_server_is_remembered_and_a_broken_file_asks_again()
    {
        var folder = Directory.CreateTempSubdirectory("mist-store-").FullName;
        try
        {
            var store = new ServerStore(Path.Combine(folder, "new"));
            Assert.Null(store.Read());
            store.Write(new Uri("https://mist.example.com/"));
            Assert.Equal("https://mist.example.com/", store.Read()!.AbsoluteUri);
            File.WriteAllText(Path.Combine(folder, "new", "server.txt"), "http://mist.example.com");
            Assert.Null(store.Read());
        }
        finally { Directory.Delete(folder, true); }
    }
}
