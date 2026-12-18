using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Sandboxes;
using Noe.Compaction.Background;
using Noe.Compaction.Claude;
using Noe.Compaction.Idle;
using Noe.Contracts.Providers;
using Noe.Contracts.Queues;
using Noe.Contracts.Sandboxes;
using Noe.Data.Writers;
using Noe.Primitives;
using Noe.Queues.Engine;
using NSubstitute;
using static Noe.Compaction.Idle.IdleCompactionOutcome;

namespace Noe.UnitTests.Compaction;

public sealed class IdleCompactionTests
{
    private static readonly ProviderSession Session = new(new("claude"), ProviderGeneration.ClaudeCode("fixture"),
        new("thread"), OwnerEpoch.New(), ProviderThreadId.New(), "sensitive-resume-token", DateTimeOffset.UnixEpoch);
    private static readonly ThreadId Thread = Session.ThreadId;
    private static readonly CompactionOutcome Success = new(CompactionOutcomeKind.Compacted, 800, 200, 1, null, null);
    private readonly FakeTimeProvider _clock = new();
    private readonly IClaudeIdleSessionSource _sessions = Substitute.For<IClaudeIdleSessionSource>();
    private readonly IClaudeIdleCompactionExecutor _executor = Substitute.For<IClaudeIdleCompactionExecutor>();
    private readonly ISandboxLifecycleArbiter _arbiter = Substitute.For<ISandboxLifecycleArbiter>();
    private readonly INoeQueue _queue = Substitute.For<INoeQueue>();
    private readonly CompactionFlightGate _flights = new();
    private readonly LeaseId _lease = LeaseId.New();
    private readonly List<string> _events = [];
    private ClaudeIdleSessionSnapshot _snapshot;

    public IdleCompactionTests()
    {
        var lastTurn = _clock.GetUtcNow() - TimeSpan.FromMinutes(1);
        _snapshot = new(Session, SandboxId.New(), SandboxState.Running, AuthorityTerm.New(), 42, lastTurn,
            lastTurn, 800, 1000, HasActiveTurn: false, HasOpenToolCall: false, HasForegroundFocus: false,
            IsEvacuating: false);
        _sessions.GetSnapshotAsync(Thread, Arg.Any<CancellationToken>()).Returns(_ =>
        {
            _events.Add("read");
            return _snapshot;
        });
        _arbiter.AcquireHoldAsync(Arg.Any<HoldRequest>(), Arg.Any<CancellationToken>()).Returns(call =>
        {
            _events.Add("hold");
            return Grant(call.Arg<HoldRequest>());
        });
        _arbiter.ReleaseHoldAsync(_lease, CancellationToken.None).Returns(_ =>
        {
            _events.Add("release");
            return true;
        });
        _executor.CompactAsync(Arg.Any<ClaudeIdleSessionSnapshot>(), Arg.Any<CompactionRequest>(),
            Arg.Any<CancellationToken>()).Returns(_ =>
        {
            _events.Add("compact");
            return Success;
        });
    }

    private NoeResult<LifecycleHold> Grant(HoldRequest request) => NoeResult<LifecycleHold>.Success(new(
        _lease, request.SandboxId, request.Kind, request.OwnerRef, request.AuthorityTerm, _clock.GetUtcNow(),
        _clock.GetUtcNow() + request.Ttl, request.ThreadId));

    private IdleCompactionService Create(IdleCompactionOptions? options = null,
        IClaudeIdleCompactionExecutor? executor = null) =>
        new(_sessions, executor ?? _executor, _arbiter, _flights, _queue, _clock, options);

    [Theory]
    [InlineData(SandboxState.Sleeping, false)]
    [InlineData(SandboxState.Draining, false)]
    [InlineData(SandboxState.Running, true)]
    [InlineData(SandboxState.Deleting, false)]
    [InlineData(SandboxState.Deleted, false)]
    [InlineData(SandboxState.Waking, false)]
    public async Task Unavailable_or_evacuating_sandbox_never_wakes_or_dispatches(SandboxState state, bool evacuating)
    {
        _snapshot = _snapshot with { SandboxState = state, IsEvacuating = evacuating };
        var service = Create(new() { AllowColdIdleCompaction = true });
        Assert.Equal(SkippedSandboxNotAwake, await service.TryCompactIdleAsync(Thread));
        Assert.Null(await service.ScheduleIdleCheckAsync(Thread, _clock.GetUtcNow()));
        Assert.Empty(_arbiter.ReceivedCalls());
        Assert.Empty(_executor.ReceivedCalls());
        Assert.Empty(_queue.ReceivedCalls());
    }

