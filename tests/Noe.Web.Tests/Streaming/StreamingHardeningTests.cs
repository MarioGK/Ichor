using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using NSubstitute;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Ui;
using Noe.Contracts.Queues;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Components.Domain;
using Noe.Web.Components.Models;
using Noe.Web.Endpoints;
using Noe.Web.Pages.Chat;
using Noe.Web.Pages.Host;
using Noe.Web.Pages.Pane;
using Noe.Web.Projections;
using Noe.Web.Sse;
using Noe.Web.Streaming;
using Noe.Web.Tests.Components;
using Noe.Web.Tests.Transport;

namespace Noe.Web.Tests.Streaming;

/// <summary>
/// Regression suite for T20-U05 streaming, projection, and view hardening findings
/// (H4, H7, H10, H11, H12, M1–M6, M9–M13, M15–M18, L1–L2).
/// </summary>
public sealed class StreamingHardeningTests
{
    private const string Ws = "ws:local";

    // ---- M1: SharedSseFrameCache admission, waiter cancellation, and hard bounds --------------------------------

    [Fact]
    public async Task M1_SharedSseFrameCache_BoundsInFlightAdmission_AndCancelsAbandonedRender()
    {
        var cache = new SharedSseFrameCache(maxEntries: 2, maxBytes: 1024, maxInFlight: 2);
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var renderCancelled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        int activeRenders = 0;
        int peakActive = 0;

        // Single waiter cancels -> abandoned render must receive cancellation and release admission slot.
        using var cts = new CancellationTokenSource();
        Task<ReadOnlyMemory<byte>> abandoned = cache.GetOrRenderAsync(new SseFrameKey(1, "block"), async token =>
        {
            int cur = Interlocked.Increment(ref activeRenders);
            UpdateMax(ref peakActive, cur);
            started.TrySetResult();
            try
            {
                await Task.Delay(Timeout.Infinite, token);
                return Array.Empty<byte>();
            }
            catch (OperationCanceledException)
            {
                renderCancelled.TrySetResult();
                throw;
            }
            finally
            {
                Interlocked.Decrement(ref activeRenders);
            }
        }, cts.Token).AsTask();

        await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await cts.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => abandoned);
        await renderCancelled.Task.WaitAsync(TimeSpan.FromSeconds(5));

        // Verify admission cap (maxInFlight = 2) holds under concurrent distinct misses.
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        int concurrentStarted = 0;
        var twoStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        peakActive = 0;

        Task<ReadOnlyMemory<byte>>[] misses = Enumerable.Range(10, 4)
            .Select(seq => cache.GetOrRenderAsync(new SseFrameKey(seq, "block"), async token =>
            {
                int cur = Interlocked.Increment(ref activeRenders);
                UpdateMax(ref peakActive, cur);
                if (Interlocked.Increment(ref concurrentStarted) == 2)
                    twoStarted.TrySetResult();
                try
                {
                    await gate.Task.WaitAsync(token);
                    return new byte[200];
                }
                finally
                {
                    Interlocked.Decrement(ref activeRenders);
                }
            }, CancellationToken.None).AsTask())
            .ToArray();

        await twoStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await Task.Delay(25);
        Assert.Equal(2, peakActive);
        Assert.True(cache.Count <= 2);

