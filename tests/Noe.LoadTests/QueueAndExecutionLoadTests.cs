using System.Collections.Concurrent;
using System.Collections.Frozen;
using System.Diagnostics;
using System.Globalization;
using Microsoft.Data.Sqlite;
using Noe.Abstractions.Queues;
using Noe.Contracts.Providers;
using Noe.Contracts.Queues;
using Noe.Data.Writers;
using Noe.Execution.Admission;
using Noe.Execution.Concurrency;
using Noe.Execution.Events;
using Noe.Primitives;
using Noe.Queues.Engine;
using Noe.Queues.Stream;
using Xunit.Abstractions;

namespace Noe.LoadTests;

public sealed class QueueAndExecutionLoadTests(ITestOutputHelper output)
{
    private static readonly ProviderGeneration BenchmarkGeneration = ProviderGeneration.DirectApi("1.0.0");

    // -------------------------------------------------------------------------
    // Scenario 1: 96-stream distributed simulation across 3 execution nodes
    // -------------------------------------------------------------------------

    [Fact]
    public async Task Scenario1_96StreamsAcross3ExecutionNodes_CompletesWithBoundedLatencyAndFocusFiltering()
    {
        const int nodeCount = 3;
        const int streamsPerNode = 32;
        const int totalStreams = nodeCount * streamsPerNode; // 96
        const int foregroundPerNode = 8;
        const int focusedPerNode = 4;
        const int deltasPerStream = 16;
        const int totalProviderEvents = totalStreams * (deltasPerStream + 1); // 1,632
        const int expectedFocusedStreams = nodeCount * focusedPerNode; // 12
        const int expectedUnfocusedStreams = totalStreams - expectedFocusedStreams; // 84
        const int expectedFocusedTokenDeltas = expectedFocusedStreams * deltasPerStream; // 192
        const int expectedSuppressedTokenDeltas = expectedUnfocusedStreams * deltasPerStream; // 1,344
        const int expectedForegroundTurns = nodeCount * foregroundPerNode; // 24

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        await using var temp = new TempDbDirectory("s1-96streams");

        var rawNotifier = new CommitNotifier();
        var notifier = new InstrumentedCommitNotifier(rawNotifier);
        var writerOptions = new SqliteWriterOptions();

        await using var mainWriter = new MainSqliteWriterActor(temp.MainDbPath, notifier, writerOptions);
        await using var streamWriter = new StreamSqliteWriterActor(temp.StreamDbPath, notifier, writerOptions);
        await using var streamReadPool = new SqliteReadConnectionPool(temp.StreamDbPath, writerOptions);
        await using var deadlineScheduler = new DeadlineScheduler();

        await mainWriter.ExecuteAsync(async (unit, token) =>
        {
            await QueueSchemaInitializer.InitializeAsync(unit.Connection, unit.Transaction, token);
            return true;
        }, cts.Token);

        await streamWriter.RunWithBarrierAsync(
            (conn, token) => StreamSchemaSql.InitializeStreamDbAsync(conn, token),
            cts.Token);

        long mainSyncMode = await QueryScalarLongAsync(mainWriter, "PRAGMA synchronous;", cts.Token);
        Assert.Equal(2L, mainSyncMode); // 2 == FULL

        using var queueEngine = new SqliteQueueEngine(mainWriter, notifier, deadlineScheduler);
        var streamEngine = new SqliteEventStream(
            streamWriter,
            notifier,
            async token => await streamReadPool.OpenAsync(token),
            new StreamEngineOptions { InMemoryRingCapacity = 8_192, ReplayBatchLimit = 2_000 });
        await streamEngine.InitializeAsync(cts.Token);

        var workspaceId = new WorkspaceId("ws-load-96");
        var projectId = new ProjectId("proj-load-96");
        var scopeRegistry = new InMemoryThreadStreamScopeRegistry();
        var focusedThreads = new HashSet<ThreadId>();
        var unfocusedThreads = new HashSet<ThreadId>();
        var specsByThread = new Dictionary<ThreadId, StreamWorkSpec>(totalStreams);

        for (int n = 0; n < nodeCount; n++)
        {
            for (int s = 0; s < streamsPerNode; s++)
            {
                var threadId = new ThreadId($"thr-n{n}-s{s:D2}");
                bool isFocused = s < focusedPerNode;
                bool isForeground = s < foregroundPerNode;

                scopeRegistry.Register(threadId, new ThreadStreamScope(workspaceId, projectId));
                if (isFocused)
                    focusedThreads.Add(threadId);
                else
                    unfocusedThreads.Add(threadId);

                specsByThread[threadId] = new StreamWorkSpec(n, threadId, isFocused, isForeground);
            }
        }

        var focusChecker = new SetThreadFocusChecker(focusedThreads);
        var nodes = new SimulatedExecutionNode[nodeCount];
        for (int n = 0; n < nodeCount; n++)
        {
            nodes[n] = new SimulatedExecutionNode(
                nodeIndex: n,
                stream: streamEngine,
                focusChecker: focusChecker,
                scopeResolver: scopeRegistry);
        }

        var wakeupLatenciesUs = new ConcurrentBag<double>();
        var errors = new ConcurrentBag<Exception>();
        int completedStreams = 0;
        int completedForeground = 0;
        var allStreamsDone = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        using var observerCts = CancellationTokenSource.CreateLinkedTokenSource(cts.Token);
        var observerReady = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var observerTask = Task.Run(async () =>
        {
            long lastSeq = 0;
            var watchTopics = TopicSet.From(new TopicKey("thread:*"));
            while (!observerCts.IsCancellationRequested)
            {
                ValueTask<long> waitVt = notifier.WaitAsync(watchTopics, lastSeq, observerCts.Token);
                observerReady.TrySetResult();

                bool suspended = !waitVt.IsCompleted;
                long wokenSeq;
                try
                {
                    wokenSeq = await waitVt;
                }
                catch (OperationCanceledException)
                {
                    break;
                }

                if (suspended && notifier.TryGetPublishedTimestamp(wokenSeq, out long publishedAt))
                {
                    long wokenAt = Stopwatch.GetTimestamp();
                    wakeupLatenciesUs.Add(Stopwatch.GetElapsedTime(publishedAt, wokenAt).TotalMicroseconds);
                }

                lastSeq = wokenSeq;
            }
        }, CancellationToken.None);

        await observerReady.Task.WaitAsync(cts.Token);

        long heapBefore = GC.GetTotalMemory(forceFullCollection: false);
        long peakHeap = heapBefore;
        long peakWorkingSet = Environment.WorkingSet;

        using var consumersCts = CancellationTokenSource.CreateLinkedTokenSource(cts.Token);
        var consumerTasks = new Task[nodeCount];
        var streamTasks = new ConcurrentBag<Task>();

        for (int n = 0; n < nodeCount; n++)
        {
            var node = nodes[n];
            consumerTasks[n] = Task.Run(async () =>
            {
                var consumeOptions = new ConsumeOptions
                {
                    MaxBatch = streamsPerNode,
                    VisibilityTimeout = TimeSpan.FromSeconds(30),
                    OwnerId = node.NodeId,
                };

                try
                {
                    await foreach (var lease in queueEngine.ConsumeAsync(node.QueueName, QueueLane.Turns, consumeOptions, consumersCts.Token))
                    {
                        var work = Task.Run(async () =>
                        {
                            try
                            {
                                var threadId = new ThreadId(lease.CorrelationId!);
                                var spec = specsByThread[threadId];
                                await ExecuteNodeStreamAsync(node, spec, deltasPerStream, consumersCts.Token);

                                bool acked = await queueEngine.AckAsync(lease, consumersCts.Token);
                                if (!acked)
                                    throw new InvalidOperationException($"Failed to ack lease {lease.Id} for {threadId.Value}.");

                                if (spec.IsForeground)
                                    Interlocked.Increment(ref completedForeground);

                                UpdatePeak(ref peakHeap, GC.GetTotalMemory(forceFullCollection: false));
                                UpdatePeak(ref peakWorkingSet, Environment.WorkingSet);

                                if (Interlocked.Increment(ref completedStreams) == totalStreams)
                                    allStreamsDone.TrySetResult();
                            }
                            catch (Exception ex) when (ex is not OperationCanceledException)
                            {
                                errors.Add(ex);
                                allStreamsDone.TrySetException(ex);
                            }
                        }, CancellationToken.None);

                        streamTasks.Add(work);
                    }
                }
                catch (OperationCanceledException) when (consumersCts.IsCancellationRequested)
                {
                }
            }, CancellationToken.None);
        }

        // Launch all 96 enqueues concurrently across the 3 nodes at synchronous=FULL.
        var startGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var totalSw = Stopwatch.StartNew();
        var enqueueSw = Stopwatch.StartNew();

        var enqueueTasks = specsByThread.Values.Select(spec => Task.Run(async () =>
        {
            await startGate.Task;
            var node = nodes[spec.NodeIndex];
            var request = new EnqueueRequest
            {
                PayloadJson = $"{{\"threadId\":\"{spec.ThreadId.Value}\",\"node\":{spec.NodeIndex}}}",
                Lane = QueueLane.Turns,
                Priority = spec.IsForeground ? 10 : 0,
                OrderingKey = FourLaneOutbox.OrderingKeyFor(spec.ThreadId, QueueLane.Turns),
                IdempotencyKey = $"turn:{spec.ThreadId.Value}",
                CorrelationId = spec.ThreadId.Value,
            };
            var result = await queueEngine.EnqueueAsync(node.QueueName, request, cts.Token);
            Assert.Equal(EnqueueStatus.Enqueued, result.Status);
        }, cts.Token)).ToArray();

        startGate.TrySetResult();
        await Task.WhenAll(enqueueTasks);
        enqueueSw.Stop();

        // Wait for all 96 concurrent streams to finish emitting and acking.
        await allStreamsDone.Task.WaitAsync(TimeSpan.FromSeconds(20), cts.Token);
        await Task.WhenAll(streamTasks);
        totalSw.Stop();

        await consumersCts.CancelAsync();
        await Task.WhenAll(consumerTasks);

        await observerCts.CancelAsync();
        await observerTask;

        // Verify replay through SqliteEventStream.SubscribeAsync exercises the in-memory ring buffer.
        int subscribedTurnCompleted = 0;
        int subscribedTotalRows = 0;
        using (var subCts = CancellationTokenSource.CreateLinkedTokenSource(cts.Token))
        {
            var subscription = new StreamSubscription(
                workspaceId,
                TopicSet.From(new TopicKey("thread:*")),
                MaxBatchSize: 256);

            await foreach (var batch in streamEngine.SubscribeAsync(subscription, afterSeq: 0, subCts.Token))
            {
                foreach (var entry in batch.Entries)
                {
                    subscribedTotalRows++;
                    if (entry.Kind == ExecutionStreamKinds.TurnCompleted)
                    {
                        subscribedTurnCompleted++;
                    }
                }

                if (subscribedTurnCompleted >= totalStreams)
                {
                    await subCts.CancelAsync();
                    break;
                }
            }
        }

        // Verify durable SQLite stream_events invariants directly.
        long dbTurnCompletedCount = await QueryStreamLongAsync(
            streamReadPool,
            "SELECT COUNT(*) FROM stream_events WHERE kind = 'turn.completed';",
            cts.Token);
        long dbBlockFinalCount = await QueryStreamLongAsync(
            streamReadPool,
            "SELECT COUNT(*) FROM stream_events WHERE kind = 'block.final';",
            cts.Token);
        long dbTotalTokenDeltas = await QueryStreamLongAsync(
            streamReadPool,
            "SELECT COUNT(*) FROM stream_events WHERE kind = 'token.delta';",
            cts.Token);

        var unfocusedTokenDeltaThreads = new List<string>();
        await using (var conn = await streamReadPool.OpenAsync(cts.Token))
        await using (var cmd = conn.CreateCommand())
        {
            cmd.CommandText = "SELECT DISTINCT thread_id FROM stream_events WHERE kind = 'token.delta';";
            await using var reader = await cmd.ExecuteReaderAsync(cts.Token);
            while (await reader.ReadAsync(cts.Token))
            {
                string tid = reader.GetString(0);
                if (unfocusedThreads.Contains(new ThreadId(tid)))
                    unfocusedTokenDeltaThreads.Add(tid);
            }
        }

        // Aggregate sink counters across all 3 nodes.
        long totalIngested = 0, totalDeltasPublished = 0, totalDeltasSuppressed = 0;
        long totalStreamFailures = 0, totalStaleRejected = 0, totalDuplicates = 0, totalInvalid = 0;
        long totalJournalWrites = 0, totalRunFacts = 0;

        foreach (var node in nodes)
        {
            var c = node.Sink.Counters;
            totalIngested += c.Ingested;
            totalDeltasPublished += c.TokenDeltasPublished;
            totalDeltasSuppressed += c.TokenDeltasSuppressed;
            totalStreamFailures += c.StreamFailures;
            totalStaleRejected += c.StaleEpochRejected;
            totalDuplicates += c.DuplicatesRejected;
            totalInvalid += c.InvalidRejected;
            totalJournalWrites += node.Journal.Writes;
            totalRunFacts += node.Facts.Count;
            await node.DisposeAsync();
        }

        var mainMetrics = mainWriter.Metrics;
        var streamMetrics = streamWriter.Metrics;
        long totalBusyErrors = mainMetrics.BusyErrors + streamMetrics.BusyErrors;
        long totalRetries = mainMetrics.Retries + streamMetrics.Retries;
        long ringHits = streamEngine.RingHits;
        long sqliteReplays = streamEngine.SqliteReplayReads;
        double ringHitRatio = (ringHits + sqliteReplays) == 0 ? 0.0 : (double)ringHits / (ringHits + sqliteReplays);

        var latencyStats = LatencyStats.Compute(wakeupLatenciesUs);
        double eventsPerSec = totalProviderEvents / totalSw.Elapsed.TotalSeconds;
        double enqueuesPerSec = totalStreams / enqueueSw.Elapsed.TotalSeconds;
        double streamRowsPerSec = subscribedTotalRows / totalSw.Elapsed.TotalSeconds;

        output.WriteLine(
            $"[Scenario 1 | 96 streams x 3 nodes] wall={totalSw.Elapsed.TotalMilliseconds:F1}ms " +
            $"events={totalProviderEvents} ({eventsPerSec:F0} ev/s) " +
            $"enqueues_FULL={totalStreams} ({enqueuesPerSec:F0} enq/s in {enqueueSw.Elapsed.TotalMilliseconds:F1}ms) " +
            $"stream_rows={subscribedTotalRows} ({streamRowsPerSec:F0} rows/s)");
        output.WriteLine(
            $"[Scenario 1 | Wakeup] samples={latencyStats.Count} " +
            $"p50={latencyStats.P50:F1}us p95={latencyStats.P95:F1}us p99={latencyStats.P99:F1}us max={latencyStats.Max:F1}us");
        output.WriteLine(
            $"[Scenario 1 | SQLite] main_batches={mainMetrics.TotalBatches} main_items={mainMetrics.TotalItems} " +
            $"stream_batches={streamMetrics.TotalBatches} stream_items={streamMetrics.TotalItems} " +
            $"busy_errors={totalBusyErrors} retries={totalRetries}");
        output.WriteLine(
            $"[Scenario 1 | Focus & Ring] focused_deltas={dbTotalTokenDeltas} suppressed_deltas={totalDeltasSuppressed} " +
            $"block_finals={dbBlockFinalCount} turn_completed={dbTurnCompletedCount} journal_writes={totalJournalWrites} " +
            $"ring_hits={ringHits} sqlite_replays={sqliteReplays} ring_hit_ratio={ringHitRatio:P1}");
        output.WriteLine(
            $"[Scenario 1 | Memory] heap_before={heapBefore / (1024.0 * 1024.0):F2}MiB " +
            $"peak_heap={peakHeap / (1024.0 * 1024.0):F2}MiB working_set={peakWorkingSet / (1024.0 * 1024.0):F2}MiB");

        // Assertions
        Assert.Empty(errors);
        Assert.Equal(totalStreams, completedStreams);
        Assert.Equal(expectedForegroundTurns, completedForeground);
        Assert.Equal(totalProviderEvents, totalIngested);
        Assert.Equal(totalStreams, dbTurnCompletedCount);
        Assert.Equal(totalStreams, subscribedTurnCompleted);
        Assert.Equal(totalStreams * 2, dbBlockFinalCount);
        Assert.Equal(expectedFocusedTokenDeltas, dbTotalTokenDeltas);
        Assert.Equal(expectedFocusedTokenDeltas, totalDeltasPublished);
        Assert.Equal(expectedSuppressedTokenDeltas, totalDeltasSuppressed);
        Assert.Empty(unfocusedTokenDeltaThreads);
        Assert.Equal(totalStreams, totalRunFacts);
        Assert.Equal(0L, totalStreamFailures);
        Assert.Equal(0L, totalStaleRejected);
        Assert.Equal(0L, totalDuplicates);
        Assert.Equal(0L, totalInvalid);
        Assert.True(totalBusyErrors <= 5, $"Expected bounded SQLITE_BUSY count, observed {totalBusyErrors}.");
        Assert.True(ringHits > 0, "Expected SqliteEventStream ring buffer to serve replay reads.");
        Assert.True(ringHitRatio >= 0.9, $"Expected ring buffer hit ratio >= 90%, observed {ringHitRatio:P1}.");
        Assert.True(latencyStats.Count > 0, "Expected live CommitNotifier wakeup latency samples.");
        Assert.True(latencyStats.P99 < 50_000.0, $"Expected p99 wakeup < 50ms (50,000us), observed {latencyStats.P99:F1}us.");

        LoadTestSnapshotWriter.TryWrite("t11a-s1-96streams-3nodes", () => new
        {
            WallMs = Math.Round(totalSw.Elapsed.TotalMilliseconds, 1),
            Events = totalProviderEvents,
            EventsPerSec = Math.Round(eventsPerSec, 0),
            EnqueuesFull = totalStreams,
            EnqueuesPerSec = Math.Round(enqueuesPerSec, 0),
            EnqueueWallMs = Math.Round(enqueueSw.Elapsed.TotalMilliseconds, 1),
            StreamRows = subscribedTotalRows,
            StreamRowsPerSec = Math.Round(streamRowsPerSec, 0),
            Wakeup = new
            {
                Samples = latencyStats.Count,
                P50Us = Math.Round(latencyStats.P50, 1),
                P95Us = Math.Round(latencyStats.P95, 1),
                P99Us = Math.Round(latencyStats.P99, 1),
                MaxUs = Math.Round(latencyStats.Max, 1),
            },
            Sqlite = new
            {
                MainBatches = mainMetrics.TotalBatches,
                MainItems = mainMetrics.TotalItems,
                StreamBatches = streamMetrics.TotalBatches,
                StreamItems = streamMetrics.TotalItems,
                BusyErrors = totalBusyErrors,
                Retries = totalRetries,
            },
            FocusAndRing = new
            {
                FocusedDeltas = dbTotalTokenDeltas,
                SuppressedDeltas = totalDeltasSuppressed,
                BlockFinals = dbBlockFinalCount,
                TurnCompleted = dbTurnCompletedCount,
                JournalWrites = totalJournalWrites,
                RingHits = ringHits,
                SqliteReplays = sqliteReplays,
                RingHitRatioPct = Math.Round(ringHitRatio * 100.0, 1),
            },
            Memory = new
            {
                HeapBeforeMiB = Math.Round(heapBefore / (1024.0 * 1024.0), 2),
                PeakHeapMiB = Math.Round(peakHeap / (1024.0 * 1024.0), 2),
                WorkingSetMiB = Math.Round(peakWorkingSet / (1024.0 * 1024.0), 2),
            },
        });
    }

