using System.Buffers;
using System.Buffers.Text;
using System.Diagnostics;
using System.IO.Pipelines;
using System.Net;
using System.Reflection;
using System.Text;
using System.Threading.Channels;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Endpoints;
using Microsoft.AspNetCore.Components.Rendering;
using Microsoft.AspNetCore.Components.Web;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Http.HttpResults;
using Microsoft.AspNetCore.ResponseCompression;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit.Abstractions;

namespace Noe.Web.Tests.Spikes;

public sealed class F01HtmlRendererSpikeTests(ITestOutputHelper output)
{
    private const int WarmupRenders = 100;
    private const int MeasuredRenders = 1_000;
    private const int RecycleThreshold = 512;

    // -------------------------------------------------------------------------
    // 1. HtmlRenderer on .NET 11.0.100: ParameterView, StringWriter, ArrayBufferWriter<byte>,
    //    allocations (B/render) & latency (us/render) over 1,000 renders
    // -------------------------------------------------------------------------

    [Fact]
    public async Task F01_HtmlRenderer_RendersProgrammaticComponent_WithParameterViewAndEmpty()
    {
        await using var sp = new ServiceCollection().BuildServiceProvider();
        await using var renderer = new HtmlRenderer(sp, NullLoggerFactory.Instance);

        var sb = new StringBuilder(512);
        await using var sw = new StringWriter(sb);

        var emptyHtml = await renderer.Dispatcher.InvokeAsync(async () =>
        {
            var root = await renderer.RenderComponentAsync<SpikeEmptyComponent>(ParameterView.Empty);
            sb.Clear();
            root.WriteHtmlTo(sw);
            return sb.ToString();
        });

        Assert.Equal("""<div id="empty-probe" data-kind="static">empty</div>""", emptyHtml);

        var dict = new Dictionary<string, object?>
        {
            [nameof(SpikeMessageCardComponent.MessageId)] = "msg-42",
            [nameof(SpikeMessageCardComponent.Author)] = "Coding",
            [nameof(SpikeMessageCardComponent.Body)] = "Merged PR #128 <ok> & verified",
            [nameof(SpikeMessageCardComponent.Sequence)] = 918_273L,
        };

        var paramHtml = await renderer.Dispatcher.InvokeAsync(async () =>
        {
            var root = await renderer.RenderComponentAsync<SpikeMessageCardComponent>(
                ParameterView.FromDictionary(dict));
            sb.Clear();
            root.WriteHtmlTo(sw);
            return sb.ToString();
        });

        Assert.Contains("""id="msg-42" """, paramHtml.Replace(">", " >", StringComparison.Ordinal));
        Assert.Contains("""data-seq="918273" """, paramHtml.Replace(">", " >", StringComparison.Ordinal));
        Assert.Contains("Merged PR #128 &lt;ok&gt; &amp; verified", paramHtml);
    }

    [Fact]
    public async Task F01_HtmlRenderer_MeasuresAllocationsAndLatency_Over1000Renders_StringWriterVsUtf8Buffer()
    {
        // Measure pooled StringWriter path (with recycling every 512 renders)
        var swStats = await MeasureRenderLoopAsync(useUtf8Buffer: false, useEmptyParameters: false);
        // Measure direct ArrayBufferWriter<byte> UTF-8 TextWriter path (with recycling every 512 renders)
        var utf8Stats = await MeasureRenderLoopAsync(useUtf8Buffer: true, useEmptyParameters: false);
        // Measure ParameterView.Empty baseline into ArrayBufferWriter<byte>
        var emptyStats = await MeasureRenderLoopAsync(useUtf8Buffer: true, useEmptyParameters: true);

        output.WriteLine(
            $"StringWriter (Parameterized, N={MeasuredRenders}): " +
            $"mean={swStats.MeanUs:F2} us, p50={swStats.P50Us:F2} us, p95={swStats.P95Us:F2} us, p99={swStats.P99Us:F2} us, " +
            $"threadAlloc={swStats.ThreadBytesPerRender:F0} B/render, totalAlloc={swStats.TotalBytesPerRender:F0} B/render, sampleLen={swStats.SampleByteLength} B");
        output.WriteLine(
            $"Utf8ArrayBufferWriter (Parameterized, N={MeasuredRenders}): " +
            $"mean={utf8Stats.MeanUs:F2} us, p50={utf8Stats.P50Us:F2} us, p95={utf8Stats.P95Us:F2} us, p99={utf8Stats.P99Us:F2} us, " +
            $"threadAlloc={utf8Stats.ThreadBytesPerRender:F0} B/render, totalAlloc={utf8Stats.TotalBytesPerRender:F0} B/render, sampleLen={utf8Stats.SampleByteLength} B");
        output.WriteLine(
            $"Utf8ArrayBufferWriter (ParameterView.Empty, N={MeasuredRenders}): " +
            $"mean={emptyStats.MeanUs:F2} us, p50={emptyStats.P50Us:F2} us, p95={emptyStats.P95Us:F2} us, p99={emptyStats.P99Us:F2} us, " +
            $"threadAlloc={emptyStats.ThreadBytesPerRender:F0} B/render, totalAlloc={emptyStats.TotalBytesPerRender:F0} B/render, sampleLen={emptyStats.SampleByteLength} B");

        Assert.True(swStats.MeanUs > 0);
        Assert.True(utf8Stats.MeanUs > 0);
        Assert.True(utf8Stats.SampleByteLength > 0);
        Assert.True(emptyStats.SampleByteLength > 0);
    }

