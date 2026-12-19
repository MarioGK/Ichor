using System.Buffers;
using System.IO.Pipelines;
using System.Text;
using BenchmarkDotNet.Attributes;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Sse;

namespace Noe.Benchmarks;

[MemoryDiagnoser]
public class O03DatastarPipeWriterBenchmarks
{
    private static readonly byte[] SingleLineHtml =
        Encoding.UTF8.GetBytes("<div id=\"blk-t42-17\" class=\"md\"><p>Token chunk alpha beta gamma delta</p></div>");

    private static readonly byte[] MultiLineHtml =
        Encoding.UTF8.GetBytes(
            "<div id=\"msg-42\" class=\"message\">\r\n" +
            "  <header>Assistant</header>\n" +
            "  <div class=\"body\">\r\n" +
            "    <p>Streaming token chunk alpha beta gamma delta</p>\n" +
            "    <pre><code>return value + 1;</code></pre>\r" +
            "  </div>\n" +
            "</div>");

    private static readonly byte[] SignalsJson =
        Encoding.UTF8.GetBytes("""{"_hb":1797612000000,"_seq":918273,"_swarm":{"active":3,"queued":1}}""");

    private readonly ArrayBufferWriter<byte> _bufferWriter = new(4096);
    private readonly ArrayBufferWriter<byte> _pipeBuffer = new(4096);
    private readonly ReusableSyncPipeWriter _pipeWriter;
    private readonly PipeDatastarStream _stream;
    private readonly PatchElements _multiLinePatch;
    private readonly ReadOnlyMemory<byte> _signalsMemory;

    public O03DatastarPipeWriterBenchmarks()
    {
        _pipeWriter = new ReusableSyncPipeWriter(_pipeBuffer);
        _stream = new PipeDatastarStream(_pipeWriter);
        _multiLinePatch = new PatchElements(MultiLineHtml, "#msg-42", PatchMode.Append);
        _signalsMemory = SignalsJson;
    }

    [Benchmark]
    public byte[] FormatPatchElements_SingleLine() =>
        DatastarSseFormatter.FormatPatchElements(SingleLineHtml, "#blk-t42-17", PatchMode.Append, useViewTransition: false, eventId: 918_273);

    [Benchmark]
    public byte[] FormatPatchElements_MultiLine() =>
        DatastarSseFormatter.FormatPatchElements(MultiLineHtml, "#msg-42", PatchMode.Append, useViewTransition: false, eventId: 918_274);

    [Benchmark]
    public byte[] FormatPatchSignals() =>
        DatastarSseFormatter.FormatPatchSignals(SignalsJson, onlyIfMissing: false, eventId: 918_275);

    [Benchmark]
    public int WritePatchElements_MultiLine()
    {
        _bufferWriter.ResetWrittenCount();
        DatastarSseFormatter.WritePatchElements(_bufferWriter, MultiLineHtml, "#msg-42", PatchMode.Append, useViewTransition: false, eventId: 918_274);
        return _bufferWriter.WrittenCount;
    }

    [Benchmark]
    public ValueTask PipeDatastarStream_PatchElements()
    {
        _pipeBuffer.ResetWrittenCount();
        return _stream.PatchElementsAsync(_multiLinePatch, eventId: 918_274, CancellationToken.None);
    }

    [Benchmark]
    public ValueTask PipeDatastarStream_PatchSignals()
    {
        _pipeBuffer.ResetWrittenCount();
        return _stream.PatchSignalsAsync(_signalsMemory, onlyIfMissing: false, eventId: 918_275, CancellationToken.None);
    }

    private sealed class ReusableSyncPipeWriter(ArrayBufferWriter<byte> inner) : PipeWriter
    {
        public override void Advance(int bytes) => inner.Advance(bytes);

        public override Memory<byte> GetMemory(int sizeHint = 0) => inner.GetMemory(sizeHint);

        public override Span<byte> GetSpan(int sizeHint = 0) => inner.GetSpan(sizeHint);

        public override void CancelPendingFlush()
        {
        }

        public override void Complete(Exception? exception = null)
        {
        }

        public override ValueTask<FlushResult> FlushAsync(CancellationToken cancellationToken = default) =>
            new(new FlushResult(isCanceled: false, isCompleted: false));
    }
}
