using System.Text;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Noe.Data.Backup;
using Noe.Data.Journals;
using Noe.Data.Writers;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.UnitTests.Data;

public sealed class BackupRestoreDrillTests : IDisposable
{
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("noe-d14-t21-");

    public void Dispose()
    {
        try
        {
            if (_root.Exists)
                _root.Delete(recursive: true);
        }
        catch (IOException)
        {
            // Best-effort temp cleanup.
        }
    }

    [Fact]
    public async Task CreateBackup_TakesBarrier_ExcludesUncommittedJournalTail_AndHonorsIncludeStreamDb()
    {
        var staging = await CreateStagingDatasetAsync("staging-basic", includeStreamDbFile: true);
        await using var mainWriter = staging.MainWriter;
        await using var streamWriter = staging.StreamWriter;

        var backupRoot = Path.Combine(_root.FullName, "backups-basic");
        bool customBarrierEntered = false;
        var gitExporter = new StubGitBundleExporter();

        var backupService = new BackupService(
            mainWriter: mainWriter,
            streamWriter: streamWriter,
            journalReferenceStore: staging.JournalRefStore,
            gitBundleExporter: gitExporter);

        // 1. Default backup (IncludeStreamDb = false)
        var result = await backupService.CreateBackupAsync(new BackupCreateRequest
        {
            SourceDataDir = staging.DataDir,
            DestinationDir = backupRoot,
            IncludeStreamDb = false,
            SourcePeerId = staging.PeerId,
            SourceIncarnation = staging.Incarnation,
            GenerationId = "gen-001",
            WriterBarrier = async (callback, ct) =>
            {
                customBarrierEntered = true;
                await callback(ct);
            }
        });

        Assert.True(customBarrierEntered);
        Assert.True(result.BarrierAcquired);
        Assert.False(result.Manifest.IncludesStreamDb);
        Assert.Equal(BackupManifest.CurrentSchemaVersion, result.Manifest.SchemaVersion);
        Assert.Equal("gen-001", result.Manifest.GenerationId);
        Assert.Equal(staging.PeerId, result.Manifest.SourcePeerId);
        Assert.Equal(staging.Incarnation, result.Manifest.SourceIncarnation);
        Assert.Equal(Path.Combine(backupRoot, "backup-gen-001"), result.BackupDirectoryPath);
        Assert.True(File.Exists(Path.Combine(result.BackupDirectoryPath, BackupManifest.ManifestFileName)));
        Assert.False(Directory.Exists(Path.Combine(backupRoot, ".staging-gen-001")));

        // noe-stream.db excluded when IncludeStreamDb = false
        Assert.DoesNotContain(result.Manifest.Entries, e => e.RelativePath == BackupService.StreamDatabaseFileName);
        Assert.False(File.Exists(Path.Combine(result.BackupDirectoryPath, BackupService.StreamDatabaseFileName)));

        // Uncommitted trailing journal bytes MUST be excluded (exact length == committed byteEnd)
        var backedUpJournalPath = Path.Combine(result.BackupDirectoryPath, "journals", staging.ThreadId.Value, "1.jsonl");
        Assert.True(File.Exists(backedUpJournalPath));
        var backedUpJournalBytes = await File.ReadAllBytesAsync(backedUpJournalPath);
        Assert.Equal(staging.CommittedJournalByteEnd, backedUpJournalBytes.Length);
        Assert.True(new FileInfo(staging.JournalFilePath).Length > staging.CommittedJournalByteEnd);
        Assert.DoesNotContain("UNCOMMITTED_TRAILING_GARBAGE", Encoding.UTF8.GetString(backedUpJournalBytes));

        // Upstream authoritative stores included, rebuildable cache excluded
        Assert.Contains(result.Manifest.Entries, e => e.RelativePath == "upstream/StatisticsArchiveStore/stats.json");
        Assert.Contains(result.Manifest.Entries, e => e.RelativePath == "upstream/BookmarkStore/bookmarks.json");
        Assert.Contains(result.Manifest.Entries, e => e.RelativePath == "upstream/SessionResumeStore/resumes.json");
        Assert.Contains(result.Manifest.Entries, e => e.RelativePath == "upstream/ExternalConversationHeaderStore/headers.json");
        Assert.DoesNotContain(result.Manifest.Entries, e => e.RelativePath.Contains("SessionJournalIndexStore", StringComparison.Ordinal));
        Assert.DoesNotContain(result.Manifest.Entries, e => e.RelativePath.Contains("alta-cache.sqlite3", StringComparison.Ordinal));

        // Git bundle from exporter & wrapped vault key metadata included
        Assert.Contains(result.Manifest.Entries, e => e.RelativePath == "git/refs-noe.bundle" && e.Kind == BackupArtifactKind.GitBundle);
        Assert.Contains(result.Manifest.Entries, e => e.RelativePath == "vault/keys.wrapped.json" && e.Kind == BackupArtifactKind.VaultMetadata);

        // Attachment CAS included and .tmp staging file excluded
        Assert.Equal(2, result.Manifest.Entries.Count(e => e.Kind == BackupArtifactKind.AttachmentCas));
        Assert.DoesNotContain(result.Manifest.Entries, e => e.RelativePath.Contains(".tmp", StringComparison.Ordinal));

        // Verification passes
        var verify = await backupService.VerifyBackupAsync(result.BackupDirectoryPath);
        Assert.True(verify.IsValid, string.Join("; ", verify.Errors));
        Assert.Equal(result.Manifest.Entries.Count, verify.VerifiedFileCount);

        // 2. Backup with IncludeStreamDb = true includes noe-stream.db
        var withStream = await backupService.CreateBackupAsync(new BackupCreateRequest
        {
            SourceDataDir = staging.DataDir,
            DestinationDir = backupRoot,
            IncludeStreamDb = true,
            SourcePeerId = staging.PeerId,
            SourceIncarnation = staging.Incarnation,
            GenerationId = "gen-002"
        });

        Assert.True(withStream.Manifest.IncludesStreamDb);
        Assert.Contains(withStream.Manifest.Entries, e => e.RelativePath == BackupService.StreamDatabaseFileName && e.Kind == BackupArtifactKind.StreamDatabase);
        Assert.True(File.Exists(Path.Combine(withStream.BackupDirectoryPath, BackupService.StreamDatabaseFileName)));

        // ListBackupsAsync lists both published backups and ignores any .staging-* dir
        Directory.CreateDirectory(Path.Combine(backupRoot, ".staging-incomplete"));
        var listed = await backupService.ListBackupsAsync(backupRoot);
        Assert.Equal(2, listed.Count);
        Assert.Contains(listed, b => b.GenerationId == "gen-001" && !b.IncludesStreamDb);
        Assert.Contains(listed, b => b.GenerationId == "gen-002" && b.IncludesStreamDb);
    }

