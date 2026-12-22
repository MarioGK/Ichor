using System.Text;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Noe.Data.Internal;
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

    /// <summary>Key <c>ModeAStore</c> persists the local peer under in the key/value <c>authority_local_state</c>.</summary>
    internal const string LocalPeerIdKey = BackupProvenanceReader.LocalPeerIdKey;

    /// <summary>
    /// Key <see cref="RestoreService"/> persists a restored node's incarnation under in <c>authority_local_state</c>
    /// (<c>ModeAStore</c> leaves it to restore). It is the only incarnation <c>noe.db</c> holds for the local node.
    /// </summary>
    internal const string PeerIncarnationKey = BackupProvenanceReader.PeerIncarnationKey;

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
        BackupProvenanceReader.ValidateExplicitSourceIdentity(request);
        EnsureWritersMatchSourceDataDir(sourceDataDir, mainWriter, request.IncludeStreamDb ? streamWriter : null);

        StorageFileSystem.CreatePrivateDirectory(destinationDir);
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
            StorageFileSystem.CreatePrivateDirectory(stagingDir);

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
                    await BackupArtifactCopier.BackupMainDatabaseAsync(sourceDataDir, mainConn, stagedMainDbPath, innerCt).ConfigureAwait(false);
                    var (mainSize, mainDigest) = await BackupPathGuard.ComputeFileDigestAsync(stagedMainDbPath, ct: innerCt).ConfigureAwait(false);
                    entries.Add(new BackupManifestEntry(MainDatabaseFileName, BackupArtifactKind.MainDatabase, mainSize, mainDigest));

                    // Source provenance comes from the barrier-consistent snapshot or the caller, never from a random ID (RDUR-M2).
                    var (sourcePeerId, sourceIncarnation) = BackupProvenanceReader.ResolveSourceIdentity(request, stagedMainDbPath);

                    bool includesStreamDb = false;
                    if (request.IncludeStreamDb)
                    {
                        var stagedStreamDbPath = BackupPathGuard.ResolveSafeChildPath(stagingDir, StreamDatabaseFileName);
                        includesStreamDb = await BackupArtifactCopier.BackupStreamDatabaseAsync(sourceDataDir, streamConn, stagedStreamDbPath, innerCt).ConfigureAwait(false);
                        if (includesStreamDb)
                        {
                            var (streamSize, streamDigest) = await BackupPathGuard.ComputeFileDigestAsync(stagedStreamDbPath, ct: innerCt).ConfigureAwait(false);
                            entries.Add(new BackupManifestEntry(StreamDatabaseFileName, BackupArtifactKind.StreamDatabase, streamSize, streamDigest));
                        }
                    }

                    // Step 3: Snapshot committed journal byteEnds and copy strictly up to byteEnd.
                    await BackupArtifactCopier.CopyCommittedJournalsAsync(
                        sourceDataDir,
                        stagingDir,
                        stagedMainDbPath,
                        journalRefStore,
                        entries,
                        journalTips,
                        innerCt).ConfigureAwait(false);

                    // Step 4: Copy immutable attachment CAS blobs (skipping symlinks, traversal, and .tmp).
                    await BackupArtifactCopier.CopyAttachmentCasAsync(sourceDataDir, stagingDir, entries, innerCt).ConfigureAwait(false);

                    // Step 5: Copy optional upstream authoritative stores (§5.10).
                    await BackupArtifactCopier.CopyUpstreamAuthoritativeStoresAsync(sourceDataDir, stagingDir, entries, innerCt).ConfigureAwait(false);

                    // Step 6: Include optional Git bundles (refs/noe/* & evacuation bundles).
                    await BackupArtifactCopier.CopyGitBundlesAsync(sourceDataDir, stagingDir, generationId, gitExporter, entries, innerCt).ConfigureAwait(false);

                    // Step 6b: The project files as the servers last sent them.
                    await BackupArtifactCopier.CopyProjectCopiesAsync(sourceDataDir, stagingDir, entries, innerCt).ConfigureAwait(false);

                    // Step 7: Include wrapped vault key metadata — forbid/refuse plaintext master keys.
                    BackupArtifactCopier.ScanTopLevelForForbiddenPlaintextKeys(sourceDataDir, innerCt);
                    await BackupArtifactCopier.CopyWrappedVaultMetadataAsync(sourceDataDir, stagingDir, entries, innerCt).ConfigureAwait(false);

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
                    await StorageFileSystem.WriteAllBytesDurableAsync(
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
            // then neither lose a published backup nor publish an incomplete one.
            StorageFileSystem.FlushDirectoryTree(stagingDir);
            Directory.Move(stagingDir, finalDir);
            StorageFileSystem.FlushDirectory(finalDir);
            StorageFileSystem.FlushDirectory(destinationDir);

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
            StorageFileSystem.TryDeleteDirectory(stagingDir);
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
    public ValueTask<BackupVerificationResult> VerifyBackupAsync(
        string backupDir,
        CancellationToken ct = default) =>
        BackupVerifier.VerifyAsync(backupDir, ct);

    /// <summary>Manifest path of a backed-up journal: <c>journals/&lt;threadId&gt;/&lt;generation&gt;.jsonl</c>.</summary>
    internal static string JournalRelativePath(ThreadId threadId, JournalGeneration generation) =>
        BackupProvenanceReader.JournalRelativePath(threadId, generation);

    internal static bool TableExists(SqliteConnection conn, string tableName) =>
        SqliteMaintenanceHelpers.TableExists(conn, tableName);

    internal static HashSet<string> GetTableColumns(SqliteConnection conn, string tableName) =>
        SqliteMaintenanceHelpers.GetTableColumns(conn, tableName);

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
}
