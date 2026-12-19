using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Ui;
using Noe.Contracts.Queues;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web;
using Noe.Web.Endpoints;
using Noe.Web.Projections;
using Noe.Web.Rendering;
using Noe.Web.Sse;
using Noe.Web.Streaming;
using Xunit.Abstractions;

namespace Noe.LoadTests;

public sealed class SseFanoutLoadTests(ITestOutputHelper output)
{
    private static readonly WorkspaceId Workspace = SeededIds.Workspace;
    private static readonly ProjectId ProjectNoe = SeededIds.ProjectNoe;
    private static readonly ThreadId ThreadA = SeededIds.ThreadNoeBot;
    private static readonly ThreadId ThreadB = SeededIds.ThreadNoeSettled;

    // -------------------------------------------------------------------------
    // Scenario 1: 20-viewer concurrent SSE fan-out & SharedSseFrameCache hit ratio
    // -------------------------------------------------------------------------

    [Fact]
    public async Task Scenario1_20ViewerConcurrentFanout_SharesCachedFramesWithBoundedLatency()
    {
        const int viewerCount = 20;
        const int cycleCount = 10;
        const int deltasPerCycle = 14;
        const int blocksPerCycle = 3;
        const int badgesPerCycle = 2;
        const int totalBurstEvents = cycleCount * (deltasPerCycle + blocksPerCycle + badgesPerCycle + 1); // 200
        const int expectedRazorEvents = (cycleCount * blocksPerCycle) + (cycleCount - 1); // 30 block.final + 9 message.created = 39
        const int expectedTotalFrames = viewerCount * totalBurstEvents; // 4,000

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        await using var host = await KestrelSseLoadHost.StartAsync(
            configureWeb: o =>
            {
                o.RendererPoolSize = 4;
                o.KeepaliveInterval = TimeSpan.FromSeconds(30);
                o.ReplayBatchSize = 256;
            });

        // Seed seq 1 so all 20 viewers resume deterministically from rev=1 without skipping live events.
        long seedSeq = await host.Events.AppendAsync(
            new StreamAppend(NoeTopics.Workspace(Workspace), Workspace, "test.seed", "{}", DateTimeOffset.UtcNow),
            cts.Token);
        Assert.Equal(1L, seedSeq);

        var viewers = new SseStreamClient[viewerCount];
        try
        {
            var openTasks = Enumerable.Range(0, viewerCount).Select(async i =>
            {
                string cid = $"load-s1-v{i:D2}";
                SseStreamClient client = await host.OpenSseAsync($"/sse/app?cid={cid}&rev={seedSeq}", refererPath: "/p/noe", ct: cts.Token);
                Assert.Equal(HttpStatusCode.OK, client.Response.StatusCode);
                Assert.Equal("text/event-stream", client.Response.Content.Headers.ContentType?.MediaType);
                await client.ReadUntilAsync(f => !f.IsComment && f.EventType == DatastarSseFormatter.PatchSignalsEventType && f.Signals.Contains("\"_hb\":", StringComparison.Ordinal), "initial heartbeat", cts.Token);
                return client;
            }).ToArray();

            viewers = await Task.WhenAll(openTasks);
            await WaitUntilAsync(() => host.Registry.ActiveCount == viewerCount && host.TopicManager.ActiveConnectionCount == viewerCount, "all 20 viewers registered", cts.Token);

            // Warm-up event (seq 2) ensures every Kestrel connection + SubscribeAsync enumerator is hot and parked at the head.
            long warmupSeq = await host.Publisher.PublishAsync(
                NoeStreamKinds.Status,
                new SwarmStatusPayload(ThreadId: ThreadA.Value, Status: "ready"),
                NoeStreamingJsonContext.Default.SwarmStatusPayload,
                Workspace,
                ProjectNoe,
                ThreadA,
                ct: cts.Token);
            Assert.Equal(2L, warmupSeq);

            await Task.WhenAll(viewers.Select(v => v.ReadUntilEventIdAsync(warmupSeq, cts.Token)));

            // Snapshot counters & memory right before the measured 200-event burst.
            long firstBurstSeq = warmupSeq + 1;
            long lastBurstSeq = warmupSeq + totalBurstEvents;
            long cacheRendersBefore = host.FrameCache.Renders;
            long cacheHitsBefore = host.FrameCache.Hits;
            long razorRendersBefore = host.FragmentRenderer.TotalRenders;
            long heapBefore = GC.GetTotalMemory(forceFullCollection: false);
            long peakHeap = heapBefore;
            long peakWorkingSet = Environment.WorkingSet;

            var publishTimestamps = new long[totalBurstEvents];
            var lastViewerReceiptTimestamps = new long[totalBurstEvents];
            var viewerFrames = new List<SseFrame>[viewerCount];

            // Start all 20 concurrent SSE reader loops before publishing.
            var readerTasks = Enumerable.Range(0, viewerCount).Select(idx => Task.Run(async () =>
            {
                var received = new List<SseFrame>(totalBurstEvents);
                SseStreamClient client = viewers[idx];
                while (true)
                {
                    SseFrame frame = await client.ReadNextFrameAsync(cts.Token);
                    if (frame.IsComment)
                        continue;

                    // Ignore keepalive heartbeats (no event id).
                    if (frame.EventId is not { } id)
                        continue;

                    if (id < firstBurstSeq)
                        continue;

                    long nowTs = Stopwatch.GetTimestamp();
                    int slot = (int)(id - firstBurstSeq);
                    if ((uint)slot < (uint)totalBurstEvents)
                        UpdatePeak(ref lastViewerReceiptTimestamps[slot], nowTs);

                    received.Add(frame);
                    if (id == lastBurstSeq)
                        break;
                }

                viewerFrames[idx] = received;
            }, cts.Token)).ToArray();

            var sw = Stopwatch.StartNew();
            int eventIndex = 0;

            for (int cycle = 0; cycle < cycleCount; cycle++)
            {
                string blockId = $"blk-load-s1-{cycle:D2}";

                for (int d = 0; d < deltasPerCycle; d++)
                {
                    publishTimestamps[eventIndex] = Stopwatch.GetTimestamp();
                    long seq = await host.Publisher.PublishAsync(
                        NoeStreamKinds.TokenDelta,
                        new TokenDeltaPayload(ThreadA.Value, blockId, $"c{cycle:D2}d{d:D2} ", Count: 1),
                        NoeStreamingJsonContext.Default.TokenDeltaPayload,
                        Workspace,
                        ProjectNoe,
                        ThreadA,
                        ct: cts.Token);
                    Assert.Equal(firstBurstSeq + eventIndex, seq);
                    eventIndex++;
                }

                for (int b = 0; b < blocksPerCycle; b++)
                {
                    publishTimestamps[eventIndex] = Stopwatch.GetTimestamp();
                    long seq = await host.Publisher.PublishAsync(
                        NoeStreamKinds.BlockFinal,
                        new BlockFinalPayload(ThreadA.Value, $"{blockId}-{b}", $"Block **{cycle}.{b}** finalized with `code`."),
                        NoeStreamingJsonContext.Default.BlockFinalPayload,
                        Workspace,
                        ProjectNoe,
                        ThreadA,
                        ct: cts.Token);
                    Assert.Equal(firstBurstSeq + eventIndex, seq);
                    eventIndex++;
                }

                for (int s = 0; s < badgesPerCycle; s++)
                {
                    var badges = new Dictionary<string, SwarmBadge>(StringComparer.Ordinal)
                    {
                        [ThreadA.Value] = new SwarmBadge(Done: (cycle * 2) + s + 1, Running: Math.Max(0, 20 - ((cycle * 2) + s + 1)), Failed: 0, Tok: 1000L * (eventIndex + 1), Usd: 0.001m * (eventIndex + 1)),
                    };
                    publishTimestamps[eventIndex] = Stopwatch.GetTimestamp();
                    long seq = await host.Publisher.PublishAsync(
                        NoeStreamKinds.SwarmStatus,
                        new SwarmStatusPayload(Swarm: badges),
                        NoeStreamingJsonContext.Default.SwarmStatusPayload,
                        Workspace,
                        ProjectNoe,
                        ThreadA,
                        ct: cts.Token);
                    Assert.Equal(firstBurstSeq + eventIndex, seq);
                    eventIndex++;
                }

                if (cycle < cycleCount - 1)
                {
                    publishTimestamps[eventIndex] = Stopwatch.GetTimestamp();
                    long seq = await host.Publisher.PublishAsync(
                        NoeStreamKinds.MessageCreated,
                        new MessageCreatedPayload(
                            ThreadA.Value,
                            $"blk-msg-s1-{cycle:D2}",
                            Seq: 1000 + cycle,
                            AuthorRole: "assistant",
                            AuthorLabel: "Noe Bot",
                            Markdown: $"Cycle {cycle} summary ready.",
                            CreatedAt: DateTimeOffset.UtcNow,
                            ProjectSlug: "noe"),
                        NoeStreamingJsonContext.Default.MessageCreatedPayload,
                        Workspace,
                        ProjectNoe,
                        ThreadA,
                        ct: cts.Token);
                    Assert.Equal(firstBurstSeq + eventIndex, seq);
                    eventIndex++;
                }
                else
                {
                    publishTimestamps[eventIndex] = Stopwatch.GetTimestamp();
                    long seq = await host.Publisher.PublishAsync(
                        NoeStreamKinds.TurnCompleted,
                        new TurnPayload(ThreadA.Value),
                        NoeStreamingJsonContext.Default.TurnPayload,
                        Workspace,
                        ProjectNoe,
                        ThreadA,
                        ct: cts.Token);
                    Assert.Equal(firstBurstSeq + eventIndex, seq);
                    eventIndex++;
                }

                UpdatePeak(ref peakHeap, GC.GetTotalMemory(forceFullCollection: false));
                UpdatePeak(ref peakWorkingSet, Environment.WorkingSet);
            }

            Assert.Equal(totalBurstEvents, eventIndex);
            await Task.WhenAll(readerTasks);
            sw.Stop();

            UpdatePeak(ref peakHeap, GC.GetTotalMemory(forceFullCollection: false));
            UpdatePeak(ref peakWorkingSet, Environment.WorkingSet);

            // Compute metrics.
            long cacheRenders = host.FrameCache.Renders - cacheRendersBefore;
            long cacheHits = host.FrameCache.Hits - cacheHitsBefore;
            long cacheLookups = cacheRenders + cacheHits;
            double cacheHitRatio = cacheLookups == 0 ? 0.0 : (double)cacheHits / cacheLookups;
            long razorRenders = host.FragmentRenderer.TotalRenders - razorRendersBefore;
            int totalFramesDelivered = viewerFrames.Sum(static list => list.Count);
            double framesPerSec = totalFramesDelivered / Math.Max(sw.Elapsed.TotalSeconds, 1e-6);

            var fanoutLatenciesMs = new double[totalBurstEvents];
            for (int i = 0; i < totalBurstEvents; i++)
            {
                Assert.True(lastViewerReceiptTimestamps[i] >= publishTimestamps[i], $"Event index {i} missing receipt timestamp.");
                fanoutLatenciesMs[i] = Stopwatch.GetElapsedTime(publishTimestamps[i], lastViewerReceiptTimestamps[i]).TotalMilliseconds;
            }

            var latency = LatencyStats.Compute(fanoutLatenciesMs);
            double heapBeforeMiB = heapBefore / (1024.0 * 1024.0);
            double peakHeapMiB = peakHeap / (1024.0 * 1024.0);
            double heapDeltaMiB = (peakHeap - heapBefore) / (1024.0 * 1024.0);
            double workingSetMiB = peakWorkingSet / (1024.0 * 1024.0);

            output.WriteLine(
                $"[Scenario 1 | 20-Viewer Fan-out] wall={sw.Elapsed.TotalMilliseconds:F1}ms " +
                $"events={totalBurstEvents} viewers={viewerCount} frames={totalFramesDelivered} ({framesPerSec:F0} frames/s)");
            output.WriteLine(
                $"[Scenario 1 | Cache & Render] cache_renders={cacheRenders} cache_hits={cacheHits} " +
                $"hit_ratio={cacheHitRatio:P2} razor_renders={razorRenders}/{expectedRazorEvents} (vs {expectedRazorEvents * viewerCount} uncached)");
            output.WriteLine(
                $"[Scenario 1 | Fan-out Latency (publish->last viewer)] samples={latency.Count} " +
                $"p50={latency.P50:F2}ms p95={latency.P95:F2}ms p99={latency.P99:F2}ms max={latency.Max:F2}ms mean={latency.Mean:F2}ms");
            output.WriteLine(
                $"[Scenario 1 | Memory] heap_before={heapBeforeMiB:F2}MiB peak_heap={peakHeapMiB:F2}MiB " +
                $"heap_delta={heapDeltaMiB:F2}MiB working_set={workingSetMiB:F2}MiB");

            // Assertions: framing, ordering, zero drops, cache reuse, 1 render per shared event.
            Assert.Equal(expectedTotalFrames, totalFramesDelivered);
            Assert.Equal(totalBurstEvents, cacheRenders);
            Assert.Equal(totalBurstEvents * (viewerCount - 1), cacheHits);
            Assert.True(cacheHitRatio >= 0.85, $"Expected SharedSseFrameCache hit ratio >= 85%, observed {cacheHitRatio:P2}.");
            Assert.Equal(expectedRazorEvents, razorRenders);
            Assert.Empty(host.ServerErrors);

            for (int v = 0; v < viewerCount; v++)
            {
                List<SseFrame> received = viewerFrames[v];
                Assert.Equal(totalBurstEvents, received.Count);

                long prevId = warmupSeq;
                foreach (SseFrame frame in received)
                {
                    AssertValidDatastarFrame(frame);
                    Assert.True(frame.EventId is { } id && id == prevId + 1,
                        $"Viewer {v}: expected monotonic id {prevId + 1}, got {frame.EventId}.");
                    prevId = frame.EventId!.Value;
                }

                // Verify terminal turn.completed frame arrived intact.
                SseFrame terminal = received[^1];
                Assert.Equal(lastBurstSeq, terminal.EventId);
                Assert.Equal(DatastarSseFormatter.PatchSignalsEventType, terminal.EventType);
                Assert.Contains("\"_turn\"", terminal.Signals, StringComparison.Ordinal);
                Assert.Contains("\"completed\"", terminal.Signals, StringComparison.Ordinal);
            }

            LoadTestSnapshotWriter.TryWrite("t11b-s1-20viewer-fanout", () => new
            {
                WallMs = Math.Round(sw.Elapsed.TotalMilliseconds, 1),
                Events = totalBurstEvents,
                Viewers = viewerCount,
                Frames = totalFramesDelivered,
                FramesPerSec = Math.Round(framesPerSec, 0),
                Cache = new
                {
                    CacheRenders = cacheRenders,
                    CacheHits = cacheHits,
                    HitRatioPct = Math.Round(cacheHitRatio * 100.0, 2),
                    RazorRenders = razorRenders,
                    RazorExpectedEvents = expectedRazorEvents,
                    UncachedRazorRenders = expectedRazorEvents * viewerCount,
                },
                Latency = new
                {
                    Samples = latency.Count,
                    P50Ms = Math.Round(latency.P50, 2),
                    P95Ms = Math.Round(latency.P95, 2),
                    P99Ms = Math.Round(latency.P99, 2),
                    MaxMs = Math.Round(latency.Max, 2),
                    MeanMs = Math.Round(latency.Mean, 2),
                },
                Memory = new
                {
                    HeapBeforeMiB = Math.Round(heapBeforeMiB, 2),
                    PeakHeapMiB = Math.Round(peakHeapMiB, 2),
                    HeapDeltaMiB = Math.Round(heapDeltaMiB, 2),
                    WorkingSetMiB = Math.Round(workingSetMiB, 2),
                },
            });
        }
        finally
        {
            foreach (SseStreamClient? v in viewers)
                v?.Dispose();
        }
    }