    // -------------------------------------------------------------------------
    // Scenario 2: 96-request local admission & backpressure (turns hard cap 64)
    // -------------------------------------------------------------------------

    [Fact]
    public async Task Scenario2_96RequestLocalAdmissionAndBackpressure_EnforcesTurnsCap64WithForegroundReservationAndControlIsolation()
    {
        const int backgroundCount = 96;
        const int turnsHardCap = 64;
        const int reservedForeground = 1;
        const int expectedMaxBg = turnsHardCap - reservedForeground; // 63
        const int housekeepingBacklogOnSaturatedThread = 6;
        const int extraHousekeepingThreads = 8;

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        await using var temp = new TempDbDirectory("s2-backpressure");

        var notifier = new CommitNotifier();
        await using var mainWriter = new MainSqliteWriterActor(temp.MainDbPath, notifier);
        await using var deadlineScheduler = new DeadlineScheduler();

        await mainWriter.ExecuteAsync(async (unit, token) =>
        {
            await QueueSchemaInitializer.InitializeAsync(unit.Connection, unit.Transaction, token);
            return true;
        }, cts.Token);

        using var queueEngine = new SqliteQueueEngine(mainWriter, notifier, deadlineScheduler);
        var incarnation = ProcessIncarnation.Boot();
        var epochs = new OwnerEpochTracker();
        var ownerEpoch = new OwnerEpoch(1);

        int activeBg = 0;
        int maxConcurrentBg = 0;
        int completedBg = 0;
        int activeBgAtFgStart = -1;
        int activeTotalAtFgStart = -1;
        int activeHousekeeping = 0;
        int completedHousekeeping = 0;
        int totalHousekeepingExpected = housekeepingBacklogOnSaturatedThread + extraHousekeepingThreads;
        const int housekeepingHardCap = 8;

        var bgSaturatedAt63 = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseBackground = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var fgStarted = new TaskCompletionSource<long>(TaskCreationOptions.RunContinuationsAsynchronously);
        var allBgDone = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        var saturatedThread = new ThreadId("thr-bg-00");
        var saturatedHousekeepingActive = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var housekeepingSaturated = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseHousekeeping = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var allHousekeepingDone = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var controlDispatched = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);

