using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Mesh;
using Noe.Contracts.Sandboxes;
using Noe.Data;
using Noe.Data.Backup;
using Noe.Data.Journals;
using Noe.Data.Writers;
using Noe.Git.Runner;
using Noe.Git.Transfer;
using Noe.Ledger;
using Noe.Mesh.Replication;
using Noe.Mesh.Transport;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Queues.Engine;
using Noe.Sandboxes.Lifecycle;
using NSubstitute;

namespace Noe.UnitTests.Sandboxes;

public sealed class EvacuatedSandboxRestoreDrillTests : IAsyncLifetime
{
    private static readonly SandboxId Id = new("evacuated");
    private static readonly SandboxExternalId External = new("instance21");
    private static readonly JournalGeneration Generation = new(17);
    private static readonly OwnerEpoch Epoch = new(4);
    private static readonly AuthorityTerm Term = new(9);
    private static readonly ThreadId Active = new("active");
    private static readonly ThreadId Archived = new("archived");
    private static readonly byte[] Attachment = [0, 255, 10, 13, 128, 42];
    private static readonly Sha256Digest Digest = Sha256Digest.Compute(Attachment);
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("noe-t21-evac-");
    private readonly PeerIncarnation _guest = new(new("guest"), PeerIncarnationId.New());
    private readonly PeerIncarnation _anchor = new(new("anchor"), PeerIncarnationId.New());
    private readonly FakeTimeProvider _clock = new();
    private readonly IRestoreDrillGate _gate = Substitute.For<IRestoreDrillGate>();
    private readonly ISandboxProvider _provider = Substitute.For<ISandboxProvider>();
    private readonly GitProcessRunner _git = new();
    private readonly InMemoryJournalReferenceStore _guestRefs = new();
    private readonly ThreadJournalStore _guestJournals;
    private readonly AttachmentCasStore _guestCas;
    private readonly ServiceProvider _services;
    private JournalAppendResult _active = null!;
    private JournalAppendResult _archived = null!;

    private string GuestDir => Path.Combine(_root.FullName, "sandbox");
    private string AnchorDir => Path.Combine(_root.FullName, "anchor");
    private string RestoreDir => Path.Combine(_root.FullName, "restored");
    private SandboxLifecycleStore Store => _services.GetRequiredService<SandboxLifecycleStore>();
    private SandboxLifecycleArbiter Arbiter => _services.GetRequiredService<SandboxLifecycleArbiter>();
    private SandboxEvacuationService Evacuation => _services.GetRequiredService<SandboxEvacuationService>();
    private AttachmentCasStore AnchorCas => _services.GetRequiredService<AttachmentCasStore>();

    public EvacuatedSandboxRestoreDrillTests()
    {
        var options = new JournalStorageOptions { DataDirectory = GuestDir };
        _guestJournals = new(options, _guestRefs);
        _guestCas = new(options);
        _services = ServicesAt(AnchorDir);
    }

    private ServiceProvider ServicesAt(string directory)
    {
        var drain = Substitute.For<ISandboxDrainHook>();
        drain.FlushAndCloseConnectionsAsync(Id, Arg.Any<CancellationToken>()).Returns(Generation);
        _gate.IsVerified(Arg.Any<IWriteUnit>(), Id, Generation, Arg.Any<DateTimeOffset>()).Returns(true);
        return new ServiceCollection().AddLogging().AddSingleton(_gate)
            .AddSingleton<TimeProvider>(_clock).AddSingleton(_provider).AddSingleton(drain)
            .AddSingleton(Substitute.For<IMeshProvider>()).AddSingleton(Substitute.For<ISandboxHeartbeat>())
            .AddNoeSqliteWriters(directory, new() { MaxBatchDelay = TimeSpan.Zero })
            .AddNoeJournals(o => o.DataDirectory = directory).AddSqliteJournalReferenceStore()
            .AddNoeQueueEngine().AddNoeLedger(() => Term).AddNoeSandboxLifecycle(evacuation: new() { ExpectedAnchorPeerId = _anchor.PeerId })
            .BuildServiceProvider();
    }