    [Theory]
    [InlineData("vault/vault.raw.key")]
    [InlineData("vault/master.plaintext")]
    [InlineData("vault/keys.plaintext.json")]
    public async Task CreateBackup_RefusesPlaintextMasterKeyFiles_AndCleansUpStaging(string forbiddenRelativePath)
    {
        var staging = await CreateStagingDatasetAsync("staging-plaintext-" + Path.GetFileName(forbiddenRelativePath));
        await using var mainWriter = staging.MainWriter;
        await using var streamWriter = staging.StreamWriter;

        var forbiddenPath = Path.Combine(staging.DataDir, forbiddenRelativePath.Replace('/', Path.DirectorySeparatorChar));
        Directory.CreateDirectory(Path.GetDirectoryName(forbiddenPath)!);
        await File.WriteAllTextAsync(forbiddenPath, "SUPER-SECRET-RAW-KEY-MATERIAL");

        var backupRoot = Path.Combine(_root.FullName, "backups-plaintext-" + Guid.NewGuid().ToString("N"));
        var backupService = new BackupService(mainWriter: mainWriter, journalReferenceStore: staging.JournalRefStore);

        await Assert.ThrowsAsync<BackupSecurityException>(async () =>
            await backupService.CreateBackupAsync(new BackupCreateRequest
            {
                SourceDataDir = staging.DataDir,
                DestinationDir = backupRoot,
                SourcePeerId = staging.PeerId,
                SourceIncarnation = staging.Incarnation,
                GenerationId = "gen-refused"
            }));

        Assert.False(Directory.Exists(Path.Combine(backupRoot, "backup-gen-refused")));
        Assert.False(Directory.Exists(Path.Combine(backupRoot, ".staging-gen-refused")));
    }

    [Fact]
    public async Task TamperedBackup_FailsVerificationAndRestore_WithoutTouchingTargetDataDir()
    {
        var staging = await CreateStagingDatasetAsync("staging-tamper");
        await using var mainWriter = staging.MainWriter;
        await using var streamWriter = staging.StreamWriter;

        var backupRoot = Path.Combine(_root.FullName, "backups-tamper");
        var backupService = new BackupService(mainWriter: mainWriter, journalReferenceStore: staging.JournalRefStore);
        var restoreService = new RestoreService(backupService);

        var created = await backupService.CreateBackupAsync(new BackupCreateRequest
        {
            SourceDataDir = staging.DataDir,
            DestinationDir = backupRoot,
            SourcePeerId = staging.PeerId,
            SourceIncarnation = staging.Incarnation,
            GenerationId = "gen-tamper"
        });

        // Flip 1 byte in a backed-up attachment CAS blob
        var attachmentEntry = created.Manifest.Entries.First(e => e.Kind == BackupArtifactKind.AttachmentCas);
        var attachmentPath = Path.Combine(created.BackupDirectoryPath, attachmentEntry.RelativePath.Replace('/', Path.DirectorySeparatorChar));
        var bytes = await File.ReadAllBytesAsync(attachmentPath);
        bytes[0] ^= 0xFF;
        await File.WriteAllBytesAsync(attachmentPath, bytes);

        var verification = await backupService.VerifyBackupAsync(created.BackupDirectoryPath);
        Assert.False(verification.IsValid);
        Assert.Contains(verification.Errors, e => e.Contains("SHA-256 mismatch", StringComparison.Ordinal));

        var untouchedTargetDir = Path.Combine(_root.FullName, "restore-target-untouched");
        Assert.False(Directory.Exists(untouchedTargetDir));

        await Assert.ThrowsAsync<BackupVerificationException>(async () =>
            await restoreService.RestoreAsync(new RestoreRequest
            {
                BackupDir = created.BackupDirectoryPath,
                TargetDataDir = untouchedTargetDir
            }));

        // Target directory must NOT have been created or written to!
        Assert.False(Directory.Exists(untouchedTargetDir));
    }