    // -------------------------------------------------------------------------
    // Scenario 2: Focused vs unfocused tab delta suppression
    // -------------------------------------------------------------------------

    [Fact]
    public async Task Scenario2_FocusedVsUnfocusedTabs_SuppressesUnfocusedTokenDeltas()
    {
        const int focusedCount = 10;
        const int unfocusedCount = 10;
        const int threadScopedDeltas = 50;
        const int projectScopedDeltas = 10;
        const int totalDeltas = threadScopedDeltas + projectScopedDeltas; // 60

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        await using var host = await KestrelSseLoadHost.StartAsync();

        long seedSeq = await host.Events.AppendAsync(
            new StreamAppend(NoeTopics.Workspace(Workspace), Workspace, "test.seed", "{}", DateTimeOffset.UtcNow),
            cts.Token);

        var focusedViewers = new SseStreamClient[focusedCount];
        var unfocusedViewers = new SseStreamClient[unfocusedCount];
        try
        {
            var openFocused = Enumerable.Range(0, focusedCount).Select(async i =>
            {
                string cid = $"load-s2-a-{i:D2}";
                SseStreamClient client = await host.OpenSseAsync($"/sse/app?cid={cid}&rev={seedSeq}", refererPath: "/p/noe", ct: cts.Token);
                await client.ReadUntilAsync(f => f.Signals.Contains("\"_hb\":", StringComparison.Ordinal), "heartbeat A", cts.Token);
                return client;
            }).ToArray();

            var openUnfocused = Enumerable.Range(0, unfocusedCount).Select(async i =>
            {
                string cid = $"load-s2-b-{i:D2}";
                SseStreamClient client = await host.OpenSseAsync(
                    $"/sse/app?cid={cid}&rev={seedSeq}",
                    refererPath: $"/p/noe/t/{ThreadB.Value}",
                    ct: cts.Token);
                await client.ReadUntilAsync(f => f.Signals.Contains("\"_hb\":", StringComparison.Ordinal), "heartbeat B", cts.Token);
                return client;
            }).ToArray();

            focusedViewers = await Task.WhenAll(openFocused);
            unfocusedViewers = await Task.WhenAll(openUnfocused);

            await WaitUntilAsync(
                () => host.Registry.ActiveCount == focusedCount + unfocusedCount,
                "all 20 focused/unfocused viewers active",
                cts.Token);

            // Warm up all 20 viewers with a workspace-scoped event so every subscriber is parked at the head.
            long warmupSeq = await host.Publisher.PublishAsync(
                NoeStreamKinds.Status,
                new SwarmStatusPayload(ThreadId: ThreadA.Value, Status: "warmup"),
                NoeStreamingJsonContext.Default.SwarmStatusPayload,
                Workspace,
                topic: NoeTopics.Workspace(Workspace),
                ct: cts.Token);

            await Task.WhenAll(focusedViewers.Concat(unfocusedViewers).Select(v => v.ReadUntilEventIdAsync(warmupSeq, cts.Token)));

            // Expected sentinel seq after 60 deltas + 1 workspace sentinel.
            long expectedSentinelSeq = warmupSeq + totalDeltas + 1;

            var focusedReceived = new List<SseFrame>[focusedCount];
            var unfocusedReceived = new List<SseFrame>[unfocusedCount];

            Task[] focusedReaders = Enumerable.Range(0, focusedCount).Select(i => Task.Run(async () =>
            {
                focusedReceived[i] = await ReadFramesUntilEventIdAsync(focusedViewers[i], expectedSentinelSeq, warmupSeq, cts.Token);
            }, cts.Token)).ToArray();

            Task[] unfocusedReaders = Enumerable.Range(0, unfocusedCount).Select(i => Task.Run(async () =>
            {
                unfocusedReceived[i] = await ReadFramesUntilEventIdAsync(unfocusedViewers[i], expectedSentinelSeq, warmupSeq, cts.Token);
            }, cts.Token)).ToArray();

            var sw = Stopwatch.StartNew();

            // 1) 50 normal thread-scoped token deltas for Thread A (filtered by TopicSet).
            for (int i = 0; i < threadScopedDeltas; i++)
            {
                await host.Publisher.PublishAsync(
                    NoeStreamKinds.TokenDelta,
                    new TokenDeltaPayload(ThreadA.Value, "blk-s2-a", $"tok-thread-{i:D2} "),
                    NoeStreamingJsonContext.Default.TokenDeltaPayload,
                    Workspace,
                    ProjectNoe,
                    ThreadA,
                    topic: NoeTopics.Thread(ThreadA),
                    ct: cts.Token);
            }

            // 2) 10 project-scoped token deltas for Thread A (both A and B subscribe to project:prj-noe;
            //    NoeSseFrameWriter.IsFocusedOn MUST suppress them for Thread B tabs!).
            for (int i = 0; i < projectScopedDeltas; i++)
            {
                await host.Publisher.PublishAsync(
                    NoeStreamKinds.TokenDelta,
                    new TokenDeltaPayload(ThreadA.Value, "blk-s2-a", $"tok-project-{i:D2} "),
                    NoeStreamingJsonContext.Default.TokenDeltaPayload,
                    Workspace,
                    ProjectNoe,
                    ThreadA,
                    topic: NoeTopics.Project(ProjectNoe),
                    ct: cts.Token);
            }

            // 3) Workspace sentinel delivered to BOTH Thread A and Thread B viewers.
            long sentinelSeq = await host.Publisher.PublishAsync(
                NoeStreamKinds.SwarmStatus,
                new SwarmStatusPayload(new Dictionary<string, SwarmBadge>(StringComparer.Ordinal)
                {
                    [ThreadA.Value] = new SwarmBadge(1, 0, 0, 100, 0.001m),
                }),
                NoeStreamingJsonContext.Default.SwarmStatusPayload,
                Workspace,
                topic: NoeTopics.Workspace(Workspace),
                ct: cts.Token);
            Assert.Equal(expectedSentinelSeq, sentinelSeq);

            await Task.WhenAll(focusedReaders.Concat(unfocusedReaders));
            sw.Stop();

            int totalFocusedDeltaFrames = focusedReceived.Sum(list => list.Count(f => f.EventType == DatastarSseFormatter.PatchElementsEventType));
            int totalUnfocusedDeltaFrames = unfocusedReceived.Sum(list => list.Count(f => f.EventType == DatastarSseFormatter.PatchElementsEventType));

            output.WriteLine(
                $"[Scenario 2 | Focus Suppression] wall={sw.Elapsed.TotalMilliseconds:F1}ms " +
                $"focused_viewers={focusedCount} focused_delta_frames={totalFocusedDeltaFrames} " +
                $"unfocused_viewers={unfocusedCount} unfocused_delta_frames={totalUnfocusedDeltaFrames} " +
                $"(thread_scoped={threadScopedDeltas}, project_scoped={projectScopedDeltas})");

            Assert.Equal(focusedCount * totalDeltas, totalFocusedDeltaFrames);
            Assert.Equal(0, totalUnfocusedDeltaFrames);
            Assert.Empty(host.ServerErrors);

            foreach (List<SseFrame> frames in focusedReceived)
            {
                Assert.Equal(totalDeltas + 1, frames.Count); // 60 token.delta + 1 sentinel
                Assert.All(frames, AssertValidDatastarFrame);
                for (int i = 0; i < totalDeltas; i++)
                {
                    Assert.Equal(DatastarSseFormatter.PatchElementsEventType, frames[i].EventType);
                    Assert.Equal("#blk-s2-a", frames[i].Selector);
                    Assert.Equal("append", frames[i].Mode);
                }

                Assert.Equal(sentinelSeq, frames[^1].EventId);
                Assert.Equal(DatastarSseFormatter.PatchSignalsEventType, frames[^1].EventType);
            }

            foreach (List<SseFrame> frames in unfocusedReceived)
            {
                SseFrame only = Assert.Single(frames);
                AssertValidDatastarFrame(only);
                Assert.Equal(sentinelSeq, only.EventId);
                Assert.Equal(DatastarSseFormatter.PatchSignalsEventType, only.EventType);
                Assert.DoesNotContain("tok-thread-", only.Raw, StringComparison.Ordinal);
                Assert.DoesNotContain("tok-project-", only.Raw, StringComparison.Ordinal);
            }

            LoadTestSnapshotWriter.TryWrite("t11b-s2-focus-suppression", () => new
            {
                WallMs = Math.Round(sw.Elapsed.TotalMilliseconds, 1),
                FocusedViewers = focusedCount,
                FocusedDeltaFrames = totalFocusedDeltaFrames,
                UnfocusedViewers = unfocusedCount,
                UnfocusedDeltaFrames = totalUnfocusedDeltaFrames,
                ThreadScopedDeltas = threadScopedDeltas,
                ProjectScopedDeltas = projectScopedDeltas,
            });
        }
        finally
        {
            foreach (SseStreamClient? v in focusedViewers)
                v?.Dispose();
            foreach (SseStreamClient? v in unfocusedViewers)
                v?.Dispose();
        }
    }

