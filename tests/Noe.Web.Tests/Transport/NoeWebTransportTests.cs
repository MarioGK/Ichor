using System.Buffers;
using System.IO.Pipelines;
using System.Net;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Http.HttpResults;
using Microsoft.AspNetCore.ResponseCompression;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Layout;
using Noe.Web.Rendering;
using Noe.Web.Sse;

namespace Noe.Web.Tests.Transport;

public sealed partial class NoeWebTransportTests
{
    private static readonly TimeSpan TestTimeout = TimeSpan.FromSeconds(10);

    // ===============================================================================================================
    // PooledFragmentRenderer
    // ===============================================================================================================

    private static PooledFragmentRenderer CreateRenderer(out ServiceProvider services, int poolSize = 2, int recycleAfter = 512)
    {
        // Through AddNoeWebCore, so the pool gets the same DI (including the UTF-8 friendly HtmlEncoder) as the host.
        services = new ServiceCollection()
            .AddNoeWebCore(o =>
            {
                o.RendererPoolSize = poolSize;
                o.RecycleAfterRenders = recycleAfter;
            })
            .BuildServiceProvider();
        return services.GetRequiredService<PooledFragmentRenderer>();
    }

    private static ParameterView Greeting(string id, string text) =>
        ParameterView.FromDictionary(new Dictionary<string, object?>
        {
            [nameof(GreetingFragment.Id)] = id,
            [nameof(GreetingFragment.Text)] = text,
        });

    [Fact]
    public async Task Renderer_RendersUtf8MultibyteHtml_ByteExact_ToBufferAndTextWriter()
    {
        await using var renderer = CreateRenderer(out var services);
        await using var _ = services;

        const string text = "Grüße — 日本語 🚀 <b>&</b>";
        // BMP text ships as raw UTF-8; HtmlEncoder still escapes markup and astral code points (emoji) as entities.
        const string expectedHtml = "<div id=\"m1\" class=\"greeting\">Grüße — 日本語 &#x1F680; &lt;b&gt;&amp;&lt;/b&gt;</div>";

        using (PooledHtml html = await renderer.RenderToBufferAsync<GreetingFragment>(Greeting("m1", text), CancellationToken.None))
        {
            Assert.Equal(Encoding.UTF8.GetBytes(expectedHtml), html.Span.ToArray());
            Assert.Equal(expectedHtml, html.ToHtmlString());
        }

        // The TextWriter overload, through the UTF-8 writer the pool uses internally.
        var bytes = new ArrayBufferWriter<byte>();
        using (var writer = new Utf8BufferTextWriter(bytes))
        {
            await renderer.RenderAsync<GreetingFragment>(writer, Greeting("m1", text), CancellationToken.None);
            writer.Flush();
        }

        Assert.Equal(expectedHtml, Encoding.UTF8.GetString(bytes.WrittenSpan));
    }

    [Fact]
    public async Task Utf8BufferTextWriter_CarriesSurrogatePairsSplitAcrossWrites()
    {
        var bytes = new ArrayBufferWriter<byte>();
        using var writer = new Utf8BufferTextWriter(bytes);
        string rocket = "🚀";
        writer.Write(rocket[0]);
        writer.Write(rocket[1]);
        writer.Write("ok");
        writer.Flush();
        Assert.Equal("🚀ok", Encoding.UTF8.GetString(bytes.WrittenSpan));
    }

    [Fact]
    public async Task Renderer_HandlesConcurrentRenders_AcrossThePool()
    {
        await using var renderer = CreateRenderer(out var services, poolSize: 4, recycleAfter: 16);
        await using var _ = services;

        Task[] renders = Enumerable.Range(0, 256).Select(i => Task.Run(async () =>
        {
            using PooledHtml html = await renderer.RenderToBufferAsync<GreetingFragment>(
                Greeting($"msg-{i}", $"concurrent ✓ #{i}"), CancellationToken.None);
            string s = html.ToHtmlString();
            Assert.Equal($"<div id=\"msg-{i}\" class=\"greeting\">concurrent ✓ #{i}</div>", s);
        })).ToArray();

        await Task.WhenAll(renders).WaitAsync(TestTimeout);

        // Each lease recycles every 16 of its own renders; leases share the 256 renders unevenly.
        Assert.Equal(4, renderer.PoolSize);
        Assert.InRange(renderer.Recycles, (256 - renderer.PoolSize * 15 + 15) / 16, 256 / 16);
        Assert.Equal(renderer.Recycles, renderer.RenderersDisposed);
        Assert.InRange(renderer.RenderersCreated - renderer.RenderersDisposed, 1, renderer.PoolSize);
    }

