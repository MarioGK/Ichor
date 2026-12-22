using System.Text;
using System.Text.Json;
using Noe.Data.Internal;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Data.Backup;

/// <summary>
/// Quarantined restore engine implementing §21.3:
/// enforces empty target directory, refuses overlapping backup/target paths, verifies every manifest digest prior to
/// writing, restores all backup artifacts into a hidden sibling staging directory, mints a fresh
/// <see cref="PeerIncarnationId"/>, atomically marks non-terminal effects as <c>outcome_unknown</c> and authority state as
/// quarantined, writes durable <c>quarantine.json</c> and rebuildable-cache markers, invokes optional quarantine hooks,
/// validates <c>PRAGMA integrity_check</c>, and only then publishes the staged directory as the target.
/// </summary>
public sealed class RestoreService
{
    /// <summary>Name prefix of the hidden sibling directory a restore is staged in before it is published.</summary>
    public const string StagingDirectoryPrefix = ".noe-restore-staging-";

    /// <summary>Name prefix of the hidden sibling a non-empty target is moved to while a <c>ForceEmpty</c> restore replaces it.</summary>
    public const string ReplacedDirectoryPrefix = ".noe-restore-replaced-";

    /// <summary>
    /// <c>authority_local_state</c> exactly as <c>ModeAAuthoritySchemaSql</c> (and schema v2) define it. Restore creates it
    /// when absent so the quarantine is always persisted in SQLite (RDUR-H2).
    /// </summary>
    internal const string AuthorityLocalStateSchemaSql = """
        CREATE TABLE IF NOT EXISTS authority_local_state (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        ) STRICT, WITHOUT ROWID;
        """;

    /// <summary>
    /// <c>authority_local_state</c> key holding the ordinary (operator/authority) quarantine reason that <c>ModeAStore</c>
    /// keeps as its own fence, independent of the restore quarantine (R-REAUTH2 H1). Non-empty means fenced.
    /// </summary>
    public const string OrdinaryQuarantineReasonKey = "ordinary_quarantine_reason";

    /// <summary>
    /// Earlier name of <see cref="OrdinaryQuarantineReasonKey"/>. Restore reads it but never writes it; <c>ModeAStore</c>
    /// migrates it to the current key.
    /// </summary>
    public const string LegacyOrdinaryQuarantineReasonKey = "authority_quarantine_reason";

    /// <summary><c>authority_local_state</c> key (and column) marking the restore quarantine itself.</summary>
    public const string RestoreQuarantinedKey = "restore_quarantined";

    /// <summary>
    /// Ordinary quarantine reason recorded for a quarantine that was already active without a usable reason, so clearing
    /// the restore quarantine leaves the node fenced until an operator lifts it.
    /// </summary>
    public const string PriorQuarantineReason = "prior_quarantine";

    private readonly BackupService _backupService;
    private readonly IRestoreQuarantineHook? _quarantineHook;
    private readonly TimeProvider _timeProvider;