    [Fact]
    public async Task VerifyBackup_RejectsExtraUnexpectedFiles_Symlinks_AndManifestTampering()
    {
        var staging = await CreateStagingDatasetAsync("staging-verify-edge");
        await using var mainWriter = staging.MainWriter;
        await using var streamWriter = staging.StreamWriter;

        var backupRoot = Path.Combine(_root.FullName, "backups-verify-edge");
        var backupService = new BackupService(mainWriter: mainWriter, journalReferenceStore: staging.JournalRefStore);

        var created = await backupService.CreateBackupAsync(new BackupCreateRequest
        {
            SourceDataDir = staging.DataDir,
            DestinationDir = backupRoot,
            SourcePeerId = staging.PeerId,
            SourceIncarnation = staging.Incarnation,
            GenerationId = "gen-edge"
        });

        // 1. Extra unexpected file fails verification
        var extraPath = Path.Combine(created.BackupDirectoryPath, "unexpected.bin");
        await File.WriteAllTextAsync(extraPath, "surprise");
        var extraCheck = await backupService.VerifyBackupAsync(created.BackupDirectoryPath);
        Assert.False(extraCheck.IsValid);
        Assert.Contains(extraCheck.Errors, e => e.Contains("unexpected file", StringComparison.OrdinalIgnoreCase));
        File.Delete(extraPath);

        // 2. Symlink inside backup dir fails verification
        var externalFile = Path.Combine(_root.FullName, "outside-secret.txt");
        await File.WriteAllTextAsync(externalFile, "outside");
        var symlinkPath = Path.Combine(created.BackupDirectoryPath, "escape-link");
        File.CreateSymbolicLink(symlinkPath, externalFile);
        var linkCheck = await backupService.VerifyBackupAsync(created.BackupDirectoryPath);
        Assert.False(linkCheck.IsValid);
        Assert.Contains(linkCheck.Errors, e => e.Contains("symlink", StringComparison.OrdinalIgnoreCase));
        File.Delete(symlinkPath);

        // 3. Tampering manifest metadata without updating ManifestDigest fails verification
        var manifestPath = Path.Combine(created.BackupDirectoryPath, BackupManifest.ManifestFileName);
        var manifestJson = await File.ReadAllTextAsync(manifestPath);
        var tamperedJson = manifestJson.Replace(staging.Incarnation.Value, PeerIncarnationId.New().Value, StringComparison.Ordinal);
        await File.WriteAllTextAsync(manifestPath, tamperedJson);

        var manifestCheck = await backupService.VerifyBackupAsync(created.BackupDirectoryPath);
        Assert.False(manifestCheck.IsValid);
        Assert.Contains(manifestCheck.Errors, e => e.Contains("Manifest digest mismatch", StringComparison.Ordinal));
    }

    [Fact]
    public async Task Restore_RefusesNonEmptyTargetDir_ByDefault()
    {
        var staging = await CreateStagingDatasetAsync("staging-nonempty");
        await using var mainWriter = staging.MainWriter;
        await using var streamWriter = staging.StreamWriter;

        var backupRoot = Path.Combine(_root.FullName, "backups-nonempty");
        var backupService = new BackupService(mainWriter: mainWriter, journalReferenceStore: staging.JournalRefStore);
        var restoreService = new RestoreService(backupService);

        var created = await backupService.CreateBackupAsync(new BackupCreateRequest
        {
            SourceDataDir = staging.DataDir,
            DestinationDir = backupRoot,
            SourcePeerId = staging.PeerId,
            SourceIncarnation = staging.Incarnation,
            GenerationId = "gen-nonempty"
        });

        var nonEmptyTarget = Path.Combine(_root.FullName, "non-empty-target");
        Directory.CreateDirectory(nonEmptyTarget);
        var sentinelFile = Path.Combine(nonEmptyTarget, "existing.txt");
        await File.WriteAllTextAsync(sentinelFile, "keep-me");

        await Assert.ThrowsAsync<RestoreTargetNotEmptyException>(async () =>
            await restoreService.RestoreAsync(new RestoreRequest
            {
                BackupDir = created.BackupDirectoryPath,
                TargetDataDir = nonEmptyTarget
            }));

        Assert.True(File.Exists(sentinelFile));
        Assert.Equal("keep-me", await File.ReadAllTextAsync(sentinelFile));
    }

