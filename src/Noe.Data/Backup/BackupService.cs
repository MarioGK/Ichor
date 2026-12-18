using System.Text;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Noe.Data.Journals;
using Noe.Data.Writers;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Data.Backup;

/// <summary>
/// Consistent backup generation engine implementing §21.2 (9-step writer-barrier backup),
/// §5.10 (upstream authoritative store inclusion), listing, and full cryptographic verification.
/// </summary>
public sealed class BackupService
{
    public const string MainDatabaseFileName = "noe.db";
    public const string StreamDatabaseFileName = "noe-stream.db";
    public const string BackupDirectoryPrefix = "backup-";
    public const string StagingDirectoryPrefix = ".staging-";

    /// <summary>
    /// Authoritative upstream CodeAlta stores included in backups per §5.10 (Astra H03).
    /// Rebuildable caches (e.g. <c>alta-cache.sqlite3</c>, <c>search.sqlite3</c>, <c>SessionJournalIndexStore</c>)
    /// are intentionally excluded.
    /// </summary>
    public static readonly IReadOnlyList<string> UpstreamAuthoritativeStores =
    [
        "StatisticsArchiveStore",
        "SessionResumeStore",
        "BookmarkStore",
        "ExternalConversationHeaderStore",
        "SessionViewJournalStore"
    ];

    private readonly MainSqliteWriterActor? _mainWriter;
    private readonly StreamSqliteWriterActor? _streamWriter;
    private readonly IJournalReferenceStore? _journalReferenceStore;
    private readonly IBackupGitBundleExporter? _gitBundleExporter;
    private readonly TimeProvider _timeProvider;