    public async Task InitializeAsync()
    {
        await new NoeDbInitializer().InitializeAsync(Path.Combine(AnchorDir, "noe.db"), AnchorDir);
        await RegisterAsync(Store);
        await _services.GetRequiredService<ISqliteWriteExecutor>().ExecuteAsync((unit, _) =>
        {
            using var command = unit.Connection.CreateCommand();
            command.Transaction = unit.Transaction;
            command.CommandText = """
                INSERT INTO thread_owners
                    (thread_id, owner_epoch, owner_peer_id, authority_term, authority_log_index, committed_at_ms)
                VALUES ($active, $epoch, $guest, $term, 1, $now), ($archived, $epoch, $guest, $term, 2, $now)
                """;
            command.Parameters.Add(new SqliteParameter("$active", Active.Value));
            command.Parameters.Add(new SqliteParameter("$archived", Archived.Value));
            command.Parameters.Add(new SqliteParameter("$epoch", Epoch.Value));
            command.Parameters.Add(new SqliteParameter("$guest", _guest.PeerId.Value));
            command.Parameters.Add(new SqliteParameter("$term", Term.Value));
            command.Parameters.Add(new SqliteParameter("$now", _clock.GetUtcNow().ToUnixTimeMilliseconds()));
            return ValueTask.FromResult(command.ExecuteNonQuery());
        });

        using var content = new MemoryStream(Attachment);
        Assert.Equal(Digest, (await _guestCas.StageAsync(content)).Digest);
        _active = await _guestJournals.AppendBatchAsync(Active, new(3), Epoch,
            [new("""{"prompt":"continue"}"""), new(JsonSerializer.Serialize(new { attachment = Digest.Value }))]);
        _archived = await _guestJournals.AppendBatchAsync(Archived, new(8), Epoch,
            [new("""{"prompt":"preserve"}"""), new("""{"status":"archived"}""")]);
    }

    private async Task RegisterAsync(SandboxLifecycleStore store)
    {
        await store.InitializeAsync();
        await store.RegisterAsync(new(Id, External, "pool", SandboxPoolType.Default, "us", SandboxShape.Small4x16,
            40, SandboxState.Running, 1, Generation, Epoch, true, 3600, false, null, 18420,
            _clock.GetUtcNow(), _clock.GetUtcNow()));
    }

    public async Task DisposeAsync()
    {
        await _services.DisposeAsync();
        _root.Delete(recursive: true);
    }

    private SandboxInventory Inventory(GitTransferPackage? package = null)
    {
        var active = _active.Reference;
        var archived = _archived.Reference;
        return new([
            new(Active, new("project"), ThreadVisibility.Active, active.Generation, active.ByteEnd, active.Sha256,
                [Digest], package?.Manifest.Refs.Select(r => r.Name).ToArray() ?? [], package is not null,
                package?.ManifestSha256, []),
            new(Archived, new("project"), ThreadVisibility.Archived, archived.Generation, archived.ByteEnd,
                archived.Sha256, [], [], false, null, [])
        ], [], []);
    }

    [Fact]
    public async Task MigratedCatalogSupportsLifecycleInventoryWritesReadsAndArchivedHistory()
    {
        var directory = Path.Combine(_root.FullName, "migrated");
        var db = await new NoeDbInitializer().InitializeAsync(Path.Combine(directory, "noe.db"), directory);
        Assert.Contains("20261218000001_InitialCreate", db.AppliedMigrations);

        // S04 adds sandbox_lifecycle, sandbox_evacuation_inventory and evacuation_transfer_evidence
        // at startup alongside the shared tables created by the migration.
        await using var migrated = ServicesAt(directory);
        await RegisterAsync(migrated.GetRequiredService<SandboxLifecycleStore>());
        var inventory = migrated.GetRequiredService<SqliteSandboxEvacuationInventory>();
        var data = Inventory();
        Assert.True(await inventory.RecordAsync(Id, Generation, Epoch, Term, data));
        Assert.True(await inventory.RecordAsync(Id, Generation, Epoch, Term, data with { InventoryRevision = 2, Threads = [data.Threads[0]] }));
        var writer = migrated.GetRequiredService<MainSqliteWriterActor>();
        Assert.Null(await writer.ExecuteAsync((unit, _) =>
            ValueTask.FromResult(inventory.Read(unit, Id, Generation.Next()))));
        var service = migrated.GetRequiredService<SandboxEvacuationService>();
        var manifest = (await service.BuildManifestAsync(Id, default)).Value;
        Assert.Equal(2, manifest.Threads.Count);
        Assert.Equal(_archived.Reference.Sha256, Assert.Single(manifest.Threads, t => t.IsArchived).JournalDigest);
        var active = Assert.Single(manifest.Threads, t => !t.IsArchived);
        Assert.Equal(Digest, Assert.Single(active.AttachmentDigests));
        Assert.Equal(manifest.ManifestDigest, (await service.BuildManifestAsync(Id, default)).Value.ManifestDigest);

        var proof = await ReplicateAsync(manifest);
        Assert.True((await service.RecordAckAsync(proof)).IsSuccess);
        var arbiter = migrated.GetRequiredService<SandboxLifecycleArbiter>();
        Assert.True((await arbiter.TryAtomicSleepAsync(Id, Term, default)).IsSuccess);
        var receipt = (await service.IssueDeletionReceiptAsync(manifest, proof.Ack, default)).Value;
        Assert.True(await service.VerifyAsync(receipt));
    }

