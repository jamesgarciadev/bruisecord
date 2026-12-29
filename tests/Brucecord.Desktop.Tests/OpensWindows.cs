namespace Brucecord.Desktop.Tests;

/// <summary>
/// Tests that open windows run on the throwaway machines of GitHub, not on anyone's own PC: even far off the screen, a
/// window can take the keyboard or turn up somewhere.
/// </summary>
internal static class OpensWindows
{
    public const string Why = "Opens windows, so it only runs on GitHub (CI job desktop).";

    public static bool OnGitHub =>
        Environment.GetEnvironmentVariable("GITHUB_ACTIONS") == "true" && Environment.GetEnvironmentVariable("RUNNER_ENVIRONMENT") == "github-hosted";

    /// <summary>The run against the test copy, which is on someone's own PC. Only after its user has said yes.</summary>
    public static bool TestCopy => Environment.GetEnvironmentVariable("MIST_TEST_COPY") == "1";

    /// <summary>Every window of these tests is made after this, also if a test forgot its attribute.</summary>
    public static void Check()
    {
        if (!OnGitHub && !TestCopy) throw new InvalidOperationException(Why);
    }
}

public sealed class WindowFactAttribute : FactAttribute
{
    public WindowFactAttribute() { if (!OpensWindows.OnGitHub) Skip = OpensWindows.Why; }
}

public sealed class WindowTheoryAttribute : TheoryAttribute
{
    public WindowTheoryAttribute() { if (!OpensWindows.OnGitHub) Skip = OpensWindows.Why; }
}

public class OpensWindowsTests
{
    [Fact]
    public void They_are_not_skipped_on_GitHub()
    {
        if (Environment.GetEnvironmentVariable("CI") == "true") Assert.Null(new WindowFactAttribute().Skip);
    }

    [Fact]
    public void Every_test_of_the_browser_part_is_marked() =>
        Assert.All(typeof(MistBrowserTests).GetMethods().Where(m => m.IsDefined(typeof(FactAttribute), true)),
            m => Assert.True(m.IsDefined(typeof(WindowFactAttribute), false) || m.IsDefined(typeof(WindowTheoryAttribute), false), m.Name));
}