    private static async Task<RenderBenchmarkStats> MeasureRenderLoopAsync(bool useUtf8Buffer, bool useEmptyParameters)
    {
        await using var sp = new ServiceCollection().BuildServiceProvider();
        var renderer = new HtmlRenderer(sp, NullLoggerFactory.Instance);
        var renderCount = 0;

        var sb = new StringBuilder(1024);
        await using var sw = new StringWriter(sb);
        var byteBuffer = new ArrayBufferWriter<byte>(1024);
        await using var utf8Writer = new Utf8BufferTextWriter(byteBuffer);

        var paramDict = new Dictionary<string, object?>(4)
        {
            [nameof(SpikeMessageCardComponent.MessageId)] = "msg-0",
            [nameof(SpikeMessageCardComponent.Author)] = "Coding",
            [nameof(SpikeMessageCardComponent.Body)] = "Implementing pooled HtmlRenderer and Datastar SSE emitter.",
            [nameof(SpikeMessageCardComponent.Sequence)] = 0L,
        };

        async Task<int> RenderOnceAsync(int i)
        {
            if (renderCount >= RecycleThreshold)
            {
                await renderer.DisposeAsync();
                renderer = new HtmlRenderer(sp, NullLoggerFactory.Instance);
                renderCount = 0;
            }

            paramDict[nameof(SpikeMessageCardComponent.MessageId)] = "msg-42";
            paramDict[nameof(SpikeMessageCardComponent.Sequence)] = (long)i;

            int bytesWritten;
            if (useUtf8Buffer)
            {
                byteBuffer.Clear();
                bytesWritten = await renderer.Dispatcher.InvokeAsync(async () =>
                {
                    var root = useEmptyParameters
                        ? await renderer.RenderComponentAsync<SpikeEmptyComponent>(ParameterView.Empty)
                        : await renderer.RenderComponentAsync<SpikeMessageCardComponent>(ParameterView.FromDictionary(paramDict));
                    root.WriteHtmlTo(utf8Writer);
                    utf8Writer.Flush();
                    return byteBuffer.WrittenCount;
                });
            }
            else
            {
                sb.Clear();
                bytesWritten = await renderer.Dispatcher.InvokeAsync(async () =>
                {
                    var root = useEmptyParameters
                        ? await renderer.RenderComponentAsync<SpikeEmptyComponent>(ParameterView.Empty)
                        : await renderer.RenderComponentAsync<SpikeMessageCardComponent>(ParameterView.FromDictionary(paramDict));
                    root.WriteHtmlTo(sw);
                    return Encoding.UTF8.GetByteCount(sb.ToString());
                });
            }

            renderCount++;
            return bytesWritten;
        }

        try
        {
            for (var i = 0; i < WarmupRenders; i++)
            {
                await RenderOnceAsync(i);
            }

            // Reset to fresh renderer right before measured run so recycle count is deterministic
            await renderer.DisposeAsync();
            renderer = new HtmlRenderer(sp, NullLoggerFactory.Instance);
            renderCount = 0;

            var latenciesUs = new double[MeasuredRenders];
            var sampleLen = 0;

            var totalAllocBefore = GC.GetTotalAllocatedBytes(precise: true);
            var threadAllocBefore = GC.GetAllocatedBytesForCurrentThread();

            for (var i = 0; i < MeasuredRenders; i++)
            {
                var t0 = Stopwatch.GetTimestamp();
                sampleLen = await RenderOnceAsync(i);
                var elapsed = Stopwatch.GetElapsedTime(t0);
                latenciesUs[i] = elapsed.TotalMicroseconds;
            }

            var threadAllocAfter = GC.GetAllocatedBytesForCurrentThread();
            var totalAllocAfter = GC.GetTotalAllocatedBytes(precise: true);

            Array.Sort(latenciesUs);
            var meanUs = latenciesUs.Average();
            var p50Us = latenciesUs[(int)(MeasuredRenders * 0.50)];
            var p95Us = latenciesUs[(int)(MeasuredRenders * 0.95)];
            var p99Us = latenciesUs[(int)(MeasuredRenders * 0.99)];

            return new RenderBenchmarkStats(
                meanUs,
                p50Us,
                p95Us,
                p99Us,
                (double)(threadAllocAfter - threadAllocBefore) / MeasuredRenders,
                (double)(totalAllocAfter - totalAllocBefore) / MeasuredRenders,
                sampleLen);
        }
        finally
        {
            await renderer.DisposeAsync();
        }
    }

    // -------------------------------------------------------------------------
    // 1b. Root Component Retention Proof: HtmlRenderer WITHOUT vs WITH recycling
    // -------------------------------------------------------------------------

    [Fact]
    public async Task F01_HtmlRenderer_RetainsRootComponentsUntilDisposed_AndRecyclingCapsRetention()
    {
        const int totalRenders = 1_024;
        const int payloadBytes = 4_096;

        // Case A: Single HtmlRenderer NOT recycled across 1,024 renders
        var noRecycleRefs = new List<WeakReference<SpikeRetentionProbeComponent>>(totalRenders);
        long heapBeforeNoRecycle;
        long heapDuringNoRecycle;
        int aliveBeforeDispose;
        int aliveAfterDispose;
        long heapAfterDispose;

        await using (var sp = new ServiceCollection().BuildServiceProvider())
        {
            ForceFullGc();
            heapBeforeNoRecycle = GC.GetTotalMemory(forceFullCollection: true);

            var renderer = new HtmlRenderer(sp, NullLoggerFactory.Instance);
            var sb = new StringBuilder(256);
            await using var sw = new StringWriter(sb);

            await RenderProbesAsync(renderer, sw, sb, totalRenders, payloadBytes, noRecycleRefs);

            ForceFullGc();
            aliveBeforeDispose = CountAlive(noRecycleRefs);
            heapDuringNoRecycle = GC.GetTotalMemory(forceFullCollection: true);

            await renderer.DisposeAsync();
            renderer = null;

            ForceFullGc();
            aliveAfterDispose = CountAlive(noRecycleRefs);
            heapAfterDispose = GC.GetTotalMemory(forceFullCollection: true);
        }

        // Case B: Pooled/recycled HtmlRenderer recycled every 512 renders across 1,024 renders
        var recycledRefs = new List<WeakReference<SpikeRetentionProbeComponent>>(totalRenders);
        int aliveWithRecycling;
        int aliveAfterPoolDispose;
        long heapWithRecycling;
        long heapBeforeRecycled;

        await using (var sp = new ServiceCollection().BuildServiceProvider())
        {
            ForceFullGc();
            heapBeforeRecycled = GC.GetTotalMemory(forceFullCollection: true);

            await using var pool = new SpikePooledHtmlRenderer(sp, poolSize: 1, recycleAfter: RecycleThreshold);
            var sb = new StringBuilder(256);
            await using var sw = new StringWriter(sb);

            for (var i = 0; i < totalRenders; i++)
            {
                sb.Clear();
                var dict = new Dictionary<string, object?>
                {
                    [nameof(SpikeRetentionProbeComponent.PayloadSize)] = payloadBytes,
                    [nameof(SpikeRetentionProbeComponent.OnCreated)] = (Action<SpikeRetentionProbeComponent>)(c => recycledRefs.Add(new WeakReference<SpikeRetentionProbeComponent>(c))),
                };
                await pool.RenderAsync<SpikeRetentionProbeComponent>(sw, ParameterView.FromDictionary(dict), CancellationToken.None);
            }

            ForceFullGc();
            aliveWithRecycling = CountAlive(recycledRefs);
            heapWithRecycling = GC.GetTotalMemory(forceFullCollection: true);
        }

        ForceFullGc();
        aliveAfterPoolDispose = CountAlive(recycledRefs);

        output.WriteLine(
            $"NO RECYCLE ({totalRenders} renders x {payloadBytes} B): " +
            $"aliveBeforeDispose={aliveBeforeDispose}/{totalRenders}, aliveAfterDispose={aliveAfterDispose}/{totalRenders}, " +
            $"heapDeltaWhileOpen={(heapDuringNoRecycle - heapBeforeNoRecycle) / 1024.0:F1} KiB, " +
            $"heapDeltaAfterDispose={(heapAfterDispose - heapBeforeNoRecycle) / 1024.0:F1} KiB");
        output.WriteLine(
            $"WITH RECYCLE (every {RecycleThreshold} renders, {totalRenders} total): " +
            $"aliveAtEnd={aliveWithRecycling}/{totalRenders}, aliveAfterPoolDispose={aliveAfterPoolDispose}/{totalRenders}, " +
            $"heapDeltaAtEnd={(heapWithRecycling - heapBeforeRecycled) / 1024.0:F1} KiB");

        // Empirical proof: HtmlRenderer retains ALL root components until disposed
        Assert.Equal(totalRenders, aliveBeforeDispose);
        Assert.Equal(0, aliveAfterDispose);

        // With recycle threshold 512 on 1,024 renders, render #512 and #1,024 both trigger recycling,
        // so 0 components remain pinned after the 1,024th render (and at most 511 at peak)!
        Assert.True(aliveWithRecycling < RecycleThreshold, $"Expected < {RecycleThreshold} alive with recycling, got {aliveWithRecycling}");
        Assert.Equal(0, aliveAfterPoolDispose);
    }

