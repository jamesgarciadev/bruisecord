using Brucecord.Domain;

namespace Brucecord.Application.Messages;

public record AuthorDto(Guid Id, string Username, string? DisplayName, string? AvatarKey);

/// <summary>`Seq`: its place, never changes. `Rev`: the conversation's number at its last change.</summary>
public record MessageDto(Guid Id, Guid ConversationId, long Seq, long Rev, Guid Nonce, AuthorDto Author, string Content,
    DateTime CreatedAt, DateTime? EditedAt, bool IsDeleted, string? Event, AuthorDto? Target);

/// <summary>`Kind`: private or group. `Rev`: how new this is; notices can arrive in the wrong order. `Last` only in the list.</summary>
public record ConversationDto(Guid Id, long Rev, string Kind, string? Name, Guid? CreatorId, List<AuthorDto> People, DateTime CreatedAt, MessageDto? Last);
public record CreateGroupRequest(List<Guid>? UserIds, string? Name);
public record RenameGroupRequest(string? Name);

/// <summary>Who gets a notice: everyone in a server, or these people.</summary>
public record Audience(Guid? GuildId, IReadOnlyCollection<Guid> UserIds)
{
    public static Audience Of(Guid guildId) => new(guildId, []);
}

/// <summary>Newest first. `Rev`: how far the conversation was when this was read.</summary>
public record MessagePageDto(long Rev, bool More, List<MessageDto> Messages);

/// <summary>`Reset`: too much was missed, load the newest page again.</summary>
public record MessageChangesDto(bool Reset, long Rev, List<MessageDto> Messages);

public record SendMessageRequest(Guid Nonce, string? Content);
public record EditMessageRequest(string? Content);

public record MessageLimits(int Page = 50, int Changes = 100, int PerWindow = 10, int WindowSeconds = 10);

/// <summary>What someone may do in a conversation they can read.</summary>
public record ConversationAccess(ConversationKind Kind, Guid? GuildId, Guid? ChannelId, string ChannelName, bool IsReadOnly, int SlowModeSeconds,
    GuildRole Role, long FromSeq, long FromRev);

/// <summary>A conversation that lost rows for good, or is gone itself.</summary>
public record PurgedConversation(Guid ConversationId, long Rev, Audience To, bool Gone);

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

    /// <summary>
    /// Before the conversation, and all at once. Nobody can delete these accounts until the end of the transaction.
    /// </summary>
    Task LockUsersAsync(params Guid[] userIds);
    /// <summary>Those of them who share a server with this user and aren't disabled.</summary>
    Task<List<Guid>> ListFriendsAmongAsync(Guid userId, IReadOnlyCollection<Guid> ids);

    Task<Conversation?> FindWithPeopleAsync(Guid conversationId);
    Task<Conversation?> FindPrivateAsync(string pairKey);
    /// <summary>Changes nothing if it is there already.</summary>
    Task AddPrivateAsync(string pairKey, Guid a, Guid b);
    void Add(Conversation conversation);
    void Remove(Conversation conversation);
    /// <summary>Their private conversations and groups.</summary>
    Task<List<Conversation>> ListForAsync(Guid userId);
    /// <summary>The newest message of each of those that they may see.</summary>
    Task<List<Message>> ListLastAsync(Guid userId);
    /// <summary>Who may see this message now. Not for channels.</summary>
    Task<List<Guid>> ListReadersAsync(Guid conversationId, long seq);

    /// <summary>Their name in that server, or their own if they left.</summary>
    Task<string> NameInAsync(Guid guildId, Guid userId);
    void Add(Message message);
    Task SaveAsync();
    Task<Message?> FindByNonceAsync(Guid conversationId, Guid authorId, Guid nonce);
    Task<Message?> FindMessageAsync(Guid conversationId, Guid messageId);
    /// <summary>The line of the call that is on in this conversation.</summary>
    Task<Message?> FindOpenCallAsync(Guid conversationId);
    /// <summary>The conversations that have such a line.</summary>
    Task<List<Guid>> ListOpenCallsAsync();
    Task<Message?> FindNewestAsync(Guid conversationId);
    Task<DateTime?> LastSentAtAsync(Guid conversationId, Guid authorId);
    /// <param name="from">Only messages above this place.</param>
    Task<List<Message>> ListBeforeAsync(Guid conversationId, long from, long? before, int limit);
    Task<List<Message>> ListChangedSinceAsync(Guid conversationId, long from, long rev, int limit);

    /// <summary>For text channels that have none. How many it added.</summary>
    Task<int> AddMissingAsync();

    /// <summary>
    /// Removes everything this account wrote, its private conversations, and it from its groups. In a transaction, before the
    /// account itself.
    /// </summary>
    Task<List<PurgedConversation>> PurgeAsync(Guid userId);
}
