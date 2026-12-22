using System.Text;
using System.Text.Json;
using Noe.Data.Journals;
using Noe.Data.Writers;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Data.Backup;

/// <summary>
/// Artifact category recorded in <see cref="BackupManifestEntry"/>.
/// </summary>
public enum BackupArtifactKind
{
    MainDatabase,
    StreamDatabase,
    Journal,
    AttachmentCas,
    UpstreamStore,
    GitBundle,
    VaultMetadata,
    ProjectCopy
}

/// <summary>
/// Single file artifact entry inside a backup generation's <c>manifest.json</c>.
/// </summary>
public sealed record BackupManifestEntry(
    string RelativePath,
    BackupArtifactKind Kind,
    long SizeBytes,
    Sha256Digest Sha256);

/// <summary>
/// Committed tip metadata captured for a thread journal generation during a backup barrier (§21.2).
/// </summary>
public sealed record BackupJournalTip(
    ThreadId ThreadId,
    JournalGeneration Generation,
    long Seq,
    long ByteEnd,
    Sha256Digest TipFrameSha256,
    string RelativePath);

/// <summary>
/// Deterministic schema v1 manifest describing a consistent backup generation (§21.2).
/// </summary>
public sealed record BackupManifest(
    int SchemaVersion,
    string GenerationId,
    DateTimeOffset CreatedAtUtc,
    PeerId SourcePeerId,
    PeerIncarnationId SourceIncarnation,
    bool IncludesStreamDb,
    IReadOnlyList<BackupManifestEntry> Entries,
    IReadOnlyList<BackupJournalTip> JournalTips,
    Sha256Digest ManifestDigest)
{
    public const int CurrentSchemaVersion = 1;
    public const string ManifestFileName = "manifest.json";

    /// <summary>
    /// Computes the canonical SHA-256 digest of the manifest payload excluding <see cref="ManifestDigest"/>.
    /// </summary>
    public static Sha256Digest ComputePayloadDigest(
        int schemaVersion,
        string generationId,
        DateTimeOffset createdAtUtc,
        PeerId sourcePeerId,
        PeerIncarnationId sourceIncarnation,
        bool includesStreamDb,
        IReadOnlyList<BackupManifestEntry> entries,
        IReadOnlyList<BackupJournalTip> journalTips)
    {
        var payload = new BackupManifestDigestPayload(
            schemaVersion,
            generationId,
            NoeJsonConventions.UtcIso8601(createdAtUtc),
            sourcePeerId,
            sourceIncarnation,
            includesStreamDb,
            entries,
            journalTips);

        var rawJson = JsonSerializer.Serialize(payload, NoeJsonConventions.Options);
        var canonical = NoeJsonConventions.Canonicalize(rawJson);
        return Sha256Digest.Compute(Encoding.UTF8.GetBytes(canonical));
    }

    public Sha256Digest RecomputeDigest() => ComputePayloadDigest(
        SchemaVersion,
        GenerationId,
        CreatedAtUtc,
        SourcePeerId,
        SourceIncarnation,
        IncludesStreamDb,
        Entries,
        JournalTips);

    private sealed record BackupManifestDigestPayload(
        int SchemaVersion,
        string GenerationId,
        string CreatedAtUtc,
        PeerId SourcePeerId,
        PeerIncarnationId SourceIncarnation,
        bool IncludesStreamDb,
        IReadOnlyList<BackupManifestEntry> Entries,
        IReadOnlyList<BackupJournalTip> JournalTips);
}

/// <summary>
/// Git bundle artifact produced by <see cref="IBackupGitBundleExporter"/> for inclusion under <c>git/</c>.
/// </summary>
public sealed record BackupGitBundleArtifact(
    string RelativeName,
    string SourceFilePath);

/// <summary>
/// Context passed to <see cref="IBackupGitBundleExporter.ExportBundlesAsync"/> during backup creation.
/// </summary>
public sealed record BackupGitBundleExportContext(
    string SourceDataDir,
    string StagingGitDir,
    string GenerationId);

/// <summary>
/// Optional hook exporting <c>refs/noe/*</c> and evacuation Git bundles into a backup generation (§21.2 step 6).
/// </summary>
public interface IBackupGitBundleExporter
{
    ValueTask<IReadOnlyList<BackupGitBundleArtifact>> ExportBundlesAsync(
        BackupGitBundleExportContext context,
        CancellationToken ct = default);
}

