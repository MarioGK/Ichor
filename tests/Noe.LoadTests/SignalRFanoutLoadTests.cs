using System.Diagnostics;
using System.Text;
using System.Text.Json;
using Noe.Abstractions.Ui;
using Noe.Contracts.Queues;
using Noe.Primitives;
using Noe.Web.Realtime;
using Noe.Web.Streaming;
using Xunit.Abstractions;

namespace Noe.LoadTests;

public sealed class SignalRFanoutLoadTests(ITestOutputHelper output)
{
    private const string WarmupEventName = "load.warmup";
    private const string CompleteEventName = "load.complete";
    private const string RecoveryEventName = "load.recovery";

    // -------------------------------------------------------------------------
    // Scenario 1: 200 concurrent subscribers fan-out with p50/p95 latency
    // -------------------------------------------------------------------------

    [Fact]
    public async Task Scenario1_200ConcurrentSubscribersFanout_DeliversAllEventsInOrderWithRecordedLatency()
    {
        const int subscriberCount = 200;
        const int eventCount = 200;
        const int expectedTotalDeliveries = subscriberCount * eventCount; // 40,000

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var workspace = new WorkspaceId("ws-signalr-load-s1");
        var stream = new InMemoryNoeEventStream();
        await using var broker = new NoeRealtimeBroker(stream);

        var subscriptions = new INoeRealtimeSubscription[subscriberCount];
        try
        {
            for (int i = 0; i < subscriberCount; i++)
            {
                subscriptions[i] = await broker.SubscribeAsync(
                    new NoeRealtimeSubscriptionFilter(workspace, new UserId($"usr-sr-s1-{i:D3}")),
                    cts.Token);
            }

            Assert.Equal(1, broker.ActiveWorkspaceCount);
            Assert.Equal(subscriberCount, broker.ActiveSubscriptionCount);

            var warmupReady = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            int warmupRemaining = subscriberCount;

            var publishTimestamps = new long[eventCount];
            var lastSubscriberReceiptTimestamps = new long[eventCount];
            var receivedBySubscriber = new List<NoeRealtimeEvent>[subscriberCount];

            const long expectedWarmupSeq = 1;
            const long firstBurstSeq = expectedWarmupSeq + 1;

            Task[] readerTasks = Enumerable.Range(0, subscriberCount).Select(idx => Task.Run(async () =>
            {
                var received = new List<NoeRealtimeEvent>(eventCount);
                bool warmedUp = false;

                await foreach (NoeRealtimeEvent evt in subscriptions[idx].ReadAllAsync(cts.Token))
                {
                    if (!warmedUp && evt.EventName == WarmupEventName)
                    {
                        warmedUp = true;
                        if (Interlocked.Decrement(ref warmupRemaining) == 0)
                            warmupReady.TrySetResult();
                        continue;
                    }

                    long nowTs = Stopwatch.GetTimestamp();
                    int slot = (int)(evt.Sequence - firstBurstSeq);
                    if ((uint)slot < (uint)eventCount)
                        UpdatePeak(ref lastSubscriberReceiptTimestamps[slot], nowTs);

                    received.Add(evt);
                    if (received.Count == eventCount)
                        break;
                }

                receivedBySubscriber[idx] = received;
            }, cts.Token)).ToArray();

            long warmupSeq = await AppendAsync(stream, workspace, WarmupEventName, """{"phase":"warmup"}""", ct: cts.Token);
            Assert.Equal(expectedWarmupSeq, warmupSeq);
            await warmupReady.Task.WaitAsync(cts.Token);

            var expectedSeqs = new long[eventCount];
            string[] eventKinds = [NoeStreamKinds.CardUpsert, NoeStreamKinds.NeedsYou, NoeStreamKinds.SwarmStatus, "work_item.updated"];

            var sw = Stopwatch.StartNew();
            for (int i = 0; i < eventCount; i++)
            {
                string kind = eventKinds[i % eventKinds.Length];
                publishTimestamps[i] = Stopwatch.GetTimestamp();
                long seq = await AppendAsync(stream, workspace, kind, $$"""{"index":{{i}}}""", ct: cts.Token);
                Assert.Equal(firstBurstSeq + i, seq);
                expectedSeqs[i] = seq;
            }

            await Task.WhenAll(readerTasks);
            sw.Stop();

            var fanoutLatenciesMs = new double[eventCount];
            for (int i = 0; i < eventCount; i++)
            {
                Assert.True(lastSubscriberReceiptTimestamps[i] >= publishTimestamps[i], $"Event index {i} missing receipt timestamp.");
                fanoutLatenciesMs[i] = Stopwatch.GetElapsedTime(publishTimestamps[i], lastSubscriberReceiptTimestamps[i]).TotalMilliseconds;
            }

            var latency = LatencyStats.Compute(fanoutLatenciesMs);
            int totalDeliveries = receivedBySubscriber.Sum(static list => list.Count);
            double deliveriesPerSec = totalDeliveries / Math.Max(sw.Elapsed.TotalSeconds, 1e-6);

            output.WriteLine(
                $"[Scenario 1 | 200-Subscriber Fan-out] wall={sw.Elapsed.TotalMilliseconds:F1}ms " +
                $"events={eventCount} subscribers={subscriberCount} deliveries={totalDeliveries} ({deliveriesPerSec:F0} deliveries/s)");
            output.WriteLine(
                $"[Scenario 1 | Fan-out Latency (publish->200th subscriber)] samples={latency.Count} " +
                $"p50={latency.P50:F3}ms p95={latency.P95:F3}ms p99={latency.P99:F3}ms max={latency.Max:F3}ms mean={latency.Mean:F3}ms");

            Assert.Equal(expectedTotalDeliveries, totalDeliveries);
            Assert.Equal(eventCount, latency.Count);
            Assert.True(latency.P50 >= 0.0, $"Expected non-negative p50 latency, observed {latency.P50:F3}ms.");
            Assert.True(latency.P95 >= latency.P50, $"Expected p95 ({latency.P95:F3}ms) >= p50 ({latency.P50:F3}ms).");
            Assert.Equal(expectedSeqs[^1], broker.CurrentHeadSequence);

            for (int s = 0; s < subscriberCount; s++)
            {
                List<NoeRealtimeEvent> received = receivedBySubscriber[s];
                Assert.Equal(eventCount, received.Count);
                Assert.Equal(expectedSeqs[^1], subscriptions[s].LastSequence);

                for (int i = 0; i < eventCount; i++)
                {
                    Assert.Equal(expectedSeqs[i], received[i].Sequence);
                    Assert.Equal(workspace, received[i].WorkspaceId);
                }
            }

            LoadTestSnapshotWriter.TryWrite("signalr-s1-200sub-fanout", () => new
            {
                WallMs = Math.Round(sw.Elapsed.TotalMilliseconds, 2),
                Events = eventCount,
                Subscribers = subscriberCount,
                Deliveries = totalDeliveries,
                DeliveriesPerSec = Math.Round(deliveriesPerSec, 0),
                Latency = new
                {
                    Samples = latency.Count,
                    P50Ms = Math.Round(latency.P50, 3),
                    P95Ms = Math.Round(latency.P95, 3),
                    P99Ms = Math.Round(latency.P99, 3),
                    MaxMs = Math.Round(latency.Max, 3),
                    MeanMs = Math.Round(latency.Mean, 3),
                },
            });
        }
        finally
        {
            foreach (INoeRealtimeSubscription? sub in subscriptions)
            {
                if (sub is not null)
                    await sub.DisposeAsync();
            }
        }

        Assert.Equal(0, broker.ActiveSubscriptionCount);
        Assert.Equal(0, broker.ActiveWorkspaceCount);
    }

