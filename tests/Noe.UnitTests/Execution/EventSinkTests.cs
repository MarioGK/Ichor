using System.Collections.Concurrent;
using System.Diagnostics;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Ui;
using Noe.Contracts.Agents;
using Noe.Contracts.Providers;
using Noe.Contracts.Queues;
using Noe.Data.Writers;
using Noe.Execution.Admission;
using Noe.Execution.Events;
using Noe.Primitives;
using Noe.Queues.Engine;
using NSubstitute;

namespace Noe.UnitTests.Execution;

public sealed class EventSinkTests
{
    private static readonly DateTimeOffset T0 = new(2026, 12, 18, 12, 0, 0, TimeSpan.Zero);
    private static readonly ProviderInstanceId Instance = new("claude-main");
    private static readonly ProviderGeneration Generation = ProviderGeneration.ClaudeCode("2.1.0");

    // -------------------------------------------------------------------------
    // ExecutionEventSink: ownership fencing and sequence de-duplication
    // -------------------------------------------------------------------------

    [Fact]
    public async Task StaleOwnerEpoch_ProviderEventRejected_WithoutSideEffects()
    {
        var h = new SinkHarness();
        var threadId = ThreadId.New();
        var runId = RunId.New();
        var session = h.Session(threadId, new OwnerEpoch(2));

        // Event stamped with an older epoch than its session.
        var mismatched = Text(session, runId, 0, "hello\n\n") with { OwnerEpoch = new OwnerEpoch(1) };
        var rejected = await h.Sink.IngestAsync(session, mismatched, CancellationToken.None);
        Assert.False(rejected.IsSuccess);
        Assert.Equal(NoeErrorCode.StaleEpoch, rejected.Error!.Code);

        // Ownership moved to epoch 3: the epoch-2 session is fenced even for self-consistent events.
        h.Epochs.Advance(threadId, new OwnerEpoch(3));
        var fenced = await h.Sink.IngestAsync(session, Text(session, runId, 1, "late\n\n"), CancellationToken.None);
        Assert.False(fenced.IsSuccess);
        Assert.Equal(NoeErrorCode.StaleEpoch, fenced.Error!.Code);

        Assert.Equal(0, h.Journal.Writes);
        Assert.Empty(h.Stream.Appends);
        Assert.Equal(0, h.Attempts.Count);
        Assert.Equal(2, h.Sink.Counters.StaleEpochRejected);

        // The current owner's session is accepted.
        var current = h.Session(threadId, new OwnerEpoch(3));
        var accepted = await h.Sink.IngestAsync(current, Text(current, runId, 0, "fresh\n\n"), CancellationToken.None);
        Assert.True(accepted.IsSuccess);
        Assert.Equal(1, h.Journal.Writes);
    }

    [Fact]
    public async Task NonMonotonicOrDuplicateSequence_IsRejectedCleanly_AndNewAttemptOpensFreshWindow()
    {
        var h = new SinkHarness();
        var session = h.Session(ThreadId.New(), new OwnerEpoch(1));
        h.Focus.Focused.Add(session.ThreadId);
        var runId = RunId.New();

        var first = await h.Sink.IngestAsync(session, Text(session, runId, 1, "a"), CancellationToken.None);
        var duplicate = await h.Sink.IngestAsync(session, Text(session, runId, 1, "a"), CancellationToken.None);
        var older = await h.Sink.IngestAsync(session, Text(session, runId, 0, "z"), CancellationToken.None);
        var gap = await h.Sink.IngestAsync(session, Text(session, runId, 5, "b"), CancellationToken.None);

        Assert.True(first.IsSuccess);
        Assert.True(gap.IsSuccess);
        Assert.True(gap.Value > first.Value);
        Assert.Equal(NoeErrorCode.Conflict, duplicate.Error!.Code);
        Assert.Equal(NoeErrorCode.Conflict, older.Error!.Code);
        Assert.Equal(2, h.Sink.Counters.DuplicatesRejected);
        Assert.Equal(2, h.Sink.Counters.Ingested);
        // Only the two accepted deltas reached the stream; the rejected ones had no side effects.
        Assert.Equal(["a", "b"], h.Stream.Payloads(ExecutionStreamKinds.TokenDelta).Select(p => p.GetProperty("text").GetString()));

        // A retry is recorded as a new attempt: adapters restart sequences, so the window resets.
        var latest = await h.Attempts.GetLatestAsync(runId, CancellationToken.None);
        Assert.NotNull(latest);
        await h.Sink.RecordAttemptAsync(latest.Attempt with { Status = RunStatus.Failed, EndedAt = T0, EndReason = RunAttemptEndReason.Failed }, CancellationToken.None);
        var retry = NewAttempt(runId, session, attemptNumber: 2, RunStatus.Queued);
        await h.Sink.RecordAttemptAsync(retry, CancellationToken.None);

        var restarted = await h.Sink.IngestAsync(session, Text(session, runId, 0, "c"), CancellationToken.None);
        Assert.True(restarted.IsSuccess);
        var running = await h.Attempts.GetAsync(retry.AttemptId, CancellationToken.None);
        Assert.Equal(RunStatus.Running, running!.Attempt.Status);
    }

    // -------------------------------------------------------------------------
    // ExecutionEventSink: block-boundary journaling (§5.9)
    // -------------------------------------------------------------------------

    [Fact]
    public async Task HundredTinyTextDeltas_ProduceNoJournalWrites_UntilBlankLineBoundary()
    {
        var h = new SinkHarness();
        var session = h.Session(ThreadId.New(), new OwnerEpoch(1));
        var runId = RunId.New();

        for (int i = 0; i < 100; i++)
            Assert.True((await h.Sink.IngestAsync(session, Text(session, runId, i, "x"), CancellationToken.None)).IsSuccess);
        Assert.Equal(0, h.Journal.Writes);

        await h.Sink.IngestAsync(session, Text(session, runId, 100, "\n\nnext"), CancellationToken.None);

        Assert.Equal(1, h.Journal.Writes);
        var frame = Assert.Single(h.Journal.Frames);
        Assert.Equal(JournalFrameKind.TextBlock, frame.Kind);
        using var body = JsonDocument.Parse(frame.BodyJson);
        Assert.Equal(new string('x', 100) + "\n\n", body.RootElement.GetProperty("text").GetString());
        Assert.True(body.RootElement.GetProperty("final").GetBoolean());

        var final = Assert.Single(h.Stream.Payloads(ExecutionStreamKinds.BlockFinal));
        Assert.Equal(new string('x', 100) + "\n\n", final.GetProperty("text").GetString());
    }

    [Fact]
    public async Task LongBlock_IsJournaledAtMostEveryFiveSeconds_AndJournalIsLossless()
    {
        var h = new SinkHarness();
        var session = h.Session(ThreadId.New(), new OwnerEpoch(1));
        var runId = RunId.New();
        var sent = new StringBuilder();
        long seq = 0;

        async Task Send(string text)
        {
            sent.Append(text);
            Assert.True((await h.Sink.IngestAsync(session, Text(session, runId, seq++, text), CancellationToken.None)).IsSuccess);
        }

        for (int i = 0; i < 100; i++)
            await Send("tok ");
        h.Time.Advance(TimeSpan.FromSeconds(4.9));
        await Send("more ");
        Assert.Equal(0, h.Journal.Writes);
        Assert.Equal(0, await h.Sink.FlushDueAsync());

        // 5 s after the first un-journaled delta: the background flush writes one partial frame with no new event.
        h.Time.Advance(TimeSpan.FromMilliseconds(100));
        Assert.Equal(1, await h.Sink.FlushDueAsync());
        Assert.Equal(1, h.Journal.Writes);
        Assert.False(BodyOf(h.Journal.Frames[0]).GetProperty("final").GetBoolean());

        // The next 5 s window is flushed on ingest when the aged block receives another delta.
        await Send("again ");
        h.Time.Advance(TimeSpan.FromSeconds(5));
        await Send("tail");
        Assert.Equal(2, h.Journal.Writes);

        // Turn end closes the block (continuation frame) and journals the turn frame in the same grouped write.
        await h.Sink.IngestAsync(session, Completed(session, runId, seq++), CancellationToken.None);
        Assert.Equal(3, h.Journal.Writes);
        Assert.Equal([JournalFrameKind.TextBlock, JournalFrameKind.TurnCompleted], h.Journal.Batches[^1].Select(f => f.Kind));

        string journaled = string.Concat(h.Journal.Frames
            .Where(f => f.Kind == JournalFrameKind.TextBlock)
            .Select(f => BodyOf(f).GetProperty("text").GetString()));
        Assert.Equal(sent.ToString(), journaled);
        // block.final carries the whole block even though parts were journaled early.
        Assert.Equal(sent.ToString(), Assert.Single(h.Stream.Payloads(ExecutionStreamKinds.BlockFinal)).GetProperty("text").GetString());
    }

    [Fact]
    public async Task TurnCompleted_FlushesTinyDeltas_InOneGroupedWrite()
    {
        var h = new SinkHarness();
        var session = h.Session(ThreadId.New(), new OwnerEpoch(1));
        var runId = RunId.New();

        for (int i = 0; i < 100; i++)
            await h.Sink.IngestAsync(session, Text(session, runId, i, "y"), CancellationToken.None);
        Assert.Equal(0, h.Journal.Writes);

        await h.Sink.IngestAsync(session, Completed(session, runId, 100), CancellationToken.None);

        Assert.Equal(1, h.Journal.Writes);
        Assert.Equal([JournalFrameKind.TextBlock, JournalFrameKind.TurnCompleted], h.Journal.Frames.Select(f => f.Kind));
        Assert.Equal(new string('y', 100), BodyOf(h.Journal.Frames[0]).GetProperty("text").GetString());
    }

    [Fact]
    public async Task FencedCodeBlocks_Headings_AndToolCalls_AreBlockBoundaries()
    {
        var h = new SinkHarness();
        var session = h.Session(ThreadId.New(), new OwnerEpoch(1));
        var runId = RunId.New();
        long seq = 0;

        // A blank line inside an open fence is not a boundary.
        await h.Sink.IngestAsync(session, Text(session, runId, seq++, "```cs\nvar a = 1;\n\nvar b = 2;\n"), CancellationToken.None);
        Assert.Equal(0, h.Journal.Writes);
        await h.Sink.IngestAsync(session, Text(session, runId, seq++, "```\n"), CancellationToken.None);
        Assert.Equal(1, h.Journal.Writes);
        Assert.Equal("```cs\nvar a = 1;\n\nvar b = 2;\n```\n", BodyOf(h.Journal.Frames[^1]).GetProperty("text").GetString());

        // A heading line closes the paragraph before it and is a block of its own.
        await h.Sink.IngestAsync(session, Text(session, runId, seq++, "intro line\n## Plan\n"), CancellationToken.None);
        Assert.Equal(2, h.Journal.Writes);
        Assert.Equal(["intro line\n", "## Plan\n"], h.Journal.Batches[^1].Select(f => BodyOf(f).GetProperty("text").GetString()));

        // A tool call closes the open paragraph, then journals the tool frame.
        await h.Sink.IngestAsync(session, Text(session, runId, seq++, "running tests"), CancellationToken.None);
        await h.Sink.IngestAsync(session, ToolStarted(session, runId, seq++, "call-1"), CancellationToken.None);
        Assert.Equal(3, h.Journal.Writes);
        Assert.Equal([JournalFrameKind.TextBlock, JournalFrameKind.ToolCallStarted], h.Journal.Batches[^1].Select(f => f.Kind));
        Assert.Equal(4, h.Stream.Payloads(ExecutionStreamKinds.BlockFinal).Count);
    }

    // -------------------------------------------------------------------------
    // ExecutionEventSink: demand-driven stream publishing (§5.8, §18.6)
    // -------------------------------------------------------------------------

    [Fact]
    public async Task UnfocusedThread_EmitsZeroTokenDeltas_OnlyThrottledStatus_AndAlwaysStructuralEvents()
    {
        var h = new SinkHarness();
        var threadId = ThreadId.New();
        var session = h.Session(threadId, new OwnerEpoch(1));
        var runId = RunId.New();
        long seq = 0;

        for (int i = 0; i < 100; i++)
        {
            await h.Sink.IngestAsync(session, Text(session, runId, seq++, "w"), CancellationToken.None);
            h.Time.Advance(TimeSpan.FromMilliseconds(10));
        }

        Assert.Empty(h.Stream.Payloads(ExecutionStreamKinds.TokenDelta));
        // 100 deltas over 1 s at the default 500 ms cadence: status at t=0 ms and t=500 ms only.
        Assert.Equal(2, h.Stream.Payloads(ExecutionStreamKinds.Status).Count);
        Assert.Equal(100, h.Sink.Counters.TokenDeltasSuppressed);

        await h.Sink.IngestAsync(session, ToolStarted(session, runId, seq++, "call-1"), CancellationToken.None);
        await h.Sink.IngestAsync(session, ToolCompleted(session, runId, seq++, "call-1"), CancellationToken.None);
        await h.Sink.IngestAsync(session, Compaction(session, runId, seq++), CancellationToken.None);
        await h.Sink.IngestAsync(session, Subagent(session, runId, seq++, "qa"), CancellationToken.None);
        await h.Sink.IngestAsync(session, Completed(session, runId, seq++), CancellationToken.None);

        var kinds = h.Stream.Appends.Select(a => a.Kind).ToHashSet();
        Assert.Contains(ExecutionStreamKinds.BlockFinal, kinds);
        Assert.Contains(ExecutionStreamKinds.ToolStarted, kinds);
        Assert.Contains(ExecutionStreamKinds.ToolCompleted, kinds);
        Assert.Contains(ExecutionStreamKinds.CompactionTriggered, kinds);
        Assert.Contains(ExecutionStreamKinds.SubagentSpawned, kinds);
        Assert.Contains(ExecutionStreamKinds.TurnCompleted, kinds);
        Assert.All(h.Stream.Appends, a => Assert.Equal($"thread:{threadId.Value}", a.Topic.Value));
        Assert.All(h.Stream.Appends, a => Assert.Equal(threadId, a.ThreadId));
    }

    [Fact]
    public async Task FocusedThread_EmitsTokenDeltas_AndFailuresAlwaysPublished()
    {
        var h = new SinkHarness();
        var threadId = ThreadId.New();
        h.Focus.Focused.Add(threadId);
        var workspace = new WorkspaceId("ws-1");
        var project = new ProjectId("proj-1");
        h.Scopes.Register(threadId, new ThreadStreamScope(workspace, project));
        var session = h.Session(threadId, new OwnerEpoch(1));
        var runId = RunId.New();

        for (int i = 0; i < 10; i++)
            await h.Sink.IngestAsync(session, Reasoning(session, runId, i, $"r{i}"), CancellationToken.None);
        await h.Sink.IngestAsync(session, Failed(session, runId, 10, ProviderFailureKind.RateLimited, "429 from upstream", retryable: true), CancellationToken.None);

        var deltas = h.Stream.Payloads(ExecutionStreamKinds.TokenDelta);
        Assert.Equal(10, deltas.Count);
        Assert.All(deltas, d => Assert.Equal("reasoning", d.GetProperty("channel").GetString()));
        Assert.Empty(h.Stream.Payloads(ExecutionStreamKinds.Status));
        Assert.Single(h.Stream.Payloads(ExecutionStreamKinds.TurnFailed));
        Assert.All(h.Stream.Appends, a => Assert.Equal(workspace, a.WorkspaceId));
        Assert.All(h.Stream.Appends, a => Assert.Equal(project, a.ProjectId));
    }