        gate.SetResult();
        await Task.WhenAll(misses);
        Assert.True(cache.Count <= 2);
        Assert.True(cache.Bytes <= 1024);
    }

    [Fact]
    public async Task M1_SharedSseFrameCache_KeepsRenderAliveWhenSecondWaiterRemains()
    {
        var cache = new SharedSseFrameCache(maxEntries: 4, maxBytes: 1024, maxInFlight: 2);
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var key = new SseFrameKey(99, "tail");

        using var cts1 = new CancellationTokenSource();
        Task<ReadOnlyMemory<byte>> viewer1 = cache.GetOrRenderAsync(key, async token =>
        {
            started.TrySetResult();
            await gate.Task.WaitAsync(token);
            return "frame-ok"u8.ToArray();
        }, cts1.Token).AsTask();

        await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Task<ReadOnlyMemory<byte>> viewer2 = cache.GetOrRenderAsync(key, _ => ValueTask.FromResult<ReadOnlyMemory<byte>>(Array.Empty<byte>()), CancellationToken.None).AsTask();

        await cts1.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => viewer1);

        gate.SetResult();
        ReadOnlyMemory<byte> result = await viewer2.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal("frame-ok", Encoding.UTF8.GetString(result.Span));
    }

    // ---- M2 & M3: TailDeltaCoalescer backpressure & requeue on failure ------------------------------------------

    [Fact]
    public async Task M2_TailDeltaCoalescer_EnforcesHardBufferLimitWithBackpressure()
    {
        var time = new ManualTimeProvider();
        var sinkEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseSink = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        List<TailDeltaFlush> flushes = [];
        int calls = 0;

        await using var coalescer = new TailDeltaCoalescer(
            async (flush, ct) =>
            {
                if (Interlocked.Increment(ref calls) == 1)
                {
                    sinkEntered.TrySetResult();
                    await releaseSink.Task.WaitAsync(ct);
                }

                lock (flushes)
                    flushes.Add(flush);
            },
            window: TimeSpan.FromMilliseconds(40),
            maxBufferedChars: 16,
            maxPendingKeys: 2,
            timeProvider: time);

        // First 16 chars hit exact limit and trigger flush (which blocks in sink).
        Task firstAdd = coalescer.AddAsync("thr-1", "blk-1", "0123456789abcdef").AsTask();
        await sinkEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.False(firstAdd.IsCompleted);

        // Second write on the same key must backpressure until the blocked sink completes, never exceeding 16 chars.
        Task secondAdd = coalescer.AddAsync("thr-1", "blk-1", "ghij").AsTask();
        await Task.Delay(25);
        Assert.True(coalescer.PendingChars <= 16);

        releaseSink.SetResult();
        await Task.WhenAll(firstAdd, secondAdd);
        await coalescer.FlushAllAsync();

        lock (flushes)
        {
            Assert.Equal("0123456789abcdefghij", string.Concat(flushes.Select(f => f.Text)));
        }
    }

    [Fact]
    public async Task M3_TailDeltaCoalescer_RequeuesUndeliveredSuffixInOrderAndPreservesPrefixAheadOfNewDeltas()
    {
        var time = new ManualTimeProvider();
        List<TailDeltaFlush> delivered = [];
        bool failSecond = true;

        TailDeltaCoalescer? coalescer = null;
        coalescer = new TailDeltaCoalescer(
            (flush, _) =>
            {
                if (failSecond && flush.ThreadId == "thr-b")
                {
                    failSecond = false;
                    // Simulate a new delta arriving for thr-b while delivery of thr-b fails.
                    coalescer!.Add("thr-b", "blk-1", "-newer");
                    throw new InvalidOperationException("transient sink failure");
                }

                delivered.Add(flush);
                return ValueTask.CompletedTask;
            },
            window: TimeSpan.FromMilliseconds(40),
            timeProvider: time);
        await using var _ = coalescer;

        coalescer.Add("thr-a", "blk-1", "A1");
        coalescer.Add("thr-b", "blk-1", "B1");
        coalescer.Add("thr-c", "blk-1", "C1");

        await Assert.ThrowsAsync<InvalidOperationException>(() => coalescer.FlushAllAsync().AsTask());

        // thr-a succeeded; thr-b and thr-c must remain pending (not discarded).
        Assert.Single(delivered);
        Assert.Equal("thr-a", delivered[0].ThreadId);
        Assert.Equal(2, coalescer.PendingCount);

        // Next flush delivers thr-b (undelivered prefix BEFORE newly arrived suffix) then thr-c in original order.
        await coalescer.FlushAllAsync();
        Assert.Equal(3, delivered.Count);
        Assert.Equal("thr-b", delivered[1].ThreadId);
        Assert.Equal("B1-newer", delivered[1].Text);
        Assert.Equal("thr-c", delivered[2].ThreadId);
        Assert.Equal("C1", delivered[2].Text);
    }

    [Fact]
    public async Task M3_BadgeSignalCoalescer_RequeuesOnSinkFailureWithoutLosingUpdates()
    {
        var time = new ManualTimeProvider();
        List<BadgeSignalFlush> delivered = [];
        bool shouldFail = true;

        await using var coalescer = new BadgeSignalCoalescer(
            (flush, _) =>
            {
                if (shouldFail)
                {
                    shouldFail = false;
                    throw new InvalidOperationException("sink down");
                }

                delivered.Add(flush);
                return ValueTask.CompletedTask;
            },
            window: TimeSpan.FromMilliseconds(300),
            timeProvider: time);

        coalescer.Update("thr-1", new SwarmBadge(1, 2, 0, 100, 0.01m), SeededIds.Workspace, SeededIds.ProjectNoe);
        await Assert.ThrowsAsync<InvalidOperationException>(() => coalescer.FlushAsync().AsTask());
        Assert.Equal(1, coalescer.PendingCount);

        await coalescer.FlushAsync();
        BadgeSignalFlush flushed = Assert.Single(delivered);
        Assert.Equal(1, flushed.Swarm["thr-1"].Done);
        Assert.Equal(SeededIds.Workspace, flushed.Workspaces!["thr-1"]);
    }

    // ---- M4: NoeStreamPublisher carries immutable scope metadata past 16,384 threads ----------------------------

    [Fact]
    public async Task M4_NoeStreamPublisher_PreservesScopeMetadataWithoutDictionaryClearDrop()
    {
        var stream = new InMemoryNoeEventStream(capacity: 50_000);
        var time = new ManualTimeProvider();
        var options = Options.Create(new NoeWebStreamingOptions());
        await using var publisher = new NoeStreamPublisher(stream, options, time, NullLogger<NoeStreamPublisher>.Instance);

        var firstThread = new ThreadId("thr-first-0");
        publisher.AppendDelta(SeededIds.Workspace, SeededIds.ProjectNoe, firstThread, "blk-1", "first-token");
        publisher.UpdateSwarm(SeededIds.Workspace, SeededIds.ProjectNoe, firstThread, new SwarmBadge(1, 1, 0, 42, 0.01m));

        // Exercise > 16,384 distinct threads (previously triggered _scopes.Clear() and dropped routing metadata).
        for (int i = 1; i <= 17_000; i++)
        {
            var tid = new ThreadId($"thr-churn-{i}");
            publisher.AppendDelta(SeededIds.Workspace, SeededIds.ProjectNoe, tid, "blk-1", "x");
        }

        // Flush firstThread tail & badges: immutable scope must still be present and published!
        await publisher.Tail.FlushAllAsync();
        await publisher.Badges.FlushAsync();

        IReadOnlyList<StreamEntry> entries = stream.Snapshot();
        Assert.Contains(entries, e => e.Kind == NoeStreamKinds.TokenDelta && e.ThreadId == firstThread && e.WorkspaceId == SeededIds.Workspace);
        Assert.Contains(entries, e => e.Kind == NoeStreamKinds.SwarmStatus && e.WorkspaceId == SeededIds.Workspace && e.PayloadJson.Contains("thr-first-0", StringComparison.Ordinal));
    }

    // ---- M10: InMemoryNoeEventStream reports multiple retention overruns ----------------------------------------

    [Fact]
    public async Task M10_InMemoryEventStream_ReportsSecondRetentionOverrunInSameSubscription()
    {
        var stream = new InMemoryNoeEventStream(capacity: 5);
        var ws = SeededIds.Workspace;
        var topic = NoeTopics.Workspace(ws);

        for (int i = 1; i <= 12; i++)
            await stream.AppendAsync(new StreamAppend(topic, ws, "status", "{}", DateTimeOffset.UnixEpoch), CancellationToken.None);

        var sub = new StreamSubscription(ws, TopicSet.All, MaxBatchSize: 100, IncludeRetentionFloorReset: true);
        await using IAsyncEnumerator<StreamBatch> enumerator = stream.SubscribeAsync(sub, afterSeq: 0, CancellationToken.None).GetAsyncEnumerator();

        // First overrun reported.
        Assert.True(await enumerator.MoveNextAsync());
        Assert.True(enumerator.Current.BehindRetentionFloor);
        long firstFloor = enumerator.Current.RetentionFloor;
        Assert.True(firstFloor > 1);

        // Append enough entries to advance retention floor past the subscriber's current cursor a second time.
        for (int i = 1; i <= 15; i++)
            await stream.AppendAsync(new StreamAppend(topic, ws, "status", "{}", DateTimeOffset.UnixEpoch), CancellationToken.None);

        Assert.True(await enumerator.MoveNextAsync());
        Assert.True(enumerator.Current.BehindRetentionFloor);
        Assert.True(enumerator.Current.RetentionFloor > firstFloor);
    }

    // ---- H11, H12, M9: NoeSseAppHandler hardening ---------------------------------------------------------------

    [Fact]
    public async Task H11_SseHandler_EmptyResetBatchFollowedByRetainedEntries_MorphsAtHeadWithoutReplaying()
    {
        var resetStream = new EmptyResetThenRetainedEventStream();
        await using var host = await StartCustomSseHostAsync(resetStream);

        using SseClient sse = await host.OpenAsync("/sse/app?cid=tab-reset", lastEventId: "1");
        string text = await sse.ReadUntilContainsAsync("_resync");

        // Must drain retained entries 8..10 before emitting fat morph at 10, and never replay 8..10 after morphing.
        Assert.Contains("id: 10\ndata: signals {\"_resync\":true}", text, StringComparison.Ordinal);
        Assert.DoesNotContain("id: 6\n", text, StringComparison.Ordinal);
        Assert.DoesNotContain("id: 8\n", text, StringComparison.Ordinal);
        Assert.DoesNotContain("id: 9\n", text, StringComparison.Ordinal);
        // The resume cursor is published once the morph was flushed, which may trail the client's read by a moment.
        await SseTestHost.WaitUntilAsync(() => host.Connections.Get("tab-reset")?.CursorSeq == 10, "the morph's cursor was committed");

        // Subsequent live event 11 still streams cleanly.
        resetStream.ReleaseLive(11);
        text = await sse.ReadUntilContainsAsync("id: 11\n");
        Assert.Equal(1, SseClient.Count(text, "_resync"));
    }

    [Fact]
    public async Task H12_SseHandler_ExplicitRevZeroAndCursorZero_ReplayAfterZero_WhileAbsentSkipsToHead()
    {
        await using var host = await SseTestHost.StartAsync();
        for (int i = 1; i <= 3; i++)
            host.Events.Append(Ws);

        // Explicit ?rev=0 replays events committed after revision 0 (SSR-to-SSE handoff at rev 0).
        using (SseClient revZero = await host.OpenAsync("/sse/app?cid=tab-rev0&rev=0"))
        {
            string text = await revZero.ReadUntilContainsAsync("id: 3\n");
            Assert.Contains("id: 1\n", text, StringComparison.Ordinal);
            Assert.Contains("id: 2\n", text, StringComparison.Ordinal);
            Assert.Contains("id: 3\n", text, StringComparison.Ordinal);
        }

        // Explicit ?cursor=0 also replays.
        using (SseClient cursorZero = await host.OpenAsync("/sse/app?cid=tab-cur0&cursor=0"))
        {
            string text = await cursorZero.ReadUntilContainsAsync("id: 3\n");
            Assert.Contains("id: 1\n", text, StringComparison.Ordinal);
        }

        // Absent cursor skips to head without replay or morph.
        using (SseClient absent = await host.OpenAsync("/sse/app?cid=tab-absent"))
        {
            await absent.ReadUntilContainsAsync("\"_hb\":");
            await SseTestHost.WaitUntilAsync(() => host.Connections.Get("tab-absent")?.CursorSeq == 3, "absent cursor jumped to head");
            host.Events.Append(Ws);
            string text = await absent.ReadUntilContainsAsync("id: 4\n");
            Assert.DoesNotContain("id: 1\n", text, StringComparison.Ordinal);
            Assert.DoesNotContain("_resync", text, StringComparison.Ordinal);
        }
    }

    [Fact]
    public async Task M9_SseHandler_CountsLagInUtf8Bytes_EvaluatesBeforeWrite_AndAccumulatesAcrossPartialBatches()
    {
        // Each 3-byte UTF-8 CJK char has .Length == 1 but 3 UTF-8 bytes.
        // 10 CJK chars = 30 UTF-8 bytes (plus JSON quotes = 32 bytes), whereas UTF-16 Length is only 12.
        string multiByteJson = "\"" + new string('漢', 10) + "\"";
        Assert.Equal(12, multiByteJson.Length);
        Assert.Equal(32, Encoding.UTF8.GetByteCount(multiByteJson));

        var partialStream = new PartialBatchEventStream(
        [
            [new StreamEntry(1, new TopicKey(Ws), new WorkspaceId("local"), "status", multiByteJson, DateTimeOffset.UnixEpoch)],
            [new StreamEntry(2, new TopicKey(Ws), new WorkspaceId("local"), "status", multiByteJson, DateTimeOffset.UnixEpoch)],
            [new StreamEntry(3, new TopicKey(Ws), new WorkspaceId("local"), "status", multiByteJson, DateTimeOffset.UnixEpoch)],
        ]);

        // MaxLagBytes = 40: batch 1 (32 UTF-8 bytes) fits; batch 2 (32 + 32 = 64 > 40) MUST trip lag BEFORE writing
        // even though batch size (1) < ReplayBatchSize (10) (partial batch must NOT reset lag counters!).
        await using var host = await StartCustomSseHostAsync(partialStream, o =>
        {
            o.ReplayBatchSize = 10;
            o.MaxLagEvents = 100;
            o.MaxLagBytes = 40;
        });

        using SseClient sse = await host.OpenAsync("/sse/app?cid=tab-utf8", lastEventId: "0");
        string text = await sse.ReadUntilContainsAsync("_resync");

        Assert.Contains("\"_seq\":1", text, StringComparison.Ordinal);
        Assert.DoesNotContain("\"_seq\":2", text, StringComparison.Ordinal);
        Assert.DoesNotContain("\"_seq\":3", text, StringComparison.Ordinal);
        Assert.Contains("id: 3\ndata: signals {\"_resync\":true}", text, StringComparison.Ordinal);
    }

    // ---- M11: NoeTabRouteRegistry scoping, non-expiry while active, and NoeFatMorphProvider reload --------------

    [Fact]
    public void M11_TabRouteRegistry_ScopesByViewer_RetainsQuery_AndNeverExpiresActiveConnections()
    {
        var time = new ManualTimeProvider();
        var options = Options.Create(new NoeWebStreamingOptions
        {
            TabRouteTtl = TimeSpan.FromMinutes(30),
            MaxTrackedTabs = 64,
        });
        var registry = new NoeTabRouteRegistry(time, options);

        Assert.True(NoeAppRoute.TryParse("/sandboxes", "?tab=recoverability&threadId=thr-noe-bot", out NoeAppRoute route));
        registry.Record(SeededIds.UserMario, "tab-1", route, SeededIds.ProjectNoe, SeededIds.ThreadNoeBot);
        registry.MarkConnected("tab-1", SeededIds.UserMario);

        // Other viewer cannot see Mario's route for the same tab id.
        Assert.False(registry.TryGet(SeededIds.UserElena, "tab-1", out _));

        // Active tab does not expire after 2 hours on the same route and keeps full query string.
        time.Advance(TimeSpan.FromHours(2));
        Assert.True(registry.TryGet(SeededIds.UserMario, "tab-1", out NoeTabFocus activeFocus));
        Assert.Equal("/sandboxes?tab=recoverability&threadId=thr-noe-bot", activeFocus.Route.PathAndQuery);

        // Once disconnected, it expires after TabRouteTtl.
        registry.MarkDisconnected("tab-1", SeededIds.UserMario);
        time.Advance(TimeSpan.FromMinutes(31));
        Assert.False(registry.TryGet(SeededIds.UserMario, "tab-1", out _));
    }

    [Fact]
    public async Task M11_FatMorphProvider_EmitsSafeReloadSignal_WhenRouteIsUnknown()
    {
        await using var host = await StreamingTestHost.StartAsync();
        NoeFatMorphProvider provider = host.Services.GetRequiredService<NoeFatMorphProvider>();

        var context = new FatMorphContext(
            new DefaultHttpContext(),
            ConnectionId: "tab-unknown-route",
            Viewer: new NoeSseViewer(SeededIds.Workspace, SeededIds.UserMario, TopicSet.All),
            Topics: TopicSet.All,
            Reason: FatMorphReason.BehindRetentionFloor,
            RequestedCursor: 1,
            ResumeCursor: 55,
            RetentionFloor: 20);

        byte[] frameBytes = await provider.RenderAsync(context, head: 55, CancellationToken.None);
        string frame = Encoding.UTF8.GetString(frameBytes);

        Assert.Contains("event: datastar-patch-signals", frame, StringComparison.Ordinal);
        Assert.Contains("id: 55\n", frame, StringComparison.Ordinal);
        Assert.Contains("{\"_resync\":true}", frame, StringComparison.Ordinal);
        Assert.DoesNotContain("Welcome back", frame, StringComparison.Ordinal);
        Assert.DoesNotContain("data: selector #main", frame, StringComparison.Ordinal);
    }

    // ---- M12, M13, M17: NoeSseFrameWriter block IDs, data-ignore-morph resync, live needs-you/typing -----------

    [Fact]
    public async Task M12_BlockIds_AreNormalizedConsistentlyAcrossCreationSsrDeltaAndFinalization()
    {
        await using var host = await StreamingTestHost.StartAsync();
        NoeSseFrameWriter writer = host.Services.GetRequiredService<NoeSseFrameWriter>();
        var viewer = new NoeSseViewer(SeededIds.Workspace, SeededIds.UserMario, TopicSet.All);
        var frameContext = new NoeSseFrameContext(NoeConnectionIds.New(), viewer);

        // 1. Creation with numeric block id "42"
        var createPayload = new MessageCreatedPayload("thr-noe-bot", "42", 42, "assistant", "noe", "", DateTimeOffset.UnixEpoch, "noe", IsStreaming: true);
        var createEntry = new StreamEntry(200, NoeTopics.Thread(SeededIds.ThreadNoeBot), SeededIds.Workspace, NoeStreamKinds.MessageCreated,
            JsonSerializer.Serialize(createPayload, NoeStreamingJsonContext.Default.MessageCreatedPayload), DateTimeOffset.UnixEpoch);
        string createFrame = await CaptureFrameAsync(writer, createEntry, frameContext);
        Assert.Contains("id=\"blk-thr-noe-bot-42\"", createFrame, StringComparison.Ordinal);

        // 2. Delta with numeric block id "42"
        var deltaFlush = new TailDeltaFlush("thr-noe-bot", "42", "hello", 1, TailFlushReason.Window);
        Assert.Equal("blk-thr-noe-bot-42", deltaFlush.TargetDomId);
        Assert.Contains("data: selector #blk-thr-noe-bot-42\n", Encoding.UTF8.GetString(deltaFlush.FormatFrame(201)), StringComparison.Ordinal);

        // 3. Finalization with numeric block id "42"
        var finalPayload = new BlockFinalPayload("thr-noe-bot", "42", "**hello**");
        var finalEntry = new StreamEntry(202, NoeTopics.Thread(SeededIds.ThreadNoeBot), SeededIds.Workspace, NoeStreamKinds.BlockFinal,
            JsonSerializer.Serialize(finalPayload, NoeStreamingJsonContext.Default.BlockFinalPayload), DateTimeOffset.UnixEpoch);
        string finalFrame = await CaptureFrameAsync(writer, finalEntry, frameContext);
        Assert.Contains("data: selector #blk-thr-noe-bot-42\n", finalFrame, StringComparison.Ordinal);
        Assert.Contains("id=\"blk-thr-noe-bot-42\"", finalFrame, StringComparison.Ordinal);

        // 4. SSR with numeric block id "42"
        var chat = new ChatPageProjection(
            SeededIds.ProjectNoe,
            "noe",
            SeededIds.ThreadNoeBot,
            "Noe Project Bot",
            ThreadKind.Bot,
            ThreadStatus.Working,
            ThreadVisibility.Active,
            OwnerEpoch.New(),
            [new MessageBlockProjection("42", 42, "assistant", "noe", "Rendered **hello**", null, false, false, true, DateTimeOffset.UnixEpoch, 1)],
            [],
            [],
            null,
            null,
            42,
            1,
            false);
        string ssr = await RazorTestHarness.RenderAsync<ProjectChatView>(new Dictionary<string, object?> { ["Chat"] = chat });
        Assert.Contains("id=\"blk-thr-noe-bot-42\"", ssr, StringComparison.Ordinal);
    }

    [Fact]
    public async Task M13_ResyncMainPatch_PreservesDataIgnoreMorphOnStreamIsland()
    {
        await using var host = await StreamingTestHost.StartAsync();
        NoeTabRouteRegistry tabs = host.Services.GetRequiredService<NoeTabRouteRegistry>();
        NoeFatMorphProvider provider = host.Services.GetRequiredService<NoeFatMorphProvider>();

        Assert.True(NoeAppRoute.TryParse("/p/noe", null, out NoeAppRoute route));
        tabs.Record(SeededIds.UserMario, "tab-chat-resync", route, SeededIds.ProjectNoe, SeededIds.ThreadNoeBot);

        var context = new FatMorphContext(
            new DefaultHttpContext(),
            ConnectionId: "tab-chat-resync",
            Viewer: new NoeSseViewer(SeededIds.Workspace, SeededIds.UserMario, TopicSet.All),
            Topics: TopicSet.All,
            Reason: FatMorphReason.LagExceeded,
            RequestedCursor: 1,
            ResumeCursor: 77,
            RetentionFloor: 1);

        string frame = Encoding.UTF8.GetString(await provider.RenderAsync(context, head: 77, CancellationToken.None));

        Assert.DoesNotContain("data-noe-resynced", frame, StringComparison.Ordinal);
        Assert.Contains("<noe-stream-scroll data-ignore-morph", frame, StringComparison.Ordinal);
        Assert.Contains("data: selector #main noe-stream-scroll\n", frame, StringComparison.Ordinal);
        Assert.Contains("data: mode replace\n", frame, StringComparison.Ordinal);
    }

    [Fact]
    public async Task M17_NeedsYouAndTypingFrames_PatchInlineCardSidebarCountTypingIndicatorAndPreserveDrawerFilter()
    {
        await using var host = await StreamingTestHost.StartAsync();
        NoeTabRouteRegistry tabs = host.Services.GetRequiredService<NoeTabRouteRegistry>();
        NoeSseFrameWriter writer = host.Services.GetRequiredService<NoeSseFrameWriter>();
        var viewer = new NoeSseViewer(SeededIds.Workspace, SeededIds.UserMario, TopicSet.All);
        string cid = NoeConnectionIds.New();
        tabs.SetNeedsYouFilter(cid, "unclaimed", SeededIds.UserMario);
        var frameContext = new NoeSseFrameContext(cid, viewer);

        var nyPayload = new NeedsYouPayload(SeededIds.NeedsYouOpenDecision.Value, "open", OpenCount: 3, ProjectSlug: "noe", ThreadId: SeededIds.ThreadNoeBot.Value);
        var nyEntry = new StreamEntry(300, NoeTopics.Workspace(SeededIds.Workspace), SeededIds.Workspace, NoeStreamKinds.NeedsYou,
            JsonSerializer.Serialize(nyPayload, NoeStreamingJsonContext.Default.NeedsYouPayload), DateTimeOffset.UnixEpoch);
        string nyFrame = await CaptureFrameAsync(writer, nyEntry, frameContext);

        // Drawer filter "unclaimed" preserved (tab-ny-unclaimed active)
        Assert.Contains("id=\"tab-ny-unclaimed\" type=\"button\" class=\"noe-tab is-active\"", nyFrame, StringComparison.Ordinal);
        // Inline card patched by the M9 conversation-scoped selector (#messages #ny-{id}, never the drawer's copy)
        // using Replace (bypasses data-ignore-morph)
        Assert.Contains("data: selector #messages #ny-req-noe-auth-freeze\n", nyFrame, StringComparison.Ordinal);
        Assert.Contains("data: mode replace\n", nyFrame, StringComparison.Ordinal);
        // Sidebar count element and _needsYou signal updated
        Assert.Contains("data: selector .noe-needs-you-pill__count\n", nyFrame, StringComparison.Ordinal);
        Assert.Contains("\"_needsYou\":{\"open\":3", nyFrame, StringComparison.Ordinal);

        var typingPayload = new TypingPayload(SeededIds.ThreadNoeBot.Value, SeededIds.UserElena.Value, "Elena Vance", Typing: true);
        var typingEntry = new StreamEntry(301, NoeTopics.Thread(SeededIds.ThreadNoeBot), SeededIds.Workspace, NoeStreamKinds.Typing,
            JsonSerializer.Serialize(typingPayload, NoeStreamingJsonContext.Default.TypingPayload), DateTimeOffset.UnixEpoch);
        string typingFrame = await CaptureFrameAsync(writer, typingEntry, frameContext);

        Assert.Contains("\"_typing\":{\"thr-noe-bot\":\"Elena Vance\"}", typingFrame, StringComparison.Ordinal);
        Assert.Contains("data: selector #typing-thr-noe-bot\n", typingFrame, StringComparison.Ordinal);
        Assert.Contains("Elena Vance is typing", typingFrame, StringComparison.Ordinal);
    }

    // ---- H7, M5, M6, M16, M18: SeededNoeProjectionReader & PaneThreadTab ---------------------------------------

    [Fact]
    public async Task H7_LogsAndTranscript_AreScopedByProjectAndThread_AndFilterUnauthorizedAsides()
    {
        var reader = new SeededNoeProjectionReader();
        reader.AppendMessage(SeededIds.ProjectNoe, SeededIds.ThreadNoeBot, "user", "Elena Vance", "SECRET-ASIDE-NOTE", isAside: true);
        reader.AppendMessage(SeededIds.ProjectNoe, SeededIds.ThreadNoeSettled, "user", "Mario Karaziaki", "Settled thread note", isAside: false);

        // Aside must never leak into thread execution logs; settled thread must never see bot thread's logs.
        SeededSidePaneDetail botPane = reader.GetSidePaneDetail(SeededIds.ProjectNoe, SeededIds.ThreadNoeBot);
        SeededSidePaneDetail settledPane = reader.GetSidePaneDetail(SeededIds.ProjectNoe, SeededIds.ThreadNoeSettled);
        SeededSidePaneDetail otherProjectPane = reader.GetSidePaneDetail(SeededIds.ProjectTerrascale, SeededIds.ThreadTerrascaleBot);

        Assert.DoesNotContain(botPane.Logs, l => l.Summary.Contains("SECRET-ASIDE-NOTE", StringComparison.Ordinal));
        Assert.DoesNotContain(settledPane.Logs, l => l.Summary.Contains("Human prompt submitted via Steer", StringComparison.Ordinal));
        Assert.Contains(settledPane.Logs, l => l.Summary.Contains("Settled thread note", StringComparison.Ordinal));
        Assert.Empty(otherProjectPane.Logs);

        // GetThreadTranscript filters out asides for Viewers and by default.
        IReadOnlyList<MessageBlockProjection> viewerTranscript = reader.GetThreadTranscript(
            SeededIds.ProjectNoe, SeededIds.ThreadNoeBot, SeededIds.UserKai, includeAsides: true);
        Assert.DoesNotContain(viewerTranscript, b => b.IsAside);

        // PaneThreadTab ignores mismatched thread Context and hides unauthorized asides.
        var asideMsg = new NoeMessageModel("a1", "blk-a1", NoeMessageKind.Aside, "Elena Vance", BodyText: "PRIVATE-ASIDE");
        var botMsg = new NoeMessageModel("b1", "blk-b1", NoeMessageKind.Bot, "Noe", Markdown: "Public answer");
        var ctx = new PaneThreadContext(
            SeededIds.ThreadNoeBot,
            "Bot",
            NoeBotStatus.Idle,
            "model",
            OwnerEpoch.New(),
            Messages: [botMsg, asideMsg],
            Logs: [new SeededThreadLogEntry(1, "chat.aside", "LEAKED-LOG", DateTimeOffset.UtcNow)]);

        string viewerHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<PaneThreadTab>(new Dictionary<string, object?>
        {
            ["ProjectSlug"] = "noe",
            ["ThreadId"] = SeededIds.ThreadNoeBot,
            ["Context"] = ctx,
            ["ViewerRole"] = WorkspaceRole.Viewer,
            ["IncludeAsides"] = true,
        }));
        Assert.Contains("Public answer", viewerHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("PRIVATE-ASIDE", viewerHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("LEAKED-LOG", viewerHtml, StringComparison.Ordinal);

        string wrongThreadHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<PaneThreadTab>(new Dictionary<string, object?>
        {
            ["ProjectSlug"] = "noe",
            ["ThreadId"] = SeededIds.ThreadNoeSettled,
            ["Context"] = ctx,
        }));
        Assert.DoesNotContain("Public answer", wrongThreadHtml, StringComparison.Ordinal);
    }

    [Fact]
    public async Task M5_M6_M16_M18_SeededProjectionReader_EnforcesBounds_ExplicitSandboxState_Dismiss_AndScopedReconcile()
    {
        var reader = new SeededNoeProjectionReader();

        // M5: Bound messages/thread (500), logs/thread (500), and share snapshots (64 FIFO).
        for (int i = 0; i < 550; i++)
            reader.AppendMessage(SeededIds.ProjectNoe, SeededIds.ThreadNoeSettled, "user", "Mario", $"msg-{i}");

        ChatPageProjection? settled = await reader.GetChatPageAsync(SeededIds.ProjectNoe, SeededIds.ThreadNoeSettled, limit: 1000);
        Assert.NotNull(settled);
        Assert.Equal(SeededNoeProjectionReader.MaxMessagesPerThread, settled.Blocks.Count);
        Assert.Equal("msg-549", settled.Blocks[^1].ContentMarkdown);
        Assert.Equal(SeededNoeProjectionReader.MaxLogsPerThread, reader.GetSidePaneDetail(SeededIds.ThreadNoeSettled).Logs.Count);

        ShareSnapshotId? firstCreated = null;
        ShareSnapshotId? lastCreated = null;
        for (int i = 0; i < 70; i++)
        {
            SeededShareLinkMetadata link = reader.CreateShareLink(SeededIds.ProjectNoe, SeededIds.ThreadNoeSettled, $"Share {i}", SeededIds.UserMario);
            firstCreated ??= link.SnapshotId;
            lastCreated = link.SnapshotId;
        }

        Assert.Null(await reader.GetShareSnapshotAsync(firstCreated!.Value));
        Assert.NotNull(await reader.GetShareSnapshotAsync(lastCreated!.Value));

        // M6: Explicit idempotent SetSandboxState
        Assert.True(reader.SetSandboxState(SeededIds.SandboxUs01, SandboxState.Sleeping, out SandboxSummaryProjection? slept));
        Assert.Equal(SandboxState.Sleeping, slept?.State);
        Assert.True(reader.SetSandboxState(SeededIds.SandboxUs01, SandboxState.Sleeping, out SandboxSummaryProjection? stillSleeping));
        Assert.Equal(SandboxState.Sleeping, stillSleeping?.State);
        Assert.True(reader.SetSandboxState(SeededIds.SandboxUs01, SandboxState.Running, out SandboxSummaryProjection? awake));
        Assert.Equal(SandboxState.Running, awake?.State);

        // M16: DismissNeedsYou records Dismissed state (not "Dismissed." answer text)
        Assert.True(reader.DismissNeedsYou(SeededIds.NeedsYouOpenDecision, SeededIds.UserMario, out NeedsYouSummary? dismissed, out string? err));
        Assert.Null(err);
        Assert.Equal(NeedsYouState.Dismissed, dismissed?.State);
        Assert.Null(reader.GetNeedsYouMeta(SeededIds.NeedsYouOpenDecision)?.AnswerText);

        // M18: ReconcileRecoverability(null) reconciles ONLY uncertain-effects; other tiles are never overwritten!
        Assert.False(reader.ReconcileTile("backups-drills", out _));
        Assert.False(reader.ReconcileTile("deletion-eligibility", out _));
        Assert.True(reader.ReconcileRecoverability(null, out RecoverabilityTileProjection? reconciled));
        Assert.Equal("uncertain-effects", reconciled?.Key);
        Assert.Equal(TileHealth.Healthy, reconciled?.Health);

        IReadOnlyList<RecoverabilityTileProjection> tiles = await reader.GetRecoverabilityTilesAsync(SeededIds.Workspace);
        Assert.Equal("3d ago", tiles.Single(t => t.Key == "backups-drills").Value);
        Assert.Equal("1 blocked", tiles.Single(t => t.Key == "deletion-eligibility").Value);
    }

    // ---- H4, M15, M16, L1, L2: Views, Mapper, Command Palette, and Composer JS ----------------------------------

    [Fact]
    public async Task H4_M16_L1_L2_ViewsAndMapper_GenerateCorrectActions()
    {
        var reader = new SeededNoeProjectionReader();
        ChatPageProjection settled = (await reader.GetChatPageAsync(SeededIds.ProjectNoe, SeededIds.ThreadNoeSettled))!;

        // H4 + L1: Share carries displayed threadId; takeover/handback switches by ownership.
        string settledHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<ThreadView>(new Dictionary<string, object?>
        {
            ["Chat"] = settled,
            ["ProjectName"] = "Noe",
            ["ViewerHasTakenOver"] = false,
        }));
        Assert.Contains("@post('/cmd/share/create?threadId=thr-noe-settled-01&project=noe')", settledHtml, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/threads/thr-noe-settled-01/takeover')", settledHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("/handback", settledHtml, StringComparison.Ordinal);

        // M16: Approval maps to /approve, Review/Policy collects answer text via Decision form, Dismiss maps to /dismiss.
        ShellProjection shell = await reader.GetShellAsync(SeededIds.Workspace);
        NeedsYouSummary approval = shell.Sidebar.NeedsYou.Single(n => n.Kind == NeedsYouKind.Approval);
        NeedsYouSummary policy = shell.Sidebar.NeedsYou.Single(n => n.Kind == NeedsYouKind.Policy);

        NoeNeedsYouModel approvalVm = ProjectionViewModelMapper.ToNeedsYouModel(approval);
        Assert.Equal(NoeNeedsYouKind.Approval, approvalVm.Kind);
        Assert.EndsWith("/approve", approvalVm.AnswerActionUrl, StringComparison.Ordinal);
        Assert.EndsWith("/dismiss", approvalVm.DismissActionUrl, StringComparison.Ordinal);

        NoeNeedsYouModel policyVm = ProjectionViewModelMapper.ToNeedsYouModel(policy);
        Assert.EndsWith("/answer", policyVm.AnswerActionUrl, StringComparison.Ordinal);
        Assert.EndsWith("/dismiss", policyVm.DismissActionUrl, StringComparison.Ordinal);
        string policyCardHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<NoeNeedsYouCard>(new Dictionary<string, object?>
        {
            ["Model"] = policyVm,
        }));
        Assert.Contains("name=\"answer\"", policyCardHtml, StringComparison.Ordinal);

        // L2: Command palette prioritizes ActionUrl (data-on:click) over Href navigation.
        IReadOnlyList<NoePaletteGroup> paletteGroups =
        [
            new("Actions",
            [
                new("act-toggle-theme", "Toggle OLED / Light theme", Href: "/settings", FragUrl: "/frag/settings", ActionUrl: "/cmd/settings/theme?theme=light", Icon: "moon"),
            ])
        ];
        string paletteHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<NoeCommandPalette>(new Dictionary<string, object?>
        {
            ["Groups"] = paletteGroups,
            ["Open"] = true,
        }));
        Assert.Contains("data-on:click=\"@post('/cmd/settings/theme?theme=light')\"", paletteHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("href=\"/settings\"", paletteHtml, StringComparison.Ordinal);
    }

    [Fact]
    public void H10_ComposerJs_UsesQueuedAndSendModes_AndReusesQueuedCommandId()
    {
        string path = Path.Combine(FindRepoRoot(), "src", "Noe.Web", "wwwroot", "js", "wc", "noe-composer.js");
        string js = File.ReadAllText(path);

        Assert.Contains("mode: \"queued\"", js, StringComparison.Ordinal);
        Assert.Contains("mode: \"send\"", js, StringComparison.Ordinal);
        Assert.Contains("const reusedCommandId = item.clientCommandId || item.messageId", js, StringComparison.Ordinal);
        Assert.Contains("clientCommandId: reusedCommandId", js, StringComparison.Ordinal);
        Assert.Contains("messageId: reusedMessageId", js, StringComparison.Ordinal);
    }

    // ---- helpers ------------------------------------------------------------------------------------------------

    private static void UpdateMax(ref int target, int candidate)
    {
        int current = Volatile.Read(ref target);
        while (candidate > current)
        {
            int seen = Interlocked.CompareExchange(ref target, candidate, current);
            if (seen == current)
                return;
            current = seen;
        }
    }

    private static async Task<string> CaptureFrameAsync(NoeSseFrameWriter writer, StreamEntry entry, NoeSseFrameContext context)
    {
        List<byte[]> captured = [];
        IDatastarFrameStream stream = Substitute.For<IDatastarFrameStream>();
        stream.WriteRawFrameAsync(Arg.Any<ReadOnlyMemory<byte>>(), Arg.Any<long?>(), Arg.Any<CancellationToken>())
            .Returns(call =>
            {
                captured.Add(call.Arg<ReadOnlyMemory<byte>>().ToArray());
                return ValueTask.CompletedTask;
            });

        await writer.WriteAsync(entry, stream, context, CancellationToken.None);
        return string.Concat(captured.Select(static b => Encoding.UTF8.GetString(b)));
    }

    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (File.Exists(Path.Combine(dir.FullName, "Noe.slnx")))
                return dir.FullName;
            dir = dir.Parent;
        }

        throw new DirectoryNotFoundException("Could not locate repository root.");
    }

    private static async Task<CustomSseHost> StartCustomSseHostAsync(IEventStream stream, Action<NoeWebOptions>? configure = null)
    {
        var connections = new FakeTopicConnectionManager();
        WebApplicationBuilder builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Logging.ClearProviders();
        builder.Services.AddRazorComponents();
        builder.Services.AddSingleton(stream);
        builder.Services.AddSingleton<ITopicConnectionManager>(connections);
        builder.Services.AddNoeWebCore(o =>
        {
            o.AllowAnonymousLocalViewer = true;
            o.KeepaliveInterval = TimeSpan.FromSeconds(30);
            o.RendererPoolSize = 2;
            configure?.Invoke(o);
        });

        WebApplication app = builder.Build();
        app.MapNoeWebCore();
        await app.StartAsync();
        HttpClient client = app.GetTestClient();
        client.BaseAddress = new Uri("https://localhost");
        return new CustomSseHost(app, client, connections);
    }

    private sealed class CustomSseHost(WebApplication app, HttpClient client, FakeTopicConnectionManager connections) : IAsyncDisposable
    {
        public FakeTopicConnectionManager Connections => connections;

        public async Task<SseClient> OpenAsync(string url, string? lastEventId = null)
        {
            var request = new HttpRequestMessage(HttpMethod.Get, url);
            request.Headers.TryAddWithoutValidation("Accept", "text/event-stream");
            request.Headers.TryAddWithoutValidation("Datastar-Request", "true");
            if (lastEventId is not null)
                request.Headers.TryAddWithoutValidation("Last-Event-ID", lastEventId);

            HttpResponseMessage response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead);
            Stream body = await response.Content.ReadAsStreamAsync();
            return new SseClient(request, response, body);
        }

        public async ValueTask DisposeAsync()
        {
            client.Dispose();
            await app.StopAsync();
            await app.DisposeAsync();
        }
    }

    private sealed class StreamingTestHost(WebApplication app) : IAsyncDisposable
    {
        public IServiceProvider Services => app.Services;

        public static async Task<StreamingTestHost> StartAsync()
        {
            WebApplicationBuilder builder = WebApplication.CreateBuilder();
            builder.WebHost.UseTestServer();
            builder.Logging.ClearProviders();
            builder.Services.AddRazorComponents();
            builder.Services.AddNoeSeededProjections();
            builder.Services.AddNoeInMemoryEventStream();
            builder.Services.AddNoeWebCore(o =>
            {
                o.AllowAnonymousLocalViewer = true;
                o.KeepaliveInterval = TimeSpan.FromSeconds(30);
                o.RendererPoolSize = 2;
            });
            builder.Services.AddNoeWebStreaming();

            WebApplication app = builder.Build();
            app.MapNoeWebCore();
            app.MapNoeAppPagesAndCommands();
            await app.StartAsync();
            return new StreamingTestHost(app);
        }

        public async ValueTask DisposeAsync()
        {
            await app.StopAsync();
            await app.DisposeAsync();
        }
    }

    /// <summary>Mimics SqliteEventStream: yields an empty BehindRetentionFloor reset batch (floor=7) followed by retained entries 8..10.</summary>
    private sealed class EmptyResetThenRetainedEventStream : IEventStream
    {
        private readonly TaskCompletionSource<long> _live = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public long RetentionFloor => 0; // floor advances dynamically inside SubscribeAsync

        public void ReleaseLive(long seq) => _live.TrySetResult(seq);

        public void Append(IStreamWriteUnit unit, StreamAppend append) => throw new NotSupportedException();

        public ValueTask<long> AppendAsync(StreamAppend append, CancellationToken ct) => throw new NotSupportedException();

        public async IAsyncEnumerable<StreamBatch> SubscribeAsync(
            StreamSubscription subscription,
            long afterSeq,
            [EnumeratorCancellation] CancellationToken ct)
        {
            // Step 1: empty reset batch (floor 7), exactly as SqliteEventStream emits.
            yield return new StreamBatch(Array.Empty<StreamEntry>(), NextSeq: 7, BehindRetentionFloor: true, RetentionFloor: 7);

            // Step 2: immediately available retained entries 8..10.
            StreamEntry[] retained =
            [
                new(8, new TopicKey(Ws), new WorkspaceId("local"), "status", "{}", DateTimeOffset.UnixEpoch),
                new(9, new TopicKey(Ws), new WorkspaceId("local"), "status", "{}", DateTimeOffset.UnixEpoch),
                new(10, new TopicKey(Ws), new WorkspaceId("local"), "status", "{}", DateTimeOffset.UnixEpoch),
            ];
            yield return new StreamBatch(retained, NextSeq: 10, BehindRetentionFloor: false, RetentionFloor: 7);

            // Step 3: park at head until live event arrives.
            long liveSeq = await _live.Task.WaitAsync(ct).ConfigureAwait(false);
            yield return new StreamBatch(
                [new StreamEntry(liveSeq, new TopicKey(Ws), new WorkspaceId("local"), "status", "{}", DateTimeOffset.UnixEpoch)],
                NextSeq: liveSeq + 1,
                BehindRetentionFloor: false,
                RetentionFloor: 7);
        }
    }

    /// <summary>Yields predetermined partial batches back-to-back, then parks until cancelled.</summary>
    private sealed class PartialBatchEventStream(IReadOnlyList<IReadOnlyList<StreamEntry>> batches) : IEventStream
    {
        public long RetentionFloor => 0;

        public void Append(IStreamWriteUnit unit, StreamAppend append) => throw new NotSupportedException();

        public ValueTask<long> AppendAsync(StreamAppend append, CancellationToken ct) => throw new NotSupportedException();

        public async IAsyncEnumerable<StreamBatch> SubscribeAsync(
            StreamSubscription subscription,
            long afterSeq,
            [EnumeratorCancellation] CancellationToken ct)
        {
            foreach (IReadOnlyList<StreamEntry> batch in batches)
            {
                long next = batch.Count > 0 ? batch[^1].Seq + 1 : afterSeq + 1;
                yield return new StreamBatch(batch, next, BehindRetentionFloor: false, RetentionFloor: 0);
            }

            await Task.Delay(Timeout.Infinite, ct).ConfigureAwait(false);
        }
    }
}
