using System.Text;
using System.Text.Json;
using Microsoft.Data.Sqlite;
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
        BackupPathGuard.CreatePrivateDirectoryCore(stagingDir);
        try
        {
            var staged = await BuildStagedRestoreAsync(request, backupDir, stagingDir, targetDataDir, manifest, ct).ConfigureAwait(false);

            // Every staged directory entry (files, journals/<thread>, CAS fan-out, quarantine.json) is durable before the swap.
            BackupPathGuard.FlushDirectoryTree(stagingDir);

            // Every verification step passed: publish. Cancellation is honored up to here, never half-way through.
            ct.ThrowIfCancellationRequested();
            PublishStagedRestore(stagingDir, targetDataDir, request.ForceEmpty);

            // The swap is a rename in the parent (or, for an unreplaceable target, moves into the target): sync both so a
            // crash cannot roll the published restore back.
            BackupPathGuard.FlushDirectory(targetDataDir);
            BackupPathGuard.FlushDirectory(targetParent);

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
            TryDeleteDirectory(stagingDir);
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
        await BackupPathGuard.WriteAllBytesDurableAsync(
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
        int quarantinedEffectsCount = ApplyAtomicQuarantineSql(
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
        await BackupPathGuard.WriteAllBytesDurableAsync(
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

    /// <summary>
    /// Publishes the fully verified staging directory as <paramref name="targetDataDir"/> by rename. A missing target is
    /// created by the rename itself; an empty one is replaced; a non-empty one (only with <paramref name="forceEmpty"/>) is
    /// first moved aside to a hidden sibling, put back if the publish fails, and deleted once the publish succeeded.
    /// A target that cannot be removed or renamed (a mount point) receives the staged entries instead.
    /// </summary>
    private static void PublishStagedRestore(string stagingDir, string targetDataDir, bool forceEmpty)
    {
        // Re-checked right before the target is created or replaced: a link planted since the entry check (even a
        // dangling one, which Directory.Exists does not see) must never be followed or renamed onto (R-REDATA M1).
        BackupPathGuard.RejectLink(targetDataDir);

        if (!Directory.Exists(targetDataDir))
        {
            Directory.Move(stagingDir, targetDataDir);
            return;
        }

        bool hasEntries = Directory.EnumerateFileSystemEntries(targetDataDir).Any();
        if (hasEntries && !forceEmpty)
            throw new RestoreTargetNotEmptyException(targetDataDir);

        if (!hasEntries)
        {
            try
            {
                // Non-recursive: fails rather than deleting anything that appeared meanwhile.
                Directory.Delete(targetDataDir, recursive: false);
            }
            catch (IOException ex) when (Directory.Exists(targetDataDir))
            {
                if (Directory.EnumerateFileSystemEntries(targetDataDir).Any())
                    throw new RestoreTargetNotEmptyException(targetDataDir);
                if (!IsUnreplaceableDirectoryError(ex))
                    throw;

                // An empty target that cannot be removed (a mount point): move the staged entries into it.
                MoveStagedEntriesInto(stagingDir, targetDataDir);
                return;
            }

            Directory.Move(stagingDir, targetDataDir);
            return;
        }

        var displaced = Path.Combine(
            Path.GetDirectoryName(targetDataDir)!,
            ReplacedDirectoryPrefix + Guid.CreateVersion7().ToString("N"));
        try
        {
            Directory.Move(targetDataDir, displaced);
        }
        catch (IOException ex) when (IsUnreplaceableDirectoryError(ex) && Directory.Exists(targetDataDir) && !Directory.Exists(displaced))
        {
            // Only a target that cannot be renamed because it is a mount point (EBUSY) or sits on another device (EXDEV)
            // is cleared in place (R-REDATA M2): any other rename failure (permissions, open files, I/O errors) leaves
            // the target untouched and fails the restore. ForceEmpty then clears it and receives the entries.
            ClearDirectoryContents(targetDataDir);
            MoveStagedEntriesInto(stagingDir, targetDataDir);
            return;
        }

        try
        {
            Directory.Move(stagingDir, targetDataDir);
        }
        catch
        {
            if (!Directory.Exists(targetDataDir))
                Directory.Move(displaced, targetDataDir);
            throw;
        }

        // The restore is published; failing to remove the replaced contents must not report it as failed.
        TryDeleteDirectory(displaced);
    }

    /// <summary>
    /// Fallback publish into an existing, empty target that cannot be replaced. The quarantine record goes first, and
    /// <c>noe.db</c> was quarantined in staging; if any move fails, everything moved so far is removed again, leaving the
    /// target empty as it was.
    /// </summary>
    private static void MoveStagedEntriesInto(string stagingDir, string targetDataDir)
    {
        var entries = Directory.EnumerateFileSystemEntries(stagingDir)
            .OrderBy(static e => string.Equals(Path.GetFileName(e), RestoreQuarantineState.QuarantineFileName, StringComparison.Ordinal) ? 0 : 1)
            .ThenBy(static e => e, StringComparer.Ordinal)
            .ToArray();

        var moved = new List<string>(entries.Length);
        try
        {
            foreach (var entry in entries)
            {
                var destination = Path.Combine(targetDataDir, Path.GetFileName(entry));
                try
                {
                    if (Directory.Exists(entry))
                    {
                        MoveDirectoryAcrossVolumes(entry, destination, moved);
                    }
                    else
                    {
                        File.Move(entry, destination); // copies, then deletes, across filesystems
                        moved.Add(destination);
                        // A cross-device File.Move copies without syncing: make the published bytes durable.
                        BackupPathGuard.FlushFile(destination);
                    }
                }
                catch when (!moved.Contains(destination) && Path.Exists(destination))
                {
                    // The target was empty, so anything at `destination` is a partial copy of `entry` (e.g. File.Move
                    // copied, then failed to delete the source): roll it back with the rest.
                    moved.Add(destination);
                    throw;
                }
            }

            // Directory entries created in the target (and, for copied directories, below it) must be durable too.
            BackupPathGuard.FlushDirectoryTree(targetDataDir);
        }
        catch
        {
            foreach (var destination in moved)
                TryDeleteEntry(destination);
            throw;
        }
    }

    /// <summary>
    /// Moves the directory <paramref name="source"/> to <paramref name="destination"/>, copying (durably) then deleting
    /// the source when they are on different filesystems. <paramref name="destination"/> is recorded in
    /// <paramref name="moved"/> as soon as it holds a complete copy and before the source is deleted, so a failed delete
    /// still rolls the copy back (R-REDATA M2); a failed copy removes its partial destination before rethrowing.
    /// </summary>
    private static void MoveDirectoryAcrossVolumes(string source, string destination, List<string> moved)
    {
        try
        {
            Directory.Move(source, destination);
            moved.Add(destination);
            return;
        }
        catch (IOException ex) when (IsUnreplaceableDirectoryError(ex) && Directory.Exists(source) && !Path.Exists(destination))
        {
            // Directory.Move cannot cross filesystems: copy, then remove the source.
        }

        try
        {
            CopyDirectory(source, destination);
        }
        catch
        {
            TryDeleteEntry(destination);
            throw;
        }

        moved.Add(destination);
        Directory.Delete(source, recursive: true);
    }

    /// <summary>Recursively copies <paramref name="source"/>, flushing every copied file to disk. Symlinks are never followed.</summary>
    private static void CopyDirectory(string source, string destination)
    {
        BackupPathGuard.CreatePrivateDirectoryCore(destination);
        foreach (var file in Directory.EnumerateFiles(source))
        {
            BackupPathGuard.RejectLink(file);
            BackupPathGuard.CopyFileDurable(file, Path.Combine(destination, Path.GetFileName(file)));
        }

        foreach (var directory in Directory.EnumerateDirectories(source))
        {
            BackupPathGuard.RejectLink(directory);
            CopyDirectory(directory, Path.Combine(destination, Path.GetFileName(directory)));
        }
    }

    /// <summary>
    /// True when a rename/remove of a directory failed because the directory cannot be replaced at all: it is a mount
    /// point or otherwise busy (POSIX <c>EBUSY</c>, Windows <c>ERROR_BUSY</c>) or the move would cross devices (POSIX
    /// <c>EXDEV</c>, Windows <c>ERROR_NOT_SAME_DEVICE</c>). Anything else (permissions, files held open, I/O errors) is
    /// not, and must fail the restore with the target untouched (R-REDATA M2).
    /// </summary>
    /// <remarks>
    /// On Linux, macOS and FreeBSD .NET sets <see cref="Exception.HResult"/> of an <see cref="IOException"/> raised for an
    /// errno to that raw errno (<c>EBUSY</c> = 16 and <c>EXDEV</c> = 18 on all three). On Windows it is
    /// <c>HRESULT_FROM_WIN32(error)</c>, whose low 16 bits are the Win32 error code. A Windows sharing violation
    /// (<c>ERROR_SHARING_VIOLATION</c> = 32) means a file below the target is open, not that the target is a mount point,
    /// so it is deliberately excluded: clearing the target in place would then fail half-way.
    /// </remarks>
    internal static bool IsUnreplaceableDirectoryError(IOException exception)
    {
        if (OperatingSystem.IsWindows())
        {
            const int ErrorNotSameDevice = 17;
            const int ErrorBusy = 170;
            int hresult = exception.HResult;
            bool isWin32 = (hresult & unchecked((int)0xFFFF0000)) == unchecked((int)0x80070000);
            int code = hresult & 0xFFFF;
            return isWin32 && code is ErrorNotSameDevice or ErrorBusy;
        }

        const int Ebusy = 16;
        const int Exdev = 18;
        return exception.HResult is Ebusy or Exdev;
    }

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

    internal static string RunSqliteIntegrityCheck(string dbPath)
    {
        using var conn = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = dbPath,
            Mode = SqliteOpenMode.ReadOnly,
            Pooling = false,
            DefaultTimeout = 5
        }.ToString());
        conn.Open();

        using var cmd = conn.CreateCommand();
        cmd.CommandText = "PRAGMA integrity_check;";

        var rows = new List<string>();
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            rows.Add(reader.GetString(0));
        }

        if (rows.Count == 1 && string.Equals(rows[0], "ok", StringComparison.OrdinalIgnoreCase))
            return "ok";

        return rows.Count == 0 ? "empty integrity_check result" : string.Join("; ", rows);
    }

    private static int ApplyAtomicQuarantineSql(
        string restoredMainDbPath,
        PeerId sourcePeerId,
        PeerIncarnationId newIncarnation,
        DateTimeOffset restoredAtUtc)
    {
        using var conn = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = restoredMainDbPath,
            Mode = SqliteOpenMode.ReadWrite,
            Pooling = false,
            DefaultTimeout = 5
        }.ToString());
        conn.Open();

        using var tx = conn.BeginTransaction(deferred: false);
        long nowMs = restoredAtUtc.ToUnixTimeMilliseconds();
        int quarantinedEffects = 0;

        // 1. Transition every planned / dispatched effect to outcome_unknown, leaving terminal effects untouched.
        if (BackupService.TableExists(conn, "effects"))
        {
            var columns = BackupService.GetTableColumns(conn, "effects");
            string? stateColumn = columns.Contains("effect_state")
                ? "effect_state"
                : columns.Contains("state")
                    ? "state"
                    : null;

            if (stateColumn is not null)
            {
                // 1a. First settle each dispatched effect's canonical in-flight attempt, exactly as
                //     SqliteExecutionLedger.MarkAllNonTerminalUnknown does: once the effect leaves 'dispatched', ledger
                //     recovery can no longer find the attempt, which would stay 'dispatched' forever (R-RELDQ M7).
                SettleDispatchedAttempts(conn, tx, columns, stateColumn, nowMs);

                var setClauses = new List<string> { $"{stateColumn} = 'outcome_unknown'" };
                if (columns.Contains("failure_reason"))
                    setClauses.Add("failure_reason = $reason");
                if (columns.Contains("updated_at_ms"))
                    setClauses.Add("updated_at_ms = $now_ms");

                using var cmd = conn.CreateCommand();
                cmd.Transaction = tx;
                cmd.CommandText = $"""
                    UPDATE effects
                    SET {string.Join(", ", setClauses)}
                    WHERE LOWER({stateColumn}) IN ('planned', 'dispatched');
                    """;
                if (columns.Contains("failure_reason"))
                    cmd.Parameters.AddWithValue("$reason", RestoreQuarantineState.RestoredFromBackupReason);
                if (columns.Contains("updated_at_ms"))
                    cmd.Parameters.AddWithValue("$now_ms", nowMs);

                quarantinedEffects = cmd.ExecuteNonQuery();
            }
        }

        // 2. Mark authority_local_state as quarantined = 'true' and record the new incarnation. The table is created
        //    (ModeA key/value layout) when absent — Mode B or a fresh database — so the quarantine is always persisted in
        //    SQLite, not only in quarantine.json (RDUR-H2).
        using (var create = conn.CreateCommand())
        {
            create.Transaction = tx;
            create.CommandText = AuthorityLocalStateSchemaSql;
            create.ExecuteNonQuery();
        }

        ApplyAuthorityLocalStateQuarantine(conn, tx, sourcePeerId, newIncarnation, nowMs);

        tx.Commit();
        return quarantinedEffects;
    }

    /// <summary>
    /// Effect states whose canonical attempt may still be in flight: <c>dispatched</c> (about to become
    /// <c>outcome_unknown</c> in this restore) and an effect already marked unknown (<c>outcome_unknown</c>, or the legacy
    /// <c>unknown</c>) whose attempt a pre-R-RELDQ ledger left <c>dispatched</c> (R-REAUTH2 M7).
    /// </summary>
    private const string InFlightAttemptEffectStates = "'dispatched', 'outcome_unknown', 'unknown'";

    /// <summary>
    /// Settles, as <c>outcome_unknown</c>, the canonical attempt (<c>effect_attempts.attempt_number = effects.attempts</c>) that
    /// is still <c>dispatched</c> for every effect that is <c>dispatched</c> or already unknown, in the restore transaction
    /// and before the effects themselves change state. Mirrors <c>SqliteExecutionLedger.MarkAllNonTerminalUnknown</c> and
    /// the ledger's start-up closing of unknown effects' outstanding attempts; an attempt that already has an outcome is
    /// never rewritten, and an existing <c>completed_at_ms</c> is kept. Skipped when the database has no ledger attempt table.
    /// </summary>
    private static int SettleDispatchedAttempts(
        SqliteConnection conn,
        SqliteTransaction tx,
        HashSet<string> effectColumns,
        string stateColumn,
        long nowMs)
    {
        if (!effectColumns.Contains("effect_id") || !effectColumns.Contains("attempts") ||
            !BackupService.TableExists(conn, "effect_attempts"))
        {
            return 0;
        }

        var attemptColumns = BackupService.GetTableColumns(conn, "effect_attempts");
        if (!attemptColumns.Contains("effect_id") || !attemptColumns.Contains("attempt_number") || !attemptColumns.Contains("outcome"))
            return 0;

        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;

        var setClauses = new List<string> { "outcome = 'outcome_unknown'" };
        if (attemptColumns.Contains("error_message"))
        {
            setClauses.Add("error_message = $reason");
            cmd.Parameters.AddWithValue("$reason", RestoreQuarantineState.RestoredFromBackupReason);
        }
        if (attemptColumns.Contains("completed_at_ms"))
        {
            setClauses.Add("completed_at_ms = coalesce(completed_at_ms, $now_ms)");
            cmd.Parameters.AddWithValue("$now_ms", nowMs);
        }

        cmd.CommandText = $"""
            UPDATE effect_attempts
            SET {string.Join(", ", setClauses)}
            WHERE LOWER(outcome) = 'dispatched'
              AND (effect_id, attempt_number) IN (
                SELECT effect_id, attempts FROM effects WHERE LOWER({stateColumn}) IN ({InFlightAttemptEffectStates})
            );
            """;
        return cmd.ExecuteNonQuery();
    }

    private static void ApplyAuthorityLocalStateQuarantine(
        SqliteConnection conn,
        SqliteTransaction tx,
        PeerId sourcePeerId,
        PeerIncarnationId newIncarnation,
        long nowMs)
    {
        var columns = BackupService.GetTableColumns(conn, "authority_local_state");

        // Column-oriented single-row schema (e.g. authority_local_state(id, quarantined, peer_incarnation, ...)).
        if (columns.Contains("quarantined"))
        {
            long rowCount;
            using (var countCmd = conn.CreateCommand())
            {
                countCmd.Transaction = tx;
                countCmd.CommandText = "SELECT COUNT(*) FROM authority_local_state;";
                rowCount = (long)countCmd.ExecuteScalar()!;
            }

            if (rowCount > 0)
            {
                var setClauses = new List<string> { "quarantined = 'true'" };
                using var updateCmd = conn.CreateCommand();
                updateCmd.Transaction = tx;

                if (columns.Contains(RestoreQuarantinedKey))
                    setClauses.Add($"{RestoreQuarantinedKey} = 'true'");

                if (columns.Contains("quarantine_reason"))
                {
                    setClauses.Add("quarantine_reason = $reason");
                    updateCmd.Parameters.AddWithValue("$reason", RestoreQuarantineState.RestoredFromBackupReason);
                }
                if (columns.Contains("peer_incarnation"))
                {
                    setClauses.Add("peer_incarnation = $incarnation");
                    updateCmd.Parameters.AddWithValue("$incarnation", newIncarnation.Value);
                }
                else if (columns.Contains("incarnation"))
                {
                    setClauses.Add("incarnation = $incarnation");
                    updateCmd.Parameters.AddWithValue("$incarnation", newIncarnation.Value);
                }
                if (columns.Contains("updated_at_ms"))
                {
                    setClauses.Add("updated_at_ms = $now_ms");
                    updateCmd.Parameters.AddWithValue("$now_ms", nowMs);
                }

                updateCmd.CommandText = $"UPDATE authority_local_state SET {string.Join(", ", setClauses)};";
                updateCmd.ExecuteNonQuery();
            }
            else
            {
                var insertCols = new List<string> { "quarantined" };
                var insertVals = new List<string> { "'true'" };
                using var insertCmd = conn.CreateCommand();
                insertCmd.Transaction = tx;

                if (columns.Contains(RestoreQuarantinedKey))
                {
                    insertCols.Add(RestoreQuarantinedKey);
                    insertVals.Add("'true'");
                }

                if (columns.Contains("id"))
                {
                    insertCols.Add("id");
                    insertVals.Add("1");
                }
                if (columns.Contains("peer_id"))
                {
                    insertCols.Add("peer_id");
                    insertVals.Add("$peer_id");
                    insertCmd.Parameters.AddWithValue("$peer_id", sourcePeerId.Value);
                }
                if (columns.Contains("peer_incarnation"))
                {
                    insertCols.Add("peer_incarnation");
                    insertVals.Add("$incarnation");
                    insertCmd.Parameters.AddWithValue("$incarnation", newIncarnation.Value);
                }
                else if (columns.Contains("incarnation"))
                {
                    insertCols.Add("incarnation");
                    insertVals.Add("$incarnation");
                    insertCmd.Parameters.AddWithValue("$incarnation", newIncarnation.Value);
                }
                if (columns.Contains("quarantine_reason"))
                {
                    insertCols.Add("quarantine_reason");
                    insertVals.Add("$reason");
                    insertCmd.Parameters.AddWithValue("$reason", RestoreQuarantineState.RestoredFromBackupReason);
                }
                if (columns.Contains("updated_at_ms"))
                {
                    insertCols.Add("updated_at_ms");
                    insertVals.Add("$now_ms");
                    insertCmd.Parameters.AddWithValue("$now_ms", nowMs);
                }

                insertCmd.CommandText = $"INSERT INTO authority_local_state ({string.Join(", ", insertCols)}) VALUES ({string.Join(", ", insertVals)});";
                insertCmd.ExecuteNonQuery();
            }

            return;
        }

        // Key-value schema (e.g. authority_local_state(key TEXT PRIMARY KEY, value TEXT)).
        string? keyCol = columns.Contains("key") ? "key" : columns.Contains("name") ? "name" : columns.Contains("k") ? "k" : null;
        string? valCol = columns.Contains("value") ? "value" : columns.Contains("v") ? "v" : null;

        if (keyCol is not null && valCol is not null)
        {
            // Before the compatibility pair is replaced by the restore reason, keep an ordinary quarantine that was
            // already active as its own fence, so clearing the restore quarantine cannot lift it (R-REAUTH2 H1).
            PreserveOrdinaryQuarantine(conn, tx, keyCol, valCol);

            UpsertAuthorityKv(conn, tx, keyCol, valCol, "quarantined", "true");
            UpsertAuthorityKv(conn, tx, keyCol, valCol, "quarantine_reason", RestoreQuarantineState.RestoredFromBackupReason);
            UpsertAuthorityKv(conn, tx, keyCol, valCol, RestoreQuarantinedKey, "true");
            UpsertAuthorityKv(conn, tx, keyCol, valCol, "peer_incarnation", newIncarnation.Value);
            return;
        }

        // Fail closed: a restore whose quarantine cannot be persisted in SQLite must not be published.
        throw new BackupVerificationException(
            $"Cannot persist restore quarantine: authority_local_state has an unrecognized layout ({string.Join(", ", columns.Order(StringComparer.Ordinal))}).");
    }

    /// <summary>
    /// Copies an ordinary (non-restore) authority quarantine that is already active in the backed-up
    /// <c>authority_local_state</c> into <see cref="OrdinaryQuarantineReasonKey"/>, the independent fence <c>ModeAStore</c>
    /// keeps across a restore-quarantine clear (R-REAUTH2 H1). In order:
    /// <list type="number">
    /// <item><description>a non-empty <see cref="OrdinaryQuarantineReasonKey"/> is kept verbatim;</description></item>
    /// <item><description>otherwise a non-empty legacy <see cref="LegacyOrdinaryQuarantineReasonKey"/> is copied (and left in
    /// place for <c>ModeAStore</c>'s own migration of that key);</description></item>
    /// <item><description>otherwise, when <c>quarantined</c> is set and is not solely a restore quarantine (a restore reason
    /// — empty or <see cref="RestoreQuarantineState.RestoredFromBackupReason"/> — together with <c>restore_quarantined</c>),
    /// its <c>quarantine_reason</c> is copied, or <see cref="PriorQuarantineReason"/> when that reason is empty or the
    /// restore reason (a legacy quarantine without a reason must stay fenced, never be lifted).</description></item>
    /// </list>
    /// No new <see cref="LegacyOrdinaryQuarantineReasonKey"/> is ever written.
    /// </summary>
    private static void PreserveOrdinaryQuarantine(SqliteConnection conn, SqliteTransaction tx, string keyCol, string valCol)
    {
        if (!string.IsNullOrEmpty(ReadAuthorityKv(conn, tx, keyCol, valCol, OrdinaryQuarantineReasonKey)))
            return;

        var legacy = ReadAuthorityKv(conn, tx, keyCol, valCol, LegacyOrdinaryQuarantineReasonKey);
        if (!string.IsNullOrEmpty(legacy))
        {
            UpsertAuthorityKv(conn, tx, keyCol, valCol, OrdinaryQuarantineReasonKey, legacy);
            return;
        }

        if (!IsQuarantineFlagSet(ReadAuthorityKv(conn, tx, keyCol, valCol, "quarantined")))
            return;

        var reason = ReadAuthorityKv(conn, tx, keyCol, valCol, "quarantine_reason");
        bool restoreReason = string.IsNullOrEmpty(reason) ||
            string.Equals(reason, RestoreQuarantineState.RestoredFromBackupReason, StringComparison.Ordinal);
        if (restoreReason && IsQuarantineFlagSet(ReadAuthorityKv(conn, tx, keyCol, valCol, RestoreQuarantinedKey)))
            return; // solely an earlier restore quarantine, which this restore replaces

        UpsertAuthorityKv(conn, tx, keyCol, valCol, OrdinaryQuarantineReasonKey, restoreReason ? PriorQuarantineReason : reason!);
    }

    /// <summary>
    /// A quarantine flag value is set unless it is absent, <c>0</c> or <c>false</c> (case-insensitive): exactly
    /// <c>AuthorityQuarantine.IsClear</c>'s reading, so an empty or unexpected value stays fenced.
    /// </summary>
    private static bool IsQuarantineFlagSet(string? value) =>
        value is not null && value != "0" && !string.Equals(value, "false", StringComparison.OrdinalIgnoreCase);

    private static string? ReadAuthorityKv(SqliteConnection conn, SqliteTransaction tx, string keyCol, string valCol, string key)
    {
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = $"SELECT {valCol} FROM authority_local_state WHERE {keyCol} = $key LIMIT 1;";
        cmd.Parameters.AddWithValue("$key", key);
        return cmd.ExecuteScalar() is { } value and not DBNull
            ? Convert.ToString(value, System.Globalization.CultureInfo.InvariantCulture)
            : null;
    }

    private static void UpsertAuthorityKv(
        SqliteConnection conn,
        SqliteTransaction tx,
        string keyCol,
        string valCol,
        string key,
        string value)
    {
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = $"""
            INSERT INTO authority_local_state ({keyCol}, {valCol})
            VALUES ($key, $value)
            ON CONFLICT ({keyCol}) DO UPDATE SET {valCol} = excluded.{valCol};
            """;
        cmd.Parameters.AddWithValue("$key", key);
        cmd.Parameters.AddWithValue("$value", value);
        cmd.ExecuteNonQuery();
    }

    private static void ClearDirectoryContents(string directory)
    {
        foreach (var entry in Directory.EnumerateFileSystemEntries(directory))
        {
            if (BackupPathGuard.IsLink(entry))
            {
                // Remove the link itself; never follow it.
                if (Directory.Exists(entry))
                    Directory.Delete(entry);
                else
                    File.Delete(entry);
            }
            else if (Directory.Exists(entry))
            {
                Directory.Delete(entry, recursive: true);
            }
            else
            {
                File.Delete(entry);
            }
        }
    }

    private static void TryDeleteEntry(string path)
    {
        try
        {
            if (Directory.Exists(path))
                Directory.Delete(path, recursive: true);
            else
                File.Delete(path);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Best-effort rollback of a fallback publish.
        }
    }

    private static void TryDeleteDirectory(string path)
    {
        try
        {
            if (Directory.Exists(path))
                Directory.Delete(path, recursive: true);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Best-effort cleanup of a failed restore's staging directory.
        }
    }
}