    public RestoreService(
        BackupService? backupService = null,
        IRestoreQuarantineHook? quarantineHook = null,
        TimeProvider? timeProvider = null)
    {
        _backupService = backupService ?? new BackupService(timeProvider: timeProvider);
        _quarantineHook = quarantineHook;
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    /// <summary>
    /// Restores a verified backup generation into an empty target directory in quarantine mode (§21.3).
    /// </summary>
    /// <remarks>
    /// The restore is built in a hidden sibling of <see cref="RestoreRequest.TargetDataDir"/>
    /// (<c>&lt;parent&gt;/.noe-restore-staging-&lt;id&gt;</c>): artifacts, SQLite quarantine, <c>quarantine.json</c>, the cache marker,
    /// the quarantine hook and the integrity checks all run there. The target is touched only after every step succeeded,
    /// by renaming the staging directory onto it; a failed or cancelled restore deletes the staging directory and leaves the
    /// target as it was.
    /// </remarks>
    public async ValueTask<RestoreResult> RestoreAsync(
        RestoreRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        ArgumentException.ThrowIfNullOrWhiteSpace(request.BackupDir);
        ArgumentException.ThrowIfNullOrWhiteSpace(request.TargetDataDir);

        var backupDir = Path.TrimEndingDirectorySeparator(Path.GetFullPath(request.BackupDir));
        var targetDataDir = Path.TrimEndingDirectorySeparator(Path.GetFullPath(request.TargetDataDir));

        BackupPathGuard.RejectLink(backupDir);

        // Unconditional (R-REDATA M1): a dangling symlink target exists as neither a directory nor its target, yet
        // publishing onto it would follow or replace the link. RejectLink reads the link itself and never follows it.
        BackupPathGuard.RejectLink(targetDataDir);

        if (File.Exists(targetDataDir))
            throw new IOException($"Restore target path '{targetDataDir}' points to an existing file.");

        // Step 0: The backup must never be inside, around or equal to the target (RDUR-B10): ForceEmpty and publishing
        // replace the target, which would destroy the very backup being restored. Compared after resolving symlinks.
        RejectOverlappingPaths(backupDir, targetDataDir);

        var targetParent = Path.GetDirectoryName(targetDataDir)
            ?? throw new IOException($"Restore target '{targetDataDir}' must not be a filesystem root.");

        // Step 1: Fail-closed empty target directory check (§21.3 --into <empty data dir>).
        if (!request.ForceEmpty && Directory.Exists(targetDataDir) && Directory.EnumerateFileSystemEntries(targetDataDir).Any())
        {
            throw new RestoreTargetNotEmptyException(targetDataDir);
        }

        // Step 2: Verify EVERY digest and manifest invariant BEFORE writing anything.
        var verification = await _backupService.VerifyBackupAsync(backupDir, ct).ConfigureAwait(false);
        if (!verification.IsValid || verification.Manifest is null)
        {
            throw new BackupVerificationException(
                $"Backup verification failed for '{backupDir}': {string.Join("; ", verification.Errors)}",
                verification.Errors);
        }

        var manifest = verification.Manifest;

        // Only after full verification succeeds do we create the hidden sibling staging directory (RDUR-H1).
        if (!Directory.Exists(targetParent))
            Directory.CreateDirectory(targetParent);

        var stagingDir = Path.Combine(targetParent, StagingDirectoryPrefix + Guid.CreateVersion7().ToString("N"));
        StorageFileSystem.CreatePrivateDirectory(stagingDir);
        try
        {
            var staged = await BuildStagedRestoreAsync(request, backupDir, stagingDir, targetDataDir, manifest, ct).ConfigureAwait(false);

            // Every staged directory entry (files, journals/<thread>, CAS fan-out, quarantine.json) is durable before the swap.
            StorageFileSystem.FlushDirectoryTree(stagingDir);

            // Every verification step passed: publish. Cancellation is honored up to here, never half-way through.
            ct.ThrowIfCancellationRequested();
            StagedDirectoryPublisher.PublishStagedRestore(stagingDir, targetDataDir, request.ForceEmpty);

            // The swap is a rename in the parent (or, for an unreplaceable target, moves into the target): sync both so a
            // crash cannot roll the published restore back.
            StorageFileSystem.FlushDirectory(targetDataDir);
            StorageFileSystem.FlushDirectory(targetParent);

            return new RestoreResult(
                manifest.GenerationId,
                targetDataDir,
                manifest.SourcePeerId,
                manifest.SourceIncarnation,
                staged.NewIncarnation,
                Path.Combine(targetDataDir, RestoreQuarantineState.QuarantineFileName),
                Path.Combine(targetDataDir, RebuildableCacheMarker.MarkerFileName),
                staged.QuarantinedEffectsCount,
                IntegrityCheckPassed: true,
                IntegrityCheckResult: staged.IntegrityCheckResult,
                RestoredFileCount: staged.RestoredFileCount,
                RestoredBytes: staged.RestoredBytes,
                Manifest: manifest);
        }
        finally
        {
            // Published staging no longer exists; anything left is a failed or cancelled restore.
            StorageFileSystem.TryDeleteDirectory(stagingDir);
        }
    }

    private sealed record StagedRestore(
        PeerIncarnationId NewIncarnation,
        int QuarantinedEffectsCount,
        string IntegrityCheckResult,
        int RestoredFileCount,
        long RestoredBytes);

    private async ValueTask<StagedRestore> BuildStagedRestoreAsync(
        RestoreRequest request,
        string backupDir,
        string stagingDir,
        string targetDataDir,
        BackupManifest manifest,
        CancellationToken ct)
    {
        // Step 3: Copy all verified artifacts into staging (rejecting traversal/symlinks/plaintext keys, re-verifying SHA-256).
        int restoredFileCount = 0;
        long restoredBytes = 0;

        foreach (var entry in manifest.Entries)
        {
            ct.ThrowIfCancellationRequested();

            var validatedRelPath = BackupPathGuard.ValidateManifestRelativePath(entry.RelativePath);
            BackupPathGuard.EnsureNotForbiddenPlaintextKey(validatedRelPath);
            if (BackupPathGuard.IsTransientPendingMarkerPath(validatedRelPath))
            {
                // Defense in depth behind VerifyBackupAsync (R-REMESH4): a crafted manifest must not restore journal
                // writer scratch state.
                throw new BackupVerificationException(
                    $"Refusing to restore transient journal pending marker '{validatedRelPath}'.");
            }

            var sourceFile = BackupPathGuard.ResolveSafeChildPath(backupDir, validatedRelPath);
            var stagedFile = BackupPathGuard.ResolveSafeChildPath(stagingDir, validatedRelPath);

            BackupPathGuard.EnsurePrivateDirectory(stagingDir, Path.GetDirectoryName(stagedFile)!);

            var (copiedSize, copiedDigest) = await BackupPathGuard.CopyFileBoundedAndHashAsync(
                sourceFile,
                stagedFile,
                exactByteCount: null,
                ct: ct).ConfigureAwait(false);

            if (copiedSize != entry.SizeBytes || copiedDigest != entry.Sha256)
            {
                throw new BackupVerificationException(
                    $"Artifact '{validatedRelPath}' changed during restore copy (expected {entry.SizeBytes} bytes / {entry.Sha256.Value}, copied {copiedSize} bytes / {copiedDigest.Value}).");
            }

            restoredFileCount++;
            restoredBytes += copiedSize;
        }

        var restoredAtUtc = _timeProvider.GetUtcNow();

        // Write rebuildable-cache marker so restored node / drill knows caches must be rebuilt (§5.10, §21.3).
        var cacheMarker = new RebuildableCacheMarker(
            RebuildableCacheMarker.CurrentSchemaVersion,
            manifest.GenerationId,
            restoredAtUtc,
            NeedsRebuild: true,
            RebuildableCacheMarker.DefaultRebuildableCaches);
        var cacheMarkerPath = BackupPathGuard.ResolveSafeChildPath(stagingDir, RebuildableCacheMarker.MarkerFileName);
        var cacheMarkerJson = NoeJsonConventions.Canonicalize(JsonSerializer.Serialize(cacheMarker, NoeJsonConventions.Options));
        await StorageFileSystem.WriteAllBytesDurableAsync(
            cacheMarkerPath,
            Encoding.UTF8.GetBytes(cacheMarkerJson),
            overwrite: false,
            ct: ct).ConfigureAwait(false);

        // Step 4: Mint a brand-new PeerIncarnationId strictly distinct from SourceIncarnation.
        PeerIncarnationId newIncarnation;
        do
        {
            newIncarnation = PeerIncarnationId.New();
        } while (newIncarnation == manifest.SourceIncarnation);

        ct.ThrowIfCancellationRequested();
        var stagedMainDbPath = BackupPathGuard.ResolveSafeChildPath(stagingDir, BackupService.MainDatabaseFileName);
        int quarantinedEffectsCount = RestoreQuarantineApplier.ApplyAtomicQuarantineSql(
            stagedMainDbPath,
            manifest.SourcePeerId,
            newIncarnation,
            restoredAtUtc);

        // Write durable quarantine.json.
        var quarantineState = new RestoreQuarantineState(
            RestoreQuarantineState.CurrentSchemaVersion,
            Quarantined: true,
            RestoreQuarantineState.RestoredFromBackupReason,
            manifest.GenerationId,
            manifest.SourcePeerId,
            manifest.SourceIncarnation,
            newIncarnation,
            restoredAtUtc,
            quarantinedEffectsCount,
            ExternalEffectsDisabled: true,
            AuthorityClaimDisabled: true);

        var quarantinePath = BackupPathGuard.ResolveSafeChildPath(stagingDir, RestoreQuarantineState.QuarantineFileName);
        var quarantineJson = NoeJsonConventions.Canonicalize(JsonSerializer.Serialize(quarantineState, NoeJsonConventions.Options));
        await StorageFileSystem.WriteAllBytesDurableAsync(
            quarantinePath,
            Encoding.UTF8.GetBytes(quarantineJson),
            overwrite: false,
            ct: ct).ConfigureAwait(false);

        // Invoke optional host quarantine hook (N05 / N01 / D07) against the staged data, so its changes publish atomically too.
        var hook = request.QuarantineHook ?? _quarantineHook;
        if (hook is not null)
        {
            await hook.OnRestoredAsync(
                new RestoreQuarantineContext(
                    stagingDir,
                    manifest,
                    newIncarnation,
                    quarantineState,
                    quarantinedEffectsCount)
                {
                    PublishTargetDataDir = targetDataDir,
                },
                ct).ConfigureAwait(false);
        }

        // Step 5: Run PRAGMA integrity_check on the staged noe.db (and noe-stream.db if included).
        ct.ThrowIfCancellationRequested();
        var integrityResult = RunSqliteIntegrityCheck(stagedMainDbPath);
        if (!string.Equals(integrityResult, "ok", StringComparison.OrdinalIgnoreCase))
        {
            throw new BackupVerificationException(
                $"Restored main database failed PRAGMA integrity_check: {integrityResult}");
        }

        if (manifest.IncludesStreamDb)
        {
            var stagedStreamDbPath = BackupPathGuard.ResolveSafeChildPath(stagingDir, BackupService.StreamDatabaseFileName);
            var streamIntegrity = RunSqliteIntegrityCheck(stagedStreamDbPath);
            if (!string.Equals(streamIntegrity, "ok", StringComparison.OrdinalIgnoreCase))
            {
                throw new BackupVerificationException(
                    $"Restored stream database failed PRAGMA integrity_check: {streamIntegrity}");
            }
        }

        return new StagedRestore(newIncarnation, quarantinedEffectsCount, integrityResult, restoredFileCount, restoredBytes);
    }

    // Compatibility delegators preserved for direct white-box unit test reflection.
    private static void MoveStagedEntriesInto(string stagingDir, string targetDataDir) =>
        StagedDirectoryPublisher.MoveStagedEntriesInto(stagingDir, targetDataDir);

    internal static bool IsUnreplaceableDirectoryError(IOException exception) =>
        StagedDirectoryPublisher.IsUnreplaceableDirectoryError(exception);

    /// <summary>
    /// Rejects a backup directory that equals, contains or lies inside the restore target, comparing canonical paths with
    /// every symlink resolved (RDUR-B10).
    /// </summary>
    internal static void RejectOverlappingPaths(string backupDir, string targetDataDir)
    {
        var canonicalBackup = BackupPathGuard.ResolveCanonicalPath(backupDir);
        var canonicalTarget = BackupPathGuard.ResolveCanonicalPath(targetDataDir);

        if (BackupPathGuard.IsSameOrDescendant(canonicalBackup, canonicalTarget) ||
            BackupPathGuard.IsSameOrDescendant(canonicalTarget, canonicalBackup))
        {
            throw new BackupSecurityException(
                $"Refusing to restore: backup directory '{backupDir}' (resolved '{canonicalBackup}') and target data directory " +
                $"'{targetDataDir}' (resolved '{canonicalTarget}') are the same or nested inside each other.",
                targetDataDir);
        }
    }

    internal static string RunSqliteIntegrityCheck(string dbPath) =>
        SqliteMaintenanceHelpers.RunIntegrityCheckSummary(dbPath);
}