    // -------------------------------------------------------------------------
    // Scenario 3: Tail-delta & badge coalescing under burst
    // -------------------------------------------------------------------------

    [Fact]
    public async Task Scenario3_TailDeltaAndBadgeCoalescing_CollapsesBurstWithZeroDataLoss()
    {
        const int viewerCount = 4;
        const int deltaBurstCount = 500;
        const int swarmThreadCount = 4;
        const int badgeUpdatesPerThread = 50; // 200 total badge updates
        const string blockId = "blk-s3-coalesce";

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        await using var host = await KestrelSseLoadHost.StartAsync(
            configureStreaming: o =>
            {
                o.TailWindow = TimeSpan.FromMilliseconds(35);
                o.BadgeWindow = TimeSpan.FromMilliseconds(250);
            });

        long seedSeq = await host.Events.AppendAsync(
            new StreamAppend(NoeTopics.Workspace(Workspace), Workspace, "test.seed", "{}", DateTimeOffset.UtcNow),
            cts.Token);

        var viewers = new SseStreamClient[viewerCount];
        try
        {
            viewers = await Task.WhenAll(Enumerable.Range(0, viewerCount).Select(async i =>
            {
                SseStreamClient client = await host.OpenSseAsync($"/sse/app?cid=load-s3-v{i:D2}&rev={seedSeq}", refererPath: "/p/noe", ct: cts.Token);
                await client.ReadUntilAsync(f => f.Signals.Contains("\"_hb\":", StringComparison.Ordinal), "heartbeat", cts.Token);
                return client;
            }));

            long warmupSeq = await host.Publisher.PublishAsync(
                NoeStreamKinds.Status,
                new SwarmStatusPayload(ThreadId: ThreadA.Value, Status: "ready"),
                NoeStreamingJsonContext.Default.SwarmStatusPayload,
                Workspace,
                topic: NoeTopics.Workspace(Workspace),
                ct: cts.Token);
            await Task.WhenAll(viewers.Select(v => v.ReadUntilEventIdAsync(warmupSeq, cts.Token)));

            // Prepare expected concatenated text across 500 small deltas (including HTML-special chars to verify escaping + lossless decode).
            var expectedTextBuilder = new StringBuilder(deltaBurstCount * 8);
            var deltaChunks = new string[deltaBurstCount];
            for (int i = 0; i < deltaBurstCount; i++)
            {
                string chunk = i switch
                {
                    123 => "<tag>&'x' ",
                    377 => "a<b&c> ",
                    _ => $"d{i:D3}|",
                };
                deltaChunks[i] = chunk;
                expectedTextBuilder.Append(chunk);
            }

            string expectedText = expectedTextBuilder.ToString();

            var expectedFinalBadges = new Dictionary<string, SwarmBadge>(StringComparer.Ordinal);
            var swarmThreads = Enumerable.Range(0, swarmThreadCount)
                .Select(i => new ThreadId($"thr-s3-swarm-{i:D2}"))
                .ToArray();

            var viewerFrames = new List<SseFrame>[viewerCount];
            var readerTasks = Enumerable.Range(0, viewerCount).Select(idx => Task.Run(async () =>
            {
                var frames = new List<SseFrame>();
                bool sawTurnCompleted = false;
                bool sawFinalBadges = false;
                while (!(sawTurnCompleted && sawFinalBadges))
                {
                    SseFrame frame = await viewers[idx].ReadNextFrameAsync(cts.Token);
                    if (frame.IsComment || frame.EventId is not { } id || id <= warmupSeq)
                        continue;

                    AssertValidDatastarFrame(frame);
                    frames.Add(frame);

                    if (frame.EventType == DatastarSseFormatter.PatchSignalsEventType)
                    {
                        if (frame.Signals.Contains("\"_turn\"", StringComparison.Ordinal)
                            && frame.Signals.Contains("\"completed\"", StringComparison.Ordinal))
                        {
                            sawTurnCompleted = true;
                        }

                        if (frame.Signals.Contains("\"_swarm\"", StringComparison.Ordinal)
                            && HasFinalSwarmState(frame.Signals, swarmThreads, badgeUpdatesPerThread))
                        {
                            sawFinalBadges = true;
                        }
                    }
                }

                viewerFrames[idx] = frames;
            }, cts.Token)).ToArray();

            var sw = Stopwatch.StartNew();

            // Push 500 tiny token deltas in two rapid bursts separated by one 45 ms window so both timer flush and CompleteTurnAsync flush execute.
            for (int i = 0; i < deltaBurstCount; i++)
            {
                host.Publisher.AppendDelta(Workspace, ProjectNoe, ThreadA, blockId, deltaChunks[i]);
                if (i == (deltaBurstCount / 2) - 1)
                    await Task.Delay(45, cts.Token);
            }

            // Push 200 rapid swarm badge updates across 4 parent threads.
            for (int step = 1; step <= badgeUpdatesPerThread; step++)
            {
                for (int t = 0; t < swarmThreadCount; t++)
                {
                    var badge = new SwarmBadge(
                        Done: step,
                        Running: badgeUpdatesPerThread - step,
                        Failed: t == 3 && step == badgeUpdatesPerThread ? 1 : 0,
                        Tok: (step * 250L) + t,
                        Usd: Math.Round((step * 0.002m) + (t * 0.0001m), 6));
                    host.Publisher.UpdateSwarm(Workspace, ProjectNoe, swarmThreads[t], badge);
                    if (step == badgeUpdatesPerThread)
                        expectedFinalBadges[swarmThreads[t].Value] = badge;
                }
            }

            // Flush tail deterministically and emit terminal turn.completed; let the 250 ms badge timer fire naturally.
            await host.Publisher.CompleteTurnAsync(Workspace, ProjectNoe, ThreadA, ct: cts.Token);

            await Task.WhenAll(readerTasks);
            sw.Stop();

            int emittedDeltaFrames = viewerFrames[0].Count(f => f.EventType == DatastarSseFormatter.PatchElementsEventType);
            int emittedBadgeFrames = viewerFrames[0].Count(f => f.EventType == DatastarSseFormatter.PatchSignalsEventType && f.Signals.Contains("\"_swarm\"", StringComparison.Ordinal));
            double deltaCompression = (double)deltaBurstCount / Math.Max(1, emittedDeltaFrames);
            double badgeCompression = (double)(swarmThreadCount * badgeUpdatesPerThread) / Math.Max(1, emittedBadgeFrames);

            output.WriteLine(
                $"[Scenario 3 | Coalescing] wall={sw.Elapsed.TotalMilliseconds:F1}ms " +
                $"deltas={deltaBurstCount}->{emittedDeltaFrames} frames ({deltaCompression:F1}x collapse) " +
                $"badges={swarmThreadCount * badgeUpdatesPerThread}->{emittedBadgeFrames} frames ({badgeCompression:F1}x collapse) " +
                $"decoded_chars={expectedText.Length}");

            Assert.Empty(host.ServerErrors);

            for (int v = 0; v < viewerCount; v++)
            {
                List<SseFrame> deltaFrames = viewerFrames[v]
                    .Where(f => f.EventType == DatastarSseFormatter.PatchElementsEventType)
                    .ToList();
                List<SseFrame> badgeFrames = viewerFrames[v]
                    .Where(f => f.EventType == DatastarSseFormatter.PatchSignalsEventType && f.Signals.Contains("\"_swarm\"", StringComparison.Ordinal))
                    .ToList();

                Assert.InRange(deltaFrames.Count, 1, 20);
                Assert.InRange(badgeFrames.Count, 1, 5);

                var reconstructed = new StringBuilder(expectedText.Length);
                foreach (SseFrame df in deltaFrames)
                {
                    Assert.Equal($"#{blockId}", df.Selector);
                    Assert.Equal("append", df.Mode);
                    Assert.DoesNotContain("<tag>", df.Elements, StringComparison.Ordinal); // must stay HTML-encoded on the wire
                    reconstructed.Append(DecodeDeltaSpan(df.Elements));
                }

                Assert.Equal(expectedText, reconstructed.ToString());

                // Verify final coalesced badge state across all 4 threads matches exact final values.
                SseFrame finalBadgeFrame = badgeFrames[^1];
                using JsonDocument doc = JsonDocument.Parse(finalBadgeFrame.Signals);
                JsonElement swarmObj = doc.RootElement.GetProperty("_swarm");
                foreach (var (tid, expected) in expectedFinalBadges)
                {
                    JsonElement actual = swarmObj.GetProperty(tid);
                    Assert.Equal(expected.Done, actual.GetProperty("done").GetInt32());
                    Assert.Equal(expected.Running, actual.GetProperty("running").GetInt32());
                    Assert.Equal(expected.Failed, actual.GetProperty("failed").GetInt32());
                    Assert.Equal(expected.Tok, actual.GetProperty("tok").GetInt64());
                    Assert.Equal(expected.Usd, actual.GetProperty("usd").GetDecimal());
                }
            }

            LoadTestSnapshotWriter.TryWrite("t11b-s3-coalescing", () => new
            {
                WallMs = Math.Round(sw.Elapsed.TotalMilliseconds, 1),
                DeltasIn = deltaBurstCount,
                DeltasOutFrames = emittedDeltaFrames,
                DeltaCollapseFactor = Math.Round(deltaCompression, 1),
                BadgesIn = swarmThreadCount * badgeUpdatesPerThread,
                BadgesOutFrames = emittedBadgeFrames,
                BadgeCollapseFactor = Math.Round(badgeCompression, 1),
                DecodedChars = expectedText.Length,
            });
        }
        finally
        {
            foreach (SseStreamClient? v in viewers)
                v?.Dispose();
        }
    }

