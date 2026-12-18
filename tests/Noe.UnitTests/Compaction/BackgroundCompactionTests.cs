using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Sandboxes;
using Noe.Compaction.Background;
using Noe.Contracts.Providers;
using Noe.Contracts.Queues;
using Noe.Contracts.Sandboxes;
using Noe.Data;
using Noe.Data.Writers;
using Noe.Primitives;
using Noe.Queues.Engine;
using NSubstitute;
using static Noe.Compaction.Background.CompactionAdoptionStatus;

namespace Noe.UnitTests.Compaction;

public sealed class BackgroundCompactionTests
{
    private static readonly CancellationToken None = CancellationToken.None;
    private static readonly ProviderSession Session = new(new("provider"), ProviderGeneration.DirectApi("1"),
        new("thread"), OwnerEpoch.New(), new("source"), "sensitive-resume-token", DateTimeOffset.UnixEpoch);
    private static readonly Sha256Digest Source = Sha256Digest.Compute("before");
    private static readonly Sha256Digest Copy = Sha256Digest.Compute("after");
    private static readonly CompactionOutcome Success = new(CompactionOutcomeKind.Compacted, 800, 250, 1, null, null);
    private const string Key = "adopt:source:copy";

    private readonly FakeTimeProvider _clock = new();
    private readonly InMemoryCompactionAdoptionStore _store = new();
    private readonly INoeProviderAdapter _adapter = Substitute.For<INoeProviderAdapter>();
    private readonly IPreparedCompactionSupport _support = Substitute.For<IPreparedCompactionSupport>();
    private readonly IProviderCapabilityRegistry _registry = Substitute.For<IProviderCapabilityRegistry>();
    private readonly ICompactionSessionSource _sessions = Substitute.For<ICompactionSessionSource>();
    private readonly ISandboxLifecycleArbiter _arbiter = Substitute.For<ISandboxLifecycleArbiter>();
    private readonly CompactionFlightGate _flights = new();
    private CompactionContext _current = new(Session, 20, 800, 1000, Source);

    private PreparedCompactionHandle Handle => new(Session.InstanceId, Session.ThreadId, Session.OwnerEpoch,
        Session.NativeSessionId, new("copy"), Source, Copy, 20, 11, PreparedCompactionState.Ready, _clock.GetUtcNow());

    private CompactionAdoptionIntent Intent => new(Session.NativeSessionId, new("copy"), Source, Copy,
        Session.ThreadId, Session.OwnerEpoch, CompactionAdoptionState.Adopting, _clock.GetUtcNow(), null);

    public BackgroundCompactionTests()
    {
        _sessions.GetCurrentAsync(Session.ThreadId, Arg.Any<CancellationToken>()).Returns(_ => _current);
        _sessions.IsUnusedAsync(Arg.Any<PreparedCompactionHandle>(), Arg.Any<CancellationToken>()).Returns(true);
        _adapter.InstanceId.Returns(Session.InstanceId);
        _adapter.Generation.Returns(Session.Generation);
        _adapter.Capabilities.Returns(ProviderCapabilities.PreparedCompaction);
        _adapter.PreparedCompaction.Returns(_support);
        _registry.Get(Session.InstanceId).Returns(_adapter);
        _support.PrepareAsync(Session, Arg.Any<CompactionRequest>(), Arg.Any<CancellationToken>())
            .Returns(_ => NoeResult<PreparedCompactionHandle>.Success(Handle));
        _support.CheckValidityAsync(Arg.Any<PreparedCompactionHandle>(), Arg.Any<long>(), Arg.Any<OwnerEpoch>(),
            Arg.Any<CancellationToken>()).Returns(PreparedCompactionValidity.Valid);
        _support.AdoptAsync(Session, Arg.Any<PreparedCompactionHandle>(), Arg.Any<CompactionAdoptionIntent>(),
            Arg.Any<CancellationToken>()).Returns(Success);
    }

    private BackgroundCompactionService Create(BackgroundCompactionOptions? options = null, INoeQueue? queue = null) =>
        new(_store, _sessions, _registry, _flights, _clock, options, _arbiter, queue);

    private ServiceProvider Open(string directory) => new ServiceCollection()
        .AddSingleton<TimeProvider>(_clock).AddSingleton(_sessions).AddSingleton(_registry)
        .AddNoeSqliteWriters(directory).AddNoeBackgroundCompaction().BuildServiceProvider();

    private static ValueTask<NoeResult<PreparedCompactionHandle>> Prepare(BackgroundCompactionService service,
        CancellationToken ct = default) =>
        service.PrepareAsync(Session.ThreadId, Session.OwnerEpoch, CompactionTrigger.Threshold, ct);