    // -------------------------------------------------------------------------
    // Scenario 2: 200 tok/s streaming delta coalescing for one focused thread
    // -------------------------------------------------------------------------

    [Fact]
    public async Task Scenario2_200TokPerSecStreamingDeltaCoalescing_PreservesExactTextWithFewerWireMessages()
    {
        const int burstCount = 5;
        const int deltasPerBurst = 80;
        const int totalDeltas = burstCount * deltasPerBurst; // 400 tokens
        const int interBurstDelayMs = 30;
        const string blockId = "blk-sr-s2-stream";

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var workspace = new WorkspaceId("ws-signalr-load-s2");
        var project = new ProjectId("prj-sr-s2");
        var focusedThread = new ThreadId("thr-sr-s2-focused");
        var otherThread = new ThreadId("thr-sr-s2-other");

        var stream = new InMemoryNoeEventStream();
        await using var broker = new NoeRealtimeBroker(
            stream,
            new NoeRealtimeOptions
            {
                CoalesceWindow = TimeSpan.FromMilliseconds(20),
                MaxCoalescedChars = 64 * 1024,
            });

        await using INoeRealtimeSubscription focused = await broker.SubscribeAsync(
            new NoeRealtimeSubscriptionFilter(workspace, new UserId("usr-sr-s2-focused"), project, focusedThread),
            cts.Token);
        await using INoeRealtimeSubscription unfocused = await broker.SubscribeAsync(
            new NoeRealtimeSubscriptionFilter(workspace, new UserId("usr-sr-s2-other"), project, otherThread),
            cts.Token);

        var warmupReady = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        int warmupRemaining = 2;

        var focusedReceived = new List<NoeRealtimeEvent>();
        var unfocusedReceived = new List<NoeRealtimeEvent>();

        Task focusedReader = Task.Run(async () =>
        {
            bool warmedUp = false;
            await foreach (NoeRealtimeEvent evt in focused.ReadAllAsync(cts.Token))
            {
                if (!warmedUp && evt.EventName == WarmupEventName)
                {
                    warmedUp = true;
                    if (Interlocked.Decrement(ref warmupRemaining) == 0)
                        warmupReady.TrySetResult();
                    continue;
                }

                focusedReceived.Add(evt);
                if (evt.EventName == CompleteEventName)
                    break;
            }
        }, cts.Token);

        Task unfocusedReader = Task.Run(async () =>
        {
            bool warmedUp = false;
            await foreach (NoeRealtimeEvent evt in unfocused.ReadAllAsync(cts.Token))
            {
                if (!warmedUp && evt.EventName == WarmupEventName)
                {
                    warmedUp = true;
                    if (Interlocked.Decrement(ref warmupRemaining) == 0)
                        warmupReady.TrySetResult();
                    continue;
                }

                unfocusedReceived.Add(evt);
                if (evt.EventName == CompleteEventName)
                    break;
            }
        }, cts.Token);

        await AppendAsync(stream, workspace, WarmupEventName, """{"phase":"warmup"}""", ct: cts.Token);
        await warmupReady.Task.WaitAsync(cts.Token);

        // Build 400 tokens including JSON-escaped, HTML-special, newline, and Unicode sequences.
        var expectedTextBuilder = new StringBuilder(totalDeltas * 10);
        var tokens = new string[totalDeltas];
        for (int i = 0; i < totalDeltas; i++)
        {
            string token = (i % 64) switch
            {
                11 => "\"quoted\"\\slash\n",
                29 => "<tag>&amp;'",
                47 => "λ→π ",
                _ => $"t{i:D3} ",
            };
            tokens[i] = token;
            expectedTextBuilder.Append(token);
        }

        string expectedText = expectedTextBuilder.ToString();

        var sw = Stopwatch.StartNew();
        long lastDeltaSeq = 0;
        int tokenIndex = 0;

        for (int burst = 0; burst < burstCount; burst++)
        {
            for (int j = 0; j < deltasPerBurst; j++)
            {
                string payload = JsonSerializer.Serialize(
                    new TokenDeltaPayload(focusedThread.Value, blockId, tokens[tokenIndex], Count: 1),
                    NoeStreamingJsonContext.Default.TokenDeltaPayload);

                lastDeltaSeq = await AppendAsync(
                    stream,
                    workspace,
                    NoeStreamKinds.TokenDelta,
                    payload,
                    project,
                    focusedThread,
                    cts.Token);
                tokenIndex++;
            }

            if (burst < burstCount - 1)
                await Task.Delay(interBurstDelayMs, cts.Token);
        }

        string blockFinalPayload = JsonSerializer.Serialize(
            new BlockFinalPayload(focusedThread.Value, blockId, expectedText),
            NoeStreamingJsonContext.Default.BlockFinalPayload);
        long blockFinalSeq = await AppendAsync(
            stream,
            workspace,
            NoeStreamKinds.BlockFinal,
            blockFinalPayload,
            project,
            focusedThread,
            cts.Token);

        long completeSeq = await AppendAsync(stream, workspace, CompleteEventName, """{"phase":"complete"}""", ct: cts.Token);

        await Task.WhenAll(focusedReader, unfocusedReader);
        sw.Stop();

        List<NoeRealtimeEvent> deltaWireMessages = focusedReceived
            .Where(static e => e.EventName == NoeStreamKinds.TokenDelta)
            .ToList();

        double tokensPerSec = totalDeltas / Math.Max(sw.Elapsed.TotalSeconds, 1e-6);
        double collapseFactor = (double)totalDeltas / Math.Max(1, deltaWireMessages.Count);

        output.WriteLine(
            $"[Scenario 2 | Delta Coalescing] wall={sw.Elapsed.TotalMilliseconds:F1}ms " +
            $"tokens={totalDeltas} ({tokensPerSec:F0} tok/s) -> wire_messages={deltaWireMessages.Count} " +
            $"({collapseFactor:F1}x collapse) chars={expectedText.Length}");

        Assert.Equal(totalDeltas, tokenIndex);
        Assert.True(tokensPerSec >= 200.0, $"Expected burst publish rate >= 200 tok/s, observed {tokensPerSec:F1} tok/s.");
        Assert.InRange(deltaWireMessages.Count, 1, totalDeltas / 4); // >= 4x reduction in wire messages

        var reconstructed = new StringBuilder(expectedText.Length);
        int mergedTokenCount = 0;
        long previousSeq = 0;

        foreach (NoeRealtimeEvent evt in deltaWireMessages)
        {
            Assert.Equal(workspace, evt.WorkspaceId);
            Assert.True(evt.Sequence > previousSeq, $"Expected strictly increasing sequence after {previousSeq}, got {evt.Sequence}.");
            previousSeq = evt.Sequence;

            using JsonDocument doc = JsonDocument.Parse(evt.PayloadJson);
            JsonElement root = doc.RootElement;
            Assert.Equal(focusedThread.Value, root.GetProperty("threadId").GetString());
            Assert.Equal(blockId, root.GetProperty("blockId").GetString());
            reconstructed.Append(root.GetProperty("text").GetString());
            mergedTokenCount += root.GetProperty("count").GetInt32();
        }

        Assert.Equal(expectedText, reconstructed.ToString());
        Assert.Equal(totalDeltas, mergedTokenCount);
        Assert.Equal(lastDeltaSeq, deltaWireMessages[^1].Sequence);

        // block.final flushes the last tail and arrives immediately after all token deltas, before load.complete.
        Assert.Equal(deltaWireMessages.Count + 2, focusedReceived.Count);
        Assert.Equal(NoeStreamKinds.BlockFinal, focusedReceived[^2].EventName);
        Assert.Equal(blockFinalSeq, focusedReceived[^2].Sequence);
        Assert.Equal(CompleteEventName, focusedReceived[^1].EventName);
        Assert.Equal(completeSeq, focusedReceived[^1].Sequence);

        // Unfocused subscriber must see zero token.delta / block.final events for focusedThread.
        NoeRealtimeEvent unfocusedOnly = Assert.Single(unfocusedReceived);
        Assert.Equal(CompleteEventName, unfocusedOnly.EventName);
        Assert.Equal(completeSeq, unfocusedOnly.Sequence);

        LoadTestSnapshotWriter.TryWrite("signalr-s2-delta-coalescing", () => new
        {
            WallMs = Math.Round(sw.Elapsed.TotalMilliseconds, 2),
            TokensPublished = totalDeltas,
            TokensPerSec = Math.Round(tokensPerSec, 0),
            WireMessages = deltaWireMessages.Count,
            CollapseFactor = Math.Round(collapseFactor, 1),
            PreservedChars = expectedText.Length,
        });
    }

