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

    public Task<ConversationAccess?> FindAccessAsync(Guid conversationId, Guid userId) =>
        (from c in db.Conversations
         join ch in db.Channels on c.ChannelId equals ch.Id
         join m in db.GuildMembers on ch.GuildId equals m.GuildId
         where c.Id == conversationId && m.UserId == userId && m.User.DisabledAt == null
         select new ConversationAccess(ch.GuildId, ch.Id, ch.Name, ch.IsReadOnly, ch.SlowModeSeconds, m.Role)).SingleOrDefaultAsync();

    public Task<Conversation?> FindAsync(Guid conversationId) => db.Conversations.AsNoTracking().SingleOrDefaultAsync(c => c.Id == conversationId);

    public async Task<Conversation?> LockAsync(Guid conversationId, Guid userId)
    {
        await db.Database.ExecuteSqlAsync($"SELECT 1 FROM \"Users\" WHERE \"Id\" = {userId} FOR KEY SHARE");
        return (await db.Conversations.FromSql($"SELECT * FROM \"Conversations\" WHERE \"Id\" = {conversationId} FOR NO KEY UPDATE").ToListAsync()).SingleOrDefault();
    }

    public async Task<string> NameInAsync(Guid guildId, Guid userId) =>
        await db.Users.Where(u => u.Id == userId)
            .Select(u => u.GuildMemberships.Where(m => m.GuildId == guildId).Select(m => m.Nickname).FirstOrDefault() ?? u.DisplayName ?? u.Username)
            .SingleOrDefaultAsync() ?? "";

    public void Add(Message message) => db.Messages.Add(message);
    public Task SaveAsync() => db.SaveChangesAsync();

    public Task<Message?> FindByNonceAsync(Guid conversationId, Guid authorId, Guid nonce) =>
        db.Messages.Include(m => m.Author).SingleOrDefaultAsync(m => m.ConversationId == conversationId && m.AuthorId == authorId && m.Nonce == nonce);

    public Task<Message?> FindMessageAsync(Guid conversationId, Guid messageId) =>
        db.Messages.Include(m => m.Author).SingleOrDefaultAsync(m => m.ConversationId == conversationId && m.Id == messageId);

    public Task<DateTime?> LastSentAtAsync(Guid conversationId, Guid authorId) =>
        db.Messages.Where(m => m.ConversationId == conversationId && m.AuthorId == authorId).MaxAsync(m => (DateTime?)m.CreatedAt);

    public Task<List<Message>> ListBeforeAsync(Guid conversationId, long? before, int limit) =>
        db.Messages.AsNoTracking().Include(m => m.Author)
            .Where(m => m.ConversationId == conversationId && (before == null || m.Seq < before))
            .OrderByDescending(m => m.Seq).Take(limit).ToListAsync();

    public Task<List<Message>> ListChangedSinceAsync(Guid conversationId, long rev, int limit) =>
        db.Messages.AsNoTracking().Include(m => m.Author)
            .Where(m => m.ConversationId == conversationId && m.Rev > rev)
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
            SELECT * FROM "Conversations" c WHERE EXISTS (SELECT 1 FROM "Messages" m WHERE m."ConversationId" = c."Id" AND m."AuthorId" = {userId})
            ORDER BY c."Id" FOR NO KEY UPDATE
            """).ToListAsync();
        foreach (var c in touched) c.ResetRev = ++c.Rev;
        await db.SaveChangesAsync();
        await db.Messages.Where(m => m.AuthorId == userId).ExecuteDeleteAsync();
        var ids = touched.Select(c => c.Id).ToList();
        return await db.Conversations.Where(c => ids.Contains(c.Id)).Select(c => new PurgedConversation(c.Channel!.GuildId, c.Id)).ToListAsync();
    }
}
