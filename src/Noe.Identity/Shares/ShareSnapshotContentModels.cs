using System.Collections.Immutable;
using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Identity.Shares;

public enum ShareSnapshotItemKind
{
    Message,
    Aside,
    PrivateNote,
    SecretRequest,
    Artifact,
    Diff,
    Summary,
    Status
}

/// <summary>
/// Live source item passed into the freeze pipeline. Copied and sanitized before persistence.
/// </summary>
public sealed class ShareSnapshotSourceItem
{
    public required ShareSnapshotItemKind Kind { get; init; }
    public string Author { get; init; } = string.Empty;
    public string Body { get; init; } = string.Empty;
    public DateTimeOffset CreatedAt { get; init; }
    public IDictionary<string, string>? Metadata { get; init; }
    public bool IsAside { get; init; }
    public bool IsPrivate { get; init; }
    public bool IsSecretRequest { get; init; }
}

/// <summary>
/// Live source document passed into the freeze pipeline. Mutations after freezing do not affect stored snapshots.
/// </summary>
public sealed class ShareSnapshotSourceDocument
{
    public required string Title { get; init; }
    public required string SourceRef { get; init; }
    public IList<ShareSnapshotSourceItem> Items { get; init; } = [];

    /// <summary>
    /// Ignored. Caller-rendered HTML could carry stripped asides, private notes or secrets, so the frozen page is
    /// always rendered from the filtered <see cref="Items"/>.
    /// </summary>
    public string? HtmlBody { get; init; }

    /// <summary>
    /// Only its presence matters: when set, a JSON view rendered from the filtered <see cref="Items"/> is frozen
    /// alongside the HTML. The caller-supplied text itself is never stored.
    /// </summary>
    public string? JsonBody { get; init; }
}

/// <summary>
/// Immutable frozen item produced by <see cref="ShareSnapshotFreezer"/>.
/// </summary>
public sealed record FrozenShareSnapshotItem(
    ShareSnapshotItemKind Kind,
    string Author,
    string Body,
    DateTimeOffset CreatedAt,
    ImmutableDictionary<string, string> Metadata);

/// <summary>
/// Immutable frozen snapshot payload persisted in <see cref="IShareSnapshotContentStore"/>.
/// </summary>
public sealed record FrozenShareSnapshotContent(
    ShareSnapshotId SnapshotId,
    WorkspaceId WorkspaceId,
    ShareSnapshotKind Kind,
    string SourceRef,
    string Title,
    ImmutableArray<FrozenShareSnapshotItem> Items,
    string FrozenHtml,
    string? FrozenJson,
    Sha256Digest ContentDigest,
    DateTimeOffset FrozenAt);

/// <summary>
/// Persisted token metadata. Stores only the token digest, never the raw capability token.
/// </summary>
public sealed record ShareSnapshotTokenRecord(
    Sha256Digest TokenDigest,
    ShareSnapshotId SnapshotId,
    WorkspaceId WorkspaceId,
    int Version,
    UserId CreatedBy,
    DateTimeOffset CreatedAt,
    DateTimeOffset ExpiresAt,
    DateTimeOffset? RevokedAt = null);

/// <summary>
/// Stored aggregate combining the snapshot record with its monotonic version.
/// </summary>
public sealed record StoredShareSnapshot(
    ShareSnapshotRecord Record,
    int Version);

public enum ShareSnapshotAuditAction
{
    Frozen,
    TokenIssued,
    Resolved,
    ResolveDenied,
    Revoked
}

public sealed record ShareSnapshotAuditEvent(
    ShareSnapshotAuditAction Action,
    ShareSnapshotId? SnapshotId,
    WorkspaceId? WorkspaceId,
    UserId? ActorUserId,
    bool PublicListener,
    DateTimeOffset Timestamp,
    string? Detail = null);
