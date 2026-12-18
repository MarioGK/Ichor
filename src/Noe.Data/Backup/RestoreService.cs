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
        if (Directory.Exists(targetDataDir) || File.Exists(targetDataDir))
        {
            BackupPathGuard.RejectLink(targetDataDir);
        }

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
        if (!Directory.Exists(targetDataDir))
        {
            Directory.Move(stagingDir, targetDataDir);
            return;
        }

        BackupPathGuard.RejectLink(targetDataDir);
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
            catch (IOException) when (Directory.Exists(targetDataDir))
            {
                if (Directory.EnumerateFileSystemEntries(targetDataDir).Any())
                    throw new RestoreTargetNotEmptyException(targetDataDir);

                // An empty target that cannot be removed (e.g. a mount point): move the staged entries into it.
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
        catch (IOException) when (Directory.Exists(targetDataDir) && !Directory.Exists(displaced))
        {
            // A target that cannot be renamed (e.g. a mount point): ForceEmpty clears it in place, then receives the entries.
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
                if (Directory.Exists(entry))
                    MoveDirectoryAcrossVolumes(entry, destination);
                else
                    File.Move(entry, destination); // copies, then deletes, across filesystems
                moved.Add(destination);
            }
        }
        catch
        {
            foreach (var destination in moved)
                TryDeleteEntry(destination);
            throw;
        }
    }

    private static void MoveDirectoryAcrossVolumes(string source, string destination)
    {
        try
        {
            Directory.Move(source, destination);
        }
        catch (IOException) when (Directory.Exists(source) && !Path.Exists(destination))
        {
            // Directory.Move cannot cross filesystems: copy, then remove the source.
            try
            {
                CopyDirectory(source, destination);
            }
            catch
            {
                TryDeleteEntry(destination);
                throw;
            }

            Directory.Delete(source, recursive: true);
        }
    }

    private static void CopyDirectory(string source, string destination)
    {
        BackupPathGuard.CreatePrivateDirectoryCore(destination);
        foreach (var file in Directory.EnumerateFiles(source))
            File.Copy(file, Path.Combine(destination, Path.GetFileName(file)));
        foreach (var directory in Directory.EnumerateDirectories(source))
            CopyDirectory(directory, Path.Combine(destination, Path.GetFileName(directory)));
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
    /// Marks the canonical attempt (<c>effect_attempts.attempt_number = effects.attempts</c>) of every <c>dispatched</c> effect
    /// <c>outcome_unknown</c>, in the restore transaction and before the effects themselves change state. Mirrors
    /// <c>SqliteExecutionLedger.MarkAllNonTerminalUnknown</c>; skipped when the database has no ledger attempt table.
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
            setClauses.Add("completed_at_ms = $now_ms");
            cmd.Parameters.AddWithValue("$now_ms", nowMs);
        }

        cmd.CommandText = $"""
            UPDATE effect_attempts
            SET {string.Join(", ", setClauses)}
            WHERE (effect_id, attempt_number) IN (
                SELECT effect_id, attempts FROM effects WHERE LOWER({stateColumn}) = 'dispatched'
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
            UpsertAuthorityKv(conn, tx, keyCol, valCol, "quarantined", "true");
            UpsertAuthorityKv(conn, tx, keyCol, valCol, "quarantine_reason", RestoreQuarantineState.RestoredFromBackupReason);
            UpsertAuthorityKv(conn, tx, keyCol, valCol, "peer_incarnation", newIncarnation.Value);
            return;
        }

        // Fail closed: a restore whose quarantine cannot be persisted in SQLite must not be published.
        throw new BackupVerificationException(
            $"Cannot persist restore quarantine: authority_local_state has an unrecognized layout ({string.Join(", ", columns.Order(StringComparer.Ordinal))}).");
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