    private async Task<EvacuationManifest> PublishAsync(GitTransferPackage? package = null)
    {
        var inventory = _services.GetRequiredService<SqliteSandboxEvacuationInventory>();
        Assert.True(await inventory.RecordAsync(Id, Generation, Epoch, Term, Inventory(package)));
        var manifest = (await Evacuation.BuildManifestAsync(Id, default)).Value;
        Assert.Equal(Generation, manifest.SandboxGeneration);
        Assert.Equal(Archived, Assert.Single(manifest.Threads, t => t.IsArchived).ThreadId);
        Assert.False(manifest.AllMandatoryItemsAccountedFor);
        return manifest;
    }

    private async Task<EvacuationReplicationResult> FlushAsync(EvacuationManifest manifest)
    {
        var network = new InMemoryPeerWireNetwork();
        var options = new PeerTransportOptions { AutoReconnect = false };
        await using var outbound = new LogicalPeerTransport(_guest, _anchor, network.RegisterNode(_guest), options: options);
        await using var inbound = new LogicalPeerTransport(_anchor, _guest, network.RegisterNode(_anchor), options: options);
        var (client, server) = network.CreateChannelPair(_guest, _anchor, connectionGeneration: 1);
        Assert.True(await outbound.AttachChannelAsync(client));
        Assert.True(await inbound.AttachChannelAsync(server));

        var sender = new JournalAttachmentReplicator(_guest.PeerId, _guestJournals, _guestCas, _guestRefs, timeProvider: _clock);
        var ownership = Substitute.For<IAuthoritativeThreadOwnershipResolver>();
        foreach (var thread in new[] { Active, Archived })
            ownership.GetAuthoritativeOwnershipAsync(thread, Arg.Any<CancellationToken>())
                .Returns(new ThreadOwnership(thread, _guest.PeerId, Epoch));
        var receiver = new JournalAttachmentReplicator(_anchor.PeerId, _services.GetRequiredService<ThreadJournalStore>(),
            AnchorCas, _services.GetRequiredService<IJournalReferenceStore>(), timeProvider: _clock, ownershipResolver: ownership,
            journalWriter: _services.GetRequiredService<ISqliteWriteExecutor>());
        foreach (var entry in manifest.Threads)
            receiver.RegisterExpectedGeneration(entry.ThreadId, entry.JournalGeneration);

        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var pumps = Task.WhenAll(sender.RunPumpAsync(outbound, stop.Token), receiver.RunPumpAsync(inbound, stop.Token));
        try
        {
            return await sender.FlushAllForEvacuationAsync(_guest.PeerId, manifest, outbound, Term, ct: stop.Token);
        }
        finally
        {
            await stop.CancelAsync();
            try { await pumps; }
            catch (OperationCanceledException) when (pumps.IsCanceled) { }
        }
    }

