using System.Net;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Sandboxes;
using Noe.Authority.ModeB;
using Noe.Contracts.Mesh;
using Noe.Contracts.Policy;
using Noe.Contracts.Queues;
using Noe.Contracts.Sandboxes;
using Noe.Data;
using Noe.Data.Writers;
using Noe.Ledger;
using Noe.Mesh.Transport;
using Noe.Primitives;
using Noe.Queues.Engine;
using Noe.Sandboxes.Agent37;
using Noe.Sandboxes.Bootstrap;
using Noe.Sandboxes.Lifecycle;
using Noe.Sandboxes.Placement;
using NSubstitute;

namespace Noe.UnitTests.Sandboxes;

public sealed class SandboxLifecycleTests : IAsyncLifetime
{
    private static readonly SandboxId Id = new("sandbox-a");
    private static readonly SandboxExternalId External = new("instance1");
    private static readonly AuthorityTerm Term = new(7);
    private static readonly JournalGeneration Generation = new(23);
    private static readonly OwnerEpoch Epoch = new(4);
    private const string Peer = "netbird-101";
    private readonly FakeTimeProvider _clock = new();
    private readonly DirectoryInfo _directory = Directory.CreateTempSubdirectory("noe-s04-");
    private readonly ISandboxProvider _provider = Substitute.For<ISandboxProvider>();
    private readonly IMeshProvider _mesh = Substitute.For<IMeshProvider>();
    private readonly ISandboxDrainHook _drain = Substitute.For<ISandboxDrainHook>();
    private readonly ISandboxHeartbeat _heartbeat = Substitute.For<ISandboxHeartbeat>();
    private SqliteSandboxEvacuationInventory _inventory => _services.GetRequiredService<SqliteSandboxEvacuationInventory>();
    private readonly ServiceProvider _services;
    private SandboxLifecycleStore _store => _services.GetRequiredService<SandboxLifecycleStore>();
    private SandboxLifecycleArbiter _arbiter => _services.GetRequiredService<SandboxLifecycleArbiter>();
    private SandboxEvacuationService _service => _services.GetRequiredService<SandboxEvacuationService>();
    private INoeQueue _queue => _services.GetRequiredService<INoeQueue>();
    private IExecutionLedger _ledger => _services.GetRequiredService<IExecutionLedger>();
    private readonly List<string> _events = [];
    private readonly ISandboxPeerStateObserver _observer = Substitute.For<ISandboxPeerStateObserver>();
    private AuthorityTerm _currentTerm = Term;
    private bool _follower;
    private Func<bool> _guardAllows = () => true;
    private SandboxInventory _data = new([Thread("active", ThreadVisibility.Active),
        Thread("settled", ThreadVisibility.Settled), Thread("archived", ThreadVisibility.Archived)],
        ["scratch"], [Sha256Digest.Compute("artifact")]);

    private static HostedThread Thread(string id, ThreadVisibility visibility) =>
        new(new(id), new("project"), visibility, new(3), 302, Sha256Digest.Compute(id), [Sha256Digest.Compute("attachment")],
            ["refs/noe/checkpoints/1"], true, Sha256Digest.Compute("bundle"), []);

    public SandboxLifecycleTests()
    {
        _services = new ServiceCollection().AddLogging()
            .AddSingleton<TimeProvider>(_clock).AddSingleton(_provider).AddSingleton(_mesh)
            .AddSingleton(_drain).AddSingleton(_heartbeat).AddSingleton(_observer)
            .AddNoeSqliteWriters(_directory.FullName, new() { MaxBatchDelay = TimeSpan.Zero })
            .AddSingleton<Func<IWriteUnit, AuthorityTerm, bool>>((unit, term) =>
                unit.Transaction.Connection == unit.Connection && _guardAllows() && term == _currentTerm)
            .AddNoeQueueEngine().AddNoeLedger(() => _follower ? throw new InvalidOperationException("Follower") : _currentTerm)
            .AddNoeSandboxLifecycle(evacuation: new() { ExpectedAnchorPeerId = new("anchor") })
            .BuildServiceProvider();
        _drain.FlushAndCloseConnectionsAsync(Id, Arg.Any<CancellationToken>()).Returns(_ =>
        {
            _events.Add("closed");
            return ValueTask.FromResult(Generation);
        });
        _provider.SleepAsync(External, Arg.Any<CancellationToken>()).Returns(_ =>
        {
            _events.Add("sleep");
            return Task.CompletedTask;
        });
        _heartbeat.SendAsync(External, 18420, Arg.Any<CancellationToken>()).Returns(true);
        _provider.StartAsync(External, Arg.Any<CancellationToken>()).Returns(_ =>
            new WakeOutcome(External, SandboxState.Sleeping, SandboxState.Running, false, false, TimeSpan.Zero, _clock.GetUtcNow()));
    }

    public async Task InitializeAsync()
    {
        await new NoeDbInitializer().InitializeAsync(Path.Combine(_directory.FullName, "noe.db"), _directory.FullName);
        await _store.InitializeAsync();
        await WriteSql($"""
            INSERT INTO restore_drills(drill_id,backup_manifest_id,target_kind,outcome,duration_ms,verified_rows,
                integrity_ok,new_incarnation_minted,executed_at_ms)
            VALUES ('t21','backup','evacuated_sandbox','passed',1,1,1,1,{_clock.GetUtcNow().ToUnixTimeMilliseconds()})
            """);
        await _store.RegisterAsync(new(Id, External, "pool", SandboxPoolType.Default, "us", SandboxShape.Small4x16,
            40, SandboxState.Running, 1, Generation, Epoch, true, 3600, false, null, 18420,
            _clock.GetUtcNow(), _clock.GetUtcNow(), MeshPeerId: new("internal-peer")), Peer);
        Assert.True(await _inventory.RecordAsync(Id, Generation, Epoch, Term, _data));
    }

    public async Task DisposeAsync()
    {
        await _services.DisposeAsync();
        _directory.Delete(true);
    }

    private async Task<LifecycleHold> Hold(HoldKind kind, int minutes = 60) =>
        (await _arbiter.AcquireHoldAsync(new(Id, kind, "owner", Term, TimeSpan.FromMinutes(minutes)), Epoch, default)).Value;

    private ValueTask<IReadOnlyList<QueueLease>> Due() => _queue.DequeueAsync(SandboxLifecycleStore.DeadlineQueue,
        QueueLane.Housekeeping, 10, TimeSpan.FromMinutes(1), default);

    private ValueTask<int> WriteSql(string sql) => _services.GetRequiredService<ISqliteWriteExecutor>()
        .ExecuteAsync((unit, _) =>
        {
            using var command = unit.Connection.CreateCommand();
            command.Transaction = unit.Transaction;
            command.CommandText = sql;
            return ValueTask.FromResult(command.ExecuteNonQuery());
        });

    private async Task Sleep()
    {
        var result = await _arbiter.TryAtomicSleepAsync(Id, Term, default);
        Assert.True(result.IsSuccess, result.Error?.Message);
        Assert.Equal(SandboxState.Sleeping, result.Value.ResultingState);
    }

    [Theory]
    [InlineData(HoldKind.ActiveTurn)]
    [InlineData(HoldKind.Compaction)]
    [InlineData(HoldKind.NativeTask)]
    [InlineData(HoldKind.Migration)]
    [InlineData(HoldKind.Evacuation)]
    [InlineData(HoldKind.InteractivePty)]
    [InlineData(HoldKind.Manual)]
    public async Task EveryLeaseBlocksSleepAndRearmsExactlyOneIdleCheck(HoldKind kind)
    {
        var hold = await Hold(kind);
        var second = await Hold(HoldKind.Manual);
        Assert.True(await _arbiter.ReleaseHoldAsync(second.HoldId, default));
        var failed = await _arbiter.TrySleepAsync(Id, Term);
        Assert.Contains(kind.ToString(), failed.Error!.Message);
        Assert.Empty(_events);
        Assert.True(await _arbiter.ReleaseHoldAsync(hold.HoldId, default));
        var now = _clock.GetUtcNow();
        var idle = await _arbiter.EvaluateSleepEligibilityAsync(Id, now.AddMinutes(40), default);
        Assert.Equal(now.AddMinutes(12), idle.ScheduledSleepAtUtc);
        Assert.Equal(idle.ScheduledSleepAtUtc, idle.WarmCacheCompactionDeadlineUtc);
        Assert.Equal(now.AddMinutes(3),
            (await _arbiter.EvaluateSleepEligibilityAsync(Id, now.AddMinutes(5), default)).WarmCacheCompactionDeadlineUtc);
        _clock.Advance(TimeSpan.FromMinutes(11));
        Assert.Empty(await Due());
        var third = await Hold(kind);
        _clock.Advance(TimeSpan.FromMinutes(1));
        Assert.Empty(await Due());
        await _arbiter.ReleaseHoldAsync(third.HoldId, default);
        _clock.Advance(TimeSpan.FromMinutes(12));
        var lease = Assert.Single(await Due());
        Assert.Equal($"sbx-sleep-check:{Id}:{Generation}", lease.IdempotencyKey);
        Assert.Equal(_clock.GetUtcNow().ToUnixTimeMilliseconds(),
            JsonSerializer.Deserialize<SandboxDeadline>(lease.PayloadJson)!.DueAtMs);
        Assert.True((await _arbiter.EvaluateSleepEligibilityAsync(Id, null, default)).CanSleep);
    }

    [Fact]
    public async Task HeartbeatOnlyWhileHeldAndNeverTwiceWithinTenMinutes()
    {
        Assert.False(await _arbiter.SendActivityHeartbeatIfHeldAsync(Id, default));
        var hold = await Hold(HoldKind.NativeTask);
        Assert.True(await _arbiter.ShouldSendKeepaliveHeartbeat(Id));
        var sends = await Task.WhenAll(Enumerable.Range(0, 4).Select(_ =>
            _arbiter.SendActivityHeartbeatIfHeldAsync(Id, default).AsTask()));
        Assert.Single(sends, sent => sent);
        _clock.Advance(TimeSpan.FromMinutes(9));
        Assert.False(await _arbiter.SendActivityHeartbeatIfHeldAsync(Id, default));
        _clock.Advance(TimeSpan.FromMinutes(1));
        Assert.True(await _arbiter.SendActivityHeartbeatIfHeldAsync(Id, default));
        await _arbiter.ReleaseHoldAsync(hold.HoldId, default);
        _clock.Advance(TimeSpan.FromHours(1));
        Assert.False(await _arbiter.ShouldSendKeepaliveHeartbeat(Id));
        Assert.False(await _arbiter.SendActivityHeartbeatIfHeldAsync(Id, default));
        await _heartbeat.Received(2).SendAsync(External, 18420, Arg.Any<CancellationToken>());
    }

    [Fact]
    public async Task ExpiredHoldsCannotBeRenewedAndIdleStartsAtExpiry()
    {
        var request = new HoldRequest(Id, HoldKind.ActiveTurn, "worker", Term);
        Assert.False((await _arbiter.AcquireHoldAsync(request, Epoch.Next(), default)).IsSuccess);
        Assert.False((await _arbiter.AcquireHoldAsync(request with { AuthorityTerm = Term.Next() }, default)).IsSuccess);
        var hold = await Hold(HoldKind.Compaction, 1);
        Assert.True(await _arbiter.RenewHoldAsync(hold.HoldId, TimeSpan.FromMinutes(3), default));
        _clock.Advance(TimeSpan.FromMinutes(4));
        Assert.False(await _arbiter.RenewHoldAsync(hold.HoldId, TimeSpan.FromMinutes(2), default));
        Assert.Empty(await _arbiter.ListActiveHoldsAsync(Id, default));
        Assert.Equal(_clock.GetUtcNow().AddMinutes(11), (await _store.GetStatusAsync(Id)).DeadlineUtc);
    }

    [Fact]
    public async Task ClosePrecedesPauseAndPassiveChecksNeverWakeSleepingGuest()
    {
        await Sleep();
        Assert.Equal(["closed", "sleep"], _events);
        Assert.False((await _arbiter.TrySleepAsync(Id, Term)).IsSuccess);
        Assert.False((await _arbiter.EvaluateSleepEligibilityAsync(Id, _clock.GetUtcNow(), default)).CanSleep);
        Assert.False(await _arbiter.SendActivityHeartbeatIfHeldAsync(Id, default));
        _clock.Advance(TimeSpan.FromDays(10).Subtract(TimeSpan.FromMilliseconds(1)));
        Assert.Empty(await Due());
        _clock.Advance(TimeSpan.FromMilliseconds(1));
        Assert.Equal($"sbx-delete-check:{Id}:{Generation}", Assert.Single(await Due()).IdempotencyKey);
        await _service.EvaluateDeletionEligibilityAsync(Id);
        await _provider.DidNotReceiveWithAnyArgs().StartAsync(default, default);
        await _provider.DidNotReceiveWithAnyArgs().GetReadinessAsync(default, default);
        await _heartbeat.DidNotReceiveWithAnyArgs().SendAsync(default, default, default);
    }

