using System.Text.Json;
using BenchmarkDotNet.Attributes;
using Microsoft.AspNetCore.Components;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Ui;
using Noe.Contracts.Queues;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Pages.Host;
using Noe.Web.Projections;
using Noe.Web.Sse;
using Noe.Web.Streaming;

namespace Noe.Benchmarks;

[MemoryDiagnoser]
public class O17SseFanoutBenchmarks
{
    private const int ViewerCount = 20;
    private const int EntryRingSize = 256;
    private const int ConcurrentHitsPerWorker = 64;

    private static readonly WorkspaceId Workspace = SeededIds.Workspace;
    private static readonly ProjectId Project = SeededIds.ProjectNoe;
    private static readonly ThreadId FocusedThread = SeededIds.ThreadNoeBot;
    private static readonly ThreadId OtherThread = SeededIds.ThreadNoeSettled;

    private SharedSseFrameCache _fanoutCache = null!;
    private SharedSseFrameCache _hitCache = null!;
    private NoeSseFrameWriter _writer = null!;
    private NoeSseFrameContext[] _focusedViewers = null!;
    private NoeSseFrameContext[] _mixedViewers = null!;
    private StreamEntry[] _deltaRing = null!;
    private NoopFrameStream _sink = null!;
    private TailDeltaCoalescer _coalescer = null!;
    private SseFrameKey _warmKey;
    private int _ringCursor;
    private long _bytesObserved;

    [GlobalSetup]
    public void GlobalSetup()
    {
        var streamingOptions = Options.Create(new NoeWebStreamingOptions());
        var time = TimeProvider.System;
        var reader = new SeededNoeProjectionReader();
        var projects = new NoeProjectDirectory(reader);
        var demo = new NoeDemoState(time);
        var composer = new NoeAppViewComposer(reader, projects, demo, streamingOptions, time, EmptyServiceProvider.Instance);
        var tabs = new NoeTabRouteRegistry(time, streamingOptions);

        // Cache size < EntryRingSize ensures every ring step starts with 1 miss + (N-1) hits without harness allocation.
        _fanoutCache = new SharedSseFrameCache(maxEntries: 64, maxBytes: 4 * 1024 * 1024);
        _writer = new NoeSseFrameWriter(
            _fanoutCache,
            NoopFragmentRenderer.Instance,
            tabs,
            composer,
            NullLogger<NoeSseFrameWriter>.Instance);

        NoeAppRoute focusedRoute = NoeAppRoute.TryParse("/p/noe", null, out NoeAppRoute r1) ? r1 : throw new InvalidOperationException();
        NoeAppRoute otherRoute = NoeAppRoute.TryParse($"/p/noe/t/{OtherThread.Value}", null, out NoeAppRoute r2) ? r2 : throw new InvalidOperationException();

        _focusedViewers = new NoeSseFrameContext[ViewerCount];
        _mixedViewers = new NoeSseFrameContext[ViewerCount];

        for (int i = 0; i < ViewerCount; i++)
        {
            var userId = new UserId($"usr-bench-{i:D2}");
            var viewer = new NoeSseViewer(Workspace, userId, TopicSet.All);

            string focusedCid = $"bench-f-{i:D2}";
            tabs.MarkConnected(focusedCid, userId);
            tabs.Record(userId, focusedCid, focusedRoute, Project, FocusedThread);
            _focusedViewers[i] = new NoeSseFrameContext(focusedCid, viewer);

            string mixedCid = $"bench-m-{i:D2}";
            tabs.MarkConnected(mixedCid, userId);
            if (i < ViewerCount / 2)
                tabs.Record(userId, mixedCid, focusedRoute, Project, FocusedThread);
            else
                tabs.Record(userId, mixedCid, otherRoute, Project, OtherThread);
            _mixedViewers[i] = new NoeSseFrameContext(mixedCid, viewer);
        }

        string payloadJson = JsonSerializer.Serialize(
            new TokenDeltaPayload(FocusedThread.Value, "blk-bench-01", "Streaming token delta payload chunk ", Count: 4),
            NoeStreamingJsonContext.Default.TokenDeltaPayload);
        TopicKey topic = NoeTopics.Thread(FocusedThread);

        _deltaRing = new StreamEntry[EntryRingSize];
        for (int i = 0; i < EntryRingSize; i++)
        {
            _deltaRing[i] = new StreamEntry(
                Seq: i + 1,
                Topic: topic,
                WorkspaceId: Workspace,
                Kind: NoeStreamKinds.TokenDelta,
                PayloadJson: payloadJson,
                CreatedAt: DateTimeOffset.UnixEpoch,
                ProjectId: Project,
                ThreadId: FocusedThread);
        }

        _sink = new NoopFrameStream();

        _hitCache = new SharedSseFrameCache(maxEntries: 256, maxBytes: 4 * 1024 * 1024);
        _warmKey = new SseFrameKey(42, "tail");
        byte[] preRendered = new TailDeltaFlush(FocusedThread.Value, "blk-bench-01", "warm cached frame payload", 1, TailFlushReason.Window)
            .FormatFrame(42);
        _hitCache.GetOrRenderAsync(_warmKey, preRendered, static (bytes, _) => ValueTask.FromResult<ReadOnlyMemory<byte>>(bytes), CancellationToken.None)
            .AsTask()
            .GetAwaiter()
            .GetResult();

        _coalescer = new TailDeltaCoalescer(
            static (_, _) => ValueTask.CompletedTask,
            window: TimeSpan.FromMilliseconds(40),
            timeProvider: time);
    }