        var handlers = new OutboxEffectHandlerRegistry(
        [
            new DelegateOutboxHandler("turn.run", async (ctx, token) =>
            {
                if (ctx.Foreground)
                {
                    int bgNow = Volatile.Read(ref activeBg);
                    Volatile.Write(ref activeBgAtFgStart, bgNow);
                    Volatile.Write(ref activeTotalAtFgStart, bgNow + 1);
                    fgStarted.TrySetResult(Stopwatch.GetTimestamp());
                    return OutboxEffectResult.Success;
                }

                int current = Interlocked.Increment(ref activeBg);
                UpdatePeak(ref maxConcurrentBg, current);
                if (current == expectedMaxBg)
                    bgSaturatedAt63.TrySetResult();

                try
                {
                    await releaseBackground.Task.WaitAsync(token);
                    return OutboxEffectResult.Success;
                }
                finally
                {
                    Interlocked.Decrement(ref activeBg);
                    if (Interlocked.Increment(ref completedBg) == backgroundCount)
                        allBgDone.TrySetResult();
                }
            }),
            new DelegateOutboxHandler("housekeeping.compact", async (ctx, token) =>
            {
                if (ctx.ThreadId == saturatedThread)
                    saturatedHousekeepingActive.TrySetResult();

                if (Interlocked.Increment(ref activeHousekeeping) == housekeepingHardCap)
                    housekeepingSaturated.TrySetResult();

                try
                {
                    await releaseHousekeeping.Task.WaitAsync(token);
                    return OutboxEffectResult.Success;
                }
                finally
                {
                    Interlocked.Decrement(ref activeHousekeeping);
                    if (Interlocked.Increment(ref completedHousekeeping) == totalHousekeepingExpected)
                        allHousekeepingDone.TrySetResult();
                }
            }),
            new DelegateOutboxHandler("control.interrupt", (ctx, _) =>
            {
                controlDispatched.TrySetResult(ctx.Lease.OrderingKey ?? string.Empty);
                return ValueTask.FromResult(OutboxEffectResult.Success);
            }),
        ]);