    [Fact]
    public async Task FailedFlushRollsBackAndRearmsIdleDeadline()
    {
        _drain.FlushAndCloseConnectionsAsync(Id, Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromException<JournalGeneration>(new IOException("flush failed")));
        Assert.False((await _arbiter.TrySleepAsync(Id, Term)).IsSuccess);
        Assert.Equal(SandboxState.Running, (await _store.GetStatusAsync(Id)).State);
        await _provider.DidNotReceiveWithAnyArgs().SleepAsync(default, default);
        _clock.Advance(TimeSpan.FromMinutes(12));
        Assert.Single(await Due());
    }

    [Fact]
    public async Task ReservationBlocksDrainAndAStaleFlushCannotPause()
    {
        await WriteSql("""
            INSERT INTO placement_reservations(reservation_id,sandbox_id,project_id,thread_id,trust_group,
                turn_slots,estimated_ram_mb,estimated_disk_growth_gib,reserved_budget_usd,state,
                authority_term,owner_epoch,created_at_ms,expires_at_ms)
            VALUES ('reservation','sandbox-a','project','active','private',1,1024,0,0,'active',7,4,0,9999999999999)
            """);
        Assert.Equal(1, (await _arbiter.EvaluateSleepEligibilityAsync(Id, null, default)).ActiveReservationCount);
        Assert.False((await _arbiter.TrySleepAsync(Id, Term)).IsSuccess);
        Assert.Empty(_events);
        await WriteSql("UPDATE placement_reservations SET state = 'released'");
        _drain.FlushAndCloseConnectionsAsync(Id, Arg.Any<CancellationToken>()).Returns(Generation.Next());
        Assert.False((await _arbiter.TrySleepAsync(Id, Term)).IsSuccess);
        Assert.Equal(SandboxState.Running, (await _store.GetStatusAsync(Id)).State);
        await _provider.DidNotReceiveWithAnyArgs().SleepAsync(default, default);
    }

    [Fact]
    public async Task TimeoutDuringSleepUsesOnlyManagementStateAndDoesNotReadmitWork()
    {
        _provider.SleepAsync(External, Arg.Any<CancellationToken>()).Returns(Task.FromException(new TimeoutException()));
        _provider.GetAsync(External, Arg.Any<CancellationToken>()).Returns(new SandboxInfo(Id, External, "pool",
            SandboxPoolType.Default, "us", SandboxShape.Small4x16, 40, SandboxState.Sleeping, 1, Generation,
            Epoch, true, 3600, false, null, 18420, _clock.GetUtcNow(), _clock.GetUtcNow()));
        Assert.False((await _arbiter.TrySleepAsync(Id, Term)).IsSuccess);
        Assert.Equal(SandboxState.Sleeping, (await _store.GetStatusAsync(Id)).State);
        Assert.False((await _arbiter.AcquireHoldAsync(new(Id, HoldKind.ActiveTurn, "worker", Term), default)).IsSuccess);
        await _provider.DidNotReceiveWithAnyArgs().StartAsync(default, default);
        await _provider.DidNotReceiveWithAnyArgs().GetReadinessAsync(default, default);
    }

    [Fact]
    public async Task EmergencyHoldDuringCloseAbortsDrainAndNormalWorkCannotEnter()
    {
        var closing = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var closed = new TaskCompletionSource<JournalGeneration>(TaskCreationOptions.RunContinuationsAsynchronously);
        _drain.FlushAndCloseConnectionsAsync(Id, Arg.Any<CancellationToken>()).Returns(_ =>
        {
            closing.SetResult();
            return new ValueTask<JournalGeneration>(closed.Task);
        });
        var sleep = _arbiter.TrySleepAsync(Id, Term).AsTask();
        await closing.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(SandboxState.Draining, (await _store.GetStatusAsync(Id)).State);
        var request = new HoldRequest(Id, HoldKind.Manual, "urgent", Term);
        Assert.False((await _arbiter.AcquireHoldAsync(request, default)).IsSuccess);
        Assert.True((await _arbiter.AcquireEmergencyHoldAsync(request, Epoch, default)).IsSuccess);
        Assert.False(await _arbiter.SendActivityHeartbeatIfHeldAsync(Id, default));
        closed.SetResult(Generation);
        Assert.False((await sleep).IsSuccess);
        Assert.Equal(SandboxState.Running, (await _store.GetStatusAsync(Id)).State);
        await _provider.DidNotReceiveWithAnyArgs().SleepAsync(default, default);
        await _heartbeat.DidNotReceiveWithAnyArgs().SendAsync(default, default, default);
    }

    [Fact]
    public async Task LostMemoryMeansSleepingAndExplicitColdWakeCancelsDeletion()
    {
        _provider.SleepAsync(External, Arg.Any<CancellationToken>()).Returns(Task.FromException(new Agent37ApiException(
            new(HttpStatusCode.BadGateway, Agent37ErrorCode.MemoryNotSaved, "memory_not_saved", "cold",
                Agent37ErrorPlane.Management, false, false, false, true))));
        await Sleep();
        Assert.True((await _store.GetStatusAsync(Id)).ColdWakeRequired);
        var wake = await _arbiter.WakeAsync(Id, Term, "run", default);
        Assert.True(wake.Value.RequiresGuestRebootstrap);
        Assert.True(wake.Value.MemoryNotRestored);
        Assert.Equal(SandboxState.Waking, (await _store.GetStatusAsync(Id)).State);
        _provider.GetAsync(External, Arg.Any<CancellationToken>()).Returns(Observed(SandboxState.Running));
        _provider.GetReadinessAsync(External, Arg.Any<CancellationToken>()).Returns(Ready());
        await Worker.StartAsync(default);
        await Worker.StopAsync(default);
        Assert.Equal(SandboxState.Running, (await _store.GetStatusAsync(Id)).State);
        _clock.Advance(TimeSpan.FromDays(10));
        Assert.Equal($"sbx-sleep-check:{Id}:{Generation}", Assert.Single(await Due()).IdempotencyKey);
    }

    private EvacuationEvidence Proof(EvacuationManifest m)
    {
        var ack = new EvacuationAck(Id, Generation, m.ManifestDigest, new("anchor"), Term, true, true,
            m.Threads.Select(t => t.ThreadId).ToArray(), _clock.GetUtcNow());
        return new(ack, m.Threads.Select(t => new EvacuationThreadAck(t.ThreadId, t.JournalGeneration,
            t.JournalByteLength, t.JournalDigest, t.WorktreeManifestDigest, t.AttachmentDigests)).ToArray(),
            m.ScratchDirectories, m.RetainedArtifactDigests);
    }

    private async Task<EvacuationManifest> Manifest() => (await _service.BuildManifestAsync(Id, default)).Value;

    private async Task<EvacuationManifest> Verified()
    {
        await Sleep();
        var m = await Manifest();
        Assert.True((await _service.RecordAckAsync(Proof(m))).IsSuccess);
        Assert.True((await _service.EvaluateDeletionEligibilityAsync(Id)).Eligible);
        return await Manifest();
    }

    private BackgroundService Worker =>
        Assert.Single(_services.GetServices<IHostedService>().OfType<BackgroundService>());

    private SandboxInfo Observed(SandboxState state) =>
        new(Id, External, "pool", SandboxPoolType.Default, "us", SandboxShape.Small4x16,
            40, state, 1, Generation, Epoch, true, 3600, false, null, 18420, _clock.GetUtcNow(), _clock.GetUtcNow());

    private GuestReadiness Ready(bool synchronized = true) =>
        new(External, GuestReadinessStage.ExecutionReady, true, true, synchronized, true, _clock.GetUtcNow());