    [GlobalCleanup]
    public void GlobalCleanup()
    {
        _coalescer.DisposeAsync().AsTask().GetAwaiter().GetResult();
    }

    [Benchmark]
    public async Task<long> TokenDelta_20ViewerFanout()
    {
        int idx = (_ringCursor++) & (EntryRingSize - 1);
        StreamEntry entry = _deltaRing[idx];
        NoeSseFrameContext[] viewers = _focusedViewers;
        for (int i = 0; i < viewers.Length; i++)
        {
            ValueTask vt = _writer.WriteAsync(entry, _sink, viewers[i], CancellationToken.None);
            if (!vt.IsCompletedSuccessfully)
                await vt.ConfigureAwait(false);
        }

        return _sink.BytesWritten;
    }

    [Benchmark]
    public async Task<long> TokenDelta_20ViewerFanout_MixedFocus()
    {
        int idx = (_ringCursor++) & (EntryRingSize - 1);
        StreamEntry entry = _deltaRing[idx];
        NoeSseFrameContext[] viewers = _mixedViewers;
        for (int i = 0; i < viewers.Length; i++)
        {
            ValueTask vt = _writer.WriteAsync(entry, _sink, viewers[i], CancellationToken.None);
            if (!vt.IsCompletedSuccessfully)
                await vt.ConfigureAwait(false);
        }

        return _sink.BytesWritten;
    }

    [Benchmark]
    public long SharedSseFrameCache_20ViewerHits()
    {
        long total = 0;
        for (int i = 0; i < ViewerCount; i++)
        {
            ValueTask<ReadOnlyMemory<byte>> vt = _hitCache.GetOrRenderAsync(
                _warmKey,
                0,
                static (_, _) => ValueTask.FromResult(ReadOnlyMemory<byte>.Empty),
                CancellationToken.None);
            total += vt.Result.Length;
        }

        return total;
    }

    [Benchmark]
    public long SharedSseFrameCache_Concurrent20Viewers()
    {
        long total = 0;
        Parallel.For(0, ViewerCount, _ =>
        {
            long local = 0;
            for (int j = 0; j < ConcurrentHitsPerWorker; j++)
            {
                ValueTask<ReadOnlyMemory<byte>> vt = _hitCache.GetOrRenderAsync(
                    _warmKey,
                    0,
                    static (_, _) => ValueTask.FromResult(ReadOnlyMemory<byte>.Empty),
                    CancellationToken.None);
                local += vt.Result.Length;
            }

            Interlocked.Add(ref total, local);
        });

        _bytesObserved = total;
        return _bytesObserved;
    }

    [Benchmark]
    public async Task TailDeltaCoalescer_Burst16AndFlush()
    {
        for (int i = 0; i < 16; i++)
            _coalescer.Add(FocusedThread.Value, "blk-bench-01", "tok ", Workspace, Project);

        await _coalescer.FlushAllAsync().ConfigureAwait(false);
    }

    private sealed class EmptyServiceProvider : IServiceProvider
    {
        public static readonly EmptyServiceProvider Instance = new();
        public object? GetService(Type serviceType) => null;
    }

    private sealed class NoopFragmentRenderer : IRazorFragmentRenderer
    {
        public static readonly NoopFragmentRenderer Instance = new();

        public ValueTask RenderAsync<TComponent>(TextWriter output, ParameterView parameters, CancellationToken ct = default)
            where TComponent : IComponent =>
            ValueTask.CompletedTask;

        public ValueTask<string> RenderToStringAsync<TComponent>(ParameterView parameters, CancellationToken ct = default)
            where TComponent : IComponent =>
            ValueTask.FromResult(string.Empty);

        public ValueTask<PooledHtml> RenderToBufferAsync<TComponent>(ParameterView parameters, CancellationToken ct = default)
            where TComponent : IComponent =>
            throw new NotSupportedException();
    }

    private sealed class NoopFrameStream : IDatastarFrameStream
    {
        public long BytesWritten;

        public bool AutoFlush { get; set; }
        public long LastEventId { get; private set; }

        public ValueTask WriteRawFrameAsync(ReadOnlyMemory<byte> preRenderedFrame, long? eventId, CancellationToken ct = default)
        {
            BytesWritten += preRenderedFrame.Length;
            if (eventId is { } id)
                LastEventId = id;
            return ValueTask.CompletedTask;
        }

        public ValueTask PatchElementsAsync(PatchElements patch, long? eventId = null, CancellationToken ct = default) => ValueTask.CompletedTask;

        public ValueTask PatchElementsAsync<TComponent>(string? selector, PatchMode mode, ParameterView parameters, long? eventId = null, CancellationToken ct = default)
            where TComponent : IComponent => ValueTask.CompletedTask;

        public ValueTask PatchSignalsAsync(ReadOnlyMemory<byte> signalsJson, bool onlyIfMissing = false, long? eventId = null, CancellationToken ct = default) => ValueTask.CompletedTask;

        public ValueTask CommentAsync(string text, CancellationToken ct = default) => ValueTask.CompletedTask;

        public ValueTask FlushAsync(CancellationToken ct = default) => ValueTask.CompletedTask;

        public ValueTask DisposeAsync() => ValueTask.CompletedTask;
    }
}
