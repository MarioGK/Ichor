namespace Noe.Host.Cli.Diagnostics;

/// <summary>Structured JSON output DTOs for <c>backup</c>, <c>restore</c>, and <c>drill</c> CLI commands.</summary>
public sealed record BackupCreateCliOutput(
    string GenerationId,
    string BackupDirectoryPath,
    DateTimeOffset CreatedAtUtc,
    string SourcePeerId,
    string SourceIncarnation,
    bool IncludesStreamDb,
    bool BarrierAcquired,
    int FileCount,
    long TotalSizeBytes,
    string ManifestDigest);

public sealed record BackupListItemCliOutput(
    string GenerationId,
    string BackupDirectoryPath,
    DateTimeOffset CreatedAtUtc,
    string SourcePeerId,
    string SourceIncarnation,
    bool IncludesStreamDb,
    int FileCount,
    long TotalSizeBytes,
    string ManifestDigest);

public sealed record BackupListCliOutput(
    string BackupRoot,
    int Count,
    IReadOnlyList<BackupListItemCliOutput> Backups);

public sealed record BackupVerifyCliOutput(
    string BackupDirectoryPath,
    bool IsValid,
    string? GenerationId,
    int VerifiedFileCount,
    long TotalBytes,
    IReadOnlyList<string> Errors);

public sealed record RestoreCliOutput(
    string BackupGenerationId,
    string TargetDataDir,
    string SourcePeerId,
    string SourceIncarnation,
    string NewIncarnation,
    bool Quarantined,
    string QuarantineNotice,
    string QuarantineFilePath,
    string RebuildableCacheMarkerPath,
    int QuarantinedEffectsCount,
    bool IntegrityCheckPassed,
    string IntegrityCheckResult,
    int RestoredFileCount,
    long RestoredBytes);

public sealed record DrillCheckCliOutput(
    string Name,
    bool Passed,
    string Detail);

public sealed record DrillCliOutput(
    string DrillId,
    string BackupGenerationId,
    bool Passed,
    long DurationMs,
    int VerifiedJournals,
    int VerifiedAttachments,
    int QuarantinedEffectsCount,
    string? MintedIncarnation,
    string? FailureReason,
    DateTimeOffset ExecutedAtUtc,
    IReadOnlyList<DrillCheckCliOutput> Checks);

public sealed record CliErrorOutput(
    string Code,
    string Message);