    public BackupService(
        MainSqliteWriterActor? mainWriter = null,
        StreamSqliteWriterActor? streamWriter = null,
        IJournalReferenceStore? journalReferenceStore = null,
        IBackupGitBundleExporter? gitBundleExporter = null,
        TimeProvider? timeProvider = null)
    {
        _mainWriter = mainWriter;
        _streamWriter = streamWriter;
        _journalReferenceStore = journalReferenceStore;
        _gitBundleExporter = gitBundleExporter;
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    /// <summary>
    /// Produces one consistent backup generation (§21.2):
    /// acquires a writer barrier, copies SQLite DBs via online backup API, snapshots committed journal tips
    /// and copies strictly up to <c>byteEnd</c>, copies immutable CAS blobs, upstream authoritative stores,
    /// optional Git bundles, and wrapped vault metadata (refusing plaintext key material), writes deterministic
    /// <c>manifest.json</c>, releases the barrier, verifies staging integrity, and atomically publishes
    /// <c>&lt;dest&gt;/backup-&lt;genId&gt;</c>.
    /// </summary>
    public async ValueTask<BackupCreateResult> CreateBackupAsync(
        BackupCreateRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        ArgumentException.ThrowIfNullOrWhiteSpace(request.SourceDataDir);
        ArgumentException.ThrowIfNullOrWhiteSpace(request.DestinationDir);

        var sourceDataDir = Path.TrimEndingDirectorySeparator(Path.GetFullPath(request.SourceDataDir));
        var destinationDir = Path.TrimEndingDirectorySeparator(Path.GetFullPath(request.DestinationDir));

        if (!Directory.Exists(sourceDataDir))
            throw new DirectoryNotFoundException($"Source data directory '{sourceDataDir}' does not exist.");

        BackupPathGuard.RejectLink(sourceDataDir);

        var mainWriter = request.MainWriter ?? _mainWriter;
        var streamWriter = request.StreamWriter ?? _streamWriter;
        var journalRefStore = request.JournalReferenceStore ?? _journalReferenceStore;
        var gitExporter = request.GitBundleExporter ?? _gitBundleExporter;

        // Fail before touching the destination or entering the barrier: an explicit identity must be well-formed (RDUR-M2),
        // and every live writer the barrier snapshots must own SourceDataDir's database (RDUR-M1).
        ValidateExplicitSourceIdentity(request);
        EnsureWritersMatchSourceDataDir(sourceDataDir, mainWriter, request.IncludeStreamDb ? streamWriter : null);

        BackupPathGuard.CreatePrivateDirectoryCore(destinationDir);
        BackupPathGuard.RejectLink(destinationDir);

        var createdAtUtc = _timeProvider.GetUtcNow();
        var generationId = request.GenerationId is not null
            ? BackupPathGuard.ValidateGenerationId(request.GenerationId, nameof(request.GenerationId))
            : $"{createdAtUtc:yyyyMMdd'T'HHmmssfff'Z'}-{Guid.CreateVersion7():N}";

        var stagingDir = Path.Combine(destinationDir, StagingDirectoryPrefix + generationId);
        var finalDir = Path.Combine(destinationDir, BackupDirectoryPrefix + generationId);

        if (Directory.Exists(finalDir) || File.Exists(finalDir))
            throw new IOException($"Backup generation directory '{finalDir}' already exists.");
        if (Directory.Exists(stagingDir) || File.Exists(stagingDir))
            throw new IOException($"Backup staging directory '{stagingDir}' already exists.");

        bool barrierAcquired = false;
        BackupManifest? manifest = null;

        try
        {
            BackupPathGuard.CreatePrivateDirectoryCore(stagingDir);

            // Step 1: Acquire brief writer barrier (main writer actor and/or caller-provided barrier delegate).
            await ExecuteInsideBarrierAsync(
                request.WriterBarrier,
                mainWriter,
                streamWriter,
                request.IncludeStreamDb,
                async (mainConn, streamConn, innerCt) =>
                {
                    barrierAcquired = request.WriterBarrier is not null || mainWriter is not null || (request.IncludeStreamDb && streamWriter is not null);

                    var entries = new List<BackupManifestEntry>();
                    var journalTips = new List<BackupJournalTip>();

                    // Step 2: Online SQLite backup of noe.db (and optional noe-stream.db).
                    var stagedMainDbPath = BackupPathGuard.ResolveSafeChildPath(stagingDir, MainDatabaseFileName);
                    await BackupMainDatabaseAsync(sourceDataDir, mainConn, stagedMainDbPath, innerCt).ConfigureAwait(false);
                    var (mainSize, mainDigest) = await BackupPathGuard.ComputeFileDigestAsync(stagedMainDbPath, ct: innerCt).ConfigureAwait(false);
                    entries.Add(new BackupManifestEntry(MainDatabaseFileName, BackupArtifactKind.MainDatabase, mainSize, mainDigest));

                    // Source provenance comes from the barrier-consistent snapshot or the caller, never from a random ID (RDUR-M2).
                    var (sourcePeerId, sourceIncarnation) = ResolveSourceIdentity(request, stagedMainDbPath);

                    bool includesStreamDb = false;
                    if (request.IncludeStreamDb)
                    {
                        var stagedStreamDbPath = BackupPathGuard.ResolveSafeChildPath(stagingDir, StreamDatabaseFileName);
                        includesStreamDb = await BackupStreamDatabaseAsync(sourceDataDir, streamConn, stagedStreamDbPath, innerCt).ConfigureAwait(false);
                        if (includesStreamDb)
                        {
                            var (streamSize, streamDigest) = await BackupPathGuard.ComputeFileDigestAsync(stagedStreamDbPath, ct: innerCt).ConfigureAwait(false);
                            entries.Add(new BackupManifestEntry(StreamDatabaseFileName, BackupArtifactKind.StreamDatabase, streamSize, streamDigest));
                        }
                    }

                    // Step 3: Snapshot committed journal byteEnds and copy strictly up to byteEnd.
                    await CopyCommittedJournalsAsync(
                        sourceDataDir,
                        stagingDir,
                        stagedMainDbPath,
                        journalRefStore,
                        entries,
                        journalTips,
                        innerCt).ConfigureAwait(false);

                    // Step 4: Copy immutable attachment CAS blobs (skipping symlinks, traversal, and .tmp).
                    await CopyAttachmentCasAsync(sourceDataDir, stagingDir, entries, innerCt).ConfigureAwait(false);

                    // Step 5: Copy optional upstream authoritative stores (§5.10).
                    await CopyUpstreamAuthoritativeStoresAsync(sourceDataDir, stagingDir, entries, innerCt).ConfigureAwait(false);

                    // Step 6: Include optional Git bundles (refs/noe/* & evacuation bundles).
                    await CopyGitBundlesAsync(sourceDataDir, stagingDir, generationId, gitExporter, entries, innerCt).ConfigureAwait(false);

                    // Step 7: Include wrapped vault key metadata — forbid/refuse plaintext master keys.
                    ScanTopLevelForForbiddenPlaintextKeys(sourceDataDir, innerCt);
                    await CopyWrappedVaultMetadataAsync(sourceDataDir, stagingDir, entries, innerCt).ConfigureAwait(false);

                    // Step 8: Sort deterministically, compute manifest digest, and write manifest.json.
                    var sortedEntries = entries
                        .OrderBy(static e => e.RelativePath, StringComparer.Ordinal)
                        .ToArray();

                    var sortedTips = journalTips
                        .OrderBy(static t => t.ThreadId.Value, StringComparer.Ordinal)
                        .ThenBy(static t => t.Generation.Value)
                        .ToArray();

                    var manifestDigest = BackupManifest.ComputePayloadDigest(
                        BackupManifest.CurrentSchemaVersion,
                        generationId,
                        createdAtUtc,
                        sourcePeerId,
                        sourceIncarnation,
                        includesStreamDb,
                        sortedEntries,
                        sortedTips);

                    manifest = new BackupManifest(
                        BackupManifest.CurrentSchemaVersion,
                        generationId,
                        createdAtUtc,
                        sourcePeerId,
                        sourceIncarnation,
                        includesStreamDb,
                        sortedEntries,
                        sortedTips,
                        manifestDigest);

                    var manifestJson = NoeJsonConventions.Canonicalize(
                        JsonSerializer.Serialize(manifest, NoeJsonConventions.Options));
                    var manifestPath = BackupPathGuard.ResolveSafeChildPath(stagingDir, BackupManifest.ManifestFileName);
                    await BackupPathGuard.WriteAllBytesDurableAsync(
                        manifestPath,
                        Encoding.UTF8.GetBytes(manifestJson),
                        overwrite: false,
                        ct: innerCt).ConfigureAwait(false);
                },
                ct).ConfigureAwait(false);

            // Step 9: Barrier is now released. Verify staging integrity before atomic rename.
            var verification = await VerifyBackupAsync(stagingDir, ct).ConfigureAwait(false);
            if (!verification.IsValid)
            {
                throw new BackupVerificationException(
                    $"Staged backup '{stagingDir}' failed integrity verification prior to publish: {string.Join("; ", verification.Errors)}",
                    verification.Errors);
            }

            // Every staged entry (files, journals/<thread>, CAS fan-out, upstream stores, manifest.json) is durable before
            // the publish rename, and the rename itself is durable once the destination directory is synced: a crash can
            // then neither lose a published backup nor publish an incomplete one (POSIX; a no-op elsewhere).
            BackupPathGuard.FlushDirectoryTree(stagingDir);
            Directory.Move(stagingDir, finalDir);
            BackupPathGuard.FlushDirectory(finalDir);
            BackupPathGuard.FlushDirectory(destinationDir);

            var finalManifest = manifest!;
            long totalBytes = finalManifest.Entries.Sum(static e => e.SizeBytes);
            return new BackupCreateResult(
                finalManifest,
                finalDir,
                barrierAcquired,
                totalBytes,
                finalManifest.Entries.Count);
        }
        catch
        {
            TryDeleteDirectory(stagingDir);
            throw;
        }
    }

    /// <summary>
    /// Lists published backup generations (<c>backup-*</c>) under <paramref name="backupRoot"/>,
    /// ignoring in-progress <c>.staging-*</c> directories and skipping symlinks.
    /// </summary>
    public async ValueTask<IReadOnlyList<BackupSummary>> ListBackupsAsync(
        string backupRoot,
        CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(backupRoot);

        var fullRoot = Path.TrimEndingDirectorySeparator(Path.GetFullPath(backupRoot));
        if (!Directory.Exists(fullRoot))
            return [];

        BackupPathGuard.RejectLink(fullRoot);

        var summaries = new List<BackupSummary>();
        foreach (var dir in Directory.EnumerateDirectories(fullRoot))
        {
            ct.ThrowIfCancellationRequested();
            var name = Path.GetFileName(dir);
            if (!name.StartsWith(BackupDirectoryPrefix, StringComparison.Ordinal))
                continue;
            if (BackupPathGuard.IsLink(dir))
                continue;

            var manifestPath = Path.Combine(dir, BackupManifest.ManifestFileName);
            if (!File.Exists(manifestPath) || BackupPathGuard.IsLink(manifestPath))
                continue;

            try
            {
                var bytes = await File.ReadAllBytesAsync(manifestPath, ct).ConfigureAwait(false);
                var manifest = JsonSerializer.Deserialize<BackupManifest>(bytes, NoeJsonConventions.Options);
                if (manifest is null || manifest.SchemaVersion != BackupManifest.CurrentSchemaVersion)
                    continue;

                long totalBytes = manifest.Entries.Sum(static e => e.SizeBytes);
                summaries.Add(new BackupSummary(
                    manifest.GenerationId,
                    dir,
                    manifest.CreatedAtUtc,
                    manifest.SourcePeerId,
                    manifest.SourceIncarnation,
                    manifest.IncludesStreamDb,
                    manifest.Entries.Count,
                    totalBytes,
                    manifest.ManifestDigest));
            }
            catch (JsonException)
            {
                // Skip unreadable/corrupt manifest entries during listing; VerifyBackupAsync reports details.
            }
        }

        return summaries
            .OrderByDescending(static s => s.CreatedAtUtc)
            .ThenByDescending(static s => s.GenerationId, StringComparer.Ordinal)
            .ToArray();
    }

    /// <summary>
    /// Cryptographically verifies every file digest, manifest digest, expected/extra file set,
    /// plaintext-key prohibition, and symlink/traversal safety of <paramref name="backupDir"/>.
    /// </summary>
    public async ValueTask<BackupVerificationResult> VerifyBackupAsync(
        string backupDir,
        CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(backupDir);

        var errors = new List<string>();
        var fullBackupDir = Path.TrimEndingDirectorySeparator(Path.GetFullPath(backupDir));

        if (!Directory.Exists(fullBackupDir))
        {
            errors.Add($"Backup directory '{fullBackupDir}' does not exist.");
            return new BackupVerificationResult(false, null, 0, 0, errors);
        }

        if (BackupPathGuard.IsLink(fullBackupDir))
        {
            errors.Add($"Backup directory '{fullBackupDir}' is a symlink or reparse point.");
            return new BackupVerificationResult(false, null, 0, 0, errors);
        }

        var manifestPath = Path.Combine(fullBackupDir, BackupManifest.ManifestFileName);
        if (!File.Exists(manifestPath))
        {
            errors.Add($"Backup manifest '{BackupManifest.ManifestFileName}' is missing.");
            return new BackupVerificationResult(false, null, 0, 0, errors);
        }

        if (BackupPathGuard.IsLink(manifestPath))
        {
            errors.Add($"Backup manifest '{BackupManifest.ManifestFileName}' is a symlink or reparse point.");
            return new BackupVerificationResult(false, null, 0, 0, errors);
        }

        BackupManifest? manifest;
        try
        {
            var manifestBytes = await File.ReadAllBytesAsync(manifestPath, ct).ConfigureAwait(false);
            manifest = JsonSerializer.Deserialize<BackupManifest>(manifestBytes, NoeJsonConventions.Options);
        }
        catch (Exception ex) when (ex is JsonException or FormatException or ArgumentException)
        {
            errors.Add($"Failed to parse '{BackupManifest.ManifestFileName}': {ex.Message}");
            return new BackupVerificationResult(false, null, 0, 0, errors);
        }

        if (manifest is null)
        {
            errors.Add($"Backup manifest '{BackupManifest.ManifestFileName}' deserialized to null.");
            return new BackupVerificationResult(false, null, 0, 0, errors);
        }

        if (manifest.SchemaVersion != BackupManifest.CurrentSchemaVersion)
        {
            errors.Add($"Unsupported backup manifest schema version {manifest.SchemaVersion} (expected {BackupManifest.CurrentSchemaVersion}).");
        }

        try
        {
            BackupPathGuard.ValidateGenerationId(manifest.GenerationId);
        }
        catch (Exception ex) when (ex is ArgumentException or BackupSecurityException)
        {
            errors.Add($"Invalid generation ID in manifest: {ex.Message}");
        }

        if (manifest.Entries is null)
        {
            errors.Add("Manifest entries list is null.");
            return new BackupVerificationResult(false, manifest, 0, 0, errors);
        }

        if (manifest.JournalTips is null)
        {
            errors.Add("Manifest journalTips list is null.");
            return new BackupVerificationResult(false, manifest, 0, 0, errors);
        }

        try
        {
            var recomputedDigest = manifest.RecomputeDigest();
            if (recomputedDigest != manifest.ManifestDigest)
            {
                errors.Add(
                    $"Manifest digest mismatch: expected '{manifest.ManifestDigest.Value}', computed '{recomputedDigest.Value}'.");
            }
        }
        catch (Exception ex)
        {
            errors.Add($"Failed to compute manifest digest: {ex.Message}");
        }

        var expectedPaths = new HashSet<string>(StringComparer.Ordinal);
        var entryByPath = new Dictionary<string, BackupManifestEntry>(StringComparer.Ordinal);
        var digestVerifiedPaths = new HashSet<string>(StringComparer.Ordinal);
        int verifiedCount = 0;
        long totalBytes = 0;

        foreach (var entry in manifest.Entries)
        {
            ct.ThrowIfCancellationRequested();

            string validatedPath;
            try
            {
                validatedPath = BackupPathGuard.ValidateManifestRelativePath(entry.RelativePath);
            }
            catch (BackupSecurityException ex)
            {
                errors.Add($"Unsafe manifest entry path '{entry.RelativePath}': {ex.Message}");
                continue;
            }

            if (string.Equals(validatedPath, BackupManifest.ManifestFileName, StringComparison.Ordinal))
            {
                errors.Add("Manifest entries must not reference manifest.json itself.");
                continue;
            }

            if (BackupPathGuard.IsForbiddenPlaintextKeyPath(validatedPath))
            {
                errors.Add($"Manifest entry '{validatedPath}' matches a forbidden plaintext vault key pattern.");
                continue;
            }

            if (BackupPathGuard.IsTransientPendingMarkerPath(validatedPath))
            {
                errors.Add($"Manifest entry '{validatedPath}' is a transient journal pending marker, which is never backed up or restored.");
                continue;
            }

            if (!expectedPaths.Add(validatedPath))
            {
                errors.Add($"Duplicate manifest entry for '{validatedPath}'.");
                continue;
            }

            entryByPath[validatedPath] = entry;

            string fullFilePath;
            try
            {
                fullFilePath = BackupPathGuard.ResolveSafeChildPath(fullBackupDir, validatedPath);
            }
            catch (BackupSecurityException ex)
            {
                errors.Add($"Manifest entry '{validatedPath}' failed symlink/path safety check: {ex.Message}");
                continue;
            }

            if (!File.Exists(fullFilePath))
            {
                errors.Add($"Missing backup artifact '{validatedPath}'.");
                continue;
            }

            try
            {
                var (actualSize, actualDigest) = await BackupPathGuard.ComputeFileDigestAsync(fullFilePath, ct: ct).ConfigureAwait(false);
                if (actualSize != entry.SizeBytes)
                {
                    errors.Add($"Size mismatch for '{validatedPath}': expected {entry.SizeBytes} bytes, found {actualSize} bytes.");
                }
                else if (actualDigest != entry.Sha256)
                {
                    errors.Add($"SHA-256 mismatch for '{validatedPath}': expected '{entry.Sha256.Value}', computed '{actualDigest.Value}'.");
                }
                else
                {
                    verifiedCount++;
                    totalBytes += actualSize;
                    digestVerifiedPaths.Add(validatedPath);
                }
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                errors.Add($"Failed reading backup artifact '{validatedPath}': {ex.Message}");
            }
        }

        if (!entryByPath.ContainsKey(MainDatabaseFileName))
        {
            errors.Add($"Backup manifest is missing required '{MainDatabaseFileName}' entry.");
        }

        bool hasStreamEntry = entryByPath.ContainsKey(StreamDatabaseFileName);
        if (manifest.IncludesStreamDb != hasStreamEntry)
        {
            errors.Add($"Manifest IncludesStreamDb={manifest.IncludesStreamDb} does not match presence of '{StreamDatabaseFileName}'.");
        }

        foreach (var tip in manifest.JournalTips)
        {
            // A tip names exactly the journal of its own thread and generation (R-REDATA L3): otherwise one journal's
            // artifact could stand in for another's tip.
            var expectedJournalPath = JournalRelativePath(tip.ThreadId, tip.Generation);
            if (!string.Equals(tip.RelativePath, expectedJournalPath, StringComparison.Ordinal))
            {
                errors.Add(
                    $"Journal tip for '{tip.ThreadId.Value}/{tip.Generation.Value}' points at '{tip.RelativePath}', expected '{expectedJournalPath}'.");
                continue;
            }

            if (!entryByPath.TryGetValue(tip.RelativePath, out var journalEntry))
            {
                errors.Add($"Journal tip '{tip.RelativePath}' has no corresponding manifest entry.");
                continue;
            }

            if (journalEntry.Kind != BackupArtifactKind.Journal)
            {
                errors.Add($"Journal tip '{tip.RelativePath}' references non-journal entry kind '{journalEntry.Kind}'.");
            }

            if (journalEntry.SizeBytes != tip.ByteEnd)
            {
                errors.Add($"Journal tip '{tip.RelativePath}' byteEnd ({tip.ByteEnd}) does not match artifact size ({journalEntry.SizeBytes}).");
            }
        }

        // Every journal the backed-up noe.db commits must be in the manifest with the same tip (RDUR-H3).
        if (digestVerifiedPaths.Contains(MainDatabaseFileName))
        {
            VerifyJournalTipsAgainstDatabase(
                BackupPathGuard.ResolveSafeChildPath(fullBackupDir, MainDatabaseFileName),
                manifest.JournalTips,
                errors);
        }

        // Walk the backup directory tree to detect unexpected extra files, symlinks, or forbidden key files.
        ScanBackupTreeForAnomalies(fullBackupDir, expectedPaths, errors, ct);

        return new BackupVerificationResult(
            IsValid: errors.Count == 0,
            Manifest: manifest,
            VerifiedFileCount: verifiedCount,
            TotalBytes: totalBytes,
            Errors: errors);
    }

    private static void VerifyJournalTipsAgainstDatabase(
        string backedUpMainDbPath,
        IReadOnlyList<BackupJournalTip> tips,
        List<string> errors)
    {
        Dictionary<(ThreadId ThreadId, JournalGeneration Generation), JournalReference> dbRefs;
        try
        {
            dbRefs = ReadJournalReferencesFromDatabase(backedUpMainDbPath);
        }
        catch (Exception ex) when (ex is SqliteException or InvalidOperationException or IOException)
        {
            errors.Add($"Failed to read journal_refs from backed-up '{MainDatabaseFileName}': {ex.Message}");
            return;
        }

        var tipByKey = new Dictionary<(ThreadId, JournalGeneration), BackupJournalTip>();
        foreach (var tip in tips)
        {
            if (!tipByKey.TryAdd((tip.ThreadId, tip.Generation), tip))
                errors.Add($"Duplicate journal tip for '{tip.ThreadId.Value}/{tip.Generation.Value}'.");
        }

        foreach (var (key, reference) in dbRefs
                     .OrderBy(static r => r.Key.ThreadId.Value, StringComparer.Ordinal)
                     .ThenBy(static r => r.Key.Generation.Value))
        {
            if (reference.ByteEnd <= 0)
                continue;

            if (!tipByKey.TryGetValue(key, out var tip))
            {
                errors.Add(
                    $"Backed-up '{MainDatabaseFileName}' commits journal '{key.ThreadId.Value}/{key.Generation.Value}' " +
                    $"(seq={reference.Seq}, byteEnd={reference.ByteEnd}) but the manifest has no journal tip for it.");
                continue;
            }

            if (tip.Seq != reference.Seq || tip.ByteEnd != reference.ByteEnd || tip.TipFrameSha256 != reference.Sha256)
            {
                errors.Add(
                    $"Journal tip '{tip.RelativePath}' (seq={tip.Seq}, byteEnd={tip.ByteEnd}, sha256={tip.TipFrameSha256.Value}) does not match " +
                    $"backed-up '{MainDatabaseFileName}' journal_refs (seq={reference.Seq}, byteEnd={reference.ByteEnd}, sha256={reference.Sha256.Value}).");
            }
        }
    }

    private static async ValueTask ExecuteInsideBarrierAsync(
        Func<Func<CancellationToken, ValueTask>, CancellationToken, ValueTask>? callerBarrier,
        MainSqliteWriterActor? mainWriter,
        StreamSqliteWriterActor? streamWriter,
        bool includeStreamDb,
        Func<SqliteConnection?, SqliteConnection?, CancellationToken, ValueTask> action,
        CancellationToken ct)
    {
        Func<CancellationToken, ValueTask> runWithWriters = innerCt =>
        {
            if (mainWriter is not null)
            {
                return mainWriter.RunWithBarrierAsync((mainConn, c1) =>
                {
                    if (includeStreamDb && streamWriter is not null)
                    {
                        return streamWriter.RunWithBarrierAsync(
                            (streamConn, c2) => action(mainConn, streamConn, c2),
                            c1);
                    }
                    return action(mainConn, null, c1);
                }, innerCt);
            }

            if (includeStreamDb && streamWriter is not null)
            {
                return streamWriter.RunWithBarrierAsync(
                    (streamConn, c1) => action(null, streamConn, c1),
                    innerCt);
            }

            return action(null, null, innerCt);
        };

        if (callerBarrier is not null)
        {
            await callerBarrier(runWithWriters, ct).ConfigureAwait(false);
        }
        else
        {
            await runWithWriters(ct).ConfigureAwait(false);
        }
    }

    private static async ValueTask BackupMainDatabaseAsync(
        string sourceDataDir,
        SqliteConnection? activeMainConnection,
        string stagedMainDbPath,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        if (activeMainConnection is not null)
        {
            BackupSqliteConnection(activeMainConnection, stagedMainDbPath);
            return;
        }

        var sourceDbPath = BackupPathGuard.ResolveSafeChildPath(sourceDataDir, MainDatabaseFileName);
        if (!File.Exists(sourceDbPath))
            throw new FileNotFoundException($"Main SQLite database '{MainDatabaseFileName}' was not found in '{sourceDataDir}'.", sourceDbPath);

        await using var sourceConnection = OpenUnpooledSqliteConnection(sourceDbPath, readOnly: true);
        await sourceConnection.OpenAsync(ct).ConfigureAwait(false);
        BackupSqliteConnection(sourceConnection, stagedMainDbPath);
    }

    private static async ValueTask<bool> BackupStreamDatabaseAsync(
        string sourceDataDir,
        SqliteConnection? activeStreamConnection,
        string stagedStreamDbPath,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        if (activeStreamConnection is not null)
        {
            BackupSqliteConnection(activeStreamConnection, stagedStreamDbPath);
            return true;
        }

        var sourceStreamDbPath = BackupPathGuard.ResolveSafeChildPath(sourceDataDir, StreamDatabaseFileName);
        if (!File.Exists(sourceStreamDbPath))
            return false;

        await using var sourceConnection = OpenUnpooledSqliteConnection(sourceStreamDbPath, readOnly: true);
        await sourceConnection.OpenAsync(ct).ConfigureAwait(false);
        BackupSqliteConnection(sourceConnection, stagedStreamDbPath);
        return true;
    }

    private static void BackupSqliteConnection(SqliteConnection sourceConnection, string destinationDbPath)
    {
        using var destinationConnection = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = destinationDbPath,
            Mode = SqliteOpenMode.ReadWriteCreate,
            Pooling = false,
            DefaultTimeout = 5
        }.ToString());

