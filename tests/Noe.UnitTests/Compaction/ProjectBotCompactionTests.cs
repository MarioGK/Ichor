using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Sandboxes;
using Noe.Compaction.Background;
using Noe.Compaction.Idle;
using Noe.Contracts.Providers;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;
using NSubstitute;

namespace Noe.UnitTests.Compaction;

public sealed class ProjectBotCompactionTests
{
    private const string Pins = "## Bot Soul\r\n- Always ask before deploying.  \r\n" +
        "## Multi-Repo Map\r\n- api: /src/api [main]\r\n- ui: /src/ui [dev]\r\n" +
        "## Live Mission Checklist\r\n- [ ] Fix API [api]\r\n  - [ ] Test UI [ui]\r\n- [x] Done\r\n";
    private static readonly WorkspaceId Workspace = WorkspaceId.New();
    private static readonly ProjectId Project = ProjectId.New();
    private static readonly ProviderSession Session = new(new("pi"), ProviderGeneration.Pi("1"),
        ThreadId.ForProjectBot(Project), OwnerEpoch.New(), new("native"), null, DateTimeOffset.UnixEpoch);
    private static readonly CompactionContext Context = new(Session, 100, 800, 1000);
    private static readonly CompactionOutcome Success = new(CompactionOutcomeKind.Compacted, 800, 100, 75, null, "Summary");
    private static readonly TimeSpan Timeout = TimeSpan.FromSeconds(10);

    private readonly FakeTimeProvider _clock = new();
    private readonly INoeProviderAdapter _adapter = Substitute.For<INoeProviderAdapter>();
    private readonly ICompactionSessionSource _sessions = Substitute.For<ICompactionSessionSource>();
    private readonly BackgroundCompactionService _background;

    public ProjectBotCompactionTests()
    {
        var providers = Substitute.For<IProviderCapabilityRegistry>();
        providers.Get(Session.InstanceId).Returns(_adapter);
        _adapter.Generation.Returns(Session.Generation);
        _adapter.CompactAsync(Arg.Any<ProviderSession>(), Arg.Any<CompactionRequest>(), Arg.Any<CancellationToken>())
            .Returns(Success);
        _sessions.GetCurrentAsync(Session.ThreadId, Arg.Any<CancellationToken>()).Returns(Context);
        _background = new(new InMemoryCompactionAdoptionStore(), _sessions, providers, new(), _clock);
    }

    private ProjectBotCompactionCoordinator Create(ProjectBotCompactionOptions? options = null,
        Func<WorkspaceId, ProjectId, CancellationToken, Task<string>>? memory = null) =>
        new(memory ?? ((_, _, _) => Task.FromResult(Pins)), _background, options: options, clock: _clock);

    [Fact]
    public async Task Turn_threshold_and_interval_include_the_exact_boundary()
    {
        var coordinator = Create();
        Assert.Null(coordinator.GetLastCompactedAt(Project));
        Assert.False(coordinator.TryTrigger(Workspace, Project, Context, 23, out _));
        Assert.Empty(_sessions.ReceivedCalls());
        Assert.True(coordinator.TryTrigger(Workspace, Project, Context, 24, out var first));
        Assert.NotNull(await first);
        _clock.Advance(TimeSpan.FromMinutes(3) - TimeSpan.FromTicks(1));
        Assert.False(coordinator.TryTrigger(Workspace, Project, Context, 100, out _));
        _clock.Advance(TimeSpan.FromTicks(1));
        Assert.True(coordinator.TryTrigger(Workspace, Project, Context, 24, out var second));
        Assert.NotNull(await second);
        await _adapter.Received(2).CompactAsync(Session, Arg.Is<CompactionRequest>(r =>
            r.Trigger == CompactionTrigger.Threshold && r.Mode == CompactionMode.Native), Arg.Any<CancellationToken>());
    }

    [Fact]
    public async Task Configured_token_threshold_can_trigger_early()
    {
        var coordinator = Create(new() { TokenThreshold = 800, TurnThreshold = 30 });
        Assert.False(coordinator.TryTrigger(Workspace, Project, Context with { UsedContextTokens = null }, 24, out _));
        Assert.False(coordinator.TryTrigger(Workspace, Project, Context with { UsedContextTokens = 799 }, 24, out _));
        Assert.True(coordinator.TryTrigger(Workspace, Project, Context, 5, out var run));
        Assert.Equal(5, (await run)!.TurnsCompacted);
    }