    private static async Task RenderProbesAsync(
        HtmlRenderer renderer,
        StringWriter sw,
        StringBuilder sb,
        int count,
        int payloadBytes,
        List<WeakReference<SpikeRetentionProbeComponent>> refs)
    {
        for (var i = 0; i < count; i++)
        {
            sb.Clear();
            var dict = new Dictionary<string, object?>
            {
                [nameof(SpikeRetentionProbeComponent.PayloadSize)] = payloadBytes,
                [nameof(SpikeRetentionProbeComponent.OnCreated)] = (Action<SpikeRetentionProbeComponent>)(c => refs.Add(new WeakReference<SpikeRetentionProbeComponent>(c))),
            };

            await renderer.Dispatcher.InvokeAsync(async () =>
            {
                var root = await renderer.RenderComponentAsync<SpikeRetentionProbeComponent>(
                    ParameterView.FromDictionary(dict));
                root.WriteHtmlTo(sw);
            });
        }
    }

    // -------------------------------------------------------------------------
    // 2. Datastar SSE PipeWriter Emitter + Compression/Buffering/Headers + Last-Event-ID
    // -------------------------------------------------------------------------

    [Fact]
    public async Task F01_PipeDatastarStream_FormatsElementsSignalsKeepalive_MatchesDatastar105WireSpec()
    {
        var pipe = new Pipe();
        var emitter = new SpikePipeDatastarStream(pipe.Writer);

        // 1. Patch elements with selector, non-default mode (append), multiline HTML (CRLF + LF)
        await emitter.PatchElementsAsync(
            new SpikePatchElements(
                Html: "<span>line 1</span>\r\n<span>line 2</span>\n<span>line 3</span>",
                Selector: "#blk-t42-17",
                Mode: SpikePatchMode.Append),
            eventId: 918_273,
            CancellationToken.None);

        // 2. Patch elements with default mode (Outer) and no selector (morph by id)
        await emitter.PatchElementsAsync(
            new SpikePatchElements(
                Html: """<div id="blk-t42-17" class="md"><p>done</p></div>""",
                Selector: null,
                Mode: SpikePatchMode.Outer),
            eventId: 918_290,
            CancellationToken.None);

        // 3. Patch signals with event id and onlyIfMissing=true
        await emitter.PatchSignalsAsync(
            """{"_hb":1797612000000,"_swarm":{"t42":{"done":14,"running":6}}}"""u8,
            onlyIfMissing: true,
            eventId: 918_291,
            CancellationToken.None);

        // 4. Keepalive comment
        await emitter.CommentAsync("keepalive"u8, CancellationToken.None);

        await pipe.Writer.CompleteAsync();
        var wire = await ReadAllUtf8Async(pipe.Reader);

        const string expected =
            "event: datastar-patch-elements\n" +
            "id: 918273\n" +
            "data: selector #blk-t42-17\n" +
            "data: mode append\n" +
            "data: elements <span>line 1</span>\n" +
            "data: elements <span>line 2</span>\n" +
            "data: elements <span>line 3</span>\n" +
            "\n" +
            "event: datastar-patch-elements\n" +
            "id: 918290\n" +
            "data: elements <div id=\"blk-t42-17\" class=\"md\"><p>done</p></div>\n" +
            "\n" +
            "event: datastar-patch-signals\n" +
            "id: 918291\n" +
            "data: onlyIfMissing true\n" +
            "data: signals {\"_hb\":1797612000000,\"_swarm\":{\"t42\":{\"done\":14,\"running\":6}}}\n" +
            "\n" +
            ": keepalive\n" +
            "\n";

        Assert.Equal(expected, wire);
    }

