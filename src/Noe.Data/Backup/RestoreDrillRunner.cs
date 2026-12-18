using System.Diagnostics;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Noe.Data.Journals;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Data.Backup;

/// <summary>
/// Automated isolated empty-node restore drill runner implementing §21.3 and verification packet T21.
/// Restores into an isolated temporary directory with zero external side effects, verifies SQLite integrity,
/// quarantine invariants, rebuildable-cache marker, journal frame hash chains &amp; digests via
/// <see cref="ThreadJournalStore"/>, attachment CAS digests via <see cref="AttachmentCasStore"/>,
/// and optional Git refs / worktree digests via <see cref="IDrillVerifierHook"/>, then cleans up the temp directory.
/// </summary>
public sealed class RestoreDrillRunner
{
    private readonly RestoreService _restoreService;
    private readonly IDrillVerifierHook? _verifierHook;
    private readonly TimeProvider _timeProvider;

    public RestoreDrillRunner(
        RestoreService? restoreService = null,
        IDrillVerifierHook? verifierHook = null,
        TimeProvider? timeProvider = null)
    {
        _restoreService = restoreService ?? new RestoreService(timeProvider: timeProvider);
        _verifierHook = verifierHook;
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    /// <summary>
    /// Executes an isolated empty-node restore drill and always removes the temporary restore workspace in <c>finally</c>.
    /// </summary>
    public async ValueTask<RestoreDrillReport> RunDrillAsync(
        RestoreDrillRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        ArgumentException.ThrowIfNullOrWhiteSpace(request.BackupDir);

        var startedAtUtc = _timeProvider.GetUtcNow();
        var stopwatch = Stopwatch.StartNew();

        var drillId = string.IsNullOrWhiteSpace(request.DrillId)
            ? $"drill-{Guid.CreateVersion7():N}"
            : BackupPathGuard.ValidateGenerationId(request.DrillId, nameof(request.DrillId));

        var tempRoot = string.IsNullOrWhiteSpace(request.TempRoot)
            ? Path.GetTempPath()
            : Path.GetFullPath(request.TempRoot);
        BackupPathGuard.CreatePrivateDirectoryCore(tempRoot);

        var isolatedDir = Path.Combine(tempRoot, $"noe-restore-drill-{drillId}");
        var checks = new List<RestoreDrillCheck>();
        string backupGenerationId = "unknown";
        int verifiedJournals = 0;
        int verifiedAttachments = 0;
        int quarantinedEffectsCount = 0;
        PeerIncarnationId? mintedIncarnation = null;

        try
        {
            RestoreResult restoreResult;
            try
            {
                restoreResult = await _restoreService.RestoreAsync(new RestoreRequest
                {
                    BackupDir = request.BackupDir,
                    TargetDataDir = isolatedDir,
                    ForceEmpty = false
                }, ct).ConfigureAwait(false);

                backupGenerationId = restoreResult.BackupGenerationId;
                quarantinedEffectsCount = restoreResult.QuarantinedEffectsCount;
                mintedIncarnation = restoreResult.NewIncarnation;

                bool incarnationChanged = restoreResult.NewIncarnation != restoreResult.SourceIncarnation;
                checks.Add(new RestoreDrillCheck(
                    "restore_and_incarnation",
                    incarnationChanged && restoreResult.IntegrityCheckPassed,
                    incarnationChanged
                        ? $"Restored generation '{restoreResult.BackupGenerationId}' with fresh incarnation '{restoreResult.NewIncarnation.Value}' (source '{restoreResult.SourceIncarnation.Value}')."
                        : "Restored incarnation matched source incarnation."));
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                checks.Add(new RestoreDrillCheck("restore_and_incarnation", false, ex.Message));
                stopwatch.Stop();
                return new RestoreDrillReport(
                    drillId,
                    backupGenerationId,
                    Passed: false,
                    DurationMs: stopwatch.ElapsedMilliseconds,
                    Checks: checks,
                    VerifiedJournals: 0,
                    VerifiedAttachments: 0,
                    QuarantinedEffectsCount: 0,
                    MintedIncarnation: null,
                    FailureReason: ex.Message,
                    ExecutedAtUtc: startedAtUtc);
            }

            // Check 1: PRAGMA integrity_check on restored SQLite database(s).
            VerifySqliteIntegrityCheck(isolatedDir, restoreResult.Manifest, checks);

            // Check 2: Durable quarantine.json & SQLite quarantine invariants (no planned/dispatched effects remain).
            await VerifyQuarantineStateAsync(isolatedDir, restoreResult, checks, ct).ConfigureAwait(false);

            // Check 3: Rebuildable-cache marker present and no stale rebuildable cache DB copied.
            await VerifyRebuildableCacheMarkerAsync(isolatedDir, restoreResult.Manifest.GenerationId, checks, ct).ConfigureAwait(false);

            // Check 4: Journal frame chains & digests via ThreadJournalStore.RecoverAsync + ReadFramesAsync.
            verifiedJournals = await VerifyJournalsAsync(
                isolatedDir,
                request.SourceDataDir,
                restoreResult.Manifest,
                checks,
                ct).ConfigureAwait(false);

            // Check 5: Attachment CAS digests via AttachmentCasStore.VerifyIntegrityAsync.
            verifiedAttachments = await VerifyAttachmentsAsync(
                isolatedDir,
                request.SourceDataDir,
                restoreResult.Manifest,
                checks,
                ct).ConfigureAwait(false);

            // Check 6: Optional Git refs / worktree tree digest verifier hook.
            var verifierHook = request.VerifierHook ?? _verifierHook;
            if (verifierHook is not null)
            {
                try
                {
                    var hookChecks = await verifierHook.VerifyAsync(
                        new RestoreDrillVerificationContext(
                            drillId,
                            Path.GetFullPath(request.BackupDir),
                            isolatedDir,
                            string.IsNullOrWhiteSpace(request.SourceDataDir) ? null : Path.GetFullPath(request.SourceDataDir),
                            restoreResult.Manifest,
                            restoreResult),
                        ct).ConfigureAwait(false);

                    checks.AddRange(hookChecks);
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    checks.Add(new RestoreDrillCheck("drill_verifier_hook", false, $"Verifier hook threw: {ex.Message}"));
                }
            }

            stopwatch.Stop();
            bool passed = checks.All(static c => c.Passed);
            string? failureReason = passed
                ? null
                : string.Join("; ", checks.Where(static c => !c.Passed).Select(static c => $"{c.Name}: {c.Detail}"));

            return new RestoreDrillReport(
                drillId,
                backupGenerationId,
                passed,
                stopwatch.ElapsedMilliseconds,
                checks,
                verifiedJournals,
                verifiedAttachments,
                quarantinedEffectsCount,
                mintedIncarnation,
                failureReason,
                startedAtUtc);
        }
        finally
        {
            TryDeleteTempDirectory(isolatedDir);
        }
    }

    private static void VerifySqliteIntegrityCheck(
        string restoredDir,
        BackupManifest manifest,
        List<RestoreDrillCheck> checks)
    {
        var mainDbPath = BackupPathGuard.ResolveSafeChildPath(restoredDir, BackupService.MainDatabaseFileName);
        var mainResult = RestoreService.RunSqliteIntegrityCheck(mainDbPath);
        bool ok = string.Equals(mainResult, "ok", StringComparison.OrdinalIgnoreCase);

        if (ok && manifest.IncludesStreamDb)
        {
            var streamDbPath = BackupPathGuard.ResolveSafeChildPath(restoredDir, BackupService.StreamDatabaseFileName);
            var streamResult = RestoreService.RunSqliteIntegrityCheck(streamDbPath);
            ok = string.Equals(streamResult, "ok", StringComparison.OrdinalIgnoreCase);
            checks.Add(new RestoreDrillCheck(
                "sqlite_integrity_check",
                ok,
                ok ? "noe.db and noe-stream.db passed PRAGMA integrity_check (ok)." : $"noe-stream.db integrity_check failed: {streamResult}"));
            return;
        }

        checks.Add(new RestoreDrillCheck(
            "sqlite_integrity_check",
            ok,
            ok ? "noe.db passed PRAGMA integrity_check (ok)." : $"noe.db integrity_check failed: {mainResult}"));
    }

    private static async ValueTask VerifyQuarantineStateAsync(
        string restoredDir,
        RestoreResult restoreResult,
        List<RestoreDrillCheck> checks,
        CancellationToken ct)
    {
        var quarantinePath = restoreResult.QuarantineFilePath;
        if (!File.Exists(quarantinePath))
        {
            checks.Add(new RestoreDrillCheck("quarantine_state", false, "quarantine.json is missing."));
            return;
        }

        var bytes = await File.ReadAllBytesAsync(quarantinePath, ct).ConfigureAwait(false);
        var state = JsonSerializer.Deserialize<RestoreQuarantineState>(bytes, NoeJsonConventions.Options);
        if (state is null || !state.Quarantined || !state.ExternalEffectsDisabled || !state.AuthorityClaimDisabled)
        {
            checks.Add(new RestoreDrillCheck("quarantine_state", false, "quarantine.json does not enforce quarantine mode."));
            return;
        }

        if (state.NewIncarnation == state.SourceIncarnation)
        {
            checks.Add(new RestoreDrillCheck("quarantine_state", false, "quarantine.json did not mint a new peer incarnation."));
            return;
        }

        var mainDbPath = BackupPathGuard.ResolveSafeChildPath(restoredDir, BackupService.MainDatabaseFileName);
        using var conn = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = mainDbPath,
            Mode = SqliteOpenMode.ReadOnly,
            Pooling = false,
            DefaultTimeout = 5
        }.ToString());
        conn.Open();

