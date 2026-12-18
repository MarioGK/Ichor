using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Queues.Stream;

public sealed record PresenceEntry(
    WorkspaceId WorkspaceId,
    UserId UserId,
    string ConnectionId,
    PresenceState State,
    DateTimeOffset LastSeenAt = default,
    ProjectId? ProjectId = null,
    ThreadId? ThreadId = null,
    DateTimeOffset? TypingUntil = null);

public readonly record struct StreamPruneResult(
    int DeletedCount,
    long RetentionFloor);

public sealed record UiOutboxEntry(
    TopicKey Topic,
    WorkspaceId WorkspaceId,
    string Kind,
    string PayloadJson,
    ProjectId? ProjectId = null,
    ThreadId? ThreadId = null,
    long? Revision = null,
    DateTimeOffset? CreatedAt = null);

public sealed record UiOutboxRow(
    long Id,
    TopicKey Topic,
    WorkspaceId WorkspaceId,
    string Kind,
    string PayloadJson,
    DateTimeOffset CreatedAt,
    ProjectId? ProjectId = null,
    ThreadId? ThreadId = null,
    long? Revision = null,
    DateTimeOffset? ProjectedAt = null);

public readonly record struct UiOutboxProjectionResult(
    int ReadCount,
    int InsertedCount,
    int DeduplicatedCount,
    long LastOutboxId,
    long LastStreamSeq);