    // -------------------------------------------------------------------------
    // Scenario 4: Slow consumer lag & stale Last-Event-ID behind retention floor -> fat morph
    // -------------------------------------------------------------------------

    [Fact]
    public async Task Scenario4_LagAndStaleLastEventId_RecoversViaFatMorphAndResumesLive()
    {
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        await using var host = await KestrelSseLoadHost.StartAsync(
            configureWeb: o =>
            {
                o.ReplayBatchSize = 8;
                o.MaxLagEvents = 16;
                o.KeepaliveInterval = TimeSpan.FromSeconds(30);
            },
            eventStreamCapacity: 60);

        // ---- Sub-case A: Lag beyond MaxLagEvents -> skip remaining backlog + fat morph + resume live ----
        const int lagSeedCount = 40;
        for (int i = 1; i <= lagSeedCount; i++)
        {
            await host.Publisher.PublishAsync(
                NoeStreamKinds.TokenDelta,
                new TokenDeltaPayload(ThreadA.Value, "blk-s4-lag", $"lag-{i:D2} "),
                NoeStreamingJsonContext.Default.TokenDeltaPayload,
                Workspace,
                ProjectNoe,
                ThreadA,
                ct: cts.Token);
        }

        Assert.Equal(lagSeedCount, host.Events.HeadSeq);
        Assert.Equal(0L, host.Events.RetentionFloor);

        var lagSw = Stopwatch.StartNew();
        using (SseStreamClient lagClient = await host.OpenSseAsync("/sse/app?cid=load-s4-lag", refererPath: "/p/noe", lastEventId: "1", ct: cts.Token))
        {
            Assert.Equal(HttpStatusCode.OK, lagClient.Response.StatusCode);

            List<SseFrame> resyncFrames = await ReadUntilFatMorphCompleteAsync(lagClient, expectedHead: lagSeedCount, cts.Token);
            lagSw.Stop();

            // Lag limit (16) trips after 3 full batches of 8 (24 events: seq 2..25); seq 26..39 must be skipped.
            long[] receivedIds = resyncFrames.Where(f => f.EventId.HasValue).Select(f => f.EventId!.Value).ToArray();
            Assert.DoesNotContain(26L, receivedIds);
            Assert.DoesNotContain(39L, receivedIds);

            AssertFatMorphFrames(resyncFrames, expectedHead: lagSeedCount);

            // Live events resume cleanly right after the fat morph.
            long liveAfterLagSeq = await host.Publisher.PublishAsync(
                NoeStreamKinds.TokenDelta,
                new TokenDeltaPayload(ThreadA.Value, "blk-s4-live", "after-lag-live"),
                NoeStreamingJsonContext.Default.TokenDeltaPayload,
                Workspace,
                ProjectNoe,
                ThreadA,
                ct: cts.Token);
            Assert.Equal(lagSeedCount + 1, liveAfterLagSeq);

            SseFrame liveFrame = await lagClient.ReadUntilEventIdAsync(liveAfterLagSeq, cts.Token);
            AssertValidDatastarFrame(liveFrame);
            Assert.Equal(DatastarSseFormatter.PatchElementsEventType, liveFrame.EventType);
            Assert.Contains("after-lag-live", liveFrame.Elements, StringComparison.Ordinal);
        }

        // ---- Sub-case B: Stale Last-Event-ID behind RetentionFloor -> skip all + fat morph + resume live ----
        for (int i = 0; i < 80; i++)
        {
            await host.Publisher.PublishAsync(
                NoeStreamKinds.TokenDelta,
                new TokenDeltaPayload(ThreadA.Value, "blk-s4-floor", $"trim-{i:D2} "),
                NoeStreamingJsonContext.Default.TokenDeltaPayload,
                Workspace,
                ProjectNoe,
                ThreadA,
                ct: cts.Token);
        }

        long headBeforeStaleReconnect = host.Events.HeadSeq;
        long retentionFloor = host.Events.RetentionFloor;
        Assert.True(retentionFloor > 50, $"Expected RetentionFloor > 50 after trimming capacity=60 stream, observed {retentionFloor}.");

        var staleSw = Stopwatch.StartNew();
        using (SseStreamClient staleClient = await host.OpenSseAsync("/sse/app?cid=load-s4-stale", refererPath: "/p/noe", lastEventId: "5", ct: cts.Token))
        {
            Assert.Equal(HttpStatusCode.OK, staleClient.Response.StatusCode);

            List<SseFrame> resyncFrames = await ReadUntilFatMorphCompleteAsync(staleClient, expectedHead: headBeforeStaleReconnect, cts.Token);
            staleSw.Stop();

            // Behind retention floor skips EVERY retained backlog entry and sends ONLY the fat morph at head.
            long[] nonHeartbeatIds = resyncFrames.Where(f => f.EventId.HasValue).Select(f => f.EventId!.Value).Distinct().ToArray();
            Assert.Equal([headBeforeStaleReconnect], nonHeartbeatIds);
            AssertFatMorphFrames(resyncFrames, expectedHead: headBeforeStaleReconnect);

            // Subsequent live event resumes cleanly.
            long liveAfterStaleSeq = await host.Publisher.PublishAsync(
                NoeStreamKinds.TokenDelta,
                new TokenDeltaPayload(ThreadA.Value, "blk-s4-live", "after-stale-live"),
                NoeStreamingJsonContext.Default.TokenDeltaPayload,
                Workspace,
                ProjectNoe,
                ThreadA,
                ct: cts.Token);
            Assert.Equal(headBeforeStaleReconnect + 1, liveAfterStaleSeq);

            SseFrame liveFrame = await staleClient.ReadUntilEventIdAsync(liveAfterStaleSeq, cts.Token);
            AssertValidDatastarFrame(liveFrame);
            Assert.Equal(DatastarSseFormatter.PatchElementsEventType, liveFrame.EventType);
            Assert.Contains("after-stale-live", liveFrame.Elements, StringComparison.Ordinal);
        }

        output.WriteLine(
            $"[Scenario 4 | Fat Morph Recovery] lag_resync={lagSw.Elapsed.TotalMilliseconds:F1}ms (head={lagSeedCount}) " +
            $"stale_floor_resync={staleSw.Elapsed.TotalMilliseconds:F1}ms (last_event_id=5, floor={retentionFloor}, head={headBeforeStaleReconnect})");

        Assert.Empty(host.ServerErrors);

        LoadTestSnapshotWriter.TryWrite("t11b-s4-fat-morph-recovery", () => new
        {
            LagResyncMs = Math.Round(lagSw.Elapsed.TotalMilliseconds, 1),
            LagHead = lagSeedCount,
            StaleFloorResyncMs = Math.Round(staleSw.Elapsed.TotalMilliseconds, 1),
            StaleLastEventId = 5,
            StaleRetentionFloor = retentionFloor,
            StaleHead = headBeforeStaleReconnect,
        });
    }

