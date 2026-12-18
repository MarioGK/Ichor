using System.Reflection;
using System.Runtime.ExceptionServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Time.Testing;
using Noe.Authority.ModeA;
using Noe.Contracts.Policy;
using Noe.Data;
using Noe.Data.Backup;
using Noe.Data.Journals;
using Noe.Data.Writers;
using Noe.Ledger;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.UnitTests.Data;

/// <summary>
/// Backup/restore hardening on a <see cref="NoeDbInitializer"/>-migrated <c>noe.db</c>: RDUR-B7 (tips from the migrated
/// <c>journal_refs</c>), RDUR-H3 (committed journals must be present and match the manifest), RDUR-B10 (overlapping
/// backup/target paths), RDUR-H1 (staged, atomic restore), RDUR-H2 (quarantine always persisted in SQLite), RDUR-M1
/// (injected writers must own <c>SourceDataDir</c>), RDUR-M2 (provenance from <c>local_peer_id</c>/<c>peer_incarnation</c> or
/// the caller, never invented), R-RELDQ M7 (restore settles in-flight attempts) and a real <c>ModeAStore</c> round trip.
/// </summary>
public sealed class BackupRestoreDrillHardeningTests : IAsyncLifetime
{
    private static readonly DateTimeOffset Now = new(2026, 12, 18, 15, 0, 0, TimeSpan.Zero);
    private static readonly PeerId SourcePeer = PeerId.New();
    private static readonly PeerIncarnationId SourceIncarnation = PeerIncarnationId.New();
    private static readonly PeerId ModeAPeer = new("anchor");

    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("noe-backup-hardening-");
    private readonly FakeTimeProvider _time = new(Now);
    private readonly List<IAsyncDisposable> _writers = [];

    public Task InitializeAsync() => Task.CompletedTask;

    public async Task DisposeAsync()
    {
        foreach (var writer in _writers)
            await writer.DisposeAsync();
        SqliteConnection.ClearAllPools();
        if (_root.Exists)
            _root.Delete(recursive: true);
    }

    // ---- RDUR-B7 -----------------------------------------------------------------------------------------------

    [Fact]
    public async Task Backup_of_a_migrated_db_takes_tips_from_frame_sha256_and_restores_a_readable_quarantined_node()
    {
        var data = await CreateMigratedDatasetAsync("b7");
        var backupRoot = Path.Combine(_root.FullName, "backups-b7");
        var backupService = new BackupService(mainWriter: data.Writer, journalReferenceStore: data.Refs, timeProvider: _time);

        var created = await backupService.CreateBackupAsync(Request(data, backupRoot, "gen-b7"));

        // One tip per journal, equal to the highest-seq journal_refs row: seq, byte_end and frame_sha256.
        Assert.Equal(2, created.Manifest.JournalTips.Count);
        foreach (var (threadId, generation, reference) in data.Journals)
        {
            Assert.Equal(reference, await data.Refs.GetReferenceAsync(threadId, generation));
            var tip = Assert.Single(created.Manifest.JournalTips, t => t.ThreadId == threadId && t.Generation == generation);
            Assert.Equal((reference.Seq, reference.ByteEnd, reference.Sha256), (tip.Seq, tip.ByteEnd, tip.TipFrameSha256));
            Assert.Equal(TipRowSha(data.DbPath, threadId, generation), tip.TipFrameSha256.Value);
            Assert.Equal(reference.ByteEnd, new FileInfo(Path.Combine(created.BackupDirectoryPath, tip.RelativePath)).Length);
        }

        // The uncommitted tail of thread A stays out of the backup.
        var a = data.Journals[0];
        Assert.True(new FileInfo(data.JournalStore.GetJournalPath(a.ThreadId, a.Generation)).Length > a.Reference.ByteEnd);
        var verify = await backupService.VerifyBackupAsync(created.BackupDirectoryPath);
        Assert.True(verify.IsValid, string.Join("; ", verify.Errors));

        // Without a reference store the staged noe.db snapshot gives the same tips.
        var noStore = await new BackupService(mainWriter: data.Writer, timeProvider: _time).CreateBackupAsync(Request(data, backupRoot, "gen-b7-nostore"));
        Assert.Equal(created.Manifest.JournalTips, noStore.Manifest.JournalTips);

        // Restore, then open the restored node the way Noe does.
        var target = Path.Combine(_root.FullName, "restored-b7");
        var restored = await new RestoreService(backupService, timeProvider: _time).RestoreAsync(new RestoreRequest
        {
            BackupDir = created.BackupDirectoryPath,
            TargetDataDir = target,
        });
        Assert.True(restored.IntegrityCheckPassed);
        Assert.Equal(1, restored.QuarantinedEffectsCount);

        string restoredDb = Path.Combine(target, BackupService.MainDatabaseFileName);
        var reopened = await new NoeDbInitializer(timeProvider: _time).InitializeAsync(restoredDb, Path.Combine(_root.FullName, "restored-b7-dbbackups"));
        Assert.Empty(reopened.AppliedMigrations);
        Assert.Equal(NoeSchemaMetadata.CurrentSchemaVersion, reopened.SchemaVersionAfter);

        using (var conn = OpenReadOnly(restoredDb))
        {
            Assert.Equal("outcome_unknown", Scalar(conn, "SELECT effect_state FROM effects WHERE effect_id = 'eff-planned';"));
            Assert.Equal("confirmed", Scalar(conn, "SELECT effect_state FROM effects WHERE effect_id = 'eff-confirmed';"));
            Assert.Equal("digest-planned", Scalar(conn, "SELECT payload_digest FROM effects WHERE effect_id = 'eff-planned';"));
            Assert.Equal("true", Scalar(conn, "SELECT value FROM authority_local_state WHERE key = 'quarantined';"));
            Assert.Equal(restored.NewIncarnation.Value, Scalar(conn, "SELECT value FROM authority_local_state WHERE key = 'peer_incarnation';"));
        }

        var restoredWriter = Track(new MainSqliteWriterActor(restoredDb, new CommitNotifier()));
        var restoredRefs = new SqliteJournalReferenceStore(restoredWriter);
        await restoredRefs.EnsureSchemaAsync();
        var restoredJournals = new ThreadJournalStore(new JournalStorageOptions { DataDirectory = target }, restoredRefs);
        foreach (var (threadId, generation, reference) in data.Journals)
        {
            Assert.Equal(reference, await restoredRefs.GetReferenceAsync(threadId, generation));
            var frames = await restoredJournals.ReadFramesAsync(threadId, generation);
            Assert.Equal(reference.Seq, frames.Count);
            Assert.Equal(reference.Sha256, frames[^1].LineDigest);
        }
    }

    [Fact]
    public async Task Backup_refuses_a_legacy_journal_refs_table_clearly_and_leaves_nothing_behind()
    {
        var dataDir = Path.Combine(_root.FullName, "legacy");
        Directory.CreateDirectory(dataDir);
        Execute(Path.Combine(dataDir, BackupService.MainDatabaseFileName), """
            CREATE TABLE journal_refs (
                thread_id TEXT NOT NULL,
                generation INTEGER NOT NULL,
                seq INTEGER NOT NULL,
                byte_end INTEGER NOT NULL,
                sha256 TEXT NOT NULL,
                PRIMARY KEY (thread_id, generation)
            );
            INSERT INTO journal_refs VALUES ('thr-legacy', 1, 2, 120, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
            """);
        var backupRoot = Path.Combine(_root.FullName, "backups-legacy");

        var error = await Assert.ThrowsAsync<BackupVerificationException>(async () =>
            await new BackupService(timeProvider: _time).CreateBackupAsync(new BackupCreateRequest
            {
                SourceDataDir = dataDir,
                DestinationDir = backupRoot,
                GenerationId = "gen-legacy",
                SourcePeerId = SourcePeer,
                SourceIncarnation = SourceIncarnation,
            }));

        Assert.Contains("legacy journal_refs", error.Message, StringComparison.Ordinal);
        Assert.Contains("frame_sha256", error.Message, StringComparison.Ordinal);
        Assert.Contains(nameof(NoeDbInitializer), error.Message, StringComparison.Ordinal);
        Assert.Empty(Directory.EnumerateFileSystemEntries(backupRoot));
    }

    // ---- RDUR-H3 -----------------------------------------------------------------------------------------------

    [Theory]
    [InlineData("journals-directory")]
    [InlineData("thread-directory")]
    [InlineData("journal-file")]
    public async Task Backup_fails_when_a_committed_journal_is_missing_on_disk(string missing)
    {
        var data = await CreateMigratedDatasetAsync("h3-" + missing);
        var (threadId, generation, _) = data.Journals[1];
        string journalPath = data.JournalStore.GetJournalPath(threadId, generation);
        switch (missing)
        {
            case "journals-directory":
                Directory.Delete(data.JournalStore.JournalsRootPath, recursive: true);
                break;
            case "thread-directory":
                Directory.Delete(Path.GetDirectoryName(journalPath)!, recursive: true);
                break;
            default:
                File.Delete(journalPath);
                break;
        }

        var backupRoot = Path.Combine(_root.FullName, "backups-h3-" + missing);
        var error = await Assert.ThrowsAsync<FileNotFoundException>(async () =>
            await new BackupService(mainWriter: data.Writer, journalReferenceStore: data.Refs, timeProvider: _time)
                .CreateBackupAsync(Request(data, backupRoot, "gen-h3")));

        // Missing journals are reported in thread order: with no journals/ directory at all, thread A comes first.
        var reported = missing == "journals-directory" ? data.Journals[0] : data.Journals[1];
        Assert.Contains($"'{reported.ThreadId.Value}/{reported.Generation.Value}'", error.Message, StringComparison.Ordinal);
        Assert.Contains("journal_refs", error.Message, StringComparison.Ordinal);
        Assert.Empty(Directory.EnumerateFileSystemEntries(backupRoot));
    }