    [Fact]
    public async Task Renderer_FaultedRenders_NeverExhaustThePool_AndRecycleTheRenderer()
    {
        await using var renderer = CreateRenderer(out var services, poolSize: 1);
        await using var _ = services;

        for (int i = 0; i < 5; i++)
        {
            var ex = await Assert.ThrowsAnyAsync<Exception>(async () =>
            {
                using PooledHtml html = await renderer.RenderToBufferAsync<ThrowingFragment>(ParameterView.Empty, CancellationToken.None);
            });
            Assert.Contains("fragment exploded", ex.ToString(), StringComparison.Ordinal);
        }

        await Assert.ThrowsAnyAsync<Exception>(async () =>
            await renderer.RenderAsync<ThrowingFragment>(TextWriter.Null, ParameterView.Empty, CancellationToken.None));

        // The single lease is still in the pool and healthy.
        using PooledHtml ok = await renderer.RenderToBufferAsync<GreetingFragment>(Greeting("after", "still alive"), CancellationToken.None)
            .AsTask().WaitAsync(TestTimeout);
        Assert.Contains("still alive", ok.ToHtmlString(), StringComparison.Ordinal);
        Assert.Equal(6, renderer.Recycles);
        Assert.Equal(6, renderer.RenderersDisposed);
    }

    [Fact]
    public async Task Renderer_CancelledWhileWaitingForLease_DoesNotLeakTheLease()
    {
        await using var renderer = CreateRenderer(out var services, poolSize: 1);
        await using var _ = services;

        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ValueTask<PooledHtml> busy = renderer.RenderToBufferAsync<GateFragment>(
            ParameterView.FromDictionary(new Dictionary<string, object?>
            {
                [nameof(GateFragment.Gate)] = gate.Task,
                [nameof(GateFragment.OnStarted)] = (Action)(() => started.TrySetResult()),
            }),
            CancellationToken.None);
        await started.Task.WaitAsync(TestTimeout);

        using var cts = new CancellationTokenSource(TimeSpan.FromMilliseconds(50));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () =>
            await renderer.RenderToBufferAsync<GreetingFragment>(Greeting("x", "y"), cts.Token));

        gate.SetResult();
        using (PooledHtml html = await busy.AsTask().WaitAsync(TestTimeout))
            Assert.Equal("gate-open", html.ToHtmlString());