    private async Task WaitUntil(Func<SandboxLifecycleStatus, bool> condition)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        while (!condition(await _store.GetStatusAsync(Id, timeout.Token)))
            await Task.Delay(10, timeout.Token);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task MissingOrDefaultAnchorCannotAcceptOrReuseEvidence(bool explicitDefault)
    {
        var manifest = await Verified();
        var proof = Proof(manifest);
        var receipt = (await _service.IssueDeletionReceiptAsync(manifest, proof.Ack, default)).Value;
        var otherStore = new SandboxLifecycleStore(_services.GetRequiredService<ISqliteWriteExecutor>(), _queue,
            _clock, () => Term, new(), new() { ExpectedAnchorPeerId = explicitDefault ? default(PeerId) : null });
        var service = new SandboxEvacuationService(otherStore, _inventory, () => _arbiter, () => _provider,
            () => _ledger, _mesh, _services.GetRequiredService<IRestoreDrillGate>());
        Assert.False((await service.RecordAckAsync(proof)).IsSuccess);
        Assert.False(await service.VerifyAsync(receipt));
        Assert.False((await service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        await _provider.DidNotReceiveWithAnyArgs().DeleteAsync(default, default, default);
    }

    [Fact]
    public async Task DispatchRequiresMatchingActiveIntentAndCommittedDeletingState()
    {
        var m = await Verified();
        var receipt = (await _service.IssueDeletionReceiptAsync(m, Proof(m).Ack, default)).Value;
        var verifier = Assert.IsAssignableFrom<IGenerationBoundDeletionReceiptVerifier>(_service);
        async Task<bool> Authorized() => (await verifier.VerifyAuthorizationAsync(External, receipt.ReceiptId, default)).IsVerified;
        Assert.False(await Authorized());
        await WriteSql("UPDATE sandboxes SET state = 'deleting'");
        Assert.False(await Authorized());
        await WriteSql("UPDATE sandboxes SET state = 'sleeping'");
        _provider.DeleteAsync(External, receipt.ReceiptId, Arg.Any<CancellationToken>()).Returns(Task.FromException(new TimeoutException()));
        Assert.False((await _service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        Assert.True(await Authorized());
        Assert.True((await _service.VerifyAuthorizationAsync(External, receipt.ReceiptId, default, expectedAttemptNo: 1)).IsVerified);
        Assert.False((await _service.VerifyAuthorizationAsync(External, receipt.ReceiptId, default, expectedAttemptNo: 2)).IsVerified);
        await WriteSql("UPDATE effects SET dispatched_term = 1 WHERE effect_kind = 'sbx-delete'");
        Assert.False(await Authorized());
        await WriteSql("UPDATE effects SET dispatched_term = 7, effect_state = 'confirmed' WHERE effect_kind = 'sbx-delete'");
        Assert.False(await Authorized());
        await WriteSql("UPDATE effects SET effect_state = 'dispatched', payload_json = '{}' WHERE effect_kind = 'sbx-delete'");
        Assert.False(await Authorized());
    }

    [Fact]
    public async Task CompletedReceiptIsHistoricalEvidenceOnlyForReconciliation()
    {
        await Verified();
        var receipt = (await _service.DeleteWithEvacuationAsync(Id, Term)).Value;
        Assert.False(await _service.IsVerifiedAsync(External, receipt.ReceiptId, default));
        var registry = Substitute.For<ISandboxRegistryReader>();
        registry.ListKnownSandboxesAsync(Arg.Any<CancellationToken>()).Returns(new[]
            { new KnownSandboxRecord(Id, External, SandboxState.Deleted, DeletionReceiptId: receipt.ReceiptId) });
        _provider.ListByMetadataAsync(Arg.Any<IReadOnlyDictionary<string, string>>(), Arg.Any<CancellationToken>())
            .Returns(new[] { Observed(SandboxState.Running) });
        _mesh.ListPeersAsync(Arg.Any<CancellationToken>()).Returns(Array.Empty<MeshPeer>());
        var report = await new SandboxReconciler(_provider, _mesh, registry, _service).ReconcileAsync();
        Assert.True(Assert.Single(report.OrphanedInstances).HasVerifiedDeletionReceipt);
        await _provider.Received(1).DeleteAsync(External, receipt.ReceiptId, Arg.Any<CancellationToken>());
    }

    [Fact]
    public async Task AutomaticDrillWindowCannotBeLoosenedPastSevenDays()
    {
        var gate = new SqliteRestoreDrillGate(new() { RestoreDrillMaxAge = TimeSpan.FromDays(30) });
        _clock.Advance(TimeSpan.FromDays(7));
        Assert.False(await _services.GetRequiredService<ISqliteWriteExecutor>().ExecuteAsync((unit, _) =>
            ValueTask.FromResult(gate.IsVerified(unit, Id, Generation, _clock.GetUtcNow()))));
    }

    [Theory]
    [InlineData("UPDATE sandboxes SET generation = generation + 1")]
    [InlineData("UPDATE sandboxes SET mesh_peer_id = NULL")]
    [InlineData("UPDATE sandboxes SET external_id = 'other'")]
    public async Task BootstrapRejectsBindingSupersededInCatalogBeforeConsumption(string invalidate)
    {
        await using var services = new ServiceCollection().AddSingleton(_provider)
            .AddSingleton(_services.GetRequiredService<ISqliteWriteExecutor>()).AddNoeSandboxBootstrap().BuildServiceProvider();
        var coordinator = services.GetRequiredService<SandboxBootstrapCoordinator>();
        var issued = await coordinator.IssueBootstrapTokenAsync(new(Id, new("internal-peer"), Generation, External));
        await WriteSql(invalidate);
        var result = await coordinator.CompleteBootstrapAsync(Id, issued.RawToken, External, issued.PeerId, Generation);
        Assert.Equal(BootstrapRedemptionStatus.BindingMismatch, result.Status);
        Assert.False((await services.GetRequiredService<IBootstrapTokenStore>().GetRecordAsync(Id))!.IsRedeemed);
    }

    [Fact]
    public async Task FailedOrPartialEvidenceWinsEqualTimestampAndCannotBeReplayedOver()
    {
        var m = await Verified();
        var initial = Proof(m);
        _clock.Advance(TimeSpan.FromSeconds(1));
        var newer = Proof(m);
        var uncertain = newer with { Ack = newer.Ack with { AllTransfersCertain = false } };
        Assert.True((await _service.RecordAckAsync(newer)).IsSuccess);
        Assert.True((await _service.RecordAckAsync(uncertain)).IsSuccess);
        Assert.False((await _service.RecordAckAsync(initial)).IsSuccess);
        Assert.False((await _service.RecordAckAsync(newer)).IsSuccess);
        Assert.True((await _service.RecordAckAsync(newer with { ScratchDirectories = [] })).IsSuccess);
        Assert.False((await _service.RecordAckAsync(newer)).IsSuccess);
        Assert.False((await _service.EvaluateDeletionEligibilityAsync(Id)).Eligible);
        _clock.Advance(TimeSpan.FromSeconds(1));
        Assert.True((await _service.RecordAckAsync(Proof(m))).IsSuccess);
        Assert.True((await _service.EvaluateDeletionEligibilityAsync(Id)).Eligible);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ExpandedGitCoverageInvalidatesInheritedAndRepeatedBundle(bool dirty)
    {
        var clean = _data.Threads[0] with { HasDirtyWorktree = false };
        Assert.True(await _inventory.RecordAsync(Id, Generation, Epoch, Term, _data with
            { Threads = [clean], InventoryRevision = 2, SupersessionAuditEntryId = "clean" }));
        var expanded = dirty ? clean with { HasDirtyWorktree = true } :
            clean with { GitRefs = ["refs/heads/new"], GitBundleDigest = null };
        Assert.True(await _inventory.RecordAsync(Id, Generation, Epoch, Term, _data with
            { Threads = [expanded], InventoryRevision = 3 }));
        var m = await Manifest();
        Assert.Null(Assert.Single(m.Threads, t => t.ThreadId == clean.ThreadId).WorktreeManifestDigest);
        Assert.True((await _service.RecordAckAsync(Proof(m))).IsSuccess);
        Assert.False((await _service.EvaluateDeletionEligibilityAsync(Id)).Eligible);
    }

    [Fact]
    public async Task TransactionGuardRejectsDrainAndWakeDespiteCachedTerm()
    {
        _guardAllows = () => false;
        Assert.False((await _arbiter.TrySleepAsync(Id, Term)).IsSuccess);
        Assert.Empty(_events);
        _guardAllows = () => true;
        await Sleep();
        _guardAllows = () => false;
        Assert.False((await _arbiter.WakeAsync(Id, Term, "run", default)).IsSuccess);
        await _provider.DidNotReceiveWithAnyArgs().StartAsync(default, default);
    }

    [Fact]
    public async Task NewAuthorityMustReauthorizePresentVmBeforeRetryingDelete()
    {
        var m = await Verified();
        var old = (await _service.IssueDeletionReceiptAsync(m, Proof(m).Ack, default)).Value;
        _provider.DeleteAsync(External, old.ReceiptId, Arg.Any<CancellationToken>()).Returns(Task.FromException(new TimeoutException()));
        Assert.False((await _service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        _currentTerm = Term.Next();
        _provider.GetAsync(External, Arg.Any<CancellationToken>()).Returns(Observed(SandboxState.Sleeping));
        Assert.False((await _service.DeleteWithEvacuationAsync(Id, _currentTerm)).IsSuccess);
        _clock.Advance(TimeSpan.FromSeconds(1));
        var proof = Proof(m);
        Assert.True((await _service.RecordAckAsync(proof with { Ack = proof.Ack with { AuthorityTerm = _currentTerm } })).IsSuccess);
        _provider.GetAsync(External, Arg.Any<CancellationToken>()).Returns(
            Observed(SandboxState.Sleeping) with { Generation = Generation.Next() }, Observed(SandboxState.Sleeping));
        Assert.False((await _service.DeleteWithEvacuationAsync(Id, _currentTerm)).IsSuccess);
        var result = await _service.DeleteWithEvacuationAsync(Id, _currentTerm);
        Assert.True(result.IsSuccess, result.Error?.Message);
        Assert.Equal(_currentTerm, result.Value.AuthorityTerm);
        Assert.NotEqual(old.ReceiptId, result.Value.ReceiptId);
        Assert.NotNull(await _service.GetDeletionReceiptAsync(old.ReceiptId, default));
        Assert.Empty(await _ledger.ListUnsettledAsync(default).ToListAsync());
        await _provider.Received(1).DeleteAsync(External, result.Value.ReceiptId, Arg.Any<CancellationToken>());
    }

    [Fact]
    public async Task FollowerStartupProjectsPeerWithoutExpiringHoldsOrRecovering()
    {
        await Hold(HoldKind.Manual, 1);
        _clock.Advance(TimeSpan.FromMinutes(2));
        _observer.ClearReceivedCalls();
        _follower = true;
        await Worker.StartAsync(default);
        await Worker.StopAsync(default);
        _observer.Received().OnPeerStateChanged(new("internal-peer"), PeerConnectionState.Active);
        Assert.Equal(1, await WriteSql("UPDATE lifecycle_holds SET state = state WHERE state = 'active'"));
        await _provider.DidNotReceiveWithAnyArgs().GetAsync(default, default);
    }

    [Fact]
    public void HostingEnumerationDoesNotResolveWriter()
    {
        using var services = new ServiceCollection().AddLogging()
            .AddSingleton<ISqliteWriteExecutor>(_ => throw new InvalidOperationException("Writer acquired early"))
            .AddNoeSandboxLifecycle().BuildServiceProvider();
        Assert.Single(services.GetServices<IHostedService>());
    }

    [Fact]
    public async Task LifecycleAndLedgerHostedServicesLeaveDatabaseUnlockedUntilStartup()
    {
        var directory = Path.Combine(_directory.FullName, "host");
        var path = Path.Combine(directory, "noe.db");
        await using var services = new ServiceCollection().AddLogging()
            .AddNoeSqliteWriters(directory).AddNoeQueueEngine().AddNoeLedger(() => Term)
            .AddNoeSandboxLifecycle().BuildServiceProvider();
        var hosted = services.GetServices<IHostedService>().ToArray();
        Assert.Single(hosted.OfType<BackgroundService>());
        var ledger = Assert.Single(hosted.OfType<LedgerSchemaInitializer>());
        Assert.False(File.Exists(path + ".lock"));
        await new NoeDbInitializer().InitializeAsync(path, directory);
        await ledger.StartAsync(default);
        Assert.True(services.GetRequiredService<MainSqliteWriterActor>().Metrics.LastCommitSeq > 0);
    }

    [Fact]
    public async Task SynchronousWarmWakeRejectsWorkUntilManagementAndAllReadinessStagesPass()
    {
        await Sleep();
        var result = await _arbiter.WakeAsync(Id, Term, "run", default);
        Assert.Equal(SandboxState.Waking, result.Value.CurrentState);
        _provider.GetAsync(External, Arg.Any<CancellationToken>()).Returns(Observed(SandboxState.Running));
        _provider.GetReadinessAsync(External, Arg.Any<CancellationToken>()).Returns(Ready(false), Ready());
        await Worker.StartAsync(default);
        try
        {
            var pending = await _store.GetStatusAsync(Id);
            Assert.Equal(SandboxState.Waking, pending.State);
            Assert.False((await _arbiter.AcquireHoldAsync(new(Id, HoldKind.Manual, "user", Term), default)).IsSuccess);
            _clock.SetUtcNow(pending.DeadlineUtc!.Value);
            await WaitUntil(s => s.State == SandboxState.Running);
            await Hold(HoldKind.ActiveTurn);
        }
        finally { await Worker.StopAsync(default); }
    }

    [Fact]
    public async Task BootstrapCanFinishWarmWakeThroughLifecycleReadinessFence()
    {
        await Sleep();
        _provider.GetAsync(External, Arg.Any<CancellationToken>()).Returns(Observed(SandboxState.Sleeping),
            Observed(SandboxState.Running));
        _provider.GetReadinessAsync(External, Arg.Any<CancellationToken>()).Returns(Ready());
        var coordinator = new SandboxBootstrapCoordinator(_provider, new InMemoryBootstrapTokenStore(),
            Substitute.For<IBootstrapEnvCleaner>(), new InMemorySandboxStateTracker(), arbiter: _arbiter, currentTerm: () => Term);
        var result = await coordinator.EnsureAwakeAndReadyAsync(External, executionIntent: PreWakeTrigger.Run);
        Assert.True(result.IsReady, result.DiagnosticMessage);
        Assert.True(result.WakeTriggered);
        Assert.Equal(SandboxState.Running, (await _store.GetStatusAsync(Id)).State);
        await _provider.Received(1).GetReadinessAsync(External, Arg.Any<CancellationToken>());
        await Hold(HoldKind.ActiveTurn);
    }

    [Fact]
    public async Task ReadinessCannotDialDrainingGuestEvenWhenManagementStillReportsRunning()
    {
        Assert.True((await _arbiter.BeginDrainAsync(Id, Term, "sleep", default)).IsSuccess);
        _provider.GetAsync(External, Arg.Any<CancellationToken>()).Returns(Observed(SandboxState.Running));
        var coordinator = new SandboxBootstrapCoordinator(_provider, new InMemoryBootstrapTokenStore(),
            Substitute.For<IBootstrapEnvCleaner>(), new InMemorySandboxStateTracker(), arbiter: _arbiter, currentTerm: () => Term);
        Assert.False((await coordinator.EnsureAwakeAndReadyAsync(External)).IsReady);
        await _provider.DidNotReceiveWithAnyArgs().GetReadinessAsync(default, default);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task PendingTransitionsRecoverAfterManagementFailsAtStartup(bool deleting)
    {
        if (deleting)
        {
            await Verified();
            _provider.DeleteAsync(External, Arg.Any<DeletionReceiptId>(), Arg.Any<CancellationToken>())
                .Returns(Task.FromException(new TimeoutException()));
            Assert.False((await _service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        }
        else
        {
            await _arbiter.BeginDrainAsync(Id, Term, "sleep", default);
            await WriteSql("UPDATE sandbox_lifecycle SET PauseCommitted = 1");
        }
        var deadline = (await _store.GetStatusAsync(Id)).DeadlineUtc!.Value;
        _provider.GetAsync(External, Arg.Any<CancellationToken>()).Returns(
            Task.FromException<SandboxInfo?>(new IOException("Unavailable")),
            Task.FromResult(deleting ? null : (SandboxInfo?)Observed(SandboxState.Sleeping)));
        await Worker.StartAsync(default);
        try
        {
            _clock.SetUtcNow(deadline);
            await WaitUntil(s => s.State == (deleting ? SandboxState.Deleted : SandboxState.Sleeping));
        }
        finally { await Worker.StopAsync(default); }
    }

    [Fact]
    public async Task DeleteDeadlineRemainsDueOnFollowerAndRecoversAfterPromotion()
    {
        await Verified();
        var due = (await _store.GetStatusAsync(Id)).DeadlineUtc!.Value;
        _clock.SetUtcNow(due);
        await WriteSql($"UPDATE restore_drills SET executed_at_ms = {_clock.GetUtcNow().ToUnixTimeMilliseconds()}");
        _guardAllows = () => false;
        await Worker.StartAsync(default);
        try
        {
            Assert.Equal(due, (await _store.GetStatusAsync(Id)).DeadlineUtc);
            await _provider.DidNotReceiveWithAnyArgs().DeleteAsync(default, default, default);
            _guardAllows = () => true;
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            while ((await _store.GetStatusAsync(Id, timeout.Token)).State == SandboxState.Sleeping)
            {
                _clock.Advance(TimeSpan.FromMinutes(1));
                await Task.Delay(20, timeout.Token);
            }
            await WaitUntil(s => s.State == SandboxState.Deleted && s.DeadlineUtc == null);
        }
        finally { await Worker.StopAsync(default); }
    }

    [Fact]
    public async Task AutomaticDeletionRearmsOnMissingEvidenceAndStaleDrillThenDeletesOnce()
    {
        await Sleep();
        var due = (await _store.GetStatusAsync(Id)).DeadlineUtc!.Value;
        await Worker.StartAsync(default);
        try
        {
            _clock.SetUtcNow(due);
            await WaitUntil(s => s.DeadlineUtc > due);
            var firstRetry = (await _store.GetStatusAsync(Id)).DeadlineUtc!.Value;
            var manifest = await Manifest();
            Assert.True((await _service.RecordAckAsync(Proof(manifest))).IsSuccess);
            _clock.SetUtcNow(firstRetry);
            await WaitUntil(s => s.DeadlineUtc > firstRetry);
            await _provider.DidNotReceiveWithAnyArgs().DeleteAsync(default, default, default);
            await WriteSql($"UPDATE restore_drills SET executed_at_ms = {_clock.GetUtcNow().ToUnixTimeMilliseconds()}");
            _clock.SetUtcNow((await _store.GetStatusAsync(Id)).DeadlineUtc!.Value);
            await WaitUntil(s => s.State == SandboxState.Deleted && s.DeadlineUtc == null);
            await _provider.Received(1).DeleteAsync(External, Arg.Any<DeletionReceiptId>(), Arg.Any<CancellationToken>());
        }
        finally { await Worker.StopAsync(default); }
    }

    [Fact]
    public async Task StaleDeleteTimerCannotRebuildManifestAfterWake()
    {
        await Sleep();
        _clock.SetUtcNow((await _store.GetStatusAsync(Id)).DeadlineUtc!.Value);
        var stale = Assert.Single(await Due());
        await _arbiter.WakeAsync(Id, Term, "run", default);
        _provider.GetAsync(External, Arg.Any<CancellationToken>()).Returns(Observed(SandboxState.Running));
        _provider.GetReadinessAsync(External, Arg.Any<CancellationToken>()).Returns(Ready());
        var replay = await _queue.EnqueueAsync(SandboxLifecycleStore.DeadlineQueue, new()
            { Lane = QueueLane.Housekeeping, PayloadJson = stale.PayloadJson }, default);
        await Worker.StartAsync(default);
        try
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            while (await WriteSql($"UPDATE queue_items SET priority = priority WHERE id = {replay.ItemId} AND status = 'done'") == 0)
                await Task.Delay(10, timeout.Token);
            await Hold(HoldKind.ActiveTurn);
            await _provider.DidNotReceiveWithAnyArgs().DeleteAsync(default, default, default);
        }
        finally { await Worker.StopAsync(default); }
    }

    [Theory]
    [InlineData("DELETE FROM restore_drills")]
    [InlineData("UPDATE restore_drills SET target_kind = 'empty_node'")]
    [InlineData("UPDATE restore_drills SET outcome = 'failed'")]
    [InlineData("UPDATE restore_drills SET executed_at_ms = executed_at_ms - 604800000")]
    public async Task MissingOrExpiredT21BlocksReceiptAndExplicitDeletion(string invalidate)
    {
        var m = await Verified();
        await WriteSql(invalidate);
        var issuance = await _service.IssueDeletionReceiptAsync(m, Proof(m).Ack, default);
        Assert.False(issuance.IsSuccess);
        Assert.Contains("T21", issuance.Error.Message);
        Assert.False((await _service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        Assert.Equal(SandboxState.Sleeping, (await _store.GetStatusAsync(Id)).State);
        Assert.Empty(await _arbiter.ListActiveHoldsAsync(Id, default));
        Assert.Empty(await _ledger.ListUnsettledAsync(default).ToListAsync());
        await _provider.DidNotReceiveWithAnyArgs().DeleteAsync(default, default, default);
    }

    [Fact]
    public async Task ExpiryAfterDeletingCommitsPreventsDispatchAndConsumesOnlyOwnLease()
    {
        var m = await Verified();
        var receipt = (await _service.IssueDeletionReceiptAsync(m, Proof(m).Ack, default)).Value;
        _observer.When(x => x.OnPeerStateChanged(new("internal-peer"), PeerConnectionState.Deleting))
            .Do(_ => _clock.Advance(TimeSpan.FromDays(8)));
        Assert.False((await _service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        Assert.False(await _service.IsVerifiedAsync(External, receipt.ReceiptId, default));
        Assert.Empty(await _arbiter.ListActiveHoldsAsync(Id, default));
        Assert.Equal(SandboxState.Deleting, (await _store.GetStatusAsync(Id)).State);
        await _provider.DidNotReceiveWithAnyArgs().DeleteAsync(default, default, default);
        await _mesh.DidNotReceiveWithAnyArgs().DeletePeerAsync("", default);
    }

    [Fact]
    public async Task IndependentEvacuationLeaseBlocksEligibilityIssuanceAndDeletion()
    {
        var m = await Verified();
        var lease = await Hold(HoldKind.Evacuation);
        var duplicate = await _arbiter.AcquireHoldAsync(new(Id, HoldKind.Evacuation, "evacuation", Term), default);
        Assert.False(duplicate.IsSuccess);
        var check = await _service.EvaluateDeletionEligibilityAsync(Id);
        Assert.Contains(check.BlockingReasons, reason => reason.Contains(lease.HoldId.Value, StringComparison.Ordinal));
        Assert.False((await _service.IssueDeletionReceiptAsync(m, Proof(m).Ack, default)).IsSuccess);
        Assert.False((await _service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        Assert.Equal(lease.HoldId, Assert.Single(await _arbiter.ListActiveHoldsAsync(Id, default)).HoldId);
        await _provider.DidNotReceiveWithAnyArgs().DeleteAsync(default, default, default);
        Assert.True(await _arbiter.ReleaseHoldAsync(lease.HoldId, default));
        Assert.True((await _service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
    }

    [Theory]
    [InlineData(HoldKind.Compaction)]
    [InlineData(HoldKind.ActiveTurn)]
    public async Task WorkConflictsWithEvacuationLeaseAndManifestInEitherOrder(HoldKind work)
    {
        var workHold = await Hold(work);
        Assert.False((await _arbiter.AcquireHoldAsync(new(Id, HoldKind.Evacuation, "owner", Term), default)).IsSuccess);
        Assert.False((await _service.BuildManifestAsync(Id, default)).IsSuccess);
        await _arbiter.ReleaseHoldAsync(workHold.HoldId, default);
        var evacuation = await Hold(HoldKind.Evacuation);
        Assert.False((await _arbiter.AcquireHoldAsync(new(Id, work, "worker", Term), default)).IsSuccess);
        await _arbiter.ReleaseHoldAsync(evacuation.HoldId, default);
        await Manifest();
        Assert.False((await _arbiter.AcquireHoldAsync(new(Id, work, "worker", Term), default)).IsSuccess);
    }

    [Fact]
    public async Task ObserverReceivesCommittedPeerTransitionsThroughDeletion()
    {
        await Verified();
        Assert.True((await _service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        Received.InOrder(() =>
        {
            _observer.OnPeerStateChanged(new("internal-peer"), PeerConnectionState.Active);
            _observer.OnPeerStateChanged(new("internal-peer"), PeerConnectionState.Draining);
            _observer.OnPeerStateChanged(new("internal-peer"), PeerConnectionState.Sleeping);
            _observer.OnPeerStateChanged(new("internal-peer"), PeerConnectionState.Evacuating);
            _observer.OnPeerStateChanged(new("internal-peer"), PeerConnectionState.Deleting);
            _observer.OnPeerStateChanged(new("internal-peer"), PeerConnectionState.Deleted);
        });
    }

    [Fact]
    public async Task LegacyInventoryGainsRevisionOnceAndRetainsOriginalEvidence()
    {
        var legacyJson = JsonSerializer.Serialize(new { _data.Threads, _data.ScratchDirectories, _data.RetainedArtifactDigests });
        await WriteSql($"""
            ALTER TABLE sandbox_evacuation_inventory DROP COLUMN inventory_revision;
            UPDATE sandbox_evacuation_inventory SET InventoryJson = '{legacyJson}', Digest = '{Sha256Digest.Compute(legacyJson)}'
            """);
        await _store.InitializeAsync();
        await _store.InitializeAsync();
        Assert.False(await _inventory.RecordAsync(Id, Generation, Epoch, Term, _data));
        Assert.True(await _inventory.RecordAsync(Id, Generation, Epoch, Term, new([], [], [], InventoryRevision: 2)));
        var restored = await Manifest();
        Assert.Equal(3, restored.Threads.Count);
        Assert.Equal(_data.RetainedArtifactDigests, restored.RetainedArtifactDigests);
    }

    [Fact]
    public async Task RevisionFencesStaleInventoryAndOnlyAuditedSupersessionCanDropMandatoryItems()
    {
        var old = _data.Threads[0] with { CheckpointGaps = ["gap"] };
        Assert.True(await _inventory.RecordAsync(Id, Generation, Epoch, Term,
            _data with { InventoryRevision = 2, Threads = [old] }));
        var incomplete = new SandboxInventory([old with
        {
            AttachmentDigests = [], GitRefs = [], HasDirtyWorktree = false, GitBundleDigest = null, CheckpointGaps = []
        }], [], [], InventoryRevision: 2);
        Assert.False(await _inventory.RecordAsync(Id, Generation, Epoch, Term, incomplete));
        Assert.False(await _inventory.RecordAsync(Id, Generation, Epoch, Term, incomplete with { InventoryRevision = 1 }));
        Assert.True(await _inventory.RecordAsync(Id, Generation, Epoch, Term, incomplete with { InventoryRevision = 3 }));
        var m = await Manifest();
        var entry = Assert.Single(m.Threads, t => t.ThreadId == old.ThreadId);
        Assert.Equal(old.AttachmentDigests, entry.AttachmentDigests);
        Assert.Equal(old.GitRefs, entry.GitRefs);
        Assert.Equal(old.CheckpointGaps, entry.CheckpointGaps);
        Assert.True(entry.HasDirtyWorktree);
        Assert.Equal(old.GitBundleDigest, entry.WorktreeManifestDigest);
        Assert.Equal(_data.ScratchDirectories, m.ScratchDirectories);
        Assert.Equal(_data.RetainedArtifactDigests, m.RetainedArtifactDigests);
        Assert.True(await _inventory.RecordAsync(Id, Generation, Epoch, Term,
            incomplete with { InventoryRevision = 4, SupersessionAuditEntryId = "approved-change" }));
        var revised = await Manifest();
        Assert.Empty(revised.ScratchDirectories);
        Assert.Empty(revised.RetainedArtifactDigests);
        Assert.Empty(Assert.Single(revised.Threads, t => t.ThreadId == old.ThreadId).AttachmentDigests);
    }

    [Theory]
    [InlineData("internal-peer")]
    [InlineData("unrelated")]
    public async Task OnlyConfiguredDistinctAnchorMayAcknowledge(string peer)
    {
        var evidence = Proof(await Manifest());
        Assert.False((await _service.RecordAckAsync(evidence with
            { Ack = evidence.Ack with { ReplicatedToPeerId = new(peer) } })).IsSuccess);
        Assert.False((await _service.EvaluateDeletionEligibilityAsync(Id)).Eligible);
    }

    [Fact]
    public async Task NewEvidenceAndTermReplaceReceiptWithinSameGeneration()
    {
        var m = await Verified();
        var proof = Proof(m);
        var old = (await _service.IssueDeletionReceiptAsync(m, proof.Ack, default)).Value;
        _clock.Advance(TimeSpan.FromSeconds(1));
        var changed = Proof(m);
        Assert.True((await _service.RecordAckAsync(changed)).IsSuccess);
        var updated = (await _service.IssueDeletionReceiptAsync(m, changed.Ack, default)).Value;
        Assert.NotEqual(old.ReceiptId, updated.ReceiptId);
        Assert.False(await _service.VerifyAsync(old));
        _currentTerm = Term.Next();
        Assert.False(await _service.VerifyAsync(updated));
        _clock.Advance(TimeSpan.FromSeconds(1));
        var fresh = changed with { Ack = changed.Ack with { AuthorityTerm = _currentTerm, AcknowledgedAtUtc = _clock.GetUtcNow() } };
        Assert.True((await _service.RecordAckAsync(fresh)).IsSuccess);
        var replacement = (await _service.IssueDeletionReceiptAsync(m, fresh.Ack, default)).Value;
        Assert.NotEqual(updated.ReceiptId, replacement.ReceiptId);
        Assert.True(await _service.VerifyAsync(replacement));
        Assert.NotNull(await _service.GetDeletionReceiptAsync(old.ReceiptId, default));
        Assert.NotNull(await _service.GetDeletionReceiptAsync(updated.ReceiptId, default));
        Assert.Equal(2, await WriteSql("UPDATE deletion_receipts SET issued_by = issued_by WHERE superseded_at_ms IS NOT NULL"));
        Assert.Equal(replacement.ReceiptId, (await _service.DeleteWithEvacuationAsync(Id, _currentTerm)).Value.ReceiptId);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task StartupReconcilesUnknownDeleteEvenWithoutCurrentAuthorization(bool gone)
    {
        await Verified();
        _provider.DeleteAsync(External, Arg.Any<DeletionReceiptId>(), Arg.Any<CancellationToken>())
            .Returns(Task.FromException(new TimeoutException()));
        Assert.False((await _service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        await WriteSql("DELETE FROM restore_drills");
        _provider.GetAsync(External, Arg.Any<CancellationToken>()).Returns(gone ? null : Observed(SandboxState.Sleeping));
        await Worker.StartAsync(default);
        try
        {
            Assert.Equal(gone ? SandboxState.Deleted : SandboxState.Deleting, (await _store.GetStatusAsync(Id)).State);
            await _provider.Received(1).GetAsync(External, Arg.Any<CancellationToken>());
            await _provider.Received(1).DeleteAsync(External, Arg.Any<DeletionReceiptId>(), Arg.Any<CancellationToken>());
            await _mesh.DidNotReceiveWithAnyArgs().DeletePeerAsync("", default);
        }
        finally { await Worker.StopAsync(default); }
    }

    [Fact]
    public async Task AcceptedWakeSurvivesStartupAndWaitsForManagementAndGuestSynchronization()
    {
        await Sleep();
        _provider.StartAsync(External, Arg.Any<CancellationToken>()).Returns(
            new WakeOutcome(External, SandboxState.Sleeping, SandboxState.Starting, false, false, TimeSpan.Zero, _clock.GetUtcNow()));
        Assert.True((await _arbiter.WakeAsync(Id, Term, "Run", default)).IsSuccess);
        _provider.GetAsync(External, Arg.Any<CancellationToken>()).Returns(
            Observed(SandboxState.Starting), Observed(SandboxState.Running));
        _provider.GetReadinessAsync(External, Arg.Any<CancellationToken>()).Returns(Ready(false), Ready());
        await Worker.StartAsync(default);
        try
        {
            var pending = await _store.GetStatusAsync(Id);
            Assert.Equal(SandboxState.Starting, pending.State);
            await _provider.DidNotReceiveWithAnyArgs().GetReadinessAsync(default, default);
            _clock.SetUtcNow(pending.DeadlineUtc!.Value);
            await WaitUntil(s => s.State == SandboxState.Waking);
            Assert.False((await _arbiter.AcquireHoldAsync(new(Id, HoldKind.ActiveTurn, "turn", Term), default)).IsSuccess);
            _clock.SetUtcNow((await _store.GetStatusAsync(Id)).DeadlineUtc!.Value);
            await WaitUntil(s => s.State == SandboxState.Running);
            await _provider.Received(1).StartAsync(External, Arg.Any<CancellationToken>());
            await _provider.Received(2).GetReadinessAsync(External, Arg.Any<CancellationToken>());
        }
        finally { await Worker.StopAsync(default); }
    }

    [Fact]
    public async Task ControlLaneConsumesPlacementPayloadOnlyForCurrentSleepCycleAndGeneration()
    {
        await Sleep();
        var payload = new SandboxLifecycleWakePayload("wake", Id, External, Generation, new("project"),
            new("thread"), PreWakeTrigger.Terminal, _clock.GetUtcNow());
        async Task Enqueue(SandboxLifecycleWakePayload request)
        {
            var result = await _queue.EnqueueAsync(new("sandbox_lifecycle"), new()
            {
                Lane = QueueLane.Control, PayloadJson = JsonSerializer.Serialize(request, JsonSerializerOptions.Web)
            }, default);
            Assert.Equal(EnqueueStatus.Enqueued, result.Status);
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            while (await WriteSql($"UPDATE queue_items SET priority = priority WHERE id = {result.ItemId} AND status = 'done'") == 0)
                await Task.Delay(10, timeout.Token);
        }
        await Worker.StartAsync(default);
        try
        {
            await Enqueue(payload with { Generation = Generation.Next() });
            await Enqueue(payload with { ExternalId = new("other") });
            await Enqueue(payload with { RequestedAtUtc = payload.RequestedAtUtc.AddMinutes(-1) });
            await _provider.DidNotReceiveWithAnyArgs().StartAsync(default, default);
            _provider.GetAsync(External, Arg.Any<CancellationToken>()).Returns(Observed(SandboxState.Running));
            _provider.GetReadinessAsync(External, Arg.Any<CancellationToken>()).Returns(Ready());
            await Enqueue(payload);
            var pending = await _store.GetStatusAsync(Id);
            Assert.Equal(SandboxState.Waking, pending.State);
            _clock.SetUtcNow(pending.DeadlineUtc!.Value);
            await WaitUntil(s => s.State == SandboxState.Running);
            _clock.Advance(TimeSpan.FromSeconds(1));
            await Sleep();
            await Enqueue(payload);
            Assert.Equal(SandboxState.Sleeping, (await _store.GetStatusAsync(Id)).State);
            await Enqueue(payload with { RequestedAtUtc = _clock.GetUtcNow() });
            await _provider.Received(2).StartAsync(External, Arg.Any<CancellationToken>());
        }
        finally { await Worker.StopAsync(default); }
    }

    [Fact]
    public async Task StartupRecreatesMissingDeadlineOnce()
    {
        var before = await _store.GetStatusAsync(Id);
        Assert.Equal(1, await WriteSql("""
            INSERT INTO dedupe_receipts(scope,key,payload_digest,outcome,result_ref,created_at_ms,expires_at_ms)
            SELECT queue_name,idempotency_key,payload_digest,'done','1',created_at_ms,9999999999999
            FROM queue_items WHERE status = 'ready'
            """));
        Assert.Equal(1, await WriteSql("DELETE FROM queue_items WHERE status = 'ready'"));
        await Worker.StartAsync(default);
        await Worker.StopAsync(default);
        await _store.ReconcileDeadlinesAsync();
        _clock.SetUtcNow(before.DeadlineUtc!.Value);
        Assert.Equal($"sbx-sleep-check:{Id}:{Generation}", Assert.Single(await Due()).IdempotencyKey);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task FinalNackBeforeDeserializationRequiresAuthorityInsideReplacementTransaction(bool fenceReplacement)
    {
        var due = (await _store.GetStatusAsync(Id)).DeadlineUtc!.Value;
        _clock.SetUtcNow(due.AddSeconds(-1));
        Assert.Equal(1, await WriteSql("UPDATE queue_items SET max_attempts = 1 WHERE status = 'ready'"));
        await Worker.StartAsync(default);
        try
        {
            int checks = 0;
            var fenced = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            _guardAllows = () =>
            {
                // Fail before decoding, return authority for recovery, then optionally fence the write.
                int check = Interlocked.Increment(ref checks);
                if (fenceReplacement && check >= 3)
                {
                    fenced.TrySetResult();
                    return false;
                }
                return check != 1;
            };
            _clock.SetUtcNow(due);
            if (fenceReplacement)
            {
                await fenced.Task.WaitAsync(TimeSpan.FromSeconds(5));
                Assert.Equal(1, await WriteSql("UPDATE queue_items SET priority = priority WHERE status = 'dead' AND idempotency_key IS NOT NULL"));
                Assert.Equal(0, await WriteSql("UPDATE queue_items SET priority = priority WHERE status IN ('ready','leased')"));
                _guardAllows = () => true;
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
                while ((await _store.GetStatusAsync(Id, timeout.Token)).State == SandboxState.Running)
                {
                    _clock.Advance(TimeSpan.FromMinutes(1));
                    await Task.Delay(20, timeout.Token);
                }
            }
            // In the transient case no time advances after the NACK and no other delivery wakes the worker.
            await WaitUntil(s => s.State == SandboxState.Sleeping);
            Assert.Equal(1, await WriteSql("UPDATE queue_items SET priority = priority WHERE status = 'dead' AND idempotency_key IS NULL"));
            await _provider.Received(1).SleepAsync(External, Arg.Any<CancellationToken>());
        }
        finally { await Worker.StopAsync(default); }
    }

    [Fact]
    public async Task FinalLeaseExpiringAfterStartupIsReconciledWithoutAnotherDelivery()
    {
        _clock.SetUtcNow((await _store.GetStatusAsync(Id)).DeadlineUtc!.Value);
        Assert.Equal(1, await WriteSql("UPDATE queue_items SET max_attempts = 1 WHERE status = 'ready'"));
        var final = Assert.Single(await Due());
        Assert.Equal(final.MaxAttempts, final.Attempt);
        await Worker.StartAsync(default);
        try
        {
            Assert.Equal(1, await WriteSql("UPDATE queue_items SET priority = priority WHERE status = 'leased' AND idempotency_key IS NOT NULL"));
            _clock.SetUtcNow(final.LeaseExpiresAt);
            await _services.GetRequiredService<SqliteQueueEngine>().RecoverExpiredLeasesAsync();
            Assert.Equal(1, await WriteSql("UPDATE queue_items SET priority = priority WHERE status = 'dead' AND last_error = 'lease_expired'"));
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            while ((await _store.GetStatusAsync(Id, timeout.Token)).State == SandboxState.Running)
            {
                _clock.Advance(TimeSpan.FromMinutes(1));
                await Task.Delay(20, timeout.Token);
            }
            await WaitUntil(s => s.State == SandboxState.Sleeping);
            await _provider.Received(1).SleepAsync(External, Arg.Any<CancellationToken>());
        }
        finally { await Worker.StopAsync(default); }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task DeadLetterRetiresExhaustedKeyAndRearmsOngoingDeadline(bool peerCleanup)
    {
        if (peerCleanup)
        {
            await Verified();
            _mesh.DeletePeerAsync(Peer, Arg.Any<CancellationToken>()).Returns(Task.FromException(new IOException()));
            _mesh.ListPeersAsync(Arg.Any<CancellationToken>()).Returns(Task.FromException<IReadOnlyList<MeshPeer>>(new IOException()));
            Assert.True((await _service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        }
        else
        {
            await Hold(HoldKind.ActiveTurn);
            _heartbeat.SendAsync(External, 18420, Arg.Any<CancellationToken>()).Returns(false);
        }
        var original = (await _store.GetStatusAsync(Id)).DeadlineUtc!.Value;
        Assert.Equal(1, await WriteSql("UPDATE queue_items SET max_attempts = 1 WHERE status = 'ready'"));
        await Worker.StartAsync(default);
        try
        {
            _clock.SetUtcNow(original);
            await WaitUntil(s => s.DeadlineUtc > original);
        }
        finally { await Worker.StopAsync(default); }
        Assert.Equal(1, await WriteSql("UPDATE queue_items SET priority = priority WHERE status = 'dead' AND idempotency_key IS NULL"));
        _clock.SetUtcNow((await _store.GetStatusAsync(Id)).DeadlineUtc!.Value);
        var replacement = Assert.Single(await Due());
        Assert.Equal(peerCleanup ? "peer" : "held", JsonSerializer.Deserialize<SandboxDeadline>(replacement.PayloadJson)!.Action);
        Assert.Equal(1, replacement.Attempt);
    }

    [Fact]
    public async Task LosingAuthorityWhileRearmingDeadLetterAutomaticallyRecoversTheDeadline()
    {
        await Hold(HoldKind.ActiveTurn);
        var original = (await _store.GetStatusAsync(Id)).DeadlineUtc!.Value;
        Assert.Equal(1, await WriteSql("UPDATE queue_items SET max_attempts = 1 WHERE status = 'ready'"));
        var lostAuthority = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _heartbeat.SendAsync(External, 18420, Arg.Any<CancellationToken>()).Returns(_ =>
        {
            // Fence the rearm transaction and the worker's first recovery check after the NACK.
            int checks = 0;
            _guardAllows = () =>
            {
                if (++checks == 2)
                    lostAuthority.SetResult();
                return checks is not (2 or 3);
            };
            return Task.FromResult(false);
        }, _ => Task.FromResult(true));
        await Worker.StartAsync(default);
        try
        {
            _clock.SetUtcNow(original);
            await lostAuthority.Task.WaitAsync(TimeSpan.FromSeconds(5));
            Assert.Equal(original, (await _store.GetStatusAsync(Id)).DeadlineUtc);
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            while ((await _store.GetStatusAsync(Id, timeout.Token)).DeadlineUtc == original)
            {
                _clock.Advance(TimeSpan.FromMinutes(1));
                await Task.Delay(20, timeout.Token);
            }
            await _heartbeat.Received(2).SendAsync(External, 18420, Arg.Any<CancellationToken>());
        }
        finally { await Worker.StopAsync(default); }
    }

    [Fact]
    public async Task DeadlineWorkerSendsHeartbeatThenSleepsOnceAfterRelease()
    {
        var held = await Hold(HoldKind.ActiveTurn);
        var heartbeat = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var sleep = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _heartbeat.SendAsync(External, 18420, Arg.Any<CancellationToken>()).Returns(_ =>
        {
            heartbeat.TrySetResult();
            return Task.FromResult(true);
        });
        _provider.SleepAsync(External, Arg.Any<CancellationToken>()).Returns(_ =>
        {
            sleep.TrySetResult();
            return Task.CompletedTask;
        });
        var worker = Assert.Single(_services.GetServices<IHostedService>().OfType<BackgroundService>());
        await worker.StartAsync(default);
        try
        {
            _clock.Advance(TimeSpan.FromMinutes(10));
            await heartbeat.Task.WaitAsync(TimeSpan.FromSeconds(5));
            await _arbiter.ReleaseHoldAsync(held.HoldId, default);
            _clock.Advance(TimeSpan.FromMinutes(12));
            await sleep.Task.WaitAsync(TimeSpan.FromSeconds(5));
        }
        finally { await worker.StopAsync(default); }
        Assert.Equal(SandboxState.Sleeping, (await _store.GetStatusAsync(Id)).State);
        await _heartbeat.Received(1).SendAsync(External, 18420, Arg.Any<CancellationToken>());
        await _provider.Received(1).SleepAsync(External, Arg.Any<CancellationToken>());
    }

    [Fact]
    public async Task InventoryRetainsHostedHistoryAndRejectsJournalRegression()
    {
        var activeOnly = _data with { InventoryRevision = 2, Threads = [_data.Threads[0]] };
        Assert.True(await _inventory.RecordAsync(Id, Generation, Epoch, Term, activeOnly));
        Assert.False(await _inventory.RecordAsync(Id, Generation, Epoch, Term,
            _data with { InventoryRevision = 3, Threads = [_data.Threads[2] with { CommittedByteEnd = 1 }] }));
        Assert.False(await _inventory.RecordAsync(Id, Generation.Next(), Epoch, Term, activeOnly));
        var manifest = await Manifest();
        Assert.Equal(3, manifest.Threads.Count);
        Assert.Equal(302, Assert.Single(manifest.Threads, t => t.IsArchived).JournalByteLength);
    }

    [Fact]
    public async Task ArchivedThreadIsMandatoryAndMismatchedGenerationDigestOrFrameIsRejected()
    {
        var m = await Manifest();
        Assert.Equal(3, m.Threads.Count);
        var archived = Assert.Single(m.Threads, t => t.IsArchived);
        var evidence = Proof(m);
        var proof = Assert.Single(evidence.Threads, t => t.ThreadId == archived.ThreadId);
        var ack = evidence.Ack;
        var partial = evidence with
        {
            Threads = evidence.Threads.Where(p => p != proof).ToArray(),
            Ack = ack with { AcknowledgedThreads = ack.AcknowledgedThreads.Where(id => id != archived.ThreadId).ToArray() }
        };
        Assert.True((await _service.RecordAckAsync(partial)).IsSuccess);
        var check = await _service.EvaluateDeletionEligibilityAsync(Id);
        Assert.False(check.Eligible);
        Assert.Contains(check.BlockingReasons, r => r.Contains("Archived thread archived", StringComparison.Ordinal));
        Assert.False((await _service.IssueDeletionReceiptAsync(m, ack, default)).IsSuccess);
        Assert.False((await _service.RecordAckAsync(evidence with { Ack = ack with { SandboxGeneration = new(9) } })).IsSuccess);
        Assert.False((await _service.RecordAckAsync(evidence with { Ack = ack with { ManifestDigest = Sha256Digest.New() } })).IsSuccess);
        foreach (var bad in new[] { proof with { JournalGeneration = new(11) }, proof with { Sha256 = Sha256Digest.New() },
            proof with { GitBundleDigest = Sha256Digest.New() } })
            Assert.False((await _service.RecordAckAsync(evidence with { Threads = [.. partial.Threads, bad] })).IsSuccess);
        var incomplete = proof with { AckedByteEnd = 301, GitBundleDigest = null, AttachmentDigests = [] };
        Assert.True((await _service.RecordAckAsync(evidence with { Threads = [.. partial.Threads, incomplete] })).IsSuccess);
        var reasons = (await _service.EvaluateDeletionEligibilityAsync(Id)).BlockingReasons;
        Assert.Contains(reasons, r => r.Contains("301/302", StringComparison.Ordinal));
        Assert.Contains(reasons, r => r.Contains("Git/transfer", StringComparison.Ordinal));
        Assert.Contains(reasons, r => r.Contains("attachments", StringComparison.Ordinal));
    }

    [Fact]
    public async Task GapRequiresScopedAuditedApprovalAndNewManifestAck()
    {
        _data = _data with { InventoryRevision = 2, Threads = [_data.Threads[2] with { CheckpointGaps = ["large.bin"] }] };
        Assert.True(await _inventory.RecordAsync(Id, Generation, Epoch, Term, _data));
        var m = await Manifest();
        var old = Proof(m);
        await _service.RecordAckAsync(old);
        Assert.Contains((await _service.EvaluateDeletionEligibilityAsync(Id)).BlockingReasons, r => r.Contains("large.bin", StringComparison.Ordinal));
        var approval = new EvacuationExclusion(HostedThread.GapRef(new("archived"), "large.bin"),
            "Discard", new("user"), _clock.GetUtcNow(), "audit-1");
        Assert.False((await _service.RecordExclusionAsync(Id, Generation, approval with { AuditEntryId = "" }, default)).IsSuccess);
        var revised = (await _service.RecordExclusionAsync(Id, Generation, approval, default)).Value;
        Assert.NotEqual(m.ManifestDigest, revised.ManifestDigest);
        Assert.False((await _service.RecordAckAsync(old)).IsSuccess);
        Assert.True((await _service.RecordAckAsync(Proof(revised))).IsSuccess);
        Assert.True((await _service.EvaluateDeletionEligibilityAsync(Id)).Eligible);
        var hold = await Hold(HoldKind.Manual);
        Assert.False((await _service.EvaluateDeletionEligibilityAsync(Id)).Eligible);
        await _arbiter.ReleaseHoldAsync(hold.HoldId, default);
        Assert.True((await _service.EvaluateDeletionEligibilityAsync(Id)).Eligible);
    }

    [Fact]
    public async Task ReceiptRequiresCurrentEvidenceAndCannotBeReusedForChangedInventory()
    {
        var m = await Verified();
        var verifier = _services.GetRequiredService<IDeletionReceiptVerifier>();
        Assert.Same(_service, verifier);
        var ack = (await _service.VerifyEvacuationAsync(m, Term, default)).Value;
        Assert.False((await _service.IssueDeletionReceiptAsync(m with { Threads = [] }, ack, default)).IsSuccess);
        Assert.False((await _service.IssueDeletionReceiptAsync(m, ack with { ReplicatedToPeerId = new("wrong") }, default)).IsSuccess);
        var receipt = (await _service.IssueDeletionReceiptAsync(m, ack, default)).Value;
        Assert.True(receipt.ValidateFor(m).IsSuccess);
        Assert.True(await _service.VerifyAsync(receipt));
        Assert.False(await verifier.IsVerifiedAsync(External, receipt.ReceiptId, default));
        Assert.False(await verifier.IsVerifiedAsync(new("other"), receipt.ReceiptId, default));
        Assert.False(await verifier.IsVerifiedAsync(External, DeletionReceiptId.New(), default));
        Assert.False(await _service.VerifyAsync(receipt with { IssuedBy = "forged" }));
        _data = _data with { InventoryRevision = 2, Threads = [.. _data.Threads, Thread("late", ThreadVisibility.Archived)] };
        Assert.True(await _inventory.RecordAsync(Id, Generation, Epoch, Term, _data));
        Assert.False(await verifier.IsVerifiedAsync(External, receipt.ReceiptId, default));
        Assert.False((await _service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        await _provider.DidNotReceiveWithAnyArgs().DeleteAsync(default, default, default);
        var revised = await Manifest();
        var fresh = Proof(revised);
        Assert.True((await _service.RecordAckAsync(fresh)).IsSuccess);
        var replacement = (await _service.IssueDeletionReceiptAsync(revised, fresh.Ack, default)).Value;
        Assert.NotEqual(receipt.ReceiptId, replacement.ReceiptId);
        Assert.True(await _service.VerifyAsync(replacement));
    }

    [Theory]
    [InlineData("UPDATE evacuation_acks SET anchor_reachable = 0")]
    [InlineData("UPDATE evacuation_manifests SET threads_json = '[]'")]
    [InlineData("UPDATE deletion_receipts SET issued_by = 'forged'")]
    [InlineData("UPDATE sandboxes SET generation = generation + 1")]
    public async Task PersistedEvidenceTamperingInvalidatesReceipt(string sql)
    {
        var manifest = await Verified();
        var ack = (await _service.VerifyEvacuationAsync(manifest, Term, default)).Value;
        var receipt = (await _service.IssueDeletionReceiptAsync(manifest, ack, default)).Value;
        Assert.True(await _service.VerifyAsync(receipt));
        Assert.Equal(1, await WriteSql(sql));
        Assert.False(await _service.VerifyAsync(receipt));
        Assert.False(await _service.IsVerifiedAsync(External, receipt.ReceiptId, default));
    }

    [Fact]
    public async Task UnreachableAnchorUncertainTransfersAndMissingAssetsBlockDeletion()
    {
        await Sleep();
        var m = await Manifest();
        var evidence = Proof(m);
        var uncertain = evidence with
        {
            Ack = evidence.Ack with { AnchorReachable = false, AllTransfersCertain = false },
            ScratchDirectories = [], RetainedArtifactDigests = []
        };
        Assert.True((await _service.RecordAckAsync(uncertain)).IsSuccess);
        var check = await _service.EvaluateDeletionEligibilityAsync(Id);
        Assert.False(check.Eligible);
        Assert.Equal(4, check.BlockingReasons.Count);
        Assert.False((await _service.IssueDeletionReceiptAsync(m, uncertain.Ack, default)).IsSuccess);
        Assert.False((await _service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        Assert.Empty(await _ledger.ListUnsettledAsync(default).ToListAsync());
        await _provider.DidNotReceiveWithAnyArgs().DeleteAsync(default, default, default);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task BothDeletesAreLedgeredAndReplaySafeEvenWhenInstanceIsGone(bool alreadyGone)
    {
        await Verified();
        _provider.DeleteAsync(External, Arg.Any<DeletionReceiptId>(), Arg.Any<CancellationToken>()).Returns(async call =>
        {
            Assert.True(await _service.IsVerifiedAsync(External, call.ArgAt<DeletionReceiptId>(1), default));
            var effects = await _ledger.ListUnsettledAsync(default).ToListAsync();
            Assert.Contains(effects, e => e.IntentKey.Value == $"sbx-delete:{Id}:{Generation}" && e.DispatchedTerm == Term);
            Assert.Contains(effects, e => e.IntentKey.Value == $"nb-delete:{Peer}" && e.EffectState == EffectState.Planned);
            if (alreadyGone)
                throw new HttpRequestException("gone", null, HttpStatusCode.NotFound);
        });
        var deleted = await _service.EvacuateAndDeleteAsync(Id, Term, default);
        Assert.True(deleted.IsSuccess, deleted.Error?.Message);
        Assert.True(deleted.Value.NetBirdPeerCleanupScheduled);
        Assert.Equal(SandboxState.Deleted, (await _store.GetStatusAsync(Id)).State);
        Assert.True((await _service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        await _provider.Received(1).DeleteAsync(External, deleted.Value.ReceiptId, Arg.Any<CancellationToken>());
        await _mesh.Received(1).DeletePeerAsync(Peer, Arg.Any<CancellationToken>());
        Assert.Empty(await _ledger.ListUnsettledAsync(default).ToListAsync());
    }

    [Fact]
    public async Task PeerFailureLeavesOnlyIndependentRetryAndAbsentPeerConfirmsIt()
    {
        await Verified();
        _mesh.DeletePeerAsync(Peer, Arg.Any<CancellationToken>()).Returns(Task.FromException(new IOException("transient")));
        Assert.True((await _service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        Assert.Equal(SandboxState.Deleted, (await _store.GetStatusAsync(Id)).State);
        var peer = Assert.Single(await _ledger.ListUnsettledAsync(default).ToListAsync());
        Assert.Equal($"nb-delete:{Peer}", peer.IntentKey.Value);
        Assert.Equal(EffectState.OutcomeUnknown, peer.EffectState);
        _mesh.ListPeersAsync(Arg.Any<CancellationToken>()).Returns(Array.Empty<MeshPeer>());
        Assert.True(await _service.RetryNetBirdPeerDeleteAsync(peer, Term, default));
        Assert.Empty(await _ledger.ListUnsettledAsync(default).ToListAsync());
        await _provider.Received(1).DeleteAsync(External, Arg.Any<DeletionReceiptId>(), Arg.Any<CancellationToken>());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task LateSandboxDeleteResultCannotSettleAnotherDispatch(bool timedOut)
    {
        await Verified();
        var sqlite = _services.GetRequiredService<SqliteExecutionLedger>();
        _provider.GetAsync(External, Arg.Any<CancellationToken>()).Returns(Observed(SandboxState.Sleeping));
        _provider.DeleteAsync(External, Arg.Any<DeletionReceiptId>(), Arg.Any<CancellationToken>()).Returns(async _ =>
        {
            // A recovery actor has already started attempt two when the first response arrives.
            var first = Assert.Single(await sqlite.ListUnsettledAsync().ToListAsync(), e => e.EffectKind == "sbx-delete");
            await sqlite.MarkOutcomeUnknownAsync(first.EffectId, "response delayed", first.Attempts);
            await sqlite.AuthorizeDispatchRetryAsync(first.EffectId, first.Attempts, Term);
            if (timedOut)
                throw new TimeoutException();
        }, _ => Task.CompletedTask);

        await Assert.ThrowsAsync<InvalidOperationException>(() => _service.DeleteWithEvacuationAsync(Id, Term).AsTask());
        var second = Assert.Single(await sqlite.ListUnsettledAsync().ToListAsync(), e => e.EffectKind == "sbx-delete");
        Assert.Equal(2, second.Attempts);
        Assert.Equal(EffectState.Dispatched, second.EffectState);
        Assert.Equal(SandboxState.Deleting, (await _store.GetStatusAsync(Id)).State);
        await _mesh.DidNotReceiveWithAnyArgs().DeletePeerAsync("", default);

        Assert.True((await _service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        var confirmed = await sqlite.GetEffectAsync(second.EffectId);
        Assert.Equal(3, confirmed.Attempts);
        Assert.Equal(EffectState.Confirmed, confirmed.EffectState);
    }

    [Fact]
    public async Task PresentPeerGetsFreshDispatchAndSettlementAfterAuthorityChange()
    {
        await Verified();
        _mesh.DeletePeerAsync(Peer, Arg.Any<CancellationToken>()).Returns(
            Task.FromException(new TimeoutException()), Task.CompletedTask);
        Assert.True((await _service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        var first = Assert.Single(await _ledger.ListUnsettledAsync(default).ToListAsync());
        Assert.Equal(Term, first.DispatchedTerm);
        var identity = new MeshPeerIdentity(new(PeerId.New(), PeerIncarnationId.New()), Peer, "100.64.0.1", Sha256Digest.New());
        _mesh.ListPeersAsync(Arg.Any<CancellationToken>()).Returns(
            new[] { new MeshPeer(identity, NodeRole.Sandbox, PeerTrustLevel.Sandbox, false) });

        _currentTerm = Term.Next();
        Assert.False(await _service.RetryNetBirdPeerDeleteAsync(first, Term, default));
        Assert.True(await _service.RetryNetBirdPeerDeleteAsync(first, _currentTerm, default));
        var settled = await _services.GetRequiredService<SqliteExecutionLedger>().GetEffectAsync(first.EffectId);
        Assert.Equal(EffectState.Confirmed, settled.EffectState);
        Assert.Equal(2, settled.Attempts);
        Assert.Equal(_currentTerm, settled.DispatchedTerm);
        Assert.Equal(1, await WriteSql("""
            UPDATE effect_attempts SET outcome = outcome WHERE attempt_number = 2
              AND authority_term = 8 AND outcome = 'confirmed'
            """));
        Assert.Null((await _store.GetStatusAsync(Id)).DeadlineUtc);
        await _mesh.Received(2).DeletePeerAsync(Peer, Arg.Any<CancellationToken>());
        await _provider.Received(1).DeleteAsync(External, Arg.Any<DeletionReceiptId>(), Arg.Any<CancellationToken>());
    }

    [Fact]
    public async Task UnknownPeerDeleteRequiresCurrentAttemptEvenAfterTwoLostResponses()
    {
        await Verified();
        var identity = new MeshPeerIdentity(new(PeerId.New(), PeerIncarnationId.New()), Peer, "100.64.0.1", Sha256Digest.New());
        _mesh.ListPeersAsync(Arg.Any<CancellationToken>()).Returns(
            new[] { new MeshPeer(identity, NodeRole.Sandbox, PeerTrustLevel.Sandbox, false) });
        _mesh.DeletePeerAsync(Peer, Arg.Any<CancellationToken>()).Returns(
            Task.FromException(new TimeoutException()), Task.FromException(new TimeoutException()), Task.CompletedTask);
        Assert.True((await _service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        var first = Assert.Single(await _ledger.ListUnsettledAsync(default).ToListAsync());
        Assert.False(await _service.RetryNetBirdPeerDeleteAsync(first, Term, default));
        var second = Assert.Single(await _ledger.ListUnsettledAsync(default).ToListAsync());
        Assert.Equal(2, second.Attempts);
        Assert.Equal(EffectState.OutcomeUnknown, second.EffectState);

        Assert.False(await _service.RetryNetBirdPeerDeleteAsync(first, Term, default));
        await _mesh.Received(2).DeletePeerAsync(Peer, Arg.Any<CancellationToken>());
        Assert.True(await _service.RetryNetBirdPeerDeleteAsync(second, Term, default));
        var final = await _services.GetRequiredService<SqliteExecutionLedger>().GetEffectAsync(first.EffectId);
        Assert.Equal(3, final.Attempts);
        Assert.Equal(EffectState.Confirmed, final.EffectState);
        await _provider.Received(1).DeleteAsync(External, Arg.Any<DeletionReceiptId>(), Arg.Any<CancellationToken>());
    }

    [Fact]
    public async Task QuorumLedgerPlansBothDeletesAtomicallyAndRequiresFreshAuthorityForUnknownRetry()
    {
        await Verified();
        var guard = Substitute.For<IAsyncAuthorityDispatchGuard>();
        guard.EnsureCanDispatchAsync(Term, Arg.Any<CancellationToken>()).Returns(true, false, true);
        var sqlite = new SqliteExecutionLedger(_services.GetRequiredService<ISqliteWriteExecutor>(),
            _services.GetServices<IEffectReconciler>(), _clock, () => Term, dispatchGuard: guard);
        // Use the actual Mode B wrapper over the fixture writer, without starting a voter.
        var voters = Enumerable.Range(1, 3).Select(i => new QuorumVoter(PeerId.New(),
            new IPEndPoint(IPAddress.Loopback, 8000 + i), NodeRole.Worker, true)).ToArray();
        await using var services = new ServiceCollection().AddSingleton(sqlite)
            .AddNoeAuthorityModeB(new(voters[0].PeerId, voters, _directory.FullName)).BuildServiceProvider();
        var ledger = services.GetRequiredService<IExecutionLedger>();
        var service = WithLedger(ledger);
        await WriteSql("""
            CREATE TRIGGER reject_peer BEFORE INSERT ON effects WHEN NEW.effect_kind = 'nb-delete'
            BEGIN SELECT RAISE(ABORT, 'peer plan failed'); END
            """);
        await Assert.ThrowsAsync<SqliteException>(() => service.DeleteWithEvacuationAsync(Id, Term).AsTask());
        Assert.Equal(SandboxState.Sleeping, (await _store.GetStatusAsync(Id)).State);
        Assert.Empty(await ledger.ListUnsettledAsync(default).ToListAsync());
        await WriteSql("DROP TRIGGER reject_peer");

        _provider.DeleteAsync(External, Arg.Any<DeletionReceiptId>(), Arg.Any<CancellationToken>())
            .Returns(Task.FromException(new TimeoutException()), Task.CompletedTask);
        _provider.GetAsync(External, Arg.Any<CancellationToken>()).Returns(Observed(SandboxState.Sleeping));
        Assert.False((await service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        var unknown = Assert.Single(await ledger.ListUnsettledAsync(default).ToListAsync(), e => e.EffectKind == "sbx-delete");
        Assert.Equal(EffectState.OutcomeUnknown, unknown.EffectState);
        Assert.False((await service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        await guard.Received(2).EnsureCanDispatchAsync(Term, Arg.Any<CancellationToken>());
        await _provider.Received(1).DeleteAsync(External, Arg.Any<DeletionReceiptId>(), Arg.Any<CancellationToken>());
        Assert.Equal(1, (await sqlite.GetEffectAsync(unknown.EffectId)).Attempts);

        Assert.True((await service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        var confirmed = await sqlite.GetEffectAsync(unknown.EffectId);
        Assert.Equal(EffectState.Confirmed, confirmed.EffectState);
        Assert.Equal(2, confirmed.Attempts);
        await _provider.Received(2).DeleteAsync(External, Arg.Any<DeletionReceiptId>(), Arg.Any<CancellationToken>());
        await _mesh.Received(1).DeletePeerAsync(Peer, Arg.Any<CancellationToken>());
    }

    private SandboxEvacuationService WithLedger(IExecutionLedger ledger) =>
        new(_store, _inventory, () => _arbiter, () => _provider, () => ledger, _mesh, _services.GetRequiredService<IRestoreDrillGate>());

    [Fact]
    public async Task LegacyLedgerCanSettleFirstDeleteButCannotStartOrReconcileARetry()
    {
        await Verified();
        var ledger = Substitute.For<IExecutionLedger, IDispatchRetryAuthorizer>();
        ledger.PlanAsync(Arg.Any<EffectIntent>(), Arg.Any<CancellationToken>())
            .Returns(call => _ledger.PlanAsync(call.Arg<EffectIntent>(), call.Arg<CancellationToken>()));
        ledger.MarkDispatchedAsync(Arg.Any<EffectId>(), Term, Arg.Any<CancellationToken>())
            .Returns(call => _ledger.MarkDispatchedAsync(call.Arg<EffectId>(), Term, call.Arg<CancellationToken>()));
        ledger.MarkOutcomeUnknownAsync(Arg.Any<EffectId>(), Arg.Any<string>(), Arg.Any<CancellationToken>())
            .Returns(call => _ledger.MarkOutcomeUnknownAsync(call.Arg<EffectId>(), call.Arg<string>(), call.Arg<CancellationToken>()));
        var service = WithLedger(ledger);
        _provider.DeleteAsync(External, Arg.Any<DeletionReceiptId>(), Arg.Any<CancellationToken>())
            .Returns(Task.FromException(new TimeoutException()));
        Assert.False((await service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        var first = Assert.Single(await _ledger.ListUnsettledAsync(default).ToListAsync(), e => e.EffectKind == "sbx-delete");
        Assert.Equal(EffectState.OutcomeUnknown, first.EffectState);
        ledger.ReconcileAsync(first.EffectId, Arg.Any<CancellationToken>()).Returns(new ReconcileResult(ReconcileOutcome.Retryable));

        await Assert.ThrowsAsync<InvalidOperationException>(() => service.DeleteWithEvacuationAsync(Id, Term).AsTask());
        await ((IDispatchRetryAuthorizer)ledger).DidNotReceive()
            .AuthorizeDispatchRetryAsync(first.EffectId, first.Attempts, Term, Arg.Any<CancellationToken>());

        // An attempt started through a capable ledger also requires pinned settlement on recovery.
        var sqlite = _services.GetRequiredService<SqliteExecutionLedger>();
        await sqlite.AuthorizeDispatchRetryAsync(first.EffectId, first.Attempts, Term);
        ledger.ClearReceivedCalls();
        await Assert.ThrowsAsync<InvalidOperationException>(() => service.DeleteWithEvacuationAsync(Id, Term).AsTask());
        await ledger.DidNotReceive().ReconcileAsync(first.EffectId, Arg.Any<CancellationToken>());
        await _provider.Received(1).DeleteAsync(External, Arg.Any<DeletionReceiptId>(), Arg.Any<CancellationToken>());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task SupersededRetryCannotIssueDelete(bool peerCleanup)
    {
        await Verified();
        if (peerCleanup)
            _mesh.DeletePeerAsync(Peer, Arg.Any<CancellationToken>()).Returns(Task.FromException(new TimeoutException()));
        else
            _provider.DeleteAsync(External, Arg.Any<DeletionReceiptId>(), Arg.Any<CancellationToken>())
                .Returns(Task.FromException(new TimeoutException()));
        Assert.Equal(peerCleanup, (await _service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        var sqlite = _services.GetRequiredService<SqliteExecutionLedger>();
        var first = Assert.Single(await sqlite.ListUnsettledAsync().ToListAsync(), e => e.EffectState == EffectState.OutcomeUnknown);
        var ledger = Substitute.For<IExecutionLedger, IDispatchRetryAuthorizer, IAttemptSettlement>();
        ledger.PlanAsync(Arg.Any<EffectIntent>(), Arg.Any<CancellationToken>())
            .Returns(call => _ledger.PlanAsync(call.Arg<EffectIntent>(), call.Arg<CancellationToken>()));
        ledger.ReconcileAsync(first.EffectId, Arg.Any<CancellationToken>()).Returns(new ReconcileResult(ReconcileOutcome.Retryable));
        ((IDispatchRetryAuthorizer)ledger).AuthorizeDispatchRetryAsync(first.EffectId, first.Attempts, Term, Arg.Any<CancellationToken>())
            .Returns(_ => SupersedeRetry());

        async ValueTask<EffectRecord> SupersedeRetry()
        {
            var second = await sqlite.AuthorizeDispatchRetryAsync(first.EffectId, first.Attempts, Term);
            // Another actor takes over before this caller can make its final authorization check.
            await sqlite.MarkOutcomeUnknownAsync(first.EffectId, "superseded", second.Attempts);
            await sqlite.AuthorizeDispatchRetryAsync(first.EffectId, second.Attempts, Term);
            return second;
        }

        var service = WithLedger(ledger);
        if (peerCleanup)
            Assert.False(await service.RetryNetBirdPeerDeleteAsync(first, Term, default));
        else
            Assert.False((await service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        Assert.Equal(3, (await sqlite.GetEffectAsync(first.EffectId)).Attempts);
        await _provider.Received(1).DeleteAsync(External, Arg.Any<DeletionReceiptId>(), Arg.Any<CancellationToken>());
        await _mesh.Received(peerCleanup ? 1 : 0).DeletePeerAsync(Peer, Arg.Any<CancellationToken>());
    }

    [Fact]
    public async Task Agent37RefusesRetrySupersededBetweenLifecycleAuthorizationAndProviderVerification()
    {
        var manifest = await Verified();
        var receipt = (await _service.IssueDeletionReceiptAsync(manifest, Proof(manifest).Ack, default)).Value.ReceiptId;
        _provider.DeleteAsync(External, Arg.Any<DeletionReceiptId>(), Arg.Any<CancellationToken>())
            .Returns(Task.FromException(new TimeoutException()));
        Assert.False((await _service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        var sqlite = _services.GetRequiredService<SqliteExecutionLedger>();
        var first = Assert.Single(await sqlite.ListUnsettledAsync().ToListAsync(), e => e.EffectKind == "sbx-delete");
        _provider.GetAsync(External, Arg.Any<CancellationToken>()).Returns(Observed(SandboxState.Sleeping));

        // Interleave a competing recovery after lifecycle's last check, at the provider's verifier.
        var beforeVerify = Substitute.For<IGenerationBoundDeletionReceiptVerifier>();
        beforeVerify.VerifyAuthorizationAsync(External, receipt, Arg.Any<CancellationToken>(), 2)
            .Returns(async _ =>
            {
                await sqlite.MarkOutcomeUnknownAsync(first.EffectId, "superseded", 2);
                await sqlite.AuthorizeDispatchRetryAsync(first.EffectId, 2, Term);
                return DeletionReceiptVerification.Rejected(External, "Continue to the lifecycle verifier.");
            });
        var legacy = Substitute.For<IDeletionReceiptVerifier>();
        legacy.IsVerifiedAsync(External, Arg.Any<DeletionReceiptId>(), Arg.Any<CancellationToken>()).Returns(true);
        var composite = new CompositeDeletionReceiptVerifier(beforeVerify, _service, legacy);
        var handler = new RecordingHandler();
        using var client = new HttpClient(handler);
        var options = new Agent37ClientOptions { ApiKeyProvider = () => "test" };
        var provider = new Agent37SandboxProvider(new Agent37ManagementClient(client, options),
            new Agent37GuestClient(client, options), options, composite, _clock);
        var service = new SandboxEvacuationService(_store, _inventory, () => _arbiter, () => provider,
            () => sqlite, _mesh, _services.GetRequiredService<IRestoreDrillGate>());

        Assert.False((await service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        var third = await sqlite.GetEffectAsync(first.EffectId);
        Assert.Equal(3, third.Attempts);
        Assert.Equal(EffectState.Dispatched, third.EffectState);
        Assert.Empty(handler.Methods);
        await legacy.DidNotReceiveWithAnyArgs().IsVerifiedAsync(default, default, default);
        await _mesh.DidNotReceiveWithAnyArgs().DeletePeerAsync("", default);

        // The same receipt still authorizes the current attempt at the provider boundary.
        var current = new Agent37SandboxProvider(new Agent37ManagementClient(client, options),
            new Agent37GuestClient(client, options), options, new CompositeDeletionReceiptVerifier(_service, legacy), _clock);
        await Assert.ThrowsAsync<Agent37DeletionRefusedException>(() => current.DeleteAsync(External, receipt, 2, default));
        Assert.Empty(handler.Methods);
        await current.DeleteAsync(External, receipt, 3, default);
        Assert.Equal(HttpMethod.Delete, Assert.Single(handler.Methods));
    }

    private sealed class RecordingHandler : HttpMessageHandler
    {
        public List<HttpMethod> Methods { get; } = [];
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Methods.Add(request.Method);
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.NotFound));
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task UnknownDeleteRefusesMissingAuthorizerOrUndispatchedResult(bool hasAuthorizer)
    {
        await Verified();
        _provider.DeleteAsync(External, Arg.Any<DeletionReceiptId>(), Arg.Any<CancellationToken>())
            .Returns(Task.FromException(new TimeoutException()));
        Assert.False((await _service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        var unknown = Assert.Single(await _ledger.ListUnsettledAsync(default).ToListAsync(), e => e.EffectKind == "sbx-delete");
        _provider.GetAsync(External, Arg.Any<CancellationToken>()).Returns(Observed(SandboxState.Sleeping));
        var ledger = hasAuthorizer ? Substitute.For<IExecutionLedger, IDispatchRetryAuthorizer, IAttemptSettlement>() : Substitute.For<IExecutionLedger>();
        ledger.PlanAsync(Arg.Any<EffectIntent>(), Arg.Any<CancellationToken>())
            .Returns(call => _ledger.PlanAsync(call.Arg<EffectIntent>(), call.Arg<CancellationToken>()));
        ledger.ReconcileAsync(unknown.EffectId, Arg.Any<CancellationToken>())
            .Returns(call => _ledger.ReconcileAsync(unknown.EffectId, call.Arg<CancellationToken>()));
        if (ledger is IDispatchRetryAuthorizer retry)
            retry.AuthorizeDispatchRetryAsync(unknown.EffectId, unknown.Attempts, Term, Arg.Any<CancellationToken>()).Returns(unknown);

        Assert.False((await WithLedger(ledger).DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        await _provider.Received(1).GetAsync(External, Arg.Any<CancellationToken>());
        await _provider.Received(1).DeleteAsync(External, Arg.Any<DeletionReceiptId>(), Arg.Any<CancellationToken>());
        Assert.Equal(SandboxState.Deleting, (await _store.GetStatusAsync(Id)).State);
    }

    [Fact]
    public async Task LostDeleteResponseIsReconciledByManagementGetBeforePeerCleanup()
    {
        await Verified();
        _provider.DeleteAsync(External, Arg.Any<DeletionReceiptId>(), Arg.Any<CancellationToken>())
            .Returns(Task.FromException(new TimeoutException()));
        Assert.False((await _service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        await _mesh.DidNotReceiveWithAnyArgs().DeletePeerAsync("", default);
        var unknown = Assert.Single(await _ledger.ListUnsettledAsync(default).ToListAsync(), e => e.EffectKind == "sbx-delete");
        Assert.Equal(EffectState.OutcomeUnknown, unknown.EffectState);
        _provider.GetAsync(External, Arg.Any<CancellationToken>())
            .Returns(Task.FromException<SandboxInfo?>(new HttpRequestException("gone", null, HttpStatusCode.NotFound)));
        Assert.True((await _service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        await _provider.Received(1).GetAsync(External, Arg.Any<CancellationToken>());
        await _provider.Received(1).DeleteAsync(External, Arg.Any<DeletionReceiptId>(), Arg.Any<CancellationToken>());
        await _mesh.Received(1).DeletePeerAsync(Peer, Arg.Any<CancellationToken>());
        Assert.Empty(await _ledger.ListUnsettledAsync(default).ToListAsync());
    }

    [Fact]
    public async Task PresentPeerIsRetriedWithoutRedispatchingSandboxDeletion()
    {
        await Verified();
        var retry = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _mesh.DeletePeerAsync(Peer, Arg.Any<CancellationToken>()).Returns(
            _ => Task.FromException(new IOException("connection closed")), _ =>
            {
                retry.TrySetResult();
                return Task.CompletedTask;
            });
        Assert.True((await _service.DeleteWithEvacuationAsync(Id, Term)).IsSuccess);
        Assert.Single(await _ledger.ListUnsettledAsync(default).ToListAsync());
        var identity = new MeshPeerIdentity(new(PeerId.New(), PeerIncarnationId.New()), Peer, "100.64.0.1", Sha256Digest.New());
        _mesh.ListPeersAsync(Arg.Any<CancellationToken>()).Returns(
            new[] { new MeshPeer(identity, NodeRole.Sandbox, PeerTrustLevel.Sandbox, false) });
        var worker = Assert.Single(_services.GetServices<IHostedService>().OfType<BackgroundService>());
        await worker.StartAsync(default);
        try
        {
            _clock.Advance(TimeSpan.FromMinutes(1));
            await retry.Task.WaitAsync(TimeSpan.FromSeconds(5));
        }
        finally { await worker.StopAsync(default); }
        Assert.Null((await _store.GetStatusAsync(Id)).DeadlineUtc);
        await _mesh.Received(2).DeletePeerAsync(Peer, Arg.Any<CancellationToken>());
        await _provider.Received(1).DeleteAsync(External, Arg.Any<DeletionReceiptId>(), Arg.Any<CancellationToken>());
        Assert.Empty(await _ledger.ListUnsettledAsync(default).ToListAsync());
    }
}