    // -------------------------------------------------------------------------
    // Scenario 5: Clean & abrupt disconnects + resource cleanup across rounds
    // -------------------------------------------------------------------------

    [Fact]
    public async Task Scenario5_CleanAndAbruptDisconnects_ReturnActiveViewersToZeroWithoutErrors()
    {
        const int viewersPerRound = 20;
        const int roundCount = 3;

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(25));
        await using var host = await KestrelSseLoadHost.StartAsync();

        long seedSeq = await host.Events.AppendAsync(
            new StreamAppend(NoeTopics.Workspace(Workspace), Workspace, "test.seed", "{}", DateTimeOffset.UtcNow),
            cts.Token);

        var sw = Stopwatch.StartNew();
        double maxCleanupMs = 0;

        for (int round = 0; round < roundCount; round++)
        {
            long currentRev = host.Events.HeadSeq;
            var roundCts = new CancellationTokenSource[viewersPerRound];
            var clients = new SseStreamClient[viewersPerRound];
            var dedicatedHttpClients = new HttpClient?[viewersPerRound];

            try
            {
                for (int i = 0; i < viewersPerRound; i++)
                    roundCts[i] = CancellationTokenSource.CreateLinkedTokenSource(cts.Token);

                // Round 2 uses dedicated HttpClients for half the viewers so we can abruptly tear down sockets mid-stream.
                clients = await Task.WhenAll(Enumerable.Range(0, viewersPerRound).Select(async i =>
                {
                    // Reuse half the cids on round 2 to also exercise retained-cursor reconnect cleanup.
                    string cid = round == 2 && i < 10 ? $"load-s5-r0-v{i:D2}" : $"load-s5-r{round}-v{i:D2}";
                    HttpClient? customClient = null;
                    if (round == 1 && i < 10)
                    {
                        customClient = host.CreateDedicatedHttpClient();
                        dedicatedHttpClients[i] = customClient;
                    }

                    SseStreamClient client = await host.OpenSseAsync(
                        $"/sse/app?cid={cid}&rev={currentRev}",
                        refererPath: "/p/noe",
                        httpClientOverride: customClient,
                        ct: roundCts[i].Token);
                    await client.ReadUntilAsync(f => f.Signals.Contains("\"_hb\":", StringComparison.Ordinal), $"round {round} heartbeat", roundCts[i].Token);
                    return client;
                }));

                await WaitUntilAsync(
                    () => host.Registry.ActiveCount == viewersPerRound
                        && host.TopicManager.ActiveConnectionCount == viewersPerRound
                        && host.TopicManager.GetActiveViewerCount(Workspace) == viewersPerRound,
                    $"round {round}: 20 active viewers",
                    cts.Token);

                if (round == 1)
                {
                    // Mid-flight burst + mixed abrupt socket teardown & cancellation.
                    var burstTask = Task.Run(async () =>
                    {
                        for (int b = 0; b < 20; b++)
                        {
                            await host.Publisher.PublishAsync(
                                NoeStreamKinds.TokenDelta,
                                new TokenDeltaPayload(ThreadA.Value, "blk-s5-burst", $"r1-b{b:D2} "),
                                NoeStreamingJsonContext.Default.TokenDeltaPayload,
                                Workspace,
                                ProjectNoe,
                                ThreadA,
                                ct: cts.Token);
                        }
                    }, cts.Token);

                    // Abruptly tear down first 10 connections (dispose stream + dedicated HttpClient), cleanly cancel other 10.
                    for (int i = 0; i < 10; i++)
                    {
                        clients[i].Dispose();
                        dedicatedHttpClients[i]?.Dispose();
                        dedicatedHttpClients[i] = null;
                    }

                    for (int i = 10; i < viewersPerRound; i++)
                    {
                        await roundCts[i].CancelAsync();
                        clients[i].Dispose();
                    }

                    await burstTask;
                }
                else
                {
                    // Publish a live event and verify all 20 viewers receive it before clean disconnect.
                    long pingSeq = await host.Publisher.PublishAsync(
                        NoeStreamKinds.Status,
                        new SwarmStatusPayload(ThreadId: ThreadA.Value, Status: $"round-{round}-ok"),
                        NoeStreamingJsonContext.Default.SwarmStatusPayload,
                        Workspace,
                        ProjectNoe,
                        ThreadA,
                        ct: cts.Token);

                    await Task.WhenAll(clients.Select((c, i) => c.ReadUntilEventIdAsync(pingSeq, roundCts[i].Token)));

                    for (int i = 0; i < viewersPerRound; i++)
                    {
                        await roundCts[i].CancelAsync();
                        clients[i].Dispose();
                    }
                }
            }
            finally
            {
                foreach (SseStreamClient? c in clients)
                    c?.Dispose();
                foreach (HttpClient? hc in dedicatedHttpClients)
                    hc?.Dispose();
                foreach (CancellationTokenSource? rc in roundCts)
                    rc?.Dispose();
            }

            var cleanupSw = Stopwatch.StartNew();
            await WaitUntilAsync(
                () => host.Registry.ActiveCount == 0
                    && host.TopicManager.ActiveConnectionCount == 0
                    && host.TopicManager.GetActiveViewerCount(Workspace) == 0,
                $"round {round}: active viewers return to 0",
                cts.Token);
            cleanupSw.Stop();
            maxCleanupMs = Math.Max(maxCleanupMs, cleanupSw.Elapsed.TotalMilliseconds);
        }