    [Fact]
    public async Task Restore_IntoEmptyDir_MintsNewIncarnation_QuarantinesEffectsAndAuthority_AndPassesIntegrityCheck()
    {
        var staging = await CreateStagingDatasetAsync("staging-restore");
        await using var mainWriter = staging.MainWriter;
        await using var streamWriter = staging.StreamWriter;

        var backupRoot = Path.Combine(_root.FullName, "backups-restore");
        var backupService = new BackupService(mainWriter: mainWriter, journalReferenceStore: staging.JournalRefStore);
        var hook = new RecordingQuarantineHook();
        var restoreService = new RestoreService(backupService, hook);

        var created = await backupService.CreateBackupAsync(new BackupCreateRequest
        {
            SourceDataDir = staging.DataDir,
            DestinationDir = backupRoot,
            SourcePeerId = staging.PeerId,
            SourceIncarnation = staging.Incarnation,
            GenerationId = "gen-restore"
        });

        var targetDir = Path.Combine(_root.FullName, "restored-empty-node");
        Directory.CreateDirectory(targetDir);

        var restored = await restoreService.RestoreAsync(new RestoreRequest
        {
            BackupDir = created.BackupDirectoryPath,
            TargetDataDir = targetDir
        });

        // Fresh PeerIncarnation != SourceIncarnation
        Assert.NotEqual(staging.Incarnation, restored.NewIncarnation);
        Assert.Equal(staging.Incarnation, restored.SourceIncarnation);
        Assert.Equal(staging.PeerId, restored.SourcePeerId);
        Assert.True(restored.IntegrityCheckPassed);
        Assert.Equal("ok", restored.IntegrityCheckResult);
        Assert.Equal(2, restored.QuarantinedEffectsCount); // planned + dispatched -> outcome_unknown; confirmed untouched!

        // Durable quarantine.json verified
        Assert.True(File.Exists(restored.QuarantineFilePath));
        var quarantine = JsonSerializer.Deserialize<RestoreQuarantineState>(
            await File.ReadAllBytesAsync(restored.QuarantineFilePath),
            NoeJsonConventions.Options);
        Assert.NotNull(quarantine);
        Assert.True(quarantine.Quarantined);
        Assert.True(quarantine.ExternalEffectsDisabled);
        Assert.True(quarantine.AuthorityClaimDisabled);
        Assert.Equal(RestoreQuarantineState.RestoredFromBackupReason, quarantine.Reason);
        Assert.Equal(restored.NewIncarnation, quarantine.NewIncarnation);
        Assert.Equal(2, quarantine.QuarantinedEffectsCount);

        // Rebuildable cache marker verified
        Assert.True(File.Exists(restored.RebuildableCacheMarkerPath));
        var marker = JsonSerializer.Deserialize<RebuildableCacheMarker>(
            await File.ReadAllBytesAsync(restored.RebuildableCacheMarkerPath),
            NoeJsonConventions.Options);
        Assert.NotNull(marker);
        Assert.True(marker.NeedsRebuild);

        // Quarantine hook invoked
        Assert.NotNull(hook.CapturedContext);
        Assert.Equal(restored.NewIncarnation, hook.CapturedContext.NewIncarnation);
        Assert.Equal(2, hook.CapturedContext.QuarantinedEffectsCount);

        // Direct SQLite verification: planned & dispatched -> outcome_unknown, confirmed untouched, authority_local_state quarantined='true'
        var restoredDbPath = Path.Combine(targetDir, BackupService.MainDatabaseFileName);
        using var conn = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = restoredDbPath,
            Mode = SqliteOpenMode.ReadOnly,
            Pooling = false
        }.ToString());
        conn.Open();

        Assert.Equal("outcome_unknown", QueryScalar(conn, "SELECT effect_state FROM effects WHERE effect_id = 'eff-planned';"));
        Assert.Equal("restored_from_backup", QueryScalar(conn, "SELECT failure_reason FROM effects WHERE effect_id = 'eff-planned';"));
        Assert.Equal("outcome_unknown", QueryScalar(conn, "SELECT effect_state FROM effects WHERE effect_id = 'eff-dispatched';"));
        Assert.Equal("confirmed", QueryScalar(conn, "SELECT effect_state FROM effects WHERE effect_id = 'eff-confirmed';"));
        Assert.Null(QueryScalar(conn, "SELECT failure_reason FROM effects WHERE effect_id = 'eff-confirmed';"));
        Assert.Equal("true", QueryScalar(conn, "SELECT quarantined FROM authority_local_state LIMIT 1;"));
        Assert.Equal(restored.NewIncarnation.Value, QueryScalar(conn, "SELECT peer_incarnation FROM authority_local_state LIMIT 1;"));
        Assert.Equal("ok", QueryScalar(conn, "PRAGMA integrity_check;"));
    }

    [Fact]
    public async Task RestoreDrillRunner_T21_PassesEndToEnd_CleansUpTempDir_AndFailsOnTamperedBackup()
    {
        var staging = await CreateStagingDatasetAsync("staging-drill", includeStreamDbFile: true);
        await using var mainWriter = staging.MainWriter;
        await using var streamWriter = staging.StreamWriter;

        var backupRoot = Path.Combine(_root.FullName, "backups-drill");
        var drillTempRoot = Path.Combine(_root.FullName, "drill-temp-root");

        var backupService = new BackupService(
            mainWriter: mainWriter,
            streamWriter: streamWriter,
            journalReferenceStore: staging.JournalRefStore,
            gitBundleExporter: new StubGitBundleExporter());
        var restoreService = new RestoreService(backupService);
        var drillHook = new StubDrillVerifierHook();
        var drillRunner = new RestoreDrillRunner(restoreService, drillHook);

        var created = await backupService.CreateBackupAsync(new BackupCreateRequest
        {
            SourceDataDir = staging.DataDir,
            DestinationDir = backupRoot,
            IncludeStreamDb = true,
            SourcePeerId = staging.PeerId,
            SourceIncarnation = staging.Incarnation,
            GenerationId = "gen-t21"
        });

        // 1. Clean backup -> T21 drill passes end-to-end
        var report = await drillRunner.RunDrillAsync(new RestoreDrillRequest
        {
            BackupDir = created.BackupDirectoryPath,
            SourceDataDir = staging.DataDir,
            TempRoot = drillTempRoot,
            DrillId = "t21-pass"
        });

        Assert.True(report.Passed, report.FailureReason);
        Assert.Null(report.FailureReason);
        Assert.Equal("t21-pass", report.DrillId);
        Assert.Equal("gen-t21", report.BackupGenerationId);
        Assert.Equal(1, report.VerifiedJournals);
        Assert.Equal(2, report.VerifiedAttachments);
        Assert.Equal(2, report.QuarantinedEffectsCount);
        Assert.NotNull(report.MintedIncarnation);
        Assert.NotEqual(staging.Incarnation, report.MintedIncarnation!.Value);
        Assert.Contains(report.Checks, c => c.Name == "sqlite_integrity_check" && c.Passed);
        Assert.Contains(report.Checks, c => c.Name == "quarantine_state" && c.Passed);
        Assert.Contains(report.Checks, c => c.Name == "rebuildable_cache_marker" && c.Passed);
        Assert.Contains(report.Checks, c => c.Name == "journal_chains_and_digests" && c.Passed);
        Assert.Contains(report.Checks, c => c.Name == "attachment_cas_digests" && c.Passed);
        Assert.Contains(report.Checks, c => c.Name == "git_bundle_present" && c.Passed);
        Assert.True(drillHook.Invoked);

        // Temp drill directory MUST be cleaned up in finally
        Assert.Empty(Directory.EnumerateFileSystemEntries(drillTempRoot));

        // 2. Tamper 1 byte in backed-up journal -> drill reports Passed == false and still cleans up temp dir
        var journalPath = Path.Combine(created.BackupDirectoryPath, "journals", staging.ThreadId.Value, "1.jsonl");
        var journalBytes = await File.ReadAllBytesAsync(journalPath);
        journalBytes[5] ^= 0x01;
        await File.WriteAllBytesAsync(journalPath, journalBytes);

        var failedReport = await drillRunner.RunDrillAsync(new RestoreDrillRequest
        {
            BackupDir = created.BackupDirectoryPath,
            SourceDataDir = staging.DataDir,
            TempRoot = drillTempRoot,
            DrillId = "t21-tampered"
        });

        Assert.False(failedReport.Passed);
        Assert.NotNull(failedReport.FailureReason);
        Assert.Contains("SHA-256 mismatch", failedReport.FailureReason, StringComparison.Ordinal);
        Assert.Empty(Directory.EnumerateFileSystemEntries(drillTempRoot));
    }

    [Fact]
    public async Task DependencyInjection_AddNoeBackupRestore_WiresWritersJournalsAndDrillEndToEnd()
    {
        var dataDir = Path.Combine(_root.FullName, "di-data");
        var backupRoot = Path.Combine(_root.FullName, "di-backups");
        var drillTemp = Path.Combine(_root.FullName, "di-drill-temp");
        Directory.CreateDirectory(dataDir);

        var services = new ServiceCollection();
        services.AddNoeSqliteWriters(dataDir);
        services.AddNoeJournals(opts => opts.DataDirectory = dataDir);
        services.AddSqliteJournalReferenceStore();
        services.AddNoeBackupRestore(opts =>
        {
            opts.DefaultBackupRoot = backupRoot;
            opts.DefaultDrillTempRoot = drillTemp;
        });

        await using var provider = services.BuildServiceProvider();
        var refStore = Assert.IsType<SqliteJournalReferenceStore>(provider.GetRequiredService<IJournalReferenceStore>());
        await refStore.EnsureSchemaAsync();

        var journalStore = provider.GetRequiredService<ThreadJournalStore>();
        var casStore = provider.GetRequiredService<AttachmentCasStore>();
        var backupService = provider.GetRequiredService<BackupService>();
        var drillRunner = provider.GetRequiredService<RestoreDrillRunner>();

        var threadId = new ThreadId("thr-di-1");
        var append = await journalStore.AppendAsync(threadId, JournalGeneration.New(), OwnerEpoch.New(), """{"msg":"hello-di"}""");
        Assert.Equal(1, append.Reference.Seq);

        using var blob = new MemoryStream(Encoding.UTF8.GetBytes("di-attachment-payload"));
        var staged = await casStore.StageAsync(blob);
        Assert.True(staged.ByteLength > 0);

        // Must NOT deadlock when SqliteJournalReferenceStore shares MainSqliteWriterActor!
        // This noe.db has no authority_local_state, so the source identity is supplied explicitly (RDUR-M2: never invented).
        var created = await backupService.CreateBackupAsync(new BackupCreateRequest
        {
            SourceDataDir = dataDir,
            DestinationDir = backupRoot,
            GenerationId = "gen-di",
            SourcePeerId = PeerId.New(),
            SourceIncarnation = PeerIncarnationId.New()
        });

        Assert.True(created.BarrierAcquired);
        Assert.Single(created.Manifest.JournalTips);

        var drill = await drillRunner.RunDrillAsync(new RestoreDrillRequest
        {
            BackupDir = created.BackupDirectoryPath,
            SourceDataDir = dataDir,
            TempRoot = drillTemp
        });

        Assert.True(drill.Passed, drill.FailureReason);
        Assert.Equal(1, drill.VerifiedJournals);
        Assert.Equal(1, drill.VerifiedAttachments);
        Assert.Empty(Directory.EnumerateFileSystemEntries(drillTemp));
    }

    [Fact]
    public async Task Backup_SkipsSymlinksInCas_AndRestore_RejectsManifestTraversalAndSupportsKvAuthorityTable()
    {
        var staging = await CreateStagingDatasetAsync("staging-security-extra");
        await using var mainWriter = staging.MainWriter;
        await using var streamWriter = staging.StreamWriter;

        // Replace authority_local_state with key-value layout to verify KV upsert support
        await mainWriter.ExecuteAsync(async (unit, ct) =>
        {
            await using var cmd = unit.Connection.CreateCommand();
            cmd.Transaction = unit.Transaction;
            cmd.CommandText = """
                DROP TABLE authority_local_state;
                CREATE TABLE authority_local_state (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                INSERT INTO authority_local_state (key, value) VALUES ('quarantined', 'false');
                """;
            await cmd.ExecuteNonQueryAsync(ct);
            return 0;
        });

        // Plant an escaping symlink inside CAS directory — BackupService must skip it safely
        var outsideSecret = Path.Combine(_root.FullName, "secret-outside-cas.txt");
        await File.WriteAllTextAsync(outsideSecret, "do-not-backup");
        var casLinkPath = Path.Combine(staging.DataDir, "attachments", "cas", "sha256", "escape-link");
        File.CreateSymbolicLink(casLinkPath, outsideSecret);

        var backupRoot = Path.Combine(_root.FullName, "backups-security-extra");
        var backupService = new BackupService(mainWriter: mainWriter, journalReferenceStore: staging.JournalRefStore);
        var restoreService = new RestoreService(backupService);

        var created = await backupService.CreateBackupAsync(new BackupCreateRequest
        {
            SourceDataDir = staging.DataDir,
            DestinationDir = backupRoot,
            SourcePeerId = staging.PeerId,
            SourceIncarnation = staging.Incarnation,
            GenerationId = "gen-sec"
        });

        Assert.DoesNotContain(created.Manifest.Entries, e => e.RelativePath.Contains("escape-link", StringComparison.Ordinal));

        // Restore into empty target verifies KV authority_local_state quarantined='true'
        var kvTarget = Path.Combine(_root.FullName, "restored-kv");
        var restored = await restoreService.RestoreAsync(new RestoreRequest
        {
            BackupDir = created.BackupDirectoryPath,
            TargetDataDir = kvTarget
        });

        using (var conn = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = Path.Combine(kvTarget, BackupService.MainDatabaseFileName),
            Mode = SqliteOpenMode.ReadOnly,
            Pooling = false
        }.ToString()))
        {
            conn.Open();
            Assert.Equal("true", QueryScalar(conn, "SELECT value FROM authority_local_state WHERE key = 'quarantined';"));
            Assert.Equal(restored.NewIncarnation.Value, QueryScalar(conn, "SELECT value FROM authority_local_state WHERE key = 'peer_incarnation';"));
        }

        // Craft a forged manifest containing a path traversal entry with valid recomputed ManifestDigest
        var forgedDir = Path.Combine(_root.FullName, "forged-traversal-backup");
        Directory.CreateDirectory(forgedDir);
        var forgedEntries = created.Manifest.Entries
            .Append(new BackupManifestEntry("../escape.txt", BackupArtifactKind.UpstreamStore, 4, Sha256Digest.Compute("evil")))
            .ToArray();
        var forgedDigest = BackupManifest.ComputePayloadDigest(
            BackupManifest.CurrentSchemaVersion,
            "gen-forged",
            created.Manifest.CreatedAtUtc,
            created.Manifest.SourcePeerId,
            created.Manifest.SourceIncarnation,
            false,
            forgedEntries,
            created.Manifest.JournalTips);
        var forgedManifest = created.Manifest with
        {
            GenerationId = "gen-forged",
            Entries = forgedEntries,
            ManifestDigest = forgedDigest
        };
        await File.WriteAllTextAsync(
            Path.Combine(forgedDir, BackupManifest.ManifestFileName),
            JsonSerializer.Serialize(forgedManifest, NoeJsonConventions.Options));

        var forgedVerify = await backupService.VerifyBackupAsync(forgedDir);
        Assert.False(forgedVerify.IsValid);
        Assert.Contains(forgedVerify.Errors, e => e.Contains("Unsafe manifest entry path", StringComparison.Ordinal));

        var traversalTarget = Path.Combine(_root.FullName, "restore-traversal-untouched");
        await Assert.ThrowsAsync<BackupVerificationException>(async () =>
            await restoreService.RestoreAsync(new RestoreRequest
            {
                BackupDir = forgedDir,
                TargetDataDir = traversalTarget
            }));
        Assert.False(Directory.Exists(traversalTarget));
    }

    private async Task<StagingDataset> CreateStagingDatasetAsync(string name, bool includeStreamDbFile = false)
    {
        var dataDir = Path.Combine(_root.FullName, name);
        Directory.CreateDirectory(dataDir);

        var peerId = PeerId.New();
        var incarnation = PeerIncarnationId.New();

        var notifier = new CommitNotifier();
        var mainWriter = new MainSqliteWriterActor(Path.Combine(dataDir, BackupService.MainDatabaseFileName), notifier);
        StreamSqliteWriterActor? streamWriter = includeStreamDbFile
            ? new StreamSqliteWriterActor(Path.Combine(dataDir, BackupService.StreamDatabaseFileName), notifier)
            : null;

        await mainWriter.ExecuteAsync(async (unit, ct) =>
        {
            await using var cmd = unit.Connection.CreateCommand();
            cmd.Transaction = unit.Transaction;
            cmd.CommandText = """
                CREATE TABLE effects (
                    effect_id TEXT PRIMARY KEY,
                    intent_key TEXT NOT NULL UNIQUE,
                    effect_kind TEXT NOT NULL,
                    effect_state TEXT NOT NULL,
                    failure_reason TEXT NULL,
                    updated_at_ms INTEGER NOT NULL
                );
                INSERT INTO effects (effect_id, intent_key, effect_kind, effect_state, failure_reason, updated_at_ms) VALUES
                    ('eff-planned', 'merge:repo:1:r1', 'github.merge', 'planned', NULL, 1000),
                    ('eff-dispatched', 'sbx-delete:s1:1', 'sandbox.delete', 'dispatched', NULL, 1001),
                    ('eff-confirmed', 'comment:e3', 'github.comment', 'confirmed', NULL, 1002);

                CREATE TABLE authority_local_state (
                    id INTEGER PRIMARY KEY,
                    peer_id TEXT NOT NULL,
                    peer_incarnation TEXT NOT NULL,
                    quarantined TEXT NOT NULL,
                    quarantine_reason TEXT NULL,
                    updated_at_ms INTEGER NOT NULL
                );
                INSERT INTO authority_local_state (id, peer_id, peer_incarnation, quarantined, quarantine_reason, updated_at_ms)
                VALUES (1, $peer_id, $incarnation, 'false', NULL, 1000);
                """;
            var p1 = cmd.CreateParameter();
            p1.ParameterName = "$peer_id";
            p1.Value = peerId.Value;
            cmd.Parameters.Add(p1);
            var p2 = cmd.CreateParameter();
            p2.ParameterName = "$incarnation";
            p2.Value = incarnation.Value;
            cmd.Parameters.Add(p2);
            await cmd.ExecuteNonQueryAsync(ct);
            return 0;
        });

        if (streamWriter is not null)
        {
            await streamWriter.ExecuteAsync(async (unit, ct) =>
            {
                await using var cmd = unit.Connection.CreateCommand();
                cmd.Transaction = unit.Transaction;
                cmd.CommandText = "CREATE TABLE stream_deltas (id INTEGER PRIMARY KEY, payload TEXT); INSERT INTO stream_deltas VALUES (1, 'delta-1');";
                await cmd.ExecuteNonQueryAsync(ct);
                return 0;
            });
        }

        // Write hash-chained journal frames + append uncommitted trailing bytes beyond byteEnd
        var refStore = new InMemoryJournalReferenceStore();
        var journalOptions = new JournalStorageOptions { DataDirectory = dataDir };
        var journalStore = new ThreadJournalStore(journalOptions, refStore);
        var threadId = new ThreadId("thr-staging-01");
        var generation = JournalGeneration.New();

        await journalStore.AppendAsync(threadId, generation, OwnerEpoch.New(), """{"role":"user","text":"hello"}""");
        var second = await journalStore.AppendAsync(threadId, generation, OwnerEpoch.New(), """{"role":"assistant","text":"world"}""");
        long committedByteEnd = second.Reference.ByteEnd;

        var journalFilePath = journalStore.GetJournalPath(threadId, generation);
        await File.AppendAllTextAsync(journalFilePath, "{\"v\":1,\"UNCOMMITTED_TRAILING_GARBAGE\":true");

        // Stage two CAS attachments + an uncommitted .tmp file
        var casStore = new AttachmentCasStore(journalOptions);
        using (var s1 = new MemoryStream(Encoding.UTF8.GetBytes("attachment-alpha-content")))
            await casStore.StageAsync(s1);
        using (var s2 = new MemoryStream(Encoding.UTF8.GetBytes("attachment-beta-content-12345")))
            await casStore.StageAsync(s2);

        Directory.CreateDirectory(casStore.TempDirectoryPath);
        await File.WriteAllTextAsync(Path.Combine(casStore.TempDirectoryPath, "inflight.tmp"), "uncommitted-upload");

        // Upstream authoritative stores (§5.10) + rebuildable cache that must NOT be backed up
        WriteText(Path.Combine(dataDir, "upstream", "StatisticsArchiveStore", "stats.json"), """{"runs":42}""");
        WriteText(Path.Combine(dataDir, "upstream", "BookmarkStore", "bookmarks.json"), """{"pins":["thr-1"]}""");
        WriteText(Path.Combine(dataDir, "upstream", "SessionResumeStore", "resumes.json"), """{"pending":[]}""");
        WriteText(Path.Combine(dataDir, "upstream", "ExternalConversationHeaderStore", "headers.json"), """{"count":1}""");
        WriteText(Path.Combine(dataDir, "upstream", "SessionJournalIndexStore", "alta-cache.sqlite3"), "rebuildable-index");

        // Wrapped vault metadata (never plaintext!)
        WriteText(Path.Combine(dataDir, "vault", "keys.wrapped.json"), """{"version":1,"keyId":"k1","wrappedDek":"base64-wrapped"}""");

        return new StagingDataset(
            dataDir,
            peerId,
            incarnation,
            mainWriter,
            streamWriter,
            refStore,
            threadId,
            journalFilePath,
            committedByteEnd);
    }

    private static void WriteText(string path, string content)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, content, Encoding.UTF8);
    }

    private static object? QueryScalar(SqliteConnection conn, string sql)
    {
        using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        var val = cmd.ExecuteScalar();
        return val is DBNull ? null : val;
    }

    private sealed record StagingDataset(
        string DataDir,
        PeerId PeerId,
        PeerIncarnationId Incarnation,
        MainSqliteWriterActor MainWriter,
        StreamSqliteWriterActor? StreamWriter,
        InMemoryJournalReferenceStore JournalRefStore,
        ThreadId ThreadId,
        string JournalFilePath,
        long CommittedJournalByteEnd);

    private sealed class StubGitBundleExporter : IBackupGitBundleExporter
    {
        public async ValueTask<IReadOnlyList<BackupGitBundleArtifact>> ExportBundlesAsync(
            BackupGitBundleExportContext context,
            CancellationToken ct = default)
        {
            var bundlePath = Path.Combine(context.StagingGitDir, "refs-noe.bundle");
            await File.WriteAllTextAsync(bundlePath, "# v2 git bundle\nrefs/noe/checkpoints/1\n", ct);
            return [new BackupGitBundleArtifact("refs-noe.bundle", bundlePath)];
        }
    }

    private sealed class RecordingQuarantineHook : IRestoreQuarantineHook
    {
        public RestoreQuarantineContext? CapturedContext { get; private set; }

        public ValueTask OnRestoredAsync(RestoreQuarantineContext context, CancellationToken ct = default)
        {
            CapturedContext = context;
            return ValueTask.CompletedTask;
        }
    }

    private sealed class StubDrillVerifierHook : IDrillVerifierHook
    {
        public bool Invoked { get; private set; }

        public ValueTask<IReadOnlyList<RestoreDrillCheck>> VerifyAsync(
            RestoreDrillVerificationContext context,
            CancellationToken ct = default)
        {
            Invoked = true;
            var bundlePath = Path.Combine(context.RestoredDataDir, "git", "refs-noe.bundle");
            bool exists = File.Exists(bundlePath);
            IReadOnlyList<RestoreDrillCheck> checks =
            [
                new RestoreDrillCheck(
                    "git_bundle_present",
                    exists,
                    exists ? "Restored Git bundle refs-noe.bundle verified." : "Missing git/refs-noe.bundle.")
            ];
            return ValueTask.FromResult(checks);
        }
    }
}