    [Fact]
    public async Task Concurrent_preparation_excludes_duplicate_manual_idle_and_native_work()
    {
        var service = Create();
        var pending = new TaskCompletionSource<NoeResult<PreparedCompactionHandle>>(TaskCreationOptions.RunContinuationsAsynchronously);
        _support.PrepareAsync(Session, Arg.Any<CompactionRequest>(), Arg.Any<CancellationToken>()).Returns(pending.Task);

        var first = Prepare(service);
        Assert.False(first.IsCompleted);
        Assert.Equal(NoeErrorCode.Conflict, (await Prepare(service)).Error!.Code);
        foreach (var mode in new[] { CompactionMode.Manual, CompactionMode.IdleWarmCache, CompactionMode.Native })
        {
            var outcome = await service.CompactAsync(Session, new(mode, CompactionTrigger.Manual, null, null, null), None);
            Assert.Equal(CompactionOutcomeKind.Skipped, outcome.Kind);
        }
        Assert.Null(_flights.TryEnter(Session with { ThreadId = ThreadId.New() }));
        Assert.Null(_flights.TryEnter(Session with { NativeSessionId = ProviderThreadId.New() }));
        using var other = _flights.TryEnter(Session with { InstanceId = ProviderInstanceId.New() });
        Assert.NotNull(other);
        pending.SetResult(NoeResult<PreparedCompactionHandle>.Success(Handle));
        Assert.True((await first).IsSuccess);
        Assert.Equal(Handle, (await Prepare(service)).Value);
        await _support.Received(1).PrepareAsync(Session, Arg.Any<CompactionRequest>(), Arg.Any<CancellationToken>());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Hold_precedes_provider_and_releases_with_uncancelled_token_after_failure(bool cancel)
    {
        var service = Create();
        var sandbox = SandboxId.New();
        _current = _current with { SandboxId = sandbox, AuthorityTerm = AuthorityTerm.New() };
        using var cancellation = new CancellationTokenSource();
        var calls = new List<string>();
        var hold = new LifecycleHold(LeaseId.New(), sandbox, HoldKind.Compaction, "test", AuthorityTerm.New(), _clock.GetUtcNow());
        _arbiter.AcquireHoldAsync(Arg.Is<HoldRequest>(r => r.Kind == HoldKind.Compaction && r.SandboxId == sandbox &&
                r.ThreadId == Session.ThreadId && r.AuthorityTerm == AuthorityTerm.New() && r.Ttl > TimeSpan.Zero),
            Arg.Any<CancellationToken>()).Returns(_ =>
            {
                calls.Add("held");
                return NoeResult<LifecycleHold>.Success(hold);
            });
        _arbiter.ReleaseHoldAsync(hold.HoldId, None).Returns(_ => { calls.Add("released"); return true; });
        _support.PrepareAsync(Session, Arg.Any<CompactionRequest>(), Arg.Any<CancellationToken>())
            .Returns<Task<NoeResult<PreparedCompactionHandle>>>(call =>
            {
                calls.Add("prepare");
                if (cancel) cancellation.Cancel();
                call.Arg<CancellationToken>().ThrowIfCancellationRequested();
                throw new IOException();
            });

        if (cancel)
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => Prepare(service, cancellation.Token).AsTask());
        else
            Assert.False((await Prepare(service)).IsSuccess);
        Assert.Equal(["held", "prepare", "released"], calls);
        using var next = _flights.TryEnter(Session);
        Assert.NotNull(next);
        await _arbiter.DidNotReceiveWithAnyArgs().WakeAsync(default, default, null!, default);
    }

    [Fact]
    public async Task Hold_denial_prevents_provider_work()
    {
        _current = _current with { SandboxId = SandboxId.New() };
        _arbiter.AcquireHoldAsync(Arg.Any<HoldRequest>(), Arg.Any<CancellationToken>())
            .Returns(NoeResult<LifecycleHold>.Failure(NoeErrorCode.Conflict, "draining"));
        Assert.False((await Prepare(Create())).IsSuccess);
        await _support.DidNotReceiveWithAnyArgs().PrepareAsync(null!, null!, default);
    }

