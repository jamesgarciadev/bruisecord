using Brucecord.Desktop;

namespace Brucecord.Desktop.Tests;

public class PushToTalkTests
{
    [Theory]
    [InlineData("F24", Keys.F24)]
    [InlineData("XButton1", Keys.XButton1)]
    [InlineData("LButton", Keys.None)] // always in use
    [InlineData("Control, A", Keys.None)]
    [InlineData("nonsense", Keys.None)]
    [InlineData("", Keys.None)]
    public void Reads_only_one_usable_key(string saved, Keys expected)
    {
        var folder = Directory.CreateTempSubdirectory("mist-keys-").FullName;
        try
        {
            File.WriteAllText(Path.Combine(folder, "push-to-talk.txt"), saved);
            using var pushToTalk = new PushToTalk(folder);
            Assert.Equal(expected, pushToTalk.Key);
        }
        finally { Directory.Delete(folder, true); }
    }

    [Fact]
    public void Is_off_until_a_key_is_chosen_and_can_be_turned_off_again()
    {
        var folder = Directory.CreateTempSubdirectory("mist-keys-").FullName;
        try
        {
            using (var first = new PushToTalk(Path.Combine(folder, "new")))
            {
                Assert.Equal(Keys.None, first.Key);
                first.Choose(Keys.LButton);
                Assert.Equal(Keys.None, first.Key);
                first.Choose(Keys.XButton2);
            }
            using var second = new PushToTalk(Path.Combine(folder, "new"));
            Assert.Equal(Keys.XButton2, second.Key);
            second.Choose(Keys.None);
            using var third = new PushToTalk(Path.Combine(folder, "new"));
            Assert.Equal(Keys.None, third.Key);
        }
        finally { Directory.Delete(folder, true); }
    }
}