        var outboxOptions = new FourLaneOutboxOptions
        {
            Turns = new OutboxLaneLimits(Soft: 20, HardCap: turnsHardCap, SlotWait: TimeSpan.FromSeconds(10), ReservedForeground: reservedForeground),
            Housekeeping = new OutboxLaneLimits(Soft: 4, HardCap: housekeepingHardCap, SlotWait: TimeSpan.FromSeconds(30)),
            Control = new OutboxLaneLimits(Soft: 8, HardCap: 16, SlotWait: TimeSpan.FromSeconds(30)),
            MaxWaitingLeasesPerLane = 64,
        };

        var outbox = new FourLaneOutbox(queueEngine, handlers, incarnation, epochs, outboxOptions);
        await using var hosted = new FourLaneOutboxHostedService(outbox);
        await hosted.StartAsync(cts.Token);

        double fgAdmissionLatencyMs = 0;
        double controlDispatchLatencyMs = 0;

        var sw = Stopwatch.StartNew();
        try
        {
            // 1. Establish saturatedThread's housekeeping active slot + backlog first so extraHousekeepingThreads
            //    cannot fill all 8 housekeeping permits ahead of saturatedThread under thread-pool contention.
            var saturatedHkTasks = new List<Task>(housekeepingBacklogOnSaturatedThread);
            for (int i = 0; i < housekeepingBacklogOnSaturatedThread; i++)
            {
                int idx = i;
                saturatedHkTasks.Add(Task.Run(async () =>
                {
                    var res = await outbox.EnqueueAsync(new OutboxEffectRequest
                    {
                        EffectType = "housekeeping.compact",
                        Lane = QueueLane.Housekeeping,
                        ThreadId = saturatedThread,
                        OwnerEpoch = ownerEpoch,
                        PayloadJson = $"{{\"seq\":{idx}}}",
                    }, cts.Token);
                    Assert.True(res.IsSuccess);
                }, cts.Token));
            }

            await Task.WhenAll(saturatedHkTasks);
            await saturatedHousekeepingActive.Task.WaitAsync(TimeSpan.FromSeconds(5), cts.Token);

            // Now saturate the remaining housekeeping permits (plus extra queued backlog) on distinct threads.
            var extraHkTasks = new List<Task>(extraHousekeepingThreads);
            for (int i = 0; i < extraHousekeepingThreads; i++)
            {
                var tid = new ThreadId($"thr-hk-extra-{i:D2}");
                extraHkTasks.Add(Task.Run(async () =>
                {
                    var res = await outbox.EnqueueAsync(new OutboxEffectRequest
                    {
                        EffectType = "housekeeping.compact",
                        Lane = QueueLane.Housekeeping,
                        ThreadId = tid,
                        OwnerEpoch = ownerEpoch,
                        PayloadJson = "{}",
                    }, cts.Token);
                    Assert.True(res.IsSuccess);
                }, cts.Token));
            }

            await Task.WhenAll(extraHkTasks);
            await housekeepingSaturated.Task.WaitAsync(TimeSpan.FromSeconds(5), cts.Token);

            // 2. Enqueue 96 simultaneous background turn requests.
            var bgStartGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var bgEnqueueTasks = Enumerable.Range(0, backgroundCount).Select(i => Task.Run(async () =>
            {
                await bgStartGate.Task;
                var tid = new ThreadId($"thr-bg-{i:D2}");
                var res = await outbox.EnqueueAsync(new OutboxEffectRequest
                {
                    EffectType = "turn.run",
                    Lane = QueueLane.Turns,
                    ThreadId = tid,
                    OwnerEpoch = ownerEpoch,
                    Foreground = false,
                    PayloadJson = $"{{\"bgIndex\":{i}}}",
                }, cts.Token);
                Assert.True(res.IsSuccess);
                Assert.Equal(FourLaneOutbox.OrderingKeyFor(tid, QueueLane.Turns), res.Value.OrderingKey);
            }, cts.Token)).ToArray();

            bgStartGate.TrySetResult();
            await Task.WhenAll(bgEnqueueTasks);

            // Wait deterministically until all 63 background permits are occupied.
            await bgSaturatedAt63.Task.WaitAsync(TimeSpan.FromSeconds(10), cts.Token);

            var saturatedTurnsSnapshot = outbox.GetLaneSnapshot(QueueLane.Turns);
            int queuedBackgroundCount = backgroundCount - saturatedTurnsSnapshot.ActiveBackground;
            Assert.Equal(expectedMaxBg, saturatedTurnsSnapshot.ActiveBackground);
            Assert.True(queuedBackgroundCount >= 32, $"Expected >= 32 queued background turns, observed {queuedBackgroundCount}.");
            Assert.Equal(expectedMaxBg, Volatile.Read(ref maxConcurrentBg));

            // 3. While all 63 background permits remain held, submit 1 foreground turn -> must claim the 64th permit immediately!
            var fgThread = new ThreadId("thr-fg-human");
            long fgSubmittedAt = Stopwatch.GetTimestamp();
            var fgEnqueue = await outbox.EnqueueAsync(new OutboxEffectRequest
            {
                EffectType = "turn.run",
                Lane = QueueLane.Turns,
                ThreadId = fgThread,
                OwnerEpoch = ownerEpoch,
                Foreground = true,
                PayloadJson = "{\"human\":true}",
            }, cts.Token);
            Assert.True(fgEnqueue.IsSuccess);

            long fgStartedAt = await fgStarted.Task.WaitAsync(TimeSpan.FromSeconds(5), cts.Token);
            fgAdmissionLatencyMs = Stopwatch.GetElapsedTime(fgSubmittedAt, fgStartedAt).TotalMilliseconds;

            Assert.Equal(expectedMaxBg, Volatile.Read(ref activeBgAtFgStart));
            Assert.Equal(turnsHardCap, Volatile.Read(ref activeTotalAtFgStart));
            Assert.Equal(expectedMaxBg, Volatile.Read(ref maxConcurrentBg));

            // 4. Submit 1 control interrupt on saturatedThread (which has an active turn AND saturated housekeeping backlog).
            long controlSubmittedAt = Stopwatch.GetTimestamp();
            var controlEnqueue = await outbox.EnqueueAsync(new OutboxEffectRequest
            {
                EffectType = "control.interrupt",
                Lane = QueueLane.Control,
                ThreadId = saturatedThread,
                OwnerEpoch = ownerEpoch,
                Foreground = true,
                PayloadJson = "{\"reason\":\"user_interrupt\"}",
            }, cts.Token);
            Assert.True(controlEnqueue.IsSuccess);

            string observedControlOrderingKey = await controlDispatched.Task.WaitAsync(TimeSpan.FromSeconds(5), cts.Token);
            controlDispatchLatencyMs = Stopwatch.GetElapsedTime(controlSubmittedAt).TotalMilliseconds;

            Assert.Equal(FourLaneOutbox.OrderingKeyFor(saturatedThread, QueueLane.Control), observedControlOrderingKey);
            Assert.NotEqual(FourLaneOutbox.OrderingKeyFor(saturatedThread, QueueLane.Turns), observedControlOrderingKey);
            Assert.NotEqual(FourLaneOutbox.OrderingKeyFor(saturatedThread, QueueLane.Housekeeping), observedControlOrderingKey);

            // 5. Release background turns & housekeeping; assert all 96 background turns + all housekeeping drain cleanly.
            releaseBackground.TrySetResult();
            releaseHousekeeping.TrySetResult();

            await Task.WhenAll(
                allBgDone.Task.WaitAsync(TimeSpan.FromSeconds(10), cts.Token),
                allHousekeepingDone.Task.WaitAsync(TimeSpan.FromSeconds(10), cts.Token));
        }
        finally
        {
            releaseBackground.TrySetResult();
            releaseHousekeeping.TrySetResult();
            await hosted.StopAsync(CancellationToken.None);
        }