        using PooledHtml next = await renderer.RenderToBufferAsync<GreetingFragment>(Greeting("z", "next"), CancellationToken.None)
            .AsTask().WaitAsync(TestTimeout);
        Assert.Contains("next", next.ToHtmlString(), StringComparison.Ordinal);
    }

    [Fact]
    public async Task Renderer_RecyclesAtConfiguredThreshold_AndReleasesRootComponents()
    {
        const int recycleAfter = 4;
        var probes = new List<WeakReference<RetentionProbeFragment>>();
        var services = new ServiceCollection().BuildServiceProvider();
        await using (services)
        {
            var renderer = new PooledFragmentRenderer(
                services.GetRequiredService<IServiceScopeFactory>(),
                Options.Create(new NoeWebOptions { RendererPoolSize = 1, RecycleAfterRenders = recycleAfter }));
            await using (renderer)
            {
                await RenderProbesAsync(renderer, probes, count: recycleAfter - 1);
                Assert.Equal(1, renderer.RenderersCreated);
                Assert.Equal(0, renderer.Recycles);

                ForceFullGc();
                Assert.Equal(recycleAfter - 1, CountAlive(probes)); // F01: the live renderer pins every root component

                await RenderProbesAsync(renderer, probes, count: recycleAfter + 1);
                Assert.Equal(2, renderer.Recycles);
                Assert.Equal(2, renderer.RenderersDisposed);
                Assert.Equal(2, renderer.RenderersCreated);

                ForceFullGc();
                Assert.Equal(0, CountAlive(probes)); // recycled renderers released them
            }

            Assert.True(renderer.IsDisposed);
            await Assert.ThrowsAsync<ObjectDisposedException>(async () =>
                await renderer.RenderToBufferAsync<GreetingFragment>(Greeting("a", "b"), CancellationToken.None));
        }
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static async Task RenderProbesAsync(PooledFragmentRenderer renderer, List<WeakReference<RetentionProbeFragment>> probes, int count)
    {
        for (int i = 0; i < count; i++)
        {
            var parameters = ParameterView.FromDictionary(new Dictionary<string, object?>
            {
                [nameof(RetentionProbeFragment.OnCreated)] = (Action<RetentionProbeFragment>)(c => probes.Add(new WeakReference<RetentionProbeFragment>(c))),
            });
            using PooledHtml html = await renderer.RenderToBufferAsync<RetentionProbeFragment>(parameters, CancellationToken.None);
            Assert.Equal("<span>4096</span>", html.ToHtmlString());
        }
    }

    private static void ForceFullGc()
    {
        GC.Collect(GC.MaxGeneration, GCCollectionMode.Aggressive, blocking: true, compacting: true);
        GC.WaitForPendingFinalizers();
        GC.Collect(GC.MaxGeneration, GCCollectionMode.Aggressive, blocking: true, compacting: true);
    }

    private static int CountAlive<T>(List<WeakReference<T>> refs) where T : class => refs.Count(r => r.TryGetTarget(out _));

    // ===============================================================================================================
    // NoeFragmentCache
    // ===============================================================================================================

    [Fact]
    public void FragmentCache_HitMiss_AndRevisionInvalidation()
    {
        var cache = new NoeFragmentCache(maxBytes: 1 << 20, maxEntries: 16);
        var v1 = new FragmentCacheKey("NoeMessageRow", "msg-1", 1);
        var v2 = v1 with { Revision = 2 };

        Assert.False(cache.TryGet(v1, out _));
        Assert.True(cache.Set(v1, "<p>v1</p>"u8));
        Assert.True(cache.TryGet(v1, out var hit));
        Assert.Equal("<p>v1</p>", Encoding.UTF8.GetString(hit.Span));
        Assert.False(cache.TryGet(v2, out _)); // other revision: miss

        // A newer revision replaces (invalidates) the older one.
        Assert.True(cache.Set(v2, "<p>v2</p>"u8));
        Assert.False(cache.TryGet(v1, out _));
        Assert.True(cache.TryGet(v2, out var hit2));
        Assert.Equal("<p>v2</p>", Encoding.UTF8.GetString(hit2.Span));
        Assert.Equal(2L, cache.GetCachedRevision("NoeMessageRow", "msg-1"));

        // A late render of an older revision never overwrites the newer one.
        Assert.False(cache.Set(v1, "<p>stale</p>"u8));
        Assert.True(cache.TryGet(v2, out _));

        // Returned memory is an immutable private copy that survives invalidation.
        Assert.True(cache.Invalidate("NoeMessageRow", "msg-1"));
        Assert.False(cache.TryGet(v2, out _));
        Assert.Equal("<p>v2</p>", Encoding.UTF8.GetString(hit2.Span));

        Assert.Equal(0, cache.Count);
        Assert.Equal(0, cache.CurrentBytes);
        Assert.Equal(3, cache.Hits);
        Assert.True(cache.Misses >= 4);
    }

    [Fact]
    public void FragmentCache_EvictsLeastRecentlyUsed_ByEntriesAndBytes()
    {
        var byCount = new NoeFragmentCache(maxBytes: 1 << 20, maxEntries: 2);
        var a = new FragmentCacheKey("C", "a", 1);
        var b = new FragmentCacheKey("C", "b", 1);
        var c = new FragmentCacheKey("C", "c", 1);
        byCount.Set(a, "a"u8);
        byCount.Set(b, "b"u8);
        Assert.True(byCount.TryGet(a, out _)); // a is now most recently used
        byCount.Set(c, "c"u8);
        Assert.True(byCount.TryGet(a, out _));
        Assert.False(byCount.TryGet(b, out _)); // b was the LRU entry
        Assert.True(byCount.TryGet(c, out _));
        Assert.Equal(1, byCount.Evictions);

        int entrySize = 100 + NoeFragmentCache.EntryOverheadBytes;
        var byBytes = new NoeFragmentCache(maxBytes: entrySize * 2, maxEntries: 100);
        byte[] payload = new byte[100];
        byBytes.Set(a, payload);
        byBytes.Set(b, payload);
        byBytes.Set(c, payload);
        Assert.Equal(2, byBytes.Count);
        Assert.Equal(entrySize * 2, byBytes.CurrentBytes);
        Assert.False(byBytes.TryGet(a, out _));

        // A single fragment larger than the whole cache is not cached.
        Assert.False(byBytes.Set(new FragmentCacheKey("C", "huge", 1), new byte[entrySize * 3]));
        Assert.Equal(2, byBytes.Count);
    }

    [Fact]
    public async Task FragmentCache_GetOrRender_RendersOncePerRevision()
    {
        await using var renderer = CreateRenderer(out var services);
        await using var _ = services;
        var cache = new NoeFragmentCache(Options.Create(new NoeWebOptions()));
        var counter = new StrongBox<int>();

        ParameterView Params(long rev) => ParameterView.FromDictionary(new Dictionary<string, object?>
        {
            [nameof(CountingFragment.Counter)] = counter,
            [nameof(CountingFragment.Revision)] = rev,
        });

        var key1 = FragmentCacheKey.For<CountingFragment>("thread-7", 1);
        ReadOnlyMemory<byte> first = await cache.GetOrRenderAsync<CountingFragment>(renderer, key1, Params(1), CancellationToken.None);
        ReadOnlyMemory<byte> second = await cache.GetOrRenderAsync<CountingFragment>(renderer, key1, Params(1), CancellationToken.None);
        Assert.Equal(1, counter.Value);
        Assert.Equal("<p>rev=1 render=1</p>", Encoding.UTF8.GetString(first.Span));
        Assert.True(first.Span.SequenceEqual(second.Span));

        ReadOnlyMemory<byte> third = await cache.GetOrRenderAsync<CountingFragment>(renderer, key1 with { Revision = 2 }, Params(2), CancellationToken.None);
        Assert.Equal(2, counter.Value);
        Assert.Equal("<p>rev=2 render=2</p>", Encoding.UTF8.GetString(third.Span));
    }

    // ===============================================================================================================
    // PipeDatastarStream
    // ===============================================================================================================

    private static async Task<string> ReadAllAsync(Pipe pipe)
    {
        await pipe.Writer.CompleteAsync();
        using var ms = new MemoryStream();
        while (true)
        {
            ReadResult result = await pipe.Reader.ReadAsync();
            foreach (ReadOnlyMemory<byte> segment in result.Buffer)
                ms.Write(segment.Span);
            pipe.Reader.AdvanceTo(result.Buffer.End);
            if (result.IsCompleted)
                break;
        }

        await pipe.Reader.CompleteAsync();
        return Encoding.UTF8.GetString(ms.ToArray());
    }

    [Fact]
    public async Task Stream_PatchElements_SplitsLfCrlfAndCr_WritesSelectorModeAndId()
    {
        var pipe = new Pipe();
        await using var stream = new PipeDatastarStream(pipe.Writer);

        await stream.PatchElementsAsync(
            PatchElements.FromHtml("<span>one</span>\r\n<span>two</span>\n<span>three</span>\r<span>four</span>", "#blk-t42-17", PatchMode.Append),
            eventId: 918_273,
            CancellationToken.None);
        await stream.PatchElementsAsync(
            PatchElements.FromHtml("<div id=\"blk-t42-17\" class=\"md\"><p>dóne ✓</p></div>"),
            eventId: 918_290,
            CancellationToken.None);
        await stream.PatchElementsAsync(
            PatchElements.FromHtml("<li>x</li>", "#list", PatchMode.Inner, useViewTransition: true),
            eventId: null,
            CancellationToken.None);

        string wire = await ReadAllAsync(pipe);
        Assert.Equal(
            "event: datastar-patch-elements\n" +
            "id: 918273\n" +
            "data: selector #blk-t42-17\n" +
            "data: mode append\n" +
            "data: elements <span>one</span>\n" +
            "data: elements <span>two</span>\n" +
            "data: elements <span>three</span>\n" +
            "data: elements <span>four</span>\n" +
            "\n" +
            "event: datastar-patch-elements\n" +
            "id: 918290\n" +
            "data: elements <div id=\"blk-t42-17\" class=\"md\"><p>dóne ✓</p></div>\n" +
            "\n" +
            "event: datastar-patch-elements\n" +
            "data: selector #list\n" +
            "data: mode inner\n" +
            "data: useViewTransition true\n" +
            "data: elements <li>x</li>\n" +
            "\n",
            wire);
        Assert.Equal(918_290, stream.LastEventId); // a frame without an id leaves the cursor alone
    }

    [Theory]
    [InlineData(PatchMode.Outer, null)]
    [InlineData(PatchMode.Inner, "inner")]
    [InlineData(PatchMode.Replace, "replace")]
    [InlineData(PatchMode.Prepend, "prepend")]
    [InlineData(PatchMode.Append, "append")]
    [InlineData(PatchMode.Before, "before")]
    [InlineData(PatchMode.After, "after")]
    [InlineData(PatchMode.Remove, "remove")]
    public void Formatter_WritesModeOnlyWhenNotOuter(PatchMode mode, string? expected)
    {
        string wire = Encoding.UTF8.GetString(DatastarSseFormatter.FormatPatchElements("<p/>"u8, "#x", mode));
        if (expected is null)
            Assert.DoesNotContain("data: mode", wire, StringComparison.Ordinal);
        else
            Assert.Contains($"data: mode {expected}\n", wire, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Stream_PatchSignals_OnlyIfMissing_MultilineJson_Comments_AndEventIdTracking()
    {
        var pipe = new Pipe();
        await using var stream = new PipeDatastarStream(pipe.Writer, initialEventId: 41);
        Assert.Equal(41, stream.LastEventId);

        await stream.PatchSignalsAsync("""{"_hb":1797612000000}"""u8.ToArray(), onlyIfMissing: false, eventId: null, CancellationToken.None);
        Assert.Equal(41, stream.LastEventId);
        await stream.PatchSignalsAsync("{\"a\":1,\n\"b\":2}"u8.ToArray(), onlyIfMissing: true, eventId: 42, CancellationToken.None);
        Assert.Equal(42, stream.LastEventId);
        await stream.CommentAsync("keepalive", CancellationToken.None);
        await stream.CommentAsync("two\nlines", CancellationToken.None);

        string wire = await ReadAllAsync(pipe);
        Assert.Equal(
            "event: datastar-patch-signals\n" +
            "data: signals {\"_hb\":1797612000000}\n" +
            "\n" +
            "event: datastar-patch-signals\n" +
            "id: 42\n" +
            "data: onlyIfMissing true\n" +
            "data: signals {\"a\":1,\n" +
            "data: signals \"b\":2}\n" +
            "\n" +
            ": keepalive\n" +
            "\n" +
            ": two\n" +
            ": lines\n" +
            "\n",
            wire);
    }

    [Fact]
    public async Task Stream_RendersComponents_AndFansOutPreRenderedFramesVerbatim()
    {
        await using var renderer = CreateRenderer(out var services);
        await using var _ = services;

        var pipe = new Pipe();
        await using (var stream = new PipeDatastarStream(pipe.Writer, renderer))
        {
            await stream.PatchElementsAsync<GreetingFragment>("#main", PatchMode.Inner, Greeting("g", "héllo"), eventId: 7, CancellationToken.None);
            Assert.Equal(7, stream.LastEventId);
        }

        Assert.Equal(
            "event: datastar-patch-elements\nid: 7\ndata: selector #main\ndata: mode inner\n" +
            "data: elements <div id=\"g\" class=\"greeting\">héllo</div>\n\n",
            await ReadAllAsync(pipe));

        // One shared frame, N viewers, zero re-rendering or re-formatting.
        byte[] shared = DatastarSseFormatter.FormatPatchElements("<p id=\"x\">shared</p>"u8, eventId: 99);
        for (int viewer = 0; viewer < 3; viewer++)
        {
            var viewerPipe = new Pipe();
            await using var viewerStream = new PipeDatastarStream(viewerPipe.Writer);
            await viewerStream.WriteRawFrameAsync(shared, eventId: 99, CancellationToken.None);
            Assert.Equal(99, viewerStream.LastEventId);
            Assert.Equal(Encoding.UTF8.GetString(shared), await ReadAllAsync(viewerPipe));
        }

        await using var noRenderer = new PipeDatastarStream(new Pipe().Writer);
        await Assert.ThrowsAsync<InvalidOperationException>(async () =>
            await noRenderer.PatchElementsAsync<GreetingFragment>(null, PatchMode.Outer, Greeting("a", "b"), null, CancellationToken.None));
    }

    [Fact]
    public async Task Stream_AutoFlushOff_BuffersUntilFlush()
    {
        var pipe = new Pipe();
        await using var stream = new PipeDatastarStream(pipe.Writer) { AutoFlush = false };
        await stream.CommentAsync("batched", CancellationToken.None);
        Assert.False(pipe.Reader.TryRead(out _));

        await stream.FlushAsync(CancellationToken.None);
        Assert.True(pipe.Reader.TryRead(out ReadResult result));
        Assert.Equal(": batched\n\n", Encoding.UTF8.GetString(result.Buffer.ToArray()));
        pipe.Reader.AdvanceTo(result.Buffer.End);
    }

    [Fact]
    public async Task Stream_StalledClient_FlushTimesOut()
    {
        // Back-pressure after 64 bytes and nobody reading: the flush can never complete.
        var pipe = new Pipe(new PipeOptions(pauseWriterThreshold: 64, resumeWriterThreshold: 32, useSynchronizationContext: false));
        await using var stream = new PipeDatastarStream(pipe.Writer, flushTimeout: TimeSpan.FromMilliseconds(100));

        var ex = await Assert.ThrowsAsync<SseFlushTimeoutException>(async () =>
            await stream.PatchElementsAsync(PatchElements.FromHtml(new string('x', 4096)), eventId: 1, CancellationToken.None)
                .AsTask().WaitAsync(TestTimeout));
        Assert.Equal(TimeSpan.FromMilliseconds(100), ex.Timeout);
        Assert.Equal(0, stream.LastEventId);
    }

    [Fact]
    public async Task Stream_CompletedReader_DoesNotAdvanceLastEventId()
    {
        var pipe = new Pipe();
        await pipe.Reader.CompleteAsync();
        await using var stream = new PipeDatastarStream(pipe.Writer, initialEventId: 7);

        await Assert.ThrowsAsync<OperationCanceledException>(async () =>
            await stream.PatchSignalsAsync("{}"u8.ToArray(), onlyIfMissing: false, eventId: 8, CancellationToken.None));
        Assert.Equal(7, stream.LastEventId);
    }

    [Fact]
    public async Task Stream_RejectsSelectorsWithLineBreaks()
    {
        await using var stream = new PipeDatastarStream(new Pipe().Writer);
        await Assert.ThrowsAsync<ArgumentException>(async () =>
            await stream.PatchElementsAsync(PatchElements.FromHtml("<p/>", "#a\ndata: elements <script>"), null, CancellationToken.None));
    }

    [Fact]
    public async Task Stream_SteadyStateFramesAllocateNothing()
    {
        var buffer = new ArrayBufferWriter<byte>(8192);
        await using var stream = new PipeDatastarStream(new BufferPipeWriter(buffer));
        var patch = PatchElements.FromHtml("<div id=\"msg-42\">\n  <p>Token chunk alpha beta</p>\n</div>", "#msg-42", PatchMode.Append);
        ReadOnlyMemory<byte> signals = """{"_hb":1797612000000}"""u8.ToArray();

        for (int i = 0; i < 100; i++)
        {
            buffer.ResetWrittenCount();
            await stream.PatchElementsAsync(patch, i, CancellationToken.None);
            await stream.PatchSignalsAsync(signals, false, i, CancellationToken.None);
        }

        long before = GC.GetAllocatedBytesForCurrentThread();
        for (int i = 0; i < 1_000; i++)
        {
            buffer.ResetWrittenCount();
            await stream.PatchElementsAsync(patch, 100_000 + i, CancellationToken.None);
            await stream.PatchSignalsAsync(signals, false, 200_000 + i, CancellationToken.None);
        }

        double perFrame = (GC.GetAllocatedBytesForCurrentThread() - before) / 2_000.0;
        Assert.True(perFrame <= 64, $"Expected <= 64 B/frame, got {perFrame:F1} B/frame.");
    }

    // ===============================================================================================================
    // NoeSseResponse + DatastarFragmentResult
    // ===============================================================================================================

    [Fact]
    public void SseResponse_Prepare_SetsHeaders_DisablesBuffering_AndOptsOutOfHttpsCompression()
    {
        var context = new DefaultHttpContext();
        bool disabled = false;
        HttpsCompressionMode? mode = null;
        context.Features.Set<IHttpResponseBodyFeature>(
            new SpyResponseBodyFeature(context.Features.Get<IHttpResponseBodyFeature>()!, () => disabled = true));
        context.Features.Set<IHttpsCompressionFeature>(new SpyHttpsCompressionFeature(null, m => mode = m));

        NoeSseResponse.Prepare(context);

        Assert.Equal(200, context.Response.StatusCode);
        Assert.Equal("text/event-stream", context.Response.ContentType);
        Assert.Equal("no-cache, no-transform", context.Response.Headers.CacheControl.ToString());
        Assert.Equal("no", context.Response.Headers["X-Accel-Buffering"].ToString());
        Assert.False(context.Response.Headers.ContainsKey("Connection"));
        Assert.True(disabled);
        Assert.Equal(HttpsCompressionMode.DoNotCompress, mode);
    }

    [Fact]
    public async Task FragmentResult_StreamsQueuedPatchesAndCompletes()
    {
        await using var host = await SseTestHost.StartAsync(endpoints: app =>
        {
            app.MapGet("/frag/test", () => DatastarFragmentResult.Create()
                .PatchComponent<GreetingFragment>(Greeting("main-inner", "fragmént"), "#main", PatchMode.Inner)
                .PatchElements("<li id=\"n1\">a\nb</li>")
                .Remove("#toast-1")
                .PatchSignals("""{"_title":"Frag"}""", onlyIfMissing: true));
        });

        using HttpResponseMessage response = await host.Client.GetAsync("/frag/test");
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("text/event-stream", response.Content.Headers.ContentType?.MediaType);
        Assert.True(response.Headers.CacheControl?.NoCache);
        Assert.True(response.Headers.CacheControl?.NoTransform);
        Assert.Empty(response.Content.Headers.ContentEncoding);

        Assert.Equal(
            "event: datastar-patch-elements\ndata: selector #main\ndata: mode inner\n" +
            "data: elements <div id=\"main-inner\" class=\"greeting\">fragmént</div>\n\n" +
            "event: datastar-patch-elements\ndata: elements <li id=\"n1\">a\ndata: elements b</li>\n\n" +
            "event: datastar-patch-elements\ndata: selector #toast-1\ndata: mode remove\n\n" +
            "event: datastar-patch-signals\ndata: onlyIfMissing true\ndata: signals {\"_title\":\"Frag\"}\n\n",
            await response.Content.ReadAsStringAsync());
    }

    // ===============================================================================================================
    // NoeShell.razor
    // ===============================================================================================================

    private static async Task<string> RenderShellAsync(Dictionary<string, object?> parameters)
    {
        await using var renderer = CreateRenderer(out var services, poolSize: 1);
        await using var _ = services;
        return await renderer.RenderToStringAsync<NoeShell>(ParameterView.FromDictionary(parameters), CancellationToken.None);
    }

    private static string Attr(string html, string elementId, string attribute)
    {
        Match element = Regex.Match(html, $"<[a-z]+ id=\"{Regex.Escape(elementId)}\"[^>]*>", RegexOptions.CultureInvariant);
        Assert.True(element.Success, $"#{elementId} not found in:\n{html}");
        Match value = Regex.Match(element.Value, $"\\s{Regex.Escape(attribute)}=\"([^\"]*)\"", RegexOptions.CultureInvariant);
        Assert.True(value.Success, $"{attribute} not found on #{elementId}: {element.Value}");
        return WebUtility.HtmlDecode(value.Groups[1].Value);
    }

    [Fact]
    public async Task Shell_RendersStaticDocument_WithIdenticalSseUrls_NavSink_AndSlots()
    {
        string html = await RenderShellAsync(new()
        {
            [nameof(NoeShell.Cid)] = "tab-42",
            [nameof(NoeShell.Rev)] = 918_273L,
            [nameof(NoeShell.WorkspaceSlug)] = "acme",
            [nameof(NoeShell.SidebarContent)] = (RenderFragment)(b => b.AddMarkupContent(0, "<nav class=\"noe-rail\">rail</nav>")),
            [nameof(NoeShell.BodyContent)] = (RenderFragment)(b => b.AddMarkupContent(0, "<p>body</p>")),
            [nameof(NoeShell.PaneContent)] = (RenderFragment)(b => b.AddMarkupContent(0, "<p>pane</p>")),
            [nameof(NoeShell.ComposerContent)] = (RenderFragment)(b => b.AddMarkupContent(0, "<noe-composer id=\"composer\" data-ignore-morph></noe-composer>")),
            [nameof(NoeShell.OverlayContent)] = (RenderFragment)(b => b.AddMarkupContent(0, "<dialog id=\"palette\"></dialog>")),
        });

        Assert.StartsWith("<!DOCTYPE html>", html, StringComparison.Ordinal);
        Assert.Contains("<html lang=\"en\" data-theme=\"oled\">", html, StringComparison.Ordinal);
        Assert.Contains("<meta name=\"theme-color\" content=\"#000000\" />", html, StringComparison.Ordinal);
        Assert.Contains("viewport-fit=cover", html, StringComparison.Ordinal);
        Assert.Contains("href=\"/css/tokens.css\"", html, StringComparison.Ordinal);
        Assert.Contains("href=\"/css/noe.css\"", html, StringComparison.Ordinal);
        Assert.Contains("href=\"/manifest.webmanifest\"", html, StringComparison.Ordinal);
        Assert.Contains("<script type=\"module\" src=\"/js/datastar-1.0.5.js\"></script>", html, StringComparison.Ordinal);
        Assert.Contains("<script type=\"module\" src=\"/js/noe.js\"></script>", html, StringComparison.Ordinal);

        // Pure static SSR: no Blazor client runtime of any kind.
        Assert.DoesNotContain("blazor.web.js", html, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("blazor.server.js", html, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("_framework", html, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("<!--Blazor", html, StringComparison.Ordinal);

        // F01 fix: data-init and the reconnect listener use the exact same URL string.
        string init = Attr(html, "noe-sse", "data-init");
        string reconnect = Attr(html, "noe-sse", "data-on:noe-reconnect__window");
        Assert.Equal("@get('/sse/app?cid=tab-42&rev=918273')", init);
        Assert.Equal(init, reconnect);
        Assert.Equal("tab-42", Attr(html, "noe-sse", "data-cid"));
        Assert.Equal("918273", Attr(html, "noe-sse", "data-rev"));

        // noe-nav sink on its own element (never mistaken for the SSE stream by the watchdog).
        Assert.Equal("@get(evt.detail.frag)", Attr(html, "noe-nav", "data-on:noe-nav__window"));
        Assert.DoesNotContain("noe-nav__window", Regex.Match(html, "<div id=\"noe-sse\"[^>]*>").Value, StringComparison.Ordinal);
        string[] effects = [.. Regex.Matches(html, "data-effect=\"([^\"]*)\"").Select(m => WebUtility.HtmlDecode(m.Groups[1].Value))];
        Assert.Contains("$_hb; window.noeBeat && window.noeBeat()", effects);
        Assert.Contains(effects, e => e.StartsWith("$_resync && ", StringComparison.Ordinal));

        string signals = WebUtility.HtmlDecode(Regex.Match(html, "<body data-signals=\"([^\"]*)\"").Groups[1].Value);
        Assert.Equal("{\"_hb\":0,\"_theme\":\"oled\",\"_conn\":\"live\",\"_resync\":false}", signals);
        Assert.Contains("data-workspace=\"acme\"", html, StringComparison.Ordinal);

        Assert.Contains("class=\"noe-connection-bar\"", html, StringComparison.Ordinal);
        Assert.Matches("<div class=\"noe-shell\"><nav class=\"noe-rail\">rail</nav>\\s*<main id=\"main\" class=\"noe-main\" tabindex=\"-1\"><p>body</p></main>", html);
        Assert.Contains("<aside id=\"pane\" popover=\"manual\" aria-label=\"Side pane\"><p>pane</p></aside>", html, StringComparison.Ordinal);
        Assert.Contains("<noe-composer id=\"composer\" data-ignore-morph></noe-composer>", html, StringComparison.Ordinal);
        Assert.Contains("<dialog id=\"palette\"></dialog>", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Shell_LightTheme_InvalidCid_AndCustomAssets()
    {
        string html = await RenderShellAsync(new()
        {
            [nameof(NoeShell.Theme)] = "light",
            [nameof(NoeShell.Cid)] = "bad cid'); alert(1); ('",
            [nameof(NoeShell.AssetResolver)] = (Func<string, string>)(p => "/static/" + p),
        });

        Assert.Contains("data-theme=\"light\"", html, StringComparison.Ordinal);
        Assert.Contains("content=\"#ffffff\"", html, StringComparison.Ordinal);
        Assert.Contains("href=\"/static/css/noe.css\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("alert", html, StringComparison.Ordinal);
        Assert.DoesNotContain("data-workspace", html, StringComparison.Ordinal);

        string cid = Attr(html, "noe-sse", "data-cid");
        Assert.True(NoeConnectionIds.IsValid(cid));
        // No known stream position: the URL carries no rev (rev=0 would replay the whole stream).
        Assert.Equal($"@get('/sse/app?cid={cid}')", Attr(html, "noe-sse", "data-init"));
        Assert.DoesNotContain("data-rev=", html, StringComparison.Ordinal);
        Assert.Equal(Attr(html, "noe-sse", "data-init"), Attr(html, "noe-sse", "data-on:noe-reconnect__window"));
        Assert.Contains("<main id=\"main\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("class=\"noe-shell\"", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Shell_RendersThroughRazorComponentResult_WithoutInteractiveScripts()
    {
        await using var host = await SseTestHost.StartAsync(endpoints: app =>
            app.MapGet("/", () => new RazorComponentResult<NoeShell>(new { Cid = "page-tab", Rev = 5L })));

        string html = await host.Client.GetStringAsync("/");
        Assert.StartsWith("<!DOCTYPE html>", html, StringComparison.Ordinal);
        Assert.Contains("@get(&#x27;/sse/app?cid=page-tab&amp;rev=5&#x27;)", html, StringComparison.Ordinal);
        Assert.Contains("/css/noe.css", html, StringComparison.Ordinal);
        Assert.Contains("Reconnecting…</div>", html, StringComparison.Ordinal); // AddNoeWebCore's UTF-8 encoder applies to pages too
        Assert.DoesNotContain("blazor.web.js", html, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("blazor.server.js", html, StringComparison.OrdinalIgnoreCase);
    }
}