    [Fact]
    public async Task RunAttemptLifecycle_QueuedRunningCompleted_AndFailedWithFaultKind()
    {
        var h = new SinkHarness();
        var session = h.Session(ThreadId.New(), new OwnerEpoch(1));
        var runId = RunId.New();
        var queued = NewAttempt(runId, session, attemptNumber: 1, RunStatus.Queued);
        await h.Sink.RecordAttemptAsync(queued, CancellationToken.None);

        h.Time.Advance(TimeSpan.FromSeconds(1));
        await h.Sink.IngestAsync(session, Text(session, runId, 0, "hi"), CancellationToken.None);
        Assert.Equal(RunStatus.Running, (await h.Attempts.GetAsync(queued.AttemptId, CancellationToken.None))!.Attempt.Status);

        var usage = new TokenUsage(Input: 100, Output: 40, CacheRead: 300, CacheWrite: 0, Reasoning: 5, CostUsd: 0.012m);
        await h.Sink.IngestAsync(session, Usage(session, runId, 1, usage with { Output = 10 }), CancellationToken.None);
        await h.Sink.IngestAsync(session, ToolStarted(session, runId, 2, "c1"), CancellationToken.None);
        h.Time.Advance(TimeSpan.FromSeconds(2));
        await h.Sink.IngestAsync(session, Completed(session, runId, 3, usage), CancellationToken.None);

        var done = (await h.Attempts.GetAsync(queued.AttemptId, CancellationToken.None))!;
        Assert.Equal(RunStatus.Completed, done.Attempt.Status);
        Assert.Equal(RunAttemptEndReason.Completed, done.Attempt.EndReason);
        Assert.Equal(T0 + TimeSpan.FromSeconds(3), done.Attempt.EndedAt);
        Assert.Equal(usage, done.Attempt.Usage);
        Assert.Equal(1, done.ToolCallCount);

        var fact = Assert.Single(await h.Facts.QueryAsync(RunFactQuery.All, CancellationToken.None));
        Assert.Equal(2000, fact.Fact.DurationMs);
        Assert.Equal(RunStatus.Completed, fact.Fact.Status);
        Assert.Equal(HarnessParity.ClaudeCode, fact.Fact.Parity);

        // A failed run without a prior Queued record gets attempt #1 and an environment fault.
        var failedRun = RunId.New();
        await h.Sink.IngestAsync(session, Failed(session, failedRun, 0, ProviderFailureKind.Transport, "socket reset", retryable: true), CancellationToken.None);
        var failed = (await h.Attempts.GetLatestAsync(failedRun, CancellationToken.None))!;
        Assert.Equal(1, failed.Attempt.AttemptNumber);
        Assert.Equal(RunStatus.Failed, failed.Attempt.Status);
        Assert.Equal(FaultKind.Environment, failed.Fault);
        Assert.Equal(ProviderFailureKind.Transport, failed.FailureKind);
    }

    // -------------------------------------------------------------------------
    // FourLaneOutbox
    // -------------------------------------------------------------------------

    [Fact]
    public async Task FourLaneOutbox_RoutesToFourLanes_WithPerThreadOrderingKeys_AndProcessStamp()
    {
        var o = new OutboxHarness();
        var threadId = ThreadId.New();
        var runId = RunId.New();

        Assert.Equal(FourLaneOutboxOptions.UnlimitedTurns, o.Outbox.Options.Turns.HardCap);
        Assert.Equal(1, o.Outbox.Options.Turns.ReservedForeground);

        foreach (var lane in FourLaneOutbox.Lanes)
        {
            var receipt = await o.Outbox.EnqueueAsync(o.Request(lane, threadId, new OwnerEpoch(4), runId, foreground: lane == QueueLane.Turns), CancellationToken.None);
            Assert.True(receipt.IsSuccess);
            Assert.Equal($"thread:{threadId.Value}:{OutboxEnvelope.LaneName(lane)}", receipt.Value.OrderingKey);
            Assert.Equal(FourLaneOutbox.DefaultIdempotencyKey(receipt.Value.EffectId), receipt.Value.IdempotencyKey);
        }

        var items = o.Queue.Snapshot();
        Assert.Equal(4, items.Count);
        Assert.All(items, i => Assert.Equal(FourLaneOutbox.QueueName, i.Queue));
        Assert.Equal(FourLaneOutbox.Lanes, items.Select(i => i.Lane));
        Assert.All(items, i => Assert.StartsWith($"thread:{threadId.Value}:", i.Request.OrderingKey, StringComparison.Ordinal));
        foreach (var item in items)
        {
            Assert.True(OutboxEnvelope.TryParse(item.Request.PayloadJson, out var envelope));
            Assert.Equal(o.Incarnation.Id, envelope.ProcessIncarnation);
            Assert.Equal(threadId, envelope.ThreadId);
            Assert.Equal(new OwnerEpoch(4), envelope.OwnerEpoch);
            Assert.Equal(runId, envelope.RunId);
            Assert.Equal(item.Lane, envelope.Lane);
        }
        Assert.Equal(10, items.Single(i => i.Lane == QueueLane.Turns).Request.Priority);

        // Not a lane of the effects outbox, unknown effect type, stale epoch: all refused at enqueue.
        Assert.Equal(NoeErrorCode.ValidationFailed, (await o.Outbox.EnqueueAsync(o.Request(QueueLane.Default, threadId, new OwnerEpoch(4)), CancellationToken.None)).Error!.Code);
        Assert.Equal(NoeErrorCode.ValidationFailed, (await o.Outbox.EnqueueAsync(o.Request(QueueLane.Control, threadId, new OwnerEpoch(4)) with { EffectType = "nope" }, CancellationToken.None)).Error!.Code);
        Assert.Equal(NoeErrorCode.StaleEpoch, (await o.Outbox.EnqueueAsync(o.Request(QueueLane.Control, threadId, new OwnerEpoch(3)), CancellationToken.None)).Error!.Code);
    }

    [Fact]
    public async Task ControlLane_IsIndependentOf_SaturatedHousekeeping_ForTheSameThread()
    {
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var housekeepingActive = 0;
        var o = new OutboxHarness(housekeeping: async (_, ct) =>
        {
            Interlocked.Increment(ref housekeepingActive);
            try
            {
                await release.Task.WaitAsync(ct);
                return OutboxEffectResult.Success;
            }
            finally
            {
                Interlocked.Decrement(ref housekeepingActive);
            }
        });

        using var stop = new CancellationTokenSource();
        var workers = new[] { QueueLane.Control, QueueLane.Housekeeping }.Select(lane => o.Outbox.CreateWorker(lane).RunAsync(stop.Token)).ToArray();
        try
        {
            var busyThread = ThreadId.New();
            for (int i = 0; i < 6; i++)
                await o.Outbox.EnqueueAsync(o.Request(QueueLane.Housekeeping, busyThread, OwnerEpoch.New()), CancellationToken.None);
            for (int i = 0; i < 12; i++)
                await o.Outbox.EnqueueAsync(o.Request(QueueLane.Housekeeping, ThreadId.New(), OwnerEpoch.New()), CancellationToken.None);

            // Housekeeping saturates at its hard cap of 8.
            await WaitUntilAsync(() => Volatile.Read(ref housekeepingActive) == 8, "housekeeping saturated");
            Assert.Equal(8, o.Outbox.GetLaneSnapshot(QueueLane.Housekeeping).ActiveBackground);

            // A control effect for the very thread whose housekeeping backlog is stuck still dispatches immediately.
            await o.Outbox.EnqueueAsync(o.Request(QueueLane.Control, busyThread, OwnerEpoch.New()), CancellationToken.None);
            await WaitUntilAsync(() => o.Outbox.GetLaneSnapshot(QueueLane.Control).Acked == 1, "control acked while housekeeping saturated");
            Assert.Equal(8, Volatile.Read(ref housekeepingActive));

            release.SetResult();
            await WaitUntilAsync(() => o.Outbox.GetLaneSnapshot(QueueLane.Housekeeping).Acked == 18, "housekeeping drained");
            Assert.Single(o.Handler(QueueLane.Control).Dispatched);
        }
        finally
        {
            await stop.CancelAsync();
            await Task.WhenAll(workers).WaitAsync(TimeSpan.FromSeconds(10));
        }
    }

    [Fact]
    public async Task TurnsLane_ReservesLastPermitForForegroundTurns()
    {
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var options = new FourLaneOutboxOptions { Turns = new OutboxLaneLimits(1, 2, TimeSpan.FromSeconds(10), ReservedForeground: 1) };
        var o = new OutboxHarness(options, turns: async (ctx, ct) =>
        {
            if (!ctx.Foreground)
                await release.Task.WaitAsync(ct);
            return OutboxEffectResult.Success;
        });

        await o.Outbox.EnqueueAsync(o.Request(QueueLane.Turns, ThreadId.New(), OwnerEpoch.New()), CancellationToken.None);
        await o.Outbox.EnqueueAsync(o.Request(QueueLane.Turns, ThreadId.New(), OwnerEpoch.New()), CancellationToken.None);
        var background = await o.Queue.DequeueAsync(FourLaneOutbox.QueueName, QueueLane.Turns, 2, TimeSpan.FromSeconds(30), CancellationToken.None);
        var bg1 = o.Outbox.ProcessLeaseAsync(background[0], CancellationToken.None).AsTask();
        var bg2 = o.Outbox.ProcessLeaseAsync(background[1], CancellationToken.None).AsTask();
        await WaitUntilAsync(() => o.Outbox.GetLaneSnapshot(QueueLane.Turns) is { ActiveBackground: 1, WaitingForPermit: 1 }, "one background turn running, one waiting");

        await o.Outbox.EnqueueAsync(o.Request(QueueLane.Turns, ThreadId.New(), OwnerEpoch.New(), foreground: true), CancellationToken.None);
        var foreground = Assert.Single(await o.Queue.DequeueAsync(FourLaneOutbox.QueueName, QueueLane.Turns, 1, TimeSpan.FromSeconds(30), CancellationToken.None));
        Assert.Equal(OutboxDispatchOutcome.Acked, await o.Outbox.ProcessLeaseAsync(foreground, CancellationToken.None).AsTask().WaitAsync(TimeSpan.FromSeconds(5)));

        release.SetResult();
        Assert.Equal([OutboxDispatchOutcome.Acked, OutboxDispatchOutcome.Acked], await Task.WhenAll(bg1, bg2).WaitAsync(TimeSpan.FromSeconds(5)));
    }

    [Fact]
    public async Task RetireStaleIncarnationsAsync_RetiresPreviousProcessItems_WithoutDispatching()
    {
        var time = new FakeTimeProvider(T0);
        var queue = new FakeQueue(time);
        var attempts = new InMemoryRunAttemptStore();
        var threadId = ThreadId.New();
        var runId = RunId.New();
        var session = new ProviderSession(Instance, Generation, threadId, new OwnerEpoch(1), new ProviderThreadId("native"), null, T0);
        var activeAttempt = NewAttempt(runId, session, 1, RunStatus.Running);
        await attempts.UpsertAsync(new RunAttemptRecord(activeAttempt), CancellationToken.None);

        // The crashed process enqueued effects in three lanes.
        var crashed = new OutboxHarness(queue: queue, time: time);
        await crashed.Outbox.EnqueueAsync(crashed.Request(QueueLane.Control, threadId, new OwnerEpoch(1)), CancellationToken.None);
        await crashed.Outbox.EnqueueAsync(crashed.Request(QueueLane.Turns, threadId, new OwnerEpoch(1), runId) with { AttemptId = activeAttempt.AttemptId }, CancellationToken.None);
        await crashed.Outbox.EnqueueAsync(crashed.Request(QueueLane.Housekeeping, ThreadId.New(), new OwnerEpoch(1)), CancellationToken.None);

        // The restarted process (new incarnation) enqueues one fresh effect before its sweep.
        var restarted = new OutboxHarness(queue: queue, time: time, attempts: attempts);
        Assert.NotEqual(crashed.Incarnation.Id, restarted.Incarnation.Id);
        await restarted.Outbox.EnqueueAsync(restarted.Request(QueueLane.Titles, ThreadId.New(), new OwnerEpoch(1)), CancellationToken.None);

        var report = await restarted.Outbox.RetireStaleIncarnationsAsync(CancellationToken.None);

        Assert.Equal(3, report.Retired);
        Assert.Equal(1, report.Released);
        Assert.Equal(0, restarted.TotalDispatched);
        var items = queue.Snapshot();
        Assert.Equal(3, items.Count(i => i.Status == QueueStatus.Dead && i.LastFailure?.Code == FourLaneOutbox.RetiredStaleIncarnationCode));
        Assert.Equal(QueueStatus.Ready, items.Single(i => i.Lane == QueueLane.Titles).Status);

        var retirements = restarted.Outbox.Retirements.Snapshot();
        Assert.Equal(3, retirements.Count);
        Assert.All(retirements, r => Assert.Equal(OutboxRetirementReason.StaleIncarnation, r.Reason));
        Assert.All(retirements, r => Assert.Equal(crashed.Incarnation.Id, r.ProcessIncarnation));

        // The interrupted turn is recorded as retired on restart (eligible for one gated continue), never replayed.
        var attempt = (await attempts.GetLatestAsync(runId, CancellationToken.None))!;
        Assert.Equal(RunStatus.Interrupted, attempt.Attempt.Status);
        Assert.Equal(RunAttemptEndReason.RetiredOnRestart, attempt.Attempt.EndReason);

        // The lane workers fence the same way: a stale-incarnation lease reaching ProcessLeaseAsync is retired too.
        await crashed.Outbox.EnqueueAsync(crashed.Request(QueueLane.Control, ThreadId.New(), new OwnerEpoch(1)), CancellationToken.None);
        var stale = Assert.Single(await queue.DequeueAsync(FourLaneOutbox.QueueName, QueueLane.Control, 8, TimeSpan.FromSeconds(30), CancellationToken.None));
        Assert.Equal(OutboxDispatchOutcome.Retired, await restarted.Outbox.ProcessLeaseAsync(stale, CancellationToken.None));
        Assert.Equal(0, restarted.TotalDispatched);
    }

