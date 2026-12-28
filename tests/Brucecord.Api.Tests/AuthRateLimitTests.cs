using System.Net;
using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;

namespace Brucecord.Api.Tests;

/// <summary>
/// Bible §6.1: login 5/min and register 3/hour, per client address. Runs the real API pipeline.
/// The empty body is rejected (400) before any database access, so 400 = let through, 429 = limited.
/// </summary>
public class AuthRateLimitTests
{
    private const string Login = "/api/auth/login";
    private const string Register = "/api/auth/register";
    private const string Vite = "127.0.0.1"; // our own proxy, on the same machine as the API

    private static WebApplicationFactory<Program> Api(string? trustedNetwork = null) =>
        new WebApplicationFactory<Program>().WithWebHostBuilder(b =>
        {
            b.UseSetting("Jwt:SigningKey", Convert.ToBase64String(RandomNumberGenerator.GetBytes(48)));
            // Nowhere, also on a computer where both are running: turning down a bad login needs neither.
            b.UseSetting("Redis:ConnectionString", "localhost:1,connectTimeout=300");
            b.UseSetting("ConnectionStrings:Postgres", "Host=localhost;Port=1");
            if (trustedNetwork is not null) b.UseSetting("ReverseProxy:TrustedNetworks:0", trustedNetwork);
        });

    /// <summary>One request arriving over a connection from <paramref name="peer"/>.</summary>
    private static async Task<int> Post(
        WebApplicationFactory<Program> api, string path, string peer, string? forwardedFor = null)
    {
        var ctx = await api.Server.SendAsync(c =>
        {
            c.Connection.RemoteIpAddress = IPAddress.Parse(peer);
            c.Request.Method = "POST";
            c.Request.Path = path;
            c.Request.ContentType = "application/json";
            c.Request.Body = new MemoryStream(Encoding.UTF8.GetBytes("{}"));
            if (forwardedFor is not null) c.Request.Headers["X-Forwarded-For"] = forwardedFor;
        });
        return ctx.Response.StatusCode;
    }

    [Theory]
    [InlineData(Login, 5)]
    [InlineData(Register, 3)]
    public async Task One_address_hitting_the_limit_does_not_block_another(string path, int limit)
    {
        using var api = Api();
        for (var i = 0; i < limit; i++) Assert.Equal(400, await Post(api, path, "203.0.113.1"));
        Assert.Equal(429, await Post(api, path, "203.0.113.1"));
        Assert.Equal(400, await Post(api, path, "203.0.113.2"));
    }

    [Theory]
    [InlineData(Login, 5)]
    [InlineData(Register, 3)]
    public async Task People_behind_our_proxy_are_counted_separately(string path, int limit)
    {
        using var api = Api();
        for (var i = 0; i < limit; i++) Assert.Equal(400, await Post(api, path, Vite, "192.168.1.50"));
        Assert.Equal(429, await Post(api, path, Vite, "192.168.1.50"));
        Assert.Equal(400, await Post(api, path, Vite, "192.168.1.51"));
    }

    [Fact]
    public async Task People_behind_tailscale_serve_and_our_proxy_are_counted_separately()
    {
        // tailscaled -> Vite -> API: both hops are on this machine.
        using var api = Api();
        for (var i = 0; i < 5; i++) Assert.Equal(400, await Post(api, Login, Vite, "100.64.0.1, 127.0.0.1"));
        Assert.Equal(429, await Post(api, Login, Vite, "100.64.0.1, 127.0.0.1"));
        Assert.Equal(400, await Post(api, Login, Vite, "100.64.0.2, 127.0.0.1"));
    }

    [Fact]
    public async Task A_direct_client_cannot_dodge_the_limit_with_a_forged_header()
    {
        using var api = Api();
        for (var i = 0; i < 5; i++) Assert.Equal(400, await Post(api, Login, "203.0.113.1", $"10.0.0.{i}"));
        Assert.Equal(429, await Post(api, Login, "203.0.113.1", "10.0.0.99"));
    }

    [Theory]
    [InlineData("10.0.0.{0}, 192.168.1.50")]
    [InlineData("10.0.0.{0}, 127.0.0.1, 192.168.1.50")]
    public async Task A_client_behind_our_proxy_cannot_dodge_the_limit_with_a_forged_header(string header)
    {
        // The proxy appends the real address after whatever the client sent.
        using var api = Api();
        for (var i = 0; i < 5; i++) Assert.Equal(400, await Post(api, Login, Vite, string.Format(header, i)));
        Assert.Equal(429, await Post(api, Login, Vite, string.Format(header, 99)));
    }

    [Fact]
    public async Task Another_proxy_is_trusted_only_when_configured()
    {
        const string caddy = "::ffff:172.30.0.5"; // containers report IPv4 peers in IPv6 form
        using (var api = Api("172.30.0.0/24"))
        {
            for (var i = 0; i < 6; i++) Assert.Equal(400, await Post(api, Login, caddy, $"203.0.113.{i}"));
        }
        using (var api = Api())
        {
            for (var i = 0; i < 5; i++) await Post(api, Login, caddy, $"203.0.113.{i}");
            Assert.Equal(429, await Post(api, Login, caddy, "203.0.113.99"));
        }
    }

    [Fact]
    public async Task One_ipv6_network_counts_as_one_client()
    {
        // A single home or server gets a whole /64, i.e. unlimited addresses.
        using var api = Api();
        for (var i = 1; i <= 5; i++) Assert.Equal(400, await Post(api, Login, $"2001:db8:0:1::{i}"));
        Assert.Equal(429, await Post(api, Login, "2001:db8:0:1::99"));
        Assert.Equal(400, await Post(api, Login, "2001:db8:0:2::1"));
    }

    [Fact]
    public async Task The_same_ipv4_address_counts_once_in_either_form()
    {
        using var api = Api();
        for (var i = 0; i < 5; i++) Assert.Equal(400, await Post(api, Login, "203.0.113.1"));
        Assert.Equal(429, await Post(api, Login, "::ffff:203.0.113.1"));
    }
}