    // -------------------------------------------------------------------------
    // Scenario 3: Slow-client isolation (1 stalled vs 50 healthy subscribers)
    // -------------------------------------------------------------------------

    [Fact]
    public async Task Scenario3_SlowClientIsolation_StalledSubscriberResyncsWithoutImpactOnHealthySubscribers()
    {
        const int healthyCount = 50;
        const int channelCapacity = 64;
        const int pumpBatchSize = 32;
        const int waveCount = 7;
        const int eventsPerWave = 32;
        const int totalBurstEvents = waveCount * eventsPerWave; // 224 (3.5x channelCapacity)

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var workspace = new WorkspaceId("ws-signalr-load-s3");
        var stream = new InMemoryNoeEventStream();
        await using var broker = new NoeRealtimeBroker(
            stream,
            new NoeRealtimeOptions
            {
                ChannelCapacity = channelCapacity,
                PumpBatchSize = pumpBatchSize,
            });

        INoeRealtimeSubscription? slowSub = null;
        var healthySubs = new INoeRealtimeSubscription[healthyCount];
        try
        {
            // Register the intentionally stalled subscriber first so by the time healthy subscribers receive
            // wave N's final event, the pump has already offered every event of wave N to the stalled channel.
            slowSub = await broker.SubscribeAsync(
                new NoeRealtimeSubscriptionFilter(workspace, new UserId("usr-sr-s3-slow")),
                cts.Token);

            for (int i = 0; i < healthyCount; i++)
            {
                healthySubs[i] = await broker.SubscribeAsync(
                    new NoeRealtimeSubscriptionFilter(workspace, new UserId($"usr-sr-s3-healthy-{i:D2}")),
                    cts.Token);
            }

            Assert.Equal(1, broker.ActiveWorkspaceCount);
            Assert.Equal(healthyCount + 1, broker.ActiveSubscriptionCount);

            const long expectedWarmupSeq = 1;
            const long firstBurstSeq = expectedWarmupSeq + 1;

            var warmupReady = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            int warmupRemaining = healthyCount + 1;
            var resumeSlowReading = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

            var waveGates = new TaskCompletionSource[waveCount];
            var waveRemaining = new int[waveCount];
            var waveEndSeqs = new long[waveCount];
            for (int w = 0; w < waveCount; w++)
            {
                waveGates[w] = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                waveRemaining[w] = healthyCount;
                waveEndSeqs[w] = firstBurstSeq + ((w + 1) * eventsPerWave) - 1;
            }

            var slowReceived = new List<NoeRealtimeEvent>();
            Task slowReader = Task.Run(async () =>
            {
                bool warmedUp = false;
                await foreach (NoeRealtimeEvent evt in slowSub.ReadAllAsync(cts.Token))
                {
                    if (!warmedUp && evt.EventName == WarmupEventName)
                    {
                        warmedUp = true;
                        if (Interlocked.Decrement(ref warmupRemaining) == 0)
                            warmupReady.TrySetResult();

                        // Intentionally stall this consumer until all burst waves finish.
                        await resumeSlowReading.Task.WaitAsync(cts.Token);
                        continue;
                    }

                    slowReceived.Add(evt);
                    if (evt.EventName == RecoveryEventName)
                        break;
                }
            }, cts.Token);

            var healthyReceived = new List<NoeRealtimeEvent>[healthyCount];
            Task[] healthyReaders = Enumerable.Range(0, healthyCount).Select(idx => Task.Run(async () =>
            {
                var received = new List<NoeRealtimeEvent>(totalBurstEvents + 1);
                bool warmedUp = false;
                int nextWave = 0;

                await foreach (NoeRealtimeEvent evt in healthySubs[idx].ReadAllAsync(cts.Token))
                {
                    if (!warmedUp && evt.EventName == WarmupEventName)
                    {
                        warmedUp = true;
                        if (Interlocked.Decrement(ref warmupRemaining) == 0)
                            warmupReady.TrySetResult();
                        continue;
                    }

                    received.Add(evt);
                    while (nextWave < waveCount && evt.Sequence >= waveEndSeqs[nextWave])
                    {
                        if (Interlocked.Decrement(ref waveRemaining[nextWave]) == 0)
                            waveGates[nextWave].TrySetResult();
                        nextWave++;
                    }

                    if (evt.EventName == RecoveryEventName)
                        break;
                }

                healthyReceived[idx] = received;
            }, cts.Token)).ToArray();

            long warmupSeq = await AppendAsync(stream, workspace, WarmupEventName, """{"phase":"warmup"}""", ct: cts.Token);
            Assert.Equal(expectedWarmupSeq, warmupSeq);
            await warmupReady.Task.WaitAsync(cts.Token);

            var expectedBurstSeqs = new long[totalBurstEvents];
            var waveDurationsMs = new double[waveCount];
            var totalSw = Stopwatch.StartNew();

            int burstIndex = 0;
            for (int w = 0; w < waveCount; w++)
            {
                long waveStartTs = Stopwatch.GetTimestamp();
                for (int j = 0; j < eventsPerWave; j++)
                {
                    long seq = await AppendAsync(
                        stream,
                        workspace,
                        NoeStreamKinds.CardUpsert,
                        $$"""{"wave":{{w}},"index":{{burstIndex}}}""",
                        ct: cts.Token);
                    Assert.Equal(firstBurstSeq + burstIndex, seq);
                    expectedBurstSeqs[burstIndex] = seq;
                    burstIndex++;
                }

                // Wait for all 50 healthy subscribers to drain this wave while slow stays completely stalled.
                await waveGates[w].Task.WaitAsync(cts.Token);
                waveDurationsMs[w] = Stopwatch.GetElapsedTime(waveStartTs).TotalMilliseconds;
            }

            totalSw.Stop();

            // Publish recovery sentinel and wake up the stalled client to observe its resync + clean recovery.
            long recoverySeq = await AppendAsync(stream, workspace, RecoveryEventName, """{"phase":"recovery"}""", ct: cts.Token);
            resumeSlowReading.TrySetResult();

            await Task.WhenAll(healthyReaders.Append(slowReader));

            var waveLatency = LatencyStats.Compute(waveDurationsMs);
            List<NoeRealtimeEvent> slowResyncs = slowReceived
                .Where(static e => e.EventName == NoeRealtimeBroker.ResyncEventName)
                .ToList();

            output.WriteLine(
                $"[Scenario 3 | Slow-Client Isolation] wall={totalSw.Elapsed.TotalMilliseconds:F1}ms " +
                $"healthy={healthyCount} burst_events={totalBurstEvents} " +
                $"wave_p50={waveLatency.P50:F2}ms wave_p95={waveLatency.P95:F2}ms " +
                $"slow_buffered_and_recovery={slowReceived.Count} slow_resyncs={slowResyncs.Count}");

            // Healthy subscribers: 0 drops, 0 resyncs, exact ordering across all 50 clients.
            long[] expectedHealthySeqs = [.. expectedBurstSeqs, recoverySeq];
            for (int h = 0; h < healthyCount; h++)
            {
                List<NoeRealtimeEvent> received = healthyReceived[h];
                Assert.Equal(expectedHealthySeqs.Length, received.Count);
                Assert.DoesNotContain(received, static e => e.EventName == NoeRealtimeBroker.ResyncEventName);
                Assert.Equal(recoverySeq, healthySubs[h].LastSequence);

                for (int i = 0; i < expectedHealthySeqs.Length; i++)
                {
                    Assert.Equal(expectedHealthySeqs[i], received[i].Sequence);
                    Assert.Equal(workspace, received[i].WorkspaceId);
                }
            }

            // Stalled subscriber: bounded channel enforced, received stream.resync(slow_consumer), and recovered cleanly.
            Assert.NotEmpty(slowResyncs);
            Assert.InRange(slowReceived.Count, 2, channelCapacity + 1);

            NoeRealtimeEvent resync = slowResyncs[^1];
            Assert.Equal(workspace, resync.WorkspaceId);
            using (JsonDocument doc = JsonDocument.Parse(resync.PayloadJson))
            {
                JsonElement root = doc.RootElement;
                Assert.Equal("slow_consumer", root.GetProperty("reason").GetString());
                long resumeSeq = root.GetProperty("resumeSequence").GetInt64();
                long headSeq = root.GetProperty("headSequence").GetInt64();
                Assert.True(resumeSeq > warmupSeq, $"Expected resync resumeSequence ({resumeSeq}) > warmup ({warmupSeq}).");
                Assert.True(headSeq >= resumeSeq, $"Expected resync headSequence ({headSeq}) >= resumeSequence ({resumeSeq}).");
            }

            Assert.Equal(RecoveryEventName, slowReceived[^1].EventName);
            Assert.Equal(recoverySeq, slowReceived[^1].Sequence);
            Assert.Equal(recoverySeq, slowSub.LastSequence);

            LoadTestSnapshotWriter.TryWrite("signalr-s3-slow-client-isolation", () => new
            {
                WallMs = Math.Round(totalSw.Elapsed.TotalMilliseconds, 2),
                HealthySubscribers = healthyCount,
                BurstEvents = totalBurstEvents,
                ChannelCapacity = channelCapacity,
                HealthyDrops = 0,
                HealthyResyncs = 0,
                SlowObservedEvents = slowReceived.Count,
                SlowResyncEvents = slowResyncs.Count,
                WaveLatency = new
                {
                    P50Ms = Math.Round(waveLatency.P50, 2),
                    P95Ms = Math.Round(waveLatency.P95, 2),
                    MaxMs = Math.Round(waveLatency.Max, 2),
                },
            });
        }
        finally
        {
            if (slowSub is not null)
                await slowSub.DisposeAsync();
            foreach (INoeRealtimeSubscription? sub in healthySubs)
            {
                if (sub is not null)
                    await sub.DisposeAsync();
            }
        }

        Assert.Equal(0, broker.ActiveSubscriptionCount);
        Assert.Equal(0, broker.ActiveWorkspaceCount);
    }