    [Fact]
    public async Task VerifyBackup_cross_checks_manifest_tips_against_the_backed_up_journal_refs()
    {
        var data = await CreateMigratedDatasetAsync("h3-verify");
        var backupService = new BackupService(mainWriter: data.Writer, journalReferenceStore: data.Refs, timeProvider: _time);
        var backupRoot = Path.Combine(_root.FullName, "backups-h3-verify");
        var dropped = await backupService.CreateBackupAsync(Request(data, backupRoot, "gen-dropped"));
        var shifted = await backupService.CreateBackupAsync(Request(data, backupRoot, "gen-shifted"));

        // A self-consistent manifest (digest recomputed) that silently drops a journal the database commits.
        var droppedTip = dropped.Manifest.JournalTips[0];
        File.Delete(Path.Combine(dropped.BackupDirectoryPath, droppedTip.RelativePath));
        Directory.Delete(Path.GetDirectoryName(Path.Combine(dropped.BackupDirectoryPath, droppedTip.RelativePath))!);
        await RewriteManifestAsync(dropped.BackupDirectoryPath, dropped.Manifest with
        {
            Entries = [.. dropped.Manifest.Entries.Where(e => e.RelativePath != droppedTip.RelativePath)],
            JournalTips = [.. dropped.Manifest.JournalTips.Skip(1)],
        });

        var verifyDropped = await backupService.VerifyBackupAsync(dropped.BackupDirectoryPath);
        Assert.False(verifyDropped.IsValid);
        var droppedError = Assert.Single(verifyDropped.Errors);
        Assert.Contains($"commits journal '{droppedTip.ThreadId.Value}/{droppedTip.Generation.Value}'", droppedError, StringComparison.Ordinal);
        Assert.Contains("manifest has no journal tip", droppedError, StringComparison.Ordinal);

        // A manifest whose tip disagrees with journal_refs (same bytes, wrong seq).
        var shiftedTip = shifted.Manifest.JournalTips[1];
        await RewriteManifestAsync(shifted.BackupDirectoryPath, shifted.Manifest with
        {
            JournalTips = [shifted.Manifest.JournalTips[0], shiftedTip with { Seq = shiftedTip.Seq - 1 }],
        });

        var verifyShifted = await backupService.VerifyBackupAsync(shifted.BackupDirectoryPath);
        Assert.False(verifyShifted.IsValid);
        Assert.Contains("does not match backed-up 'noe.db' journal_refs", Assert.Single(verifyShifted.Errors), StringComparison.Ordinal);

        // Restore refuses both before touching the target.
        foreach (var backup in new[] { dropped.BackupDirectoryPath, shifted.BackupDirectoryPath })
        {
            var target = Path.Combine(_root.FullName, "restored-" + Path.GetFileName(backup));
            await Assert.ThrowsAsync<BackupVerificationException>(async () =>
                await new RestoreService(backupService, timeProvider: _time).RestoreAsync(new RestoreRequest { BackupDir = backup, TargetDataDir = target }));
            Assert.False(Path.Exists(target));
            AssertNoRestoreLeftovers(_root.FullName);
        }
    }

    // ---- RDUR-B10 ----------------------------------------------------------------------------------------------

    [Fact]
    public async Task Restore_rejects_overlapping_backup_and_target_paths_without_deleting_the_backup()
    {
        var data = await CreateMigratedDatasetAsync("b10");
        var backupService = new BackupService(mainWriter: data.Writer, journalReferenceStore: data.Refs, timeProvider: _time);
        var backupRoot = Path.Combine(_root.FullName, "backups-b10");
        var created = await backupService.CreateBackupAsync(Request(data, backupRoot, "gen-b10"));
        string backupDir = created.BackupDirectoryPath;

        string rootAlias = Path.Combine(_root.FullName, "alias-of-backups");
        Directory.CreateSymbolicLink(rootAlias, backupRoot);
        string backupAlias = Path.Combine(_root.FullName, "alias-of-backup");
        Directory.CreateSymbolicLink(backupAlias, backupDir);

        var cases = new (string Name, string BackupDir, string Target)[]
        {
            ("target equals backup", backupDir, backupDir),
            ("target equals backup, unnormalized", backupDir, Path.Combine(backupDir, "journals", "..") + Path.DirectorySeparatorChar),
            ("target inside backup", backupDir, Path.Combine(backupDir, "restored")),
            ("backup inside target", backupDir, backupRoot),
            ("backup inside target, two levels", backupDir, _root.FullName),
            ("target equals backup through a symlinked parent", backupDir, Path.Combine(rootAlias, Path.GetFileName(backupDir))),
            ("target inside backup through a symlinked parent", backupDir, Path.Combine(rootAlias, Path.GetFileName(backupDir), "nested", "data")),
            ("target is a symlink to the backup", backupDir, backupAlias),
            ("backup read through a symlinked parent, target inside it", Path.Combine(rootAlias, Path.GetFileName(backupDir)), Path.Combine(backupDir, "restored")),
        };

        var restoreService = new RestoreService(backupService, timeProvider: _time);
        foreach (var (name, backup, target) in cases)
        {
            foreach (bool forceEmpty in new[] { false, true })
            {
                var error = await Record.ExceptionAsync(async () => await restoreService.RestoreAsync(new RestoreRequest
                {
                    BackupDir = backup,
                    TargetDataDir = target,
                    ForceEmpty = forceEmpty,
                }));
                Assert.True(error is BackupSecurityException, $"{name} (ForceEmpty={forceEmpty}): expected BackupSecurityException, got {error?.GetType().Name ?? "no exception"}");

                var verify = await backupService.VerifyBackupAsync(backupDir);
                Assert.True(verify.IsValid, $"{name}: {string.Join("; ", verify.Errors)}");
                Assert.False(Directory.Exists(Path.Combine(backupDir, "restored")));
                AssertNoRestoreLeftovers(_root.FullName);
                AssertNoRestoreLeftovers(backupRoot);
                AssertNoRestoreLeftovers(backupDir);
            }
        }

        // A sibling whose name merely starts with the backup's name is not nested.
        var sibling = await restoreService.RestoreAsync(new RestoreRequest { BackupDir = backupDir, TargetDataDir = backupDir + "-restored" });
        Assert.True(sibling.IntegrityCheckPassed);
        Assert.True((await backupService.VerifyBackupAsync(backupDir)).IsValid);
    }

    // ---- RDUR-H1 -----------------------------------------------------------------------------------------------

    [Theory]
    [InlineData("missing", false)]
    [InlineData("empty", false)]
    [InlineData("non-empty", true)]
    public async Task Failed_or_cancelled_restore_leaves_the_target_exactly_as_it_was(string targetState, bool forceEmpty)
    {
        var (backupService, backupDir) = await CreateMigratedBackupAsync("h1-fail-" + targetState);
        var target = Path.Combine(_root.FullName, "target-h1-" + targetState);
        if (targetState != "missing")
            Directory.CreateDirectory(target);
        if (targetState == "non-empty")
        {
            await File.WriteAllTextAsync(Path.Combine(target, "sentinel.txt"), "keep me");
            Directory.CreateDirectory(Path.Combine(target, "journals", "old"));
            await File.WriteAllTextAsync(Path.Combine(target, BackupService.MainDatabaseFileName), "previous node database");
        }

        string before = Snapshot(target);
        var restoreService = new RestoreService(backupService, timeProvider: _time);

        // 1. The hook fails after the staged noe.db was quarantined.
        var failing = new DelegateHook(_ => throw new InvalidOperationException("hook failed"));
        var hookError = await Assert.ThrowsAsync<InvalidOperationException>(async () => await restoreService.RestoreAsync(
            new RestoreRequest { BackupDir = backupDir, TargetDataDir = target, ForceEmpty = forceEmpty, QuarantineHook = failing }));
        Assert.Equal("hook failed", hookError.Message);
        Assert.Equal(before, Snapshot(target));
        AssertNoRestoreLeftovers(_root.FullName);

        // 2. The restore is cancelled after every artifact was staged.
        using var cts = new CancellationTokenSource();
        var cancelling = new DelegateHook(_ => cts.Cancel());
        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () => await restoreService.RestoreAsync(
            new RestoreRequest { BackupDir = backupDir, TargetDataDir = target, ForceEmpty = forceEmpty, QuarantineHook = cancelling },
            cts.Token));
        Assert.Equal(before, Snapshot(target));
        AssertNoRestoreLeftovers(_root.FullName);