    [Fact]
    public async Task F01_PipeDatastarStream_MeasuresPerFrameAllocationsAndLatency_Over1000Frames()
    {
        var htmlBytes = Encoding.UTF8.GetBytes("<div id=\"msg-42\" class=\"row\">\n  <p>Token chunk alpha beta gamma</p>\n</div>");
        var signalBytes = """{"_hb":1797612000000,"_swarm":{"t42":{"done":14,"running":6,"failed":0,"tok":183402}}}"""u8.ToArray();

        // Warmup & measure using reusable PipeWriter over ArrayBufferWriter<byte> (zero socket noise)
        var buffer = new ArrayBufferWriter<byte>(4096);
        var pipeWriter = new BufferPipeWriter(buffer);
        var emitter = new SpikePipeDatastarStream(pipeWriter);

        // Warmup
        for (var i = 0; i < WarmupRenders; i++)
        {
            buffer.Clear();
            await emitter.PatchElementsUtf8Async(htmlBytes, "#messages"u8, SpikePatchMode.Append, i, CancellationToken.None);
            buffer.Clear();
            await emitter.PatchSignalsAsync(signalBytes, onlyIfMissing: false, eventId: i, CancellationToken.None);
        }

        // Measure 1,000 PatchElementsUtf8 frames
        var elemLatencies = new double[MeasuredRenders];
        var elemAllocBefore = GC.GetAllocatedBytesForCurrentThread();
        for (var i = 0; i < MeasuredRenders; i++)
        {
            buffer.Clear();
            var t0 = Stopwatch.GetTimestamp();
            await emitter.PatchElementsUtf8Async(htmlBytes, "#messages"u8, SpikePatchMode.Append, 100_000L + i, CancellationToken.None);
            elemLatencies[i] = Stopwatch.GetElapsedTime(t0).TotalMicroseconds;
        }
        var elemAllocAfter = GC.GetAllocatedBytesForCurrentThread();

        // Measure 1,000 PatchSignals frames
        var sigLatencies = new double[MeasuredRenders];
        var sigAllocBefore = GC.GetAllocatedBytesForCurrentThread();
        for (var i = 0; i < MeasuredRenders; i++)
        {
            buffer.Clear();
            var t0 = Stopwatch.GetTimestamp();
            await emitter.PatchSignalsAsync(signalBytes, onlyIfMissing: false, eventId: 200_000L + i, CancellationToken.None);
            sigLatencies[i] = Stopwatch.GetElapsedTime(t0).TotalMicroseconds;
        }
        var sigAllocAfter = GC.GetAllocatedBytesForCurrentThread();

        Array.Sort(elemLatencies);
        Array.Sort(sigLatencies);

        var elemBPerOp = (double)(elemAllocAfter - elemAllocBefore) / MeasuredRenders;
        var sigBPerOp = (double)(sigAllocAfter - sigAllocBefore) / MeasuredRenders;

        output.WriteLine(
            $"PipeDatastarStream.PatchElementsUtf8 (N={MeasuredRenders}): " +
            $"mean={elemLatencies.Average():F3} us, p50={elemLatencies[500]:F3} us, p99={elemLatencies[990]:F3} us, alloc={elemBPerOp:F1} B/frame");
        output.WriteLine(
            $"PipeDatastarStream.PatchSignals (N={MeasuredRenders}): " +
            $"mean={sigLatencies.Average():F3} us, p50={sigLatencies[500]:F3} us, p99={sigLatencies[990]:F3} us, alloc={sigBPerOp:F1} B/frame");

        // Zero-allocation fast path when FlushAsync completes synchronously
        Assert.True(elemBPerOp <= 64, $"Expected <= 64 B/frame for PatchElementsUtf8, got {elemBPerOp:F1} B");
        Assert.True(sigBPerOp <= 64, $"Expected <= 64 B/frame for PatchSignals, got {sigBPerOp:F1} B");
    }

