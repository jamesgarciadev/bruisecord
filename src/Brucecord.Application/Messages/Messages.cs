using Brucecord.Domain;

namespace Brucecord.Application.Messages;

public record AuthorDto(Guid Id, string Username, string? DisplayName, string? AvatarKey);

/// <summary>`Seq`: its place, never changes. `Rev`: the conversation's number at its last change.</summary>
public record MessageDto(Guid Id, Guid ConversationId, long Seq, long Rev, Guid Nonce, AuthorDto Author, string Content,
    DateTime CreatedAt, DateTime? EditedAt, bool IsDeleted);

/// <summary>Newest first. `Rev`: how far the conversation was when this was read.</summary>
public record MessagePageDto(long Rev, bool More, List<MessageDto> Messages);

/// <summary>`Reset`: too much was missed, load the newest page again.</summary>
public record MessageChangesDto(bool Reset, long Rev, List<MessageDto> Messages);

public record SendMessageRequest(Guid Nonce, string? Content);
public record EditMessageRequest(string? Content);

public record MessageLimits(int Page = 50, int Changes = 100, int PerWindow = 10, int WindowSeconds = 10);

/// <summary>What someone may do in a conversation they can read.</summary>
public record ConversationAccess(Guid GuildId, Guid ChannelId, string ChannelName, bool IsReadOnly, int SlowModeSeconds, GuildRole Role);

/// <summary>A conversation that lost rows for good.</summary>
public record PurgedConversation(Guid GuildId, Guid ConversationId);

/// <summary>Shares its unit of work with the other repositories.</summary>
public interface IMessageRepository
{
    /// <summary>All or nothing.</summary>
    Task<T> TogetherAsync<T>(Func<Task<T>> work);
    /// <summary>Everything read in here is from one moment.</summary>
    Task<T> AtOneMomentAsync<T>(Func<Task<T>> work);

    /// <summary>Always reads the database. Null: no such conversation, or none of theirs.</summary>
    Task<ConversationAccess?> FindAccessAsync(Guid conversationId, Guid userId);
    Task<Conversation?> FindAsync(Guid conversationId);
    /// <summary>
    /// The sender first, then the conversation, always in that order: deleting an account does the same, and otherwise the two
    /// could wait for each other. Until the end of the transaction nobody else can change this conversation's messages.
    /// </summary>
    Task<Conversation?> LockAsync(Guid conversationId, Guid userId);

    /// <summary>Their name in that server, or their own if they left.</summary>
    Task<string> NameInAsync(Guid guildId, Guid userId);
    void Add(Message message);
    Task SaveAsync();
    Task<Message?> FindByNonceAsync(Guid conversationId, Guid authorId, Guid nonce);
    Task<Message?> FindMessageAsync(Guid conversationId, Guid messageId);
    Task<DateTime?> LastSentAtAsync(Guid conversationId, Guid authorId);
    Task<List<Message>> ListBeforeAsync(Guid conversationId, long? before, int limit);
    Task<List<Message>> ListChangedSinceAsync(Guid conversationId, long rev, int limit);

    /// <summary>For text channels that have none. How many it added.</summary>
    Task<int> AddMissingAsync();

    /// <summary>Removes everything this account wrote. In a transaction, before the account itself.</summary>
    Task<List<PurgedConversation>> PurgeAsync(Guid userId);
}