        if (BackupService.TableExists(conn, "effects"))
        {
            var cols = BackupService.GetTableColumns(conn, "effects");
            string? stateCol = cols.Contains("effect_state") ? "effect_state" : cols.Contains("state") ? "state" : null;
            if (stateCol is not null)
            {
                using var cmd = conn.CreateCommand();
                cmd.CommandText = $"SELECT COUNT(*) FROM effects WHERE LOWER({stateCol}) IN ('planned', 'dispatched');";
                long remainingNonTerminal = (long)cmd.ExecuteScalar()!;
                if (remainingNonTerminal > 0)
                {
                    checks.Add(new RestoreDrillCheck(
                        "quarantine_state",
                        false,
                        $"Found {remainingNonTerminal} non-terminal (planned/dispatched) effects still active after restore."));
                    return;
                }
            }
        }

        if (BackupService.TableExists(conn, "authority_local_state"))
        {
            var cols = BackupService.GetTableColumns(conn, "authority_local_state");
            string? quarantinedVal = null;
            if (cols.Contains("quarantined"))
            {
                using var cmd = conn.CreateCommand();
                cmd.CommandText = "SELECT quarantined FROM authority_local_state LIMIT 1;";
                quarantinedVal = cmd.ExecuteScalar()?.ToString();
            }
            else if (cols.Contains("key") && cols.Contains("value"))
            {
                using var cmd = conn.CreateCommand();
                cmd.CommandText = "SELECT value FROM authority_local_state WHERE key = 'quarantined' LIMIT 1;";
                quarantinedVal = cmd.ExecuteScalar()?.ToString();
            }

            if (!string.Equals(quarantinedVal, "true", StringComparison.OrdinalIgnoreCase))
            {
                checks.Add(new RestoreDrillCheck(
                    "quarantine_state",
                    false,
                    $"authority_local_state.quarantined expected 'true' but was '{quarantinedVal ?? "<null>"}'."));
                return;
            }
        }

