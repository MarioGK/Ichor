using System.Text;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Data.Backup;

/// <summary>
/// Quarantined restore engine implementing §21.3:
/// enforces empty target directory, verifies every manifest digest prior to writing,
/// safely restores all backup artifacts, mints a fresh <see cref="PeerIncarnationId"/>,
/// atomically marks non-terminal effects as <c>outcome_unknown</c> and authority state as quarantined,
/// writes durable <c>quarantine.json</c> and rebuildable-cache markers, invokes optional quarantine hooks,
/// and validates <c>PRAGMA integrity_check</c>.
/// </summary>
public sealed class RestoreService
{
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

        // Step 1: Fail-closed empty target directory check (§21.3 --into <empty data dir>).
        if (!request.ForceEmpty && Directory.Exists(targetDataDir) && Directory.EnumerateFileSystemEntries(targetDataDir).Any())
        {
            throw new RestoreTargetNotEmptyException(targetDataDir);
        }

        // Step 2: Verify EVERY digest and manifest invariant BEFORE touching TargetDataDir!
        var verification = await _backupService.VerifyBackupAsync(backupDir, ct).ConfigureAwait(false);
        if (!verification.IsValid || verification.Manifest is null)
        {
            throw new BackupVerificationException(
                $"Backup verification failed for '{backupDir}': {string.Join("; ", verification.Errors)}",
                verification.Errors);
        }

        var manifest = verification.Manifest;

        // Only after full verification succeeds do we create/prepare TargetDataDir.
        if (request.ForceEmpty && Directory.Exists(targetDataDir))
        {
            ClearDirectoryContents(targetDataDir);
        }

        BackupPathGuard.CreatePrivateDirectoryCore(targetDataDir);

        // Step 3: Copy all verified artifacts into TargetDataDir (rejecting traversal/symlinks/plaintext keys, re-verifying SHA-256).
        int restoredFileCount = 0;
        long restoredBytes = 0;

        foreach (var entry in manifest.Entries)
        {
            ct.ThrowIfCancellationRequested();

            var validatedRelPath = BackupPathGuard.ValidateManifestRelativePath(entry.RelativePath);
            BackupPathGuard.EnsureNotForbiddenPlaintextKey(validatedRelPath);

            var sourceFile = BackupPathGuard.ResolveSafeChildPath(backupDir, validatedRelPath);
            var targetFile = BackupPathGuard.ResolveSafeChildPath(targetDataDir, validatedRelPath);

            BackupPathGuard.EnsurePrivateDirectory(targetDataDir, Path.GetDirectoryName(targetFile)!);

            var (copiedSize, copiedDigest) = await BackupPathGuard.CopyFileBoundedAndHashAsync(
                sourceFile,
                targetFile,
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
        var cacheMarkerPath = BackupPathGuard.ResolveSafeChildPath(targetDataDir, RebuildableCacheMarker.MarkerFileName);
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

        var restoredMainDbPath = BackupPathGuard.ResolveSafeChildPath(targetDataDir, BackupService.MainDatabaseFileName);
        int quarantinedEffectsCount = ApplyAtomicQuarantineSql(
            restoredMainDbPath,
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

        var quarantinePath = BackupPathGuard.ResolveSafeChildPath(targetDataDir, RestoreQuarantineState.QuarantineFileName);
        var quarantineJson = NoeJsonConventions.Canonicalize(JsonSerializer.Serialize(quarantineState, NoeJsonConventions.Options));
        await BackupPathGuard.WriteAllBytesDurableAsync(
            quarantinePath,
            Encoding.UTF8.GetBytes(quarantineJson),
            overwrite: false,
            ct: ct).ConfigureAwait(false);

        // Invoke optional host quarantine hook (N05 / N01 / D07).
        var hook = request.QuarantineHook ?? _quarantineHook;
        if (hook is not null)
        {
            await hook.OnRestoredAsync(
                new RestoreQuarantineContext(
                    targetDataDir,
                    manifest,
                    newIncarnation,
                    quarantineState,
                    quarantinedEffectsCount),
                ct).ConfigureAwait(false);
        }

        // Step 5: Run PRAGMA integrity_check on restored noe.db (and noe-stream.db if included).
        var integrityResult = RunSqliteIntegrityCheck(restoredMainDbPath);
        if (!string.Equals(integrityResult, "ok", StringComparison.OrdinalIgnoreCase))
        {
            throw new BackupVerificationException(
                $"Restored main database failed PRAGMA integrity_check: {integrityResult}");
        }

        if (manifest.IncludesStreamDb)
        {
            var restoredStreamDbPath = BackupPathGuard.ResolveSafeChildPath(targetDataDir, BackupService.StreamDatabaseFileName);
            var streamIntegrity = RunSqliteIntegrityCheck(restoredStreamDbPath);
            if (!string.Equals(streamIntegrity, "ok", StringComparison.OrdinalIgnoreCase))
            {
                throw new BackupVerificationException(
                    $"Restored stream database failed PRAGMA integrity_check: {streamIntegrity}");
            }
        }

        return new RestoreResult(
            manifest.GenerationId,
            targetDataDir,
            manifest.SourcePeerId,
            manifest.SourceIncarnation,
            newIncarnation,
            quarantinePath,
            cacheMarkerPath,
            quarantinedEffectsCount,
            IntegrityCheckPassed: true,
            IntegrityCheckResult: integrityResult,
            RestoredFileCount: restoredFileCount,
            RestoredBytes: restoredBytes,
            Manifest: manifest);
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

        // 2. Mark authority_local_state as quarantined = 'true' and record new incarnation if table exists.
        if (BackupService.TableExists(conn, "authority_local_state"))
        {
            ApplyAuthorityLocalStateQuarantine(conn, tx, sourcePeerId, newIncarnation, nowMs);
        }

        tx.Commit();
        return quarantinedEffects;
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
        }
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
            BackupPathGuard.RejectLink(entry);
            if (Directory.Exists(entry))
                Directory.Delete(entry, recursive: true);
            else
                File.Delete(entry);
        }
    }
}
