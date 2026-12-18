using System.Data.Common;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Events;
using Noe.Abstractions.Queues;
using Noe.Contracts.Events;
using Noe.Contracts.Queues;
using Noe.Data.Writers;
using Noe.Events.Breakers;
using Noe.Events.Bus;
using Noe.Events.Coalescing;
using Noe.Events.Execution;
using Noe.Events.Filtering;
using Noe.Events.Replay;
using Noe.Events.Runtime;
using Noe.Events.Tests.Runtime;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Queues.Engine;
using NSubstitute;

namespace Noe.Events.Tests.Bus;

public sealed class EventBusTests : IAsyncLifetime
{
    private static readonly DateTimeOffset StartTime = new(2026, 12, 18, 15, 0, 0, TimeSpan.Zero);

    private readonly DirectoryInfo _tempDir = Directory.CreateTempSubdirectory("noe-v01-bus-");
    private readonly FakeTimeProvider _time = new(StartTime);
    private readonly CommitNotifier _notifier = new();
    private readonly ProjectId _projectId = new("proj-alpha");
    private readonly WorkspaceId _workspaceId = new("ws-team");

    private SqliteConnection _connection = null!;
    private LocalSqliteWriteExecutor _writeExecutor = null!;
    private DeadlineScheduler _deadlineScheduler = null!;
    private SqliteQueueEngine _queue = null!;