        checks.Add(new RestoreDrillCheck(
            "quarantine_state",
            true,
            $"Quarantine verified (quarantinedEffects={restoreResult.QuarantinedEffectsCount}, incarnation={state.NewIncarnation.Value})."));
    }

    private static async ValueTask VerifyRebuildableCacheMarkerAsync(
        string restoredDir,
        string generationId,
        List<RestoreDrillCheck> checks,
        CancellationToken ct)
    {
        var markerPath = BackupPathGuard.ResolveSafeChildPath(restoredDir, RebuildableCacheMarker.MarkerFileName);
        if (!File.Exists(markerPath))
        {
            checks.Add(new RestoreDrillCheck("rebuildable_cache_marker", false, "Rebuildable cache marker is missing."));
            return;
        }

        var bytes = await File.ReadAllBytesAsync(markerPath, ct).ConfigureAwait(false);
        var marker = JsonSerializer.Deserialize<RebuildableCacheMarker>(bytes, NoeJsonConventions.Options);
        if (marker is null || !marker.NeedsRebuild || !string.Equals(marker.BackupGenerationId, generationId, StringComparison.Ordinal))
        {
            checks.Add(new RestoreDrillCheck("rebuildable_cache_marker", false, "Rebuildable cache marker is invalid or generation mismatch."));
            return;
        }

        foreach (var cacheName in RebuildableCacheMarker.DefaultRebuildableCaches)
        {
            var staleCachePath = Path.Combine(restoredDir, cacheName);
            if (File.Exists(staleCachePath))
            {
                checks.Add(new RestoreDrillCheck("rebuildable_cache_marker", false, $"Stale rebuildable cache '{cacheName}' should not be present in restored directory."));
                return;
            }
        }

        checks.Add(new RestoreDrillCheck(
            "rebuildable_cache_marker",
            true,
            $"Rebuildable cache marker verified ({marker.Caches.Count} caches flagged for rebuild)."));
    }

    private static async ValueTask<int> VerifyJournalsAsync(
        string restoredDir,
        string? sourceDataDir,
        BackupManifest manifest,
        List<RestoreDrillCheck> checks,
        CancellationToken ct)
    {
        var refStore = new InMemoryJournalReferenceStore();
        foreach (var tip in manifest.JournalTips)
        {
            await refStore.CommitReferenceAsync(
                tip.ThreadId,
                tip.Generation,
                tip.Seq,
                tip.ByteEnd,
                tip.TipFrameSha256,
                ct).ConfigureAwait(false);
        }

        var journalStore = new ThreadJournalStore(
            new JournalStorageOptions { DataDirectory = restoredDir },
            refStore);

        int verified = 0;
        var failures = new List<string>();

        foreach (var tip in manifest.JournalTips)
        {
            ct.ThrowIfCancellationRequested();
            try
            {
                // Run ThreadJournalStore.RecoverAsync to ensure exact committed boundary with zero orphaned/corrupt tail.
                var recovery = await journalStore.RecoverAsync(
                    tip.ThreadId,
                    tip.Generation,
                    adoptOrphanedValidFrames: false,
                    ct: ct).ConfigureAwait(false);

                if (recovery.HadQuarantinedTail || recovery.OrphanedValid.Count > 0 || recovery.RecoveredByteEnd != tip.ByteEnd)
                {
                    failures.Add(
                        $"Journal '{tip.RelativePath}' recovery anomaly (hadQuarantine={recovery.HadQuarantinedTail}, orphaned={recovery.OrphanedValid.Count}, recoveredByteEnd={recovery.RecoveredByteEnd}, expected={tip.ByteEnd}).");
                    continue;
                }

                // Cryptographically verify full hash chain from genesis frame to tip.
                var frames = await journalStore.ReadFramesAsync(
                    tip.ThreadId,
                    tip.Generation,
                    upToByteEnd: tip.ByteEnd,
                    ct: ct).ConfigureAwait(false);

                if (frames.Count == 0)
                {
                    failures.Add($"Journal '{tip.RelativePath}' contained 0 frames while expected seq={tip.Seq}.");
                    continue;
                }

                var lastFrame = frames[^1];
                if (lastFrame.Frame.Seq != tip.Seq ||
                    lastFrame.ByteEnd != tip.ByteEnd ||
                    lastFrame.LineDigest != tip.TipFrameSha256)
                {
                    failures.Add(
                        $"Journal '{tip.RelativePath}' tip mismatch (actual seq={lastFrame.Frame.Seq}, byteEnd={lastFrame.ByteEnd}, digest={lastFrame.LineDigest.Value}; expected seq={tip.Seq}, byteEnd={tip.ByteEnd}, digest={tip.TipFrameSha256.Value}).");
                    continue;
                }

                // Compare restored transcript digest up to tip.ByteEnd against source if SourceDataDir was provided.
                if (!string.IsNullOrWhiteSpace(sourceDataDir))
                {
                    var sourceJournalPath = BackupPathGuard.ResolveSafeChildPath(sourceDataDir, tip.RelativePath);
                    if (!File.Exists(sourceJournalPath))
                    {
                        failures.Add($"Source journal '{tip.RelativePath}' not found in SourceDataDir for digest comparison.");
                        continue;
                    }

                    var restoredJournalPath = BackupPathGuard.ResolveSafeChildPath(restoredDir, tip.RelativePath);
                    var (_, sourceDigest) = await BackupPathGuard.ComputeFileDigestAsync(sourceJournalPath, maxBytes: tip.ByteEnd, ct: ct).ConfigureAwait(false);
                    var (_, restoredDigest) = await BackupPathGuard.ComputeFileDigestAsync(restoredJournalPath, ct: ct).ConfigureAwait(false);
                    if (sourceDigest != restoredDigest)
                    {
                        failures.Add($"Journal '{tip.RelativePath}' digest mismatch vs source ({restoredDigest.Value} != {sourceDigest.Value}).");
                        continue;
                    }
                }

                verified++;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                failures.Add($"Journal '{tip.RelativePath}' verification failed: {ex.Message}");
            }
        }

        checks.Add(new RestoreDrillCheck(
            "journal_chains_and_digests",
            failures.Count == 0,
            failures.Count == 0
                ? $"Verified {verified} journal stream(s) via ThreadJournalStore.RecoverAsync and full hash-chain replay."
                : string.Join("; ", failures)));

        return verified;
    }

    private static async ValueTask<int> VerifyAttachmentsAsync(
        string restoredDir,
        string? sourceDataDir,
        BackupManifest manifest,
        List<RestoreDrillCheck> checks,
        CancellationToken ct)
    {
        var casStore = new AttachmentCasStore(new JournalStorageOptions { DataDirectory = restoredDir });
        AttachmentCasStore? sourceCasStore = string.IsNullOrWhiteSpace(sourceDataDir)
            ? null
            : new AttachmentCasStore(new JournalStorageOptions { DataDirectory = sourceDataDir });

        int verified = 0;
        var failures = new List<string>();

        foreach (var entry in manifest.Entries.Where(static e => e.Kind == BackupArtifactKind.AttachmentCas))
        {
            ct.ThrowIfCancellationRequested();

            var fileName = entry.RelativePath.Split('/')[^1];
            if (!Sha256Digest.TryParse(fileName, out var digest))
            {
                failures.Add($"Attachment CAS entry '{entry.RelativePath}' filename is not a valid SHA-256 digest.");
                continue;
            }

            try
            {
                var integrity = await casStore.VerifyIntegrityAsync(digest, ct).ConfigureAwait(false);
                if (!integrity.Exists || !integrity.IsValid || integrity.ByteLength != entry.SizeBytes)
                {
                    failures.Add(
                        $"Attachment '{digest.Value}' failed CAS integrity check (exists={integrity.Exists}, valid={integrity.IsValid}, size={integrity.ByteLength}, expectedSize={entry.SizeBytes}).");
                    continue;
                }

                if (sourceCasStore is not null)
                {
                    var sourceIntegrity = await sourceCasStore.VerifyIntegrityAsync(digest, ct).ConfigureAwait(false);
                    if (!sourceIntegrity.Exists || !sourceIntegrity.IsValid || sourceIntegrity.ActualDigest != integrity.ActualDigest)
                    {
                        failures.Add($"Attachment '{digest.Value}' did not match source CAS.");
                        continue;
                    }
                }

                verified++;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                failures.Add($"Attachment '{digest.Value}' verification failed: {ex.Message}");
            }
        }

        checks.Add(new RestoreDrillCheck(
            "attachment_cas_digests",
            failures.Count == 0,
            failures.Count == 0
                ? $"Verified {verified} attachment CAS blob(s) via AttachmentCasStore.VerifyIntegrityAsync."
                : string.Join("; ", failures)));

        return verified;
    }

    private static void TryDeleteTempDirectory(string path)
    {
        try
        {
            if (Directory.Exists(path))
                Directory.Delete(path, recursive: true);
        }
        catch (IOException)
        {
            // Best-effort cleanup of isolated drill directory.
        }
        catch (UnauthorizedAccessException)
        {
            // Best-effort cleanup of isolated drill directory.
        }
    }
}
