using System.Data;
using Brucecord.Application.Messages;
using Brucecord.Domain;
using Microsoft.EntityFrameworkCore;

namespace Brucecord.Infrastructure.Messages;

public class EfMessageRepository(BrucecordDbContext db) : IMessageRepository
{
    public Task<T> TogetherAsync<T>(Func<Task<T>> work) => InStepAsync(IsolationLevel.ReadCommitted, work);
    public Task<T> AtOneMomentAsync<T>(Func<Task<T>> work) => InStepAsync(IsolationLevel.RepeatableRead, work);

    private async Task<T> InStepAsync<T>(IsolationLevel level, Func<Task<T>> work)
    {
        await using var step = await db.Database.BeginTransactionAsync(level);
        var result = await work();
        await step.CommitAsync();
        return result;
    }

    public async Task<ConversationAccess?> FindAccessAsync(Guid conversationId, Guid userId) =>
        await (from c in db.Conversations
         join ch in db.Channels on c.ChannelId equals ch.Id
         join m in db.GuildMembers on ch.GuildId equals m.GuildId
         where c.Id == conversationId && m.UserId == userId && m.User.DisabledAt == null
         select new ConversationAccess(c.Kind, ch.GuildId, ch.Id, ch.Name, ch.IsReadOnly, ch.SlowModeSeconds, m.Role, 0, 0)).SingleOrDefaultAsync()
        ?? await (from c in db.Conversations
         join m in db.ConversationMembers on c.Id equals m.ConversationId
         where c.Id == conversationId && c.Kind != ConversationKind.Channel && m.UserId == userId && m.User.DisabledAt == null
         select new ConversationAccess(c.Kind, null, null, "", false, 0, GuildRole.Member, m.FromSeq, m.FromRev)).SingleOrDefaultAsync();

    public Task<Conversation?> FindAsync(Guid conversationId) => db.Conversations.AsNoTracking().SingleOrDefaultAsync(c => c.Id == conversationId);

    public async Task<Conversation?> LockAsync(Guid conversationId, Guid userId)
    {
        await LockUsersAsync(userId);
        return (await db.Conversations.FromSql($"SELECT * FROM \"Conversations\" WHERE \"Id\" = {conversationId} FOR NO KEY UPDATE").ToListAsync()).SingleOrDefault();
    }

    public Task LockUsersAsync(params Guid[] userIds) =>
        db.Database.ExecuteSqlAsync($"SELECT 1 FROM \"Users\" WHERE \"Id\" = ANY({userIds}) ORDER BY \"Id\" FOR KEY SHARE");

    public Task<List<Guid>> ListFriendsAmongAsync(Guid userId, IReadOnlyCollection<Guid> ids) =>
        db.Users.Where(u => ids.Contains(u.Id) && u.Id != userId && u.DisabledAt == null
                            && u.GuildMemberships.Any(m => m.Guild.Members.Any(o => o.UserId == userId))).Select(u => u.Id).ToListAsync();

    private IQueryable<Conversation> WithPeople => db.Conversations.Include(c => c.People).ThenInclude(p => p.User);
    public Task<Conversation?> FindWithPeopleAsync(Guid conversationId) =>
        WithPeople.SingleOrDefaultAsync(c => c.Id == conversationId && c.Kind != ConversationKind.Channel);
    public Task<Conversation?> FindPrivateAsync(string pairKey) => WithPeople.SingleOrDefaultAsync(c => c.PairKey == pairKey);
    public Task<List<Conversation>> ListForAsync(Guid userId) =>
        WithPeople.AsNoTracking().Where(c => c.Kind != ConversationKind.Channel && c.People.Any(p => p.UserId == userId)).ToListAsync();

    public async Task AddPrivateAsync(string pairKey, Guid a, Guid b)
    {
        // The second of two at once waits here for the first, and then finds it there.
        await db.Database.ExecuteSqlAsync($"""
            INSERT INTO "Conversations" ("Id", "Kind", "PairKey", "LastSeq", "Rev", "ResetRev", "CreatedAt", "UpdatedAt")
            VALUES ({Uuid7.NewGuid()}, {(int)ConversationKind.Private}, {pairKey}, 0, 0, 0, now(), now()) ON CONFLICT ("PairKey") DO NOTHING
            """);
        await db.Database.ExecuteSqlAsync($"""
            INSERT INTO "ConversationMembers" ("ConversationId", "UserId", "FromSeq", "FromRev", "JoinedAt")
            SELECT c."Id", p, 0, 0, now() FROM "Conversations" c, unnest({new[] { a, b }}) p WHERE c."PairKey" = {pairKey} ON CONFLICT DO NOTHING
            """);
    }

    public void Add(Conversation conversation) => db.Conversations.Add(conversation);
    public void Remove(Conversation conversation) => db.Conversations.Remove(conversation);

    public Task<List<Message>> ListLastAsync(Guid userId) =>
        db.ConversationMembers.Where(p => p.UserId == userId)
            .SelectMany(p => db.Messages.Where(m => m.ConversationId == p.ConversationId && m.Seq > p.FromSeq).OrderByDescending(m => m.Seq).Take(1))
            .Include(m => m.Author).Include(m => m.Target).AsNoTracking().ToListAsync();

    public Task<List<Guid>> ListReadersAsync(Guid conversationId, long seq) =>
        db.ConversationMembers.Where(p => p.ConversationId == conversationId && p.FromSeq < seq).Select(p => p.UserId).ToListAsync();

