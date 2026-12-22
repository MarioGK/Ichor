using System.Text.Json;
using Microsoft.Data.Sqlite;
using Noe.Data.Journals;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Data.Backup;

/// <summary>
/// Cryptographically verifies a backup generation: manifest digest, artifact sizes and SHA-256 digests,
/// cross-checking of manifest journal tips against <c>noe.db</c> <c>journal_refs</c>, forbidden key rejection,
/// symlink/traversal checks, and unexpected-file scanning.
/// </summary>
internal static class BackupVerifier
{
    public static async ValueTask<BackupVerificationResult> VerifyAsync(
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

        if (!entryByPath.ContainsKey(BackupService.MainDatabaseFileName))
        {
            errors.Add($"Backup manifest is missing required '{BackupService.MainDatabaseFileName}' entry.");
        }

        bool hasStreamEntry = entryByPath.ContainsKey(BackupService.StreamDatabaseFileName);
        if (manifest.IncludesStreamDb != hasStreamEntry)
        {
            errors.Add($"Manifest IncludesStreamDb={manifest.IncludesStreamDb} does not match presence of '{BackupService.StreamDatabaseFileName}'.");
        }

        foreach (var tip in manifest.JournalTips)
        {
            // A tip names exactly the journal of its own thread and generation (R-REDATA L3): otherwise one journal's
            // artifact could stand in for another's tip.
            var expectedJournalPath = BackupProvenanceReader.JournalRelativePath(tip.ThreadId, tip.Generation);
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
        if (digestVerifiedPaths.Contains(BackupService.MainDatabaseFileName))
        {
            VerifyJournalTipsAgainstDatabase(
                BackupPathGuard.ResolveSafeChildPath(fullBackupDir, BackupService.MainDatabaseFileName),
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
            dbRefs = BackupProvenanceReader.ReadJournalReferencesFromDatabase(backedUpMainDbPath);
        }
        catch (Exception ex) when (ex is SqliteException or InvalidOperationException or IOException)
        {
            errors.Add($"Failed to read journal_refs from backed-up '{BackupService.MainDatabaseFileName}': {ex.Message}");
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
                    $"Backed-up '{BackupService.MainDatabaseFileName}' commits journal '{key.ThreadId.Value}/{key.Generation.Value}' " +
                    $"(seq={reference.Seq}, byteEnd={reference.ByteEnd}) but the manifest has no journal tip for it.");
                continue;
            }

            if (tip.Seq != reference.Seq || tip.ByteEnd != reference.ByteEnd || tip.TipFrameSha256 != reference.Sha256)
            {
                errors.Add(
                    $"Journal tip '{tip.RelativePath}' (seq={tip.Seq}, byteEnd={tip.ByteEnd}, sha256={tip.TipFrameSha256.Value}) does not match " +
                    $"backed-up '{BackupService.MainDatabaseFileName}' journal_refs (seq={reference.Seq}, byteEnd={reference.ByteEnd}, sha256={reference.Sha256.Value}).");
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
}