/// <summary>
/// Request parameters for creating a consistent backup generation (§21.2).
/// </summary>
public sealed record BackupCreateRequest
{
    public required string SourceDataDir { get; init; }
    public required string DestinationDir { get; init; }
    public bool IncludeStreamDb { get; init; }
    public PeerId? SourcePeerId { get; init; }
    public PeerIncarnationId? SourceIncarnation { get; init; }
    public string? GenerationId { get; init; }

    /// <summary>
    /// Optional standalone writer barrier delegate. When provided, backup snapshot steps run inside this barrier.
    /// </summary>
    public Func<Func<CancellationToken, ValueTask>, CancellationToken, ValueTask>? WriterBarrier { get; init; }

    /// <summary>
    /// Optional per-call override for <see cref="MainSqliteWriterActor"/>.
    /// </summary>
    public MainSqliteWriterActor? MainWriter { get; init; }

    /// <summary>
    /// Optional per-call override for <see cref="StreamSqliteWriterActor"/>.
    /// </summary>
    public StreamSqliteWriterActor? StreamWriter { get; init; }

    /// <summary>
    /// Optional per-call override for <see cref="IJournalReferenceStore"/>.
    /// </summary>
    public IJournalReferenceStore? JournalReferenceStore { get; init; }

    /// <summary>
    /// Optional per-call override for <see cref="IBackupGitBundleExporter"/>.
    /// </summary>
    public IBackupGitBundleExporter? GitBundleExporter { get; init; }
}

/// <summary>
/// Result returned by <see cref="BackupService.CreateBackupAsync"/>.
/// </summary>
public sealed record BackupCreateResult(
    BackupManifest Manifest,
    string BackupDirectoryPath,
    bool BarrierAcquired,
    long TotalSizeBytes,
    int FileCount);

/// <summary>
/// Summary entry returned by <see cref="BackupService.ListBackupsAsync"/>.
/// </summary>
public sealed record BackupSummary(
    string GenerationId,
    string BackupDirectoryPath,
    DateTimeOffset CreatedAtUtc,
    PeerId SourcePeerId,
    PeerIncarnationId SourceIncarnation,
    bool IncludesStreamDb,
    int FileCount,
    long TotalSizeBytes,
    Sha256Digest ManifestDigest);

/// <summary>
/// Result returned by <see cref="BackupService.VerifyBackupAsync"/>.
/// </summary>
public sealed record BackupVerificationResult(
    bool IsValid,
    BackupManifest? Manifest,
    int VerifiedFileCount,
    long TotalBytes,
    IReadOnlyList<string> Errors);

/// <summary>
/// Durable quarantine state persisted to <c>quarantine.json</c> upon restore (§21.3).
/// </summary>
public sealed record RestoreQuarantineState(
    int SchemaVersion,
    bool Quarantined,
    string Reason,
    string BackupGenerationId,
    PeerId SourcePeerId,
    PeerIncarnationId SourceIncarnation,
    PeerIncarnationId NewIncarnation,
    DateTimeOffset RestoredAtUtc,
    int QuarantinedEffectsCount,
    bool ExternalEffectsDisabled,
    bool AuthorityClaimDisabled)
{
    public const int CurrentSchemaVersion = 1;
    public const string QuarantineFileName = "quarantine.json";
    public const string RestoredFromBackupReason = "restored_from_backup";
}

/// <summary>
/// Marker written on restore indicating rebuildable local caches (§5.10, §21.3) must be rebuilt on boot.
/// </summary>
public sealed record RebuildableCacheMarker(
    int SchemaVersion,
    string BackupGenerationId,
    DateTimeOffset RestoredAtUtc,
    bool NeedsRebuild,
    IReadOnlyList<string> Caches)
{
    public const int CurrentSchemaVersion = 1;
    public const string MarkerFileName = "rebuildable-caches.marker.json";

    public static readonly IReadOnlyList<string> DefaultRebuildableCaches =
    [
        "alta-cache.sqlite3",
        "search.sqlite3"
    ];
}