    [Fact]
    public async Task Busy_focus_too_recent_unknown_cache_and_low_usage_skip_before_acquisition()
    {
        var service = Create();
        var idle = _snapshot;
        foreach (var busy in new[]
        {
            idle with { HasActiveTurn = true }, idle with { HasOpenToolCall = true },
            idle with { HasForegroundFocus = true }, idle with { IdleSinceUtc = idle.IdleSinceUtc.AddSeconds(1) },
            idle with { CliVersionVerified = true, HasOpenToolCall = true }
        })
        {
            _snapshot = busy;
            Assert.Equal(SkippedNotIdle, await service.TryCompactIdleAsync(Thread));
        }

        _snapshot = idle with { UsedContextTokens = 719 };
        Assert.Equal(SkippedBelowWatermark, await service.TryCompactIdleAsync(Thread));
        _snapshot = idle with { ContextWindowTokens = null };
        Assert.Equal(SkippedBelowWatermark, await service.TryCompactIdleAsync(Thread));
        _snapshot = idle with { LastCacheTouchUtc = null };
        Assert.Equal(SkippedCacheCold, await service.TryCompactIdleAsync(Thread));
        Assert.Empty(_arbiter.ReceivedCalls());
        Assert.Empty(_executor.ReceivedCalls());
    }

    [Fact]
    public async Task Absolute_token_threshold_works_without_a_known_context_window()
    {
        _snapshot = _snapshot with { ContextWindowTokens = null };
        Assert.Equal(Compacted, await Create(new() { TriggerTokens = 800 }).TryCompactIdleAsync(Thread));
    }

    [Theory]
    [InlineData(255, false, false, Compacted)]
    [InlineData(256, false, false, SkippedCacheCold)]
    [InlineData(360, false, false, SkippedCacheCold)]
    [InlineData(360, true, false, Compacted)]
    [InlineData(3555, true, false, Compacted)]
    [InlineData(3556, true, false, SkippedCacheCold)]
    [InlineData(3600, false, true, Compacted)]
    public async Task Warm_window_is_measured_from_last_cache_touch(int age, bool extended, bool cold,
        IdleCompactionOutcome expected)
    {
        _snapshot = _snapshot with { LastCacheTouchUtc = _clock.GetUtcNow() };
        _clock.Advance(TimeSpan.FromSeconds(age));
        var service = Create(new() { UseExtendedPromptCacheTtl = extended, AllowColdIdleCompaction = cold });
        Assert.Equal(expected, await service.TryCompactIdleAsync(Thread));
        if (expected == SkippedCacheCold) Assert.Empty(_arbiter.ReceivedCalls());
    }

    [Theory]
    [InlineData(false, CompactionMode.Native)]
    [InlineData(true, CompactionMode.IdleWarmCache)]
    public async Task Warm_idle_session_runs_only_under_a_bounded_hold(bool verified, CompactionMode mode)
    {
        _snapshot = _snapshot with { CliVersionVerified = verified, UsedContextTokens = 720 };
        Assert.Equal(Compacted, await Create().TryCompactIdleAsync(Thread));
        Assert.Equal(["read", "hold", "read", "compact", "release"], _events);
        await _arbiter.Received(1).AcquireHoldAsync(Arg.Is<HoldRequest>(r =>
            r.ThreadId == Thread && r.SandboxId == _snapshot.SandboxId && r.Kind == HoldKind.Compaction &&
            r.AuthorityTerm == _snapshot.AuthorityTerm && r.Ttl == TimeSpan.FromMinutes(3)),
            Arg.Any<CancellationToken>());
        await _executor.Received(1).CompactAsync(_snapshot, new(mode, CompactionTrigger.Idle, null, null, null),
            Arg.Is<CancellationToken>(ct => ct.CanBeCanceled));
        await _arbiter.DidNotReceiveWithAnyArgs().WakeAsync(default, default, null!, default);
        Assert.DoesNotContain(Session.ResumeToken!, _snapshot.ToString());
    }

    [Fact]
    public async Task Denied_hold_drops_work_without_a_wake_or_release()
    {
        _arbiter.AcquireHoldAsync(Arg.Any<HoldRequest>(), Arg.Any<CancellationToken>())
            .Returns(NoeResult<LifecycleHold>.Failure(NoeErrorCode.Conflict, "draining"));
        Assert.Equal(SkippedHoldDenied, await Create().TryCompactIdleAsync(Thread));
        Assert.Single(_arbiter.ReceivedCalls());
        Assert.Empty(_executor.ReceivedCalls());
    }

