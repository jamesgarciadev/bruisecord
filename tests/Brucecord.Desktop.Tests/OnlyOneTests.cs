using Brucecord.Desktop;

namespace Brucecord.Desktop.Tests;

public class OnlyOneTests
{
    [Fact]
    public void Starting_it_again_opens_the_first_one()
    {
        var name = "Mist-test-" + Guid.NewGuid();
        using var asked = new SemaphoreSlim(0);
        using (var first = new OnlyOne(name))
        {
            Assert.True(first.First);
            first.WhenAsked(() => asked.Release());
            Assert.False(asked.Wait(200));
            for (var i = 0; i < 2; i++)
            {
                using var second = new OnlyOne(name);
                Assert.False(second.First);
                Assert.True(asked.Wait(2000));
            }
        }
        using var later = new OnlyOne(name);
        Assert.True(later.First);
    }
}