    private async Task<EvacuationEvidence> ReplicateAsync(EvacuationManifest manifest, GitTransferPackage? package = null)
    {
        var result = await FlushAsync(manifest);
        Assert.Empty(result.ThreadErrors);
        Assert.True(result.IsComplete);
        Assert.Equal([Digest], result.ReplicatedAttachments);
        Assert.True((await AnchorCas.VerifyIntegrityAsync(Digest)).IsValid);
        var ack = result.EvacuationAck;
        Assert.Equal(_anchor.PeerId, ack.ReplicatedToPeerId);
        Assert.Equal(Generation, ack.SandboxGeneration);
        Assert.Equal(manifest.ManifestDigest, ack.ManifestDigest);
        Assert.Equal(Term, ack.AuthorityTerm);
        Assert.Equal([Active, Archived], ack.AcknowledgedThreads.Order());

        var proofs = result.ThreadAcks.Select(journal =>
        {
            var id = journal.Ownership.ThreadId;
            Assert.Equal(_anchor.PeerId, journal.Replica);
            return new EvacuationThreadAck(id, journal.Generation, journal.ByteLength, journal.Sha256,
                id == package?.Manifest.ThreadId ? package.ManifestSha256 : null,
                id == Active ? result.ReplicatedAttachments : []);
        }).ToArray();
        return new(ack, proofs, [], []);
    }

    private async Task SleepAsync()
    {
        var sleep = await Arbiter.TryAtomicSleepAsync(Id, Term, default);
        Assert.True(sleep.IsSuccess, sleep.Error?.Message);
        Assert.Equal(SandboxState.Sleeping, sleep.Value.ResultingState);
    }

    private async Task AssertRefusedAsync(string reason)
    {
        var result = await Evacuation.DeleteWithEvacuationAsync(Id, Term);
        Assert.False(result.IsSuccess);
        Assert.Equal(NoeErrorCode.EvacuationIncomplete, result.Error.Code);
        Assert.Contains(reason, result.Error.Message);
        Assert.Equal(SandboxState.Sleeping, (await Store.GetStatusAsync(Id)).State);
        await _provider.DidNotReceiveWithAnyArgs().DeleteAsync(default, default, default);
    }

    [Fact]
    public async Task MissingArchivedThreadBlocksDeletionEvenWithCertainActiveTransfer()
    {
        var manifest = await PublishAsync();
        var proof = await ReplicateAsync(manifest);
        await SleepAsync();
        var partial = proof with
        {
            Ack = proof.Ack with { AcknowledgedThreads = [Active] },
            Threads = [Assert.Single(proof.Threads, p => p.ThreadId == Active)]
        };
        Assert.True((await Evacuation.RecordAckAsync(partial)).IsSuccess);
        Assert.False((await Evacuation.IssueDeletionReceiptAsync(manifest, partial.Ack, default)).IsSuccess);
        await AssertRefusedAsync($"Archived thread {Archived}: journal acknowledgement missing");
    }

    [Fact]
    public async Task PreviousSandboxGenerationCannotAuthorizeDeletionOfIdenticalContents()
    {
        var manifest = await PublishAsync();
        var proof = await ReplicateAsync(manifest);
        await SleepAsync();
        var stale = proof with { Ack = proof.Ack with { SandboxGeneration = new(Generation.Value - 1) } };
        var recorded = await Evacuation.RecordAckAsync(stale);
        Assert.False(recorded.IsSuccess);
        Assert.Contains("generation", recorded.Error.Message);
        await AssertRefusedAsync("No durable anchor acknowledgement");
    }

    [Fact]
    public async Task ShortJournalOrMissingAttachmentIndependentlyBlocksDeletion()
    {
        var manifest = await PublishAsync();
        var proof = await ReplicateAsync(manifest);
        await SleepAsync();
        var active = Assert.Single(proof.Threads, t => t.ThreadId == Active);
        var archived = Assert.Single(proof.Threads, t => t.ThreadId == Archived);
        var shortJournal = active with { AckedByteEnd = _active.Frames[0].ByteEnd };
        Assert.True((await Evacuation.RecordAckAsync(proof with { Threads = [shortJournal, archived] })).IsSuccess);
        await AssertRefusedAsync($"{shortJournal.AckedByteEnd}/{active.AckedByteEnd} bytes");

        var missingBlob = active with { AttachmentDigests = [] };
        Assert.True((await Evacuation.RecordAckAsync(proof with { Threads = [missingBlob, archived] })).IsSuccess);
        await AssertRefusedAsync($"Thread {Active}: unacknowledged attachments");
    }