    [Theory]
    [InlineData("unbounded", SkippedHoldDenied)]
    [InlineData("wrong-sandbox", SkippedHoldDenied)]
    [InlineData("expired", TimedOut)]
    public async Task An_unusable_grant_is_released_without_dispatch(string issue, IdleCompactionOutcome expected)
    {
        _arbiter.AcquireHoldAsync(Arg.Any<HoldRequest>(), Arg.Any<CancellationToken>()).Returns(call =>
        {
            var hold = Grant(call.Arg<HoldRequest>()).Value;
            return NoeResult<LifecycleHold>.Success(issue switch
            {
                "unbounded" => hold with { ExpiresAtUtc = null },
                "wrong-sandbox" => hold with { SandboxId = SandboxId.New() },
                _ => hold with { ExpiresAtUtc = _clock.GetUtcNow() }
            });
        });
        Assert.Equal(expected, await Create().TryCompactIdleAsync(Thread));
        Assert.Empty(_executor.ReceivedCalls());
        await _arbiter.Received(1).ReleaseHoldAsync(_lease, CancellationToken.None);
    }

    [Theory]
    [InlineData("turn", SkippedNotIdle)]
    [InlineData("owner", SkippedSessionChanged)]
    [InlineData("new-turn", SkippedSessionChanged)]
    [InlineData("sandbox", SkippedSessionChanged)]
    [InlineData("drain", SkippedSandboxNotAwake)]
    [InlineData("expiry", SkippedCacheCold)]
    public async Task Changes_during_hold_acquisition_abort_before_dispatch(string change, IdleCompactionOutcome expected)
    {
        _arbiter.AcquireHoldAsync(Arg.Any<HoldRequest>(), Arg.Any<CancellationToken>()).Returns(call =>
        {
            _snapshot = change switch
            {
                "turn" => _snapshot with { HasActiveTurn = true },
                "owner" => _snapshot with { Session = Session with { OwnerEpoch = Session.OwnerEpoch.Next() } },
                "new-turn" => _snapshot with { TurnEpoch = 43 },
                "sandbox" => _snapshot with { SandboxId = SandboxId.New() },
                "drain" => _snapshot with { SandboxState = SandboxState.Draining },
                _ => _snapshot
            };
            if (change == "expiry") _clock.Advance(TimeSpan.FromMinutes(4));
            return Grant(call.Arg<HoldRequest>());
        });
        Assert.Equal(expected, await Create().TryCompactIdleAsync(Thread));
        Assert.Empty(_executor.ReceivedCalls());
        await _arbiter.Received(1).ReleaseHoldAsync(_lease, CancellationToken.None);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Provider_failure_or_caller_cancellation_releases_the_hold_and_gate(bool cancel)
    {
        using var caller = new CancellationTokenSource();
        _executor.CompactAsync(_snapshot, Arg.Any<CompactionRequest>(), Arg.Any<CancellationToken>())
            .Returns<Task<CompactionOutcome>>(call =>
            {
                if (cancel) caller.Cancel();
                call.Arg<CancellationToken>().ThrowIfCancellationRequested();
                throw new IOException();
            });
        var service = Create();
        Task Run() => service.TryCompactIdleAsync(Thread, caller.Token).AsTask();
        if (cancel) await Assert.ThrowsAnyAsync<OperationCanceledException>(Run);
        else await Assert.ThrowsAsync<IOException>(Run);
        await _arbiter.Received(1).ReleaseHoldAsync(_lease, CancellationToken.None);
        using var next = _flights.TryEnter(Session);
        Assert.NotNull(next);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Foreground_turn_or_lease_timeout_cancels_before_commit_and_releases(bool timeout)
    {
        var service = Create();
        var started = new TaskCompletionSource<CancellationToken>(TaskCreationOptions.RunContinuationsAsynchronously);
        var finish = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var committed = false;
        _executor.CompactAsync(_snapshot, Arg.Any<CompactionRequest>(), Arg.Any<CancellationToken>())
            .Returns(async call =>
            {
                var token = call.Arg<CancellationToken>();
                started.SetResult(token);
                await finish.Task.WaitAsync(token);
                token.ThrowIfCancellationRequested();
                committed = true;
                return Success;
            });
        var pending = service.TryCompactIdleAsync(Thread).AsTask();
        var token = await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
        service.NotifyTurnStarted(ThreadId.New());
        Assert.False(token.IsCancellationRequested);
        if (timeout) _clock.Advance(TimeSpan.FromMinutes(3));
        else service.NotifyTurnStarted(Thread);
        finish.SetResult();
        Assert.Equal(timeout ? TimedOut : PreemptedByForegroundTurn,
            await pending.WaitAsync(TimeSpan.FromSeconds(5)));
        Assert.True(token.IsCancellationRequested);
        Assert.False(committed);
        await _arbiter.Received(1).ReleaseHoldAsync(_lease, CancellationToken.None);
        await _arbiter.DidNotReceiveWithAnyArgs().RenewHoldAsync(default, default, default);
    }

    [Fact]
    public async Task Preemption_while_waiting_for_hold_still_releases_a_late_grant()
    {
        var service = Create();
        _arbiter.AcquireHoldAsync(Arg.Any<HoldRequest>(), Arg.Any<CancellationToken>()).Returns(call =>
        {
            service.NotifyTurnStarted(Thread);
            return Grant(call.Arg<HoldRequest>());
        });
        Assert.Equal(PreemptedByForegroundTurn, await service.TryCompactIdleAsync(Thread));
        Assert.Empty(_executor.ReceivedCalls());
        await _arbiter.Received(1).ReleaseHoldAsync(_lease, CancellationToken.None);
    }

    [Fact]
    public async Task Single_flight_covers_the_thread_and_K01_native_session()
    {
        var service = Create();
        var pending = new TaskCompletionSource<CompactionOutcome>(TaskCreationOptions.RunContinuationsAsynchronously);
        _executor.CompactAsync(_snapshot, Arg.Any<CompactionRequest>(), Arg.Any<CancellationToken>()).Returns(pending.Task);
        var first = service.TryCompactIdleAsync(Thread);
        Assert.False(first.IsCompleted);
        Assert.Equal(SkippedBusy, await service.TryCompactIdleAsync(Thread));
        Assert.Null(_flights.TryEnter(Session with { ThreadId = ThreadId.New() }));
        pending.SetResult(Success);
        Assert.Equal(Compacted, await first);
        using var manual = _flights.TryEnter(Session);
        Assert.NotNull(manual);
        Assert.Equal(SkippedBusy, await service.TryCompactIdleAsync(Thread));
        Assert.Single(_executor.ReceivedCalls());
        await _arbiter.Received(1).ReleaseHoldAsync(_lease, CancellationToken.None);
    }

    [Theory]
    [InlineData(false, true, false, false)]
    [InlineData(true, false, false, false)]
    [InlineData(true, false, true, false)]
    [InlineData(true, true, false, true)]
    public async Task Only_two_positive_version_checks_can_prepare_a_real_Claude_fork(
        bool verified, bool allowlisted, bool focused, bool expectFork)
    {
        var directory = Scratch();
        try
        {
            var bridge = new ClaudeCompactionBridge(directory.FullName, allowlisted ? ["fixture"] : []);
            var source = Path.Combine(directory.FullName, $"{Session.NativeSessionId}.jsonl");
            var transcript = $$$"""
                {"sessionId":"{{{Session.NativeSessionId}}}","version":"fixture","type":"assistant",
                "timestamp":"2026-01-01T00:00:00Z","uuid":"{{{Guid.NewGuid()}}}","parentUuid":null,"isSidechain":false,
                "message":{"role":"assistant","model":"test","id":"m","type":"message","stop_reason":"end_turn",
                "content":[{"type":"text","text":"done"}]}}
                """.ReplaceLineEndings("");
            File.WriteAllText(source, transcript);
            var provider = Substitute.For<INoeProviderAdapter>();
            var registry = Substitute.For<IProviderCapabilityRegistry>();
            registry.Get(Session.InstanceId).Returns(provider);
            provider.InstanceId.Returns(Session.InstanceId);
            provider.Generation.Returns(Session.Generation);
            provider.CompactAsync(Session, new(CompactionMode.Native, CompactionTrigger.Idle, null, null, null),
                Arg.Any<CancellationToken>()).Returns(Success);
            ClaudeFork? prepared = null;
            var adapter = new ClaudeCompactionBridgeAdapter(registry, bridge, (snapshot, ownerBridge, fork, ct) =>
            {
                Assert.Same(bridge, ownerBridge);
                Assert.True(ct.CanBeCanceled);
                Assert.Equal(_snapshot, snapshot);
                Assert.Equal(Session.OwnerEpoch, fork.OwnerEpoch);
                Assert.Equal(source, fork.SourcePath);
                Assert.True(File.Exists(fork.CopyPath));
                prepared = fork;
                return Task.FromResult(Success);
            });
            _snapshot = _snapshot with { CliVersionVerified = verified, HasForegroundFocus = focused };
            Assert.Equal(focused ? SkippedByProvider : Compacted, await Create(executor: adapter).TryCompactIdleAsync(Thread));
            Assert.Equal(transcript, File.ReadAllText(source));
            if (expectFork)
            {
                Assert.Equal(Assert.Single(bridge.RecordedForks()), Assert.IsType<ClaudeFork>(prepared).CopySessionId);
                await provider.DidNotReceiveWithAnyArgs().CompactAsync(null!, null!, default);
            }
            else
            {
                Assert.Null(prepared);
                Assert.Empty(bridge.RecordedForks());
                await provider.Received(focused ? 0 : 1).CompactAsync(Session,
                    new(CompactionMode.Native, CompactionTrigger.Idle, null, null, null), Arg.Any<CancellationToken>());
            }
        }
        finally { directory.Delete(true); }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Queue_deduplicates_one_shot_work_and_fences_expired_turns(bool stale)
    {
        var directory = Scratch();
        try
        {
            await using var services = new ServiceCollection()
                .AddSingleton<TimeProvider>(_clock).AddSingleton(_sessions).AddSingleton(_arbiter)
                .AddSingleton(_executor).AddSingleton(_flights)
                .AddNoeSqliteWriters(directory.FullName).AddNoeQueueEngine()
                .AddNoeIdleCompaction().AddNoeIdleCompaction().BuildServiceProvider();
            await services.GetRequiredService<MainSqliteWriterActor>().RunWithBarrierAsync(
                (db, token) => QueueSchemaInitializer.InitializeAsync(db, token));
            var service = Assert.Single(services.GetServices<IdleCompactionService>());
            var queue = services.GetRequiredService<INoeQueue>();
            var deadline = _clock.GetUtcNow().AddSeconds(30);
            Assert.Equal(EnqueueStatus.Enqueued, (await service.ScheduleIdleCheckAsync(Thread, deadline))?.Status);
            Assert.Equal(EnqueueStatus.Deduplicated, (await service.ScheduleIdleCheckAsync(Thread, deadline))?.Status);

            ValueTask<IReadOnlyList<QueueLease>> Due() => queue.DequeueAsync(new("housekeeping"),
                QueueLane.Housekeeping, 2, TimeSpan.FromMinutes(4), CancellationToken.None);
            _clock.Advance(TimeSpan.FromMilliseconds(29999));
            Assert.Empty(await Due());
            _clock.Advance(TimeSpan.FromMilliseconds(1));
            var lease = Assert.Single(await Due());
            Assert.Equal("idle-compact:thread:42", lease.IdempotencyKey);
            Assert.Equal(1, lease.MaxAttempts);
            Assert.Equal(_snapshot.AuthorityTerm, lease.AuthorityTerm);
            Assert.DoesNotContain(Session.ResumeToken!, lease.PayloadJson);
            if (stale) _snapshot = _snapshot with { TurnEpoch = 43 };
            Assert.Equal(stale ? SkippedSessionChanged : Compacted, await service.HandleIdleCheckAsync(lease));
            Assert.Equal(stale ? 0 : 1, _executor.ReceivedCalls().Count());
            Assert.True(await queue.AckAsync(lease, CancellationToken.None));
            _clock.Advance(TimeSpan.FromHours(1));
            Assert.Empty(await Due());
        }
        finally { directory.Delete(true); }
    }

    [Theory]
    [InlineData("{not-json")]
    [InlineData("")]
    [InlineData("null")]
    [InlineData("{\"threadId\":123}")]
    public async Task Corrupt_lease_payload_json_returns_SkippedSessionChanged_without_throwing(string corruptJson)
    {
        var service = Create();
        var corruptLease = new QueueLease(
            Id: 1,
            Seq: 1,
            Queue: new QueueName("housekeeping"),
            Lane: QueueLane.Housekeeping,
            PayloadJson: corruptJson,
            PayloadDigest: Sha256Digest.Compute(corruptJson),
            Attempt: 1,
            MaxAttempts: 1,
            LeaseToken: 1,
            LeaseOwner: "worker-1",
            LeaseExpiresAt: _clock.GetUtcNow().AddMinutes(1),
            IdempotencyKey: "idle-compact:thread:42",
            AuthorityTerm: _snapshot.AuthorityTerm);

        Assert.Equal(SkippedSessionChanged, await service.HandleIdleCheckAsync(corruptLease));
        Assert.Empty(_executor.ReceivedCalls());
    }

    private static DirectoryInfo Scratch() =>
        Directory.CreateDirectory(Path.Combine(AppContext.BaseDirectory, $"noe-idle-{Guid.NewGuid():N}"));
}