    public async Task<string> NameInAsync(Guid guildId, Guid userId) =>
        await db.Users.Where(u => u.Id == userId)
            .Select(u => u.GuildMemberships.Where(m => m.GuildId == guildId).Select(m => m.Nickname).FirstOrDefault() ?? u.DisplayName ?? u.Username)
            .SingleOrDefaultAsync() ?? "";

    public void Add(Message message) => db.Messages.Add(message);
    public Task SaveAsync() => db.SaveChangesAsync();

    public Task<Message?> FindByNonceAsync(Guid conversationId, Guid authorId, Guid nonce) =>
        db.Messages.Include(m => m.Author).SingleOrDefaultAsync(m => m.ConversationId == conversationId && m.AuthorId == authorId && m.Nonce == nonce);

    public Task<Message?> FindMessageAsync(Guid conversationId, Guid messageId) =>
        db.Messages.Include(m => m.Author).Include(m => m.Target).SingleOrDefaultAsync(m => m.ConversationId == conversationId && m.Id == messageId);

    private IQueryable<Message> OpenCalls => db.Messages.Where(m => m.Event == MessageEvent.Call && m.Content == "");
    public Task<Message?> FindOpenCallAsync(Guid conversationId) => OpenCalls.Include(m => m.Author).FirstOrDefaultAsync(m => m.ConversationId == conversationId);
    public Task<List<Guid>> ListOpenCallsAsync() => OpenCalls.Select(m => m.ConversationId).Distinct().ToListAsync();
    public Task<Message?> FindNewestAsync(Guid conversationId) =>
        db.Messages.Include(m => m.Author).Where(m => m.ConversationId == conversationId).OrderByDescending(m => m.Seq).FirstOrDefaultAsync();

    public Task<DateTime?> LastSentAtAsync(Guid conversationId, Guid authorId) =>
        db.Messages.Where(m => m.ConversationId == conversationId && m.AuthorId == authorId).MaxAsync(m => (DateTime?)m.CreatedAt);

    public Task<List<Message>> ListBeforeAsync(Guid conversationId, long from, long? before, int limit) =>
        db.Messages.AsNoTracking().Include(m => m.Author).Include(m => m.Target)
            .Where(m => m.ConversationId == conversationId && m.Seq > from && (before == null || m.Seq < before))
            .OrderByDescending(m => m.Seq).Take(limit).ToListAsync();

    public Task<List<Message>> ListChangedSinceAsync(Guid conversationId, long from, long rev, int limit) =>
        db.Messages.AsNoTracking().Include(m => m.Author).Include(m => m.Target)
            .Where(m => m.ConversationId == conversationId && m.Seq > from && m.Rev > rev)
            .OrderBy(m => m.Rev).Take(limit).ToListAsync();

    public Task<int> AddMissingAsync() => db.Database.ExecuteSqlAsync($"""
        INSERT INTO "Conversations" ("Id", "Kind", "ChannelId", "LastSeq", "Rev", "ResetRev", "CreatedAt", "UpdatedAt")
        SELECT c."Id", {(int)ConversationKind.Channel}, c."Id", 0, 0, 0, now(), now() FROM "Channels" c
        WHERE c."Type" = {(int)ChannelType.Text} AND NOT EXISTS (SELECT 1 FROM "Conversations" x WHERE x."ChannelId" = c."Id")
        ON CONFLICT DO NOTHING
        """);

    public async Task<List<PurgedConversation>> PurgeAsync(Guid userId)
    {
        // Waits for their message that is just being sent, and lets no other one start.
        await db.Database.ExecuteSqlAsync($"SELECT 1 FROM \"Users\" WHERE \"Id\" = {userId} FOR UPDATE");
        var touched = await db.Conversations.FromSql($"""
            SELECT * FROM "Conversations" c
            WHERE EXISTS (SELECT 1 FROM "Messages" m WHERE m."ConversationId" = c."Id" AND (m."AuthorId" = {userId} OR m."TargetId" = {userId}))
               OR EXISTS (SELECT 1 FROM "ConversationMembers" p WHERE p."ConversationId" = c."Id" AND p."UserId" = {userId})
            ORDER BY c."Id" FOR NO KEY UPDATE
            """).ToListAsync();
        var ids = touched.Select(c => c.Id).ToList();
        await db.ConversationMembers.Where(p => ids.Contains(p.ConversationId)).LoadAsync();
        var purged = new List<PurgedConversation>();
        foreach (var c in touched)
        {
            c.ResetRev = ++c.Rev;
            foreach (var p in c.People.Where(p => p.UserId == userId).ToList()) c.People.Remove(p);
            ConversationService.PassOn(c, userId);
            var gone = c.Kind == ConversationKind.Private || (c.Kind == ConversationKind.Group && c.People.Count == 0);
            var to = c.ChannelId is { } channel
                ? Audience.Of(await db.Channels.Where(x => x.Id == channel).Select(x => x.GuildId).SingleAsync())
                : new Audience(null, c.People.Select(p => p.UserId).ToList());
            purged.Add(new PurgedConversation(c.Id, c.Rev, to, gone));
            if (gone) db.Conversations.Remove(c);
        }
        await db.SaveChangesAsync();
        await db.Messages.Where(m => m.AuthorId == userId).ExecuteDeleteAsync();
        return purged;
    }
}