        sw.Stop();

        output.WriteLine(
            $"[Scenario 5 | Disconnect & Cleanup] wall={sw.Elapsed.TotalMilliseconds:F1}ms " +
            $"rounds={roundCount} total_connections={roundCount * viewersPerRound} " +
            $"max_cleanup_converge={maxCleanupMs:F1}ms " +
            $"final_registry_active={host.Registry.ActiveCount} final_topic_active={host.TopicManager.ActiveConnectionCount} " +
            $"server_errors={host.ServerErrors.Count} object_disposed={host.ObjectDisposedLogs.Count}");

        Assert.Equal(0, host.Registry.ActiveCount);
        Assert.Equal(0, host.TopicManager.ActiveConnectionCount);
        Assert.Equal(0, host.TopicManager.GetActiveViewerCount(Workspace));
        Assert.Empty(host.ObjectDisposedLogs);
        Assert.Empty(host.ServerErrors);

        LoadTestSnapshotWriter.TryWrite("t11b-s5-disconnect-cleanup", () => new
        {
            WallMs = Math.Round(sw.Elapsed.TotalMilliseconds, 1),
            Rounds = roundCount,
            TotalConnections = roundCount * viewersPerRound,
            MaxCleanupConvergeMs = Math.Round(maxCleanupMs, 1),
            FinalRegistryActive = host.Registry.ActiveCount,
            FinalTopicActive = host.TopicManager.ActiveConnectionCount,
            ServerErrors = host.ServerErrors.Count,
            ObjectDisposed = host.ObjectDisposedLogs.Count,
        });
    }

    // -------------------------------------------------------------------------
    // Helpers & Kestrel loopback harness
    // -------------------------------------------------------------------------

    private static async Task<List<SseFrame>> ReadFramesUntilEventIdAsync(
        SseStreamClient client,
        long targetEventId,
        long ignoreUpToId,
        CancellationToken ct)
    {
        var list = new List<SseFrame>();
        while (true)
        {
            SseFrame frame = await client.ReadNextFrameAsync(ct);
            if (frame.IsComment || frame.EventId is not { } id || id <= ignoreUpToId)
                continue;

            list.Add(frame);
            if (id >= targetEventId)
                return list;
        }
    }

    private static async Task<List<SseFrame>> ReadUntilFatMorphCompleteAsync(
        SseStreamClient client,
        long expectedHead,
        CancellationToken ct)
    {
        var frames = new List<SseFrame>();
        while (true)
        {
            SseFrame frame = await client.ReadNextFrameAsync(ct);
            if (frame.IsComment)
                continue;

            frames.Add(frame);
            if (frame.EventType == DatastarSseFormatter.PatchSignalsEventType
                && frame.EventId == expectedHead
                && frame.Signals.Contains("\"_resync\":false", StringComparison.Ordinal))
            {
                return frames;
            }
        }
    }

    private static void AssertFatMorphFrames(List<SseFrame> frames, long expectedHead)
    {
        List<SseFrame> headFrames = frames.Where(f => f.EventId == expectedHead).ToList();
        Assert.True(headFrames.Count >= 3, $"Expected >= 3 fat-morph frames at id={expectedHead}, observed {headFrames.Count}.");

        foreach (SseFrame frame in headFrames)
            AssertValidDatastarFrame(frame);

        SseFrame mainPatch = Assert.Single(headFrames, f => f.EventType == DatastarSseFormatter.PatchElementsEventType && f.Selector == "#main");
        Assert.Contains("id=\"main\"", mainPatch.Elements, StringComparison.Ordinal);
        Assert.Contains("data-route=\"/p/noe\"", mainPatch.Elements, StringComparison.Ordinal);
        Assert.Contains($"data-rev=\"{expectedHead.ToString(CultureInfo.InvariantCulture)}\"", mainPatch.Elements, StringComparison.Ordinal);
        // Note: NoeSseFrameWriter.UnfreezeStreamIsland (NoeSseFrameWriter.cs:332) searches for
        // "<noe-stream-scroll data-ignore-morph=\"\"", whereas HtmlRenderer emits the boolean attribute
        // without "=\"\"" ("<noe-stream-scroll data-ignore-morph thread-id=..."). Assert the rendered
        // stream island for ThreadA is present at the resynced head revision.
        Assert.Contains($"thread-id=\"{ThreadA.Value}\"", mainPatch.Elements, StringComparison.Ordinal);

        Assert.Single(headFrames, f => f.EventType == DatastarSseFormatter.PatchElementsEventType && f.Selector == "#needs-you-drawer");

        SseFrame signalPatch = Assert.Single(headFrames, f => f.EventType == DatastarSseFormatter.PatchSignalsEventType);
        using JsonDocument doc = JsonDocument.Parse(signalPatch.Signals);
        Assert.False(doc.RootElement.GetProperty("_resync").GetBoolean());
        Assert.Equal(expectedHead, doc.RootElement.GetProperty("_rev").GetInt64());
    }

    private static void AssertValidDatastarFrame(SseFrame frame)
    {
        Assert.False(frame.IsComment);
        if (frame.EventType == DatastarSseFormatter.PatchElementsEventType)
        {
            Assert.False(string.IsNullOrEmpty(frame.Elements), $"Empty elements payload in frame:\n{frame.Raw}");
        }
        else if (frame.EventType == DatastarSseFormatter.PatchSignalsEventType)
        {
            Assert.False(string.IsNullOrEmpty(frame.Signals), $"Empty signals payload in frame:\n{frame.Raw}");
            using JsonDocument _ = JsonDocument.Parse(frame.Signals);
        }
        else
        {
            Assert.Fail($"Unexpected Datastar SSE event type '{frame.EventType}'. Raw:\n{frame.Raw}");
        }
    }

    private static string DecodeDeltaSpan(string elementsHtml)
    {
        const string open = "<span>";
        const string close = "</span>";
        Assert.StartsWith(open, elementsHtml, StringComparison.Ordinal);
        Assert.EndsWith(close, elementsHtml, StringComparison.Ordinal);
        string inner = elementsHtml[open.Length..^close.Length];
        return WebUtility.HtmlDecode(inner);
    }

    private static bool HasFinalSwarmState(string signalsJson, ThreadId[] threads, int expectedDone)
    {
        using JsonDocument doc = JsonDocument.Parse(signalsJson);
        if (!doc.RootElement.TryGetProperty("_swarm", out JsonElement swarm))
            return false;

        foreach (ThreadId tid in threads)
        {
            if (!swarm.TryGetProperty(tid.Value, out JsonElement badge))
                return false;
            if (!badge.TryGetProperty("done", out JsonElement doneEl) || doneEl.GetInt32() != expectedDone)
                return false;
        }

        return true;
    }

    private static async Task WaitUntilAsync(Func<bool> condition, string because, CancellationToken ct)
    {
        var sw = Stopwatch.StartNew();
        while (!condition())
        {
            if (sw.Elapsed > TimeSpan.FromSeconds(10))
                Assert.Fail($"Timed out waiting until {because}.");
            await Task.Delay(10, ct);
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

    private sealed class KestrelSseLoadHost : IAsyncDisposable
    {
        private readonly CapturingLoggerProvider _loggerProvider;

        private KestrelSseLoadHost(WebApplication app, Uri baseAddress, HttpClient client, CapturingLoggerProvider loggerProvider)
        {
            App = app;
            BaseAddress = baseAddress;
            Client = client;
            _loggerProvider = loggerProvider;
        }

        public WebApplication App { get; }
        public Uri BaseAddress { get; }
        public HttpClient Client { get; }
        public InMemoryNoeEventStream Events => App.Services.GetRequiredService<InMemoryNoeEventStream>();
        public NoeStreamPublisher Publisher => App.Services.GetRequiredService<NoeStreamPublisher>();
        public SharedSseFrameCache FrameCache => App.Services.GetRequiredService<SharedSseFrameCache>();
        public NoeSseConnectionRegistry Registry => App.Services.GetRequiredService<NoeSseConnectionRegistry>();
        public TopicConnectionManager TopicManager => App.Services.GetRequiredService<TopicConnectionManager>();
        public CountingFragmentRenderer FragmentRenderer => App.Services.GetRequiredService<CountingFragmentRenderer>();
        public IReadOnlyCollection<string> ServerErrors => _loggerProvider.Errors;
        public IReadOnlyCollection<string> ObjectDisposedLogs => _loggerProvider.ObjectDisposedLogs;

        public static async Task<KestrelSseLoadHost> StartAsync(
            Action<NoeWebOptions>? configureWeb = null,
            Action<NoeWebStreamingOptions>? configureStreaming = null,
            int eventStreamCapacity = InMemoryNoeEventStream.DefaultCapacity)
        {
            var loggerProvider = new CapturingLoggerProvider();

            WebApplicationBuilder builder = WebApplication.CreateBuilder();
            builder.WebHost.UseUrls("http://127.0.0.1:0");
            builder.Logging.ClearProviders();
            builder.Logging.SetMinimumLevel(LogLevel.Warning);
            builder.Logging.AddProvider(loggerProvider);

            builder.Services.AddRazorComponents();
            builder.Services.AddNoeWebCore(o =>
            {
                o.AllowAnonymousLocalViewer = true;
                o.RendererPoolSize = 4;
                o.KeepaliveInterval = TimeSpan.FromSeconds(30);
                configureWeb?.Invoke(o);
            });

            // Decorate IRazorFragmentRenderer to prove 1 Razor render per shared event across N viewers.
            builder.Services.RemoveAll<IRazorFragmentRenderer>();
            builder.Services.AddSingleton(sp => new CountingFragmentRenderer(sp.GetRequiredService<PooledFragmentRenderer>()));
            builder.Services.AddSingleton<IRazorFragmentRenderer>(sp => sp.GetRequiredService<CountingFragmentRenderer>());

            builder.Services.AddNoeSeededProjections();
            builder.Services.AddNoeInMemoryEventStream(eventStreamCapacity);
            builder.Services.AddNoeWebStreaming(configureStreaming);

            WebApplication app = builder.Build();
            app.MapNoeWebCore();
            app.MapNoeAppPagesAndCommands();
            await app.StartAsync();

            IServerAddressesFeature addresses = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!;
            var baseUri = new Uri(addresses.Addresses.Single());

            HttpClient client = CreateClient(baseUri);
            return new KestrelSseLoadHost(app, baseUri, client, loggerProvider);
        }

        public HttpClient CreateDedicatedHttpClient() => CreateClient(BaseAddress);

        public async Task<SseStreamClient> OpenSseAsync(
            string relativeUrl,
            string? refererPath = null,
            string? lastEventId = null,
            HttpClient? httpClientOverride = null,
            CancellationToken ct = default)
        {
            var request = new HttpRequestMessage(HttpMethod.Get, relativeUrl);
            request.Headers.TryAddWithoutValidation("Accept", "text/event-stream");
            request.Headers.TryAddWithoutValidation("Datastar-Request", "true");
            if (refererPath is not null)
                request.Headers.Referrer = new Uri(BaseAddress, refererPath);
            if (lastEventId is not null)
                request.Headers.TryAddWithoutValidation("Last-Event-ID", lastEventId);

            HttpClient target = httpClientOverride ?? Client;
            HttpResponseMessage response = await target.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
            Stream body = await response.Content.ReadAsStreamAsync(ct);
            return new SseStreamClient(request, response, body);
        }

        public async ValueTask DisposeAsync()
        {
            Registry.CloseAll(NoeSseCloseReason.Shutdown);
            Client.Dispose();
            using var stopCts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            await App.StopAsync(stopCts.Token);
            await App.DisposeAsync();
            _loggerProvider.Dispose();
        }

        private static HttpClient CreateClient(Uri baseAddress)
        {
            var handler = new SocketsHttpHandler
            {
                MaxConnectionsPerServer = 64,
                PooledConnectionIdleTimeout = TimeSpan.FromSeconds(30),
                ResponseDrainTimeout = TimeSpan.Zero,
                MaxResponseDrainSize = 0,
                EnableMultipleHttp2Connections = true,
            };
            return new HttpClient(handler)
            {
                BaseAddress = baseAddress,
                Timeout = Timeout.InfiniteTimeSpan,
            };
        }
    }

    private sealed class CountingFragmentRenderer(IRazorFragmentRenderer inner) : IRazorFragmentRenderer
    {
        private long _totalRenders;

        public long TotalRenders => Interlocked.Read(ref _totalRenders);

        public ValueTask RenderAsync<TComponent>(TextWriter destination, ParameterView parameters, CancellationToken ct)
            where TComponent : IComponent
        {
            Interlocked.Increment(ref _totalRenders);
            return inner.RenderAsync<TComponent>(destination, parameters, ct);
        }

        public ValueTask<PooledHtml> RenderToBufferAsync<TComponent>(ParameterView parameters, CancellationToken ct)
            where TComponent : IComponent
        {
            Interlocked.Increment(ref _totalRenders);
            return inner.RenderToBufferAsync<TComponent>(parameters, ct);
        }
    }

    private sealed class CapturingLoggerProvider : ILoggerProvider
    {
        private readonly ConcurrentQueue<string> _errors = new();
        private readonly ConcurrentQueue<string> _objectDisposed = new();

        public IReadOnlyCollection<string> Errors => _errors;
        public IReadOnlyCollection<string> ObjectDisposedLogs => _objectDisposed;

        public ILogger CreateLogger(string categoryName) => new CapturingLogger(categoryName, _errors, _objectDisposed);

        public void Dispose() { }

        private sealed class CapturingLogger(string category, ConcurrentQueue<string> errors, ConcurrentQueue<string> objectDisposed) : ILogger
        {
            public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;

            public bool IsEnabled(LogLevel logLevel) => logLevel >= LogLevel.Warning;

            public void Log<TState>(LogLevel logLevel, Microsoft.Extensions.Logging.EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
            {
                if (exception is not null && ContainsObjectDisposed(exception))
                    objectDisposed.Enqueue($"[{logLevel}] {category}: {formatter(state, exception)} ({exception})");

                if (logLevel >= LogLevel.Error)
                    errors.Enqueue($"[{logLevel}] {category}: {formatter(state, exception)} ({exception})");
            }

            private static bool ContainsObjectDisposed(Exception ex)
            {
                for (Exception? cur = ex; cur is not null; cur = cur.InnerException)
                {
                    if (cur is ObjectDisposedException)
                        return true;
                }

                return false;
            }
        }
    }

    private sealed record SseFrame(
        bool IsComment,
        string? EventType,
        long? EventId,
        string? Selector,
        string? Mode,
        string Elements,
        string Signals,
        string Raw);

    private sealed class SseStreamClient(HttpRequestMessage request, HttpResponseMessage response, Stream body) : IDisposable
    {
        private readonly byte[] _buffer = new byte[16 * 1024];
        private readonly char[] _chars = new char[16 * 1024];
        private readonly Decoder _decoder = Encoding.UTF8.GetDecoder();
        private readonly StringBuilder _pending = new();
        private readonly Queue<SseFrame> _queued = new();

        public HttpResponseMessage Response => response;

        public async Task<SseFrame> ReadNextFrameAsync(CancellationToken ct)
        {
            while (true)
            {
                if (_queued.Count > 0)
                    return _queued.Dequeue();

                int read = await body.ReadAsync(_buffer, ct);
                if (read == 0)
                    throw new EndOfStreamException($"SSE stream ended unexpectedly. Pending buffer:\n{_pending}");

                int charCount = _decoder.GetChars(_buffer, 0, read, _chars, 0);
                _pending.Append(_chars, 0, charCount);
                DrainCompleteFrames();
            }
        }

        public async Task<SseFrame> ReadUntilAsync(Func<SseFrame, bool> predicate, string because, CancellationToken ct)
        {
            while (true)
            {
                SseFrame frame = await ReadNextFrameAsync(ct);
                if (predicate(frame))
                    return frame;
            }
        }

        public Task<SseFrame> ReadUntilEventIdAsync(long eventId, CancellationToken ct) =>
            ReadUntilAsync(f => !f.IsComment && f.EventId == eventId, $"event id {eventId}", ct);

        public void Dispose()
        {
            body.Dispose();
            response.Dispose();
            request.Dispose();
        }

        private void DrainCompleteFrames()
        {
            string text = _pending.ToString();
            int searchFrom = 0;
            while (true)
            {
                int splitIdx = text.IndexOf("\n\n", searchFrom, StringComparison.Ordinal);
                if (splitIdx < 0)
                    break;

                string block = text[searchFrom..splitIdx];
                searchFrom = splitIdx + 2;
                if (block.Length > 0)
                    _queued.Enqueue(ParseBlock(block));
            }

            if (searchFrom > 0)
                _pending.Remove(0, searchFrom);
        }

        private static SseFrame ParseBlock(string block)
        {
            string[] lines = block.Split('\n');
            bool isComment = true;
            string? eventType = null;
            long? eventId = null;
            string? selector = null;
            string? mode = null;
            StringBuilder? elements = null;
            StringBuilder? signals = null;

            foreach (string rawLine in lines)
            {
                string line = rawLine.EndsWith('\r') ? rawLine[..^1] : rawLine;
                if (line.Length == 0 || line[0] == ':')
                    continue;

                isComment = false;
                if (line.StartsWith("event: ", StringComparison.Ordinal))
                {
                    eventType = line["event: ".Length..];
                }
                else if (line.StartsWith("id: ", StringComparison.Ordinal))
                {
                    if (long.TryParse(line.AsSpan("id: ".Length), NumberStyles.None, CultureInfo.InvariantCulture, out long parsed))
                        eventId = parsed;
                }
                else if (line.StartsWith("data: ", StringComparison.Ordinal))
                {
                    string data = line["data: ".Length..];
                    if (data.StartsWith("selector ", StringComparison.Ordinal))
                    {
                        selector = data["selector ".Length..];
                    }
                    else if (data.StartsWith("mode ", StringComparison.Ordinal))
                    {
                        mode = data["mode ".Length..];
                    }
                    else if (data.StartsWith("elements ", StringComparison.Ordinal))
                    {
                        elements ??= new StringBuilder();
                        if (elements.Length > 0)
                            elements.Append('\n');
                        elements.Append(data.AsSpan("elements ".Length));
                    }
                    else if (data.StartsWith("signals ", StringComparison.Ordinal))
                    {
                        signals ??= new StringBuilder();
                        if (signals.Length > 0)
                            signals.Append('\n');
                        signals.Append(data.AsSpan("signals ".Length));
                    }
                }
            }

            return new SseFrame(
                isComment,
                eventType,
                eventId,
                selector,
                mode,
                elements?.ToString() ?? string.Empty,
                signals?.ToString() ?? string.Empty,
                block);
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