    [Fact]
    public async Task Even_a_synchronously_blocking_memory_read_does_not_block_the_sender()
    {
        using var release = new ManualResetEventSlim();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var coordinator = Create(memory: (_, _, _) =>
        {
            started.TrySetResult();
            if (!release.Wait(Timeout)) throw new TimeoutException();
            return Task.FromResult(Pins);
        });
        var send = Task.Run(() =>
        {
            var accepted = coordinator.TryTrigger(Workspace, Project, Context, 24, out var completion);
            return (accepted, completion);
        });
        try
        {
            await started.Task.WaitAsync(Timeout);
            var (accepted, completion) = await send.WaitAsync(Timeout);
            Assert.True(accepted);
            Assert.False(completion.IsCompleted);
            Assert.Null(coordinator.GetLastCompactedAt(Project));
        }
        finally { release.Set(); }
        Assert.NotNull(await (await send).completion.WaitAsync(Timeout));
    }

    [Fact]
    public async Task Concurrent_triggers_share_one_flight_and_other_bots_progress()
    {
        var pending = new TaskCompletionSource<CompactionOutcome>(TaskCreationOptions.RunContinuationsAsynchronously);
        _adapter.CompactAsync(Session, Arg.Any<CompactionRequest>(), Arg.Any<CancellationToken>()).Returns(pending.Task);
        var coordinator = Create(new() { MinInterval = TimeSpan.Zero });
        var contenders = await Task.WhenAll(Enumerable.Range(0, 32).Select(_ => Task.Run(() =>
        {
            var accepted = coordinator.TryTrigger(Workspace, Project, Context, 24, out var run);
            return (accepted, run);
        })));
        var winner = Assert.Single(contenders, c => c.accepted).run;
        try
        {
            var other = ProjectId.New();
            var session = Session with { ThreadId = ThreadId.ForProjectBot(other), NativeSessionId = ProviderThreadId.New() };
            var context = Context with { Session = session };
            _sessions.GetCurrentAsync(session.ThreadId, Arg.Any<CancellationToken>()).Returns(context);
            Assert.True(coordinator.TryTrigger(Workspace, other, context, 24, out var independent));
            Assert.NotNull(await independent.WaitAsync(Timeout));
            Assert.False(winner.IsCompleted);
            Assert.Null(coordinator.GetLastCompactedAt(Project));
        }
        finally { pending.SetResult(Success); }
        Assert.NotNull(await winner.WaitAsync(Timeout));
        await _adapter.Received(1).CompactAsync(Session, Arg.Any<CompactionRequest>(), Arg.Any<CancellationToken>());
    }

    [Fact]
    public async Task Anchor_and_event_contain_live_soul_checklist_and_repository_map_verbatim()
    {
        var live = Pins;
        const string updated = Pins + "- [ ] New item added during compaction [ui, api]\r\n";
        var coordinator = Create(memory: (ws, project, _) =>
            Task.FromResult(ws == Workspace && project == Project ? live : ""));
        _adapter.CompactAsync(Session, Arg.Any<CompactionRequest>(), Arg.Any<CancellationToken>()).Returns(_ =>
        {
            live = updated;
            return Success;
        });
        CompactedBotSnapshot? published = null;
        coordinator.OnCompacted += (_, _, _, _) => throw new InvalidOperationException("Disconnected UI");
        coordinator.OnCompacted += (ws, project, thread, snapshot) =>
        {
            if (ws == Workspace && project == Project && thread == Session.ThreadId) published = snapshot;
        };

        Assert.True(coordinator.TryTrigger(Workspace, Project, Context, 27, out var run));
        var result = await run;
        Assert.Equal(new CompactedBotSnapshot("Summary\n\n" + updated, updated, _clock.GetUtcNow(), 27, 3), result);
        Assert.Same(result, published);
        Assert.Same(result, coordinator.GetLastSnapshot(Workspace, Project, Session.ThreadId));
        Assert.Equal(_clock.GetUtcNow(), coordinator.GetLastCompactedAt(Project));
    }

