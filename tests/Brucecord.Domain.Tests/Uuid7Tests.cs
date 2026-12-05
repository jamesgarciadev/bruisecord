using Brucecord.Domain;

namespace Brucecord.Domain.Tests;

public class Uuid7Tests
{
    [Fact]
    public void NewGuid_sets_version_7_and_rfc4122_variant()
    {
        var s = Uuid7.NewGuid().ToString();

        Assert.Equal(36, s.Length);
        Assert.Equal('7', s[14]);                                        // version nibble
        Assert.Contains(s[19], "89ab");                                   // RFC 4122 variant
    }

    [Fact]
    public void NewGuid_is_time_sortable_across_milliseconds()
    {
        var a = Uuid7.NewGuid();
        Thread.Sleep(5);
        var b = Uuid7.NewGuid();
        Assert.True(string.CompareOrdinal(a.ToString(), b.ToString()) < 0);
    }

    [Fact]
    public void NewGuid_is_unique()
    {
        var ids = Enumerable.Range(0, 10_000).Select(_ => Uuid7.NewGuid()).ToList();
        Assert.Equal(10_000, ids.Distinct().Count());
    }
}
