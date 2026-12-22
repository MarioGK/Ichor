using System.Text.Json;
using Microsoft.Data.Sqlite;
using Noe.Data.Internal;
using Noe.Data.Journals;
using Noe.Primitives;

namespace Noe.Data.Backup;

/// <summary>
/// Copies barrier-consistent SQLite databases, committed journal prefixes, attachment CAS blobs,
/// upstream authoritative stores, Git bundles, and wrapped vault metadata into a backup staging directory.
/// </summary>
internal static class BackupArtifactCopier
{
    public static async ValueTask BackupMainDatabaseAsync(
        string sourceDataDir,
        SqliteConnection? activeMainConnection,
        string stagedMainDbPath,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        if (activeMainConnection is not null)
        {
            SqliteMaintenanceHelpers.BackupOnlineToFile(activeMainConnection, stagedMainDbPath);
            return;
        }

        var sourceDbPath = BackupPathGuard.ResolveSafeChildPath(sourceDataDir, BackupService.MainDatabaseFileName);
        if (!File.Exists(sourceDbPath))
            throw new FileNotFoundException($"Main SQLite database '{BackupService.MainDatabaseFileName}' was not found in '{sourceDataDir}'.", sourceDbPath);

        await using var sourceConnection = await SqliteMaintenanceHelpers.OpenUnpooledAsync(
            sourceDbPath,
            SqliteOpenMode.ReadOnly,
            ct).ConfigureAwait(false);
        SqliteMaintenanceHelpers.BackupOnlineToFile(sourceConnection, stagedMainDbPath);
    }

    public static async ValueTask<bool> BackupStreamDatabaseAsync(
        string sourceDataDir,
        SqliteConnection? activeStreamConnection,
        string stagedStreamDbPath,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        if (activeStreamConnection is not null)
        {
            SqliteMaintenanceHelpers.BackupOnlineToFile(activeStreamConnection, stagedStreamDbPath);
            return true;
        }

        var sourceStreamDbPath = BackupPathGuard.ResolveSafeChildPath(sourceDataDir, BackupService.StreamDatabaseFileName);
        if (!File.Exists(sourceStreamDbPath))
            return false;

        await using var sourceConnection = await SqliteMaintenanceHelpers.OpenUnpooledAsync(
            sourceStreamDbPath,
            SqliteOpenMode.ReadOnly,
            ct).ConfigureAwait(false);
        SqliteMaintenanceHelpers.BackupOnlineToFile(sourceConnection, stagedStreamDbPath);
        return true;
    }

    public static async ValueTask CopyCommittedJournalsAsync(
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
        var dbRefs = BackupProvenanceReader.ReadJournalReferencesFromDatabase(stagedMainDbPath);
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

                var relativePath = BackupProvenanceReader.JournalRelativePath(threadId, generation);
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

    public static async ValueTask CopyAttachmentCasAsync(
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

    public static async ValueTask CopyUpstreamAuthoritativeStoresAsync(
        string sourceDataDir,
        string stagingDir,
        List<BackupManifestEntry> entries,
        CancellationToken ct)
    {
        var upstreamRoot = Path.Combine(sourceDataDir, "upstream");
        if (!Directory.Exists(upstreamRoot) || BackupPathGuard.IsLink(upstreamRoot))
            return;

        var copiedRelativePaths = new HashSet<string>(StringComparer.Ordinal);

        foreach (var storeName in BackupService.UpstreamAuthoritativeStores)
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

    public static async ValueTask CopyGitBundlesAsync(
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

    /// <summary>
    /// Copies <c>project-copies</c>. Servers may send changes meanwhile: a pack never changes, but a note can stop using one,
    /// and it is deleted then. So the packs of a note are copied first, and the note is read again when one is missing.
    /// </summary>
    public static async ValueTask CopyProjectCopiesAsync(
        string sourceDataDir,
        string stagingDir,
        List<BackupManifestEntry> entries,
        CancellationToken ct)
    {
        var root = Path.Combine(sourceDataDir, "project-copies");
        if (!Directory.Exists(root) || BackupPathGuard.IsLink(root))
            return;

        var copied = new HashSet<string>(StringComparer.Ordinal);
        foreach (var folder in Directory.EnumerateDirectories(root).OrderBy(static p => p, StringComparer.Ordinal))
        {
            var notePath = Path.Combine(folder, "copy.json");
            if (BackupPathGuard.IsLink(folder) || !File.Exists(notePath))
                continue;

            for (var attempt = 1; ; attempt++)
            {
                var note = await File.ReadAllBytesAsync(notePath, ct).ConfigureAwait(false);
                try
                {
                    using var parsed = JsonDocument.Parse(note);
                    foreach (var repository in parsed.RootElement.GetProperty("repositories").EnumerateObject())
                        foreach (var pack in repository.Value.GetProperty("packs").EnumerateArray())
                            await CopySingleArtifactAsync(sourceDataDir, stagingDir, Path.Combine(folder, pack.GetString() + ".pack"),
                                BackupArtifactKind.ProjectCopy, copied, entries, ct).ConfigureAwait(false);
                }
                catch (FileNotFoundException) when (attempt < 5)
                {
                    copied.IntersectWith(entries.Select(static e => e.RelativePath));
                    continue;
                }

                var relativePath = BackupPathGuard.NormalizeRelativePath(sourceDataDir, notePath);
                var staged = BackupPathGuard.ResolveSafeChildPath(stagingDir, relativePath);
                BackupPathGuard.EnsurePrivateDirectory(stagingDir, Path.GetDirectoryName(staged)!);
                await File.WriteAllBytesAsync(staged, note, ct).ConfigureAwait(false);
                var (size, digest) = await BackupPathGuard.ComputeFileDigestAsync(staged, ct: ct).ConfigureAwait(false);
                entries.Add(new BackupManifestEntry(relativePath, BackupArtifactKind.ProjectCopy, size, digest));
                break;
            }
        }
    }

    public static void ScanTopLevelForForbiddenPlaintextKeys(string sourceDataDir, CancellationToken ct)
    {
        foreach (var filePath in Directory.EnumerateFiles(sourceDataDir, "*", SearchOption.TopDirectoryOnly))
        {
            ct.ThrowIfCancellationRequested();
            if (BackupPathGuard.IsLink(filePath))
                continue;

            BackupPathGuard.EnsureNotForbiddenPlaintextKey(Path.GetFileName(filePath));
        }
    }

    public static async ValueTask CopyWrappedVaultMetadataAsync(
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
}