    public async Task InitializeAsync()
    {
        var dbPath = Path.Combine(_tempDir.FullName, "noe-events-bus.db");
        _connection = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = dbPath,
            Pooling = false,
        }.ToString());
        await _connection.OpenAsync();

        await using (var pragma = _connection.CreateCommand())
        {
            pragma.CommandText = """
                PRAGMA journal_mode=WAL;
                PRAGMA synchronous=FULL;
                PRAGMA foreign_keys=ON;
                """;
            await pragma.ExecuteNonQueryAsync();
        }

        await QueueSchemaInitializer.InitializeAsync(_connection);
        await InitializeEventBusTablesAsync(_connection);

        _writeExecutor = new LocalSqliteWriteExecutor(_connection, _notifier);
        _deadlineScheduler = new DeadlineScheduler(_time);
        _queue = new SqliteQueueEngine(
            _writeExecutor,
            _notifier,
            _deadlineScheduler,
            new QueueEngineOptions { LeaseOwner = "v01-test-worker" },
            _time,
            new Random(123));
    }

    public async Task DisposeAsync()
    {
        _queue.Dispose();
        await _deadlineScheduler.DisposeAsync();
        _writeExecutor.Dispose();
        await _connection.DisposeAsync();
        if (_tempDir.Exists)
        {
            _tempDir.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task PublishAsync_RoutesReactContextAndIgnore_EnqueuesEventsQueueAndNotifiesStreamAndSubscribers()
    {
        var streamAppends = new List<StreamAppend>();
        var eventStream = Substitute.For<IEventStream>();
        eventStream.AppendAsync(Arg.Any<StreamAppend>(), Arg.Any<CancellationToken>())
            .Returns(call =>
            {
                streamAppends.Add(call.Arg<StreamAppend>());
                return ValueTask.FromResult((long)streamAppends.Count);
            });

        var (bus, router, _, _, decisionStore, contextBuffer) = CreateBus(eventStream: eventStream);

        var inProcEvents = new List<NoeEventEnvelope>();
        using var inProcSub = bus.Subscribe(env => inProcEvents.Add(env));

        var reactHandlerId = new HandlerId("handler-react");
        var reactVersionId = new HandlerVersionId("ver-react-1");
        var contextHandlerId = new HandlerId("handler-context");
        var contextVersionId = new HandlerVersionId("ver-context-1");
        var ignoreHandlerId = new HandlerId("handler-ignore");
        var ignoreVersionId = new HandlerVersionId("ver-ignore-1");

        bus.RegisterSubscription(new EventSubscription(
            "sub-react",
            reactHandlerId,
            reactVersionId,
            _projectId,
            ["pr.created"],
            Routing: EventRouting.React));

        bus.RegisterSubscription(new EventSubscription(
            "sub-context",
            contextHandlerId,
            contextVersionId,
            _projectId,
            ["pr.commented"],
            Routing: EventRouting.Context));

        bus.RegisterSubscription(new EventSubscription(
            "sub-ignore",
            ignoreHandlerId,
            ignoreVersionId,
            _projectId,
            ["pr.labeled"],
            Routing: EventRouting.Ignore));

        // 1. React event -> enqueues into "events" queue, dispatches to "handler_runs", notifies stream & subscribers.
        var reactEvent = CreateEnvelope("pr.created", """{"prNumber":42,"draft":false}""");
        Assert.Equal(EventRouting.React, await bus.RouteAsync(reactEvent));

        var reactResult = await bus.PublishAsync(reactEvent);
        Assert.Equal(EventRouting.React, reactResult.Decision);
        Assert.False(reactResult.Coalesced);
        Assert.False(reactResult.LoopSuppressed);
        Assert.Equal([reactVersionId], reactResult.MatchedHandlers);

        // Verify "events" queue item has ordering_key = "project:{projectId}" and idempotency_key = EventId.
        var queuedEvents = await _queue.DequeueAsync(EventBusQueues.Events, QueueLane.Default, 10, TimeSpan.FromSeconds(30), CancellationToken.None);
        var queuedEvent = Assert.Single(queuedEvents);
        Assert.Equal($"project:{_projectId.Value}", queuedEvent.OrderingKey);
        Assert.Equal(reactEvent.EventId.Value, queuedEvent.IdempotencyKey);
        await _queue.AckAsync(queuedEvent, CancellationToken.None);

        // Verify "handler_runs" queue received the React dispatch.
        var dispatchedRuns = await _queue.DequeueAsync(EventBusQueues.HandlerRuns, QueueLane.Default, 10, TimeSpan.FromSeconds(30), CancellationToken.None);
        var dispatchedRun = Assert.Single(dispatchedRuns);
        var dispatchPayload = JsonSerializer.Deserialize<HandlerDispatchPayload>(dispatchedRun.PayloadJson, NoeJsonConventions.Options);
        Assert.NotNull(dispatchPayload);
        Assert.Equal(reactHandlerId, dispatchPayload!.HandlerId);
        Assert.Equal([reactEvent.EventId], dispatchPayload.EventIds);
        await _queue.AckAsync(dispatchedRun, CancellationToken.None);

        // 2. Context event -> appends to passive Project Bot context buffer without dispatching a handler run.
        var contextEvent = CreateEnvelope("pr.commented", """{"prNumber":42,"body":"FYI note"}""");
        Assert.Equal(EventRouting.Context, await bus.RouteAsync(contextEvent));

        var contextResult = await bus.PublishAsync(contextEvent);
        Assert.Equal(EventRouting.Context, contextResult.Decision);
        Assert.Equal([contextVersionId], contextResult.MatchedHandlers);

        var bufferedContext = await contextBuffer.GetAsync(_projectId);
        var contextItem = Assert.Single(bufferedContext);
        Assert.Equal(contextEvent.EventId, contextItem.EventId);
        Assert.Equal(contextHandlerId, contextItem.HandlerId);

        var runsAfterContext = await _queue.DequeueAsync(EventBusQueues.HandlerRuns, QueueLane.Default, 10, TimeSpan.FromSeconds(30), CancellationToken.None);
        Assert.Empty(runsAfterContext);

        // 3. Ignore event -> records decision visibly, takes no action (no handler run, no context buffer item).
        var ignoreEvent = CreateEnvelope("pr.labeled", """{"prNumber":42,"label":"chore"}""");
        Assert.Equal(EventRouting.Ignore, await bus.RouteAsync(ignoreEvent));

        var ignoreResult = await bus.PublishAsync(ignoreEvent);
        Assert.Equal(EventRouting.Ignore, ignoreResult.Decision);
        Assert.Empty(ignoreResult.MatchedHandlers);

        Assert.Single(await contextBuffer.GetAsync(_projectId)); // unchanged
        Assert.Empty(await _queue.DequeueAsync(EventBusQueues.HandlerRuns, QueueLane.Default, 10, TimeSpan.FromSeconds(30), CancellationToken.None));

        // Verify IEventStream and in-process subscribers received all 3 published events.
        Assert.Equal(3, streamAppends.Count);
        Assert.Equal(3, inProcEvents.Count);
        Assert.All(streamAppends, a => Assert.Equal($"project:{_projectId.Value}", a.Topic.Value));

        // Verify RoutingDecisionStore recorded all 3 decisions for the Events debugger (U08).
        var reactDecisions = await decisionStore.GetByEventAsync(reactEvent.EventId);
        var contextDecisions = await decisionStore.GetByEventAsync(contextEvent.EventId);
        var ignoreDecisions = await decisionStore.GetByEventAsync(ignoreEvent.EventId);

        Assert.Equal(EventRouting.React, Assert.Single(reactDecisions).Routing);
        Assert.Equal(EventRouting.Context, Assert.Single(contextDecisions).Routing);
        Assert.Equal(EventRouting.Ignore, Assert.Single(ignoreDecisions).Routing);

        // Verify transactional Publish(IWriteUnit, envelope) enqueues atomically in strict per-project FIFO order.
        var txEvent = CreateEnvelope("pr.created", """{"prNumber":99,"draft":false}""");
        await _writeExecutor.ExecuteAsync<bool>((unit, _) =>
        {
            bus.Publish(unit, txEvent);
            return ValueTask.FromResult(true);
        });

        // Drain contextEvent, ignoreEvent, and txEvent in strict per-project FIFO order.
        var drainedEventIds = new List<string>();
        for (var i = 0; i < 3; i++)
        {
            var next = await _queue.DequeueAsync(EventBusQueues.Events, QueueLane.Default, 10, TimeSpan.FromSeconds(30), CancellationToken.None);
            var item = Assert.Single(next);
            Assert.Equal($"project:{_projectId.Value}", item.OrderingKey);
            drainedEventIds.Add(item.IdempotencyKey!);
            await _queue.AckAsync(item, CancellationToken.None);
        }

        Assert.Equal([contextEvent.EventId.Value, ignoreEvent.EventId.Value, txEvent.EventId.Value], drainedEventIds);
    }

    [Fact]
    public async Task SelfFeedbackMarkerAndCausationDepthOver8_SuppressedWithVisibleSkipReason()
    {
        var (bus, _, _, _, decisionStore, _) = CreateBus();

        bus.RegisterSubscription(new EventSubscription(
            "sub-comment-react",
            new HandlerId("handler-comment"),
            new HandlerVersionId("ver-comment-1"),
            _projectId,
            ["pr.commented"],
            Routing: EventRouting.React));

        // Record an outbound Noe effect so its echoed marker is detected across webhook round-trips.
        var effectId = "eff-pr42-summary-01";
        bus.RecordOriginatedEffect(effectId, causationDepth: 1);

        var echoedCommentPayload = JsonSerializer.Serialize(new
        {
            prNumber = 42,
            comment = new
            {
                body = $"Auto-merged PR #42.\n{NoeEffectMarker.FormatCommentMarker(effectId)}",
            },
        });

        var selfFeedbackEvent = CreateEnvelope("pr.commented", echoedCommentPayload, causationDepth: 0);
        var feedbackResult = await bus.PublishAsync(selfFeedbackEvent);

        Assert.True(feedbackResult.LoopSuppressed);
        Assert.Equal(EventRouting.Ignore, feedbackResult.Decision);
        Assert.Empty(feedbackResult.MatchedHandlers);
        Assert.Contains(nameof(SkipReason.SelfFeedback), feedbackResult.SuppressionReason, StringComparison.Ordinal);

        var feedbackDecision = Assert.Single(await decisionStore.GetByEventAsync(selfFeedbackEvent.EventId));
        Assert.Equal(SkipReason.SelfFeedback, feedbackDecision.SkippedReason);
        Assert.Equal(EventRouting.Ignore, feedbackDecision.Routing);
        Assert.Equal(new EffectId(effectId), feedbackDecision.OriginEffectId);

        // Causation depth 8 is allowed, depth 9 (> 8) is suppressed with CausationDepthExceeded.
        var depth8Event = CreateEnvelope("pr.commented", """{"prNumber":42,"body":"human reply"}""", causationDepth: 8);
        var depth8Result = await bus.PublishAsync(depth8Event);
        Assert.False(depth8Result.LoopSuppressed);
        Assert.Equal(EventRouting.React, depth8Result.Decision);

        var depth9Event = CreateEnvelope("pr.commented", """{"prNumber":42,"body":"too deep"}""", causationDepth: 9);
        var depth9Result = await bus.PublishAsync(depth9Event);
        Assert.True(depth9Result.LoopSuppressed);
        Assert.Equal(EventRouting.Ignore, depth9Result.Decision);
        Assert.Empty(depth9Result.MatchedHandlers);
        Assert.Contains(nameof(SkipReason.CausationDepthExceeded), depth9Result.SuppressionReason, StringComparison.Ordinal);

        var depth9Decision = Assert.Single(await decisionStore.GetByEventAsync(depth9Event.EventId));
        Assert.Equal(SkipReason.CausationDepthExceeded, depth9Decision.SkippedReason);
        Assert.Equal(9, depth9Decision.CausationDepth);

        // Only the depth-8 event should have been dispatched to handler_runs.
        var runs = await _queue.DequeueAsync(EventBusQueues.HandlerRuns, QueueLane.Default, 10, TimeSpan.FromSeconds(30), CancellationToken.None);
        var onlyRun = Assert.Single(runs);
        var runPayload = JsonSerializer.Deserialize<HandlerDispatchPayload>(onlyRun.PayloadJson, NoeJsonConventions.Options)!;
        Assert.Equal([depth8Event.EventId], runPayload.EventIds);
    }

    [Fact]
    public async Task JsonPointerFilters_MatchAllMustMatchNonMatchingAndEnforce128Cap()
    {
        var (bus, _, _, _, _, _) = CreateBus();

        var versionId = new HandlerVersionId("ver-pr-main");
        bus.RegisterSubscription(new EventSubscription(
            "sub-main-non-draft",
            new HandlerId("handler-main-pr"),
            versionId,
            _projectId,
            ["pr.created"],
            Routing: EventRouting.React,
            Filters:
            [
                new EventFilter("/payload/draft", "false"),
                new EventFilter("/payload/baseRef", "\"main\""),
                new EventFilter("/payload/headRef", """{"startsWith":"feat/"}"""),
                new EventFilter("/payload/action", """{"in":["opened","ready_for_review"]}"""),
            ]));

        // Non-matching (draft == true).
        var draftEvent = CreateEnvelope(
            "pr.created",
            """{"prNumber":10,"draft":true,"baseRef":"main","headRef":"feat/bus","action":"opened"}""");
        var draftResult = await bus.PublishAsync(draftEvent);
        Assert.Equal(EventRouting.Ignore, draftResult.Decision);
        Assert.Empty(draftResult.MatchedHandlers);

        // Non-matching (wrong baseRef).
        var devBranchEvent = CreateEnvelope(
            "pr.created",
            """{"prNumber":11,"draft":false,"baseRef":"develop","headRef":"feat/bus","action":"opened"}""");
        var devResult = await bus.PublishAsync(devBranchEvent);
        Assert.Equal(EventRouting.Ignore, devResult.Decision);

        // Matching all 4 filters.
        var matchingEvent = CreateEnvelope(
            "pr.created",
            """{"prNumber":12,"draft":false,"baseRef":"main","headRef":"feat/bus","action":"ready_for_review"}""");
        var matchingResult = await bus.PublishAsync(matchingEvent);
        Assert.Equal(EventRouting.React, matchingResult.Decision);
        Assert.Equal([versionId], matchingResult.MatchedHandlers);

        // 129 filters must be rejected at registration time (hard 128-filter cap).
        var tooManyFilters = Enumerable.Range(0, JsonPointerFilterEngine.MaxFiltersPerHandler + 1)
            .Select(i => new EventFilter($"/payload/f{i}", "true"))
            .ToArray();

        Assert.Throws<ArgumentOutOfRangeException>(() => bus.RegisterSubscription(new EventSubscription(
            "sub-over-128",
            new HandlerId("handler-over-128"),
            new HandlerVersionId("ver-over-128"),
            _projectId,
            ["pr.created"],
            Filters: tooManyFilters)));
    }

    [Fact]
    public async Task Coalescing_BuffersBurstsSchedulesVisibleAtMsRespectsHardMaxFlushAndTerminalFlushesImmediately()
    {
        var (bus, router, _, bucketStore, _, _) = CreateBus();

        var rule = new CoalesceRule(
            EventFamily: "pr.activity",
            QuietWindow: TimeSpan.FromSeconds(10),
            MaxDelay: TimeSpan.FromSeconds(25),
            TerminalEventTypes: ["pr.merged", "pr.closed", "checks.completed"]);

        bus.RegisterCoalesceRule(_projectId, rule);
        Assert.Equal(rule, await bus.GetCoalesceRuleAsync(_projectId, "pr.activity"));

        var handlerId = new HandlerId("handler-coalesce");
        var versionId = new HandlerVersionId("ver-coalesce-1");
        bus.RegisterSubscription(new EventSubscription(
            "sub-coalesce",
            handlerId,
            versionId,
            _projectId,
            ["pr.*"],
            Routing: EventRouting.React,
            EventFamily: "pr.activity"));

        // Burst of 3 events every 8s -> t=0, t=8s, t=16s, t=22s.
        // Without MaxFlushAt (t+25s), quiet window would slide to t+32s. Hard deadline clamps to t+25s!
        var e1 = CreateEnvelope("pr.edited", """{"prNumber":55,"headSha":"sha-111"}""");
        var r1 = await bus.PublishAsync(e1);
        Assert.True(r1.Coalesced);
        Assert.NotNull(r1.CoalesceBucketKey);

        // No handler run yet; delayed flush item is NOT visible before t+10s.
        Assert.Empty(await _queue.DequeueAsync(EventBusQueues.HandlerRuns, QueueLane.Default, 10, TimeSpan.FromSeconds(30), CancellationToken.None));
        Assert.Empty(await _queue.DequeueAsync(EventBusQueues.CoalesceFlushes, QueueLane.Housekeeping, 10, TimeSpan.FromSeconds(30), CancellationToken.None));

        _time.Advance(TimeSpan.FromSeconds(8)); // t+8s
        var e2 = CreateEnvelope("pr.labeled", """{"prNumber":55,"headSha":"sha-111"}""");
        Assert.True((await bus.PublishAsync(e2)).Coalesced);

        // Previous flush scheduled for t+10s must have been cancelled when quiet window slid to t+18s!
        _time.Advance(TimeSpan.FromSeconds(3)); // t+11s
        Assert.Empty(await _queue.DequeueAsync(EventBusQueues.CoalesceFlushes, QueueLane.Housekeeping, 10, TimeSpan.FromSeconds(30), CancellationToken.None));

        _time.Advance(TimeSpan.FromSeconds(5)); // t+16s
        var e3 = CreateEnvelope("pr.edited", """{"prNumber":55,"headSha":"sha-111"}""");
        Assert.True((await bus.PublishAsync(e3)).Coalesced);

        _time.Advance(TimeSpan.FromSeconds(6)); // t+22s -> quiet window wants t+32s, clamped to hard MaxFlushAt = t+25s!
        var e4 = CreateEnvelope("pr.commented", """{"prNumber":55,"headSha":"sha-111"}""");
        Assert.True((await bus.PublishAsync(e4)).Coalesced);

        // Persisted bucket snapshot must preserve FirstEventAt = StartTime and MaxFlushAt = StartTime + 25s.
        var openBuckets = await bucketStore.ListOpenAsync();
        var persisted = Assert.Single(openBuckets);
        Assert.Equal(StartTime, persisted.Snapshot.FirstEventAt);
        Assert.Equal(StartTime + TimeSpan.FromSeconds(25), persisted.Snapshot.MaxFlushAt);
        Assert.Equal(StartTime + TimeSpan.FromSeconds(25), persisted.Snapshot.NextFlushAt);

        // At t+24s, flush item is still not visible (zero polling!).
        _time.Advance(TimeSpan.FromSeconds(2)); // t+24s
        Assert.Empty(await _queue.DequeueAsync(EventBusQueues.CoalesceFlushes, QueueLane.Housekeeping, 10, TimeSpan.FromSeconds(30), CancellationToken.None));

        // At t+25s (hard MaxFlushAt), the one-shot delayed flush item becomes visible!
        _time.Advance(TimeSpan.FromSeconds(1)); // t+25s
        var flushLeases = await _queue.DequeueAsync(EventBusQueues.CoalesceFlushes, QueueLane.Housekeeping, 10, TimeSpan.FromSeconds(30), CancellationToken.None);
        var flushLease = Assert.Single(flushLeases);

        var flushedBatches = await router.HandleCoalesceFlushLeaseAsync(flushLease);
        var batch = Assert.Single(flushedBatches);
        Assert.Equal(CoalescingFlushReason.MaxDeadlineReached, batch.Reason);
        Assert.Equal([e1.EventId.Value, e2.EventId.Value, e3.EventId.Value, e4.EventId.Value],
            batch.Events.Select(static e => e.EventId).ToArray());
        Assert.Empty(await bucketStore.ListOpenAsync());

        // Handler dispatch received all 4 coalesced events in one batch.
        var runLeases = await _queue.DequeueAsync(EventBusQueues.HandlerRuns, QueueLane.Default, 10, TimeSpan.FromSeconds(30), CancellationToken.None);
        var runLease = Assert.Single(runLeases);
        var runPayload = JsonSerializer.Deserialize<HandlerDispatchPayload>(runLease.PayloadJson, NoeJsonConventions.Options)!;
        Assert.Equal(CoalescingFlushReason.MaxDeadlineReached, runPayload.FlushReason);
        Assert.Equal(4, runPayload.EventIds.Count);
        await _queue.AckAsync(runLease, CancellationToken.None);

        // Terminal event (pr.merged) bypasses coalescing, cancels pending flush item, and flushes immediately!
        var pendingEvent = CreateEnvelope("pr.synchronized", """{"prNumber":77,"headSha":"sha-term"}""");
        Assert.True((await bus.PublishAsync(pendingEvent)).Coalesced);

        _time.Advance(TimeSpan.FromSeconds(2));
        var mergedEvent = CreateEnvelope("pr.merged", """{"prNumber":77,"headSha":"sha-term"}""");
        var mergedResult = await bus.PublishAsync(mergedEvent);
        Assert.False(mergedResult.Coalesced);

        // Handler run is immediately available with both pendingEvent and mergedEvent.
        var terminalRuns = await _queue.DequeueAsync(EventBusQueues.HandlerRuns, QueueLane.Default, 10, TimeSpan.FromSeconds(30), CancellationToken.None);
        var terminalRun = Assert.Single(terminalRuns);
        var terminalPayload = JsonSerializer.Deserialize<HandlerDispatchPayload>(terminalRun.PayloadJson, NoeJsonConventions.Options)!;
        Assert.Equal(CoalescingFlushReason.TerminalEvent, terminalPayload.FlushReason);
        Assert.Equal([pendingEvent.EventId, mergedEvent.EventId], terminalPayload.EventIds);
        await _queue.AckAsync(terminalRun, CancellationToken.None);

        // Even after advancing past the old quiet window, the cancelled delayed flush item never fires.
        _time.Advance(TimeSpan.FromSeconds(30));
        Assert.Empty(await _queue.DequeueAsync(EventBusQueues.CoalesceFlushes, QueueLane.Housekeeping, 10, TimeSpan.FromSeconds(30), CancellationToken.None));
    }

    [Fact]
    public async Task RestartRecovery_RestoresPersistedBucketsFromSqliteWithoutLosingHardMaxFlushAt()
    {
        var sqliteBucketStore = new SqliteCoalescingBucketStore(_writeExecutor, _time);
        var sqliteDecisionStore = new SqliteRoutingDecisionStore(_writeExecutor);

        var rule = new CoalesceRule(
            EventFamily: "pr.updates",
            QuietWindow: TimeSpan.FromSeconds(10),
            MaxDelay: TimeSpan.FromSeconds(25),
            TerminalEventTypes: ["pr.merged"]);

        var sub = new EventSubscription(
            "sub-sqlite-restore",
            new HandlerId("handler-restore"),
            new HandlerVersionId("ver-restore-1"),
            _projectId,
            ["pr.edited"],
            Routing: EventRouting.React,
            CoalesceRule: rule);

        // Instance 1 buffers events at t=0 and t=8s, persisting bucket into SQLite coalescing_buckets.
        var (bus1, _, _, _, _, _) = CreateBus(bucketStore: sqliteBucketStore, decisionStore: sqliteDecisionStore);
        bus1.RegisterSubscription(sub);

        var e1 = CreateEnvelope("pr.edited", """{"prNumber":88,"headSha":"sha-persist"}""");
        var e2 = CreateEnvelope("pr.edited", """{"prNumber":88,"headSha":"sha-persist"}""");

        await bus1.PublishAsync(e1);
        _time.Advance(TimeSpan.FromSeconds(8)); // t+8s
        await bus1.PublishAsync(e2);

        // Simulate process restart with a brand new EventRouter & NoeEventBus backed by the same SQLite stores.
        var (bus2, router2, _, _, _, _) = CreateBus(bucketStore: sqliteBucketStore, decisionStore: sqliteDecisionStore);
        bus2.RegisterSubscription(sub);

        var restoredCount = await router2.RestorePersistedBucketsAsync();
        Assert.Equal(1, restoredCount);

        // Another busy event arrives at t+17s -> quiet window wants t+27s, but restored MaxFlushAt = t+25s wins!
        _time.Advance(TimeSpan.FromSeconds(9)); // t+17s
        var e3 = CreateEnvelope("pr.edited", """{"prNumber":88,"headSha":"sha-persist"}""");
        await bus2.PublishAsync(e3);

        Assert.Equal(StartTime + TimeSpan.FromSeconds(25), router2.GetNextCoalesceFlushDeadline());

        _time.Advance(TimeSpan.FromSeconds(8)); // t+25s
        var flushed = await router2.DrainDueBucketsAsync();
        var batch = Assert.Single(flushed);
        Assert.Equal(CoalescingFlushReason.MaxDeadlineReached, batch.Reason);
        Assert.Equal([e1.EventId.Value, e2.EventId.Value, e3.EventId.Value],
            batch.Events.Select(static e => e.EventId).ToArray());

        // Verify routing decisions were persisted to SQLite routing_decisions table.
        var persistedDecisions = await sqliteDecisionStore.GetByProjectAsync(_projectId);
        Assert.Equal(3, persistedDecisions.Count);
    }

    [Fact]
    public async Task CircuitBreaker_OpensAfter10ConsecutiveFailuresAndRecordsAutoDisabled()
    {
        var (bus, router, _, _, decisionStore, _) = CreateBus();

        var handlerId = new HandlerId("handler-flaky");
        var versionId = new HandlerVersionId("ver-flaky-1");
        bus.RegisterSubscription(new EventSubscription(
            "sub-flaky",
            handlerId,
            versionId,
            _projectId,
            ["pr.created"],
            Routing: EventRouting.React));

        for (var i = 1; i <= 9; i++)
        {
            var outcome = bus.RecordHandlerFailure(handlerId, $"boom #{i}");
            Assert.False(outcome.AutoDisabled);
            Assert.False(outcome.JustAutoDisabled);
        }

        var tenth = bus.RecordHandlerFailure(handlerId, "boom #10");
        Assert.True(tenth.AutoDisabled);
        Assert.True(tenth.JustAutoDisabled);
        Assert.True(tenth.RaisesNeedsYou);
        Assert.Equal(10, tenth.ConsecutiveFailures);

        // Publishing now must NOT dispatch a handler run and must record AutoDisabled visibly.
        var blockedEvent = CreateEnvelope("pr.created", """{"prNumber":101}""");
        var result = await bus.PublishAsync(blockedEvent);
        Assert.Equal(EventRouting.Ignore, result.Decision);
        Assert.Empty(result.MatchedHandlers);
        Assert.Contains(nameof(SkipReason.AutoDisabled), result.SuppressionReason, StringComparison.Ordinal);

        var decision = Assert.Single(await decisionStore.GetByEventAsync(blockedEvent.EventId));
        Assert.Equal(SkipReason.AutoDisabled, decision.SkippedReason);
        Assert.True(decision.RaisesNeedsYou);
        Assert.Equal(handlerId.Value, decision.HandlerId);

        var skippedRun = Assert.Single(router.CircuitBreaker.GetSkippedRuns(handlerId.Value));
        Assert.Equal(SkipReason.AutoDisabled, skippedRun.Reason);
        Assert.Equal(blockedEvent.EventId.Value, skippedRun.EventId);

        Assert.Empty(await _queue.DequeueAsync(EventBusQueues.HandlerRuns, QueueLane.Default, 10, TimeSpan.FromSeconds(30), CancellationToken.None));
    }

    [Fact]
    public async Task WaitForRegistry_MatchesIncomingEventWakesResumeLaneAndCancelsTimeoutItem()
    {
        var (bus, _, waitRegistry, _, _, _) = CreateBus();

        var runId = new HandlerRunId("run-wait-match");
        var spec = new WaitForSpec(
            WaitKey: "wait-ci-pr42",
            EventType: "checks.completed",
            Filters:
            [
                new EventFilter("/payload/prNumber", "42"),
                new EventFilter("/payload/conclusion", "\"success\""),
            ],
            Timeout: TimeSpan.FromMinutes(5),
            ExpiresAt: StartTime + TimeSpan.FromMinutes(5),
            StepKey: "wait-ci");

        var registration = await waitRegistry.RegisterWaitAsync(runId, _projectId, spec);
        Assert.Equal(WaitSubscriptionStatus.Waiting, registration.Status);
        Assert.Equal(1, waitRegistry.ActiveWaitCount);

        // Timeout item is scheduled in INoeQueue with visible_at_ms = StartTime + 5m (not visible yet).
        Assert.Empty(await _queue.DequeueAsync(EventBusQueues.WaitTimeouts, QueueLane.Housekeeping, 10, TimeSpan.FromSeconds(30), CancellationToken.None));

        // Non-matching event (wrong PR number) must NOT wake the wait.
        var nonMatching = CreateEnvelope("checks.completed", """{"prNumber":99,"conclusion":"success"}""");
        await bus.PublishAsync(nonMatching);
        Assert.Equal(WaitSubscriptionStatus.Waiting, waitRegistry.GetRegistration(runId, spec.WaitKey)!.Status);
        Assert.Empty(await _queue.DequeueAsync(EventBusQueues.WaitResumes, QueueLane.Control, 10, TimeSpan.FromSeconds(30), CancellationToken.None));

        // Matching event resolves the wait, cancels the timeout item, and wakes the wait_resumes resume lane!
        _time.Advance(TimeSpan.FromSeconds(30));
        var matching = CreateEnvelope("checks.completed", """{"prNumber":42,"conclusion":"success"}""");
        await bus.PublishAsync(matching);

        var updated = waitRegistry.GetRegistration(runId, spec.WaitKey)!;
        Assert.Equal(WaitSubscriptionStatus.Matched, updated.Status);
        Assert.Equal(matching.EventId, updated.MatchedEventId);
        Assert.Equal(0, waitRegistry.ActiveWaitCount);

        var resumeLeases = await _queue.DequeueAsync(EventBusQueues.WaitResumes, QueueLane.Control, 10, TimeSpan.FromSeconds(30), CancellationToken.None);
        var resumeLease = Assert.Single(resumeLeases);
        var resumePayload = JsonSerializer.Deserialize<WaitResumePayload>(resumeLease.PayloadJson, NoeJsonConventions.Options)!;
        Assert.Equal(WaitForRegistry.ResumeLaneName, resumePayload.Lane);
        Assert.Equal(runId, resumePayload.HandlerRunId);
        Assert.Equal(spec.WaitKey, resumePayload.WaitKey);
        Assert.False(resumePayload.TimedOut);
        Assert.Equal(matching.EventId, resumePayload.MatchedEventId);
        Assert.NotNull(resumePayload.MatchedEvent);
        await _queue.AckAsync(resumeLease, CancellationToken.None);

        // Advancing past the original timeout deadline must yield ZERO timeout items because it was cancelled by idempotency key!
        _time.Advance(TimeSpan.FromMinutes(10));
        Assert.Empty(await _queue.DequeueAsync(EventBusQueues.WaitTimeouts, QueueLane.Housekeeping, 10, TimeSpan.FromSeconds(30), CancellationToken.None));
    }

    [Fact]
    public async Task WaitForRegistry_TimeoutFiresAndWakesResumeLaneWhenNoMatchingEventArrives()
    {
        var (_, _, waitRegistry, _, _, _) = CreateBus();

        var runId = new HandlerRunId("run-wait-timeout");
        var spec = new WaitForSpec(
            WaitKey: "wait-review-pr55",
            EventType: "pr.reviewed",
            Filters: [new EventFilter("/payload/prNumber", "55")],
            Timeout: TimeSpan.FromMinutes(3),
            ExpiresAt: StartTime + TimeSpan.FromMinutes(3),
            StepKey: "wait-review");

        await waitRegistry.RegisterWaitAsync(runId, _projectId, spec);

        // Before deadline: timeout queue item is NOT visible.
        _time.Advance(TimeSpan.FromMinutes(2));
        Assert.Empty(await _queue.DequeueAsync(EventBusQueues.WaitTimeouts, QueueLane.Housekeeping, 10, TimeSpan.FromSeconds(30), CancellationToken.None));

        // At deadline: one-shot timeout queue item becomes visible and fires timeout resume!
        _time.Advance(TimeSpan.FromMinutes(1));
        var timeoutLeases = await _queue.DequeueAsync(EventBusQueues.WaitTimeouts, QueueLane.Housekeeping, 10, TimeSpan.FromSeconds(30), CancellationToken.None);
        var timeoutLease = Assert.Single(timeoutLeases);

        var resolution = await waitRegistry.HandleTimeoutLeaseAsync(timeoutLease);
        Assert.NotNull(resolution);
        Assert.True(resolution!.TimedOut);
        Assert.True(resolution.ResumeEnqueued);
        Assert.Equal(WaitSubscriptionStatus.TimedOut, resolution.Registration.Status);

        var resumeLeases = await _queue.DequeueAsync(EventBusQueues.WaitResumes, QueueLane.Control, 10, TimeSpan.FromSeconds(30), CancellationToken.None);
        var resumeLease = Assert.Single(resumeLeases);
        var resumePayload = JsonSerializer.Deserialize<WaitResumePayload>(resumeLease.PayloadJson, NoeJsonConventions.Options)!;
        Assert.Equal(WaitForRegistry.ResumeLaneName, resumePayload.Lane);
        Assert.Equal(runId, resumePayload.HandlerRunId);
        Assert.True(resumePayload.TimedOut);
        Assert.Null(resumePayload.MatchedEvent);
        Assert.Null(resumePayload.MatchedEventId);
    }

    [Fact]
    public async Task Guards_RejectCronSubscriptionsAndUntrustedNonCustomEventEmitters()
    {
        var (bus, _, waitRegistry, _, _, _) = CreateBus();

        // 1. Zero user-cron invariant: reject cron.*, schedule.*, cron expressions, and CronExpression metadata.
        Assert.Throws<RecurringScheduleForbiddenException>(() => bus.RegisterSubscription(new EventSubscription(
            "sub-cron-1",
            new HandlerId("h-cron"),
            new HandlerVersionId("v-cron"),
            _projectId,
            ["cron.hourly"])));

        Assert.Throws<RecurringScheduleForbiddenException>(() => bus.RegisterSubscription(new EventSubscription(
            "sub-cron-2",
            new HandlerId("h-cron"),
            new HandlerVersionId("v-cron"),
            _projectId,
            ["schedule.nightly"])));

        Assert.Throws<RecurringScheduleForbiddenException>(() => bus.RegisterSubscription(new EventSubscription(
            "sub-cron-3",
            new HandlerId("h-cron"),
            new HandlerVersionId("v-cron"),
            _projectId,
            ["pr.created"],
            CronExpression: "*/5 * * * *")));

        Assert.Throws<RecurringScheduleForbiddenException>(() => bus.RegisterSubscription(new EventSubscription(
            "sub-cron-4",
            new HandlerId("h-cron"),
            new HandlerVersionId("v-cron"),
            _projectId,
            ["@daily"])));

        await Assert.ThrowsAsync<RecurringScheduleForbiddenException>(async () =>
            await waitRegistry.RegisterWaitAsync(
                new HandlerRunId("run-cron"),
                _projectId,
                new WaitForSpec("w-cron", "cron.tick", [], TimeSpan.FromMinutes(1), StartTime + TimeSpan.FromMinutes(1))));

        await Assert.ThrowsAsync<RecurringScheduleForbiddenException>(async () =>
            await bus.PublishAsync(CreateEnvelope("cron.tick", "{}")));

        // 2. Emitter scope guard: untrusted handlers/users MUST only emit custom.* events.
        await Assert.ThrowsAsync<EventEmitterScopeException>(async () =>
            await bus.PublishAsync(
                CreateEnvelope("pr.merged", """{"prNumber":1}""", source: "handler:default-pr-flow"),
                EventEmitterKind.Handler));

        await Assert.ThrowsAsync<EventEmitterScopeException>(async () =>
            await bus.PublishAsync(
                CreateEnvelope("proof_of_work.verified", """{"prNumber":1}""", source: "handler:rogue")));

        await Assert.ThrowsAsync<EventEmitterScopeException>(async () =>
            await bus.PublishAsync(
                CreateEnvelope("sandbox.created", "{}", source: "user:alice"),
                EventEmitterKind.User));

        await Assert.ThrowsAsync<EventEmitterScopeException>(async () =>
            await bus.PublishAsync(
                CreateEnvelope("custom.", "{}", source: "handler:bad"),
                EventEmitterKind.Handler));

        // Untrusted handler CAN emit custom.* events!
        var customEvent = CreateEnvelope(
            "custom.release.candidate",
            """{"prNumber":42,"mergeSha":"abc1234"}""",
            source: "handler:default-pr-flow");

        var customResult = await bus.PublishAsync(customEvent, EventEmitterKind.Handler);
        Assert.Equal(customEvent.EventId, customResult.EventId);

        // Trusted runtime CAN emit system events (pr.*, proof_of_work.*, sandbox.*, etc.).
        var trustedEvent = CreateEnvelope(
            "proof_of_work.verified",
            """{"prNumber":42,"roundKey":"rk-1"}""",
            source: "verification-round-reducer");

        var trustedResult = await bus.PublishAsync(trustedEvent, EventEmitterKind.TrustedRuntime);
        Assert.Equal(trustedEvent.EventId, trustedResult.EventId);
    }

    [Fact]
    public void ServiceCollectionExtensions_AddNoeEventBus_RegistersAllBusServices()
    {
        var services = new ServiceCollection();
        services.AddSingleton<INoeQueue>(_queue);
        services.AddSingleton<TimeProvider>(_time);
        services.AddNoeEventBus();

        using var provider = services.BuildServiceProvider();

        var bus = provider.GetRequiredService<IEventBus>();
        Assert.IsType<NoeEventBus>(bus);
        Assert.NotNull(provider.GetRequiredService<EventRouter>());
        Assert.NotNull(provider.GetRequiredService<WaitForRegistry>());
        Assert.NotNull(provider.GetRequiredService<ICoalescingBucketStore>());
        Assert.NotNull(provider.GetRequiredService<IRoutingDecisionStore>());
        Assert.NotNull(provider.GetRequiredService<IBotContextBuffer>());
    }

    [Fact]
    public async Task WaitForRegistry_DurableRestartRecovery_SurvivesRestartForTimeoutAndEventMatch()
    {
        await new DurableEventsSchemaInitializer(_writeExecutor).InitializeAsync();
        var waitStore = new SqliteWaitSubscriptionStore(_writeExecutor);

        // Instance 1 registers a wait via NoeEventRuntime's durable suspend hook into WaitForRegistry backed by SQLite.
        var (_, _, waitRegistry1, _, _, _) = CreateBus(waitStore: waitStore);
        var runIdTimeout = new HandlerRunId("run-h10-timeout");
        var runIdMatch = new HandlerRunId("run-h10-match");

        const string waitScriptSource = """
import { on, events } from "@noe/events";

export const meta = { name: "h10-wait", version: 1, capabilities: ["events.waitFor"] };

on("custom.start", async () => {
  await events.waitFor({
    type: "custom.approval",
    filter: { "/payload/ticket": "T-10" },
    timeoutSeconds: 180,
    stepKey: "wait-t10",
  });
});
""";
        var script = EventScriptCompiler.Compile(waitScriptSource);
        var callStore = new InMemoryCallStore();
        var runtime = new NoeEventRuntime(
            new RecordingBridge(),
            new DurableCallLedger(callStore, _time),
            onWaitSuspended: async (spec, ct) =>
            {
                var filters = new List<EventFilter>();
                if (spec.Filter is not null)
                {
                    foreach (var (pointer, node) in spec.Filter)
                    {
                        filters.Add(new EventFilter(pointer, node is null ? "null" : node.ToJsonString()));
                    }
                }

                await waitRegistry1.RegisterWaitAsync(
                    new HandlerRunId(spec.HandlerRunId),
                    _projectId,
                    new WaitForSpec(
                        WaitKey: spec.StepKey,
                        EventType: spec.EventType,
                        Filters: filters,
                        Timeout: TimeSpan.FromSeconds(spec.TimeoutSeconds),
                        ExpiresAt: DateTimeOffset.FromUnixTimeMilliseconds(spec.DeadlineAtMs),
                        StepKey: spec.StepKey,
                        ItemKey: spec.ItemKey),
                    ct);
            });

        var suspended = await runtime.ExecuteAsync(script, new EventRunRequest
        {
            HandlerRunId = runIdTimeout.Value,
            HandlerIndex = 0,
            Event = new EventEnvelope("evt-start-1", "custom.start", _time.GetUtcNow().ToUnixTimeMilliseconds(), []),
            Clock = _time.GetUtcNow(),
        });
        Assert.Equal(HandlerRunStatus.Suspended, suspended.Status);

        await waitRegistry1.RegisterWaitAsync(
            runIdMatch,
            _projectId,
            new WaitForSpec(
                WaitKey: "wait-match",
                EventType: "custom.signal",
                Filters: [new EventFilter("/payload/id", "\"sig-1\"")],
                Timeout: TimeSpan.FromMinutes(10),
                ExpiresAt: StartTime + TimeSpan.FromMinutes(10),
                StepKey: "wait-match"));

        // Simulate full process restart: brand-new bus & WaitForRegistry with empty in-memory dictionary, same SQLite store.
        var (bus2, _, waitRegistry2, _, _, _) = CreateBus(waitStore: waitStore);
        Assert.Equal(0, waitRegistry2.ActiveWaitCount);

        // 1. Timeout lease survives restart and fires cleanly by hydrating from durable storage (RMERGE-H10).
        _time.Advance(TimeSpan.FromSeconds(180));
        var timeoutLeases = await _queue.DequeueAsync(EventBusQueues.WaitTimeouts, QueueLane.Housekeeping, 10, TimeSpan.FromSeconds(30), CancellationToken.None);
        var timeoutLease = Assert.Single(timeoutLeases);

        var timeoutResolution = await waitRegistry2.HandleTimeoutLeaseAsync(timeoutLease);
        Assert.NotNull(timeoutResolution);
        Assert.True(timeoutResolution!.TimedOut);
        Assert.True(timeoutResolution.ResumeEnqueued);
        Assert.Equal(WaitSubscriptionStatus.TimedOut, timeoutResolution.Registration.Status);

        var resumeLeases = await _queue.DequeueAsync(EventBusQueues.WaitResumes, QueueLane.Control, 10, TimeSpan.FromSeconds(30), CancellationToken.None);
        var timeoutResume = Assert.Single(resumeLeases);
        var timeoutResumePayload = JsonSerializer.Deserialize<WaitResumePayload>(timeoutResume.PayloadJson, NoeJsonConventions.Options)!;
        Assert.Equal(runIdTimeout, timeoutResumePayload.HandlerRunId);
        Assert.True(timeoutResumePayload.TimedOut);
        await _queue.AckAsync(timeoutResume, CancellationToken.None);

        // 2. Matching event after restart resolves persisted wait from durable storage and cancels its timeout.
        var matchingSignal = CreateEnvelope("custom.signal", """{"id":"sig-1"}""");
        await bus2.PublishAsync(matchingSignal);

        var matchReg = await waitRegistry2.GetRegistrationAsync(runIdMatch, "wait-match");
        Assert.NotNull(matchReg);
        Assert.Equal(WaitSubscriptionStatus.Matched, matchReg!.Status);
        Assert.Equal(matchingSignal.EventId, matchReg.MatchedEventId);

        var matchResumeLeases = await _queue.DequeueAsync(EventBusQueues.WaitResumes, QueueLane.Control, 10, TimeSpan.FromSeconds(30), CancellationToken.None);
        var matchResume = Assert.Single(matchResumeLeases);
        var matchResumePayload = JsonSerializer.Deserialize<WaitResumePayload>(matchResume.PayloadJson, NoeJsonConventions.Options)!;
        Assert.Equal(runIdMatch, matchResumePayload.HandlerRunId);
        Assert.False(matchResumePayload.TimedOut);
        Assert.Equal(matchingSignal.EventId, matchResumePayload.MatchedEventId);
        await _queue.AckAsync(matchResume, CancellationToken.None);
    }

    [Fact]
    public async Task Coalescing_EnqueueFailure_LeavesBucketRecoverableInDispatchingStateAndDispatchesOnRetryAndRestart()
    {
        var sqliteBucketStore = new SqliteCoalescingBucketStore(_writeExecutor, _time);
        var failingQueue = new FailNextHandlerRunEnqueueQueue(_queue);

        var rule = new CoalesceRule(
            EventFamily: "pr.retry",
            QuietWindow: TimeSpan.FromSeconds(10),
            MaxDelay: TimeSpan.FromSeconds(30),
            TerminalEventTypes: ["pr.merged"]);

        var sub = new EventSubscription(
            "sub-h11",
            new HandlerId("handler-h11"),
            new HandlerVersionId("ver-h11"),
            _projectId,
            ["pr.edited"],
            Routing: EventRouting.React,
            CoalesceRule: rule);

        var (bus1, router1, _, _, _, _) = CreateBus(queueOverride: failingQueue, bucketStore: sqliteBucketStore);
        bus1.RegisterSubscription(sub);

        var e1 = CreateEnvelope("pr.edited", """{"prNumber":11,"headSha":"sha-h11"}""");
        var e2 = CreateEnvelope("pr.edited", """{"prNumber":11,"headSha":"sha-h11"}""");
        await bus1.PublishAsync(e1);
        _time.Advance(TimeSpan.FromSeconds(2));
        await bus1.PublishAsync(e2);

        // Fail the next HandlerRuns enqueue during flush (RMERGE-H11).
        _time.Advance(TimeSpan.FromSeconds(10));
        failingQueue.FailNextHandlerRunEnqueue = true;

        var flushLeases = await _queue.DequeueAsync(EventBusQueues.CoalesceFlushes, QueueLane.Housekeeping, 10, TimeSpan.FromSeconds(30), CancellationToken.None);
        var flushLease = Assert.Single(flushLeases);

        await Assert.ThrowsAsync<IOException>(async () => await router1.HandleCoalesceFlushLeaseAsync(flushLease));

        // Bucket MUST still be recoverable in Dispatching state in SQLite, with both full envelopes preserved, and no handler run enqueued yet.
        var persistedAfterFailure = Assert.Single(await sqliteBucketStore.ListOpenAsync());
        Assert.Equal(CoalescingBucketState.Dispatching, persistedAfterFailure.State);
        Assert.Equal(2, persistedAfterFailure.Snapshot.Events.Count);
        Assert.NotNull(persistedAfterFailure.Envelopes);
        Assert.Equal(2, persistedAfterFailure.Envelopes!.Count);
        Assert.Empty(await _queue.DequeueAsync(EventBusQueues.HandlerRuns, QueueLane.Default, 10, TimeSpan.FromSeconds(30), CancellationToken.None));

        // Simulate restart from the failed Dispatching state: router2 recovers and dispatches the batch cleanly.
        var (_, router2, _, _, _, _) = CreateBus(bucketStore: sqliteBucketStore);
        router2.RegisterSubscription(sub);

        Assert.Equal(1, await router2.RestorePersistedBucketsAsync());
        var recoveredBatches = await router2.DrainDueBucketsAsync();
        var recoveredBatch = Assert.Single(recoveredBatches);
        Assert.Equal([e1.EventId.Value, e2.EventId.Value], recoveredBatch.Events.Select(static e => e.EventId).ToArray());

        // Now bucket is marked flushed and HandlerRuns received the batch once.
        Assert.Empty(await sqliteBucketStore.ListOpenAsync());
        var runLeases = await _queue.DequeueAsync(EventBusQueues.HandlerRuns, QueueLane.Default, 10, TimeSpan.FromSeconds(30), CancellationToken.None);
        var runLease = Assert.Single(runLeases);
        var payload = JsonSerializer.Deserialize<HandlerDispatchPayload>(runLease.PayloadJson, NoeJsonConventions.Options)!;
        Assert.Equal([e1.EventId, e2.EventId], payload.EventIds);
        await _queue.AckAsync(runLease, CancellationToken.None);
    }

    [Fact]
    public async Task Coalescing_UpdatedSubscription_UsesNewHandlerVersionAndTimingAndRetiresPreviousGeneration()
    {
        var (bus, router, _, _, _, _) = CreateBus();

        var h1 = new HandlerId("handler-v1");
        var v1 = new HandlerVersionId("ver-1");
        var h2 = new HandlerId("handler-v2");
        var v2 = new HandlerVersionId("ver-2");

        bus.RegisterSubscription(new EventSubscription(
            "sub-upgrade",
            h1,
            v1,
            _projectId,
            ["pr.edited"],
            Routing: EventRouting.React,
            CoalesceRule: new CoalesceRule("pr.upgrade", QuietWindow: TimeSpan.FromSeconds(20), MaxDelay: TimeSpan.FromSeconds(60), TerminalEventTypes: ["pr.merged"])));

        // Buffer e1 under generation 1 (v1, QuietWindow 20s).
        var e1 = CreateEnvelope("pr.edited", """{"prNumber":12,"headSha":"sha-12"}""");
        Assert.True((await bus.PublishAsync(e1)).Coalesced);

        // Update the SAME SubscriptionId to generation 2 (h2 / v2, QuietWindow 5s) (RMERGE-H12).
        bus.RegisterSubscription(new EventSubscription(
            "sub-upgrade",
            h2,
            v2,
            _projectId,
            ["pr.edited"],
            Routing: EventRouting.React,
            CoalesceRule: new CoalesceRule("pr.upgrade", QuietWindow: TimeSpan.FromSeconds(5), MaxDelay: TimeSpan.FromSeconds(30), TerminalEventTypes: ["pr.merged"])));

        _time.Advance(TimeSpan.FromSeconds(1));
        var e2 = CreateEnvelope("pr.edited", """{"prNumber":12,"headSha":"sha-12"}""");
        Assert.True((await bus.PublishAsync(e2)).Coalesced);

        // Advance 5s: v2's new 5s quiet window is due (v1's 20s quiet window is NOT due yet).
        _time.Advance(TimeSpan.FromSeconds(5));
        var flushLeases = await _queue.DequeueAsync(EventBusQueues.CoalesceFlushes, QueueLane.Housekeeping, 10, TimeSpan.FromSeconds(30), CancellationToken.None);
        var v2FlushLease = Assert.Single(flushLeases);

        var v2Batches = await router.HandleCoalesceFlushLeaseAsync(v2FlushLease);
        Assert.Single(v2Batches);

        var runLeases = await _queue.DequeueAsync(EventBusQueues.HandlerRuns, QueueLane.Default, 10, TimeSpan.FromSeconds(30), CancellationToken.None);
        var v2Run = Assert.Single(runLeases);
        var v2Payload = JsonSerializer.Deserialize<HandlerDispatchPayload>(v2Run.PayloadJson, NoeJsonConventions.Options)!;
        Assert.Equal(h2, v2Payload.HandlerId);
        Assert.Equal(v2, v2Payload.VersionId);
        Assert.Equal([e2.EventId], v2Payload.EventIds);
        await _queue.AckAsync(v2Run, CancellationToken.None);

        // Explicitly drain retired generation-1 bucket without losing e1.
        var retiredBatches = await router.DrainRetiredBucketsAsync("sub-upgrade");
        Assert.Single(retiredBatches);

        var retiredRuns = await _queue.DequeueAsync(EventBusQueues.HandlerRuns, QueueLane.Default, 10, TimeSpan.FromSeconds(30), CancellationToken.None);
        var v1Run = Assert.Single(retiredRuns);
        var v1Payload = JsonSerializer.Deserialize<HandlerDispatchPayload>(v1Run.PayloadJson, NoeJsonConventions.Options)!;
        Assert.Equal(h1, v1Payload.HandlerId);
        Assert.Equal(v1, v1Payload.VersionId);
        Assert.Equal([e1.EventId], v1Payload.EventIds);
        await _queue.AckAsync(v1Run, CancellationToken.None);
    }

    [Fact]
    public async Task WaitForRegistry_RejectsPrematureTimeoutAndResolvesLateEventAfterDeadlineAsTimedOut()
    {
        var (bus, _, waitRegistry, _, _, _) = CreateBus();

        var runId = new HandlerRunId("run-m5");
        var expiresAt = StartTime + TimeSpan.FromMinutes(3);
        var spec = new WaitForSpec(
            WaitKey: "wait-deadline",
            EventType: "checks.completed",
            Filters: [new EventFilter("/payload/prNumber", "55")],
            Timeout: TimeSpan.FromMinutes(3),
            ExpiresAt: expiresAt,
            StepKey: "wait-deadline");

        await waitRegistry.RegisterWaitAsync(runId, _projectId, spec);

        // 1. Premature timeout delivery before ExpiresAt MUST be rejected (RMERGE-M5).
        _time.Advance(TimeSpan.FromMinutes(1));
        Assert.Null(await waitRegistry.HandleTimeoutAsync(runId, spec.WaitKey));
        Assert.Equal(WaitSubscriptionStatus.Waiting, waitRegistry.GetRegistration(runId, spec.WaitKey)!.Status);

        // Premature lease delivery MUST Nack instead of Acking/dropping the wait.
        var prematurePayload = new WaitTimeoutPayload(
            WaitForRegistry.TimeoutLaneName,
            runId,
            _projectId,
            spec.WaitKey,
            spec.EventType,
            expiresAt,
            spec.StepKey);
        await _queue.EnqueueAsync(
            EventBusQueues.WaitTimeouts,
            new EnqueueRequest
            {
                PayloadJson = JsonSerializer.Serialize(prematurePayload, NoeJsonConventions.Options),
                Lane = QueueLane.Housekeeping,
                IdempotencyKey = "premature-test-lease",
            },
            CancellationToken.None);
        var prematureLease = Assert.Single(await _queue.DequeueAsync(
            EventBusQueues.WaitTimeouts, QueueLane.Housekeeping, 1, TimeSpan.FromSeconds(30), CancellationToken.None));
        Assert.Null(await waitRegistry.HandleTimeoutLeaseAsync(prematureLease));
        Assert.Equal(WaitSubscriptionStatus.Waiting, waitRegistry.GetRegistration(runId, spec.WaitKey)!.Status);

        // 2. Matching event arrives AT/AFTER ExpiresAt while timeout worker is delayed -> MUST resolve as TimedOut, NOT Matched (RMERGE-M5).
        _time.Advance(TimeSpan.FromMinutes(2)); // now == expiresAt
        var lateEvent = CreateEnvelope("checks.completed", """{"prNumber":55,"conclusion":"success"}""");
        await bus.PublishAsync(lateEvent);

        var registration = waitRegistry.GetRegistration(runId, spec.WaitKey)!;
        Assert.Equal(WaitSubscriptionStatus.TimedOut, registration.Status);
        Assert.Null(registration.MatchedEventId);

        var resumeLeases = await _queue.DequeueAsync(EventBusQueues.WaitResumes, QueueLane.Control, 10, TimeSpan.FromSeconds(30), CancellationToken.None);
        var resumeLease = Assert.Single(resumeLeases);
        var resumePayload = JsonSerializer.Deserialize<WaitResumePayload>(resumeLease.PayloadJson, NoeJsonConventions.Options)!;
        Assert.True(resumePayload.TimedOut);
        Assert.Null(resumePayload.MatchedEvent);
        Assert.Null(resumePayload.MatchedEventId);
        await _queue.AckAsync(resumeLease, CancellationToken.None);

        // Delayed timeout worker firing later is a clean no-op.
        Assert.Null(await waitRegistry.HandleTimeoutAsync(runId, spec.WaitKey));
    }

    [Fact]
    public async Task RestartRecovery_RestoredCoalescedBatchPreservesOriginalEnvelopeContext()
    {
        var sqliteBucketStore = new SqliteCoalescingBucketStore(_writeExecutor, _time);

        var rule = new CoalesceRule(
            EventFamily: "pr.context",
            QuietWindow: TimeSpan.FromSeconds(10),
            MaxDelay: TimeSpan.FromSeconds(30),
            TerminalEventTypes: ["pr.merged"]);

        var sub = new EventSubscription(
            "sub-m7",
            new HandlerId("handler-m7"),
            new HandlerVersionId("ver-m7"),
            _projectId,
            ["pr.edited"],
            Routing: EventRouting.React,
            CoalesceRule: rule);

        var (bus1, _, _, _, _, _) = CreateBus(bucketStore: sqliteBucketStore);
        bus1.RegisterSubscription(sub);

        var customWorkspace = new WorkspaceId("ws-original-99");
        var t0 = StartTime;
        var e1 = new NoeEventEnvelope(
            EventId: EventId.New(),
            EventType: "pr.edited",
            ProjectId: _projectId,
            WorkspaceId: customWorkspace,
            Source: "github-webhook-app",
            OccurredAt: t0,
            CorrelationId: "corr-orig-001",
            CausationId: "cause-orig-001",
            PayloadJson: """{"prNumber":77,"headSha":"sha-m7","seq":1}""",
            Routing: EventRouting.React,
            OriginEffectId: null,
            CausationDepth: 3,
            IsTerminal: false);

        await bus1.PublishAsync(e1);

        _time.Advance(TimeSpan.FromSeconds(6));
        var t1 = _time.GetUtcNow();
        var e2 = new NoeEventEnvelope(
            EventId: EventId.New(),
            EventType: "pr.edited",
            ProjectId: _projectId,
            WorkspaceId: customWorkspace,
            Source: "github-webhook-app",
            OccurredAt: t1,
            CorrelationId: "corr-orig-002",
            CausationId: "cause-orig-002",
            PayloadJson: """{"prNumber":77,"headSha":"sha-m7","seq":2}""",
            Routing: EventRouting.React,
            OriginEffectId: null,
            CausationDepth: 4,
            IsTerminal: false);

        await bus1.PublishAsync(e2);

        // Simulate restart with a brand new EventRouter & NoeEventBus backed by SQLite (RMERGE-M7).
        var (_, router2, _, _, _, _) = CreateBus(bucketStore: sqliteBucketStore);
        router2.RegisterSubscription(sub);

        Assert.Equal(1, await router2.RestorePersistedBucketsAsync());

        _time.Advance(TimeSpan.FromSeconds(10));
        var flushed = await router2.DrainDueBucketsAsync();
        Assert.Single(flushed);

        var runLeases = await _queue.DequeueAsync(EventBusQueues.HandlerRuns, QueueLane.Default, 10, TimeSpan.FromSeconds(30), CancellationToken.None);
        var runLease = Assert.Single(runLeases);
        var payload = JsonSerializer.Deserialize<HandlerDispatchPayload>(runLease.PayloadJson, NoeJsonConventions.Options)!;
        Assert.Equal(2, payload.Events.Count);

        var restored1 = payload.Events[0];
        var restored2 = payload.Events[1];

        Assert.Equal(e1.EventId, restored1.EventId);
        Assert.Equal(customWorkspace, restored1.WorkspaceId);
        Assert.NotEqual(new WorkspaceId("restored"), restored1.WorkspaceId);
        Assert.Equal("github-webhook-app", restored1.Source);
        Assert.Equal(t0, restored1.OccurredAt);
        Assert.Equal("corr-orig-001", restored1.CorrelationId);
        Assert.Equal("cause-orig-001", restored1.CausationId);
        Assert.Equal(3, restored1.CausationDepth);
        Assert.Equal(_projectId, restored1.ProjectId);
        Assert.Equal(e1.PayloadJson, restored1.PayloadJson);

        Assert.Equal(e2.EventId, restored2.EventId);
        Assert.Equal(customWorkspace, restored2.WorkspaceId);
        Assert.Equal(t1, restored2.OccurredAt);
        Assert.Equal("corr-orig-002", restored2.CorrelationId);
        Assert.Equal("cause-orig-002", restored2.CausationId);
        Assert.Equal(4, restored2.CausationDepth);
        Assert.Equal(e2.PayloadJson, restored2.PayloadJson);
        await _queue.AckAsync(runLease, CancellationToken.None);
    }

    private (
        NoeEventBus Bus,
        EventRouter Router,
        WaitForRegistry WaitRegistry,
        ICoalescingBucketStore BucketStore,
        IRoutingDecisionStore DecisionStore,
        IBotContextBuffer ContextBuffer)
        CreateBus(
            IEventStream? eventStream = null,
            ICoalescingBucketStore? bucketStore = null,
            IRoutingDecisionStore? decisionStore = null,
            IWaitSubscriptionStore? waitStore = null,
            INoeQueue? queueOverride = null)
    {
        var activeQueue = queueOverride ?? _queue;
        var resolvedBucketStore = bucketStore ?? new InMemoryCoalescingBucketStore();
        var resolvedDecisionStore = decisionStore ?? new InMemoryRoutingDecisionStore();
        var contextBuffer = new InMemoryBotContextBuffer();
        var suppressor = new SelfFeedbackSuppressor(timeProvider: _time);
        var filterEngine = new JsonPointerFilterEngine();
        var breaker = new HandlerCircuitBreaker(timeProvider: _time);

        var router = new EventRouter(
            activeQueue,
            suppressor,
            filterEngine,
            breaker,
            resolvedBucketStore,
            resolvedDecisionStore,
            contextBuffer,
            _time);

        var waitRegistry = new WaitForRegistry(activeQueue, _time, waitStore);
        var bus = new NoeEventBus(activeQueue, router, waitRegistry, eventStream, _time);
        return (bus, router, waitRegistry, resolvedBucketStore, resolvedDecisionStore, contextBuffer);
    }

    private sealed class FailNextHandlerRunEnqueueQueue(INoeQueue inner) : INoeQueue
    {
        public bool FailNextHandlerRunEnqueue { get; set; }

        public ValueTask<EnqueueResult> EnqueueAsync(QueueName queue, EnqueueRequest request, CancellationToken ct)
        {
            if (FailNextHandlerRunEnqueue && queue == EventBusQueues.HandlerRuns)
            {
                FailNextHandlerRunEnqueue = false;
                throw new IOException("Simulated handler_runs enqueue failure.");
            }

            return inner.EnqueueAsync(queue, request, ct);
        }

        public ValueTask<IReadOnlyList<EnqueueResult>> EnqueueBatchAsync(QueueName queue, IReadOnlyList<EnqueueRequest> batch, CancellationToken ct) =>
            inner.EnqueueBatchAsync(queue, batch, ct);

        public void Enqueue(IWriteUnit unit, QueueName queue, EnqueueRequest request) =>
            inner.Enqueue(unit, queue, request);

        public ValueTask<IReadOnlyList<QueueLease>> DequeueAsync(QueueName queue, QueueLane lane, int max, TimeSpan visibility, CancellationToken ct) =>
            inner.DequeueAsync(queue, lane, max, visibility, ct);

        public IAsyncEnumerable<QueueLease> ConsumeAsync(QueueName queue, QueueLane lane, ConsumeOptions options, CancellationToken ct) =>
            inner.ConsumeAsync(queue, lane, options, ct);

        public ValueTask<bool> AckAsync(QueueLease lease, CancellationToken ct) =>
            inner.AckAsync(lease, ct);

        public ValueTask<NackOutcome> NackAsync(QueueLease lease, QueueFailure failure, CancellationToken ct) =>
            inner.NackAsync(lease, failure, ct);

        public ValueTask<bool> ExtendAsync(QueueLease lease, TimeSpan visibility, CancellationToken ct) =>
            inner.ExtendAsync(lease, visibility, ct);

        public ValueTask<bool> CancelByKeyAsync(QueueName queue, string idempotencyKey, CancellationToken ct) =>
            inner.CancelByKeyAsync(queue, idempotencyKey, ct);
    }

    private NoeEventEnvelope CreateEnvelope(
        string eventType,
        string payloadJson,
        string source = "github-webhook",
        EventRouting routing = EventRouting.React,
        EffectId? originEffectId = null,
        int causationDepth = 0,
        bool isTerminal = false) =>
        new(
            EventId: EventId.New(),
            EventType: eventType,
            ProjectId: _projectId,
            WorkspaceId: _workspaceId,
            Source: source,
            OccurredAt: _time.GetUtcNow(),
            CorrelationId: $"corr-{Guid.NewGuid():N}",
            CausationId: null,
            PayloadJson: payloadJson,
            Routing: routing,
            OriginEffectId: originEffectId,
            CausationDepth: causationDepth,
            IsTerminal: isTerminal);

    private static async Task InitializeEventBusTablesAsync(SqliteConnection connection)
    {
        await using var cmd = connection.CreateCommand();
        cmd.CommandText = """
            CREATE TABLE IF NOT EXISTS coalescing_buckets (
              bucket_key      TEXT    NOT NULL PRIMARY KEY,
              project_id      TEXT    NOT NULL,
              pr_number       INTEGER,
              head_sha        TEXT,
              event_family    TEXT    NOT NULL,
              event_count     INTEGER NOT NULL,
              event_ids_json  TEXT    NOT NULL,
              state           TEXT    NOT NULL,
              first_at_ms     INTEGER NOT NULL,
              last_at_ms      INTEGER NOT NULL,
              max_flush_at_ms INTEGER NOT NULL,
              flushed_at_ms   INTEGER,
              flush_reason    TEXT
            );

            CREATE TABLE IF NOT EXISTS routing_decisions (
              decision_id           TEXT    NOT NULL PRIMARY KEY,
              event_id              TEXT    NOT NULL,
              event_type            TEXT    NOT NULL,
              project_id            TEXT    NOT NULL,
              decision              TEXT    NOT NULL,
              matched_handlers_json TEXT    NOT NULL,
              coalesce_bucket_key   TEXT,
              coalesced             INTEGER NOT NULL,
              loop_suppressed       INTEGER NOT NULL,
              suppression_reason    TEXT,
              causation_depth       INTEGER NOT NULL,
              origin_effect_id      TEXT,
              authority_term        INTEGER NOT NULL,
              decided_at_ms         INTEGER NOT NULL
            );
            """;
        await cmd.ExecuteNonQueryAsync();
    }

    private sealed class LocalSqliteWriteExecutor(SqliteConnection connection, ICommitNotifier notifier)
        : ISqliteWriteExecutor, IDisposable
    {
        private readonly SemaphoreSlim _gate = new(1, 1);
        private long _commitSeq;

        public async ValueTask<T> ExecuteAsync<T>(
            Func<IWriteUnit, CancellationToken, ValueTask<T>> operation,
            CancellationToken ct = default)
        {
            await _gate.WaitAsync(ct);
            try
            {
                await using var tx = await connection.BeginTransactionAsync(ct);
                var unit = new LocalWriteUnit(connection, tx);
                var result = await operation(unit, ct);
                await tx.CommitAsync(ct);

                var seq = Interlocked.Increment(ref _commitSeq);
                if (unit.Topics.Count > 0)
                {
                    notifier.Publish(unit.Topics.ToArray(), Math.Max(seq, unit.PostCommitCommitSeq));
                }

                return result;
            }
            finally
            {
                _gate.Release();
            }
        }

        public void Dispose() => _gate.Dispose();

        private sealed class LocalWriteUnit(DbConnection connection, DbTransaction transaction) : IWriteUnit
        {
            public DbConnection Connection { get; } = connection;
            public DbTransaction Transaction { get; } = transaction;
            public long PostCommitCommitSeq { get; set; }
            public HashSet<TopicKey> Topics { get; } = [];
            public void RegisterPostCommitTopic(TopicKey topic) => Topics.Add(topic);
        }
    }
}