    // -------------------------------------------------------------------------
    // Scenario 4: Multi-team isolation under load (4 teams x 100 events, 80 subs)
    // -------------------------------------------------------------------------

    [Fact]
    public async Task Scenario4_MultiTeamIsolationUnderLoad_ZeroCrossTeamLeakageAcrossAllSubscribers()
    {
        const int teamCount = 4;
        const int subscribersPerTeam = 20;
        const int totalSubscribers = teamCount * subscribersPerTeam; // 80
        const int eventsPerTeam = 100;
        const int committedBurstPerTeam = 79;
        const int localEventsPerTeam = 20;
        const int expectedCommittedPerTeam = committedBurstPerTeam + 1; // +1 final sentinel = 80 committed + 20 local = 100

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        var stream = new InMemoryNoeEventStream();
        await using var broker = new NoeRealtimeBroker(stream);

        // Intentionally reuse identical project and thread IDs across all 4 teams to prove isolation
        // relies strictly on WorkspaceId boundaries, not incidental project/thread uniqueness.
        var sharedProject = new ProjectId("prj-sr-s4-shared");
        var sharedThread = new ThreadId("thr-sr-s4-shared");

        var teams = Enumerable.Range(0, teamCount)
            .Select(static t => new WorkspaceId($"ws-sr-s4-team-{t}"))
            .ToArray();

        var subscriptions = new INoeRealtimeSubscription[teamCount][];
        try
        {
            for (int t = 0; t < teamCount; t++)
            {
                subscriptions[t] = new INoeRealtimeSubscription[subscribersPerTeam];
                for (int s = 0; s < subscribersPerTeam; s++)
                {
                    subscriptions[t][s] = await broker.SubscribeAsync(
                        new NoeRealtimeSubscriptionFilter(
                            teams[t],
                            new UserId($"usr-sr-s4-t{t}-s{s:D2}"),
                            sharedProject,
                            sharedThread),
                        cts.Token);
                }
            }

            Assert.Equal(teamCount, broker.ActiveWorkspaceCount);
            Assert.Equal(totalSubscribers, broker.ActiveSubscriptionCount);

            var warmupReady = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            int warmupRemaining = totalSubscribers;

            var receivedByTeam = new List<NoeRealtimeEvent>[teamCount][];
            var readerTasks = new List<Task>(totalSubscribers);

            for (int t = 0; t < teamCount; t++)
            {
                int teamIdx = t;
                WorkspaceId teamWorkspace = teams[teamIdx];
                receivedByTeam[teamIdx] = new List<NoeRealtimeEvent>[subscribersPerTeam];

                for (int s = 0; s < subscribersPerTeam; s++)
                {
                    int subIdx = s;
                    INoeRealtimeSubscription sub = subscriptions[teamIdx][subIdx];
                    readerTasks.Add(Task.Run(async () =>
                    {
                        var received = new List<NoeRealtimeEvent>(eventsPerTeam);
                        bool warmedUp = false;

                        await foreach (NoeRealtimeEvent evt in sub.ReadAllAsync(cts.Token))
                        {
                            if (!warmedUp && evt.EventName == WarmupEventName)
                            {
                                warmedUp = true;
                                if (Interlocked.Decrement(ref warmupRemaining) == 0)
                                    warmupReady.TrySetResult();
                                continue;
                            }

                            received.Add(evt);
                            if (evt.EventName == CompleteEventName && evt.WorkspaceId == teamWorkspace)
                                break;
                        }

                        receivedByTeam[teamIdx][subIdx] = received;
                    }, cts.Token));
                }
            }

            for (int t = 0; t < teamCount; t++)
                await AppendAsync(stream, teams[t], WarmupEventName, $$"""{"team":{{t}},"phase":"warmup"}""", ct: cts.Token);

            await warmupReady.Task.WaitAsync(cts.Token);

            var startBarrier = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var expectedCommittedSeqs = new List<long>[teamCount];
            for (int t = 0; t < teamCount; t++)
                expectedCommittedSeqs[t] = new List<long>(expectedCommittedPerTeam);

            var sw = Stopwatch.StartNew();

            // All 4 teams concurrently publish 99 interleaved committed + local events each.
            Task[] publisherTasks = Enumerable.Range(0, teamCount).Select(teamIdx => Task.Run(async () =>
            {
                WorkspaceId teamWorkspace = teams[teamIdx];
                await startBarrier.Task.WaitAsync(cts.Token);

                int committedSent = 0;
                int localSent = 0;

                for (int i = 0; i < committedBurstPerTeam + localEventsPerTeam; i++)
                {
                    bool sendLocal = localSent < localEventsPerTeam && (i % 5 == 4 || committedSent == committedBurstPerTeam);
                    if (sendLocal)
                    {
                        string payload = $$"""{"team":{{teamIdx}},"teamId":"{{teamWorkspace.Value}}","origin":"local","localIndex":{{localSent}}}""";
                        await broker.PublishLocalAsync(
                            new NoeRealtimeEvent(0, "work_item.updated", teamWorkspace, sharedProject, null, payload, default),
                            cts.Token);
                        localSent++;
                    }
                    else
                    {
                        bool threadScoped = (committedSent & 1) == 1;
                        string kind = threadScoped ? NoeStreamKinds.MessageCreated : NoeStreamKinds.CardUpsert;
                        string payload = $$"""{"team":{{teamIdx}},"teamId":"{{teamWorkspace.Value}}","origin":"committed","committedIndex":{{committedSent}},"threadId":"{{sharedThread.Value}}"}""";
                        long seq = await AppendAsync(
                            stream,
                            teamWorkspace,
                            kind,
                            payload,
                            sharedProject,
                            threadScoped ? sharedThread : null,
                            cts.Token);
                        expectedCommittedSeqs[teamIdx].Add(seq);
                        committedSent++;
                    }
                }

                Assert.Equal(committedBurstPerTeam, committedSent);
                Assert.Equal(localEventsPerTeam, localSent);
            }, cts.Token)).ToArray();

            startBarrier.TrySetResult();
            await Task.WhenAll(publisherTasks);

            // Publish the 100th event (committed sentinel) for each team strictly after all 4 concurrent
            // publishers finished, guaranteeing any hypothetical cross-team leak from events 1..99 arrives first.
            var finalTeamSeqs = new long[teamCount];
            for (int t = 0; t < teamCount; t++)
            {
                WorkspaceId teamWorkspace = teams[t];
                string payload = $$"""{"team":{{t}},"teamId":"{{teamWorkspace.Value}}","origin":"committed","committedIndex":{{committedBurstPerTeam}}}""";
                long finalSeq = await AppendAsync(stream, teamWorkspace, CompleteEventName, payload, sharedProject, ct: cts.Token);
                finalTeamSeqs[t] = finalSeq;
                expectedCommittedSeqs[t].Add(finalSeq);
            }

            await Task.WhenAll(readerTasks);
            sw.Stop();

            int totalDeliveries = 0;
            int crossTeamLeaks = 0;

            for (int t = 0; t < teamCount; t++)
            {
                WorkspaceId expectedWorkspace = teams[t];
                List<long> expectedSeqs = expectedCommittedSeqs[t];

                for (int s = 0; s < subscribersPerTeam; s++)
                {
                    List<NoeRealtimeEvent> received = receivedByTeam[t][s];
                    totalDeliveries += received.Count;

                    var committedSeqs = new List<long>(expectedCommittedPerTeam);
                    var localIndices = new List<int>(localEventsPerTeam);
                    long prevLocalSeq = 0;

                    foreach (NoeRealtimeEvent evt in received)
                    {
                        if (evt.WorkspaceId != expectedWorkspace)
                            crossTeamLeaks++;

                        using JsonDocument doc = JsonDocument.Parse(evt.PayloadJson);
                        JsonElement root = doc.RootElement;
                        int payloadTeam = root.GetProperty("team").GetInt32();
                        string? payloadTeamId = root.GetProperty("teamId").GetString();

                        if (payloadTeam != t || !string.Equals(payloadTeamId, expectedWorkspace.Value, StringComparison.Ordinal))
                            crossTeamLeaks++;

                        if (NoeRealtimeBroker.IsLocalSequence(evt.Sequence))
                        {
                            Assert.True(evt.Sequence > prevLocalSeq, $"Team {t} subscriber {s}: non-monotonic local sequence {evt.Sequence} after {prevLocalSeq}.");
                            prevLocalSeq = evt.Sequence;
                            localIndices.Add(root.GetProperty("localIndex").GetInt32());
                        }
                        else
                        {
                            committedSeqs.Add(evt.Sequence);
                        }
                    }

                    Assert.Equal(eventsPerTeam, received.Count);
                    Assert.Equal(expectedSeqs, committedSeqs);
                    Assert.Equal(Enumerable.Range(0, localEventsPerTeam), localIndices);
                    Assert.Equal(finalTeamSeqs[t], subscriptions[t][s].LastSequence);
                }
            }

            output.WriteLine(
                $"[Scenario 4 | Multi-Team Isolation] wall={sw.Elapsed.TotalMilliseconds:F1}ms " +
                $"teams={teamCount} subscribers={totalSubscribers} events_per_team={eventsPerTeam} " +
                $"deliveries={totalDeliveries} cross_team_leaks={crossTeamLeaks}");

            Assert.Equal(0, crossTeamLeaks);
            Assert.Equal(teamCount * subscribersPerTeam * eventsPerTeam, totalDeliveries);

            LoadTestSnapshotWriter.TryWrite("signalr-s4-multi-team-isolation", () => new
            {
                WallMs = Math.Round(sw.Elapsed.TotalMilliseconds, 2),
                Teams = teamCount,
                SubscribersPerTeam = subscribersPerTeam,
                TotalSubscribers = totalSubscribers,
                EventsPerTeam = eventsPerTeam,
                TotalDeliveries = totalDeliveries,
                CrossTeamLeaks = crossTeamLeaks,
            });
        }
        finally
        {
            for (int t = 0; t < teamCount; t++)
            {
                if (subscriptions[t] is null)
                    continue;
                foreach (INoeRealtimeSubscription? sub in subscriptions[t])
                {
                    if (sub is not null)
                        await sub.DisposeAsync();
                }
            }
        }

        Assert.Equal(0, broker.ActiveSubscriptionCount);
        Assert.Equal(0, broker.ActiveWorkspaceCount);
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    private static ValueTask<long> AppendAsync(
        InMemoryNoeEventStream stream,
        WorkspaceId workspace,
        string kind,
        string payloadJson,
        ProjectId? projectId = null,
        ThreadId? threadId = null,
        CancellationToken ct = default) =>
        stream.AppendAsync(
            new StreamAppend(
                new TopicKey($"ws:{workspace.Value}"),
                workspace,
                kind,
                payloadJson,
                DateTimeOffset.UtcNow,
                projectId,
                threadId),
            ct);

    private static void UpdatePeak(ref long location, long value)
    {
        long current = Volatile.Read(ref location);
        while (value > current)
        {
            long observed = Interlocked.CompareExchange(ref location, value, current);
            if (observed == current)
                return;
            current = observed;
        }
    }

    private readonly record struct LatencyStats(int Count, double Min, double P50, double P95, double P99, double Max, double Mean)
    {
        public static LatencyStats Compute(IEnumerable<double> samples)
        {
            double[] sorted = samples.ToArray();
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
}