        // 3. Cancelled before it started.
        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () => await restoreService.RestoreAsync(
            new RestoreRequest { BackupDir = backupDir, TargetDataDir = target, ForceEmpty = forceEmpty },
            new CancellationToken(canceled: true)));
        Assert.Equal(before, Snapshot(target));
        AssertNoRestoreLeftovers(_root.FullName);

        // A missing or empty target never holds a noe.db, so nothing unquarantined can be opened there.
        if (targetState != "non-empty")
            Assert.False(File.Exists(Path.Combine(target, BackupService.MainDatabaseFileName)));

        // The same request then succeeds and publishes a quarantined node.
        var restored = await restoreService.RestoreAsync(new RestoreRequest { BackupDir = backupDir, TargetDataDir = target, ForceEmpty = forceEmpty });
        AssertQuarantined(target, restored);
        Assert.False(File.Exists(Path.Combine(target, "sentinel.txt")));
        Assert.False(Directory.Exists(Path.Combine(target, "journals", "old")));
        AssertNoRestoreLeftovers(_root.FullName);
    }

    [Fact]
    public async Task Restore_runs_every_step_in_a_hidden_sibling_and_publishes_the_hooks_changes_atomically()
    {
        var (backupService, backupDir) = await CreateMigratedBackupAsync("h1-stage");
        var target = Path.Combine(_root.FullName, "target-h1-stage");
        RestoreQuarantineContext? seen = null;

        var hook = new DelegateHook(context =>
        {
            seen = context;
            // The target does not exist yet: the hook works on the staged data.
            Assert.False(Path.Exists(target));
            Assert.Equal(_root.FullName, Path.GetDirectoryName(context.TargetDataDir));
            Assert.StartsWith(RestoreService.StagingDirectoryPrefix, Path.GetFileName(context.TargetDataDir), StringComparison.Ordinal);
            Assert.Equal(target, context.PublishTargetDataDir);

            // quarantine.json, the cache marker and the SQLite quarantine are already in place when the hook runs.
            Assert.True(File.Exists(Path.Combine(context.TargetDataDir, RestoreQuarantineState.QuarantineFileName)));
            Assert.True(File.Exists(Path.Combine(context.TargetDataDir, RebuildableCacheMarker.MarkerFileName)));
            using (var conn = OpenReadOnly(Path.Combine(context.TargetDataDir, BackupService.MainDatabaseFileName)))
                Assert.Equal("true", Scalar(conn, "SELECT value FROM authority_local_state WHERE key = 'quarantined';"));

            File.WriteAllText(Path.Combine(context.TargetDataDir, "hook-registration.json"), "{}");
        });

        var restored = await new RestoreService(backupService, hook, _time).RestoreAsync(new RestoreRequest { BackupDir = backupDir, TargetDataDir = target });

        Assert.NotNull(seen);
        Assert.False(Directory.Exists(seen.TargetDataDir));
        Assert.True(File.Exists(Path.Combine(target, "hook-registration.json")));
        Assert.Equal(Path.Combine(target, RestoreQuarantineState.QuarantineFileName), restored.QuarantineFilePath);
        Assert.Equal(Path.Combine(target, RebuildableCacheMarker.MarkerFileName), restored.RebuildableCacheMarkerPath);
        AssertQuarantined(target, restored);
        AssertNoRestoreLeftovers(_root.FullName);
    }

    // ---- RDUR-H2 -----------------------------------------------------------------------------------------------

    [Fact]
    public async Task Restore_creates_authority_local_state_when_absent_so_the_quarantine_is_persisted_in_sqlite()
    {
        var dataDir = Path.Combine(_root.FullName, "h2");
        Directory.CreateDirectory(dataDir);
        Execute(Path.Combine(dataDir, BackupService.MainDatabaseFileName), """
            CREATE TABLE effects (
                effect_id TEXT PRIMARY KEY,
                effect_state TEXT NOT NULL,
                failure_reason TEXT NULL,
                updated_at_ms INTEGER NOT NULL
            );
            INSERT INTO effects VALUES ('eff-1', 'dispatched', NULL, 1);
            """);
        var backupService = new BackupService(timeProvider: _time);
        var created = await backupService.CreateBackupAsync(new BackupCreateRequest
        {
            SourceDataDir = dataDir,
            DestinationDir = Path.Combine(_root.FullName, "backups-h2"),
            GenerationId = "gen-h2",
            SourcePeerId = SourcePeer,
            SourceIncarnation = SourceIncarnation,
        });
        using (var backedUp = OpenReadOnly(Path.Combine(created.BackupDirectoryPath, BackupService.MainDatabaseFileName)))
            Assert.Equal(0L, Scalar(backedUp, "SELECT count(*) FROM sqlite_schema WHERE name = 'authority_local_state';"));

        var target = Path.Combine(_root.FullName, "restored-h2");
        var restored = await new RestoreService(backupService, timeProvider: _time).RestoreAsync(
            new RestoreRequest { BackupDir = created.BackupDirectoryPath, TargetDataDir = target });

        Assert.Equal(1, restored.QuarantinedEffectsCount);
        AssertQuarantined(target, restored);
        using var conn = OpenReadOnly(Path.Combine(target, BackupService.MainDatabaseFileName));
        // The ModeA key/value layout: STRICT, WITHOUT ROWID.
        Assert.Equal([1L, 1L], Row(conn, "SELECT strict, wr FROM pragma_table_list WHERE name = 'authority_local_state';"));
        Assert.Equal(["key", "value"], Column(conn, "SELECT name FROM pragma_table_info('authority_local_state') ORDER BY cid;"));
        Assert.Equal("outcome_unknown", Scalar(conn, "SELECT effect_state FROM effects WHERE effect_id = 'eff-1';"));
    }

    [Fact]
    public async Task Restore_fails_closed_on_an_unrecognized_authority_local_state_layout()
    {
        var dataDir = Path.Combine(_root.FullName, "h2-unknown");
        Directory.CreateDirectory(dataDir);
        Execute(Path.Combine(dataDir, BackupService.MainDatabaseFileName), """
            CREATE TABLE authority_local_state (setting TEXT NOT NULL, payload BLOB NULL);
            INSERT INTO authority_local_state VALUES ('mode', NULL);
            """);
        var backupService = new BackupService(timeProvider: _time);
        var created = await backupService.CreateBackupAsync(new BackupCreateRequest
        {
            SourceDataDir = dataDir,
            DestinationDir = Path.Combine(_root.FullName, "backups-h2-unknown"),
            GenerationId = "gen-h2-unknown",
            SourcePeerId = SourcePeer,
            SourceIncarnation = SourceIncarnation,
        });

        var target = Path.Combine(_root.FullName, "restored-h2-unknown");
        await Assert.ThrowsAsync<BackupVerificationException>(async () =>
            await new RestoreService(backupService, timeProvider: _time).RestoreAsync(
                new RestoreRequest { BackupDir = created.BackupDirectoryPath, TargetDataDir = target }));
        Assert.False(Path.Exists(target));
        AssertNoRestoreLeftovers(_root.FullName);
    }

    // ---- RDUR-M1 -----------------------------------------------------------------------------------------------

    [Fact]
    public async Task Backup_refuses_an_injected_writer_that_does_not_own_the_source_data_directory()
    {
        var a = await CreateMigratedDatasetAsync("m1-a");
        var b = await CreateMigratedDatasetAsync("m1-b");
        var backupRoot = Path.Combine(_root.FullName, "backups-m1");

        // Constructor-injected writer for A, request for B: A's noe.db must not be combined with B's journals.
        var ctorError = await Assert.ThrowsAsync<BackupSecurityException>(async () =>
            await new BackupService(mainWriter: a.Writer, journalReferenceStore: a.Refs, timeProvider: _time)
                .CreateBackupAsync(Request(b, backupRoot, "gen-m1-ctor")));
        Assert.Equal(a.Writer.DatabasePath, ctorError.OffendingPath);
        Assert.Contains(nameof(BackupCreateRequest.MainWriter), ctorError.Message, StringComparison.Ordinal);
        Assert.Contains(b.DataDir, ctorError.Message, StringComparison.Ordinal);

        // Per-request writer override for A, request for B.
        await Assert.ThrowsAsync<BackupSecurityException>(async () =>
            await new BackupService(timeProvider: _time).CreateBackupAsync(Request(b, backupRoot, "gen-m1-request") with { MainWriter = a.Writer }));

        // A stream writer for another directory is refused when noe-stream.db is backed up...
        var foreignStream = Track(new StreamSqliteWriterActor(Path.Combine(a.DataDir, BackupService.StreamDatabaseFileName), new CommitNotifier()));
        var streamError = await Assert.ThrowsAsync<BackupSecurityException>(async () =>
            await new BackupService(mainWriter: b.Writer, streamWriter: foreignStream, journalReferenceStore: b.Refs, timeProvider: _time)
                .CreateBackupAsync(Request(b, backupRoot, "gen-m1-stream") with { IncludeStreamDb = true }));
        Assert.Contains(nameof(BackupCreateRequest.StreamWriter), streamError.Message, StringComparison.Ordinal);

        // ...and every refusal happens before the barrier: no destination, no staging directory, no writer barrier taken.
        Assert.False(Path.Exists(backupRoot));

        // An unused stream writer (IncludeStreamDb = false) does not matter.
        var withoutStream = await new BackupService(mainWriter: b.Writer, streamWriter: foreignStream, journalReferenceStore: b.Refs, timeProvider: _time)
            .CreateBackupAsync(Request(b, backupRoot, "gen-m1-nostream"));
        Assert.False(withoutStream.Manifest.IncludesStreamDb);
        Assert.Equal(b.Journals.Count, withoutStream.Manifest.JournalTips.Count);

        // The owning writer reached through a symlinked parent of SourceDataDir is the same database (canonical comparison).
        var alias = Path.Combine(_root.FullName, "alias-of-root");
        Directory.CreateSymbolicLink(alias, _root.FullName);
        var throughAlias = await new BackupService(mainWriter: b.Writer, journalReferenceStore: b.Refs, timeProvider: _time)
            .CreateBackupAsync(Request(b, backupRoot, "gen-m1-alias") with { SourceDataDir = Path.Combine(alias, Path.GetFileName(b.DataDir)) });
        Assert.True(throughAlias.BarrierAcquired);
        Assert.Equal(withoutStream.Manifest.JournalTips, throughAlias.Manifest.JournalTips);
    }

    // ---- RDUR-M2 -----------------------------------------------------------------------------------------------

    [Fact]
    public async Task Backup_reads_local_peer_id_and_peer_incarnation_and_never_invents_a_missing_identity()
    {
        var data = await CreateMigratedDatasetAsync("m2");
        var service = new BackupService(mainWriter: data.Writer, journalReferenceStore: data.Refs, timeProvider: _time);
        var backupRoot = Path.Combine(_root.FullName, "backups-m2");
        BackupCreateRequest Bare(string generationId) => Request(data, backupRoot, generationId) with { SourcePeerId = null, SourceIncarnation = null };

        // The keys the pre-fix backup looked up ('peer_id', 'incarnation') are not the local identity: ModeAStore writes
        // 'local_peer_id' and restore writes 'peer_incarnation'.
        await ExecuteAsync(data.Writer, $"""
            INSERT INTO authority_local_state (key, value) VALUES ('peer_id', '{PeerId.New().Value}'), ('incarnation', '{PeerIncarnationId.New().Value}');
            """);

        var missing = await Assert.ThrowsAsync<BackupVerificationException>(async () => await service.CreateBackupAsync(Bare("gen-m2-missing")));
        Assert.Contains("'local_peer_id' is missing", missing.Message, StringComparison.Ordinal);
        Assert.Contains("'peer_incarnation' is missing", missing.Message, StringComparison.Ordinal);
        Assert.Contains(nameof(BackupCreateRequest.SourcePeerId), missing.Message, StringComparison.Ordinal);
        Assert.Contains(nameof(BackupCreateRequest.SourceIncarnation), missing.Message, StringComparison.Ordinal);
        Assert.Contains("Refusing to generate random source identifiers", missing.Message, StringComparison.Ordinal);

        // One explicit identifier does not license inventing the other.
        var onlyPeer = await Assert.ThrowsAsync<BackupVerificationException>(async () =>
            await service.CreateBackupAsync(Bare("gen-m2-only-peer") with { SourcePeerId = SourcePeer }));
        Assert.DoesNotContain(nameof(BackupCreateRequest.SourcePeerId), onlyPeer.Message, StringComparison.Ordinal);
        Assert.Contains(nameof(BackupCreateRequest.SourceIncarnation), onlyPeer.Message, StringComparison.Ordinal);

        // A supplied but empty identifier is refused up front.
        var emptyPeer = await Assert.ThrowsAsync<ArgumentException>(async () =>
            await service.CreateBackupAsync(Bare("gen-m2-empty-peer") with { SourcePeerId = default(PeerId), SourceIncarnation = SourceIncarnation }));
        Assert.Contains(nameof(BackupCreateRequest.SourcePeerId), emptyPeer.Message, StringComparison.Ordinal);
        var emptyIncarnation = await Assert.ThrowsAsync<ArgumentException>(async () =>
            await service.CreateBackupAsync(Bare("gen-m2-empty-incarnation") with { SourcePeerId = SourcePeer, SourceIncarnation = default(PeerIncarnationId) }));
        Assert.Contains(nameof(BackupCreateRequest.SourceIncarnation), emptyIncarnation.Message, StringComparison.Ordinal);
        Assert.Empty(Directory.EnumerateFileSystemEntries(backupRoot));

        // The persisted identity is read without caller input.
        await ExecuteAsync(data.Writer, $"""
            INSERT INTO authority_local_state (key, value) VALUES ('local_peer_id', '{SourcePeer.Value}'), ('peer_incarnation', '{SourceIncarnation.Value}');
            """);
        var created = await service.CreateBackupAsync(Bare("gen-m2-persisted"));
        Assert.Equal(SourcePeer, created.Manifest.SourcePeerId);
        Assert.Equal(SourceIncarnation, created.Manifest.SourceIncarnation);

        // A caller override of the incarnation is honored; a caller peer ID contradicting local_peer_id is refused.
        var otherIncarnation = PeerIncarnationId.New();
        var overridden = await service.CreateBackupAsync(Bare("gen-m2-override") with { SourceIncarnation = otherIncarnation });
        Assert.Equal(SourcePeer, overridden.Manifest.SourcePeerId);
        Assert.Equal(otherIncarnation, overridden.Manifest.SourceIncarnation);

        var foreignPeer = PeerId.New();
        var conflict = await Assert.ThrowsAsync<BackupVerificationException>(async () =>
            await service.CreateBackupAsync(Bare("gen-m2-conflict") with { SourcePeerId = foreignPeer }));
        Assert.Contains(foreignPeer.Value, conflict.Message, StringComparison.Ordinal);
        Assert.Contains(SourcePeer.Value, conflict.Message, StringComparison.Ordinal);

        Assert.Equal(
            [BackupService.BackupDirectoryPrefix + "gen-m2-override", BackupService.BackupDirectoryPrefix + "gen-m2-persisted"],
            Directory.EnumerateFileSystemEntries(backupRoot).Select(static p => Path.GetFileName(p)).Order(StringComparer.Ordinal).ToList());
    }

    // ---- R-RELDQ M7 --------------------------------------------------------------------------------------------

    [Fact]
    public async Task Restore_settles_the_canonical_in_flight_attempt_of_each_dispatched_effect_with_the_effect()
    {
        var data = await CreateMigratedDatasetAsync("m7");
        await ExecuteAsync(data.Writer, """
            INSERT INTO effects (effect_id, intent_key, effect_kind, project_id, effect_state, planned_term, dispatched_term, attempts,
                payload_json, payload_digest, correlation_id, external_idempotency_key, created_at_ms, updated_at_ms)
            VALUES ('eff-dispatched', 'sbx-delete:s1:1', 'sandbox.delete', 'proj-1', 'dispatched', 1, 1, 2, '{}', 'digest-dispatched',
                'corr-3', 'sbx-delete:s1:1', 1, 3);
            INSERT INTO effect_attempts (attempt_id, effect_id, attempt_number, authority_term, request_digest, response_code,
                response_digest, outcome, error_message, started_at_ms, completed_at_ms)
            VALUES
                ('att-d1', 'eff-dispatched', 1, 1, 'req-d1', NULL, NULL, 'retryable', 'timeout', 10, 11),
                ('att-d2', 'eff-dispatched', 2, 1, 'req-d2', NULL, NULL, 'dispatched', NULL, 20, NULL),
                ('att-c1', 'eff-confirmed', 1, 1, 'req-c1', 201, NULL, 'confirmed', NULL, 5, 6);
            """);
        var backupService = new BackupService(mainWriter: data.Writer, journalReferenceStore: data.Refs, timeProvider: _time);
        var created = await backupService.CreateBackupAsync(Request(data, Path.Combine(_root.FullName, "backups-m7"), "gen-m7"));

        var target = Path.Combine(_root.FullName, "restored-m7");
        var restored = await new RestoreService(backupService, timeProvider: _time).RestoreAsync(
            new RestoreRequest { BackupDir = created.BackupDirectoryPath, TargetDataDir = target });
        Assert.Equal(2, restored.QuarantinedEffectsCount);
        AssertQuarantined(target, restored);

        using var conn = OpenReadOnly(Path.Combine(target, BackupService.MainDatabaseFileName));
        Assert.Equal("outcome_unknown", Scalar(conn, "SELECT effect_state FROM effects WHERE effect_id = 'eff-dispatched';"));
        Assert.Equal(RestoreQuarantineState.RestoredFromBackupReason, Scalar(conn, "SELECT failure_reason FROM effects WHERE effect_id = 'eff-dispatched';"));

        // The canonical attempt (attempt_number = effects.attempts) is settled exactly as SqliteExecutionLedger recovery does.
        Assert.Equal(
            ["outcome_unknown", RestoreQuarantineState.RestoredFromBackupReason, Now.ToUnixTimeMilliseconds()],
            Row(conn, "SELECT outcome, error_message, completed_at_ms FROM effect_attempts WHERE attempt_id = 'att-d2';"));

        // Earlier and terminal attempts are untouched, and nothing is left in flight for ledger recovery to miss.
        Assert.Equal(["retryable", "timeout", 11L], Row(conn, "SELECT outcome, error_message, completed_at_ms FROM effect_attempts WHERE attempt_id = 'att-d1';"));
        Assert.Equal(["confirmed", null, 6L], Row(conn, "SELECT outcome, error_message, completed_at_ms FROM effect_attempts WHERE attempt_id = 'att-c1';"));
        Assert.Equal(0L, Scalar(conn, "SELECT count(*) FROM effect_attempts WHERE outcome = 'dispatched';"));
        Assert.Equal(0L, Scalar(conn, "SELECT count(*) FROM effects WHERE effect_state IN ('planned', 'dispatched');"));
    }

    // ---- ModeAStore round trip ---------------------------------------------------------------------------------

    [Fact]
    public async Task ModeA_node_backup_restores_into_a_quarantined_node_that_ModeAStore_and_the_ledger_read_cleanly()
    {
        var dataDir = Path.Combine(_root.FullName, "modea");
        await new NoeDbInitializer(timeProvider: _time).InitializeAsync(
            Path.Combine(dataDir, BackupService.MainDatabaseFileName), Path.Combine(_root.FullName, "modea-dbbackups"));
        var backupRoot = Path.Combine(_root.FullName, "backups-modea");

        BackupCreateResult created;
        EffectId dispatchedId;
        await using (var node = await OpenModeANodeAsync(dataDir))
        {
            var log = node.GetRequiredService<AnchorAuthorityLog>();
            Assert.True(log.IsAuthority);
            Assert.False(log.IsQuarantined);

            var ledger = node.GetRequiredService<SqliteExecutionLedger>();
            var dispatched = await ledger.PlanAsync(new(IntentKey.New(), "github.merge", default, "{}", ""));
            dispatchedId = (await ledger.MarkDispatchedAsync(dispatched.EffectId, AuthorityTerm.New())).EffectId;
            await ledger.PlanAsync(new(IntentKey.New(), "github.comment", default, "{}", ""));

            var backupService = new BackupService(mainWriter: node.GetRequiredService<MainSqliteWriterActor>(), timeProvider: _time);
            BackupCreateRequest ModeARequest(string generationId) => new()
            {
                SourceDataDir = dataDir,
                DestinationDir = backupRoot,
                GenerationId = generationId,
            };

            // ModeAStore persists local_peer_id but no incarnation: without the caller's, the backup fails instead of inventing one.
            var missing = await Assert.ThrowsAsync<BackupVerificationException>(async () => await backupService.CreateBackupAsync(ModeARequest("gen-modea-missing")));
            Assert.Contains("'peer_incarnation' is missing", missing.Message, StringComparison.Ordinal);
            Assert.DoesNotContain(nameof(BackupCreateRequest.SourcePeerId), missing.Message, StringComparison.Ordinal);
            Assert.Empty(Directory.EnumerateFileSystemEntries(backupRoot));

            created = await backupService.CreateBackupAsync(ModeARequest("gen-modea") with { SourceIncarnation = SourceIncarnation });
            Assert.True(created.BarrierAcquired);
            Assert.Equal(ModeAPeer, created.Manifest.SourcePeerId);
            Assert.Equal(SourceIncarnation, created.Manifest.SourceIncarnation);
        }

        var target = Path.Combine(_root.FullName, "restored-modea");
        var restored = await new RestoreService(new BackupService(timeProvider: _time), timeProvider: _time).RestoreAsync(
            new RestoreRequest { BackupDir = created.BackupDirectoryPath, TargetDataDir = target });
        Assert.Equal(2, restored.QuarantinedEffectsCount);
        Assert.Equal(ModeAPeer, restored.SourcePeerId);
        AssertQuarantined(target, restored);

        string restoredDb = Path.Combine(target, BackupService.MainDatabaseFileName);
        using (var conn = OpenReadOnly(restoredDb))
        {
            Assert.Equal(ModeAPeer.Value, Scalar(conn, "SELECT value FROM authority_local_state WHERE key = 'local_peer_id';"));
            Assert.Equal("outcome_unknown", Scalar(conn, $"SELECT effect_state FROM effects WHERE effect_id = '{dispatchedId.Value}';"));
            Assert.Equal("outcome_unknown", Scalar(conn, $"SELECT outcome FROM effect_attempts WHERE effect_id = '{dispatchedId.Value}' AND attempt_number = 1;"));
            Assert.Equal(0L, Scalar(conn, "SELECT count(*) FROM effect_attempts WHERE outcome = 'dispatched';"));
        }

        var reopened = await new NoeDbInitializer(timeProvider: _time).InitializeAsync(restoredDb, Path.Combine(_root.FullName, "restored-modea-dbbackups"));
        Assert.Empty(reopened.AppliedMigrations);

        await using (var node = await OpenModeANodeAsync(target))
        {
            // ModeAStore reads the restore quarantine (SQLite and quarantine.json) and refuses authority.
            var log = node.GetRequiredService<AnchorAuthorityLog>();
            Assert.True(log.IsQuarantined);
            Assert.Equal(RestoreQuarantineState.RestoredFromBackupReason, log.QuarantineReason);
            Assert.False(log.IsAuthority);

            // Ledger recovery finds no dispatched effect left, and the attempt is no longer stuck in 'dispatched'.
            var ledger = node.GetRequiredService<SqliteExecutionLedger>();
            Assert.Equal(0, await ledger.MarkAllNonTerminalUnknownAsync("post-restore recovery"));
            Assert.Equal(EffectState.OutcomeUnknown, (await ledger.GetEffectAsync(dispatchedId)).EffectState);

            // Backing up the restored node needs no caller input: both identifiers are persisted now.
            var again = await new BackupService(mainWriter: node.GetRequiredService<MainSqliteWriterActor>(), timeProvider: _time)
                .CreateBackupAsync(new BackupCreateRequest
                {
                    SourceDataDir = target,
                    DestinationDir = Path.Combine(_root.FullName, "backups-modea-restored"),
                    GenerationId = "gen-modea-restored",
                });
            Assert.Equal(ModeAPeer, again.Manifest.SourcePeerId);
            Assert.Equal(restored.NewIncarnation, again.Manifest.SourceIncarnation);
        }
    }

    // ---- R-REDATA H1: canonical paths through symlink targets containing ".." -----------------------------------

    [Fact]
    public void ResolveCanonicalPath_walks_a_symlink_target_component_by_component_instead_of_collapsing_dotdot_lexically()
    {
        if (OperatingSystem.IsWindows())
            return; // symlinks need elevated rights there

        string root = Canonical(Directory.CreateDirectory(Path.Combine(_root.FullName, "canon")).FullName);
        string deep = Directory.CreateDirectory(Path.Combine(root, "elsewhere", "deep")).FullName;
        string x = Directory.CreateDirectory(Path.Combine(root, "x")).FullName;
        Directory.CreateSymbolicLink(Path.Combine(x, "y"), deep);

        // /root/a -> /root/x/y/..  : the kernel resolves y first, so ".." leaves /root/elsewhere/deep, not /root/x/y.
        string a = Path.Combine(root, "a");
        Directory.CreateSymbolicLink(a, Path.Combine(x, "y") + Path.DirectorySeparatorChar + "..");
        Assert.EndsWith("..", new DirectoryInfo(a).LinkTarget, StringComparison.Ordinal);
        Assert.True(Directory.Exists(Path.Combine(a, "deep")), "the kernel resolves the link target through y");

        Assert.Equal(Path.Combine(root, "elsewhere"), Canonical(a));
        Assert.Equal(Path.Combine(root, "elsewhere", "deep", "missing.txt"), Canonical(Path.Combine(a, "deep", "missing.txt")));

        // A relative target is walked from the link's directory the same way.
        string b = Path.Combine(root, "b");
        Directory.CreateSymbolicLink(b, Path.Combine("x", "y", "..", "sibling"));
        Assert.Equal(Path.Combine(root, "elsewhere", "sibling"), Canonical(b));

        // Plain paths and a missing tail are unchanged; a link loop is refused.
        Assert.Equal(deep, Canonical(Path.Combine(x, "y")));
        Assert.Equal(Path.Combine(root, "nothing", "here"), Canonical(Path.Combine(root, "nothing", "here")));
        File.CreateSymbolicLink(Path.Combine(root, "loop1"), Path.Combine(root, "loop2"));
        File.CreateSymbolicLink(Path.Combine(root, "loop2"), Path.Combine(root, "loop1"));
        Assert.Throws<IOException>(() => Canonical(Path.Combine(root, "loop1", "child")));
    }

    [Fact]
    public async Task Restore_refuses_a_target_that_reaches_the_backup_through_a_symlink_target_with_dotdot()
    {
        if (OperatingSystem.IsWindows())
            return;

        var (backupService, backupDir) = await CreateMigratedBackupAsync("h1-dotdot");
        string backupsRoot = Path.GetDirectoryName(backupDir)!;
        string deep = Directory.CreateDirectory(Path.Combine(backupsRoot, "deep")).FullName;
        string x = Directory.CreateDirectory(Path.Combine(_root.FullName, "h1-dotdot-x")).FullName;
        Directory.CreateSymbolicLink(Path.Combine(x, "y"), deep);
        string alias = Path.Combine(_root.FullName, "h1-dotdot-alias");
        Directory.CreateSymbolicLink(alias, Path.Combine(x, "y") + Path.DirectorySeparatorChar + "..");

        // The kernel resolves <alias>/backup-<gen> to the backup itself; a lexical ".." collapse would say <x>/backup-<gen>.
        string target = Path.Combine(alias, Path.GetFileName(backupDir));
        Assert.True(File.Exists(Path.Combine(target, BackupManifest.ManifestFileName)));
        string before = Snapshot(backupDir);

        var restoreService = new RestoreService(backupService, timeProvider: _time);
        foreach (bool forceEmpty in new[] { false, true })
        {
            await Assert.ThrowsAsync<BackupSecurityException>(async () => await restoreService.RestoreAsync(
                new RestoreRequest { BackupDir = backupDir, TargetDataDir = target, ForceEmpty = forceEmpty }));
            Assert.Equal(before, Snapshot(backupDir));
            AssertNoRestoreLeftovers(backupsRoot);
        }

        Assert.True((await backupService.VerifyBackupAsync(backupDir)).IsValid);
    }

    // ---- R-REDATA M1 / M2 --------------------------------------------------------------------------------------

    [Fact]
    public async Task Restore_refuses_a_symlinked_target_even_when_it_dangles_and_never_writes_through_it()
    {
        if (OperatingSystem.IsWindows())
            return;

        var (backupService, backupDir) = await CreateMigratedBackupAsync("m1-link");
        string pointsTo = Path.Combine(_root.FullName, "m1-link-elsewhere");
        string dangling = Path.Combine(_root.FullName, "m1-link-dangling");
        File.CreateSymbolicLink(dangling, pointsTo);
        string emptyDir = Directory.CreateDirectory(Path.Combine(_root.FullName, "m1-link-empty")).FullName;
        string dirLink = Path.Combine(_root.FullName, "m1-link-to-empty");
        Directory.CreateSymbolicLink(dirLink, emptyDir);

        var restoreService = new RestoreService(backupService, timeProvider: _time);
        foreach (string target in new[] { dangling, dirLink })
        {
            foreach (bool forceEmpty in new[] { false, true })
            {
                await Assert.ThrowsAsync<BackupSecurityException>(async () => await restoreService.RestoreAsync(
                    new RestoreRequest { BackupDir = backupDir, TargetDataDir = target, ForceEmpty = forceEmpty }));
            }
        }

        Assert.Equal(pointsTo, new FileInfo(dangling).LinkTarget);
        Assert.False(Path.Exists(pointsTo));
        Assert.Empty(Directory.EnumerateFileSystemEntries(emptyDir));
        AssertNoRestoreLeftovers(_root.FullName);
    }

    [Theory]
    [InlineData(16, true)]  // EBUSY: a mount point
    [InlineData(18, true)]  // EXDEV: another device
    [InlineData(13, false)] // EACCES
    [InlineData(39, false)] // ENOTEMPTY
    [InlineData(5, false)]  // EIO
    [InlineData(0, false)]
    public void Only_mount_point_and_cross_device_errors_let_ForceEmpty_clear_the_target_in_place(int errno, bool expected)
    {
        if (OperatingSystem.IsWindows())
            return;

        var method = typeof(RestoreService).GetMethod("IsUnreplaceableDirectoryError", BindingFlags.NonPublic | BindingFlags.Static)!;
        Assert.Equal(expected, (bool)method.Invoke(null, [new IOException("rename failed", errno)])!);
        Assert.False((bool)method.Invoke(null, [new IOException("generic")])!);
    }

    [Fact]
    public void Cross_device_fallback_publish_moves_durable_copies_and_rolls_back_a_copy_whose_source_cannot_be_removed()
    {
        // Needs a second filesystem (tmpfs /dev/shm vs the temp directory) and a non-root user (for the permission failure).
        string? otherDevice = FindOtherDeviceDirectory();
        if (otherDevice is null || OperatingSystem.IsWindows() || Environment.UserName == "root")
            return;

        try
        {
            var moveInto = typeof(RestoreService).GetMethod("MoveStagedEntriesInto", BindingFlags.NonPublic | BindingFlags.Static)!;

            // 1. Success: every entry (file and nested directory) arrives across the device boundary; staging is emptied.
            string staging = Directory.CreateDirectory(Path.Combine(_root.FullName, "m2-staging-ok")).FullName;
            File.WriteAllText(Path.Combine(staging, RestoreQuarantineState.QuarantineFileName), "{}");
            Directory.CreateDirectory(Path.Combine(staging, "journals", "thr-1"));
            File.WriteAllText(Path.Combine(staging, "journals", "thr-1", "1.jsonl"), "frame");
            string target = Directory.CreateDirectory(Path.Combine(otherDevice, "ok")).FullName;
            moveInto.Invoke(null, [staging, target]);
            Assert.Equal("{}", File.ReadAllText(Path.Combine(target, RestoreQuarantineState.QuarantineFileName)));
            Assert.Equal("frame", File.ReadAllText(Path.Combine(target, "journals", "thr-1", "1.jsonl")));
            Assert.Empty(Directory.EnumerateFileSystemEntries(staging));

            // 2. The directory copy completes but its source cannot be deleted: the copy is rolled back with the rest.
            string failing = Directory.CreateDirectory(Path.Combine(_root.FullName, "m2-staging-fail")).FullName;
            File.WriteAllText(Path.Combine(failing, "a.txt"), "a");
            string locked = Directory.CreateDirectory(Path.Combine(failing, "journals", "thr-1")).FullName;
            File.WriteAllText(Path.Combine(locked, "1.jsonl"), "frame");
            File.SetUnixFileMode(locked, UnixFileMode.UserRead | UnixFileMode.UserExecute);
            string emptyTarget = Directory.CreateDirectory(Path.Combine(otherDevice, "fail")).FullName;
            try
            {
                var error = Assert.Throws<TargetInvocationException>(() => moveInto.Invoke(null, [failing, emptyTarget]));
                Assert.True(error.InnerException is UnauthorizedAccessException or IOException, error.InnerException?.ToString());
                Assert.Empty(Directory.EnumerateFileSystemEntries(emptyTarget));
            }
            finally
            {
                File.SetUnixFileMode(locked, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
            }
        }
        finally
        {
            Directory.Delete(otherDevice, recursive: true);
        }
    }

    // ---- R-REDATA L2 / L3 / R-REMESH4 --------------------------------------------------------------------------

    [Fact]
    public async Task A_malformed_journal_refs_row_fails_the_backup_and_its_verification_instead_of_falling_back_to_an_older_tip()
    {
        var data = await CreateMigratedDatasetAsync("l2");
        var backupService = new BackupService(mainWriter: data.Writer, journalReferenceStore: data.Refs, timeProvider: _time);
        var good = await backupService.CreateBackupAsync(Request(data, Path.Combine(_root.FullName, "l2-backups"), "gen-l2-good"));

        // A newer frame row of journal A whose digest is not a SHA-256: skipping it would make the previous seq the "tip".
        var tipA = data.Journals[0];
        string malformed = $"""
            INSERT INTO journal_refs (thread_id, generation, seq, frame_id, owner_epoch, byte_end, frame_sha256, prev_sha256,
                recovered_orphan, committed_at_ms)
            VALUES ('{tipA.ThreadId.Value}', {tipA.Generation.Value}, {tipA.Reference.Seq + 1}, 'frame-bad', 1,
                {tipA.Reference.ByteEnd + 10}, 'not-a-sha256', NULL, 0, 1);
            """;
        await ExecuteAsync(data.Writer, malformed);

        var backupRoot = Path.Combine(_root.FullName, "l2-backups-bad");
        var error = await Assert.ThrowsAsync<BackupVerificationException>(async () =>
            await backupService.CreateBackupAsync(Request(data, backupRoot, "gen-l2-bad")));
        Assert.Contains("malformed journal_refs row", error.Message, StringComparison.Ordinal);
        Assert.Empty(Directory.EnumerateFileSystemEntries(backupRoot));

        // The same row inside a backup's noe.db (manifest resealed around it) fails verification and restore.
        string backedUpDb = Path.Combine(good.BackupDirectoryPath, BackupService.MainDatabaseFileName);
        Execute(backedUpDb, malformed);
        var mainEntry = good.Manifest.Entries.Single(e => e.RelativePath == BackupService.MainDatabaseFileName);
        var (size, digest) = (new FileInfo(backedUpDb).Length, Sha256Digest.Compute(await File.ReadAllBytesAsync(backedUpDb)));
        await RewriteManifestAsync(good.BackupDirectoryPath, good.Manifest with
        {
            Entries = [.. good.Manifest.Entries.Select(e => e == mainEntry ? e with { SizeBytes = size, Sha256 = digest } : e)],
        });

        var verify = await backupService.VerifyBackupAsync(good.BackupDirectoryPath);
        Assert.False(verify.IsValid);
        Assert.Contains(verify.Errors, e => e.Contains("malformed journal_refs row", StringComparison.Ordinal));
        await Assert.ThrowsAsync<BackupVerificationException>(async () => await new RestoreService(backupService, timeProvider: _time)
            .RestoreAsync(new RestoreRequest { BackupDir = good.BackupDirectoryPath, TargetDataDir = Path.Combine(_root.FullName, "l2-restored") }));
        Assert.False(Directory.Exists(Path.Combine(_root.FullName, "l2-restored")));
    }

    [Fact]
    public async Task VerifyBackup_rejects_a_journal_tip_whose_path_is_not_its_own_thread_and_generation()
    {
        var (backupService, backupDir) = await CreateMigratedBackupAsync("l3");
        var manifest = (await backupService.VerifyBackupAsync(backupDir)).Manifest!;
        Assert.Equal(2, manifest.JournalTips.Count);

        // Tip 0 keeps its own thread/generation/seq/digest but points at tip 1's artifact.
        var tips = manifest.JournalTips.ToArray();
        tips[0] = tips[0] with { RelativePath = tips[1].RelativePath };
        await RewriteManifestAsync(backupDir, manifest with { JournalTips = tips });

        var verify = await backupService.VerifyBackupAsync(backupDir);
        Assert.False(verify.IsValid);
        string expected = $"journals/{tips[0].ThreadId.Value}/{tips[0].Generation.Value}.jsonl";
        Assert.Contains(verify.Errors, e => e.Contains($"points at '{tips[1].RelativePath}', expected '{expected}'", StringComparison.Ordinal));
    }

    [Theory]
    [InlineData("journals/thr-hardening-a/1.jsonl.pending")]
    [InlineData("journals/thr-hardening-a/1.jsonl.PENDING.tmp")]
    public async Task A_manifested_transient_pending_marker_fails_verification_and_is_never_restored(string relativePath)
    {
        var (backupService, backupDir) = await CreateMigratedBackupAsync("pending-" + relativePath.Length);
        var manifest = (await backupService.VerifyBackupAsync(backupDir)).Manifest!;
        string file = Path.Combine(backupDir, relativePath.Replace('/', Path.DirectorySeparatorChar));
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        await File.WriteAllTextAsync(file, "pending");
        var entry = new BackupManifestEntry(relativePath, BackupArtifactKind.Journal, new FileInfo(file).Length,
            Sha256Digest.Compute(await File.ReadAllBytesAsync(file)));
        await RewriteManifestAsync(backupDir, manifest with { Entries = [.. manifest.Entries, entry] });

        var verify = await backupService.VerifyBackupAsync(backupDir);
        Assert.False(verify.IsValid);
        Assert.Contains(verify.Errors, e => e.Contains("transient journal pending marker", StringComparison.Ordinal));

        var target = Path.Combine(_root.FullName, "pending-restored-" + relativePath.Length);
        await Assert.ThrowsAsync<BackupVerificationException>(async () => await new RestoreService(backupService, timeProvider: _time)
            .RestoreAsync(new RestoreRequest { BackupDir = backupDir, TargetDataDir = target }));
        Assert.False(Directory.Exists(target));
    }

    // ---- R-REAUTH2 M7: outstanding attempts of effects already marked unknown ----------------------------------

    [Fact]
    public async Task Restore_closes_outstanding_attempts_of_unknown_effects_and_never_rewrites_a_settled_attempt()
    {
        var data = await CreateMigratedDatasetAsync("m7-edge");
        await ExecuteAsync(data.Writer, """
            INSERT INTO effects (effect_id, intent_key, effect_kind, project_id, effect_state, planned_term, dispatched_term, attempts,
                payload_json, payload_digest, correlation_id, external_idempotency_key, failure_reason, created_at_ms, updated_at_ms)
            VALUES
                ('eff-unknown', 'k-unknown', 'github.merge', 'proj-1', 'outcome_unknown', 1, 1, 1, '{}', 'd-u', 'c-u', 'k-unknown', 'crash', 1, 3),
                ('eff-legacy-unknown', 'k-legacy', 'github.merge', 'proj-1', 'unknown', 1, 1, 1, '{}', 'd-l', 'c-l', 'k-legacy', NULL, 1, 3),
                ('eff-settled', 'k-settled', 'github.merge', 'proj-1', 'dispatched', 1, 1, 1, '{}', 'd-s', 'c-s', 'k-settled', NULL, 1, 3),
                ('eff-stamped', 'k-stamped', 'github.merge', 'proj-1', 'dispatched', 1, 1, 1, '{}', 'd-t', 'c-t', 'k-stamped', NULL, 1, 3);
            INSERT INTO effect_attempts (attempt_id, effect_id, attempt_number, authority_term, request_digest, response_code,
                response_digest, outcome, error_message, started_at_ms, completed_at_ms)
            VALUES
                ('att-unknown', 'eff-unknown', 1, 1, 'r-u', NULL, NULL, 'dispatched', NULL, 10, NULL),
                ('att-legacy', 'eff-legacy-unknown', 1, 1, 'r-l', NULL, NULL, 'dispatched', NULL, 10, NULL),
                ('att-settled', 'eff-settled', 1, 1, 'r-s', 503, NULL, 'retryable', 'upstream 503', 10, 11),
                ('att-stamped', 'eff-stamped', 1, 1, 'r-t', NULL, NULL, 'dispatched', NULL, 10, 15);
            """);
        var backupService = new BackupService(mainWriter: data.Writer, journalReferenceStore: data.Refs, timeProvider: _time);
        var created = await backupService.CreateBackupAsync(Request(data, Path.Combine(_root.FullName, "m7-edge-backups"), "gen-m7-edge"));

        var target = Path.Combine(_root.FullName, "m7-edge-restored");
        var restored = await new RestoreService(backupService, timeProvider: _time).RestoreAsync(
            new RestoreRequest { BackupDir = created.BackupDirectoryPath, TargetDataDir = target });
        Assert.Equal(3, restored.QuarantinedEffectsCount); // eff-planned, eff-settled, eff-stamped

        long now = Now.ToUnixTimeMilliseconds();
        string reason = RestoreQuarantineState.RestoredFromBackupReason;
        using var conn = OpenReadOnly(Path.Combine(target, BackupService.MainDatabaseFileName));
        Assert.Equal(["outcome_unknown", reason, now], Row(conn, "SELECT outcome, error_message, completed_at_ms FROM effect_attempts WHERE attempt_id = 'att-unknown';"));
        Assert.Equal(["outcome_unknown", reason, now], Row(conn, "SELECT outcome, error_message, completed_at_ms FROM effect_attempts WHERE attempt_id = 'att-legacy';"));
        Assert.Equal(["retryable", "upstream 503", 11L], Row(conn, "SELECT outcome, error_message, completed_at_ms FROM effect_attempts WHERE attempt_id = 'att-settled';"));
        Assert.Equal(["outcome_unknown", reason, 15L], Row(conn, "SELECT outcome, error_message, completed_at_ms FROM effect_attempts WHERE attempt_id = 'att-stamped';"));
        Assert.Equal(0L, Scalar(conn, "SELECT count(*) FROM effect_attempts WHERE outcome = 'dispatched';"));

        // The already-unknown effect keeps its own failure reason; the dispatched ones are quarantined by this restore.
        Assert.Equal(["outcome_unknown", "crash"], Row(conn, "SELECT effect_state, failure_reason FROM effects WHERE effect_id = 'eff-unknown';"));
        Assert.Equal(["outcome_unknown", reason], Row(conn, "SELECT effect_state, failure_reason FROM effects WHERE effect_id = 'eff-settled';"));
    }

    // ---- R-REAUTH2 H1: an ordinary quarantine survives the restore quarantine ----------------------------------

    [Fact]
    public async Task ModeA_ordinary_quarantine_survives_backup_restore_and_the_restore_quarantine_clear()
    {
        var dataDir = Path.Combine(_root.FullName, "h1-ordinary");
        await new NoeDbInitializer(timeProvider: _time).InitializeAsync(
            Path.Combine(dataDir, BackupService.MainDatabaseFileName), Path.Combine(_root.FullName, "h1-ordinary-dbbackups"));

        BackupCreateResult created;
        await using (var node = await OpenModeANodeAsync(dataDir))
        {
            var log = node.GetRequiredService<AnchorAuthorityLog>();
            await log.QuarantineAsync("operator hold: disk replaced");
            Assert.True(log.IsQuarantined);
            Assert.Equal("operator hold: disk replaced", log.QuarantineReason);

            created = await new BackupService(mainWriter: node.GetRequiredService<MainSqliteWriterActor>(), timeProvider: _time)
                .CreateBackupAsync(new BackupCreateRequest
                {
                    SourceDataDir = dataDir,
                    DestinationDir = Path.Combine(_root.FullName, "h1-ordinary-backups"),
                    GenerationId = "gen-h1-ordinary",
                    SourceIncarnation = SourceIncarnation,
                });
        }

        var target = Path.Combine(_root.FullName, "h1-ordinary-restored");
        var restored = await new RestoreService(new BackupService(timeProvider: _time), timeProvider: _time).RestoreAsync(
            new RestoreRequest { BackupDir = created.BackupDirectoryPath, TargetDataDir = target });
        AssertQuarantined(target, restored);

        string restoredDb = Path.Combine(target, BackupService.MainDatabaseFileName);
        using (var conn = OpenReadOnly(restoredDb))
        {
            // The ordinary reason is its own fence key now, next to the restore quarantine.
            Assert.Equal("operator hold: disk replaced", Scalar(conn, $"SELECT value FROM authority_local_state WHERE key = '{RestoreService.OrdinaryQuarantineReasonKey}';"));
            Assert.Equal("true", Scalar(conn, $"SELECT value FROM authority_local_state WHERE key = '{RestoreService.RestoreQuarantinedKey}';"));
        }

        await new NoeDbInitializer(timeProvider: _time).InitializeAsync(restoredDb, Path.Combine(_root.FullName, "h1-ordinary-restored-dbbackups"));
        await using (var node = await OpenModeANodeAsync(target))
        {
            var log = node.GetRequiredService<AnchorAuthorityLog>();
            Assert.True(log.IsQuarantined);
            Assert.Equal(RestoreQuarantineState.RestoredFromBackupReason, log.QuarantineReason);

            // Clearing the restore quarantine must not lift the operator's quarantine.
            Assert.True(await log.ClearRestoreQuarantineAsync("restore reconciled", stepUpVerified: true));
            Assert.True(log.IsQuarantined);
            Assert.Equal("operator hold: disk replaced", log.QuarantineReason);
            Assert.False(log.IsAuthority);
        }

        using (var conn = OpenReadOnly(restoredDb))
        {
            Assert.Equal("true", Scalar(conn, "SELECT value FROM authority_local_state WHERE key = 'quarantined';"));
            Assert.Equal("operator hold: disk replaced", Scalar(conn, "SELECT value FROM authority_local_state WHERE key = 'quarantine_reason';"));
            Assert.Equal("false", Scalar(conn, $"SELECT value FROM authority_local_state WHERE key = '{RestoreService.RestoreQuarantinedKey}';"));
        }
    }

    /// <summary>
    /// Backed-up <c>authority_local_state</c> keys (<c>key=value;...</c>, <c>-</c> for none) and the
    /// <c>ordinary_quarantine_reason</c> the restored database must hold (<c>null</c>: none, or empty).
    /// </summary>
    [Theory]
    [InlineData("ordinary_quarantine_reason=kept verbatim;quarantined=true;quarantine_reason=something else", "kept verbatim")]
    [InlineData("authority_quarantine_reason=legacy hold;quarantined=true;quarantine_reason=legacy hold", "legacy hold")]
    [InlineData("ordinary_quarantine_reason=;authority_quarantine_reason=legacy hold;quarantined=false", "legacy hold")]
    [InlineData("quarantined=true;quarantine_reason=disk failure", "disk failure")]
    [InlineData("quarantined=1;quarantine_reason=disk failure;restore_quarantined=true", "disk failure")]
    [InlineData("ordinary_quarantine_reason=;quarantined=true;quarantine_reason=disk failure", "disk failure")]
    [InlineData("quarantined=true;quarantine_reason=", RestoreService.PriorQuarantineReason)]
    [InlineData("quarantined=true", RestoreService.PriorQuarantineReason)]
    [InlineData("quarantined=true;quarantine_reason=restored_from_backup", RestoreService.PriorQuarantineReason)]
    [InlineData("quarantined=true;quarantine_reason=restored_from_backup;restore_quarantined=true", null)]
    [InlineData("quarantined=true;quarantine_reason=;restore_quarantined=true", null)]
    [InlineData("quarantined=false;quarantine_reason=", null)]
    [InlineData("quarantined=0;quarantine_reason=old reason", null)]
    [InlineData("authority_quarantine_reason=;quarantined=FALSE", null)]
    [InlineData("-", null)]
    public async Task Restore_keeps_an_already_active_ordinary_quarantine_as_its_own_fence(string seeded, string? expectedOrdinary)
    {
        string name = "h1-kv-" + Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(seeded)))[..12];
        var data = await CreateMigratedDatasetAsync(name);
        if (seeded != "-")
        {
            foreach (var pair in seeded.Split(';'))
            {
                var (key, value) = (pair[..pair.IndexOf('=')], pair[(pair.IndexOf('=') + 1)..]);
                await ExecuteAsync(data.Writer, $"INSERT INTO authority_local_state (key, value) VALUES ('{key}', '{value}');");
            }
        }

        var backupService = new BackupService(mainWriter: data.Writer, journalReferenceStore: data.Refs, timeProvider: _time);
        var created = await backupService.CreateBackupAsync(Request(data, Path.Combine(_root.FullName, name + "-backups"), "gen-" + name));
        var target = Path.Combine(_root.FullName, name + "-restored");
        var restored = await new RestoreService(backupService, timeProvider: _time).RestoreAsync(
            new RestoreRequest { BackupDir = created.BackupDirectoryPath, TargetDataDir = target });
        AssertQuarantined(target, restored);

        using var conn = OpenReadOnly(Path.Combine(target, BackupService.MainDatabaseFileName));
        Assert.Equal(expectedOrdinary, Scalar(conn, $"SELECT nullif(value, '') FROM authority_local_state WHERE key = '{RestoreService.OrdinaryQuarantineReasonKey}';"));
        Assert.Equal("true", Scalar(conn, $"SELECT value FROM authority_local_state WHERE key = '{RestoreService.RestoreQuarantinedKey}';"));

        // The legacy key is read, never written or removed.
        string? legacySeed = seeded.Split(';').Where(p => p.StartsWith(RestoreService.LegacyOrdinaryQuarantineReasonKey + "=", StringComparison.Ordinal))
            .Select(p => p[(p.IndexOf('=') + 1)..]).SingleOrDefault();
        Assert.Equal(legacySeed, Scalar(conn, $"SELECT value FROM authority_local_state WHERE key = '{RestoreService.LegacyOrdinaryQuarantineReasonKey}';"));
    }

    // ---- Helpers -----------------------------------------------------------------------------------------------

    private sealed record JournalTipRef(ThreadId ThreadId, JournalGeneration Generation, JournalReference Reference);

    private sealed record MigratedDataset(
        string DataDir,
        string DbPath,
        MainSqliteWriterActor Writer,
        SqliteJournalReferenceStore Refs,
        ThreadJournalStore JournalStore,
        IReadOnlyList<JournalTipRef> Journals);

    /// <summary>
    /// A data directory as Noe runs it: <c>noe.db</c> migrated by <see cref="NoeDbInitializer"/>, journal references in the
    /// migrated <c>journal_refs</c> through <see cref="SqliteJournalReferenceStore"/>, two journals (one with an
    /// uncommitted tail) and two effects.
    /// </summary>
    private async Task<MigratedDataset> CreateMigratedDatasetAsync(string name)
    {
        var dataDir = Path.Combine(_root.FullName, name);
        var dbPath = Path.Combine(dataDir, BackupService.MainDatabaseFileName);
        await new NoeDbInitializer(timeProvider: _time).InitializeAsync(dbPath, Path.Combine(_root.FullName, name + "-dbbackups"));

        var writer = Track(new MainSqliteWriterActor(dbPath, new CommitNotifier()));
        var refs = new SqliteJournalReferenceStore(writer, timeProvider: _time);
        await refs.EnsureSchemaAsync();
        var journals = new ThreadJournalStore(new JournalStorageOptions { DataDirectory = dataDir }, refs);

        await writer.ExecuteAsync(async (unit, ct) =>
        {
            await using var cmd = unit.Connection.CreateCommand();
            cmd.Transaction = unit.Transaction;
            cmd.CommandText = """
                INSERT INTO effects (effect_id, intent_key, effect_kind, project_id, effect_state, planned_term, attempts, payload_json,
                    payload_digest, correlation_id, external_idempotency_key, created_at_ms, updated_at_ms)
                VALUES
                    ('eff-planned', 'merge:repo:1', 'github.merge', 'proj-1', 'planned', 1, 0, '{}', 'digest-planned', 'corr-1', 'merge:repo:1', 1, 1),
                    ('eff-confirmed', 'comment:1', 'github.comment', 'proj-1', 'confirmed', 1, 1, '{}', 'digest-confirmed', 'corr-2', 'comment:1', 1, 2);
                """;
            await cmd.ExecuteNonQueryAsync(ct);
            return 0;
        });

        var threadA = new ThreadId("thr-hardening-a");
        var genA = JournalGeneration.New();
        await journals.AppendAsync(threadA, genA, OwnerEpoch.New(), """{"role":"user","text":"hello"}""");
        var a = await journals.AppendAsync(threadA, genA, OwnerEpoch.New(), """{"role":"assistant","text":"world"}""");
        await File.AppendAllTextAsync(journals.GetJournalPath(threadA, genA), """{"v":1,"UNCOMMITTED_TAIL":true""");

        var threadB = new ThreadId("thr-hardening-b");
        var genB = new JournalGeneration(2);
        var b = await journals.AppendBatchAsync(threadB, genB, OwnerEpoch.New(),
        [
            new JournalFrameInput("""{"n":1}"""),
            new JournalFrameInput("""{"n":2}"""),
            new JournalFrameInput("""{"n":3}"""),
        ]);

        return new MigratedDataset(dataDir, dbPath, writer, refs, journals,
        [
            new JournalTipRef(threadA, genA, a.Reference),
            new JournalTipRef(threadB, genB, b.Reference),
        ]);
    }

    private async Task<(BackupService Service, string BackupDir)> CreateMigratedBackupAsync(string name)
    {
        var data = await CreateMigratedDatasetAsync(name);
        var backupService = new BackupService(mainWriter: data.Writer, journalReferenceStore: data.Refs, timeProvider: _time);
        var created = await backupService.CreateBackupAsync(Request(data, Path.Combine(_root.FullName, name + "-backups"), "gen-" + name));
        return (backupService, created.BackupDirectoryPath);
    }

    private static BackupCreateRequest Request(MigratedDataset data, string destination, string generationId) => new()
    {
        SourceDataDir = data.DataDir,
        DestinationDir = destination,
        GenerationId = generationId,
        SourcePeerId = SourcePeer,
        SourceIncarnation = SourceIncarnation,
    };

    /// <summary>
    /// A Mode A anchor as Noe hosts it: writers on <paramref name="dataDir"/>, <see cref="AnchorAuthorityLog"/> initialized
    /// (<c>ModeAStore.Initialize</c>) and the D07 ledger schema in place.
    /// </summary>
    private async Task<ServiceProvider> OpenModeANodeAsync(string dataDir)
    {
        var provider = new ServiceCollection()
            .AddSingleton<TimeProvider>(_time)
            .AddNoeSqliteWriters(dataDir, new() { TimeProvider = _time })
            .AddNoeAuthorityModeA(new ModeAOptions(ModeAPeer, NodeRole.Anchor, ModeAPeer, peer => peer == ModeAPeer ? NodeRole.Anchor : null))
            .AddNoeLedger()
            .BuildServiceProvider();
        try
        {
            await provider.GetServices<IHostedService>().OfType<AnchorAuthorityLog>().Single().InitializeAsync();
            await provider.GetRequiredService<LedgerSchemaInitializer>().InitializeAsync();
            return provider;
        }
        catch
        {
            await provider.DisposeAsync();
            throw;
        }
    }

    private static async Task ExecuteAsync(MainSqliteWriterActor writer, string sql) =>
        await writer.ExecuteAsync(async (unit, ct) =>
        {
            await using var cmd = unit.Connection.CreateCommand();
            cmd.Transaction = unit.Transaction;
            cmd.CommandText = sql;
            await cmd.ExecuteNonQueryAsync(ct);
            return 0;
        });

    private T Track<T>(T writer) where T : IAsyncDisposable
    {
        _writers.Add(writer);
        return writer;
    }

    private static string TipRowSha(string dbPath, ThreadId threadId, JournalGeneration generation)
    {
        using var conn = OpenReadOnly(dbPath);
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT frame_sha256 FROM journal_refs WHERE thread_id = $t AND generation = $g ORDER BY seq DESC LIMIT 1;";
        cmd.Parameters.AddWithValue("$t", threadId.Value);
        cmd.Parameters.AddWithValue("$g", generation.Value);
        return (string)cmd.ExecuteScalar()!;
    }

    private static async Task RewriteManifestAsync(string backupDir, BackupManifest manifest)
    {
        var resealed = manifest with { ManifestDigest = manifest.RecomputeDigest() };
        var json = NoeJsonConventions.Canonicalize(JsonSerializer.Serialize(resealed, NoeJsonConventions.Options));
        await File.WriteAllBytesAsync(Path.Combine(backupDir, BackupManifest.ManifestFileName), Encoding.UTF8.GetBytes(json));
    }

    private static void AssertQuarantined(string target, RestoreResult restored)
    {
        Assert.Equal(target, restored.TargetDataDir);
        var state = JsonSerializer.Deserialize<RestoreQuarantineState>(File.ReadAllBytes(restored.QuarantineFilePath), NoeJsonConventions.Options);
        Assert.NotNull(state);
        Assert.True(state.Quarantined);
        Assert.Equal(restored.NewIncarnation, state.NewIncarnation);

        using var conn = OpenReadOnly(Path.Combine(target, BackupService.MainDatabaseFileName));
        Assert.Equal("true", Scalar(conn, "SELECT value FROM authority_local_state WHERE key = 'quarantined';"));
        Assert.Equal(RestoreQuarantineState.RestoredFromBackupReason, Scalar(conn, "SELECT value FROM authority_local_state WHERE key = 'quarantine_reason';"));
        Assert.Equal(restored.NewIncarnation.Value, Scalar(conn, "SELECT value FROM authority_local_state WHERE key = 'peer_incarnation';"));
        Assert.Equal("ok", Scalar(conn, "PRAGMA integrity_check;"));
    }

    private static void AssertNoRestoreLeftovers(string directory)
    {
        if (!Directory.Exists(directory))
            return;
        Assert.DoesNotContain(Directory.EnumerateFileSystemEntries(directory), entry =>
            Path.GetFileName(entry).StartsWith(RestoreService.StagingDirectoryPrefix, StringComparison.Ordinal) ||
            Path.GetFileName(entry).StartsWith(RestoreService.ReplacedDirectoryPrefix, StringComparison.Ordinal));
    }

    /// <summary>Every entry under <paramref name="directory"/> with file contents; "(missing)" when it does not exist.</summary>
    private static string Snapshot(string directory)
    {
        if (!Directory.Exists(directory))
            return File.Exists(directory) ? "(file)" : "(missing)";

        var lines = new List<string>();
        foreach (var entry in Directory.EnumerateFileSystemEntries(directory, "*", SearchOption.AllDirectories).Order(StringComparer.Ordinal))
        {
            string relative = Path.GetRelativePath(directory, entry);
            lines.Add(Directory.Exists(entry) ? relative + "/" : $"{relative}={Convert.ToHexString(File.ReadAllBytes(entry))}");
        }

        return string.Join("\n", lines);
    }

    /// <summary><c>BackupPathGuard.ResolveCanonicalPath</c> (internal to Noe.Data), with its exception unwrapped.</summary>
    private static string Canonical(string path)
    {
        var guard = typeof(RestoreService).Assembly.GetType("Noe.Data.Backup.BackupPathGuard", throwOnError: true)!;
        var method = guard.GetMethod("ResolveCanonicalPath", BindingFlags.Public | BindingFlags.Static)!;
        try
        {
            return (string)method.Invoke(null, [path])!;
        }
        catch (TargetInvocationException ex) when (ex.InnerException is not null)
        {
            ExceptionDispatchInfo.Capture(ex.InnerException).Throw();
            throw;
        }
    }

    /// <summary>A fresh directory on a different filesystem than the temp root (so renames fail with EXDEV), or null.</summary>
    private string? FindOtherDeviceDirectory()
    {
        const string shm = "/dev/shm";
        if (!Directory.Exists(shm))
            return null;

        string candidate = Path.Combine(shm, "noe-fx-data3-" + Guid.NewGuid().ToString("N"));
        string probe = Directory.CreateDirectory(Path.Combine(_root.FullName, "device-probe-" + Guid.NewGuid().ToString("N"))).FullName;
        try
        {
            Directory.Move(probe, candidate);
            Directory.Delete(candidate); // same device: no cross-device fallback to exercise
            return null;
        }
        catch (IOException ex) when (ex.HResult == 18)
        {
            Directory.Delete(probe);
            Directory.CreateDirectory(candidate);
            return candidate;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    private static void Execute(string dbPath, string sql)
    {
        using var conn = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = dbPath, Pooling = false }.ToString());
        conn.Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        cmd.ExecuteNonQuery();
    }

    private static SqliteConnection OpenReadOnly(string dbPath)
    {
        var conn = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = dbPath, Mode = SqliteOpenMode.ReadOnly, Pooling = false }.ToString());
        conn.Open();
        return conn;
    }

    private static object? Scalar(SqliteConnection conn, string sql)
    {
        using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        var value = cmd.ExecuteScalar();
        return value is DBNull ? null : value;
    }

    private static object?[] Row(SqliteConnection conn, string sql)
    {
        using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        using var reader = cmd.ExecuteReader();
        Assert.True(reader.Read());
        var row = new object?[reader.FieldCount];
        for (int i = 0; i < row.Length; i++)
            row[i] = reader.IsDBNull(i) ? null : reader.GetValue(i);
        return row;
    }

    private static List<string> Column(SqliteConnection conn, string sql)
    {
        using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        using var reader = cmd.ExecuteReader();
        var values = new List<string>();
        while (reader.Read())
            values.Add(reader.GetString(0));
        return values;
    }

    private sealed class DelegateHook(Action<RestoreQuarantineContext> onRestored) : IRestoreQuarantineHook
    {
        public ValueTask OnRestoredAsync(RestoreQuarantineContext context, CancellationToken ct = default)
        {
            onRestored(context);
            return ValueTask.CompletedTask;
        }
    }
}
