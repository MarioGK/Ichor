using System.Text;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Time.Testing;
using Noe.Data;
using Noe.Data.Backup;
using Noe.Data.Journals;
using Noe.Data.Writers;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.UnitTests.Data;

/// <summary>
/// Backup/restore hardening on a <see cref="NoeDbInitializer"/>-migrated <c>noe.db</c>: RDUR-B7 (tips from the migrated
/// <c>journal_refs</c>), RDUR-H3 (committed journals must be present and match the manifest), RDUR-B10 (overlapping
/// backup/target paths), RDUR-H1 (staged, atomic restore) and RDUR-H2 (quarantine always persisted in SQLite).
/// </summary>
public sealed class BackupRestoreDrillHardeningTests : IAsyncLifetime
{
    private static readonly DateTimeOffset Now = new(2026, 12, 18, 15, 0, 0, TimeSpan.Zero);
    private static readonly PeerId SourcePeer = PeerId.New();
    private static readonly PeerIncarnationId SourceIncarnation = PeerIncarnationId.New();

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
        });

        var target = Path.Combine(_root.FullName, "restored-h2-unknown");
        await Assert.ThrowsAsync<BackupVerificationException>(async () =>
            await new RestoreService(backupService, timeProvider: _time).RestoreAsync(
                new RestoreRequest { BackupDir = created.BackupDirectoryPath, TargetDataDir = target }));
        Assert.False(Path.Exists(target));
        AssertNoRestoreLeftovers(_root.FullName);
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