    [Fact]
    public async Task CorruptedAttachmentDuringFlushIsRejectedBeforeCasPublicationAndBlocksDeletion()
    {
        var manifest = await PublishAsync();
        var corrupt = Attachment.ToArray();
        corrupt[0] ^= 1;
        await File.WriteAllBytesAsync(_guestCas.GetObjectPath(Digest), corrupt);
        var result = await FlushAsync(manifest);
        Assert.False(result.IsComplete);
        Assert.True(result.EvacuationAck.AnchorReachable);
        Assert.False(result.EvacuationAck.AllTransfersCertain);
        Assert.Empty(result.ThreadErrors);
        Assert.Equal(2, result.ThreadAcks.Count);
        Assert.Equal([Digest], result.MissingAttachments);
        Assert.Empty(result.ReplicatedAttachments);
        Assert.False(AnchorCas.Exists(Digest));
        Assert.False(AnchorCas.Exists(Sha256Digest.Compute(corrupt)));
        // The sender can catch corruption before the anchor even creates its staging directory.
        if (Directory.Exists(AnchorCas.TempDirectoryPath))
            Assert.Empty(Directory.EnumerateFileSystemEntries(AnchorCas.TempDirectoryPath));

        var journals = result.ThreadAcks.Select(a => new EvacuationThreadAck(a.Ownership.ThreadId,
            a.Generation, a.ByteLength, a.Sha256, null, [])).ToArray();
        Assert.True((await Evacuation.RecordAckAsync(new(result.EvacuationAck, journals, [], []))).IsSuccess);
        await SleepAsync();
        await AssertRefusedAsync("unacknowledged attachments");
    }