    [Theory]
    [InlineData(CompactionOutcomeKind.Failed)]
    [InlineData(CompactionOutcomeKind.Skipped)]
    [InlineData(CompactionOutcomeKind.NoCut)]
    [InlineData(CompactionOutcomeKind.FellBackToNative)]
    [InlineData(null)]
    public async Task Unsuccessful_backend_keeps_previous_anchor_and_permits_retry(CompactionOutcomeKind? kind)
    {
        var coordinator = Create();
        var events = 0;
        coordinator.OnCompacted += (_, _, _, _) => events++;
        Assert.True(coordinator.TryTrigger(Workspace, Project, Context, 24, out var first));
        var original = Assert.IsType<CompactedBotSnapshot>(await first);
        _clock.Advance(TimeSpan.FromMinutes(3));
        var failure = kind.HasValue ? Task.FromResult(Success with { Kind = kind.Value }) :
            Task.FromException<CompactionOutcome>(new IOException("Provider offline"));
        _adapter.CompactAsync(Session, Arg.Any<CompactionRequest>(), Arg.Any<CancellationToken>())
            .Returns(failure, Task.FromResult(Success));

        Assert.True(coordinator.TryTrigger(Workspace, Project, Context, 24, out var failed));
        Assert.Null(await failed);
        Assert.Same(original, coordinator.GetLastSnapshot(Workspace, Project, Session.ThreadId));
        Assert.Equal(Pins, original.PinnedMemoryMarkdown);
        Assert.Equal(original.CompactedAtUtc, coordinator.GetLastCompactedAt(Project));
        Assert.Equal(1, events);
        Assert.True(coordinator.TryTrigger(Workspace, Project, Context, 24, out var retry));
        Assert.NotNull(await retry);
    }

    [Fact]
    public async Task Missing_pins_prevent_compaction_and_failed_refresh_retains_preflight_copy()
    {
        var reads = 0;
        var coordinator = Create(memory: (_, _, _) => ++reads switch
        {
            1 => Task.FromResult(" "),
            2 => Task.FromResult(Pins),
            _ => throw new IOException()
        });
        Assert.True(coordinator.TryTrigger(Workspace, Project, Context, 24, out var missing));
        Assert.Null(await missing);
        Assert.Empty(_sessions.ReceivedCalls());
        Assert.True(coordinator.TryTrigger(Workspace, Project, Context, 24, out var run));
        Assert.Equal(Pins, (await run)!.PinnedMemoryMarkdown);
    }

    [Fact]
    public async Task Claude_idle_skip_does_not_fall_through_and_success_publishes_pins()
    {
        var session = Session with { Generation = ProviderGeneration.ClaudeCode("fixture") };
        var context = Context with { Session = session };
        var sessions = Substitute.For<IClaudeIdleSessionSource>();
        var executor = Substitute.For<IClaudeIdleCompactionExecutor>();
        var arbiter = Substitute.For<ISandboxLifecycleArbiter>();
        var last = _clock.GetUtcNow() - TimeSpan.FromMinutes(1);
        var snapshot = new ClaudeIdleSessionSnapshot(session, SandboxId.New(), SandboxState.Running,
            AuthorityTerm.New(), 42, last, last, 800, 1000, false, false, false, false);
        sessions.GetSnapshotAsync(session.ThreadId, Arg.Any<CancellationToken>())
            .Returns(snapshot with { HasActiveTurn = true }, snapshot);
        arbiter.AcquireHoldAsync(Arg.Any<HoldRequest>(), Arg.Any<CancellationToken>()).Returns(call =>
        {
            var request = call.Arg<HoldRequest>();
            return NoeResult<LifecycleHold>.Success(new(LeaseId.New(), request.SandboxId, request.Kind,
                request.OwnerRef, request.AuthorityTerm, _clock.GetUtcNow(), _clock.GetUtcNow() + request.Ttl, request.ThreadId));
        });
        executor.CompactAsync(snapshot, Arg.Any<CompactionRequest>(), Arg.Any<CancellationToken>()).Returns(Success);
        var idle = new IdleCompactionService(sessions, executor, arbiter, new(), Substitute.For<INoeQueue>(), _clock);
        var coordinator = new ProjectBotCompactionCoordinator((_, _, _) => Task.FromResult(Pins), _background, idle);

        Assert.True(coordinator.TryTrigger(Workspace, Project, context, 24, out var busy));
        Assert.Null(await busy);
        Assert.Empty(_sessions.ReceivedCalls());
        Assert.True(coordinator.TryTrigger(Workspace, Project, context, 24, out var run));
        Assert.Equal(Pins, (await run)!.SummaryMarkdown);
    }
}