        destinationConnection.Open();
        sourceConnection.BackupDatabase(destinationConnection);

        // Normalize the backup copy to rollback-journal (DELETE) mode so it is a self-contained
        // single file without -wal/-shm sidecars when later opened read-only or inspected.
        using var normalizeCmd = destinationConnection.CreateCommand();
        normalizeCmd.CommandText = "PRAGMA journal_mode=DELETE;";
        normalizeCmd.ExecuteNonQuery();
    }

    private static SqliteConnection OpenUnpooledSqliteConnection(string dbPath, bool readOnly) =>
        new(new SqliteConnectionStringBuilder
        {
            DataSource = dbPath,
            Mode = readOnly ? SqliteOpenMode.ReadOnly : SqliteOpenMode.ReadWrite,
            Pooling = false,
            DefaultTimeout = 5
        }.ToString());

    private static async ValueTask CopyCommittedJournalsAsync(
        string sourceDataDir,
        string stagingDir,
        string stagedMainDbPath,
        IJournalReferenceStore? journalRefStore,
        List<BackupManifestEntry> entries,
        List<BackupJournalTip> journalTips,
        CancellationToken ct)
    {
        // Read the barrier-consistent journal_refs snapshot from the staged noe.db FIRST (RDUR-H3): every committed,
        // non-empty journal it references must be backed up, so a missing journals/ directory or journal file fails the
        // backup instead of silently producing one without journals. With SqliteJournalReferenceStore this snapshot is
        // also the source of the tips, which avoids re-entering MainSqliteWriterActor from inside its own barrier.
        var dbRefs = ReadJournalReferencesFromDatabase(stagedMainDbPath);
        bool useStagedDbRefs = journalRefStore is null || journalRefStore is SqliteJournalReferenceStore;
        var copiedKeys = new HashSet<(ThreadId, JournalGeneration)>();

        var journalsDir = Path.Combine(sourceDataDir, "journals");
        if (!Directory.Exists(journalsDir))
        {
            ThrowIfCommittedJournalsMissing(dbRefs, copiedKeys, journalsDir);
            return;
        }

        if (BackupPathGuard.IsLink(journalsDir))
            throw new BackupSecurityException($"Journals directory '{journalsDir}' is a symlink.", journalsDir);

        foreach (var threadDir in Directory.EnumerateDirectories(journalsDir).OrderBy(static p => p, StringComparer.Ordinal))
        {
            ct.ThrowIfCancellationRequested();
            if (BackupPathGuard.IsLink(threadDir))
                continue;

            var threadName = Path.GetFileName(threadDir);
            if (!ThreadId.TryParse(threadName, out var threadId))
                continue;

            foreach (var filePath in Directory.EnumerateFiles(threadDir, "*.jsonl").OrderBy(static p => p, StringComparer.Ordinal))
            {
                ct.ThrowIfCancellationRequested();
                if (BackupPathGuard.IsLink(filePath))
                    continue;

                var fileName = Path.GetFileName(filePath);
                BackupPathGuard.EnsureNotForbiddenPlaintextKey(fileName);

                var stem = Path.GetFileNameWithoutExtension(fileName);
                if (!JournalGeneration.TryParse(stem, out var generation) || generation.Value <= 0)
                    continue;

                JournalReference? committedRef;
                if (!useStagedDbRefs && journalRefStore is not null)
                {
                    committedRef = await journalRefStore.GetReferenceAsync(threadId, generation, ct).ConfigureAwait(false);
                }
                else
                {
                    committedRef = dbRefs.TryGetValue((threadId, generation), out var found)
                        ? found
                        : null;
                }

                if (committedRef is null || committedRef.ByteEnd <= 0)
                    continue;

                var relativePath = JournalRelativePath(threadId, generation);
                var destPath = BackupPathGuard.ResolveSafeChildPath(stagingDir, relativePath);
                BackupPathGuard.EnsurePrivateDirectory(stagingDir, Path.GetDirectoryName(destPath)!);

                // Strictly copy ONLY committed bytes [0..ByteEnd), excluding any concurrent/uncommitted tail.
                var (copiedSize, digest) = await BackupPathGuard.CopyFileBoundedAndHashAsync(
                    filePath,
                    destPath,
                    exactByteCount: committedRef.ByteEnd,
                    ct: ct).ConfigureAwait(false);

                entries.Add(new BackupManifestEntry(relativePath, BackupArtifactKind.Journal, copiedSize, digest));
                journalTips.Add(new BackupJournalTip(
                    threadId,
                    generation,
                    committedRef.Seq,
                    committedRef.ByteEnd,
                    committedRef.Sha256,
                    relativePath));
                copiedKeys.Add((threadId, generation));
            }
        }

        // Every journal committed in the staged noe.db must have been copied.
        ThrowIfCommittedJournalsMissing(dbRefs, copiedKeys, journalsDir);
    }

    private static void ThrowIfCommittedJournalsMissing(
        Dictionary<(ThreadId ThreadId, JournalGeneration Generation), JournalReference> dbRefs,
        HashSet<(ThreadId, JournalGeneration)> copiedKeys,
        string journalsDir)
    {
        foreach (var (key, reference) in dbRefs
                     .OrderBy(static r => r.Key.ThreadId.Value, StringComparer.Ordinal)
                     .ThenBy(static r => r.Key.Generation.Value))
        {
            if (reference.ByteEnd > 0 && !copiedKeys.Contains(key))
            {
                throw new FileNotFoundException(
                    $"Committed journal '{key.ThreadId.Value}/{key.Generation.Value}' (seq={reference.Seq}, byteEnd={reference.ByteEnd}) " +
                    $"recorded in noe.db journal_refs is missing from '{journalsDir}'; refusing to publish a backup without it.",
                    Path.Combine(journalsDir, key.ThreadId.Value, $"{key.Generation.Value}.jsonl"));
            }
        }
    }

    private static async ValueTask CopyAttachmentCasAsync(
        string sourceDataDir,
        string stagingDir,
        List<BackupManifestEntry> entries,
        CancellationToken ct)
    {
        var casRoot = Path.Combine(sourceDataDir, "attachments", "cas", "sha256");
        if (!Directory.Exists(casRoot))
            return;

        if (BackupPathGuard.IsLink(Path.Combine(sourceDataDir, "attachments")) ||
            BackupPathGuard.IsLink(Path.Combine(sourceDataDir, "attachments", "cas")) ||
            BackupPathGuard.IsLink(casRoot))
        {
            return;
        }

        foreach (var filePath in EnumerateRegularFilesSafe(casRoot, skipDirectoryNames: [".tmp"]))
        {
            ct.ThrowIfCancellationRequested();

            var relativePath = BackupPathGuard.NormalizeRelativePath(sourceDataDir, filePath);
            BackupPathGuard.EnsureNotForbiddenPlaintextKey(relativePath);

            var destPath = BackupPathGuard.ResolveSafeChildPath(stagingDir, relativePath);
            BackupPathGuard.EnsurePrivateDirectory(stagingDir, Path.GetDirectoryName(destPath)!);

            var (size, digest) = await BackupPathGuard.CopyFileBoundedAndHashAsync(
                filePath,
                destPath,
                exactByteCount: null,
                ct: ct).ConfigureAwait(false);

            entries.Add(new BackupManifestEntry(relativePath, BackupArtifactKind.AttachmentCas, size, digest));
        }
    }

    private static async ValueTask CopyUpstreamAuthoritativeStoresAsync(
        string sourceDataDir,
        string stagingDir,
        List<BackupManifestEntry> entries,
        CancellationToken ct)
    {
        var upstreamRoot = Path.Combine(sourceDataDir, "upstream");
        if (!Directory.Exists(upstreamRoot) || BackupPathGuard.IsLink(upstreamRoot))
            return;

        var copiedRelativePaths = new HashSet<string>(StringComparer.Ordinal);

        foreach (var storeName in UpstreamAuthoritativeStores)
        {
            ct.ThrowIfCancellationRequested();

            // Support directory layout: upstream/<StoreName>/...
            var storeDir = Path.Combine(upstreamRoot, storeName);
            if (Directory.Exists(storeDir) && !BackupPathGuard.IsLink(storeDir))
            {
                foreach (var filePath in EnumerateRegularFilesSafe(storeDir, skipDirectoryNames: []))
                {
                    ct.ThrowIfCancellationRequested();
                    await CopySingleArtifactAsync(
                        sourceDataDir,
                        stagingDir,
                        filePath,
                        BackupArtifactKind.UpstreamStore,
                        copiedRelativePaths,
                        entries,
                        ct).ConfigureAwait(false);
                }
            }

            // Support direct file layout: upstream/<StoreName> or upstream/<StoreName>.*
            foreach (var filePath in Directory.EnumerateFiles(upstreamRoot, "*", SearchOption.TopDirectoryOnly)
                         .OrderBy(static p => p, StringComparer.Ordinal))
            {
                ct.ThrowIfCancellationRequested();
                if (BackupPathGuard.IsLink(filePath))
                    continue;

                var fileName = Path.GetFileName(filePath);
                if (!string.Equals(fileName, storeName, StringComparison.Ordinal) &&
                    !fileName.StartsWith(storeName + ".", StringComparison.Ordinal))
                {
                    continue;
                }

                await CopySingleArtifactAsync(
                    sourceDataDir,
                    stagingDir,
                    filePath,
                    BackupArtifactKind.UpstreamStore,
                    copiedRelativePaths,
                    entries,
                    ct).ConfigureAwait(false);
            }
        }
    }

    private static async ValueTask CopyGitBundlesAsync(
        string sourceDataDir,
        string stagingDir,
        string generationId,
        IBackupGitBundleExporter? exporter,
        List<BackupManifestEntry> entries,
        CancellationToken ct)
    {
        var copiedRelativePaths = new HashSet<string>(StringComparer.Ordinal);
        var stagingGitDir = Path.Combine(stagingDir, "git");

        if (exporter is not null)
        {
            BackupPathGuard.EnsurePrivateDirectory(stagingDir, stagingGitDir);
            var exported = await exporter.ExportBundlesAsync(
                new BackupGitBundleExportContext(sourceDataDir, stagingGitDir, generationId),
                ct).ConfigureAwait(false);

            foreach (var artifact in exported)
            {
                ct.ThrowIfCancellationRequested();
                ArgumentNullException.ThrowIfNull(artifact);

                var normalizedName = BackupPathGuard.ValidateManifestRelativePath(artifact.RelativeName.Replace('\\', '/'));
                var relativePath = $"git/{normalizedName}";
                BackupPathGuard.EnsureNotForbiddenPlaintextKey(relativePath);

                if (!copiedRelativePaths.Add(relativePath))
                    continue;

                var sourcePath = Path.GetFullPath(artifact.SourceFilePath);
                BackupPathGuard.RejectLink(sourcePath);
                if (!File.Exists(sourcePath))
                    throw new FileNotFoundException($"Exported Git bundle '{sourcePath}' does not exist.", sourcePath);

                var destPath = BackupPathGuard.ResolveSafeChildPath(stagingDir, relativePath);
                BackupPathGuard.EnsurePrivateDirectory(stagingDir, Path.GetDirectoryName(destPath)!);

                (long size, Sha256Digest digest) result;
                if (string.Equals(sourcePath, destPath, StringComparison.Ordinal))
                {
                    result = await BackupPathGuard.ComputeFileDigestAsync(destPath, ct: ct).ConfigureAwait(false);
                }
                else
                {
                    result = await BackupPathGuard.CopyFileBoundedAndHashAsync(
                        sourcePath,
                        destPath,
                        exactByteCount: null,
                        ct: ct).ConfigureAwait(false);
                }

                entries.Add(new BackupManifestEntry(relativePath, BackupArtifactKind.GitBundle, result.size, result.digest));
            }
        }

        var sourceGitDir = Path.Combine(sourceDataDir, "git");
        if (Directory.Exists(sourceGitDir) && !BackupPathGuard.IsLink(sourceGitDir))
        {
            foreach (var filePath in EnumerateRegularFilesSafe(sourceGitDir, skipDirectoryNames: []))
            {
                ct.ThrowIfCancellationRequested();
                await CopySingleArtifactAsync(
                    sourceDataDir,
                    stagingDir,
                    filePath,
                    BackupArtifactKind.GitBundle,
                    copiedRelativePaths,
                    entries,
                    ct).ConfigureAwait(false);
            }
        }

        // Clean up empty staging git directory if exporter returned nothing and source git dir was absent.
        if (Directory.Exists(stagingGitDir) && !Directory.EnumerateFileSystemEntries(stagingGitDir).Any())
        {
            Directory.Delete(stagingGitDir);
        }
    }

    private static void ScanTopLevelForForbiddenPlaintextKeys(string sourceDataDir, CancellationToken ct)
    {
        foreach (var filePath in Directory.EnumerateFiles(sourceDataDir, "*", SearchOption.TopDirectoryOnly))
        {
            ct.ThrowIfCancellationRequested();
            if (BackupPathGuard.IsLink(filePath))
                continue;

            BackupPathGuard.EnsureNotForbiddenPlaintextKey(Path.GetFileName(filePath));
        }
    }

    private static async ValueTask CopyWrappedVaultMetadataAsync(
        string sourceDataDir,
        string stagingDir,
        List<BackupManifestEntry> entries,
        CancellationToken ct)
    {
        var vaultDir = Path.Combine(sourceDataDir, "vault");
        if (!Directory.Exists(vaultDir))
            return;

        if (BackupPathGuard.IsLink(vaultDir))
            throw new BackupSecurityException($"Vault directory '{vaultDir}' is a symlink.", vaultDir);

        // Fail-closed scan: refuse the entire backup if any plaintext master key material exists in vault/.
        var vaultFiles = new List<string>();
        CollectVaultFilesStrict(vaultDir, vaultFiles, ct);

        foreach (var filePath in vaultFiles)
        {
            var relativePath = BackupPathGuard.NormalizeRelativePath(sourceDataDir, filePath);
            BackupPathGuard.EnsureNotForbiddenPlaintextKey(relativePath);
        }

        var copiedRelativePaths = new HashSet<string>(StringComparer.Ordinal);
        foreach (var filePath in vaultFiles.OrderBy(static p => p, StringComparer.Ordinal))
        {
            ct.ThrowIfCancellationRequested();
            var fileName = Path.GetFileName(filePath);
            if (!IsAllowedWrappedVaultMetadataFile(fileName))
                continue;

            await CopySingleArtifactAsync(
                sourceDataDir,
                stagingDir,
                filePath,
                BackupArtifactKind.VaultMetadata,
                copiedRelativePaths,
                entries,
                ct).ConfigureAwait(false);
        }
    }

    private static bool IsAllowedWrappedVaultMetadataFile(string fileName)
    {
        var lower = fileName.ToLowerInvariant();
        return string.Equals(lower, "keys.wrapped.json", StringComparison.Ordinal) ||
               lower.EndsWith(".wrapped.json", StringComparison.Ordinal) ||
               lower.EndsWith(".wrapped", StringComparison.Ordinal);
    }

    private static void CollectVaultFilesStrict(string directory, List<string> results, CancellationToken ct)
    {
        foreach (var entry in Directory.EnumerateFileSystemEntries(directory).OrderBy(static p => p, StringComparer.Ordinal))
        {
            ct.ThrowIfCancellationRequested();
            BackupPathGuard.RejectLink(entry);

            if (Directory.Exists(entry))
            {
                CollectVaultFilesStrict(entry, results, ct);
            }
            else if (File.Exists(entry))
            {
                results.Add(entry);
            }
        }
    }

    private static async ValueTask CopySingleArtifactAsync(
        string sourceDataDir,
        string stagingDir,
        string sourceFilePath,
        BackupArtifactKind kind,
        HashSet<string> copiedRelativePaths,
        List<BackupManifestEntry> entries,
        CancellationToken ct)
    {
        var relativePath = BackupPathGuard.NormalizeRelativePath(sourceDataDir, sourceFilePath);
        BackupPathGuard.EnsureNotForbiddenPlaintextKey(relativePath);

        if (!copiedRelativePaths.Add(relativePath))
            return;

        var destPath = BackupPathGuard.ResolveSafeChildPath(stagingDir, relativePath);
        BackupPathGuard.EnsurePrivateDirectory(stagingDir, Path.GetDirectoryName(destPath)!);

        var (size, digest) = await BackupPathGuard.CopyFileBoundedAndHashAsync(
            sourceFilePath,
            destPath,
            exactByteCount: null,
            ct: ct).ConfigureAwait(false);

        entries.Add(new BackupManifestEntry(relativePath, kind, size, digest));
    }

    private static IEnumerable<string> EnumerateRegularFilesSafe(string rootDirectory, string[] skipDirectoryNames)
    {
        var stack = new Stack<string>();
        stack.Push(rootDirectory);

        while (stack.Count > 0)
        {
            var current = stack.Pop();
            if (BackupPathGuard.IsLink(current))
                continue;

            foreach (var subDir in Directory.EnumerateDirectories(current).OrderByDescending(static p => p, StringComparer.Ordinal))
            {
                if (BackupPathGuard.IsLink(subDir))
                    continue;

                var dirName = Path.GetFileName(subDir);
                if (skipDirectoryNames.Contains(dirName, StringComparer.Ordinal))
                    continue;

                stack.Push(subDir);
            }

            foreach (var file in Directory.EnumerateFiles(current).OrderBy(static p => p, StringComparer.Ordinal))
            {
                if (BackupPathGuard.IsLink(file))
                    continue;

                yield return file;
            }
        }
    }

    private static void ScanBackupTreeForAnomalies(
        string fullBackupDir,
        HashSet<string> expectedPaths,
        List<string> errors,
        CancellationToken ct)
    {
        var stack = new Stack<string>();
        stack.Push(fullBackupDir);

        while (stack.Count > 0)
        {
            ct.ThrowIfCancellationRequested();
            var current = stack.Pop();

            foreach (var entry in Directory.EnumerateFileSystemEntries(current).OrderBy(static p => p, StringComparer.Ordinal))
            {
                ct.ThrowIfCancellationRequested();

                if (BackupPathGuard.IsLink(entry))
                {
                    errors.Add($"Backup contains forbidden symlink or reparse point at '{entry}'.");
                    continue;
                }

                if (Directory.Exists(entry))
                {
                    stack.Push(entry);
                    continue;
                }

                string rel;
                try
                {
                    rel = BackupPathGuard.NormalizeRelativePath(fullBackupDir, entry);
                }
                catch (BackupSecurityException ex)
                {
                    errors.Add($"Unexpected unsafe path in backup directory: {ex.Message}");
                    continue;
                }

                if (string.Equals(rel, BackupManifest.ManifestFileName, StringComparison.Ordinal))
                    continue;

                if (BackupPathGuard.IsForbiddenPlaintextKeyPath(rel))
                {
                    errors.Add($"Backup contains forbidden plaintext vault key file '{rel}'.");
                }

                if (!expectedPaths.Contains(rel))
                {
                    errors.Add($"Backup contains unexpected file not listed in manifest: '{rel}'.");
                }
            }
        }
    }

    private static Dictionary<(ThreadId ThreadId, JournalGeneration Generation), JournalReference> ReadJournalReferencesFromDatabase(string dbPath)
    {
        var result = new Dictionary<(ThreadId, JournalGeneration), JournalReference>();
        using var conn = OpenUnpooledSqliteConnection(dbPath, readOnly: true);
        conn.Open();

        if (!TableExists(conn, "journal_refs"))
            return result;

        // The migrated journal_refs (InitialCreate) holds one row per committed frame, PK (thread_id, generation, seq),
        // with the chain digest in frame_sha256. A pre-migration standalone table (PK (thread_id, generation), column
        // sha256) is refused rather than guessed at.
        var columns = GetTableColumns(conn, "journal_refs");
        if (!columns.Contains("frame_sha256"))
        {
            throw new BackupVerificationException(
                $"'{dbPath}' has a legacy journal_refs table without a frame_sha256 column " +
                $"(columns: {string.Join(", ", columns.Order(StringComparer.Ordinal))}). " +
                $"Open noe.db through NoeDbInitializer (schema v{NoeSchemaMetadata.CurrentSchemaVersion}) before backing it up.");
        }

        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT thread_id, generation, seq, byte_end, frame_sha256
            FROM journal_refs
            ORDER BY thread_id, generation, seq DESC;
            """;

        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            // A malformed row is refused, never skipped (R-REDATA L2): skipping the newest row of a journal would make an
            // older seq look like its committed tip, so the backup (or its verification) would silently fall back to it.
            if (reader.IsDBNull(0) || reader.IsDBNull(1) || reader.IsDBNull(2) || reader.IsDBNull(3) || reader.IsDBNull(4))
                throw MalformedJournalRef(dbPath, "a NULL column");

            var rawThreadId = reader.GetValue(0) as string;
            var rawGen = reader.GetInt64(1);
            var seq = reader.GetInt64(2);
            var byteEnd = reader.GetInt64(3);
            var rawSha = reader.GetValue(4) as string;

            if (!ThreadId.TryParse(rawThreadId, out var threadId))
                throw MalformedJournalRef(dbPath, $"invalid thread_id '{rawThreadId}'");
            if (rawGen <= 0)
                throw MalformedJournalRef(dbPath, $"invalid generation {rawGen} for thread '{rawThreadId}'");
            if (byteEnd < 0)
                throw MalformedJournalRef(dbPath, $"negative byte_end {byteEnd} for '{rawThreadId}/{rawGen}' seq {seq}");
            if (!Sha256Digest.TryParse(rawSha, out var sha))
                throw MalformedJournalRef(dbPath, $"invalid frame_sha256 for '{rawThreadId}/{rawGen}' seq {seq}");

            var gen = new JournalGeneration(rawGen);
            var key = (threadId, gen);
            // Rows are ordered by seq DESC, so first row per (threadId, gen) is the tip.
            result.TryAdd(key, new JournalReference(threadId, gen, seq, byteEnd, sha));
        }

        return result;
    }

    /// <summary>Manifest path of a backed-up journal: <c>journals/&lt;threadId&gt;/&lt;generation&gt;.jsonl</c>.</summary>
    internal static string JournalRelativePath(ThreadId threadId, JournalGeneration generation) =>
        string.Create(System.Globalization.CultureInfo.InvariantCulture, $"journals/{threadId.Value}/{generation.Value}.jsonl");

    private static BackupVerificationException MalformedJournalRef(string dbPath, string problem) =>
        new($"'{dbPath}' has a malformed journal_refs row ({problem}); refusing to derive a journal tip from it.");

    /// <summary>Key <c>ModeAStore</c> persists the local peer under in the key/value <c>authority_local_state</c>.</summary>
    internal const string LocalPeerIdKey = "local_peer_id";

    /// <summary>
    /// Key <see cref="RestoreService"/> persists a restored node's incarnation under in <c>authority_local_state</c>
    /// (<c>ModeAStore</c> leaves it to restore). It is the only incarnation <c>noe.db</c> holds for the local node.
    /// </summary>
    internal const string PeerIncarnationKey = "peer_incarnation";

    /// <summary>
    /// Refuses an injected live writer whose database is not <c>&lt;SourceDataDir&gt;/noe.db</c> (or, when the stream database
    /// is backed up, <c>&lt;SourceDataDir&gt;/noe-stream.db</c>): the barrier snapshots the writer's database while every
    /// filesystem artifact comes from <c>SourceDataDir</c>, so a mismatch would mix two nodes in one backup (RDUR-M1).
    /// Paths are compared canonically, with every symlink resolved.
    /// </summary>
    private static void EnsureWritersMatchSourceDataDir(
        string sourceDataDir,
        MainSqliteWriterActor? mainWriter,
        StreamSqliteWriterActor? streamWriter)
    {
        if (mainWriter is not null)
            EnsureWriterOwnsSourceDatabase(sourceDataDir, MainDatabaseFileName, mainWriter.DatabasePath, nameof(BackupCreateRequest.MainWriter));
        if (streamWriter is not null)
            EnsureWriterOwnsSourceDatabase(sourceDataDir, StreamDatabaseFileName, streamWriter.DatabasePath, nameof(BackupCreateRequest.StreamWriter));
    }

    private static void EnsureWriterOwnsSourceDatabase(string sourceDataDir, string fileName, string writerDatabasePath, string writerName)
    {
        // ResolveSafeChildPath refuses a symlinked <SourceDataDir>/<fileName>, as the writer-less backup path does.
        var expected = BackupPathGuard.ResolveCanonicalPath(BackupPathGuard.ResolveSafeChildPath(sourceDataDir, fileName));
        var actual = BackupPathGuard.ResolveCanonicalPath(writerDatabasePath);
        if (!BackupPathGuard.IsSamePath(actual, expected))
        {
            throw new BackupSecurityException(
                $"Refusing to back up '{sourceDataDir}': the injected {writerName} writes '{writerDatabasePath}' (resolved '{actual}'), " +
                $"not '{fileName}' in the source data directory (resolved '{expected}'). A backup must not combine one node's " +
                "database with another directory's journals and attachments.",
                writerDatabasePath);
        }
    }

    /// <summary>Rejects a caller-supplied source identity that is present but empty or malformed (e.g. <c>default</c>).</summary>
    private static void ValidateExplicitSourceIdentity(BackupCreateRequest request)
    {
        if (request.SourcePeerId is { } peerId && !PeerId.TryParse(peerId.Value, out _))
        {
            throw new ArgumentException(
                $"{nameof(BackupCreateRequest.SourcePeerId)} must be a non-empty peer identifier when supplied.",
                nameof(request));
        }

        if (request.SourceIncarnation is { } incarnation && !PeerIncarnationId.TryParse(incarnation.Value, out _))
        {
            throw new ArgumentException(
                $"{nameof(BackupCreateRequest.SourceIncarnation)} must be a 16-hex-character peer incarnation when supplied.",
                nameof(request));
        }
    }

    /// <summary>
    /// Source provenance for the manifest (RDUR-M2): a caller-supplied identifier wins, otherwise the identity persisted in
    /// the barrier-consistent <c>noe.db</c> snapshot (<c>authority_local_state</c> keys <c>local_peer_id</c> and
    /// <c>peer_incarnation</c>). An explicit peer ID that contradicts the persisted one is refused, and an identifier that
    /// is neither persisted nor supplied fails the backup: provenance is never invented.
    /// </summary>
    private static (PeerId PeerId, PeerIncarnationId Incarnation) ResolveSourceIdentity(
        BackupCreateRequest request,
        string stagedMainDbPath)
    {
        var persisted = ReadPersistedSourceIdentity(stagedMainDbPath);

        if (request.SourcePeerId is { } explicitPeer && persisted.PeerId is { } persistedPeer && explicitPeer != persistedPeer)
        {
            throw new BackupVerificationException(
                $"{nameof(BackupCreateRequest.SourcePeerId)} '{explicitPeer.Value}' contradicts the local peer '{persistedPeer.Value}' " +
                $"persisted in '{MainDatabaseFileName}' ({persisted.PeerSource}); refusing to record wrong backup provenance.");
        }

        var peerId = request.SourcePeerId ?? persisted.PeerId;
        var incarnation = request.SourceIncarnation ?? persisted.Incarnation;

        var missing = new List<string>(2);
        if (peerId is null)
            missing.Add($"source peer ID ({persisted.PeerSource}; supply {nameof(BackupCreateRequest.SourcePeerId)})");
        if (incarnation is null)
            missing.Add($"source incarnation ({persisted.IncarnationSource}; supply {nameof(BackupCreateRequest.SourceIncarnation)})");

        if (missing.Count > 0)
        {
            throw new BackupVerificationException(
                $"Cannot establish backup provenance from '{MainDatabaseFileName}': missing {string.Join(" and ", missing)}. " +
                "Refusing to generate random source identifiers.");
        }

        return (peerId!.Value, incarnation!.Value);
    }

    private readonly record struct PersistedSourceIdentity(
        PeerId? PeerId,
        PeerIncarnationId? Incarnation,
        string PeerSource,
        string IncarnationSource);

    private static PersistedSourceIdentity ReadPersistedSourceIdentity(string dbPath)
    {
        using var conn = OpenUnpooledSqliteConnection(dbPath, readOnly: true);
        conn.Open();

        if (!TableExists(conn, "authority_local_state"))
        {
            const string absent = "noe.db has no authority_local_state table";
            return new PersistedSourceIdentity(null, null, absent, absent);
        }

        var columns = GetTableColumns(conn, "authority_local_state");
        (string? Raw, string Where) peer;
        (string? Raw, string Where) incarnation;
        if (columns.Contains("key") && columns.Contains("value"))
        {
            // ModeAAuthoritySchemaSql / schema v2 key/value layout.
            peer = (ReadAuthorityStateKey(conn, LocalPeerIdKey), $"authority_local_state key '{LocalPeerIdKey}'");
            incarnation = (ReadAuthorityStateKey(conn, PeerIncarnationKey), $"authority_local_state key '{PeerIncarnationKey}'");
        }
        else
        {
            // Legacy single-row column layout that RestoreService also quarantines (peer_id / peer_incarnation columns).
            peer = ReadAuthorityStateColumn(conn, columns, LocalPeerIdKey, "peer_id");
            incarnation = ReadAuthorityStateColumn(conn, columns, PeerIncarnationKey, "incarnation");
        }

        PeerId? peerId = PeerId.TryParse(peer.Raw, out var parsedPeer) ? parsedPeer : null;
        PeerIncarnationId? incarnationId = PeerIncarnationId.TryParse(incarnation.Raw, out var parsedIncarnation) ? parsedIncarnation : null;
        return new PersistedSourceIdentity(
            peerId,
            incarnationId,
            Describe(peer.Raw, peer.Where),
            Describe(incarnation.Raw, incarnation.Where));

        static string Describe(string? raw, string where) =>
            raw is null ? $"{where} is missing" : $"{where} holds '{raw}'";
    }

    private static string? ReadAuthorityStateKey(SqliteConnection conn, string key)
    {
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT value FROM authority_local_state WHERE key = $key LIMIT 1;";
        cmd.Parameters.AddWithValue("$key", key);
        return cmd.ExecuteScalar() is { } value and not DBNull ? Convert.ToString(value, System.Globalization.CultureInfo.InvariantCulture) : null;
    }

    private static (string? Raw, string Where) ReadAuthorityStateColumn(
        SqliteConnection conn,
        HashSet<string> columns,
        string preferredColumn,
        string legacyColumn)
    {
        var column = columns.Contains(preferredColumn) ? preferredColumn : columns.Contains(legacyColumn) ? legacyColumn : null;
        if (column is null)
            return (null, $"authority_local_state column '{preferredColumn}'/'{legacyColumn}'");

        var where = $"authority_local_state column '{column}'";
        using var cmd = conn.CreateCommand();
        cmd.CommandText = $"SELECT \"{column}\" FROM authority_local_state LIMIT 2;";
        using var reader = cmd.ExecuteReader();
        if (!reader.Read())
            return (null, where);

        string? raw = reader.IsDBNull(0) ? null : Convert.ToString(reader.GetValue(0), System.Globalization.CultureInfo.InvariantCulture);
        // More than one row is ambiguous: no single local identity can be read from it.
        return reader.Read() ? (null, where + " (ambiguous: more than one row)") : (raw, where);
    }

    internal static bool TableExists(SqliteConnection conn, string tableName)
    {
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = $name LIMIT 1;";
        cmd.Parameters.AddWithValue("$name", tableName);
        return cmd.ExecuteScalar() is not null;
    }

    internal static HashSet<string> GetTableColumns(SqliteConnection conn, string tableName)
    {
        var cols = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        using var cmd = conn.CreateCommand();
        cmd.CommandText = $"PRAGMA table_info({tableName});";
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            cols.Add(reader.GetString(1));
        }

        return cols;
    }

    private static void TryDeleteDirectory(string path)
    {
        try
        {
            if (Directory.Exists(path))
                Directory.Delete(path, recursive: true);
        }
        catch (IOException)
        {
            // Best-effort cleanup of failed staging directory.
        }
        catch (UnauthorizedAccessException)
        {
            // Best-effort cleanup of failed staging directory.
        }
    }
}