    [Fact]
    public async Task RetireStaleEpochAsync_RetiresOlderEpochItems_AndCancelsInFlight_WithoutDispatching()
    {
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var o = new OutboxHarness(turns: async (_, ct) =>
        {
            entered.TrySetResult();
            await Task.Delay(Timeout.Infinite, ct);
            return OutboxEffectResult.Success;
        });
        var moved = ThreadId.New();
        var kept = ThreadId.New();

        // One turn of the moving thread is already in flight.
        await o.Outbox.EnqueueAsync(o.Request(QueueLane.Turns, moved, new OwnerEpoch(1)), CancellationToken.None);
        var inFlightLease = Assert.Single(await o.Queue.DequeueAsync(FourLaneOutbox.QueueName, QueueLane.Turns, 1, TimeSpan.FromSeconds(30), CancellationToken.None));
        var inFlight = o.Outbox.ProcessLeaseAsync(inFlightLease, CancellationToken.None).AsTask();
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));

        await o.Outbox.EnqueueAsync(o.Request(QueueLane.Control, moved, new OwnerEpoch(1)), CancellationToken.None);
        await o.Outbox.EnqueueAsync(o.Request(QueueLane.Titles, moved, new OwnerEpoch(1)), CancellationToken.None);
        await o.Outbox.EnqueueAsync(o.Request(QueueLane.Control, kept, new OwnerEpoch(1)), CancellationToken.None);

        var report = await o.Outbox.RetireStaleEpochAsync(moved, new OwnerEpoch(2), CancellationToken.None);

        Assert.Equal(2, report.Retired);
        Assert.Equal(1, report.InFlightCancelled);
        Assert.Equal(OutboxDispatchOutcome.Retired, await inFlight.WaitAsync(TimeSpan.FromSeconds(5)));
        var retirements = o.Outbox.Retirements.Snapshot();
        Assert.Equal(3, retirements.Count);
        Assert.All(retirements, r => Assert.Equal(OutboxRetirementReason.StaleEpoch, r.Reason));
        Assert.Single(retirements, r => r.WasInFlight);

        // Only the other thread's effect is still dispatchable; the retired ones are never handed to a handler.
        foreach (var lane in FourLaneOutbox.Lanes)
        {
            foreach (var lease in await o.Queue.DequeueAsync(FourLaneOutbox.QueueName, lane, 8, TimeSpan.FromSeconds(30), CancellationToken.None))
                Assert.Equal(OutboxDispatchOutcome.Acked, await o.Outbox.ProcessLeaseAsync(lease, CancellationToken.None));
        }
        var dispatchedControl = Assert.Single(o.Handler(QueueLane.Control).Dispatched);
        Assert.Equal(kept, dispatchedControl.ThreadId);
        Assert.Empty(o.Handler(QueueLane.Titles).Dispatched);

        // The old owner can no longer enqueue for the moved thread.
        var late = await o.Outbox.EnqueueAsync(o.Request(QueueLane.Control, moved, new OwnerEpoch(1)), CancellationToken.None);
        Assert.Equal(NoeErrorCode.StaleEpoch, late.Error!.Code);
    }

    [Fact]
    public async Task HandlerFailures_NackRetryable_DeadLetterNonRetryable_AndUnknownEffectTypes()
    {
        int calls = 0;
        var o = new OutboxHarness(control: (_, _) => Interlocked.Increment(ref calls) switch
        {
            1 => throw new TimeoutException("provider slow"),
            2 => ValueTask.FromResult(OutboxEffectResult.Fail(OutboxFailureClass.InvalidPayload, "bad args")),
            _ => ValueTask.FromResult(OutboxEffectResult.Success),
        });

        await o.Outbox.EnqueueAsync(o.Request(QueueLane.Control, ThreadId.New(), OwnerEpoch.New()), CancellationToken.None);
        var lease = Assert.Single(await o.Queue.DequeueAsync(FourLaneOutbox.QueueName, QueueLane.Control, 1, TimeSpan.FromSeconds(30), CancellationToken.None));
        Assert.Equal(OutboxDispatchOutcome.Requeued, await o.Outbox.ProcessLeaseAsync(lease, CancellationToken.None));
        var requeued = o.Queue.Snapshot().Single();
        Assert.Equal(QueueStatus.Ready, requeued.Status);
        Assert.Equal("timeout", requeued.LastFailure!.Code);
        Assert.False(requeued.LastFailure.Permanent);
        Assert.DoesNotContain("provider slow", requeued.LastFailure.Reason, StringComparison.Ordinal);

        lease = Assert.Single(await o.Queue.DequeueAsync(FourLaneOutbox.QueueName, QueueLane.Control, 1, TimeSpan.FromSeconds(30), CancellationToken.None));
        Assert.Equal(OutboxDispatchOutcome.DeadLettered, await o.Outbox.ProcessLeaseAsync(lease, CancellationToken.None));
        Assert.Equal(QueueStatus.Dead, o.Queue.Snapshot().Single().Status);
        Assert.Equal("invalid_payload", o.Queue.Snapshot().Single().LastFailure!.Code);

        // An effect type nobody handles any more (enqueued by a build that had a handler) is dead-lettered, not retried.
        var legacy = new OutboxHarness(queue: o.Queue, incarnation: o.Incarnation, extraEffectType: "legacy.effect");
        await legacy.Outbox.EnqueueAsync(legacy.Request(QueueLane.Housekeeping, ThreadId.New(), OwnerEpoch.New()) with { EffectType = "legacy.effect" }, CancellationToken.None);
        lease = Assert.Single(await o.Queue.DequeueAsync(FourLaneOutbox.QueueName, QueueLane.Housekeeping, 1, TimeSpan.FromSeconds(30), CancellationToken.None));
        Assert.Equal(OutboxDispatchOutcome.DeadLettered, await o.Outbox.ProcessLeaseAsync(lease, CancellationToken.None));
        Assert.Equal("unknown_effect_type", o.Queue.Snapshot().Last().LastFailure!.Code);

        Assert.Equal(OutboxFailureClass.RateLimited, OutboxFailureClassifier.Classify(new HttpRequestException("x", null, System.Net.HttpStatusCode.TooManyRequests)));
        Assert.Equal(OutboxFailureClass.Permanent, OutboxFailureClassifier.Classify(new HttpRequestException("x", null, System.Net.HttpStatusCode.Forbidden)));
        Assert.Equal(OutboxFailureClass.Transient, OutboxFailureClassifier.Classify(new IOException("x")));
        Assert.Throws<ArgumentException>(() => OutboxEffectResult.Retry(OutboxFailureClass.Permanent, "no"));
    }

    // -------------------------------------------------------------------------
    // RunFactRecorder: PII-free telemetry and analytics aggregation (§23.2, U14)
    // -------------------------------------------------------------------------

    [Fact]
    public async Task RunFactRecorder_RecordsAccurateDailyAndPerDimensionAggregates()
    {
        var store = new InMemoryRunFactStore();
        var recorder = new RunFactRecorder(store);
        var day1 = T0;
        var day2 = T0.AddDays(1);

        await recorder.RecordAsync(Fact("flash", ModelTier.Flash, day1, RunStatus.Completed, new TokenUsage(100, 50, 300, 100, 0, 0.010m), 1_000, "flash-default", 3, SpecialistRole.Coding), CancellationToken.None);
        await recorder.RecordAsync(Fact("flash", ModelTier.Flash, day1.AddHours(2), RunStatus.Failed, new TokenUsage(200, 20, 0, 0, 0, 0.005m), 3_000, "flash-default", 3, SpecialistRole.Coding, FaultKind.Environment), CancellationToken.None);
        await recorder.RecordAsync(Fact("opus-5-5", ModelTier.Frontier, day2, RunStatus.Completed, new TokenUsage(400, 100, 500, 100, 50, 0.250m), 10_000, "frontier", 1, SpecialistRole.Review), CancellationToken.None);
        var duplicate = await store.QueryAsync(RunFactQuery.All, CancellationToken.None);
        Assert.False(await recorder.RecordAsync(duplicate[0], CancellationToken.None));

        var all = await store.QueryAsync(RunFactQuery.All, CancellationToken.None);
        Assert.Equal(3, all.Count);
        Assert.Equal(3, recorder.Recorded);

        var daily = RunFactAggregations.DailyRollups(all);
        Assert.Equal([DateOnly.FromDateTime(day1.UtcDateTime), DateOnly.FromDateTime(day2.UtcDateTime)], daily.Select(d => d.Day));
        var first = daily[0].Totals;
        Assert.Equal(2, first.Runs);
        Assert.Equal(1, first.Completed);
        Assert.Equal(1, first.Failed);
        Assert.Equal(300, first.InputTokens);
        Assert.Equal(70, first.OutputTokens);
        Assert.Equal(0.015m, first.CostUsd);
        Assert.Equal(300d / (300 + 300 + 100), first.CacheHitRatio, precision: 6);
        Assert.Equal(2_000d, first.AverageDurationMs);
        Assert.Equal(3_000, first.P95DurationMs);

        var byModel = RunFactAggregations.Breakdown(all, RunFactDimension.Model);
        Assert.Equal(["opus-5-5", "flash"], byModel.Select(r => r.Key));
        Assert.Equal(0.250m, byModel[0].Totals.CostUsd);
        Assert.Equal(["frontier@v1", "flash-default@v3"], RunFactAggregations.Breakdown(all, RunFactDimension.Profile).Select(r => r.Key));
        var bySpecialist = RunFactAggregations.Breakdown(all, RunFactDimension.Specialist);
        Assert.Equal(2, bySpecialist.Single(r => r.Key == nameof(SpecialistRole.Coding)).Totals.Runs);
        Assert.Equal(["Frontier", "Flash"], RunFactAggregations.Breakdown(all, RunFactDimension.Tier).Select(r => r.Key));

        var windowed = await store.QueryAsync(new RunFactQuery(From: day2), CancellationToken.None);
        Assert.Equal("opus-5-5", Assert.Single(windowed).Fact.ModelId);
    }

    [Fact]
    public async Task RunFactRecorder_ContainsZeroPromptOrPiiFields_AndStripsFreeText()
    {
        // Schema: the only free-form strings are identifier tokens; nothing is named like content or identity.
        string[] forbidden = ["prompt", "message", "text", "content", "email", "user", "path", "filename", "argument", "secret", "password", "stack", "summary", "body", "payload", "error"];
        var properties = typeof(RunFactRecord).GetProperties(BindingFlags.Public | BindingFlags.Instance)
            .Concat(typeof(RunFact).GetProperties(BindingFlags.Public | BindingFlags.Instance))
            .ToList();
        Assert.All(properties, p => Assert.DoesNotContain(forbidden, f => p.Name.Contains(f, StringComparison.OrdinalIgnoreCase)));
        Assert.Equal(["GenerationVersion", "ModelId", "ProfileId"],
            properties.Where(p => p.PropertyType == typeof(string)).Select(p => p.Name).Order(StringComparer.Ordinal));

        // Sanitizer: identity, credential and free-text values never reach the store.
        var store = new InMemoryRunFactStore();
        var recorder = new RunFactRecorder(store);
        var dirty = Fact("alice@example.com", ModelTier.Standard, T0, RunStatus.Completed, new TokenUsage(-5, 1, 0, 0, 0, -1m), -10, "my profile name", -2, null);
        dirty = dirty with { Fact = dirty.Fact with { GenerationVersion = "sk-ant-api03-secretvalue" } };
        Assert.True(await recorder.RecordAsync(dirty, CancellationToken.None));
        var stored = Assert.Single(await store.QueryAsync(RunFactQuery.All, CancellationToken.None));
        Assert.Equal(RunFactSanitizer.Stripped, stored.Fact.ModelId);
        Assert.Equal(RunFactSanitizer.Stripped, stored.Fact.GenerationVersion);
        Assert.Equal(RunFactSanitizer.Stripped, stored.ProfileId);
        Assert.Equal(0, stored.Fact.Usage.Input);
        Assert.Equal(0m, stored.Fact.Usage.CostUsd);
        Assert.Equal(0, stored.Fact.DurationMs);
        Assert.Equal(0, stored.ProfileVersion);
        Assert.True(recorder.StrippedFields >= 7);
        Assert.DoesNotContain("alice", stored.ToString(), StringComparison.OrdinalIgnoreCase);

        // The store asserts the guarantee even when the recorder is bypassed.
        var raw = Fact("model with spaces", ModelTier.Flash, T0, RunStatus.Completed, TokenUsage.Zero, 1, null, null, null);
        await Assert.ThrowsAsync<RunFactPiiViolationException>(async () => await store.AppendAsync(raw, CancellationToken.None));

        // End to end: prompt text, tool arguments and raw failure messages stay out of run_facts.
        var h = new SinkHarness();
        var session = h.Session(ThreadId.New(), new OwnerEpoch(1));
        var runId = RunId.New();
        h.Sink.DescribeRun(new RunDescriptor(runId, session.ThreadId, "claude-opus-5-5", ModelTier.Frontier, new ModelProfileRef("frontier", 2), SpecialistRole.Qa, Foreground: true));
        await h.Sink.IngestAsync(session, Text(session, runId, 0, "SECRET PROMPT for bob@corp.example"), CancellationToken.None);
        await h.Sink.IngestAsync(session, ToolStarted(session, runId, 1, "t1", "read_file", "{\"path\":\"/home/bob/.ssh/id_rsa\"}"), CancellationToken.None);
        await h.Sink.IngestAsync(session, Failed(session, runId, 2, ProviderFailureKind.Protocol, "at Foo.Bar() in /home/bob/src/x.cs:line 4", retryable: false), CancellationToken.None);

        var fact = Assert.Single(await h.Facts.QueryAsync(RunFactQuery.All, CancellationToken.None));
        string text = fact.ToString();
        foreach (string leaked in new[] { "SECRET", "PROMPT", "bob", "id_rsa", "Foo.Bar", "/home" })
            Assert.DoesNotContain(leaked, text, StringComparison.OrdinalIgnoreCase);
        Assert.Equal("claude-opus-5-5", fact.Fact.ModelId);
        Assert.Equal("frontier", fact.ProfileId);
        Assert.Equal(SpecialistRole.Qa, fact.Specialist);
        Assert.Equal(FaultKind.Environment, fact.Fault);
        Assert.Equal(1, fact.Fact.ToolCallCount);
        Assert.True(fact.Fact.Foreground);
    }

    [Fact]
    public void AddNoeExecutionEvents_ResolvesSinkOutbox_AndFocusChecker()
    {
        var services = new ServiceCollection();
        services.AddSingleton<INoeQueue>(new FakeQueue(TimeProvider.System));
        services.AddNoeExecutionEvents(o => o.HostOutboxWorkers = false);
        using (var provider = services.BuildServiceProvider())
        {
            Assert.IsType<ExecutionEventSink>(provider.GetRequiredService<IExecutionEventSink>());
            Assert.Same(provider.GetRequiredService<FourLaneOutbox>(), provider.GetRequiredService<IOutboxEffectEnqueuer>());
            Assert.Same(AlwaysFocusedThreadFocusChecker.Instance, provider.GetRequiredService<IThreadFocusChecker>());
            Assert.NotEqual(Guid.Empty, provider.GetRequiredService<ProcessIncarnation>().Id);
        }

        var withConnections = new ServiceCollection();
        var connections = Substitute.For<ITopicConnectionManager>();
        var focused = ThreadId.New();
        connections.HasThreadFocus(focused).Returns(true);
        withConnections.AddSingleton(connections);
        withConnections.AddNoeExecutionEvents();
        using var provider2 = withConnections.BuildServiceProvider();
        var checker = provider2.GetRequiredService<IThreadFocusChecker>();
        Assert.IsType<TopicConnectionThreadFocusChecker>(checker);
        Assert.True(checker.HasFocusedViewer(focused));
        Assert.False(checker.HasFocusedViewer(ThreadId.New()));
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    private static ProviderEvent.TextDelta Text(ProviderSession s, RunId runId, long seq, string text) =>
        new(text, null)
        {
            InstanceId = s.InstanceId,
            ThreadId = s.ThreadId,
            OwnerEpoch = s.OwnerEpoch,
            RunId = runId,
            Sequence = seq,
            OccurredAt = T0,
        };

    private static ProviderEvent.ReasoningDelta Reasoning(ProviderSession s, RunId runId, long seq, string text) =>
        new(text)
        {
            InstanceId = s.InstanceId,
            ThreadId = s.ThreadId,
            OwnerEpoch = s.OwnerEpoch,
            RunId = runId,
            Sequence = seq,
            OccurredAt = T0,
        };

    private static ProviderEvent.ToolCallStarted ToolStarted(ProviderSession s, RunId runId, long seq, string callId, string toolName = "bash", string? argumentsJson = "{\"cmd\":\"dotnet test\"}") =>
        new(callId, toolName, argumentsJson, null)
        {
            InstanceId = s.InstanceId,
            ThreadId = s.ThreadId,
            OwnerEpoch = s.OwnerEpoch,
            RunId = runId,
            Sequence = seq,
            OccurredAt = T0,
        };

    private static ProviderEvent.ToolCallCompleted ToolCompleted(ProviderSession s, RunId runId, long seq, string callId) =>
        new(callId, ToolCallOutcome.Succeeded, "ok")
        {
            InstanceId = s.InstanceId,
            ThreadId = s.ThreadId,
            OwnerEpoch = s.OwnerEpoch,
            RunId = runId,
            Sequence = seq,
            OccurredAt = T0,
        };

    private static ProviderEvent.UsageUpdated Usage(ProviderSession s, RunId runId, long seq, TokenUsage usage) =>
        new(usage, 400, 200_000)
        {
            InstanceId = s.InstanceId,
            ThreadId = s.ThreadId,
            OwnerEpoch = s.OwnerEpoch,
            RunId = runId,
            Sequence = seq,
            OccurredAt = T0,
        };

    private static ProviderEvent.CompactionTriggered Compaction(ProviderSession s, RunId runId, long seq) =>
        new(CompactionMode.Native, CompactionTrigger.Threshold, 90_000)
        {
            InstanceId = s.InstanceId,
            ThreadId = s.ThreadId,
            OwnerEpoch = s.OwnerEpoch,
            RunId = runId,
            Sequence = seq,
            OccurredAt = T0,
        };

    private static ProviderEvent.SubagentSpawned Subagent(ProviderSession s, RunId runId, long seq, string name) =>
        new(new ProviderThreadId("child-1"), null, name)
        {
            InstanceId = s.InstanceId,
            ThreadId = s.ThreadId,
            OwnerEpoch = s.OwnerEpoch,
            RunId = runId,
            Sequence = seq,
            OccurredAt = T0,
        };

    private static ProviderEvent.TurnCompleted Completed(ProviderSession s, RunId runId, long seq, TokenUsage? usage = null) =>
        new(usage ?? new TokenUsage(10, 5, 0, 0, 0, 0.001m), TurnStopReason.EndTurn)
        {
            InstanceId = s.InstanceId,
            ThreadId = s.ThreadId,
            OwnerEpoch = s.OwnerEpoch,
            RunId = runId,
            Sequence = seq,
            OccurredAt = T0,
        };

    private static ProviderEvent.TurnFailed Failed(ProviderSession s, RunId runId, long seq, ProviderFailureKind failure, string message, bool retryable) =>
        new(failure, message, retryable)
        {
            InstanceId = s.InstanceId,
            ThreadId = s.ThreadId,
            OwnerEpoch = s.OwnerEpoch,
            RunId = runId,
            Sequence = seq,
            OccurredAt = T0,
        };

    private static RunAttempt NewAttempt(RunId runId, ProviderSession session, int attemptNumber, RunStatus status) =>
        new(RunAttemptId.New(), runId, session.ThreadId, session.OwnerEpoch, attemptNumber, session.InstanceId, session.Generation, status,
            IsGatedContinuation: false, TokenUsage.Zero, T0, null, null);

    private static RunFactRecord Fact(string model, ModelTier tier, DateTimeOffset at, RunStatus status, TokenUsage usage, long durationMs,
        string? profile, int? profileVersion, SpecialistRole? specialist, FaultKind? fault = null) =>
        new(new RunFact(RunId.New(), RunAttemptId.New(), ProviderKind.ClaudeCode, HarnessParity.ClaudeCode, "2.1.0", model, tier, status, usage,
                durationMs, ToolCallCount: 2, CompactionCount: 0, Foreground: false, at),
            ThreadId.New(), new ProjectId("proj-a"), profile, profileVersion, specialist, fault);

    private static JsonElement BodyOf(JournalFrameDraft frame) => JsonDocument.Parse(frame.BodyJson).RootElement.Clone();

    private static async Task WaitUntilAsync(Func<bool> condition, string what, int timeoutMs = 10_000)
    {
        var clock = Stopwatch.StartNew();
        while (!condition())
        {
            if (clock.ElapsedMilliseconds > timeoutMs)
                Assert.Fail($"Timed out waiting for: {what}");
            await Task.Delay(5);
        }
    }

    [Fact]
    public async Task InMemoryRunAttemptStore_RejectsStaleEpoch_WhileAllowingFencingClosure()
    {
        var store = new InMemoryRunAttemptStore();
        var threadId = ThreadId.New();
        var runId = RunId.New();
        var sessionEpoch1 = new ProviderSession(Instance, Generation, threadId, new OwnerEpoch(1), new ProviderThreadId("n1"), null, T0);
        var sessionEpoch2 = new ProviderSession(Instance, Generation, threadId, new OwnerEpoch(2), new ProviderThreadId("n2"), null, T0);

        var oldAttempt = NewAttempt(runId, sessionEpoch1, attemptNumber: 1, RunStatus.Running);
        Assert.Equal(RunAttemptUpsertOutcome.Inserted, await store.UpsertAsync(new RunAttemptRecord(oldAttempt), CancellationToken.None));

        var newRunAttempt = NewAttempt(RunId.New(), sessionEpoch2, attemptNumber: 1, RunStatus.Running);
        Assert.Equal(RunAttemptUpsertOutcome.Inserted, await store.UpsertAsync(new RunAttemptRecord(newRunAttempt), CancellationToken.None));

        // New insert at older epoch for same thread is rejected.
        var staleInsert = NewAttempt(RunId.New(), sessionEpoch1, attemptNumber: 1, RunStatus.Queued);
        Assert.Equal(RunAttemptUpsertOutcome.RejectedStaleEpoch, await store.UpsertAsync(new RunAttemptRecord(staleInsert), CancellationToken.None));

        // Non-fencing update to older epoch attempt after thread epoch advanced is rejected.
        var staleComplete = oldAttempt with { Status = RunStatus.Completed, EndedAt = T0, EndReason = RunAttemptEndReason.Completed };
        Assert.Equal(RunAttemptUpsertOutcome.RejectedStaleEpoch, await store.UpsertAsync(new RunAttemptRecord(staleComplete), CancellationToken.None));

        // Downgrading an existing attempt's own epoch is rejected.
        var downgradeEpoch = newRunAttempt with { OwnerEpoch = new OwnerEpoch(1) };
        Assert.Equal(RunAttemptUpsertOutcome.RejectedStaleEpoch, await store.UpsertAsync(new RunAttemptRecord(downgradeEpoch), CancellationToken.None));

        // Fencing closure of the superseded non-terminal attempt is still allowed.
        var fencedClose = oldAttempt with { Status = RunStatus.Cancelled, EndedAt = T0, EndReason = RunAttemptEndReason.StaleEpoch };
        Assert.Equal(RunAttemptUpsertOutcome.Updated, await store.UpsertAsync(new RunAttemptRecord(fencedClose), CancellationToken.None));
    }

    [Fact]
    public async Task RecordAttemptAsync_ChecksStaleEpochUnderThreadGate_BeforeMutatingStore()
    {
        var h = new SinkHarness();
        var threadId = ThreadId.New();
        var runId = RunId.New();
        var session1 = h.Session(threadId, new OwnerEpoch(1));
        var session2 = h.Session(threadId, new OwnerEpoch(2));

        // Hold the thread gate by pausing inside journal append during an epoch-2 event.
        var gateHeld = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        h.Journal.OnAppend = async (_, ct) =>
        {
            gateHeld.TrySetResult();
            await releaseGate.Task.WaitAsync(ct);
        };

        var ingestEpoch2 = h.Sink.IngestAsync(session2, Completed(session2, runId, 0), CancellationToken.None).AsTask();
        await gateHeld.Task.WaitAsync(TimeSpan.FromSeconds(5));

        // While epoch-2 holds the gate, queue a stale epoch-1 attempt write.
        var staleAttempt = NewAttempt(RunId.New(), session1, attemptNumber: 1, RunStatus.Queued);
        var recordStale = h.Sink.RecordAttemptAsync(staleAttempt, CancellationToken.None).AsTask();

        // Give recordStale a moment to block on the gate; it must NOT have written to the store yet.
        await Task.Delay(25);
        Assert.Null(await h.Attempts.GetAsync(staleAttempt.AttemptId, CancellationToken.None));

        releaseGate.TrySetResult();
        await Task.WhenAll(ingestEpoch2, recordStale);

        Assert.Null(await h.Attempts.GetAsync(staleAttempt.AttemptId, CancellationToken.None));
    }

    [Fact]
    public async Task IngestAsync_JournalFailureAndRedelivery_CompletesStreamAndEffectsWithoutDuplicates()
    {
        var planner = new DelegatePlanner((session, e) => e is ProviderEvent.TurnCompleted
            ? [new OutboxEffectRequest { EffectType = "title.test", Lane = QueueLane.Titles, ThreadId = session.ThreadId, OwnerEpoch = session.OwnerEpoch, PayloadJson = "{}" }]
            : []);
        var enqueuer = new RecordingEnqueuer();
        var h = new SinkHarness(planner: planner, enqueuer: enqueuer);
        var session = h.Session(ThreadId.New(), new OwnerEpoch(1));
        var runId = RunId.New();

        await h.Sink.IngestAsync(session, Text(session, runId, 0, "hello"), CancellationToken.None);
        long ingestedBefore = h.Sink.Counters.Ingested;
        int journalCalls = 0;
        h.Journal.OnAppend = (_, _) =>
        {
            if (Interlocked.Increment(ref journalCalls) == 1)
                throw new IOException("disk full");
            return Task.CompletedTask;
        };

        // Sequence 1 (TurnCompleted) fails during journal flush.
        await Assert.ThrowsAsync<IOException>(() => h.Sink.IngestAsync(session, Completed(session, runId, 1), CancellationToken.None).AsTask());
        Assert.Equal(ingestedBefore, h.Sink.Counters.Ingested);
        Assert.Empty(h.Stream.Payloads(ExecutionStreamKinds.TurnCompleted));
        Assert.Empty(enqueuer.Requests);

        // Redelivery of sequence 1 resumes from Journaled -> Published -> EffectsPlanned.
        var retry = await h.Sink.IngestAsync(session, Completed(session, runId, 1), CancellationToken.None);
        Assert.True(retry.IsSuccess);
        Assert.Equal(ingestedBefore + 1, h.Sink.Counters.Ingested);
        Assert.Single(h.Stream.Payloads(ExecutionStreamKinds.TurnCompleted));
        Assert.Single(enqueuer.Requests);
        Assert.Equal(1, h.Journal.Writes);

        // A second redelivery after completion is rejected as a duplicate.
        var dup = await h.Sink.IngestAsync(session, Completed(session, runId, 1), CancellationToken.None);
        Assert.Equal(NoeErrorCode.Conflict, dup.Error!.Code);
    }

    [Fact]
    public async Task IngestAsync_EffectEnqueueFailureAndRedelivery_SkipsCompletedJournalAndStream_AndReusesEffectId()
    {
        var planner = new DelegatePlanner((session, e) => e is ProviderEvent.TurnCompleted
            ? [new OutboxEffectRequest { EffectType = "title.test", Lane = QueueLane.Titles, ThreadId = session.ThreadId, OwnerEpoch = session.OwnerEpoch, PayloadJson = "{}" }]
            : []);
        int enqueueAttempts = 0;
        var enqueuer = new RecordingEnqueuer((req, _) =>
        {
            if (Interlocked.Increment(ref enqueueAttempts) == 1)
                throw new InvalidOperationException("queue unavailable");
            return ValueTask.FromResult(NoeResult<OutboxEnqueueReceipt>.Success(
                new OutboxEnqueueReceipt(req.EffectId!.Value, req.IdempotencyKey ?? $"effect:{req.EffectId!.Value.Value}", req.Lane, "k", null)));
        });
        var h = new SinkHarness(planner: planner, enqueuer: enqueuer);
        var session = h.Session(ThreadId.New(), new OwnerEpoch(1));
        var runId = RunId.New();

        await Assert.ThrowsAsync<InvalidOperationException>(() => h.Sink.IngestAsync(session, Completed(session, runId, 0), CancellationToken.None).AsTask());
        Assert.Equal(1, h.Journal.Writes);
        Assert.Single(h.Stream.Payloads(ExecutionStreamKinds.TurnCompleted));
        Assert.Equal(0, h.Sink.Counters.Ingested);

        var retry = await h.Sink.IngestAsync(session, Completed(session, runId, 0), CancellationToken.None);
        Assert.True(retry.IsSuccess);
        // Neither journal nor stream was duplicated on redelivery.
        Assert.Equal(1, h.Journal.Writes);
        Assert.Single(h.Stream.Payloads(ExecutionStreamKinds.TurnCompleted));
        Assert.Equal(1, h.Sink.Counters.Ingested);
        // Same stabilized EffectId was used on both attempts.
        Assert.Equal(2, enqueuer.Requests.Count);
        Assert.NotNull(enqueuer.Requests[0].EffectId);
        Assert.Equal(enqueuer.Requests[0].EffectId, enqueuer.Requests[1].EffectId);
    }

    [Fact]
    public async Task IngestAsync_TimerFlushAfterJournalFailure_StillCompletesStreamAndEffectsOnRedelivery()
    {
        var planner = new DelegatePlanner((session, e) => e is ProviderEvent.TurnCompleted
            ? [new OutboxEffectRequest { EffectType = "title.test", Lane = QueueLane.Titles, ThreadId = session.ThreadId, OwnerEpoch = session.OwnerEpoch, PayloadJson = "{}" }]
            : []);
        var enqueuer = new RecordingEnqueuer();
        var h = new SinkHarness(planner: planner, enqueuer: enqueuer);
        var session = h.Session(ThreadId.New(), new OwnerEpoch(1));
        var runId = RunId.New();

        int journalCalls = 0;
        h.Journal.OnAppend = (_, _) =>
        {
            if (Interlocked.Increment(ref journalCalls) == 1)
                throw new IOException("transient io");
            return Task.CompletedTask;
        };

        await Assert.ThrowsAsync<IOException>(() => h.Sink.IngestAsync(session, Completed(session, runId, 0), CancellationToken.None).AsTask());
        // Background timer flushes the unwritten journal frames before redelivery arrives.
        Assert.Equal(1, await h.Sink.FlushDueAsync());
        Assert.Equal(1, h.Journal.Writes);
        Assert.Empty(h.Stream.Payloads(ExecutionStreamKinds.TurnCompleted));
        Assert.Empty(enqueuer.Requests);

        // Redelivery must NOT skip stream publication or effect planning even though Unwritten is now empty.
        var retry = await h.Sink.IngestAsync(session, Completed(session, runId, 0), CancellationToken.None);
        Assert.True(retry.IsSuccess);
        Assert.Equal(1, h.Journal.Writes);
        Assert.Single(h.Stream.Payloads(ExecutionStreamKinds.TurnCompleted));
        Assert.Single(enqueuer.Requests);
    }

    [Fact]
    public async Task FourLaneOutbox_FirstHandlerFinallyAfterRedelivery_DoesNotRemoveReplacementCancellation()
    {
        var firstStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseFirst = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var secondStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var secondCancelled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        int call = 0;

        var o = new OutboxHarness(turns: async (_, ct) =>
        {
            int n = Interlocked.Increment(ref call);
            if (n == 1)
            {
                firstStarted.TrySetResult();
                await releaseFirst.Task;
                return OutboxEffectResult.Success;
            }

            secondStarted.TrySetResult();
            using var reg = ct.Register(() => secondCancelled.TrySetResult());
            await Task.Delay(Timeout.Infinite, ct);
            return OutboxEffectResult.Success;
        });

        var threadId = ThreadId.New();
        await o.Outbox.EnqueueAsync(o.Request(QueueLane.Turns, threadId, new OwnerEpoch(1)), CancellationToken.None);
        var lease1 = Assert.Single(await o.Queue.DequeueAsync(FourLaneOutbox.QueueName, QueueLane.Turns, 1, TimeSpan.FromSeconds(30), CancellationToken.None));
        // Simulate redelivery of the same queue item id with a new lease token while lease1's handler is still running.
        var lease2 = lease1 with { LeaseToken = lease1.LeaseToken + 1, Attempt = lease1.Attempt + 1 };

        var task1 = o.Outbox.ProcessLeaseAsync(lease1, CancellationToken.None).AsTask();
        await firstStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));

        var task2Item = Assert.Single(o.Queue.Snapshot());
        task2Item.LeaseToken = lease2.LeaseToken;
        var task2 = o.Outbox.ProcessLeaseAsync(lease2, CancellationToken.None).AsTask();
        await secondStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));

        // First handler exits and runs its finally block; it must remove only (itemId, lease1.LeaseToken).
        releaseFirst.TrySetResult();
        await task1.WaitAsync(TimeSpan.FromSeconds(5));

        var report = await o.Outbox.RetireStaleEpochAsync(threadId, new OwnerEpoch(2), CancellationToken.None);
        Assert.Equal(1, report.InFlightCancelled);
        await secondCancelled.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await task2.WaitAsync(TimeSpan.FromSeconds(5));
    }

    [Fact]
    public async Task RdurM5_FallbackStartupSweep_DoesNotDeadLetterFreshMaxAttemptsOneEffect()
    {
        var time = new FakeTimeProvider(T0);
        var queue = new FakeQueue(time);
        var o = new OutboxHarness(queue: queue, time: time);
        var request = o.Request(QueueLane.Turns, ThreadId.New(), new OwnerEpoch(1)) with { MaxAttempts = 1 };
        Assert.True((await o.Outbox.EnqueueAsync(request, CancellationToken.None)).IsSuccess);

        var report = await o.Outbox.RetireStaleIncarnationsAsync(CancellationToken.None);

        Assert.Equal(0, report.DeadLettered);
        Assert.Equal(0, report.Retired);
        Assert.NotEqual(QueueStatus.Dead, Assert.Single(queue.Snapshot()).Status);
        Assert.Equal(0, o.TotalDispatched);
    }

    [Fact]
    public async Task RdurM6_LeaseLostOnRetirement_DoesNotRecordRetirementOrInterruptAttempt()
    {
        var time = new FakeTimeProvider(T0);
        var queue = new FakeQueue(time);
        var attempts = new InMemoryRunAttemptStore();
        var threadId = ThreadId.New();
        var runId = RunId.New();
        var session = new ProviderSession(Instance, Generation, threadId, new OwnerEpoch(1), new ProviderThreadId("native"), null, T0);
        var activeAttempt = NewAttempt(runId, session, attemptNumber: 1, RunStatus.Running);
        await attempts.UpsertAsync(new RunAttemptRecord(activeAttempt), CancellationToken.None);

        var crashed = new OutboxHarness(queue: queue, time: time);
        await crashed.Outbox.EnqueueAsync(crashed.Request(QueueLane.Turns, threadId, new OwnerEpoch(1), runId), CancellationToken.None);
        var staleLease = Assert.Single(await queue.DequeueAsync(FourLaneOutbox.QueueName, QueueLane.Turns, 1, TimeSpan.FromSeconds(30), CancellationToken.None));

        // Another worker already stole/expired the lease, so NackAsync will return LeaseLost.
        var stolenLease = staleLease with { LeaseToken = staleLease.LeaseToken + 999 };
        var restarted = new OutboxHarness(queue: queue, time: time, attempts: attempts);

        var outcome = await restarted.Outbox.ProcessLeaseAsync(stolenLease, CancellationToken.None);

        Assert.Equal(OutboxDispatchOutcome.LeaseLost, outcome);
        Assert.Empty(restarted.Outbox.Retirements.Snapshot());
        var stored = await attempts.GetAsync(activeAttempt.AttemptId, CancellationToken.None);
        Assert.Equal(RunStatus.Running, stored!.Attempt.Status);
    }

    [Fact]
    public async Task RdurM6_RetirementWithBoundAttemptId_DoesNotInterruptNewerAttempt()
    {
        var time = new FakeTimeProvider(T0);
        var queue = new FakeQueue(time);
        var attempts = new InMemoryRunAttemptStore();
        var threadId = ThreadId.New();
        var runId = RunId.New();
        var session = new ProviderSession(Instance, Generation, threadId, new OwnerEpoch(1), new ProviderThreadId("native"), null, T0);
        var oldAttempt = NewAttempt(runId, session, attemptNumber: 1, RunStatus.Running);
        var newAttempt = NewAttempt(runId, session, attemptNumber: 2, RunStatus.Running);
        await attempts.UpsertAsync(new RunAttemptRecord(oldAttempt), CancellationToken.None);
        await attempts.UpsertAsync(new RunAttemptRecord(newAttempt), CancellationToken.None);

        var crashed = new OutboxHarness(queue: queue, time: time);
        var request = crashed.Request(QueueLane.Turns, threadId, new OwnerEpoch(1), runId) with
        {
            PayloadJson = $"{{\"attemptId\":\"{oldAttempt.AttemptId.Value}\"}}",
        };
        await crashed.Outbox.EnqueueAsync(request, CancellationToken.None);

        var restarted = new OutboxHarness(queue: queue, time: time, attempts: attempts);
        var report = await restarted.Outbox.RetireStaleIncarnationsAsync(CancellationToken.None);

        Assert.Equal(1, report.Retired);
        Assert.Equal(RunStatus.Interrupted, (await attempts.GetAsync(oldAttempt.AttemptId, CancellationToken.None))!.Attempt.Status);
        Assert.Equal(RunStatus.Running, (await attempts.GetAsync(newAttempt.AttemptId, CancellationToken.None))!.Attempt.Status);
    }

    [Fact]
    public async Task RReldqH8_ExpiredOrUnextendableBufferedLease_DoesNotInvokeHandler_AndWorkerBoundsBatchByIntakeCapacity()
    {
        // Part A: Already-expired lease skips handler invocation completely.
        var time = new FakeTimeProvider(T0);
        var queue = new FakeQueue(time);
        var o = new OutboxHarness(queue: queue, time: time);
        await o.Outbox.EnqueueAsync(o.Request(QueueLane.Turns, ThreadId.New(), new OwnerEpoch(1)), CancellationToken.None);
        var expiredLease = Assert.Single(await queue.DequeueAsync(FourLaneOutbox.QueueName, QueueLane.Turns, 1, TimeSpan.FromSeconds(30), CancellationToken.None));
        time.Advance(TimeSpan.FromSeconds(31));

        Assert.Equal(OutboxDispatchOutcome.LeaseLost, await o.Outbox.ProcessLeaseAsync(expiredLease, CancellationToken.None));
        Assert.Empty(o.Handler(QueueLane.Turns).Dispatched);

        // Part B: Close-to-expiry lease where ExtendAsync returns false (replacement consumer took lease) skips handler!
        var queueB = new FakeQueue(time);
        var oB = new OutboxHarness(queue: queueB, time: time);
        await oB.Outbox.EnqueueAsync(oB.Request(QueueLane.Turns, ThreadId.New(), new OwnerEpoch(1)), CancellationToken.None);
        var bufferedLease = Assert.Single(await queueB.DequeueAsync(FourLaneOutbox.QueueName, QueueLane.Turns, 1, TimeSpan.FromSeconds(30), CancellationToken.None));
        // Advance into the close-to-expiry window (> VisibilityTimeout / 2) and simulate stolen lease token.
        time.Advance(TimeSpan.FromSeconds(20));
        var stolenLease = bufferedLease with { LeaseToken = bufferedLease.LeaseToken + 42 };

        Assert.Equal(OutboxDispatchOutcome.LeaseLost, await oB.Outbox.ProcessLeaseAsync(stolenLease, CancellationToken.None));
        Assert.Empty(oB.Handler(QueueLane.Turns).Dispatched);

        // Part C: OutboxLaneWorker bounds batch acquisition to available intake capacity (never over-leases).
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        int entered = 0;
        var workerOptions = new FourLaneOutboxOptions
        {
            Control = new OutboxLaneLimits(Soft: 1, HardCap: 1, SlotWait: TimeSpan.FromSeconds(5)),
            MaxWaitingLeasesPerLane = 1, // Total intake capacity = HardCap(1) + MaxWaiting(1) = 2
        };
        var oC = new OutboxHarness(workerOptions, control: async (_, ct) =>
        {
            Interlocked.Increment(ref entered);
            await release.Task.WaitAsync(ct);
            return OutboxEffectResult.Success;
        });
        for (int i = 0; i < 6; i++)
            await oC.Outbox.EnqueueAsync(oC.Request(QueueLane.Control, ThreadId.New(), new OwnerEpoch(1)), CancellationToken.None);

        using var stop = new CancellationTokenSource();
        var workerTask = oC.Outbox.CreateWorker(QueueLane.Control).RunAsync(stop.Token);
        try
        {
            await WaitUntilAsync(() => Volatile.Read(ref entered) == 1 && oC.Queue.Snapshot().Count(i => i.Status == QueueStatus.Leased) == 2,
                "intake saturated at 2 leased items");
            await Task.Delay(50);
            // Must never lease more than intake capacity (2), leaving the other 4 items untouched as Ready!
            Assert.Equal(2, oC.Queue.Snapshot().Count(i => i.Status == QueueStatus.Leased));
            Assert.Equal(4, oC.Queue.Snapshot().Count(i => i.Status == QueueStatus.Ready));

            release.SetResult();
            await WaitUntilAsync(() => oC.Outbox.GetLaneSnapshot(QueueLane.Control).Acked == 6, "all 6 control effects drained");
        }
        finally
        {
            await stop.CancelAsync();
            await workerTask.WaitAsync(TimeSpan.FromSeconds(5));
        }
    }

    [Fact]
    public async Task RRegitcH14_TerminalEventCancellationAndPlannerException_RetryAndPersistTerminalFrameAndEffects()
    {
        // Part A: Cancellation during RunFact recording must NOT mark run Terminal early or drop terminal frame/effects.
        int factCalls = 0;
        var cancellingFacts = new CancellingFactStore(new InMemoryRunFactStore(), () => Interlocked.Increment(ref factCalls) == 1);
        var planner = new DelegatePlanner((session, e) => e is ProviderEvent.TurnCompleted
            ? [new OutboxEffectRequest { EffectType = "title.test", Lane = QueueLane.Titles, ThreadId = session.ThreadId, OwnerEpoch = session.OwnerEpoch, PayloadJson = "{}" }]
            : []);
        var enqueuer = new RecordingEnqueuer();
        var journal = new RecordingJournal();
        var stream = new RecordingStream();
        var attempts = new InMemoryRunAttemptStore();
        var epochs = new OwnerEpochTracker();
        var time = new FakeTimeProvider(T0);
        var sink = new ExecutionEventSink(attempts, new RunFactRecorder(cancellingFacts), epochs, AlwaysFocusedThreadFocusChecker.Instance,
            stream, journal, null, new ExecutionEventsOptions { BackgroundFlushInterval = null }, time, planner, enqueuer);

        var session = new ProviderSession(Instance, Generation, ThreadId.New(), new OwnerEpoch(1), new ProviderThreadId("n1"), null, T0);
        var runId = RunId.New();
        await sink.IngestAsync(session, Text(session, runId, 0, "answer"), CancellationToken.None);

        await Assert.ThrowsAsync<OperationCanceledException>(() => sink.IngestAsync(session, Completed(session, runId, 1), CancellationToken.None).AsTask());
        Assert.Equal(0, journal.Writes);
        Assert.Empty(stream.Payloads(ExecutionStreamKinds.TurnCompleted));
        Assert.Empty(enqueuer.Requests);

        // Redelivery must resume pending terminal state (NOT enter late-event ignore branch!).
        var retried = await sink.IngestAsync(session, Completed(session, runId, 1), CancellationToken.None);
        Assert.True(retried.IsSuccess);
        Assert.Equal(0, sink.Counters.LateEventsIgnored);
        Assert.Equal(1, journal.Writes);
        Assert.Contains(journal.Frames, f => f.Kind == JournalFrameKind.TurnCompleted);
        Assert.Single(stream.Payloads(ExecutionStreamKinds.TurnCompleted));
        Assert.Single(enqueuer.Requests);
        Assert.Single(await cancellingFacts.QueryAsync(RunFactQuery.All, CancellationToken.None));

        // Part B: Exception thrown by planner on terminal event must NOT mark Terminal early; retry persists frame & effect.
        int planCalls = 0;
        var flakyPlanner = new DelegatePlanner((s, e) =>
        {
            if (e is not ProviderEvent.TurnCompleted)
                return [];
            if (Interlocked.Increment(ref planCalls) == 1)
                throw new InvalidOperationException("planner transient boom");
            return [new OutboxEffectRequest { EffectType = "title.test", Lane = QueueLane.Titles, ThreadId = s.ThreadId, OwnerEpoch = s.OwnerEpoch, PayloadJson = "{}" }];
        });
        var enqueuerB = new RecordingEnqueuer();
        var hB = new SinkHarness(planner: flakyPlanner, enqueuer: enqueuerB);
        var sessionB = hB.Session(ThreadId.New(), new OwnerEpoch(1));
        var runIdB = RunId.New();
        await hB.Sink.IngestAsync(sessionB, Text(sessionB, runIdB, 0, "hello"), CancellationToken.None);

        await Assert.ThrowsAsync<InvalidOperationException>(() => hB.Sink.IngestAsync(sessionB, Completed(sessionB, runIdB, 1), CancellationToken.None).AsTask());
        Assert.Equal(0, hB.Journal.Writes);
        Assert.Empty(enqueuerB.Requests);

        var retriedB = await hB.Sink.IngestAsync(sessionB, Completed(sessionB, runIdB, 1), CancellationToken.None);
        Assert.True(retriedB.IsSuccess);
        Assert.Equal(0, hB.Sink.Counters.LateEventsIgnored);
        Assert.Equal(1, hB.Journal.Writes);
        Assert.Contains(hB.Journal.Frames, f => f.Kind == JournalFrameKind.TurnCompleted);
        Assert.Single(enqueuerB.Requests);
        Assert.Single(await hB.Facts.QueryAsync(RunFactQuery.All, CancellationToken.None));
    }

    [Fact]
    public async Task RRegitcH15_FailedEnqueueResult_DoesNotAdvanceNextEffectIndex_AndRetriesCleanly()
    {
        var planner = new DelegatePlanner((session, e) => e is ProviderEvent.TurnCompleted
            ?
            [
                new OutboxEffectRequest { EffectType = "effect.first", Lane = QueueLane.Titles, ThreadId = session.ThreadId, OwnerEpoch = session.OwnerEpoch, PayloadJson = "{\"i\":0}" },
                new OutboxEffectRequest { EffectType = "effect.second", Lane = QueueLane.Titles, ThreadId = session.ThreadId, OwnerEpoch = session.OwnerEpoch, PayloadJson = "{\"i\":1}" },
            ]
            : []);

        int secondCalls = 0;
        var enqueuer = new RecordingEnqueuer((req, _) =>
        {
            if (req.EffectType == "effect.second" && Interlocked.Increment(ref secondCalls) == 1)
                return ValueTask.FromResult(NoeResult<OutboxEnqueueReceipt>.Failure(NoeErrorCode.RateLimited, "queue saturated"));
            return ValueTask.FromResult(NoeResult<OutboxEnqueueReceipt>.Success(
                new OutboxEnqueueReceipt(req.EffectId!.Value, req.IdempotencyKey ?? $"effect:{req.EffectId!.Value.Value}", req.Lane, "k", null)));
        });

        var h = new SinkHarness(planner: planner, enqueuer: enqueuer);
        var session = h.Session(ThreadId.New(), new OwnerEpoch(1));
        var runId = RunId.New();

        var first = await h.Sink.IngestAsync(session, Completed(session, runId, 0), CancellationToken.None);
        Assert.False(first.IsSuccess);
        Assert.Equal(NoeErrorCode.RateLimited, first.Error!.Code);
        Assert.Equal(0, h.Sink.Counters.Ingested);
        Assert.Equal(2, enqueuer.Requests.Count);

        // Redelivery must NOT re-enqueue effect.first (NextEffectIndex == 1) and must retry effect.second with same EffectId.
        var retry = await h.Sink.IngestAsync(session, Completed(session, runId, 0), CancellationToken.None);
        Assert.True(retry.IsSuccess);
        Assert.Equal(1, h.Sink.Counters.Ingested);
        Assert.Equal(3, enqueuer.Requests.Count);
        Assert.Equal("effect.second", enqueuer.Requests[2].EffectType);
        Assert.Equal(enqueuer.Requests[1].EffectId, enqueuer.Requests[2].EffectId);

        // Subsequent redelivery after completion is rejected as a duplicate.
        var dup = await h.Sink.IngestAsync(session, Completed(session, runId, 0), CancellationToken.None);
        Assert.Equal(NoeErrorCode.Conflict, dup.Error!.Code);
    }

    [Fact]
    public async Task RRegitcH16_SqliteExecutionStateStore_SurvivesRestartWithIdenticalDeterministicEffectIds()
    {
        var dir = Directory.CreateTempSubdirectory("noe-exec-state-");
        try
        {
            var time = new FakeTimeProvider(T0);
            var threadId = new ThreadId("thr-restart-h16");
            var runId = new RunId("run-restart-h16");
            var session = new ProviderSession(Instance, Generation, threadId, new OwnerEpoch(1), new ProviderThreadId("n1"), null, T0);
            var planner = new DelegatePlanner((s, e) => e is ProviderEvent.TurnCompleted
                ? [new OutboxEffectRequest { EffectType = "title.generate", Lane = QueueLane.Titles, ThreadId = s.ThreadId, OwnerEpoch = s.OwnerEpoch, PayloadJson = "{}" }]
                : []);

            EffectId? firstEffectId = null;
            var journal = new RecordingJournal();
            var stream = new RecordingStream();

            // Process 1: ingest seq 0, then seq 1 (TurnCompleted) fails at effect enqueue after persisting durable state.
            {
                var services = new ServiceCollection();
                services.AddSingleton<TimeProvider>(time);
                services.AddNoeSqliteWriters(dir.FullName);
                services.AddNoeQueueEngine();
                services.AddNoeSqliteExecutionStateStore();
                services.AddSingleton<IJournalFrameAppender>(journal);
                services.AddSingleton<IEventStream>(stream);
                services.AddSingleton<IOutboxEffectPlanner>(planner);
                services.AddSingleton<IOutboxEffectEnqueuer>(new RecordingEnqueuer((req, _) =>
                {
                    firstEffectId = req.EffectId;
                    return ValueTask.FromResult(NoeResult<OutboxEnqueueReceipt>.Failure(NoeErrorCode.AuthorityUnavailable, "crash before enqueue"));
                }));
                services.AddNoeExecutionEvents(o =>
                {
                    o.HostOutboxWorkers = false;
                    o.BackgroundFlushInterval = null;
                });

                await using var sp1 = services.BuildServiceProvider(new ServiceProviderOptions { ValidateOnBuild = true });
                var sink1 = sp1.GetRequiredService<ExecutionEventSink>();
                Assert.IsType<SqliteExecutionEventStateStore>(sp1.GetRequiredService<IRunAttemptStore>());
                Assert.IsType<SqliteExecutionEventStateStore>(sp1.GetRequiredService<IRunFactStore>());
                Assert.IsType<SqliteExecutionEventStateStore>(sp1.GetRequiredService<IExecutionPendingEventStore>());

                Assert.True((await sink1.IngestAsync(session, Text(session, runId, 0, "hello"), CancellationToken.None)).IsSuccess);
                var failed = await sink1.IngestAsync(session, Completed(session, runId, 1), CancellationToken.None);
                Assert.False(failed.IsSuccess);
                Assert.NotNull(firstEffectId);
                Assert.Equal(1, journal.Writes);
                Assert.Single(stream.Payloads(ExecutionStreamKinds.TurnCompleted));
            }

            // Process 2 (fresh DI container on same SQLite DB): redeliver seq 1 and verify identical deterministic EffectId
            // and zero duplicate journal writes, stream rows, or run facts!
            var enqueuer2 = new RecordingEnqueuer();
            {
                var services = new ServiceCollection();
                services.AddSingleton<TimeProvider>(time);
                services.AddNoeSqliteWriters(dir.FullName);
                services.AddNoeQueueEngine();
                services.AddSingleton<IJournalFrameAppender>(journal);
                services.AddSingleton<IEventStream>(stream);
                services.AddSingleton<IOutboxEffectPlanner>(planner);
                services.AddSingleton<IOutboxEffectEnqueuer>(enqueuer2);
                services.AddNoeExecutionEvents(o =>
                {
                    o.HostOutboxWorkers = false;
                    o.BackgroundFlushInterval = null;
                });

                await using var sp2 = services.BuildServiceProvider(new ServiceProviderOptions { ValidateOnBuild = true });
                // Auto-selection picks SqliteExecutionEventStateStore when ISqliteWriteExecutor is registered.
                Assert.IsType<SqliteExecutionEventStateStore>(sp2.GetRequiredService<IRunAttemptStore>());

                var sink2 = sp2.GetRequiredService<ExecutionEventSink>();
                var recovered = await sink2.IngestAsync(session, Completed(session, runId, 1), CancellationToken.None);
                Assert.True(recovered.IsSuccess);
                Assert.Equal(1, journal.Writes);
                Assert.Single(stream.Payloads(ExecutionStreamKinds.TurnCompleted));

                var retriedReq = Assert.Single(enqueuer2.Requests);
                Assert.Equal(firstEffectId, retriedReq.EffectId);
                Assert.NotNull(retriedReq.AttemptId);

                // Attempt and fact survived restart in SQLite.
                var attemptsStore = sp2.GetRequiredService<IRunAttemptStore>();
                var factsStore = sp2.GetRequiredService<IRunFactStore>();
                var storedAttempt = await attemptsStore.GetLatestAsync(runId, CancellationToken.None);
                Assert.NotNull(storedAttempt);
                Assert.Equal(RunStatus.Completed, storedAttempt.Attempt.Status);
                Assert.Single(await factsStore.QueryAsync(RunFactQuery.All, CancellationToken.None));

                // Verify deterministic EffectId derivation matches across independent calls.
                Assert.Equal(
                    firstEffectId,
                    ExecutionEventSink.DeriveDeterministicEffectId(storedAttempt.Attempt.AttemptId, runId, session.OwnerEpoch, 1, 0));

                // Verify all 3 tables are STRICT.
                var writer = sp2.GetRequiredService<ISqliteWriteExecutor>();
                foreach (string table in new[] { "execution_attempts_state", "execution_run_facts_state", "execution_pending_events" })
                {
                    long strict = await writer.ExecuteAsync((unit, _) =>
                    {
                        using var cmd = unit.Connection.CreateCommand();
                        cmd.Transaction = unit.Transaction;
                        cmd.CommandText = $"SELECT strict FROM pragma_table_list WHERE name = '{table}'";
                        return ValueTask.FromResult((long)cmd.ExecuteScalar()!);
                    });
                    Assert.Equal(1L, strict);
                }
            }

            // Process 3: another restart still rejects duplicate seq 1 cleanly as Conflict.
            {
                var services = new ServiceCollection();
                services.AddSingleton<TimeProvider>(time);
                services.AddNoeSqliteWriters(dir.FullName);
                services.AddNoeQueueEngine();
                services.AddNoeExecutionEvents(o =>
                {
                    o.HostOutboxWorkers = false;
                    o.BackgroundFlushInterval = null;
                });

                await using var sp3 = services.BuildServiceProvider(new ServiceProviderOptions { ValidateOnBuild = true });
                var sink3 = sp3.GetRequiredService<ExecutionEventSink>();
                var duplicate = await sink3.IngestAsync(session, Completed(session, runId, 1), CancellationToken.None);
                Assert.Equal(NoeErrorCode.Conflict, duplicate.Error!.Code);
            }
        }
        finally
        {
            dir.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task RReldqM5_RetirementWithoutValidAttemptId_DoesNotInterruptNewerSameEpochAttempt()
    {
        var time = new FakeTimeProvider(T0);
        var queue = new FakeQueue(time);
        var attempts = new InMemoryRunAttemptStore();
        var threadId = ThreadId.New();
        var runId = RunId.New();
        var session = new ProviderSession(Instance, Generation, threadId, new OwnerEpoch(1), new ProviderThreadId("native"), null, T0);
        var olderAttempt = NewAttempt(runId, session, attemptNumber: 1, RunStatus.Running);
        var newerAttempt = NewAttempt(runId, session, attemptNumber: 2, RunStatus.Running);
        await attempts.UpsertAsync(new RunAttemptRecord(olderAttempt), CancellationToken.None);
        await attempts.UpsertAsync(new RunAttemptRecord(newerAttempt), CancellationToken.None);

        // Crashed process enqueued a legacy turn effect with NO attemptId in envelope or payload.
        var crashed = new OutboxHarness(queue: queue, time: time);
        var legacyRequest = crashed.Request(QueueLane.Turns, threadId, new OwnerEpoch(1), runId) with
        {
            AttemptId = null,
            PayloadJson = "{\"legacy\":true}",
        };
        await crashed.Outbox.EnqueueAsync(legacyRequest, CancellationToken.None);

        var restarted = new OutboxHarness(queue: queue, time: time, attempts: attempts);
        var report = await restarted.Outbox.RetireStaleIncarnationsAsync(CancellationToken.None);

        // Effect is retired & recorded, yet neither attempt (especially newerAttempt) is interrupted!
        Assert.Equal(1, report.Retired);
        Assert.Single(restarted.Outbox.Retirements.Snapshot());
        Assert.Equal(RunStatus.Running, (await attempts.GetAsync(olderAttempt.AttemptId, CancellationToken.None))!.Attempt.Status);
        Assert.Equal(RunStatus.Running, (await attempts.GetAsync(newerAttempt.AttemptId, CancellationToken.None))!.Attempt.Status);

        // Now enqueue a typed AttemptId effect for olderAttempt: envelope metadata persists attemptId and interrupts ONLY olderAttempt.
        var typedRequest = crashed.Request(QueueLane.Turns, threadId, new OwnerEpoch(1), runId) with
        {
            AttemptId = olderAttempt.AttemptId,
            PayloadJson = "{\"step\":1}",
        };
        await crashed.Outbox.EnqueueAsync(typedRequest, CancellationToken.None);
        var persistedItem = queue.Snapshot().Last();
        Assert.True(OutboxEnvelope.TryParse(persistedItem.Request.PayloadJson, out var parsedEnvelope));
        Assert.Equal(olderAttempt.AttemptId, parsedEnvelope.AttemptId);

        var typedReport = await restarted.Outbox.RetireStaleIncarnationsAsync(CancellationToken.None);
        Assert.Equal(1, typedReport.Retired);
        Assert.Equal(RunStatus.Interrupted, (await attempts.GetAsync(olderAttempt.AttemptId, CancellationToken.None))!.Attempt.Status);
        Assert.Equal(RunStatus.Running, (await attempts.GetAsync(newerAttempt.AttemptId, CancellationToken.None))!.Attempt.Status);
    }

    [Fact]
    public async Task RReexec2_DiResolution_DoesNotEagerlyResolveSqliteWriteExecutor()
    {
        int writerFactoryCalls = 0;
        var time = new FakeTimeProvider(T0);
        var queue = new FakeQueue(time);
        var services = new ServiceCollection();
        services.AddSingleton<TimeProvider>(time);
        services.AddSingleton<INoeQueue>(queue);
        services.AddSingleton<IThreadOwnershipProvider>(Substitute.For<IThreadOwnershipProvider>());
        services.AddSingleton<ISessionBridgeDispatcher>(Substitute.For<ISessionBridgeDispatcher>());
        services.AddSingleton<ISqliteWriteExecutor>(_ =>
        {
            Interlocked.Increment(ref writerFactoryCalls);
            throw new InvalidOperationException("ISqliteWriteExecutor must not be resolved during DI construction.");
        });
        services.AddNoeExecutionEvents(o =>
        {
            o.HostOutboxWorkers = true;
            o.BackgroundFlushInterval = null;
        });
        services.AddNoeCommandAdmission(new PeerId("local"), () => new AuthorityTerm(1));

        await using var sp = services.BuildServiceProvider(new ServiceProviderOptions { ValidateOnBuild = true });

        // Resolving hosted services and execution singletons must never touch ISqliteWriteExecutor.
        var hostedServices = sp.GetServices<IHostedService>().ToList();
        Assert.Contains(hostedServices, static s => s is FourLaneOutboxHostedService);
        Assert.Contains(hostedServices, static s => s is SqliteCommandReceiptStore);
        var attemptStore = sp.GetRequiredService<IRunAttemptStore>();
        Assert.IsType<SqliteExecutionEventStateStore>(attemptStore);
        Assert.IsType<SqliteExecutionEventStateStore>(sp.GetRequiredService<IRunFactStore>());
        Assert.IsType<SqliteExecutionEventStateStore>(sp.GetRequiredService<IExecutionPendingEventStore>());
        _ = sp.GetRequiredService<ExecutionEventSink>();
        var outbox = sp.GetRequiredService<FourLaneOutbox>();
        _ = sp.GetRequiredService<AdmittedCommandDispatcher>();
        Assert.Equal(0, Volatile.Read(ref writerFactoryCalls));

        // First operational method resolves the writer lazily.
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            attemptStore.GetLatestAsync(RunId.New(), CancellationToken.None).AsTask());
        Assert.Equal(1, Volatile.Read(ref writerFactoryCalls));

        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            outbox.RetireStaleIncarnationsAsync(CancellationToken.None).AsTask());
    }

    [Fact]
    public async Task RReexec2_PostRestartPendingDrain_RejectsLaterSequenceUntilRedeliveredAndPlansEffects()
    {
        var time = new FakeTimeProvider(T0);
        var threadId = ThreadId.New();
        var runId = RunId.New();
        var session = new ProviderSession(Instance, Generation, threadId, new OwnerEpoch(1), new ProviderThreadId("n1"), null, T0);
        var attempt = NewAttempt(runId, session, attemptNumber: 1, RunStatus.Running);
        var attempts = new InMemoryRunAttemptStore();
        await attempts.UpsertAsync(new RunAttemptRecord(attempt), CancellationToken.None);
        var facts = new InMemoryRunFactStore();
        var pendingStore = new InMemoryPendingEventStore();
        var enqueuer = new RecordingEnqueuer();
        var planner = new DelegatePlanner((s, e) => e is ProviderEvent.TurnCompleted
            ? [new OutboxEffectRequest { EffectType = "title.generate", Lane = QueueLane.Titles, ThreadId = s.ThreadId, OwnerEpoch = s.OwnerEpoch, PayloadJson = "{}" }]
            : []);

        // Persist a pending terminal event at seq 1 with Completed = Built (before EffectsPrepared),
        // simulating a crash right after persisting PendingEvent and before planning effects.
        await pendingStore.SaveAsync(new ExecutionRunStateSnapshot(
            threadId,
            runId,
            session.OwnerEpoch,
            attempt.AttemptId,
            LastSequence: 0,
            LastIngestSeq: 1,
            IsTerminal: false,
            Pending: new ExecutionPendingEventSnapshot(
                attempt.AttemptId,
                Sequence: 1,
                IngestSeq: 2,
                OccurredAt: T0,
                CompletedStages: 1, // ProcessingStages.Built
                Terminal: new ExecutionPendingTerminalState(
                    RunStatus.Completed, null, null, TokenUsage.Zero, ToolCallCount: 0, CompactionCount: 0, Generation),
                UnwrittenFrames: [],
                PendingAppends: [],
                NextAppendIndex: 0,
                PlannedEffects: [],
                NextEffectIndex: 0),
            UpdatedAt: T0), CancellationToken.None);

        // Fresh post-restart sink (no in-memory Session/Event for pending seq 1).
        var sink = new ExecutionEventSink(
            attempts,
            new RunFactRecorder(facts),
            new OwnerEpochTracker(),
            AlwaysFocusedThreadFocusChecker.Instance,
            options: new ExecutionEventsOptions { BackgroundFlushInterval = null },
            timeProvider: time,
            planner: planner,
            enqueuer: enqueuer,
            pendingStore: pendingStore);

        // Higher sequence (seq 2) arriving before seq 1 is redelivered must fail with retryable Conflict
        // and must NOT skip _planner.Plan or mark EffectsPrepared complete.
        var premature = await sink.IngestAsync(session, Completed(session, runId, 2), CancellationToken.None);
        Assert.False(premature.IsSuccess);
        Assert.Equal(NoeErrorCode.Conflict, premature.Error!.Code);
        Assert.Empty(enqueuer.Requests);
        var stillPending = await pendingStore.GetAsync(threadId, runId, CancellationToken.None);
        Assert.NotNull(stillPending?.Pending);
        Assert.Equal(1, stillPending.Pending.CompletedStages);

        // Redelivering pending seq 1 supplies (session, providerEvent), plans & enqueues effects, and clears pending state.
        var redelivered = await sink.IngestAsync(session, Completed(session, runId, 1), CancellationToken.None);
        Assert.True(redelivered.IsSuccess);
        var planned = Assert.Single(enqueuer.Requests);
        Assert.Equal("title.generate", planned.EffectType);
        Assert.Equal(attempt.AttemptId, planned.AttemptId);
        var cleared = await pendingStore.GetAsync(threadId, runId, CancellationToken.None);
        Assert.NotNull(cleared);
        Assert.Null(cleared.Pending);
        Assert.True(cleared.IsTerminal);
        Assert.Equal(1, cleared.LastSequence);
    }

    [Fact]
    public async Task RReexec2_FreshLeaseStolenBeforeDispatch_IsRejectedWithoutInvokingHandler()
    {
        var time = new FakeTimeProvider(T0);
        var queue = new FakeQueue(time);
        var o = new OutboxHarness(queue: queue, time: time);
        await o.Outbox.EnqueueAsync(o.Request(QueueLane.Turns, ThreadId.New(), new OwnerEpoch(1)), CancellationToken.None);

        // Freshly dequeued lease: remaining visibility is 100% (> VisibilityTimeout / 2).
        var freshLease = Assert.Single(await queue.DequeueAsync(
            FourLaneOutbox.QueueName, QueueLane.Turns, 1, o.Outbox.Options.VisibilityTimeout, CancellationToken.None));
        Assert.True(freshLease.LeaseExpiresAt - time.GetUtcNow() > o.Outbox.Options.VisibilityTimeout / 2);

        // Simulate external steal/replacement so ExtendAsync returns false without advancing time.
        var stolenLease = freshLease with { LeaseToken = freshLease.LeaseToken + 77 };

        var outcome = await o.Outbox.ProcessLeaseAsync(stolenLease, CancellationToken.None);
        Assert.Equal(OutboxDispatchOutcome.LeaseLost, outcome);
        Assert.Empty(o.Handler(QueueLane.Turns).Dispatched);
    }

    [Fact]
    public async Task RReexec3M2_AddNoeExecutionEvents_WithoutServiceProviderIsService_SelectsSqliteStore()
    {
        var dir = Directory.CreateTempSubdirectory("noe-exec-m2-");
        try
        {
            var services = new ServiceCollection();
            services.AddSingleton<TimeProvider>(new FakeTimeProvider(T0));
            services.AddNoeSqliteWriters(dir.FullName);
            services.AddNoeQueueEngine();
            services.AddNoeExecutionEvents(o => o.HostOutboxWorkers = false);

            var optionalStoreDescriptor = Assert.Single(services,
                d => d.ServiceType.Name == "OptionalSqliteExecutionStateStore" && d.ImplementationFactory is not null);

            // Part A: standard DI provider WITH IServiceProviderIsService stays 100% lazy (no eager ISqliteWriteExecutor call).
            int eagerWriterCalls = 0;
            var lazyServices = new ServiceCollection();
            lazyServices.AddSingleton<TimeProvider>(new FakeTimeProvider(T0));
            lazyServices.AddSingleton<ISqliteWriteExecutor>(_ =>
            {
                Interlocked.Increment(ref eagerWriterCalls);
                return Substitute.For<ISqliteWriteExecutor>();
            });
            lazyServices.AddNoeExecutionEvents(o => o.HostOutboxWorkers = false);
            await using (var sp = lazyServices.BuildServiceProvider())
            {
                var attemptStore = sp.GetRequiredService<IRunAttemptStore>();
                Assert.IsType<SqliteExecutionEventStateStore>(attemptStore);
                Assert.Equal(0, Volatile.Read(ref eagerWriterCalls));
            }

            // Part B: minimal custom IServiceProvider lacking IServiceProviderIsService still picks SqliteExecutionEventStateStore.
            await using var realSp = services.BuildServiceProvider();
            var minimalWithWriter = new MinimalServiceProviderWithoutIsService(realSp, includeWriter: true);
            var optionalWithWriter = optionalStoreDescriptor.ImplementationFactory!(minimalWithWriter);
            var storeProp = optionalWithWriter.GetType().GetProperty("Store")!;
            Assert.IsType<SqliteExecutionEventStateStore>(storeProp.GetValue(optionalWithWriter));

            // Part C: minimal custom IServiceProvider lacking both IServiceProviderIsService and ISqliteWriteExecutor falls back cleanly.
            var minimalWithoutWriter = new MinimalServiceProviderWithoutIsService(realSp, includeWriter: false);
            var optionalWithoutWriter = optionalStoreDescriptor.ImplementationFactory!(minimalWithoutWriter);
            Assert.Null(storeProp.GetValue(optionalWithoutWriter));
        }
        finally
        {
            dir.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task RReexec3L5_LeaseKeeper_GuardsOverlappingExtendAndMonotonicExpiry()
    {
        // Part A: EnsureValidBeforeDispatchAsync waits on an in-flight Tick ExtendAsync instead of overlapping.
        var time = new FakeTimeProvider(T0);
        var visibility = TimeSpan.FromSeconds(10);
        var queue = new ControlledExtendQueue(time);
        var options = new FourLaneOutboxOptions
        {
            VisibilityTimeout = visibility,
            Control = new OutboxLaneLimits(Soft: 1, HardCap: 1, SlotWait: TimeSpan.FromSeconds(5)),
        };

        var permitHeld = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releasePermit = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        int call = 0;
        var outbox = new FourLaneOutbox(
            queue,
            new OutboxEffectHandlerRegistry([
                new RecordingHandler("control.test", async (_, ct) =>
                {
                    if (Interlocked.Increment(ref call) == 1)
                    {
                        permitHeld.TrySetResult();
                        await releasePermit.Task.WaitAsync(ct);
                    }
                    return OutboxEffectResult.Success;
                }),
            ]),
            ProcessIncarnation.Boot(time),
            new OwnerEpochTracker(),
            options,
            timeProvider: time);

        await outbox.EnqueueAsync(new OutboxEffectRequest
        {
            EffectType = "control.test",
            Lane = QueueLane.Control,
            ThreadId = ThreadId.New(),
            OwnerEpoch = new OwnerEpoch(1),
            PayloadJson = "{}",
        }, CancellationToken.None);
        await outbox.EnqueueAsync(new OutboxEffectRequest
        {
            EffectType = "control.test",
            Lane = QueueLane.Control,
            ThreadId = ThreadId.New(),
            OwnerEpoch = new OwnerEpoch(1),
            PayloadJson = "{}",
        }, CancellationToken.None);

        var leases = await queue.DequeueAsync(FourLaneOutbox.QueueName, QueueLane.Control, 2, visibility, CancellationToken.None);
        Assert.Equal(2, leases.Count);

        var firstTask = outbox.ProcessLeaseAsync(leases[0], CancellationToken.None).AsTask();
        await permitHeld.Task.WaitAsync(TimeSpan.FromSeconds(5));

        var tickStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var tickRelease = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        queue.OnExtendAsync = async (lease, _) =>
        {
            if (lease.Id == leases[1].Id)
            {
                tickStarted.TrySetResult();
                return await tickRelease.Task;
            }
            return true;
        };

        var secondTask = outbox.ProcessLeaseAsync(leases[1], CancellationToken.None).AsTask();
        await WaitUntilAsync(() => outbox.GetLaneSnapshot(QueueLane.Control).WaitingForPermit == 1, "second lease waiting for permit");

        // Trigger Tick() on second lease's LeaseKeeper while it is waiting for the permit.
        time.Advance(visibility / 2);
        await tickStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));

        // Release first lease so second enters EnsureValidBeforeDispatchAsync while Tick()'s ExtendAsync is in flight.
        releasePermit.TrySetResult();
        await firstTask.WaitAsync(TimeSpan.FromSeconds(5));
        await Task.Delay(50);

        Assert.Equal(1, queue.MaxConcurrentExtends);
        Assert.Equal(1, queue.ExtendCallsFor(leases[1].Id));
        Assert.False(secondTask.IsCompleted);

        tickRelease.TrySetResult(true);
        Assert.Equal(OutboxDispatchOutcome.Acked, await secondTask.WaitAsync(TimeSpan.FromSeconds(5)));
        Assert.Equal(1, queue.MaxConcurrentExtends);

        // Part B: If Tick()'s in-flight ExtendAsync returns false, EnsureValidBeforeDispatchAsync fails closed without re-extending.
        var lostTickStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var lostTickRelease = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var holdPermit = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var dropPermit = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        int lostDispatches = 0;
        var outboxB = new FourLaneOutbox(
            queue,
            new OutboxEffectHandlerRegistry([
                new RecordingHandler("control.lost", async (_, ct) =>
                {
                    if (Interlocked.Increment(ref lostDispatches) == 1)
                    {
                        holdPermit.TrySetResult();
                        await dropPermit.Task.WaitAsync(ct);
                    }
                    return OutboxEffectResult.Success;
                }),
            ]),
            ProcessIncarnation.Boot(time),
            new OwnerEpochTracker(),
            options,
            timeProvider: time);

        await outboxB.EnqueueAsync(new OutboxEffectRequest
        {
            EffectType = "control.lost",
            Lane = QueueLane.Control,
            ThreadId = ThreadId.New(),
            OwnerEpoch = new OwnerEpoch(1),
            PayloadJson = "{}",
        }, CancellationToken.None);
        await outboxB.EnqueueAsync(new OutboxEffectRequest
        {
            EffectType = "control.lost",
            Lane = QueueLane.Control,
            ThreadId = ThreadId.New(),
            OwnerEpoch = new OwnerEpoch(1),
            PayloadJson = "{}",
        }, CancellationToken.None);

        var lostLeases = await queue.DequeueAsync(FourLaneOutbox.QueueName, QueueLane.Control, 2, visibility, CancellationToken.None);
        queue.OnExtendAsync = async (lease, _) =>
        {
            if (lease.Id == lostLeases[1].Id)
            {
                lostTickStarted.TrySetResult();
                return await lostTickRelease.Task;
            }
            return true;
        };

        var holderB = outboxB.ProcessLeaseAsync(lostLeases[0], CancellationToken.None).AsTask();
        await holdPermit.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var loserB = outboxB.ProcessLeaseAsync(lostLeases[1], CancellationToken.None).AsTask();
        await WaitUntilAsync(() => outboxB.GetLaneSnapshot(QueueLane.Control).WaitingForPermit == 1, "loser lease waiting for permit");

        time.Advance(visibility / 2);
        await lostTickStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        dropPermit.TrySetResult();
        await holderB.WaitAsync(TimeSpan.FromSeconds(5));
        await Task.Delay(50);

        lostTickRelease.TrySetResult(false);
        Assert.Equal(OutboxDispatchOutcome.LeaseLost, await loserB.WaitAsync(TimeSpan.FromSeconds(5)));
        Assert.Equal(1, lostDispatches);
        Assert.Equal(1, queue.ExtendCallsFor(lostLeases[1].Id));

        // Part C: _expiresAtMs is strictly monotonic even if clock steps backward between replies.
        var clock = new MutableTimeProvider(T0);
        var keeperQueue = new ControlledExtendQueue(clock) { OnExtendAsync = (_, _) => Task.FromResult(true) };
        var keeperLease = new QueueLease(
            999, 999, FourLaneOutbox.QueueName, QueueLane.Turns, "{}", Sha256Digest.Compute("{}"),
            1, 3, 1, "test", T0 + TimeSpan.FromSeconds(30), null, null, default);
        var keeperType = typeof(FourLaneOutbox).GetNestedType("LeaseKeeper", BindingFlags.NonPublic)!;
        using var keeper = (IDisposable)Activator.CreateInstance(keeperType, keeperQueue, keeperLease, TimeSpan.FromSeconds(30), clock)!;
        var ensureMethod = keeperType.GetMethod("EnsureValidBeforeDispatchAsync")!;
        var expiresProp = keeperType.GetProperty("ExpiresAt")!;

        clock.Now = T0 + TimeSpan.FromSeconds(20);
        Assert.True(await (ValueTask<bool>)ensureMethod.Invoke(keeper, [CancellationToken.None])!);
        var highWater = (DateTimeOffset)expiresProp.GetValue(keeper)!;
        Assert.Equal(T0 + TimeSpan.FromSeconds(50), highWater);

        // Simulate an earlier reply arriving after a later one (clock moves back 10s).
        clock.Now = T0 + TimeSpan.FromSeconds(10);
        Assert.True(await (ValueTask<bool>)ensureMethod.Invoke(keeper, [CancellationToken.None])!);
        Assert.Equal(highWater, (DateTimeOffset)expiresProp.GetValue(keeper)!);
    }

    private sealed class MinimalServiceProviderWithoutIsService(IServiceProvider inner, bool includeWriter) : IServiceProvider
    {
        public object? GetService(Type serviceType)
        {
            if (serviceType == typeof(IServiceProviderIsService))
                return null;
            if (!includeWriter && serviceType == typeof(ISqliteWriteExecutor))
                return null;
            return inner.GetService(serviceType);
        }
    }

    private sealed class MutableTimeProvider(DateTimeOffset now) : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = now;
        public override DateTimeOffset GetUtcNow() => Now;
    }

    private sealed class ControlledExtendQueue(TimeProvider time) : INoeQueue
    {
        private readonly FakeQueue _inner = new(time);
        private readonly ConcurrentDictionary<long, int> _extendCalls = new();
        private int _activeExtends;
        private int _maxConcurrentExtends;

        public Func<QueueLease, CancellationToken, Task<bool>>? OnExtendAsync { get; set; }
        public int MaxConcurrentExtends => Volatile.Read(ref _maxConcurrentExtends);
        public int ExtendCallsFor(long leaseId) => _extendCalls.GetValueOrDefault(leaseId);

        public ValueTask<EnqueueResult> EnqueueAsync(QueueName queue, EnqueueRequest request, CancellationToken ct) =>
            _inner.EnqueueAsync(queue, request, ct);
        public ValueTask<IReadOnlyList<EnqueueResult>> EnqueueBatchAsync(QueueName queue, IReadOnlyList<EnqueueRequest> batch, CancellationToken ct) =>
            _inner.EnqueueBatchAsync(queue, batch, ct);
        public void Enqueue(IWriteUnit unit, QueueName queue, EnqueueRequest request) =>
            _inner.Enqueue(unit, queue, request);
        public ValueTask<IReadOnlyList<QueueLease>> DequeueAsync(QueueName queue, QueueLane lane, int max, TimeSpan visibility, CancellationToken ct) =>
            _inner.DequeueAsync(queue, lane, max, visibility, ct);
        public IAsyncEnumerable<QueueLease> ConsumeAsync(QueueName queue, QueueLane lane, ConsumeOptions options, CancellationToken ct) =>
            _inner.ConsumeAsync(queue, lane, options, ct);
        public ValueTask<bool> AckAsync(QueueLease lease, CancellationToken ct) =>
            _inner.AckAsync(lease, ct);
        public ValueTask<NackOutcome> NackAsync(QueueLease lease, QueueFailure failure, CancellationToken ct) =>
            _inner.NackAsync(lease, failure, ct);
        public ValueTask<bool> CancelByKeyAsync(QueueName queue, string idempotencyKey, CancellationToken ct) =>
            _inner.CancelByKeyAsync(queue, idempotencyKey, ct);

        public async ValueTask<bool> ExtendAsync(QueueLease lease, TimeSpan visibility, CancellationToken ct)
        {
            _extendCalls.AddOrUpdate(lease.Id, 1, static (_, c) => c + 1);
            int active = Interlocked.Increment(ref _activeExtends);
            int seen;
            do
            {
                seen = Volatile.Read(ref _maxConcurrentExtends);
            } while (active > seen && Interlocked.CompareExchange(ref _maxConcurrentExtends, active, seen) != seen);

            try
            {
                if (OnExtendAsync is not null)
                    return await OnExtendAsync(lease, ct);
                return await _inner.ExtendAsync(lease, visibility, ct);
            }
            finally
            {
                Interlocked.Decrement(ref _activeExtends);
            }
        }
    }

    private sealed class InMemoryPendingEventStore : IExecutionPendingEventStore
    {
        private readonly ConcurrentDictionary<(ThreadId, RunId), ExecutionRunStateSnapshot> _items = new();

        public ValueTask<ExecutionRunStateSnapshot?> GetAsync(ThreadId threadId, RunId runId, CancellationToken ct) =>
            ValueTask.FromResult(_items.GetValueOrDefault((threadId, runId)));

        public ValueTask SaveAsync(ExecutionRunStateSnapshot snapshot, CancellationToken ct)
        {
            _items[(snapshot.ThreadId, snapshot.RunId)] = snapshot;
            return ValueTask.CompletedTask;
        }
    }

    private sealed class CancellingFactStore(IRunFactStore inner, Func<bool> shouldCancel) : IRunFactStore
    {
        public ValueTask<bool> AppendAsync(RunFactRecord record, CancellationToken ct)
        {
            if (shouldCancel())
                throw new OperationCanceledException("simulated cancellation during fact recording");
            return inner.AppendAsync(record, ct);
        }

        public ValueTask<IReadOnlyList<RunFactRecord>> QueryAsync(RunFactQuery query, CancellationToken ct) =>
            inner.QueryAsync(query, ct);
    }

    private sealed class SinkHarness
    {
        public SinkHarness(IOutboxEffectPlanner? planner = null, IOutboxEffectEnqueuer? enqueuer = null)
        {
            Sink = new ExecutionEventSink(Attempts, new RunFactRecorder(Facts), Epochs, Focus, Stream, Journal, Scopes,
                new ExecutionEventsOptions { BackgroundFlushInterval = null }, Time, planner, enqueuer);
        }

        public FakeTimeProvider Time { get; } = new(T0);
        public RecordingStream Stream { get; } = new();
        public RecordingJournal Journal { get; } = new();
        public FocusSet Focus { get; } = new();
        public InMemoryThreadStreamScopeRegistry Scopes { get; } = new();
        public InMemoryRunAttemptStore Attempts { get; } = new();
        public InMemoryRunFactStore Facts { get; } = new();
        public OwnerEpochTracker Epochs { get; } = new();
        public ExecutionEventSink Sink { get; }

        public ProviderSession Session(ThreadId threadId, OwnerEpoch epoch) =>
            new(Instance, Generation, threadId, epoch, new ProviderThreadId("native-1"), null, T0);
    }

    private sealed class OutboxHarness
    {
        private readonly Dictionary<QueueLane, RecordingHandler> _handlers = [];

        public OutboxHarness(
            FourLaneOutboxOptions? options = null,
            Func<OutboxEffectContext, CancellationToken, ValueTask<OutboxEffectResult>>? control = null,
            Func<OutboxEffectContext, CancellationToken, ValueTask<OutboxEffectResult>>? turns = null,
            Func<OutboxEffectContext, CancellationToken, ValueTask<OutboxEffectResult>>? housekeeping = null,
            FakeQueue? queue = null,
            FakeTimeProvider? time = null,
            IRunAttemptStore? attempts = null,
            ProcessIncarnation? incarnation = null,
            string? extraEffectType = null)
        {
            Time = time ?? new FakeTimeProvider(T0);
            Queue = queue ?? new FakeQueue(Time);
            Incarnation = incarnation ?? ProcessIncarnation.Boot(TimeProvider.System);
            _handlers[QueueLane.Control] = new RecordingHandler("control.test", control);
            _handlers[QueueLane.Turns] = new RecordingHandler("turn.test", turns);
            _handlers[QueueLane.Titles] = new RecordingHandler("title.test", null);
            _handlers[QueueLane.Housekeeping] = new RecordingHandler("housekeeping.test", housekeeping);
            var registry = new OutboxEffectHandlerRegistry(_handlers.Values);
            if (extraEffectType is not null)
                registry.Register(new RecordingHandler(extraEffectType, null));
            Outbox = new FourLaneOutbox(Queue, registry, Incarnation, Epochs, options, null, attempts, Time);
        }

        public FakeTimeProvider Time { get; }
        public FakeQueue Queue { get; }
        public ProcessIncarnation Incarnation { get; }
        public OwnerEpochTracker Epochs { get; } = new();
        public FourLaneOutbox Outbox { get; }
        public int TotalDispatched => _handlers.Values.Sum(h => h.Dispatched.Count);

        public RecordingHandler Handler(QueueLane lane) => _handlers[lane];

        public OutboxEffectRequest Request(QueueLane lane, ThreadId threadId, OwnerEpoch epoch, RunId? runId = null, bool foreground = false) => new()
        {
            EffectType = _handlers.GetValueOrDefault(lane)?.EffectType ?? "control.test",
            Lane = lane,
            ThreadId = threadId,
            OwnerEpoch = epoch,
            RunId = runId,
            Foreground = foreground,
            PayloadJson = "{\"n\":1}",
        };
    }

    private sealed class RecordingHandler(string effectType, Func<OutboxEffectContext, CancellationToken, ValueTask<OutboxEffectResult>>? body)
        : IOutboxEffectHandler
    {
        public ConcurrentQueue<OutboxEffectContext> Dispatched { get; } = new();
        public string EffectType => effectType;

        public ValueTask<OutboxEffectResult> HandleAsync(OutboxEffectContext context, CancellationToken ct)
        {
            Dispatched.Enqueue(context);
            return body is null ? ValueTask.FromResult(OutboxEffectResult.Success) : body(context, ct);
        }
    }

    private sealed class FocusSet : IThreadFocusChecker
    {
        public ConcurrentBag<ThreadId> Focused { get; } = [];
        public bool HasFocusedViewer(ThreadId threadId) => Focused.Contains(threadId);
    }

    private sealed class RecordingJournal : IJournalFrameAppender
    {
        private readonly Lock _gate = new();
        private readonly List<IReadOnlyList<JournalFrameDraft>> _batches = [];
        private long _seq;

        public int Writes
        {
            get
            {
                lock (_gate)
                    return _batches.Count;
            }
        }

        public IReadOnlyList<IReadOnlyList<JournalFrameDraft>> Batches
        {
            get
            {
                lock (_gate)
                    return [.. _batches];
            }
        }

        public IReadOnlyList<JournalFrameDraft> Frames => [.. Batches.SelectMany(b => b)];

        public Func<IReadOnlyList<JournalFrameDraft>, CancellationToken, Task>? OnAppend { get; set; }

        public async ValueTask<long> AppendAsync(IReadOnlyList<JournalFrameDraft> frames, CancellationToken ct)
        {
            if (OnAppend is not null)
                await OnAppend(frames, ct);
            lock (_gate)
            {
                _batches.Add([.. frames]);
                _seq += frames.Count;
                return _seq;
            }
        }
    }

    private sealed class DelegatePlanner(Func<ProviderSession, ProviderEvent, IReadOnlyList<OutboxEffectRequest>> plan) : IOutboxEffectPlanner
    {
        public IReadOnlyList<OutboxEffectRequest> Plan(ProviderSession session, ProviderEvent providerEvent) => plan(session, providerEvent);
    }

    private sealed class RecordingEnqueuer(Func<OutboxEffectRequest, CancellationToken, ValueTask<NoeResult<OutboxEnqueueReceipt>>>? body = null)
        : IOutboxEffectEnqueuer
    {
        public List<OutboxEffectRequest> Requests { get; } = [];

        public ValueTask<NoeResult<OutboxEnqueueReceipt>> EnqueueAsync(OutboxEffectRequest request, CancellationToken ct)
        {
            Requests.Add(request);
            if (body is not null)
                return body(request, ct);
            var id = request.EffectId ?? EffectId.New();
            return ValueTask.FromResult(NoeResult<OutboxEnqueueReceipt>.Success(
                new OutboxEnqueueReceipt(id, request.IdempotencyKey ?? $"effect:{id.Value}", request.Lane, "k", null)));
        }
    }

    private sealed class RecordingStream : IEventStream
    {
        private readonly ConcurrentQueue<StreamAppend> _appends = new();
        private long _seq;

        public IReadOnlyList<StreamAppend> Appends => [.. _appends];
        public long RetentionFloor => 0;

        public IReadOnlyList<JsonElement> Payloads(string kind) =>
            [.. _appends.Where(a => a.Kind == kind).Select(a => JsonDocument.Parse(a.PayloadJson).RootElement.Clone())];

        public void Append(IStreamWriteUnit unit, StreamAppend append) => _appends.Enqueue(append);

        public ValueTask<long> AppendAsync(StreamAppend append, CancellationToken ct)
        {
            _appends.Enqueue(append);
            return ValueTask.FromResult(Interlocked.Increment(ref _seq));
        }

        public IAsyncEnumerable<StreamBatch> SubscribeAsync(StreamSubscription subscription, long afterSeq, CancellationToken ct) =>
            throw new NotSupportedException();
    }

    /// <summary>In-memory queue with the §5.5 semantics: lane-aware, priority then FIFO, queue-wide ordering groups.</summary>
    private sealed class FakeQueue(TimeProvider time) : INoeQueue
    {
        private readonly Lock _gate = new();
        private readonly List<Item> _items = [];
        private long _nextId;
        private long _nextToken;
        private TaskCompletionSource _signal = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public sealed class Item
        {
            public required long Id { get; init; }
            public required QueueName Queue { get; init; }
            public required QueueLane Lane { get; init; }
            public required EnqueueRequest Request { get; init; }
            public QueueStatus Status { get; set; } = QueueStatus.Ready;
            public int Attempts { get; set; }
            public DateTimeOffset VisibleAt { get; set; }
            public long LeaseToken { get; set; }
            public QueueFailure? LastFailure { get; set; }
        }

        public IReadOnlyList<Item> Snapshot()
        {
            lock (_gate)
                return [.. _items];
        }

        public ValueTask<EnqueueResult> EnqueueAsync(QueueName queue, EnqueueRequest request, CancellationToken ct) =>
            ValueTask.FromResult(EnqueueCore(queue, request));

        public ValueTask<IReadOnlyList<EnqueueResult>> EnqueueBatchAsync(QueueName queue, IReadOnlyList<EnqueueRequest> batch, CancellationToken ct) =>
            ValueTask.FromResult<IReadOnlyList<EnqueueResult>>([.. batch.Select(r => EnqueueCore(queue, r))]);

        public void Enqueue(IWriteUnit unit, QueueName queue, EnqueueRequest request) => EnqueueCore(queue, request);

        public ValueTask<IReadOnlyList<QueueLease>> DequeueAsync(QueueName queue, QueueLane lane, int max, TimeSpan visibility, CancellationToken ct)
        {
            lock (_gate)
                return ValueTask.FromResult<IReadOnlyList<QueueLease>>(DequeueLocked(queue, lane, max, visibility, "test"));
        }

        public async IAsyncEnumerable<QueueLease> ConsumeAsync(QueueName queue, QueueLane lane, ConsumeOptions options,
            [EnumeratorCancellation] CancellationToken ct)
        {
            while (true)
            {
                ct.ThrowIfCancellationRequested();
                IReadOnlyList<QueueLease> leases;
                Task signal;
                lock (_gate)
                {
                    signal = _signal.Task;
                    leases = DequeueLocked(queue, lane, options.MaxBatch, options.VisibilityTimeout, options.OwnerId ?? "consumer");
                }

                foreach (var lease in leases)
                    yield return lease;
                if (leases.Count == 0)
                    await signal.WaitAsync(ct);
            }
        }

        public ValueTask<bool> AckAsync(QueueLease lease, CancellationToken ct)
        {
            lock (_gate)
            {
                var item = Leased(lease);
                if (item is null)
                    return ValueTask.FromResult(false);
                item.Status = QueueStatus.Completed;
                SignalLocked();
                return ValueTask.FromResult(true);
            }
        }

        public ValueTask<NackOutcome> NackAsync(QueueLease lease, QueueFailure failure, CancellationToken ct)
        {
            lock (_gate)
            {
                var item = Leased(lease);
                if (item is null)
                    return ValueTask.FromResult(NackOutcome.LeaseLost);
                item.LastFailure = failure;
                if (failure.Permanent || item.Attempts >= item.Request.MaxAttempts)
                {
                    item.Status = QueueStatus.Dead;
                    SignalLocked();
                    return ValueTask.FromResult(NackOutcome.DeadLettered);
                }
                item.Status = QueueStatus.Ready;
                item.VisibleAt = time.GetUtcNow() + (failure.RetryAfter ?? TimeSpan.Zero);
                SignalLocked();
                return ValueTask.FromResult(NackOutcome.Requeued);
            }
        }

        public ValueTask<bool> ExtendAsync(QueueLease lease, TimeSpan visibility, CancellationToken ct)
        {
            lock (_gate)
                return ValueTask.FromResult(Leased(lease) is not null);
        }

        public ValueTask<bool> CancelByKeyAsync(QueueName queue, string idempotencyKey, CancellationToken ct)
        {
            lock (_gate)
            {
                var item = _items.FirstOrDefault(i => i.Queue == queue && i.Request.IdempotencyKey == idempotencyKey && i.Status == QueueStatus.Ready);
                if (item is null)
                    return ValueTask.FromResult(false);
                item.Status = QueueStatus.Cancelled;
                SignalLocked();
                return ValueTask.FromResult(true);
            }
        }

        private EnqueueResult EnqueueCore(QueueName queue, EnqueueRequest request)
        {
            var digest = Sha256Digest.Compute(request.PayloadJson);
            lock (_gate)
            {
                if (request.IdempotencyKey is { } key && _items.FirstOrDefault(i => i.Queue == queue && i.Request.IdempotencyKey == key) is { } existing)
                {
                    var status = existing.Request.PayloadJson == request.PayloadJson ? EnqueueStatus.Deduplicated : EnqueueStatus.IdempotencyConflict;
                    return new EnqueueResult(existing.Id, existing.Id, queue, existing.Lane, digest, status);
                }

                var item = new Item { Id = ++_nextId, Queue = queue, Lane = request.Lane, Request = request, VisibleAt = request.NotBefore ?? time.GetUtcNow() };
                _items.Add(item);
                SignalLocked();
                return new EnqueueResult(item.Id, item.Id, queue, item.Lane, digest, EnqueueStatus.Enqueued);
            }
        }

        private List<QueueLease> DequeueLocked(QueueName queue, QueueLane lane, int max, TimeSpan visibility, string owner)
        {
            var now = time.GetUtcNow();
            var leasedKeys = _items
                .Where(i => i.Queue == queue && i.Status == QueueStatus.Leased && i.Request.OrderingKey is not null)
                .Select(i => i.Request.OrderingKey!)
                .ToHashSet(StringComparer.Ordinal);
            var result = new List<QueueLease>();
            var candidates = _items
                .Where(i => i.Queue == queue && i.Lane == lane && i.Status == QueueStatus.Ready && i.VisibleAt <= now)
                .OrderByDescending(i => i.Request.Priority)
                .ThenBy(i => i.Id)
                .ToList();
            foreach (var item in candidates)
            {
                if (result.Count >= max)
                    break;
                if (item.Request.OrderingKey is { } key)
                {
                    // Queue-wide group head (any lane), at most one item in flight per ordering key.
                    if (leasedKeys.Contains(key))
                        continue;
                    long head = _items
                        .Where(i => i.Queue == queue && i.Request.OrderingKey == key && i.Status is QueueStatus.Ready or QueueStatus.Leased)
                        .Min(i => i.Id);
                    if (head != item.Id)
                        continue;
                    leasedKeys.Add(key);
                }

                item.Status = QueueStatus.Leased;
                item.Attempts++;
                item.LeaseToken = ++_nextToken;
                result.Add(new QueueLease(item.Id, item.Id, queue, lane, item.Request.PayloadJson, Sha256Digest.Compute(item.Request.PayloadJson),
                    item.Attempts, item.Request.MaxAttempts, item.LeaseToken, owner, now + visibility, item.Request.OrderingKey,
                    item.Request.IdempotencyKey, item.Request.AuthorityTerm, CorrelationId: item.Request.CorrelationId));
            }
            return result;
        }

        private Item? Leased(QueueLease lease) =>
            _items.FirstOrDefault(i => i.Id == lease.Id && i.Status == QueueStatus.Leased && i.LeaseToken == lease.LeaseToken);

        private void SignalLocked()
        {
            _signal.TrySetResult();
            _signal = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        }
    }
}
