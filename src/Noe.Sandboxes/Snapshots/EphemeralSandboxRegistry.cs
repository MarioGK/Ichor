using Noe.Primitives;

namespace Noe.Sandboxes.Snapshots;

/// <summary>
/// Canonical ephemeral sandbox purposes eligible for zero-hosted-work deletion verification (T19-H10).
/// </summary>
public static class EphemeralSandboxPurposes
{
    public const string GoldenSnapshotBuilder = "golden-snapshot-builder";
    public const string HygieneProbe = "golden-snapshot-hygiene-probe";
    public const string LegacyHygieneProbe = "hygiene-probe";

    public static bool IsAllowed(string? purpose) =>
        string.Equals(purpose, GoldenSnapshotBuilder, StringComparison.Ordinal) ||
        string.Equals(purpose, HygieneProbe, StringComparison.Ordinal) ||
        string.Equals(purpose, LegacyHygieneProbe, StringComparison.Ordinal);
}

/// <summary>
/// Lifecycle state of a tracked ephemeral builder or hygiene-probe sandbox (T19-H10).
/// </summary>
public enum EphemeralSandboxState
{
    Active,
    Deleting,
    Deleted,
    DeleteFailedPendingRetry
}

/// <summary>
/// Authoritative creation and teardown tracking record for an ephemeral builder or hygiene-child sandbox (T19-H10).
/// </summary>
public sealed record EphemeralSandboxRecord(
    SandboxId LocalId,
    SandboxExternalId ExternalId,
    JournalGeneration Generation,
    string Purpose,
    bool ZeroHostedWork,
    DateTimeOffset CreatedAtUtc,
    EphemeralSandboxState State = EphemeralSandboxState.Active,
    DeletionReceiptId? IssuedReceiptId = null,
    DateTimeOffset? ReceiptIssuedAtUtc = null,
    DateTimeOffset? DeletedAtUtc = null,
    int FailedDeleteAttempts = 0,
    string? LastDeleteError = null,
    DateTimeOffset? LastDeleteAttemptAtUtc = null);

/// <summary>
/// Registry tracking ephemeral builder and hygiene-child sandboxes so their deletion receipts are
/// cryptographically bound to registered zero-hosted-work instances and failed deletes are persisted for retry (T19-H10).
/// </summary>
public interface IEphemeralSandboxRegistry
{
    ValueTask RegisterAsync(EphemeralSandboxRecord record, CancellationToken ct = default);

    ValueTask<EphemeralSandboxRecord?> GetByExternalIdAsync(SandboxExternalId externalId, CancellationToken ct = default);

    ValueTask<EphemeralSandboxRecord?> MarkDeletingAndBindReceiptAsync(
        SandboxExternalId externalId,
        DeletionReceiptId receiptId,
        DateTimeOffset issuedAtUtc,
        CancellationToken ct = default);

    ValueTask MarkDeletedAsync(
        SandboxExternalId externalId,
        DateTimeOffset deletedAtUtc,
        CancellationToken ct = default);

    ValueTask RecordDeleteFailureAsync(
        SandboxExternalId externalId,
        string errorMessage,
        DateTimeOffset failedAtUtc,
        CancellationToken ct = default);

    ValueTask<IReadOnlyList<EphemeralSandboxRecord>> ListPendingCleanupAsync(CancellationToken ct = default);
}