    [Fact]
    public async Task Losing_a_renewal_cancels_long_preparation_and_releases_hold()
    {
        var sandbox = SandboxId.New();
        _current = _current with { SandboxId = sandbox };
        var ttl = TimeSpan.FromSeconds(10);
        var hold = new LifecycleHold(LeaseId.New(), sandbox, HoldKind.Compaction, "owner", AuthorityTerm.New(), _clock.GetUtcNow());
        _arbiter.AcquireHoldAsync(Arg.Any<HoldRequest>(), Arg.Any<CancellationToken>()).Returns(NoeResult<LifecycleHold>.Success(hold));
        _arbiter.RenewHoldAsync(hold.HoldId, ttl, Arg.Any<CancellationToken>()).Returns(false);
        _support.PrepareAsync(Session, Arg.Any<CompactionRequest>(), Arg.Any<CancellationToken>()).Returns(async call =>
        {
            await Task.Delay(Timeout.InfiniteTimeSpan, call.Arg<CancellationToken>());
            return NoeResult<PreparedCompactionHandle>.Success(Handle);
        });
        var pending = Prepare(Create(new() { HoldTtl = ttl })).AsTask();
        _clock.Advance(ttl / 2);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => pending.WaitAsync(TimeSpan.FromSeconds(5)));
        await _arbiter.Received(1).RenewHoldAsync(hold.HoldId, ttl, Arg.Any<CancellationToken>());
        await _arbiter.Received(1).ReleaseHoldAsync(hold.HoldId, None);
    }

    [Fact]
    public async Task Threshold_and_failure_cooldown_use_current_session_and_clock()
    {
        var service = Create(new() { Watermark = 0.8, FailureCooldown = TimeSpan.FromSeconds(10) });
        Assert.False(service.ShouldPrepare(_current with { UsedContextTokens = 799 }));
        Assert.False(service.ShouldPrepare(_current with { ContextWindowTokens = null }));
        Assert.True(service.ShouldPrepare(_current));
        _support.PrepareAsync(Session, Arg.Any<CompactionRequest>(), Arg.Any<CancellationToken>())
            .Returns(NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.Conflict, "busy"));
        Assert.False((await Prepare(service)).IsSuccess);
        Assert.False(service.ShouldPrepare(_current));
        _clock.Advance(TimeSpan.FromSeconds(10));
        Assert.True(service.ShouldPrepare(_current));
    }

    [Fact]
    public async Task Unsupported_provider_or_native_generation_skips_speculation()
    {
        var service = Create();
        _adapter.PreparedCompaction.Returns((IPreparedCompactionSupport?)null);
        Assert.False(service.ShouldPrepare(_current));
        Assert.Equal(NoeErrorCode.CapabilityNotSupported, (await Prepare(service)).Error!.Code);
        _adapter.PreparedCompaction.Returns(_support);
        foreach (var generation in new[] { ProviderGeneration.OpenCodeV2("2.3.1"), ProviderGeneration.Codex("1") })
        {
            _adapter.Generation.Returns(generation);
            _current = _current with { Session = Session with { Generation = generation } };
            Assert.False(service.ShouldPrepare(_current));
            Assert.Equal(NoeErrorCode.CapabilityNotSupported, (await Prepare(service)).Error!.Code);
        }
        await _support.DidNotReceiveWithAnyArgs().PrepareAsync(null!, null!, default);
    }

    [Fact]
    public async Task Queue_schedule_is_fenced_and_excludes_session_secrets()
    {
        var queue = Substitute.For<INoeQueue>();
        var service = Create(queue: queue);
        await service.ScheduleAsync(Session.ThreadId, Session.OwnerEpoch.Next(), CompactionTrigger.Threshold, None);
        await queue.DidNotReceiveWithAnyArgs().EnqueueAsync(default, null!, default);
        await service.ScheduleAsync(Session.ThreadId, Session.OwnerEpoch, CompactionTrigger.Threshold, None);
        await queue.Received(1).EnqueueAsync(new("compaction"), Arg.Is<EnqueueRequest>(r =>
            r.OrderingKey == "providerThread:source" && !r.PayloadJson.Contains(Session.ResumeToken!)), None);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Migrated_database_keeps_preparation_and_projects_only_provider_decisions(bool adopted)
    {
        var directory = Directory.CreateTempSubdirectory("noe-k01-migrated-");
        try
        {
            await new NoeDbInitializer().InitializeAsync(Path.Combine(directory.FullName, "noe.db"),
                Path.Combine(directory.FullName, "backups"));
            await using var sp = Open(directory.FullName);
            var service = sp.GetRequiredService<BackgroundCompactionService>();
            var store = sp.GetRequiredService<ICompactionAdoptionStore>();
            Assert.True((await Prepare(service)).IsSuccess);
            await using var db = await sp.GetRequiredService<SqliteReadConnectionPool>().OpenAsync();
            using var query = db.CreateCommand();
            query.CommandText = "SELECT COUNT(*) FROM compaction_adoptions";
            Assert.Equal(0L, query.ExecuteScalar());
            Assert.Equal(Prepared, (await store.GetAsync(Key, None))!.State);

            var intent = Intent;
            Assert.True((await service.RecordAdoptionIntentAsync(intent, None)).IsSuccess);
            query.CommandText = "SELECT state FROM compaction_adoptions";
            Assert.Equal("adopting", query.ExecuteScalar());
            _clock.Advance(TimeSpan.FromSeconds(1));
            var pending = (await store.GetAsync(Key, None))!;
            var next = pending with
            {
                State = adopted ? Completed : Aborted,
                Intent = intent with { State = adopted ? CompactionAdoptionState.Adopted : CompactionAdoptionState.RolledBack,
                    CompletionReceipt = adopted ? Key : null },
                UpdatedAt = _clock.GetUtcNow()
            };
            Assert.True(await store.TryReplaceAsync(pending, next, None));
            Assert.False(await store.TryReplaceAsync(pending, next, None));
            Assert.Equal(next, await store.GetAsync(Key, None));
            query.CommandText = """
                SELECT thread_id,owner_epoch,source_digest,copy_digest,state,completion_receipt,created_at_ms,completed_at_ms
                FROM compaction_adoptions WHERE provider_thread_id='source' AND copy_id='copy'
                """;
            using var reader = query.ExecuteReader();
            Assert.True(reader.Read());
            Assert.Equal(Session.ThreadId.Value, reader.GetString(0));
            Assert.Equal(Session.OwnerEpoch.Value, reader.GetInt64(1));
            Assert.Equal(Source.Value, reader.GetString(2));
            Assert.Equal(Copy.Value, reader.GetString(3));
            Assert.Equal(adopted ? "adopted" : "rolled_back", reader.GetString(4));
            Assert.Equal(next.Intent.CompletionReceipt, reader.IsDBNull(5) ? null : reader.GetString(5));
            Assert.Equal(intent.CreatedAt.ToUnixTimeMilliseconds(), reader.GetInt64(6));
            Assert.Equal(next.UpdatedAt.ToUnixTimeMilliseconds(), reader.GetInt64(7));
            Assert.False(reader.Read());
        }
        finally { directory.Delete(true); }
    }

    [Fact]
    public async Task Standalone_database_keeps_pending_swaps_from_the_original_json_table()
    {
        var directory = Directory.CreateTempSubdirectory("noe-k01-legacy-");
        try
        {
            await using (var before = Open(directory.FullName))
            {
                var service = before.GetRequiredService<BackgroundCompactionService>();
                Assert.True((await Prepare(service)).IsSuccess);
                Assert.True((await service.RecordAdoptionIntentAsync(Intent, None)).IsSuccess);
                await before.GetRequiredService<ISqliteWriteExecutor>().ExecuteAsync((unit, _) =>
                {
                    using var cmd = unit.Connection.CreateCommand();
                    cmd.Transaction = unit.Transaction;
                    cmd.CommandText = """
                        DROP TABLE compaction_adoptions;
                        ALTER TABLE compaction_adoption_records RENAME TO compaction_adoptions;
                        """;
                    return ValueTask.FromResult(cmd.ExecuteNonQuery());
                });
            }

            await using var after = Open(directory.FullName);
            var store = after.GetRequiredService<ICompactionAdoptionStore>();
            Assert.Equal(Intent, (await store.GetAsync(Key, None))!.Intent);
            await using var db = await after.GetRequiredService<SqliteReadConnectionPool>().OpenAsync();
            using var query = db.CreateCommand();
            query.CommandText = "SELECT state FROM compaction_adoptions WHERE provider_thread_id='source' AND copy_id='copy'";
            Assert.Equal("adopting", query.ExecuteScalar());
        }
        finally { directory.Delete(true); }
    }

    [Fact]
    public async Task Grown_tail_adopts_once_and_provider_sees_committed_sqlite_intent_before_swap()
    {
        var directory = Directory.CreateTempSubdirectory("noe-k01-");
        try
        {
            await using var sp = Open(directory.FullName);
            var service = sp.GetRequiredService<BackgroundCompactionService>();
            Assert.Same(service, sp.GetRequiredService<IBackgroundCompactionService>());
            await service.ScheduleAsync(Session.ThreadId, Session.OwnerEpoch, CompactionTrigger.Threshold, None);
            var handle = await service.GetPreparedAsync(Session.ThreadId, None);
            Assert.Equal(Handle, handle);
            _current = _current with { Cursor = 31 };
            var seen = new List<string>();
            _support.AdoptAsync(Session, handle!, Arg.Any<CompactionAdoptionIntent>(), Arg.Any<CancellationToken>())
                .Returns(async call =>
                {
                    var intent = call.Arg<CompactionAdoptionIntent>();
                    await using var db = await sp.GetRequiredService<SqliteReadConnectionPool>().OpenAsync();
                    using var cmd = db.CreateCommand();
                    cmd.CommandText = "SELECT state FROM compaction_adoptions WHERE provider_thread_id='source' AND copy_id='copy'";
                    seen.Add((string)cmd.ExecuteScalar()!);
                    Assert.Equal(Intent, intent);
                    Assert.Equal(0, await service.ScavengeAsync(None));
                    Assert.Empty(await service.RecoverPendingIntentsAsync());
                    return Success;
                });
            Assert.Equal(Success, await service.AdoptAsync(handle!));
            Assert.Equal(CompactionOutcomeKind.Skipped, (await service.AdoptAsync(handle!)).Kind);
            Assert.Equal(["adopting"], seen);
            await _support.Received(1).CheckValidityAsync(handle!, 31, Session.OwnerEpoch, None);
            var row = await sp.GetRequiredService<ICompactionAdoptionStore>().GetAsync(Key, None);
            Assert.Equal(Completed, row!.State);
            Assert.Equal(CompactionAdoptionState.Adopted, row.Intent!.State);
            Assert.Equal(Key, row.Intent.CompletionReceipt);
            Assert.Equal(20, row.BaseCursor);
            Assert.Equal(Copy, row.ArtifactRef);
            Assert.Null(await service.GetPreparedAsync(Session.ThreadId, None));
        }
        finally { directory.Delete(true); }
    }

    [Theory]
    [InlineData(2, 20, PreparedCompactionValidity.StaleEpoch)]
    [InlineData(1, 19, PreparedCompactionValidity.CursorRegressed)]
    public async Task Fencing_rejects_stale_or_rewound_source_before_provider(int epoch, long cursor,
        PreparedCompactionValidity expected)
    {
        var service = Create();
        var handle = (await Prepare(service)).Value;
        _current = _current with { Cursor = cursor, Session = Session with { OwnerEpoch = new(epoch) } };
        var outcome = await service.AdoptAsync(handle);
        Assert.Equal(CompactionOutcomeKind.FellBackToNative, outcome.Kind);
        Assert.Equal(expected.ToString(), outcome.Reason);
        Assert.Null(await service.GetPreparedAsync(Session.ThreadId, None));
        _current = _current with { Cursor = 40, Session = Session };
        Assert.Null(await service.GetPreparedAsync(Session.ThreadId, None));
        await _support.DidNotReceiveWithAnyArgs().AdoptAsync(null!, null!, null!, default);
    }

    [Fact]
    public async Task Cancelled_validation_aborts_before_pointer_swap_and_allows_new_work()
    {
        var service = Create();
        var handle = (await Prepare(service)).Value;
        _support.CheckValidityAsync(handle, 20, Session.OwnerEpoch, None)
            .Returns(Task.FromCanceled<PreparedCompactionValidity>(new CancellationToken(true)));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => service.AdoptAsync(handle).AsTask());
        Assert.Equal(Aborted, (await _store.GetAsync(Key, None))!.State);
        Assert.Empty(await service.RecoverPendingIntentsAsync());
        await _support.DidNotReceiveWithAnyArgs().AdoptAsync(null!, null!, null!, default);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Lost_provider_response_is_resolved_from_durable_pointer(bool swapped)
    {
        var service = Create();
        var handle = (await Prepare(service)).Value;
        _support.AdoptAsync(Session, handle, Arg.Any<CompactionAdoptionIntent>(), None)
            .Returns<Task<CompactionOutcome>>(_ =>
            {
                if (swapped)
                    _current = _current with { Session = Session with { NativeSessionId = handle.CopySessionId }, NativePointerDigest = Copy };
                throw new IOException();
            });
        var outcome = await service.AdoptAsync(handle);
        Assert.Equal(swapped ? CompactionOutcomeKind.Compacted : CompactionOutcomeKind.FellBackToNative, outcome.Kind);
        Assert.Equal(swapped ? Completed : Aborted, (await _store.GetAsync(Key, None))!.State);
        await _support.DidNotReceiveWithAnyArgs().DiscardAsync(null!, default);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Source_drift_or_explicit_rejection_aborts_with_native_fallback(bool drift)
    {
        var service = Create();
        var handle = (await Prepare(service)).Value;
        if (drift)
            _support.CheckValidityAsync(handle, 20, Session.OwnerEpoch, None).Returns(PreparedCompactionValidity.SourceChanged);
        else
            _support.AdoptAsync(Session, handle, Arg.Any<CompactionAdoptionIntent>(), None)
                .Returns(Success with { Kind = CompactionOutcomeKind.Failed, Reason = "version mismatch" });

        var outcome = await service.AdoptAsync(handle);
        Assert.Equal(CompactionOutcomeKind.FellBackToNative, outcome.Kind);
        Assert.Equal(drift ? "SourceChanged" : "version mismatch", outcome.Reason);
        var row = await _store.GetAsync(Key, None);
        Assert.Equal(Aborted, row!.State);
        Assert.Equal(CompactionAdoptionState.RolledBack, row.Intent!.State);
        if (drift) await _support.DidNotReceiveWithAnyArgs().AdoptAsync(null!, null!, null!, default);
        await _adapter.DidNotReceiveWithAnyArgs().CompactAsync(null!, null!, default);
    }

    [Theory]
    [InlineData(AdoptionRecoveryAction.RollForward, CompactionAdoptionStatus.Completed)]
    [InlineData(AdoptionRecoveryAction.RollBack, CompactionAdoptionStatus.Aborted)]
    [InlineData(AdoptionRecoveryAction.BlockNativeFallback, CompactionAdoptionStatus.FallbackNative)]
    public async Task Reopening_sqlite_reconciles_pending_swap_once_and_only_discards_verified_rollback(
        AdoptionRecoveryAction expected, CompactionAdoptionStatus status)
    {
        var directory = Directory.CreateTempSubdirectory("noe-k01-");
        try
        {
            var handle = Handle;
            await using (var before = Open(directory.FullName))
            {
                var service = before.GetRequiredService<BackgroundCompactionService>();
                Assert.Equal(handle, (await Prepare(service)).Value);
                Assert.True((await service.RecordAdoptionIntentAsync(Intent, None)).IsSuccess);
                Assert.True((await service.RecordAdoptionIntentAsync(Intent, None)).IsSuccess);
                var conflict = await service.RecordAdoptionIntentAsync(Intent with { CopyDigest = Source }, None);
                Assert.Equal(NoeErrorCode.IdempotencyConflict, conflict.Error!.Code);
            }

            if (expected == AdoptionRecoveryAction.RollForward)
                _current = _current with { Session = Session with { NativeSessionId = handle.CopySessionId }, NativePointerDigest = Copy };
            if (expected == AdoptionRecoveryAction.BlockNativeFallback)
                _current = _current with { NativePointerDigest = Sha256Digest.Compute("unrecognized") };
            _clock.Advance(TimeSpan.FromHours(2));

            await using var after = Open(directory.FullName);
            var restarted = after.GetRequiredService<BackgroundCompactionService>();
            var result = Assert.Single(await restarted.RecoverPendingIntentsAsync());
            Assert.Equal(expected, result.Action);
            Assert.Empty(await restarted.RecoverPendingIntentsAsync());
            var row = await after.GetRequiredService<ICompactionAdoptionStore>().GetAsync(Key, None);
            Assert.Equal(status, row!.State);
            Assert.Equal(expected == AdoptionRecoveryAction.RollForward ? Key : null, row.Intent!.CompletionReceipt);
            Assert.Equal(expected == AdoptionRecoveryAction.RollBack, row.Discarded);
            Assert.Equal(0, await restarted.ScavengeAsync(None));
            await _support.Received(expected == AdoptionRecoveryAction.RollBack ? 1 : 0).DiscardAsync(handle, None);
            await _support.DidNotReceiveWithAnyArgs().AdoptAsync(null!, null!, null!, default);
        }
        finally { directory.Delete(true); }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task QuarantineBlocksAnotherCopyUntilTheNativePointerIsReconciled(bool legacy)
    {
        var directory = Directory.CreateTempSubdirectory("noe-k01-quarantine-");
        try
        {
            await new NoeDbInitializer().InitializeAsync(Path.Combine(directory.FullName, "noe.db"),
                Path.Combine(directory.FullName, "backups"));
            var another = Handle with { CopySessionId = new("another") };
            var next = Intent with { CopyId = another.CopySessionId };
            await using (var before = Open(directory.FullName))
            {
                var service = before.GetRequiredService<BackgroundCompactionService>();
                var store = before.GetRequiredService<ICompactionAdoptionStore>();
                Assert.True((await Prepare(service)).IsSuccess);
                Assert.True(await store.TryAddAsync(new(another, Session.Generation, null, Prepared, _clock.GetUtcNow()), None));
                Assert.True((await service.RecordAdoptionIntentAsync(Intent, None)).IsSuccess);
                _current = _current with { NativePointerDigest = null };
                if (legacy)
                {
                    // Older stores changed the companion record alone, leaving the canonical claim behind.
                    await before.GetRequiredService<ISqliteWriteExecutor>().ExecuteAsync((unit, _) =>
                    {
                        using var change = unit.Connection.CreateCommand();
                        change.Transaction = unit.Transaction;
                        change.CommandText = """
                            UPDATE compaction_adoption_records SET record_json = json_set(record_json, '$.state', 'fallbackNative')
                            WHERE state = 'adopting'
                            """;
                        return ValueTask.FromResult(change.ExecuteNonQuery());
                    });
                }
                else
                    Assert.Equal(AdoptionRecoveryAction.BlockNativeFallback,
                        Assert.Single(await service.RecoverPendingIntentsAsync()).Action);
                Assert.Equal(FallbackNative, (await store.GetAsync(Key, None))!.State);
                await using var db = await before.GetRequiredService<SqliteReadConnectionPool>().OpenAsync();
                using var query = db.CreateCommand();
                query.CommandText = "SELECT count(*) FROM compaction_adoptions WHERE state='adopting'";
                Assert.Equal(legacy ? 1L : 0L, query.ExecuteScalar());
            }

            await using var after = Open(directory.FullName);
            var restarted = after.GetRequiredService<BackgroundCompactionService>();
            var reopened = after.GetRequiredService<ICompactionAdoptionStore>();
            Assert.True(await reopened.HasPendingReferenceAsync(Session.InstanceId, Session.NativeSessionId, None));
            await using var connection = await after.GetRequiredService<SqliteReadConnectionPool>().OpenAsync();
            using var states = connection.CreateCommand();
            states.CommandText = "SELECT count(*) FROM compaction_adoptions WHERE state='adopting'";
            Assert.Equal(0L, states.ExecuteScalar());
            Assert.Equal(NoeErrorCode.Conflict, (await Prepare(restarted)).Error!.Code);
            Assert.Equal(NoeErrorCode.Conflict, (await restarted.RecordAdoptionIntentAsync(next, None)).Error!.Code);
            Assert.Equal(Prepared, (await reopened.GetAsync(CompactionAdoptionRecord.Key(next.ProviderThreadId, next.CopyId), None))!.State);
            Assert.Empty(await restarted.RecoverPendingIntentsAsync());
            _current = _current with { NativePointerDigest = Source };
            Assert.Equal(AdoptionRecoveryAction.RollBack, Assert.Single(await restarted.RecoverPendingIntentsAsync()).Action);
            Assert.True((await restarted.RecordAdoptionIntentAsync(next, None)).IsSuccess);
            states.CommandText = "SELECT copy_id, state FROM compaction_adoptions ORDER BY copy_id";
            using var reader = states.ExecuteReader();
            Assert.True(reader.Read());
            Assert.Equal(("another", "adopting"), (reader.GetString(0), reader.GetString(1)));
            Assert.True(reader.Read());
            Assert.Equal(("copy", "rolled_back"), (reader.GetString(0), reader.GetString(1)));
            Assert.False(reader.Read());
        }
        finally { directory.Delete(true); }
    }

    [Fact]
    public async Task Cancellation_after_swap_is_recovered_by_hosted_startup_without_second_swap()
    {
        var service = Create();
        var handle = (await Prepare(service)).Value;
        _support.AdoptAsync(Session, handle, Arg.Any<CompactionAdoptionIntent>(), None)
            .Returns<Task<CompactionOutcome>>(_ =>
            {
                _current = _current with { Session = Session with { NativeSessionId = handle.CopySessionId }, NativePointerDigest = Copy };
                throw new OperationCanceledException();
            });
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => service.AdoptAsync(handle).AsTask());
        Assert.Equal(Adopting, (await _store.GetAsync(Key, None))!.State);

        await using var sp = new ServiceCollection().AddSingleton(_sessions).AddSingleton(_registry)
            .AddSingleton<ICompactionAdoptionStore>(_store).AddNoeBackgroundCompaction().BuildServiceProvider();
        var worker = sp.GetRequiredService<IHostedService>();
        await worker.StartAsync(None);
        await worker.StopAsync(None);
        Assert.Equal(Completed, (await _store.GetAsync(Key, None))!.State);
        await _support.Received(1).AdoptAsync(Session, handle, Arg.Any<CompactionAdoptionIntent>(), None);
        await _support.DidNotReceiveWithAnyArgs().DiscardAsync(null!, default);
    }

    [Fact]
    public async Task Scavenge_excludes_recent_live_unknown_and_pending_source_and_destination()
    {
        var service = Create();
        var pending = (await Prepare(service)).Value;
        Assert.True((await service.RecordAdoptionIntentAsync(Intent, None)).IsSuccess);
        async Task<PreparedCompactionHandle> Seed(string id)
        {
            var handle = Handle with { SourceSessionId = new("previous"), CopySessionId = new(id), ThreadId = ThreadId.New() };
            Assert.True(await _store.TryAddAsync(new(handle, Session.Generation, null, Prepared, _clock.GetUtcNow()), None));
            return handle;
        }
        await Seed(pending.SourceSessionId.Value);
        var expired = await Seed("unused");
        var live = await Seed("live");
        var uncertain = await Seed("uncertain");
        _sessions.GetCurrentAsync(live.ThreadId, None).Returns(_current with
        {
            Session = Session with { ThreadId = live.ThreadId, NativeSessionId = live.CopySessionId }
        });
        _sessions.IsUnusedAsync(uncertain, None).Returns(false);
        _clock.Advance(TimeSpan.FromMinutes(61));
        await Seed("recent");

        Assert.Equal(1, await service.ScavengeAsync(None));
        Assert.Equal(0, await service.ScavengeAsync(None));
        await _support.Received(1).DiscardAsync(expired, None);
        await _support.ReceivedWithAnyArgs(1).DiscardAsync(null!, default);
        Assert.Equal(Adopting, (await _store.GetAsync(Key, None))!.State);
    }

    [Fact]
    public async Task In_flight_adoption_cannot_be_recovered_or_scavenged_after_ttl()
    {
        var service = Create(new() { ArtifactTtl = TimeSpan.FromSeconds(5) });
        var handle = (await Prepare(service)).Value;
        var response = new TaskCompletionSource<CompactionOutcome>(TaskCreationOptions.RunContinuationsAsynchronously);
        _support.AdoptAsync(Session, handle, Arg.Any<CompactionAdoptionIntent>(), None).Returns(response.Task);
        var adopting = service.AdoptAsync(handle);
        Assert.False(adopting.IsCompleted);
        _clock.Advance(TimeSpan.FromSeconds(10));
        Assert.Empty(await service.RecoverPendingIntentsAsync());
        Assert.Equal(0, await service.ScavengeAsync(None));
        Assert.Equal(CompactionOutcomeKind.Skipped, (await service.AdoptAsync(handle)).Kind);
        response.SetResult(Success);
        Assert.Equal(Success, await adopting);
        await _support.DidNotReceiveWithAnyArgs().DiscardAsync(null!, default);
    }

    [Fact]
    public async Task Fork_expiring_during_preparation_remains_tracked_until_discard_succeeds()
    {
        var handle = Handle;
        var service = Create();
        _support.PrepareAsync(Session, Arg.Any<CompactionRequest>(), None).Returns(_ =>
        {
            _clock.Advance(TimeSpan.FromHours(2));
            return NoeResult<PreparedCompactionHandle>.Success(handle);
        });
        Assert.False((await Prepare(service)).IsSuccess);
        Assert.Equal(Aborted, (await _store.GetAsync(Key, None))!.State);
        _support.DiscardAsync(handle, None).Returns(Task.FromException(new IOException()), Task.CompletedTask);
        Assert.Equal(0, await service.ScavengeAsync(None));
        Assert.Equal(1, await service.ScavengeAsync(None));
        Assert.True((await _store.GetAsync(Key, None))!.Discarded);
    }

    [Fact]
    public async Task Hosted_worker_prepares_and_scavenges_via_sqlite_queue_deadline()
    {
        var directory = Directory.CreateTempSubdirectory("noe-k01-");
        try
        {
            var sandbox = SandboxId.New();
            _current = _current with { SandboxId = sandbox, AuthorityTerm = AuthorityTerm.New() };
            var released = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var discarded = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var hold = new LifecycleHold(LeaseId.New(), sandbox, HoldKind.Compaction, "worker", AuthorityTerm.New(), _clock.GetUtcNow());
            _arbiter.AcquireHoldAsync(Arg.Any<HoldRequest>(), Arg.Any<CancellationToken>())
                .Returns(NoeResult<LifecycleHold>.Success(hold));
            _arbiter.ReleaseHoldAsync(hold.HoldId, None).Returns(_ => { released.TrySetResult(); return true; });
            var handle = Handle;
            _support.DiscardAsync(handle, Arg.Any<CancellationToken>()).Returns(_ =>
            {
                discarded.TrySetResult();
                return Task.CompletedTask;
            });
            await using var sp = new ServiceCollection()
                .AddSingleton<TimeProvider>(_clock).AddSingleton(_sessions).AddSingleton(_registry).AddSingleton(_arbiter)
                .AddNoeSqliteWriters(directory.FullName).AddNoeQueueEngine()
                .AddNoeBackgroundCompaction(new() { ArtifactTtl = TimeSpan.FromMinutes(1) }).BuildServiceProvider();
            await sp.GetRequiredService<MainSqliteWriterActor>().RunWithBarrierAsync(
                (db, token) => QueueSchemaInitializer.InitializeAsync(db, token));
            var worker = sp.GetRequiredService<IHostedService>();
            var service = sp.GetRequiredService<IBackgroundCompactionService>();
            await service.ScheduleAsync(Session.ThreadId, Session.OwnerEpoch, CompactionTrigger.Threshold, None);
            Assert.Null(await service.GetPreparedAsync(Session.ThreadId, None));
            await worker.StartAsync(None);
            try
            {
                await released.Task.WaitAsync(TimeSpan.FromSeconds(10));
                Assert.Equal(handle, await service.GetPreparedAsync(Session.ThreadId, None));
                _clock.Advance(TimeSpan.FromMinutes(1));
                await discarded.Task.WaitAsync(TimeSpan.FromSeconds(10));
            }
            finally { await worker.StopAsync(None); }
            Assert.True((await sp.GetRequiredService<ICompactionAdoptionStore>().GetAsync(Key, None))!.Discarded);
        }
        finally { directory.Delete(true); }
    }
}
