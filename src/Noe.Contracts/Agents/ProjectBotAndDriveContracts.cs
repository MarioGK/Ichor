using Noe.Primitives;

namespace Noe.Contracts.Agents;

public enum DriveDocumentKind
{
    BotMd,
    TeamMd,
    NotesMd,
    DigestMd,
    AgentsMd,
    Page
}

public enum DriveWriteStatus
{
    Applied,
    ConflictCopyCreated
}

/// <summary>
/// One persistent, persona-free Project Bot per repository.
/// </summary>
public sealed record ProjectBotDescriptor
{
    public ProjectBotDescriptor(
        ProjectId projectId,
        ThreadId botId,
        WorkspaceId workspaceId,
        string repositoryId,
        string accentToken,
        string defaultBranch,
        DateTimeOffset createdAtUtc)
    {
        ArgumentException.ThrowIfNullOrEmpty(projectId.Value);
        ArgumentException.ThrowIfNullOrEmpty(botId.Value);
        ArgumentException.ThrowIfNullOrEmpty(workspaceId.Value);
        ArgumentException.ThrowIfNullOrWhiteSpace(repositoryId);
        ArgumentException.ThrowIfNullOrWhiteSpace(accentToken);
        ArgumentException.ThrowIfNullOrWhiteSpace(defaultBranch);

        var expectedBotId = ThreadId.ForProjectBot(projectId);
        if (botId != expectedBotId)
            throw new ArgumentException($"BotId must equal deterministic ThreadId.ForProjectBot({projectId.Value}).", nameof(botId));

        ProjectId = projectId;
        BotId = botId;
        WorkspaceId = workspaceId;
        RepositoryId = repositoryId;
        AccentToken = accentToken;
        DefaultBranch = defaultBranch;
        CreatedAtUtc = createdAtUtc.ToUniversalTime();
    }

    public ProjectId ProjectId { get; init; }
    public ThreadId BotId { get; init; }
    public WorkspaceId WorkspaceId { get; init; }
    public string RepositoryId { get; init; }
    public string AccentToken { get; init; }
    public string DefaultBranch { get; init; }
    public DateTimeOffset CreatedAtUtc { get; init; }

    public static ProjectBotDescriptor ForProject(
        ProjectId projectId,
        WorkspaceId workspaceId,
        string repositoryId,
        string accentToken,
        string defaultBranch,
        DateTimeOffset createdAtUtc) =>
        new(projectId, ThreadId.ForProjectBot(projectId), workspaceId, repositoryId, accentToken, defaultBranch, createdAtUtc);
}

public sealed record DriveDocument
{
    public DriveDocument(
        ProjectId projectId,
        string path,
        DriveDocumentKind kind,
        long version,
        Sha256Digest contentDigest,
        string content,
        bool isPrivate,
        UserId? ownerUserId,
        UserId updatedByUserId,
        DateTimeOffset updatedAtUtc,
        string? conflictOfPath = null,
        long? baseVersion = null)
    {
        ArgumentException.ThrowIfNullOrEmpty(projectId.Value);
        ArgumentException.ThrowIfNullOrWhiteSpace(path);
        ArgumentOutOfRangeException.ThrowIfNegative(version);
        ArgumentException.ThrowIfNullOrEmpty(contentDigest.Value);
        ArgumentNullException.ThrowIfNull(content);
        ArgumentException.ThrowIfNullOrEmpty(updatedByUserId.Value);
        if (baseVersion is < 0)
            throw new ArgumentOutOfRangeException(nameof(baseVersion), "BaseVersion cannot be negative.");
        if (isPrivate && ownerUserId is null)
            throw new ArgumentException("Private Drive documents must specify OwnerUserId.", nameof(ownerUserId));

        ProjectId = projectId;
        Path = path;
        Kind = kind;
        Version = version;
        ContentDigest = contentDigest;
        Content = content;
        IsPrivate = isPrivate;
        OwnerUserId = ownerUserId;
        UpdatedByUserId = updatedByUserId;
        UpdatedAtUtc = updatedAtUtc.ToUniversalTime();
        ConflictOfPath = conflictOfPath;
        BaseVersion = baseVersion;
    }

    public ProjectId ProjectId { get; init; }
    public string Path { get; init; }
    public DriveDocumentKind Kind { get; init; }
    public long Version { get; init; }
    public Sha256Digest ContentDigest { get; init; }
    public string Content { get; init; }
    public bool IsPrivate { get; init; }
    public UserId? OwnerUserId { get; init; }
    public UserId UpdatedByUserId { get; init; }
    public DateTimeOffset UpdatedAtUtc { get; init; }
    public string? ConflictOfPath { get; init; }
    public long? BaseVersion { get; init; }
}