    [Fact]
    public async Task EveryHoldOnRunningSandboxBlocksSleepAndDeletionDespiteCompleteReplication()
    {
        var manifest = await PublishAsync();
        var proof = await ReplicateAsync(manifest);
        Assert.True((await Evacuation.RecordAckAsync(proof)).IsSuccess);
        Assert.True((await Evacuation.EvaluateDeletionEligibilityAsync(Id)).Eligible);
        foreach (var kind in Enum.GetValues<HoldKind>())
        {
            var acquired = await Arbiter.AcquireHoldAsync(new(Id, kind, "worker", Term), Epoch, default);
            if (kind is HoldKind.Compaction or HoldKind.ActiveTurn)
            {
                Assert.False(acquired.IsSuccess);
                continue;
            }
            var hold = acquired.Value;
            var check = await Evacuation.EvaluateDeletionEligibilityAsync(Id);
            Assert.Contains(check.BlockingReasons, r => r.Contains(hold.HoldId.Value, StringComparison.Ordinal));
            Assert.False((await Evacuation.VerifyEvacuationAsync(manifest, Term, default)).IsSuccess);
            Assert.False((await Arbiter.TryAtomicSleepAsync(Id, Term, default)).IsSuccess);
            Assert.False((await Evacuation.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
            Assert.True(await Arbiter.ReleaseHoldAsync(hold.HoldId, default));
        }
        await _provider.DidNotReceiveWithAnyArgs().SleepAsync(default, default);
        await _provider.DidNotReceiveWithAnyArgs().DeleteAsync(default, default, default);
    }

    [Fact]
    public async Task PersistedWorkHoldBlocksDeletionEvenWhenAlreadySleeping()
    {
        var proof = await ReplicateAsync(await PublishAsync());
        Assert.True((await Evacuation.RecordAckAsync(proof)).IsSuccess);
        await SleepAsync();
        Assert.True((await Evacuation.EvaluateDeletionEligibilityAsync(Id)).Eligible);

        // The arbiter disallows new work while asleep. Seed an outstanding catalog hold to
        // exercise deletion's own check independently of the running-state and drain checks.
        var writer = _services.GetRequiredService<MainSqliteWriterActor>();
        await writer.ExecuteAsync((unit, _) =>
        {
            using var command = unit.Connection.CreateCommand();
            command.Transaction = unit.Transaction;
            command.CommandText = """
                INSERT INTO lifecycle_holds
                    (hold_id, sandbox_id, kind, owner_ref, state, authority_term, acquired_at_ms)
                SELECT 'outstanding', sandbox_id, 'ActiveTurn', 'worker', 'active', authority_term, updated_at_ms
                FROM sandboxes WHERE state = 'sleeping'
                """;
            return ValueTask.FromResult(command.ExecuteNonQuery());
        });
        await AssertRefusedAsync("Active ActiveTurn hold outstanding");
    }

    [Fact]
    public async Task UnverifiedT21RearmsDeadlineForAnOtherwiseEligibleSandbox()
    {
        _gate.IsVerified(Arg.Any<IWriteUnit>(), Id, Generation, Arg.Any<DateTimeOffset>()).Returns(false);
        var proof = await ReplicateAsync(await PublishAsync());
        await SleepAsync();
        Assert.True((await Evacuation.RecordAckAsync(proof)).IsSuccess);
        Assert.True((await Evacuation.EvaluateDeletionEligibilityAsync(Id)).Eligible);
        var due = (await Store.GetStatusAsync(Id)).DeadlineUtc;
        Assert.NotNull(due);

        // §10.6 gates automatic deletion at the deadline worker. Wait for the actual delete
        // deadline to be consumed so an idle worker cannot give a false positive.
        var worker = Assert.Single(_services.GetServices<IHostedService>().OfType<BackgroundService>());
        await worker.StartAsync(default);
        try
        {
            _clock.SetUtcNow(due.Value);
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            while ((await Store.GetStatusAsync(Id, timeout.Token)).DeadlineUtc == due)
                await Task.Delay(10, timeout.Token);
            Assert.True((await Store.GetStatusAsync(Id)).DeadlineUtc > due);
        }
        finally { await worker.StopAsync(default); }
        Assert.Equal(SandboxState.Sleeping, (await Store.GetStatusAsync(Id)).State);
        await _provider.DidNotReceiveWithAnyArgs().DeleteAsync(default, default, default);
    }

    private async Task<string> GitAsync(string repository, params string[] args)
    {
        var result = await _git.RunAsync(repository, args);
        Assert.True(result.ExitCode == 0, $"git {string.Join(' ', args)}: {result.Stderr}");
        return result.Stdout.TrimEnd('\r', '\n');
    }

    private async Task<GitTransferPackage> ExportAsync()
    {
        var repo = Directory.CreateDirectory(Path.Combine(GuestDir, "repo")).FullName;
        await GitAsync(repo, "init", "--template=", "-b", "main");
        var file = Path.Combine(repo, "tracked.txt");
        await File.WriteAllTextAsync(file, "committed");
        await GitAsync(repo, "add", "tracked.txt");
        await GitAsync(repo, "-c", "user.name=T21", "-c", "user.email=test@noe.invalid",
            "commit", "--no-gpg-sign", "-m", "baseline");
        await File.WriteAllTextAsync(file, "staged");
        await GitAsync(repo, "add", "tracked.txt");
        await File.WriteAllTextAsync(file, "unstaged");
        await File.WriteAllTextAsync(Path.Combine(repo, "notes.txt"), "untracked");

        var head = await GitAsync(repo, "rev-parse", "HEAD");
        var index = await GitAsync(repo, "write-tree");
        var package = await new GitTransferPackageExporter(_git).ExportAsync(repo, Path.Combine(AnchorDir, "git", "evac"),
            new(TransferId.New(), Active, _active.Reference.Generation, Epoch) { SelfContained = true });
        Assert.Empty(package.Manifest.CheckpointGaps);
        Assert.Empty(package.Manifest.Prerequisites);
        Assert.Equal(head, package.Manifest.Head.Commit);
        Assert.Equal(index, package.Manifest.Index.ObjectId);
        return package;
    }

    private async Task<BackupCreateResult> BackupAsync()
    {
        var backup = await new BackupService(_services.GetRequiredService<MainSqliteWriterActor>())
            .CreateBackupAsync(new()
            {
                SourceDataDir = AnchorDir, DestinationDir = Path.Combine(_root.FullName, "backups"),
                SourcePeerId = _anchor.PeerId, SourceIncarnation = _anchor.Incarnation
            });
        Assert.True(backup.BarrierAcquired);
        Assert.Equal([Active, Archived], backup.Manifest.JournalTips.Select(t => t.ThreadId));
        Assert.Equal(Digest, Assert.Single(backup.Manifest.Entries, e => e.Kind == BackupArtifactKind.AttachmentCas).Sha256);
        return backup;
    }

    [Fact]
    public async Task VerifiedDeletionThenEmptyNodeRestoreRecoversBothJournalsAttachmentAndDirtyGit()
    {
        var package = await ExportAsync();
        var manifest = await PublishAsync(package);
        var proof = await ReplicateAsync(manifest, package);
        await SleepAsync();
        await AssertRefusedAsync("No durable anchor acknowledgement");
        var withoutGit = proof with { Threads = proof.Threads.Select(t => t with { GitBundleDigest = null }).ToArray() };
        Assert.True((await Evacuation.RecordAckAsync(withoutGit)).IsSuccess);
        await AssertRefusedAsync("Git/transfer package acknowledgement required");

        proof = proof with { Ack = proof.Ack with { AcknowledgedAtUtc = proof.Ack.AcknowledgedAtUtc.AddMilliseconds(1) } };
        Assert.True((await Evacuation.RecordAckAsync(proof)).IsSuccess);
        var complete = (await Evacuation.BuildManifestAsync(Id, default)).Value;
        Assert.True(proof.Ack.IsCompleteFor(complete));
        var ack = (await Evacuation.VerifyEvacuationAsync(complete, Term, default)).Value;
        var receipt = (await Evacuation.IssueDeletionReceiptAsync(complete, ack, default)).Value;
        Assert.True(await Evacuation.VerifyAsync(receipt));
        var deleted = await Evacuation.DeleteWithEvacuationAsync(Id, Term);
        Assert.True(deleted.IsSuccess, deleted.Error?.Message);
        Assert.Equal(receipt.ReceiptId, deleted.Value.ReceiptId);
        await _provider.Received(1).DeleteAsync(External, receipt.ReceiptId, Arg.Any<CancellationToken>());
        Assert.Equal(SandboxState.Deleted, (await Store.GetStatusAsync(Id)).State);

        var backup = await BackupAsync();
        Directory.Delete(GuestDir, recursive: true);
        Assert.False(Directory.Exists(GuestDir));
        var restore = new RestoreService();
        var result = await restore.RestoreAsync(new() { BackupDir = backup.BackupDirectoryPath, TargetDataDir = RestoreDir });
        Assert.Equal(_anchor.Incarnation, result.SourceIncarnation);
        Assert.NotEqual(result.SourceIncarnation, result.NewIncarnation);
        Assert.Equal("ok", result.IntegrityCheckResult);
        var state = JsonSerializer.Deserialize<RestoreQuarantineState>(
            await File.ReadAllBytesAsync(result.QuarantineFilePath), NoeJsonConventions.Options);
        Assert.NotNull(state);
        Assert.True(state.Quarantined && state.ExternalEffectsDisabled && state.AuthorityClaimDisabled);
        Assert.Equal(result.NewIncarnation, state.NewIncarnation);

        await using var restored = ServicesAt(RestoreDir);
        var service = restored.GetRequiredService<SandboxEvacuationService>();
        var recovered = (await service.BuildManifestAsync(Id, default)).Value;
        Assert.Equal(complete.ManifestDigest, recovered.ManifestDigest);
        Assert.Equal(Archived, Assert.Single(recovered.Threads, t => t.IsArchived).ThreadId);
        var saved = await service.GetDeletionReceiptAsync(receipt.ReceiptId, default);
        Assert.NotNull(saved);
        Assert.True(saved.ValidateFor(recovered).IsSuccess);
        var journals = restored.GetRequiredService<ThreadJournalStore>();
        await AssertJournalAsync(journals, _active);
        await AssertJournalAsync(journals, _archived);
        var cas = restored.GetRequiredService<AttachmentCasStore>();
        Assert.True((await cas.VerifyIntegrityAsync(Digest)).IsValid);
        Assert.Equal(Attachment, await File.ReadAllBytesAsync(cas.GetObjectPath(Digest)));

        var expected = Assert.Single(recovered.Threads, t => t.ThreadId == Active).WorktreeManifestDigest;
        Assert.Equal(package.ManifestSha256, expected);
        var repo = Directory.CreateDirectory(Path.Combine(_root.FullName, "import")).FullName;
        var imported = await new GitTransferPackageImporter(_git).ImportAsync(Path.Combine(RestoreDir, "git", "evac"), repo, expected);
        Assert.Empty(imported.ConflictRefs);
        Assert.Equal(package.Manifest.Head.Commit, await GitAsync(repo, "rev-parse", "HEAD"));
        Assert.Equal(package.Manifest.Index.ObjectId, await GitAsync(repo, "write-tree"));
        Assert.Equal("committed", await GitAsync(repo, "show", "HEAD:tracked.txt"));
        Assert.Equal("staged", await GitAsync(repo, "show", ":tracked.txt"));
        Assert.Equal("unstaged", await File.ReadAllTextAsync(Path.Combine(repo, "tracked.txt")));
        Assert.Equal("notes.txt", await GitAsync(repo, "ls-files", "--others"));
        Assert.Equal("untracked", await File.ReadAllTextAsync(Path.Combine(repo, "notes.txt")));

        var report = await new RestoreDrillRunner(restore).RunDrillAsync(new()
        {
            BackupDir = backup.BackupDirectoryPath, TempRoot = _root.FullName
        });
        Assert.True(report.Passed, report.FailureReason);
        Assert.Equal(2, report.VerifiedJournals);
        Assert.Equal(1, report.VerifiedAttachments);
        Assert.NotNull(report.MintedIncarnation);
        Assert.NotEqual(result.SourceIncarnation, report.MintedIncarnation);
        Assert.NotEqual(result.NewIncarnation, report.MintedIncarnation);
    }

    private static async Task AssertJournalAsync(ThreadJournalStore store, JournalAppendResult source)
    {
        var tip = source.Reference;
        var recovery = await store.RecoverAsync(tip.ThreadId, tip.Generation, adoptOrphanedValidFrames: false);
        Assert.False(recovery.HadQuarantinedTail);
        Assert.Empty(recovery.OrphanedValid);
        Assert.Equal(tip, recovery.FinalReference);
        var frames = await store.ReadFramesAsync(tip.ThreadId, tip.Generation, upToByteEnd: tip.ByteEnd);
        Assert.Equal(source.Frames, frames);
        Assert.Equal(JournalFrame.GenesisPrevSha256, frames[0].Frame.PrevSha256);
        Assert.Equal(frames[0].LineDigest, frames[1].Frame.PrevSha256);
    }

    private async Task<RestoreRequest> RestoreRequestAsync()
    {
        var proof = await ReplicateAsync(await PublishAsync());
        Assert.True((await Evacuation.RecordAckAsync(proof)).IsSuccess);
        var backup = await BackupAsync();
        return new() { BackupDir = backup.BackupDirectoryPath, TargetDataDir = RestoreDir };
    }

    [Fact]
    public async Task NonEmptyTargetIsPreserved()
    {
        var request = await RestoreRequestAsync();
        Directory.CreateDirectory(RestoreDir);
        var sentinel = Path.Combine(RestoreDir, "existing");
        await File.WriteAllTextAsync(sentinel, "keep");
        await Assert.ThrowsAsync<RestoreTargetNotEmptyException>(() => new RestoreService().RestoreAsync(request).AsTask());
        Assert.Equal(sentinel, Assert.Single(Directory.EnumerateFileSystemEntries(RestoreDir)));
        Assert.Equal("keep", await File.ReadAllTextAsync(sentinel));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task TamperedManifestOrBlobFailsBeforeCreatingTarget(bool changeManifest)
    {
        var request = await RestoreRequestAsync();
        if (changeManifest)
        {
            var path = Path.Combine(request.BackupDir, BackupManifest.ManifestFileName);
            var manifest = JsonSerializer.Deserialize<BackupManifest>(await File.ReadAllBytesAsync(path), NoeJsonConventions.Options)!;
            await File.WriteAllBytesAsync(path, JsonSerializer.SerializeToUtf8Bytes(
                manifest with { SourceIncarnation = PeerIncarnationId.New() }, NoeJsonConventions.Options));
        }
        else
        {
            var cas = new AttachmentCasStore(new() { DataDirectory = request.BackupDir });
            await File.WriteAllBytesAsync(cas.GetObjectPath(Digest), new byte[Attachment.Length]);
        }

        var failure = await Assert.ThrowsAsync<BackupVerificationException>(() => new RestoreService().RestoreAsync(request).AsTask());
        Assert.Contains(failure.Errors, e => e.Contains(changeManifest ? "Manifest digest mismatch" : "SHA-256 mismatch",
            StringComparison.Ordinal));
        Assert.False(Path.Exists(RestoreDir));
    }
}