        sw.Stop();

        var finalTurns = outbox.GetLaneSnapshot(QueueLane.Turns);
        var finalControl = outbox.GetLaneSnapshot(QueueLane.Control);
        var finalHousekeeping = outbox.GetLaneSnapshot(QueueLane.Housekeeping);

        long doneTurnsInDb = await QueryScalarLongAsync(
            mainWriter,
            "SELECT COUNT(*) FROM queue_items WHERE queue_name = 'effects' AND lane = 'turns' AND status = 'done';",
            cts.Token);
        long nonDoneInDb = await QueryScalarLongAsync(
            mainWriter,
            "SELECT COUNT(*) FROM queue_items WHERE queue_name = 'effects' AND status != 'done';",
            cts.Token);

        output.WriteLine(
            $"[Scenario 2 | Backpressure] wall={sw.Elapsed.TotalMilliseconds:F1}ms " +
            $"max_concurrent_bg={maxConcurrentBg}/{turnsHardCap} (reserved_fg={reservedForeground}) " +
            $"bg_at_fg_start={activeBgAtFgStart} total_at_fg_start={activeTotalAtFgStart} " +
            $"fg_admit={fgAdmissionLatencyMs:F2}ms ctrl_dispatch={controlDispatchLatencyMs:F2}ms " +
            $"turns_acked={finalTurns.Acked} control_acked={finalControl.Acked} hk_acked={finalHousekeeping.Acked} " +
            $"busy_errors={mainWriter.Metrics.BusyErrors}");

        Assert.Equal(expectedMaxBg, maxConcurrentBg);
        Assert.Equal(backgroundCount, completedBg);
        Assert.Equal(backgroundCount + 1, finalTurns.Enqueued);
        Assert.Equal(backgroundCount + 1, finalTurns.Dispatched);
        Assert.Equal(backgroundCount + 1, finalTurns.Acked);
        Assert.Equal(0L, finalTurns.DeadLettered);
        Assert.Equal(0L, finalTurns.Retired);
        Assert.Equal(0, finalTurns.ActiveBackground);
        Assert.Equal(0, finalTurns.ActiveForeground);
        Assert.Equal(1L, finalControl.Acked);
        Assert.Equal(totalHousekeepingExpected, finalHousekeeping.Acked);
        Assert.Equal(backgroundCount + 1, doneTurnsInDb);
        Assert.Equal(0L, nonDoneInDb);