/// <summary>
/// Context passed to <see cref="IRestoreQuarantineHook.OnRestoredAsync"/> after artifacts and SQL quarantine updates complete.
/// </summary>
/// <param name="TargetDataDir">
/// Directory holding the restored data while the hook runs: the hidden staging directory that is published atomically
/// as <see cref="PublishTargetDataDir"/> after the hook and the integrity checks succeed. Changes the hook makes here
/// are published with the restore; a hook failure aborts the restore and leaves the target untouched.
/// </param>
public sealed record RestoreQuarantineContext(
    string TargetDataDir,
    BackupManifest Manifest,
    PeerIncarnationId NewIncarnation,
    RestoreQuarantineState QuarantineState,
    int QuarantinedEffectsCount)
{
    /// <summary>The restore target the staged <see cref="TargetDataDir"/> is published as; null when restoring in place.</summary>
    public string? PublishTargetDataDir { get; init; }
}

/// <summary>
/// Optional integration hook invoked during <see cref="RestoreService.RestoreAsync"/> so host subsystems
/// (authority quarantine N05, peer incarnation registration N01, effect ledger D07) can perform additional actions.
/// </summary>
public interface IRestoreQuarantineHook
{
    ValueTask OnRestoredAsync(RestoreQuarantineContext context, CancellationToken ct = default);
}

/// <summary>
/// Request parameters for <see cref="RestoreService.RestoreAsync"/>.
/// </summary>
public sealed record RestoreRequest
{
    public required string BackupDir { get; init; }
    public required string TargetDataDir { get; init; }

    /// <summary>
    /// Fail-closed by default (§21.3 <c>--into &lt;empty data dir&gt;</c>): refuses any non-empty <see cref="TargetDataDir"/>.
    /// </summary>
    public bool ForceEmpty { get; init; } = false;

    /// <summary>
    /// Optional per-call override for <see cref="IRestoreQuarantineHook"/>.
    /// </summary>
    public IRestoreQuarantineHook? QuarantineHook { get; init; }
}

/// <summary>
/// Result returned by <see cref="RestoreService.RestoreAsync"/>.
/// </summary>
public sealed record RestoreResult(
    string BackupGenerationId,
    string TargetDataDir,
    PeerId SourcePeerId,
    PeerIncarnationId SourceIncarnation,
    PeerIncarnationId NewIncarnation,
    string QuarantineFilePath,
    string RebuildableCacheMarkerPath,
    int QuarantinedEffectsCount,
    bool IntegrityCheckPassed,
    string IntegrityCheckResult,
    int RestoredFileCount,
    long RestoredBytes,
    BackupManifest Manifest);

/// <summary>
/// Individual verification check recorded by <see cref="RestoreDrillRunner.RunDrillAsync"/>.
/// </summary>
public sealed record RestoreDrillCheck(
    string Name,
    bool Passed,
    string Detail);

/// <summary>
/// Context passed to <see cref="IDrillVerifierHook.VerifyAsync"/> during an automated restore drill.
/// </summary>
public sealed record RestoreDrillVerificationContext(
    string DrillId,
    string BackupDir,
    string RestoredDataDir,
    string? SourceDataDir,
    BackupManifest Manifest,
    RestoreResult RestoreResult);

/// <summary>
/// Optional verification hook for comparing Git refs, worktree tree digests, or evacuated-sandbox contents during a drill.
/// </summary>
public interface IDrillVerifierHook
{
    ValueTask<IReadOnlyList<RestoreDrillCheck>> VerifyAsync(
        RestoreDrillVerificationContext context,
        CancellationToken ct = default);
}

/// <summary>
/// Request parameters for <see cref="RestoreDrillRunner.RunDrillAsync"/>.
/// </summary>
public sealed record RestoreDrillRequest
{
    public required string BackupDir { get; init; }
    public string? SourceDataDir { get; init; }
    public string? TempRoot { get; init; }
    public string? DrillId { get; init; }
    public IDrillVerifierHook? VerifierHook { get; init; }
}

/// <summary>
/// Structured outcome of an automated isolated restore drill (T21 / §21.3).
/// </summary>
public sealed record RestoreDrillReport(
    string DrillId,
    string BackupGenerationId,
    bool Passed,
    long DurationMs,
    IReadOnlyList<RestoreDrillCheck> Checks,
    int VerifiedJournals,
    int VerifiedAttachments,
    int QuarantinedEffectsCount,
    PeerIncarnationId? MintedIncarnation,
    string? FailureReason,
    DateTimeOffset ExecutedAtUtc);

/// <summary>
/// Configuration options for backup, restore, and restore-drill services.
/// </summary>
public sealed class BackupRestoreOptions
{
    public string? DefaultBackupRoot { get; set; }
    public string? DefaultDrillTempRoot { get; set; }
}