    [Fact]
    public async Task F01_AspNetCore11_SseEndpoint_VerifiesDisableBuffering_HttpsCompressionDoNotCompress_Headers_AndLastEventId()
    {
        var disableBufferingCalled = false;
        HttpsCompressionMode? observedCompressionMode = null;
        string? observedLastEventId = null;

        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Services.AddRazorComponents();
        builder.Services.AddResponseCompression(options =>
        {
            options.EnableForHttps = true;
            // Intentionally include text/event-stream here to prove IHttpsCompressionFeature.DoNotCompress
            // actively suppresses compression on HTTPS even as defense-in-depth; we separately assert
            // ResponseCompressionDefaults.MimeTypes excludes text/event-stream.
            options.MimeTypes = ResponseCompressionDefaults.MimeTypes.Concat(["text/event-stream"]);
        });

        await using var app = builder.Build();

        app.Use(async (ctx, next) =>
        {
            var originalBody = ctx.Features.Get<IHttpResponseBodyFeature>()!;
            var spyBody = new SpyResponseBodyFeature(originalBody, () => disableBufferingCalled = true);
            ctx.Features.Set<IHttpResponseBodyFeature>(spyBody);
            await next();
        });

        app.UseResponseCompression();

        app.MapGet("/page", () => new RazorComponentResult<SpikeFullPageComponent>(new { Title = "Noe Static SSR" }));

        // Control endpoint that does NOT opt out of HTTPS compression
        app.MapGet("/compressed-control", async (HttpContext ctx) =>
        {
            ctx.Response.Headers.ContentType = "text/event-stream";
            await ctx.Response.WriteAsync(new string('a', 1024), ctx.RequestAborted);
        });

        app.MapGet("/sse/app", async (HttpContext ctx) =>
        {
            observedLastEventId = ctx.Request.Headers["Last-Event-ID"].ToString();

            ctx.Response.Headers.ContentType = "text/event-stream";
            ctx.Response.Headers.CacheControl = "no-cache, no-transform";
            ctx.Response.Headers["X-Accel-Buffering"] = "no";

            var compressionFeature = ctx.Features.Get<IHttpsCompressionFeature>();
            Assert.NotNull(compressionFeature);
            compressionFeature.Mode = HttpsCompressionMode.DoNotCompress;
            observedCompressionMode = compressionFeature.Mode;

            ctx.Features.Get<IHttpResponseBodyFeature>()?.DisableBuffering();

            await ctx.Response.StartAsync(ctx.RequestAborted);
            var stream = new SpikePipeDatastarStream(ctx.Response.BodyWriter);
            await stream.CommentAsync("keepalive"u8, ctx.RequestAborted);
            await stream.PatchSignalsAsync("""{"_hb":1}"""u8, onlyIfMissing: false, eventId: 42, ctx.RequestAborted);
        });

        await app.StartAsync();
        using var client = app.GetTestClient();

        // Verify default ResponseCompressionDefaults.MimeTypes does not contain text/event-stream
        Assert.DoesNotContain("text/event-stream", ResponseCompressionDefaults.MimeTypes, StringComparer.OrdinalIgnoreCase);

        // 1. Verify full-page RazorComponentResult with ONLY AddRazorComponents() (no interactive scripts)
        var pageResp = await client.GetAsync("https://localhost/page");
        Assert.Equal(HttpStatusCode.OK, pageResp.StatusCode);
        var pageHtml = await pageResp.Content.ReadAsStringAsync();
        Assert.Contains("<title>Noe Static SSR</title>", pageHtml);
        Assert.DoesNotContain("blazor.web.js", pageHtml, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("blazor.server.js", pageHtml, StringComparison.OrdinalIgnoreCase);

        // 2. Control check: HTTPS response without DoNotCompress IS compressed when MIME matches
        using var controlReq = new HttpRequestMessage(HttpMethod.Get, "https://localhost/compressed-control");
        controlReq.Headers.TryAddWithoutValidation("Accept-Encoding", "gzip");
        var controlResp = await client.SendAsync(controlReq);
        Assert.Contains("gzip", controlResp.Content.Headers.ContentEncoding, StringComparer.OrdinalIgnoreCase);

        // 3. Verify SSE endpoint over HTTPS with Accept-Encoding: gzip, br and Last-Event-ID header
        using var sseReq = new HttpRequestMessage(HttpMethod.Get, "https://localhost/sse/app?cid=tab-1");
        sseReq.Headers.TryAddWithoutValidation("Accept-Encoding", "gzip, br");
        sseReq.Headers.TryAddWithoutValidation("Last-Event-ID", "41");
        sseReq.Headers.TryAddWithoutValidation("Datastar-Request", "true");

        var sseResp = await client.SendAsync(sseReq);
        Assert.Equal(HttpStatusCode.OK, sseResp.StatusCode);
        Assert.Equal("text/event-stream", sseResp.Content.Headers.ContentType?.MediaType);
        Assert.NotNull(sseResp.Headers.CacheControl);
        Assert.True(sseResp.Headers.CacheControl!.NoCache);
        Assert.True(sseResp.Headers.CacheControl.NoTransform);
        Assert.Equal("no", sseResp.Headers.GetValues("X-Accel-Buffering").Single());
        Assert.Empty(sseResp.Content.Headers.ContentEncoding);

        var sseBody = await sseResp.Content.ReadAsStringAsync();
        Assert.Contains(": keepalive\n\n", sseBody);
        Assert.Contains("event: datastar-patch-signals\nid: 42\ndata: signals {\"_hb\":1}\n\n", sseBody);

        Assert.True(disableBufferingCalled);
        Assert.Equal(HttpsCompressionMode.DoNotCompress, observedCompressionMode);
        Assert.Equal("41", observedLastEventId);
    }

    // -------------------------------------------------------------------------
    // 3. .NET 11 CacheView Discovery & Behavioral Verification
    //    (in Microsoft.AspNetCore.Components.Web vs Endpoints,
    //     and inside RazorComponentResult vs standalone HtmlRenderer)
    // -------------------------------------------------------------------------

    [Fact]
    public async Task F01_DotNet11_CacheView_ApiDiscovery_AndBehaviorInRazorComponentResultVsHtmlRenderer()
    {
        // 3a. Reflection check: NOT in Microsoft.AspNetCore.Components.Web; IS in Microsoft.AspNetCore.Components (assembly Microsoft.AspNetCore.Components.Endpoints)
        var webAsm = typeof(HtmlRenderer).Assembly;
        var endpointsAsm = typeof(RazorComponentResult).Assembly;
        var coreComponentsAsm = typeof(ComponentBase).Assembly;

        var cacheViewInWeb = webAsm.GetType("Microsoft.AspNetCore.Components.Web.CacheView");
        var cacheViewType = typeof(CacheView);

        Assert.Null(cacheViewInWeb);
        Assert.Equal("Microsoft.AspNetCore.Components.CacheView", cacheViewType.FullName);
        Assert.Same(endpointsAsm, cacheViewType.Assembly);

        var paramProps = cacheViewType
            .GetProperties(BindingFlags.Public | BindingFlags.Instance)
            .Where(p => p.GetCustomAttribute<ParameterAttribute>() is not null)
            .Select(p => $"{p.Name}:{p.PropertyType.Name}")
            .OrderBy(s => s, StringComparer.Ordinal)
            .ToArray();

        var serviceOptionProps = typeof(RazorComponentsServiceOptions)
            .GetProperties(BindingFlags.Public | BindingFlags.Instance)
            .Where(p => p.Name.Contains("CacheView", StringComparison.Ordinal))
            .Select(p => $"{p.Name}:{p.PropertyType.Name}")
            .OrderBy(s => s, StringComparer.Ordinal)
            .ToArray();

        var companionTypes = coreComponentsAsm.GetExportedTypes()
            .Where(t => t.Name.StartsWith("Cache", StringComparison.Ordinal))
            .Select(t => t.FullName!)
            .OrderBy(s => s, StringComparer.Ordinal)
            .ToArray();

        output.WriteLine($"CacheView assembly: {cacheViewType.Assembly.GetName().Name}");
        output.WriteLine($"CacheView parameters ({paramProps.Length}): {string.Join(", ", paramProps)}");
        output.WriteLine($"RazorComponentsServiceOptions: {string.Join(", ", serviceOptionProps)}");
        output.WriteLine($"Companion Cache* types in {coreComponentsAsm.GetName().Name}: {string.Join(", ", companionTypes)}");

        Assert.Contains("ChildContent:RenderFragment", paramProps);
        Assert.Contains("CacheKey:String", paramProps);
        Assert.Contains("VaryBy:String", paramProps);
        Assert.Contains("ExpiresAfter:Nullable`1", paramProps);
        Assert.Contains("CacheViewSizeLimit:Int64", serviceOptionProps);

        // 3b. Behavioral check inside RazorComponentResult<T> (endpoint SSR pipeline with AddRazorComponents())
        var endpointCounter = new SpikeRenderCounter();
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Services.AddRazorComponents();
        builder.Services.AddSingleton(endpointCounter);

        await using var app = builder.Build();
        app.MapGet("/cached/{rev}", (string rev) =>
            new RazorComponentResult<SpikeCacheViewHostComponent>(new { Revision = rev }));
        await app.StartAsync();

        using var client = app.GetTestClient();
        var r1 = await client.GetStringAsync("/cached/v1");
        var r2 = await client.GetStringAsync("/cached/v1");
        var r3 = await client.GetStringAsync("/cached/v2");

        output.WriteLine($"CacheView via RazorComponentResult: r1='{r1}', r2='{r2}', r3='{r3}', renderCount={endpointCounter.Count}");
        Assert.Equal(r1, r2);
        Assert.Equal(2, endpointCounter.Count); // 1 render for v1 (cached on r2), 1 render for v2
        Assert.Contains("rev=v1#1", r1);
        Assert.Contains("rev=v1#1", r2);
        Assert.Contains("rev=v2#2", r3);

        // 3c. Behavioral check inside standalone HtmlRenderer (using the same WebApplication DI container with AddRazorComponents())
        var standaloneCounter = new SpikeRenderCounter();
        var standaloneBuilder = WebApplication.CreateBuilder();
        standaloneBuilder.Services.AddRazorComponents();
        standaloneBuilder.Services.AddSingleton(standaloneCounter);
        await using var standaloneApp = standaloneBuilder.Build();
        await using var scope = standaloneApp.Services.CreateAsyncScope();
        await using var htmlRenderer = new HtmlRenderer(scope.ServiceProvider, NullLoggerFactory.Instance);

        string standaloneHtml1;
        string standaloneHtml2;
        Exception? standaloneException = null;

        try
        {
            standaloneHtml1 = await htmlRenderer.Dispatcher.InvokeAsync(async () =>
            {
                var root = await htmlRenderer.RenderComponentAsync<SpikeCacheViewHostComponent>(
                    ParameterView.FromDictionary(new Dictionary<string, object?> { ["Revision"] = "v1" }));
                return root.ToHtmlString();
            });
            standaloneHtml2 = await htmlRenderer.Dispatcher.InvokeAsync(async () =>
            {
                var root = await htmlRenderer.RenderComponentAsync<SpikeCacheViewHostComponent>(
                    ParameterView.FromDictionary(new Dictionary<string, object?> { ["Revision"] = "v1" }));
                return root.ToHtmlString();
            });
        }
        catch (Exception ex)
        {
            standaloneException = ex;
            standaloneHtml1 = string.Empty;
            standaloneHtml2 = string.Empty;
        }

        output.WriteLine(
            $"CacheView via standalone HtmlRenderer (with AddRazorComponents DI): exception={standaloneException?.GetType().Name ?? "none"} ({standaloneException?.Message}), " +
            $"h1='{standaloneHtml1}', h2='{standaloneHtml2}', renderCount={standaloneCounter.Count}");

        // Verified .NET 11 behavior: standalone HtmlRenderer has no EndpointHtmlRenderer CacheView pipeline,
        // so CacheView does NOT throw, but silently renders child content fresh on every call (uncached).
        Assert.Null(standaloneException);
        Assert.Equal("<div>rev=v1#1</div>", standaloneHtml1);
        Assert.Equal("<div>rev=v1#2</div>", standaloneHtml2);
        Assert.Equal(2, standaloneCounter.Count);
    }

    [Fact]
    public async Task F01_PooledHtmlRenderer_HandlesConcurrentRenders_WithBoundedRecycling()
    {
        await using var sp = new ServiceCollection().BuildServiceProvider();
        await using var pool = new SpikePooledHtmlRenderer(sp, poolSize: 4, recycleAfter: 64);

        const int totalConcurrent = 256;
        var tasks = Enumerable.Range(0, totalConcurrent).Select(async i =>
        {
            var sb = new StringBuilder(256);
            await using var sw = new StringWriter(sb);
            var dict = new Dictionary<string, object?>
            {
                [nameof(SpikeMessageCardComponent.MessageId)] = $"msg-{i}",
                [nameof(SpikeMessageCardComponent.Author)] = "QA",
                [nameof(SpikeMessageCardComponent.Body)] = $"Concurrent render #{i}",
                [nameof(SpikeMessageCardComponent.Sequence)] = (long)i,
            };

            await pool.RenderAsync<SpikeMessageCardComponent>(sw, ParameterView.FromDictionary(dict), CancellationToken.None);
            var html = sb.ToString();
            Assert.Contains($"id=\"msg-{i}\"", html);
            Assert.Contains($"Concurrent render #{i}", html);
        });

        await Task.WhenAll(tasks);
    }

    // -------------------------------------------------------------------------
    // Helpers & Spike Test Types
    // -------------------------------------------------------------------------

    private static void ForceFullGc()
    {
        GC.Collect(GC.MaxGeneration, GCCollectionMode.Aggressive, blocking: true, compacting: true);
        GC.WaitForPendingFinalizers();
        GC.Collect(GC.MaxGeneration, GCCollectionMode.Aggressive, blocking: true, compacting: true);
    }

    private static int CountAlive<T>(List<WeakReference<T>> refs) where T : class
    {
        var alive = 0;
        foreach (var wr in refs)
        {
            if (wr.TryGetTarget(out _))
            {
                alive++;
            }
        }
        return alive;
    }

    private static async Task<string> ReadAllUtf8Async(PipeReader reader)
    {
        using var ms = new MemoryStream();
        while (true)
        {
            var result = await reader.ReadAsync();
            foreach (var segment in result.Buffer)
            {
                ms.Write(segment.Span);
            }
            reader.AdvanceTo(result.Buffer.End);
            if (result.IsCompleted)
            {
                break;
            }
        }
        await reader.CompleteAsync();
        return Encoding.UTF8.GetString(ms.ToArray());
    }

    private readonly record struct RenderBenchmarkStats(
        double MeanUs,
        double P50Us,
        double P95Us,
        double P99Us,
        double ThreadBytesPerRender,
        double TotalBytesPerRender,
        int SampleByteLength);

    private sealed class SpikeEmptyComponent : ComponentBase
    {
        protected override void BuildRenderTree(RenderTreeBuilder builder)
        {
            builder.OpenElement(0, "div");
            builder.AddAttribute(1, "id", "empty-probe");
            builder.AddAttribute(2, "data-kind", "static");
            builder.AddContent(3, "empty");
            builder.CloseElement();
        }
    }

    private sealed class SpikeMessageCardComponent : ComponentBase
    {
        [Parameter] public string MessageId { get; set; } = string.Empty;
        [Parameter] public string Author { get; set; } = string.Empty;
        [Parameter] public string Body { get; set; } = string.Empty;
        [Parameter] public long Sequence { get; set; }

        protected override void BuildRenderTree(RenderTreeBuilder builder)
        {
            builder.OpenElement(0, "article");
            builder.AddAttribute(1, "id", MessageId);
            builder.AddAttribute(2, "class", "noe-msg");
            builder.AddAttribute(3, "data-seq", Sequence);

            builder.OpenElement(4, "header");
            builder.AddAttribute(5, "class", "noe-msg-author");
            builder.AddContent(6, Author);
            builder.CloseElement();

            builder.OpenElement(7, "div");
            builder.AddAttribute(8, "class", "noe-msg-body");
            builder.AddContent(9, Body);
            builder.CloseElement();

            builder.CloseElement();
        }
    }

    private sealed class SpikeRetentionProbeComponent : ComponentBase
    {
        private byte[]? _retainedPayload;

        [Parameter] public int PayloadSize { get; set; }
        [Parameter] public Action<SpikeRetentionProbeComponent>? OnCreated { get; set; }

        protected override void OnInitialized()
        {
            _retainedPayload = new byte[PayloadSize];
            _retainedPayload[0] = 0x42;
            OnCreated?.Invoke(this);
        }

        protected override void BuildRenderTree(RenderTreeBuilder builder)
        {
            builder.OpenElement(0, "span");
            builder.AddContent(1, _retainedPayload?.Length ?? 0);
            builder.CloseElement();
        }
    }

    private sealed class SpikeFullPageComponent : ComponentBase
    {
        [Parameter] public string Title { get; set; } = "Noe";

        protected override void BuildRenderTree(RenderTreeBuilder builder)
        {
            builder.AddMarkupContent(0, "<!DOCTYPE html>");
            builder.OpenElement(1, "html");
            builder.OpenElement(2, "head");
            builder.OpenElement(3, "title");
            builder.AddContent(4, Title);
            builder.CloseElement();
            builder.CloseElement();
            builder.OpenElement(5, "body");
            builder.OpenElement(6, "main");
            builder.AddAttribute(7, "id", "main");
            builder.AddContent(8, "Static SSR OK");
            builder.CloseElement();
            builder.CloseElement();
            builder.CloseElement();
        }
    }

    private sealed class SpikeRenderCounter
    {
        private int _count;
        public int Count => Volatile.Read(ref _count);
        public int Next() => Interlocked.Increment(ref _count);
    }

    private sealed class SpikeCacheViewHostComponent : ComponentBase
    {
        [Parameter] public string Revision { get; set; } = "v1";

        protected override void BuildRenderTree(RenderTreeBuilder builder)
        {
            builder.OpenComponent<CacheView>(0);
            builder.AddComponentParameter(1, nameof(CacheView.CacheKey), "f01-spike-block");
            builder.AddComponentParameter(2, nameof(CacheView.VaryBy), Revision);
            builder.AddComponentParameter(3, nameof(CacheView.ExpiresAfter), TimeSpan.FromMinutes(5));
            builder.AddComponentParameter(4, nameof(CacheView.ChildContent), (RenderFragment)(child =>
            {
                child.OpenComponent<SpikeCountedLeafComponent>(0);
                child.AddComponentParameter(1, nameof(SpikeCountedLeafComponent.Revision), Revision);
                child.CloseComponent();
            }));
            builder.CloseComponent();
        }
    }

    private sealed class SpikeCountedLeafComponent : ComponentBase
    {
        [Inject] public SpikeRenderCounter Counter { get; set; } = default!;
        [Parameter] public string Revision { get; set; } = string.Empty;

        protected override void BuildRenderTree(RenderTreeBuilder builder)
        {
            var n = Counter.Next();
            builder.OpenElement(0, "div");
            builder.AddContent(1, $"rev={Revision}#{n}");
            builder.CloseElement();
        }
    }

    private sealed class SpikePooledHtmlRenderer : IAsyncDisposable
    {
        private readonly IServiceProvider _services;
        private readonly int _recycleAfter;
        private readonly Channel<Lease> _pool;
        private readonly List<Lease> _allLeases;

        public SpikePooledHtmlRenderer(IServiceProvider services, int poolSize, int recycleAfter)
        {
            _services = services;
            _recycleAfter = recycleAfter;
            _pool = Channel.CreateBounded<Lease>(poolSize);
            _allLeases = new List<Lease>(poolSize);
            for (var i = 0; i < poolSize; i++)
            {
                var lease = new Lease(services);
                _allLeases.Add(lease);
                _pool.Writer.TryWrite(lease);
            }
        }

        public async ValueTask RenderAsync<TComponent>(TextWriter destination, ParameterView parameters, CancellationToken ct)
            where TComponent : IComponent
        {
            var lease = await _pool.Reader.ReadAsync(ct);
            try
            {
                await lease.Renderer.Dispatcher.InvokeAsync(async () =>
                {
                    var root = await lease.Renderer.RenderComponentAsync<TComponent>(parameters);
                    root.WriteHtmlTo(destination);
                });
                lease.RenderCount++;
            }
            finally
            {
                if (lease.RenderCount >= _recycleAfter)
                {
                    await lease.RecycleAsync(_services);
                }
                _pool.Writer.TryWrite(lease);
            }
        }

        public async ValueTask DisposeAsync()
        {
            _pool.Writer.TryComplete();
            foreach (var lease in _allLeases)
            {
                await lease.DisposeAsync();
            }
        }

        private sealed class Lease : IAsyncDisposable
        {
            public HtmlRenderer Renderer { get; private set; }
            public int RenderCount { get; set; }

            public Lease(IServiceProvider services)
            {
                Renderer = new HtmlRenderer(services, NullLoggerFactory.Instance);
            }

            public async ValueTask RecycleAsync(IServiceProvider services)
            {
                await Renderer.DisposeAsync();
                Renderer = new HtmlRenderer(services, NullLoggerFactory.Instance);
                RenderCount = 0;
            }

            public ValueTask DisposeAsync() => Renderer.DisposeAsync();
        }
    }

    private sealed class Utf8BufferTextWriter(IBufferWriter<byte> writer) : TextWriter
    {
        private readonly Encoder _encoder = Encoding.UTF8.GetEncoder();

        public override Encoding Encoding => Encoding.UTF8;

        public override void Write(char value)
        {
            Span<char> chars = [value];
            Write(chars);
        }

        public override void Write(string? value)
        {
            if (!string.IsNullOrEmpty(value))
            {
                Write(value.AsSpan());
            }
        }

        public override void Write(char[] buffer, int index, int count) => Write(buffer.AsSpan(index, count));

        public override void Write(ReadOnlySpan<char> buffer)
        {
            if (buffer.IsEmpty)
            {
                return;
            }

            var maxBytes = Encoding.UTF8.GetMaxByteCount(buffer.Length);
            var span = writer.GetSpan(maxBytes);
            var written = _encoder.GetBytes(buffer, span, flush: false);
            writer.Advance(written);
        }

        public override void Flush()
        {
            var span = writer.GetSpan(8);
            var written = _encoder.GetBytes(ReadOnlySpan<char>.Empty, span, flush: true);
            if (written > 0)
            {
                writer.Advance(written);
            }
        }
    }

    private sealed class BufferPipeWriter(ArrayBufferWriter<byte> buffer) : PipeWriter
    {
        public override void Advance(int bytes) => buffer.Advance(bytes);
        public override Memory<byte> GetMemory(int sizeHint = 0) => buffer.GetMemory(sizeHint);
        public override Span<byte> GetSpan(int sizeHint = 0) => buffer.GetSpan(sizeHint);
        public override void CancelPendingFlush() { }
        public override void Complete(Exception? exception = null) { }
        public override ValueTask<FlushResult> FlushAsync(CancellationToken cancellationToken = default)
            => ValueTask.FromResult(new FlushResult(isCanceled: false, isCompleted: false));
    }

    private enum SpikePatchMode
    {
        Outer,
        Inner,
        Replace,
        Prepend,
        Append,
        Before,
        After,
        Remove,
    }

    private readonly record struct SpikePatchElements(
        string Html,
        string? Selector = null,
        SpikePatchMode Mode = SpikePatchMode.Outer);

    private sealed class SpikePipeDatastarStream(PipeWriter output)
    {
        public ValueTask PatchElementsAsync(SpikePatchElements patch, long? eventId, CancellationToken ct)
        {
            WriteBytes("event: datastar-patch-elements\n"u8);
            if (eventId is { } id)
            {
                WriteBytes("id: "u8);
                WriteInt64(id);
                WriteByte((byte)'\n');
            }

            if (!string.IsNullOrEmpty(patch.Selector))
            {
                WriteBytes("data: selector "u8);
                WriteUtf8(patch.Selector.AsSpan());
                WriteByte((byte)'\n');
            }

            if (patch.Mode != SpikePatchMode.Outer)
            {
                WriteBytes("data: mode "u8);
                WriteBytes(ModeBytes(patch.Mode));
                WriteByte((byte)'\n');
            }

            WriteElementLines(patch.Html.AsSpan());
            WriteByte((byte)'\n');
            return FlushIgnoreResultAsync(ct);
        }

        public ValueTask PatchElementsUtf8Async(
            ReadOnlySpan<byte> htmlUtf8,
            ReadOnlySpan<byte> selectorUtf8,
            SpikePatchMode mode,
            long? eventId,
            CancellationToken ct)
        {
            WriteBytes("event: datastar-patch-elements\n"u8);
            if (eventId is { } id)
            {
                WriteBytes("id: "u8);
                WriteInt64(id);
                WriteByte((byte)'\n');
            }

            if (!selectorUtf8.IsEmpty)
            {
                WriteBytes("data: selector "u8);
                WriteBytes(selectorUtf8);
                WriteByte((byte)'\n');
            }

            if (mode != SpikePatchMode.Outer)
            {
                WriteBytes("data: mode "u8);
                WriteBytes(ModeBytes(mode));
                WriteByte((byte)'\n');
            }

            WriteElementLinesUtf8(htmlUtf8);
            WriteByte((byte)'\n');
            return FlushIgnoreResultAsync(ct);
        }

        public ValueTask PatchSignalsAsync(
            ReadOnlySpan<byte> signalsJsonUtf8,
            bool onlyIfMissing,
            long? eventId,
            CancellationToken ct)
        {
            WriteBytes("event: datastar-patch-signals\n"u8);
            if (eventId is { } id)
            {
                WriteBytes("id: "u8);
                WriteInt64(id);
                WriteByte((byte)'\n');
            }

            if (onlyIfMissing)
            {
                WriteBytes("data: onlyIfMissing true\n"u8);
            }

            WriteSignalLinesUtf8(signalsJsonUtf8);
            WriteByte((byte)'\n');
            return FlushIgnoreResultAsync(ct);
        }

        public ValueTask CommentAsync(ReadOnlySpan<byte> commentUtf8, CancellationToken ct)
        {
            WriteBytes(": "u8);
            WriteBytes(commentUtf8);
            WriteBytes("\n\n"u8);
            return FlushIgnoreResultAsync(ct);
        }

        private ValueTask FlushIgnoreResultAsync(CancellationToken ct)
        {
            var flushTask = output.FlushAsync(ct);
            return flushTask.IsCompletedSuccessfully
                ? ValueTask.CompletedTask
                : AwaitFlushAsync(flushTask);
        }

        private static async ValueTask AwaitFlushAsync(ValueTask<FlushResult> flushTask) => await flushTask;

        private void WriteElementLines(ReadOnlySpan<char> html)
        {
            if (html.IsEmpty)
            {
                return;
            }

            var remaining = html;
            while (true)
            {
                var idx = remaining.IndexOfAny('\r', '\n');
                if (idx < 0)
                {
                    WriteBytes("data: elements "u8);
                    WriteUtf8(remaining);
                    WriteByte((byte)'\n');
                    break;
                }

                WriteBytes("data: elements "u8);
                WriteUtf8(remaining[..idx]);
                WriteByte((byte)'\n');

                var advance = (remaining[idx] == '\r' && idx + 1 < remaining.Length && remaining[idx + 1] == '\n') ? 2 : 1;
                remaining = remaining[(idx + advance)..];
                if (remaining.IsEmpty)
                {
                    break;
                }
            }
        }

        private void WriteElementLinesUtf8(ReadOnlySpan<byte> htmlUtf8)
        {
            WritePrefixedLinesUtf8("data: elements "u8, htmlUtf8);
        }

        private void WriteSignalLinesUtf8(ReadOnlySpan<byte> jsonUtf8)
        {
            WritePrefixedLinesUtf8("data: signals "u8, jsonUtf8);
        }

        private void WritePrefixedLinesUtf8(ReadOnlySpan<byte> prefix, ReadOnlySpan<byte> payload)
        {
            if (payload.IsEmpty)
            {
                return;
            }

            var remaining = payload;
            while (true)
            {
                var idx = remaining.IndexOfAny((byte)'\r', (byte)'\n');
                if (idx < 0)
                {
                    WriteBytes(prefix);
                    WriteBytes(remaining);
                    WriteByte((byte)'\n');
                    break;
                }

                WriteBytes(prefix);
                WriteBytes(remaining[..idx]);
                WriteByte((byte)'\n');

                var advance = (remaining[idx] == (byte)'\r' && idx + 1 < remaining.Length && remaining[idx + 1] == (byte)'\n') ? 2 : 1;
                remaining = remaining[(idx + advance)..];
                if (remaining.IsEmpty)
                {
                    break;
                }
            }
        }

        private void WriteUtf8(ReadOnlySpan<char> chars)
        {
            if (chars.IsEmpty)
            {
                return;
            }

            var maxBytes = Encoding.UTF8.GetMaxByteCount(chars.Length);
            var span = output.GetSpan(maxBytes);
            var written = Encoding.UTF8.GetBytes(chars, span);
            output.Advance(written);
        }

        private void WriteBytes(ReadOnlySpan<byte> bytes)
        {
            var span = output.GetSpan(bytes.Length);
            bytes.CopyTo(span);
            output.Advance(bytes.Length);
        }

        private void WriteByte(byte b)
        {
            var span = output.GetSpan(1);
            span[0] = b;
            output.Advance(1);
        }

        private void WriteInt64(long value)
        {
            var span = output.GetSpan(20);
            if (!Utf8Formatter.TryFormat(value, span, out var written))
            {
                throw new InvalidOperationException("Failed to format Int64.");
            }
            output.Advance(written);
        }

        private static ReadOnlySpan<byte> ModeBytes(SpikePatchMode mode) => mode switch
        {
            SpikePatchMode.Outer => "outer"u8,
            SpikePatchMode.Inner => "inner"u8,
            SpikePatchMode.Replace => "replace"u8,
            SpikePatchMode.Prepend => "prepend"u8,
            SpikePatchMode.Append => "append"u8,
            SpikePatchMode.Before => "before"u8,
            SpikePatchMode.After => "after"u8,
            SpikePatchMode.Remove => "remove"u8,
            _ => throw new ArgumentOutOfRangeException(nameof(mode), mode, null),
        };
    }

    private sealed class SpyResponseBodyFeature(IHttpResponseBodyFeature inner, Action onDisableBuffering)
        : IHttpResponseBodyFeature
    {
        public Stream Stream => inner.Stream;
        public PipeWriter Writer => inner.Writer;

        public void DisableBuffering()
        {
            onDisableBuffering();
            inner.DisableBuffering();
        }

        public Task StartAsync(CancellationToken cancellationToken = default) => inner.StartAsync(cancellationToken);

        public Task SendFileAsync(string path, long offset, long? count, CancellationToken cancellationToken = default)
            => inner.SendFileAsync(path, offset, count, cancellationToken);

        public Task CompleteAsync() => inner.CompleteAsync();
    }
}