        LoadTestSnapshotWriter.TryWrite("t11a-s2-backpressure", () => new
        {
            WallMs = Math.Round(sw.Elapsed.TotalMilliseconds, 1),
            MaxConcurrentBg = maxConcurrentBg,
            TurnsHardCap = turnsHardCap,
            ReservedFg = reservedForeground,
            BgAtFgStart = activeBgAtFgStart,
            TotalAtFgStart = activeTotalAtFgStart,
            FgAdmitMs = Math.Round(fgAdmissionLatencyMs, 2),
            CtrlDispatchMs = Math.Round(controlDispatchLatencyMs, 2),
            TurnsAcked = finalTurns.Acked,
            ControlAcked = finalControl.Acked,
            HkAcked = finalHousekeeping.Acked,
            BusyErrors = mainWriter.Metrics.BusyErrors,
        });
    }

    // -------------------------------------------------------------------------
    // Scenario 3: DurableCommandAdmissionService burst + duplicate idempotency
    // -------------------------------------------------------------------------

    [Fact]
    public async Task Scenario3_DurableCommandAdmissionBurst_200ConcurrentRequestsDeduplicateCleanly()
    {
        const int uniqueCommands = 100;
        const int threadCount = 10;
        const int totalRequests = uniqueCommands * 2; // 200

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        await using var temp = new TempDbDirectory("s3-admission");

        var notifier = new CommitNotifier();
        await using var mainWriter = new MainSqliteWriterActor(temp.MainDbPath, notifier);
        await using var deadlineScheduler = new DeadlineScheduler();

        // Initialize queue schema + command_receipts schema via their own initializers.
        await mainWriter.ExecuteAsync(async (unit, token) =>
        {
            await QueueSchemaInitializer.InitializeAsync(unit.Connection, unit.Transaction, token);
            return true;
        }, cts.Token);

        var receiptStore = new SqliteCommandReceiptStore(mainWriter);
        await receiptStore.InitializeAsync(cts.Token);

        using var queueEngine = new SqliteQueueEngine(mainWriter, notifier, deadlineScheduler);
        var localPeer = new PeerId("peer-anchor-01");
        var ownerEpoch = new OwnerEpoch(5);
        var authorityTerm = new AuthorityTerm(12);
        var ownership = new StaticThreadOwnershipProvider(localPeer, ownerEpoch);
        var admission = new DurableCommandAdmissionService(
            mainWriter,
            receiptStore,
            queueEngine,
            ownership,
            localPeer,
            () => authorityTerm,
            TimeProvider.System);

        var issuedAt = DateTimeOffset.UtcNow;
        var uniqueList = new ThreadCommand[uniqueCommands];
        for (int i = 0; i < uniqueCommands; i++)
        {
            var cmdId = new CommandId($"cmd-burst-{i:D4}");
            var threadId = new ThreadId($"thr-adm-{i % threadCount:D2}");
            string payload = $"{{\"prompt\":\"request-{i}\",\"index\":{i}}}";
            uniqueList[i] = ThreadCommand.Create(
                cmdId,
                threadId,
                ownerEpoch,
                ThreadCommandKind.Turn,
                DeliveryMode.Queue,
                foreground: i % 5 == 0,
                payload,
                issuedAt);
        }

        // Build 200 requests (100 unique + 100 duplicate retries), deterministically interleaved.
        var burst = new ThreadCommand[totalRequests];
        for (int i = 0; i < uniqueCommands; i++)
        {
            burst[i] = uniqueList[i];
            burst[uniqueCommands + i] = uniqueList[i];
        }

        var rng = new Random(42);
        for (int i = burst.Length - 1; i > 0; i--)
        {
            int j = rng.Next(i + 1);
            (burst[i], burst[j]) = (burst[j], burst[i]);
        }

        var startGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var sw = Stopwatch.StartNew();

        var tasks = burst.Select(cmd => Task.Run(async () =>
        {
            await startGate.Task;
            return await admission.AdmitAsync(cmd, cts.Token);
        }, cts.Token)).ToArray();

        startGate.TrySetResult();
        var decisions = await Task.WhenAll(tasks);
        sw.Stop();

        int admittedCount = decisions.Count(d => d.Outcome == AdmissionOutcome.Admitted);
        int replayedCount = decisions.Count(d => d.Outcome == AdmissionOutcome.Replayed);

        Assert.Equal(uniqueCommands, admittedCount);
        Assert.Equal(uniqueCommands, replayedCount);
        Assert.All(decisions, d =>
        {
            Assert.True(d.Accepted);
            Assert.NotNull(d.Receipt);
        });

        // Every CommandId must have 1 Admitted + 1 Replayed with identical durable CommandReceipt.
        foreach (var group in decisions.GroupBy(d => d.CommandId))
        {
            var items = group.ToArray();
            Assert.Equal(2, items.Length);
            var admitted = Assert.Single(items, d => d.Outcome == AdmissionOutcome.Admitted);
            var replayed = Assert.Single(items, d => d.Outcome == AdmissionOutcome.Replayed);
            Assert.NotNull(admitted.Command);
            Assert.Null(replayed.Command);
            Assert.Equal(admitted.Receipt, replayed.Receipt);
        }

        // Spot-check receipt persistence and exact row counts in SQLite.
        var persistedSample = await admission.GetReceiptAsync(uniqueList[0].CommandId, cts.Token);
        Assert.NotNull(persistedSample);
        Assert.Equal(AdmissionOutcome.Admitted, persistedSample.Admission);

        long receiptRows = await QueryScalarLongAsync(mainWriter, "SELECT COUNT(*) FROM command_receipts;", cts.Token);
        long effectRows = await QueryScalarLongAsync(
            mainWriter,
            "SELECT COUNT(*) FROM queue_items WHERE queue_name = 'effects';",
            cts.Token);

        var metrics = mainWriter.Metrics;
        double reqPerSec = totalRequests / sw.Elapsed.TotalSeconds;

        output.WriteLine(
            $"[Scenario 3 | Admission Burst] wall={sw.Elapsed.TotalMilliseconds:F1}ms " +
            $"requests={totalRequests} ({reqPerSec:F0} req/s) " +
            $"admitted={admittedCount} replayed={replayedCount} " +
            $"receipt_rows={receiptRows} effect_rows={effectRows} " +
            $"batches={metrics.TotalBatches} busy_errors={metrics.BusyErrors}");

        Assert.Equal(uniqueCommands, receiptRows);
        Assert.Equal(uniqueCommands, effectRows);
        Assert.Equal(0L, metrics.BusyErrors);

        LoadTestSnapshotWriter.TryWrite("t11a-s3-admission-burst", () => new
        {
            WallMs = Math.Round(sw.Elapsed.TotalMilliseconds, 1),
            Requests = totalRequests,
            RequestsPerSec = Math.Round(reqPerSec, 0),
            Admitted = admittedCount,
            Replayed = replayedCount,
            ReceiptRows = receiptRows,
            EffectRows = effectRows,
            Batches = metrics.TotalBatches,
            BusyErrors = metrics.BusyErrors,
        });
    }

    // -------------------------------------------------------------------------
    // Scenario 4: CommitNotifier post-commit wakeup latency micro-benchmark
    // -------------------------------------------------------------------------

    [Fact]
    public async Task Scenario4_CommitNotifierWakeupLatency_1000CommitsZeroLostWakeups()
    {
        const int commitCount = 1_000;

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        await using var temp = new TempDbDirectory("s4-wakeup");

        var rawNotifier = new CommitNotifier();
        var notifier = new InstrumentedCommitNotifier(rawNotifier);

        // MaxBatchDelay=Zero ensures each of the 1,000 commits flushes immediately without coalescing delay.
        var options = new SqliteWriterOptions { MaxBatchDelay = TimeSpan.Zero };
        await using var streamWriter = new StreamSqliteWriterActor(temp.StreamDbPath, notifier, options);

        await streamWriter.RunWithBarrierAsync(async (conn, token) =>
        {
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = "CREATE TABLE IF NOT EXISTS bench_commits (idx INTEGER PRIMARY KEY) STRICT;";
            await cmd.ExecuteNonQueryAsync(token);
        }, cts.Token);

        var topic = new TopicKey($"bench:wakeup:{Guid.NewGuid():N}");
        var topicSet = TopicSet.From(topic);

        // Warm up 1 commit so JIT & topic registration are hot before the 1,000 measured commits.
        long lastSeq = 0;
        {
            var warmWait = notifier.WaitAsync(topicSet, lastSeq, cts.Token).AsTask();
            await streamWriter.ExecuteAsync((unit, _) =>
            {
                using var cmd = unit.Connection.CreateCommand();
                cmd.Transaction = unit.Transaction;
                cmd.CommandText = "INSERT INTO bench_commits (idx) VALUES (-1);";
                cmd.ExecuteNonQuery();
                unit.RegisterPostCommitTopic(topic);
                return ValueTask.FromResult(true);
            }, cts.Token);
            lastSeq = await warmWait;
        }

        var latenciesUs = new double[commitCount];
        int observedWakeups = 0;
        var sw = Stopwatch.StartNew();

        for (int i = 0; i < commitCount; i++)
        {
            int idx = i;
            // Arm the waiter synchronously before enqueuing the write so it genuinely sleeps until Publish().
            var waitTask = notifier.WaitAsync(topicSet, lastSeq, cts.Token).AsTask();

            await streamWriter.ExecuteAsync((unit, _) =>
            {
                using var cmd = unit.Connection.CreateCommand();
                cmd.Transaction = unit.Transaction;
                cmd.CommandText = "INSERT INTO bench_commits (idx) VALUES (@idx);";
                var p = cmd.CreateParameter();
                p.ParameterName = "@idx";
                p.Value = idx;
                cmd.Parameters.Add(p);
                cmd.ExecuteNonQuery();
                unit.RegisterPostCommitTopic(topic);
                return ValueTask.FromResult(true);
            }, cts.Token);

            long wokenSeq = await waitTask;
            long wokenAt = Stopwatch.GetTimestamp();

            Assert.True(wokenSeq > lastSeq, $"Expected strictly increasing commitSeq at iteration {i}: {wokenSeq} <= {lastSeq}.");
            Assert.True(notifier.TryGetPublishedTimestamp(wokenSeq, out long publishedAt), $"Missing publish timestamp for seq {wokenSeq}.");

            latenciesUs[i] = Stopwatch.GetElapsedTime(publishedAt, wokenAt).TotalMicroseconds;
            lastSeq = wokenSeq;
            observedWakeups++;
        }

        sw.Stop();
        var stats = LatencyStats.Compute(latenciesUs);
        var metrics = streamWriter.Metrics;
        double commitsPerSec = commitCount / sw.Elapsed.TotalSeconds;

        output.WriteLine(
            $"[Scenario 4 | CommitNotifier 1000 Commits] wall={sw.Elapsed.TotalMilliseconds:F1}ms " +
            $"observed={observedWakeups}/{commitCount} ({commitsPerSec:F0} commits/s) " +
            $"min={stats.Min:F1}us p50={stats.P50:F1}us p95={stats.P95:F1}us p99={stats.P99:F1}us max={stats.Max:F1}us mean={stats.Mean:F1}us " +
            $"busy_errors={metrics.BusyErrors}");

        Assert.Equal(commitCount, observedWakeups);
        Assert.Equal(0L, metrics.BusyErrors);
        Assert.True(stats.P99 < 50_000.0, $"Expected p99 wakeup < 50ms (50,000us), observed {stats.P99:F1}us.");

        LoadTestSnapshotWriter.TryWrite("t11a-s4-commit-notifier-1000", () => new
        {
            WallMs = Math.Round(sw.Elapsed.TotalMilliseconds, 1),
            Observed = observedWakeups,
            Expected = commitCount,
            CommitsPerSec = Math.Round(commitsPerSec, 0),
            MinUs = Math.Round(stats.Min, 1),
            P50Us = Math.Round(stats.P50, 1),
            P95Us = Math.Round(stats.P95, 1),
            P99Us = Math.Round(stats.P99, 1),
            MaxUs = Math.Round(stats.Max, 1),
            MeanUs = Math.Round(stats.Mean, 1),
            BusyErrors = metrics.BusyErrors,
        });
    }

    // -------------------------------------------------------------------------
    // Helpers & test doubles
    // -------------------------------------------------------------------------

    private static async Task ExecuteNodeStreamAsync(
        SimulatedExecutionNode node,
        StreamWorkSpec spec,
        int deltasPerStream,
        CancellationToken ct)
    {
        var priority = spec.IsForeground ? TurnPriority.Foreground : TurnPriority.Background;
        await using var turnLease = await node.Semaphore.AcquireAsync(priority, ct);
        await using var providerLease = await node.Governor.AcquireAsync(node.ProviderInstanceId.Value, ct);

        var runId = RunId.New();
        var ownerEpoch = new OwnerEpoch(1);
        var now = DateTimeOffset.UtcNow;

        node.Sink.DescribeRun(new RunDescriptor(
            RunId: runId,
            ThreadId: spec.ThreadId,
            ModelId: "noe-load-model",
            Tier: ModelTier.Standard,
            Foreground: spec.IsForeground));

        var session = new ProviderSession(
            InstanceId: node.ProviderInstanceId,
            Generation: BenchmarkGeneration,
            ThreadId: spec.ThreadId,
            OwnerEpoch: ownerEpoch,
            NativeSessionId: new ProviderThreadId($"native-{spec.ThreadId.Value}"),
            ResumeToken: null,
            OpenedAt: now);

        for (int i = 0; i < deltasPerStream; i++)
        {
            // Insert a blank-line boundary midway so every stream produces 2 finalized blocks (mid-turn + turn-end).
            string text = i == (deltasPerStream / 2) - 1
                ? $"tok-{i}\n\n"
                : $"tok-{i} ";

            var delta = new ProviderEvent.TextDelta(text, MessageId: $"msg-{spec.ThreadId.Value}")
            {
                InstanceId = node.ProviderInstanceId,
                ThreadId = spec.ThreadId,
                OwnerEpoch = ownerEpoch,
                RunId = runId,
                Sequence = i + 1,
                OccurredAt = now.AddMilliseconds(i),
            };

            var res = await node.Sink.IngestAsync(session, delta, ct);
            if (!res.IsSuccess)
                throw new InvalidOperationException($"Delta ingest failed for {spec.ThreadId.Value}: {res.Error}");
        }

        var completed = new ProviderEvent.TurnCompleted(
            Usage: new TokenUsage(Input: 120, Output: 64, CacheRead: 32, CacheWrite: 0, Reasoning: 0, CostUsd: 0.001m),
            StopReason: TurnStopReason.EndTurn)
        {
            InstanceId = node.ProviderInstanceId,
            ThreadId = spec.ThreadId,
            OwnerEpoch = ownerEpoch,
            RunId = runId,
            Sequence = deltasPerStream + 1,
            OccurredAt = now.AddMilliseconds(deltasPerStream + 1),
        };

        var doneRes = await node.Sink.IngestAsync(session, completed, ct);
        if (!doneRes.IsSuccess)
            throw new InvalidOperationException($"TurnCompleted ingest failed for {spec.ThreadId.Value}: {doneRes.Error}");

        providerLease.ReportSuccess();
    }

    private static ValueTask<long> QueryScalarLongAsync(ISqliteWriteExecutor writer, string sql, CancellationToken ct) =>
        writer.ExecuteAsync((unit, _) =>
        {
            using var cmd = unit.Connection.CreateCommand();
            cmd.Transaction = unit.Transaction;
            cmd.CommandText = sql;
            object? scalar = cmd.ExecuteScalar();
            return ValueTask.FromResult(scalar is null or DBNull ? 0L : Convert.ToInt64(scalar, CultureInfo.InvariantCulture));
        }, ct);

    private static async Task<long> QueryStreamLongAsync(SqliteReadConnectionPool pool, string sql, CancellationToken ct)
    {
        await using var conn = await pool.OpenAsync(ct);
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        object? scalar = await cmd.ExecuteScalarAsync(ct);
        return scalar is null or DBNull ? 0L : Convert.ToInt64(scalar, CultureInfo.InvariantCulture);
    }

    private static void UpdatePeak(ref int target, int candidate)
    {
        while (true)
        {
            int current = Volatile.Read(ref target);
            if (candidate <= current)
                return;
            if (Interlocked.CompareExchange(ref target, candidate, current) == current)
                return;
        }
    }

    private static void UpdatePeak(ref long target, long candidate)
    {
        while (true)
        {
            long current = Volatile.Read(ref target);
            if (candidate <= current)
                return;
            if (Interlocked.CompareExchange(ref target, candidate, current) == current)
                return;
        }
    }

    private sealed record StreamWorkSpec(int NodeIndex, ThreadId ThreadId, bool IsFocused, bool IsForeground);

    private sealed class SimulatedExecutionNode : IAsyncDisposable
    {
        public SimulatedExecutionNode(
            int nodeIndex,
            IEventStream stream,
            IThreadFocusChecker focusChecker,
            IThreadStreamScopeResolver scopeResolver)
        {
            NodeId = $"exec-node-{nodeIndex}";
            QueueName = new QueueName($"node-{nodeIndex}-effects");
            ProviderInstanceId = new ProviderInstanceId($"provider-node-{nodeIndex}");
            Semaphore = new ForegroundReservedSemaphore(
                ForegroundReservedSemaphore.DefaultMaxPermits,
                ForegroundReservedSemaphore.DefaultReservedForForeground);
            Governor = new AimdConcurrencyGovernor(new AimdGovernorOptions { DefaultMaxConcurrency = 64 });
            Epochs = new OwnerEpochTracker();
            Attempts = new InMemoryRunAttemptStore();
            Facts = new InMemoryRunFactStore();
            Journal = new CountingJournalAppender();
            Sink = new ExecutionEventSink(
                attempts: Attempts,
                facts: new RunFactRecorder(Facts),
                epochs: Epochs,
                focus: focusChecker,
                stream: stream,
                journal: Journal,
                scopes: scopeResolver,
                options: new ExecutionEventsOptions { BackgroundFlushInterval = null });
        }

        public string NodeId { get; }
        public QueueName QueueName { get; }
        public ProviderInstanceId ProviderInstanceId { get; }
        public ForegroundReservedSemaphore Semaphore { get; }
        public AimdConcurrencyGovernor Governor { get; }
        public OwnerEpochTracker Epochs { get; }
        public InMemoryRunAttemptStore Attempts { get; }
        public InMemoryRunFactStore Facts { get; }
        public CountingJournalAppender Journal { get; }
        public ExecutionEventSink Sink { get; }

        public ValueTask DisposeAsync() => Sink.DisposeAsync();
    }

    private sealed class InstrumentedCommitNotifier(CommitNotifier inner) : ICommitNotifier, ICommitSequenceSource
    {
        private readonly ConcurrentDictionary<long, long> _publishedAt = new();

        public long NextSequence() => inner.NextSequence();

        public void Publish(ReadOnlySpan<TopicKey> topics, long commitSeq)
        {
            if (!topics.IsEmpty)
            {
                _publishedAt[commitSeq] = Stopwatch.GetTimestamp();
            }

            inner.Publish(topics, commitSeq);
        }

        public ValueTask<long> WaitAsync(TopicSet topics, long afterSeq, CancellationToken ct = default) =>
            inner.WaitAsync(topics, afterSeq, ct);

        public bool TryGetPublishedTimestamp(long commitSeq, out long timestamp) =>
            _publishedAt.TryGetValue(commitSeq, out timestamp);
    }

    private sealed class SetThreadFocusChecker(IEnumerable<ThreadId> focused) : IThreadFocusChecker
    {
        private readonly FrozenSet<ThreadId> _focused = focused.ToFrozenSet();
        public bool HasFocusedViewer(ThreadId threadId) => _focused.Contains(threadId);
    }

    private sealed class CountingJournalAppender : IJournalFrameAppender
    {
        private long _writes;
        private long _frames;

        public long Writes => Interlocked.Read(ref _writes);
        public long Frames => Interlocked.Read(ref _frames);

        public ValueTask<long> AppendAsync(IReadOnlyList<JournalFrameDraft> frames, CancellationToken ct)
        {
            Interlocked.Increment(ref _writes);
            long total = Interlocked.Add(ref _frames, frames.Count);
            return ValueTask.FromResult(total);
        }
    }

    private sealed class DelegateOutboxHandler(
        string effectType,
        Func<OutboxEffectContext, CancellationToken, ValueTask<OutboxEffectResult>> callback) : IOutboxEffectHandler
    {
        public string EffectType { get; } = effectType;

        public ValueTask<OutboxEffectResult> HandleAsync(OutboxEffectContext context, CancellationToken ct) =>
            callback(context, ct);
    }

    private sealed class StaticThreadOwnershipProvider(PeerId owner, OwnerEpoch epoch) : IThreadOwnershipProvider
    {
        public (PeerId OwnerPeerId, OwnerEpoch OwnerEpoch, bool IsFrozenForTransfer) GetOwnership(IWriteUnit unit, ThreadId threadId) =>
            (owner, epoch, false);
    }

    private readonly record struct LatencyStats(int Count, double Min, double P50, double P95, double P99, double Max, double Mean)
    {
        public static LatencyStats Compute(IEnumerable<double> samples)
        {
            var sorted = samples.ToArray();
            if (sorted.Length == 0)
                return default;

            Array.Sort(sorted);
            double sum = 0;
            for (int i = 0; i < sorted.Length; i++)
                sum += sorted[i];

            return new LatencyStats(
                Count: sorted.Length,
                Min: sorted[0],
                P50: Percentile(sorted, 0.50),
                P95: Percentile(sorted, 0.95),
                P99: Percentile(sorted, 0.99),
                Max: sorted[^1],
                Mean: sum / sorted.Length);
        }

        private static double Percentile(double[] sorted, double p)
        {
            int rank = (int)Math.Ceiling(p * sorted.Length) - 1;
            return sorted[Math.Clamp(rank, 0, sorted.Length - 1)];
        }
    }

    private sealed class TempDbDirectory : IAsyncDisposable
    {
        private readonly DirectoryInfo _dir;

        public TempDbDirectory(string prefix)
        {
            _dir = Directory.CreateTempSubdirectory($"noe-load-{prefix}-");
            MainDbPath = Path.Combine(_dir.FullName, "noe.db");
            StreamDbPath = Path.Combine(_dir.FullName, "noe-stream.db");
        }

        public string MainDbPath { get; }
        public string StreamDbPath { get; }

        public ValueTask DisposeAsync()
        {
            SqliteConnection.ClearAllPools();
            if (_dir.Exists)
            {
                try
                {
                    _dir.Delete(recursive: true);
                }
                catch (IOException)
                {
                    // Best-effort cleanup if a pooled handle is still finalizing.
                }
            }

            return ValueTask.CompletedTask;
        }
    }
}
