using Brucecord.Domain;

namespace Brucecord.Application.Guilds;

public static class Mappings
{
    public static GuildDto ToDto(this Guild g) => new(g.Id, g.Name, g.IconKey, g.OwnerId);

    public static ChannelDto ToDto(this Channel c) => new(c.Id, c.GuildId, c.ParentId,
        c.Type.ToString().ToLowerInvariant(), c.Name, c.Position, c.UserLimit, c.Bitrate,
        c.IsLocked, c.VideoEnabled, c.StreamingEnabled, c.SoundboardEnabled,
        c.RequirePushToTalk, c.SlowModeSeconds, c.IsReadOnly,
        c.Type == ChannelType.Text ? c.Id : null);

    public static MemberDto ToDto(this GuildMember m, string presence) => new(m.GuildId, m.UserId,
        m.User.Username, m.User.DisplayName, m.Nickname, m.Role.ToString(),
        presence, m.User.AvatarKey, m.JoinedAt, m.IsServerMuted, m.IsServerDeafened);
}
