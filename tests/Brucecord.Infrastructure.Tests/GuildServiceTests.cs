using Brucecord.Application.Common;
using Brucecord.Application.Guilds;
using Brucecord.Domain;

namespace Brucecord.Infrastructure.Tests;

public class GuildServiceTests
{
    [Fact]
    public async Task ListMembers_ByAnOutsider_Is403()
    {
        var svc = new GuildService(new FakeGuildsRepository { Member = null },
            new RecordingRealtimeGateway(), new PresenceService(new FakePresenceStore()), new NoVoiceCalls());

        var ex = await Assert.ThrowsAsync<AppException>(() => svc.ListMembersAsync(Guid.NewGuid(), Guid.NewGuid()));

        Assert.Equal(403, ex.StatusCode);
    }
}
