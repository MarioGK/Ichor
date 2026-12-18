using Noe.Primitives;

namespace Noe.Contracts.Policy;

public enum ShareSnapshotKind { Pow, Page, Report, ThreadExcerpt }

public sealed record ShareSnapshotRequest(
    WorkspaceId WorkspaceId,
    ShareSnapshotKind Kind,
    string SourceRef,
    DateTimeOffset? ExpiresAt = null,
    bool PublicRoute = false);

public sealed record ShareSnapshotRecord(
    ShareSnapshotId SnapshotId,
    WorkspaceId WorkspaceId,
    ShareSnapshotKind Kind,
    string SourceRef,
    string FrozenHtmlRef,
    string? FrozenJsonRef,
    Sha256Digest ContentDigest,
    UserId CreatedBy,
    DateTimeOffset? ExpiresAt,
    DateTimeOffset? RevokedAt,
    bool PublicRoute,
    long ViewCount);