public sealed record DriveWriteRequest
{
    public DriveWriteRequest(
        ProjectId projectId,
        string path,
        DriveDocumentKind kind,
        long expectedVersion,
        string content,
        bool isPrivate,
        UserId? ownerUserId,
        UserId actorUserId,
        RequestId requestId,
        bool createConflictCopyOnMismatch = true)
    {
        ArgumentException.ThrowIfNullOrEmpty(projectId.Value);
        ArgumentException.ThrowIfNullOrWhiteSpace(path);
        ArgumentOutOfRangeException.ThrowIfNegative(expectedVersion);
        ArgumentNullException.ThrowIfNull(content);
        ArgumentException.ThrowIfNullOrEmpty(actorUserId.Value);
        ArgumentException.ThrowIfNullOrEmpty(requestId.Value);
        if (isPrivate && ownerUserId is null)
            throw new ArgumentException("Private Drive writes must specify OwnerUserId.", nameof(ownerUserId));

        ProjectId = projectId;
        Path = path;
        Kind = kind;
        ExpectedVersion = expectedVersion;
        Content = content;
        IsPrivate = isPrivate;
        OwnerUserId = ownerUserId;
        ActorUserId = actorUserId;
        RequestId = requestId;
        CreateConflictCopyOnMismatch = createConflictCopyOnMismatch;
    }

    public ProjectId ProjectId { get; init; }
    public string Path { get; init; }
    public DriveDocumentKind Kind { get; init; }
    public long ExpectedVersion { get; init; }
    public string Content { get; init; }
    public bool IsPrivate { get; init; }
    public UserId? OwnerUserId { get; init; }
    public UserId ActorUserId { get; init; }
    public RequestId RequestId { get; init; }
    public bool CreateConflictCopyOnMismatch { get; init; }
}

public sealed record DriveWriteOutcome
{
    public DriveWriteOutcome(
        DriveWriteStatus status,
        DriveDocument document,
        long currentVersion,
        Sha256Digest currentDigest,
        string? conflictCopyPath = null)
    {
        ArgumentNullException.ThrowIfNull(document);
        ArgumentOutOfRangeException.ThrowIfNegative(currentVersion);
        ArgumentException.ThrowIfNullOrEmpty(currentDigest.Value);

        switch (status)
        {
            case DriveWriteStatus.Applied:
                if (!string.IsNullOrEmpty(conflictCopyPath))
                    throw new ArgumentException("Applied write outcomes must not set ConflictCopyPath.", nameof(conflictCopyPath));
                if (currentVersion != document.Version)
                    throw new ArgumentException("Applied write outcomes must match Document.Version.", nameof(currentVersion));
                if (currentDigest != document.ContentDigest)
                    throw new ArgumentException("Applied write outcomes must match Document.ContentDigest.", nameof(currentDigest));
                break;
            case DriveWriteStatus.ConflictCopyCreated:
                if (string.IsNullOrWhiteSpace(conflictCopyPath))
                    throw new ArgumentException("Conflict copy outcomes must specify ConflictCopyPath.", nameof(conflictCopyPath));
                if (!string.Equals(conflictCopyPath, document.Path, StringComparison.Ordinal))
                    throw new ArgumentException("ConflictCopyPath must match the conflict copy Document.Path.", nameof(conflictCopyPath));
                break;
            default:
                throw new ArgumentOutOfRangeException(nameof(status), status, "Unsupported DriveWriteStatus.");
        }

        Status = status;
        Document = document;
        CurrentVersion = currentVersion;
        CurrentDigest = currentDigest;
        ConflictCopyPath = conflictCopyPath;
    }

    public DriveWriteStatus Status { get; init; }
    public DriveDocument Document { get; init; }
    public long CurrentVersion { get; init; }
    public Sha256Digest CurrentDigest { get; init; }
    public string? ConflictCopyPath { get; init; }

    public static DriveWriteOutcome Applied(DriveDocument document)
    {
        ArgumentNullException.ThrowIfNull(document);
        return new(DriveWriteStatus.Applied, document, document.Version, document.ContentDigest);
    }

    public static DriveWriteOutcome ConflictCopy(DriveDocument conflictCopy, long currentVersion, Sha256Digest currentDigest)
    {
        ArgumentNullException.ThrowIfNull(conflictCopy);
        return new(DriveWriteStatus.ConflictCopyCreated, conflictCopy, currentVersion, currentDigest, conflictCopy.Path);
    }
}

public sealed record DriveLearningProposal(
    RequestId ProposalId,
    ProjectId ProjectId,
    string TargetPath,
    DriveDocumentKind TargetKind,
    long BaseVersion,
    Sha256Digest BaseDigest,
    string ProposedContent,
    string Rationale,
    UserId ProposedByUserId,
    ThreadId SourceThreadId,
    NeedsYouKind Kind,
    NeedsYouState State,
    DateTimeOffset CreatedAtUtc,
    UserId? DecidedByUserId = null,
    DateTimeOffset? DecidedAtUtc = null);

public sealed record NestedAgentsDocument(
    string Path,
    int Depth,
    long Version,
    Sha256Digest ContentDigest,
    string Content);
