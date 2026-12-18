using System.Buffers;
using System.Text;

namespace Noe.Web.Rendering;

/// <summary>
/// A <see cref="TextWriter"/> that transcodes straight into an <see cref="IBufferWriter{T}"/> of UTF-8 bytes,
/// so <c>HtmlRootComponent.WriteHtmlTo</c> never materialises an intermediate UTF-16 string (F01: 39.5% fewer
/// allocations and 1.62x faster than a pooled <see cref="StringWriter"/>).
/// </summary>
/// <remarks>
/// Not thread-safe. A renderer lease owns one instance and re-targets it with <see cref="Reset"/> per render.
/// Surrogate pairs split across <c>Write</c> calls are carried by the stateful <see cref="Encoder"/> until
/// <see cref="Flush"/>.
/// </remarks>
public sealed class Utf8BufferTextWriter : TextWriter
{
    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: false);

    private readonly Encoder _encoder = Utf8NoBom.GetEncoder();
    private IBufferWriter<byte>? _writer;

    public Utf8BufferTextWriter()
        : base(System.Globalization.CultureInfo.InvariantCulture)
    {
        CoreNewLine = ['\n'];
    }

    public Utf8BufferTextWriter(IBufferWriter<byte> writer)
        : this()
    {
        Reset(writer);
    }

    public override Encoding Encoding => Utf8NoBom;

    /// <summary>Re-targets the writer and clears any pending encoder state.</summary>
    public void Reset(IBufferWriter<byte> writer)
    {
        ArgumentNullException.ThrowIfNull(writer);
        _encoder.Reset();
        _writer = writer;
    }

    /// <summary>Flushes pending encoder state and detaches the current target.</summary>
    public void Detach()
    {
        if (_writer is not null)
            Flush();
        _writer = null;
    }

    public override void Write(char value) => Write(new ReadOnlySpan<char>(in value));

    public override void Write(string? value)
    {
        if (!string.IsNullOrEmpty(value))
            Write(value.AsSpan());
    }

    public override void Write(char[] buffer, int index, int count) => Write(buffer.AsSpan(index, count));

    public override void Write(char[]? buffer)
    {
        if (buffer is not null)
            Write(buffer.AsSpan());
    }

    public override void Write(ReadOnlySpan<char> buffer)
    {
        if (buffer.IsEmpty)
            return;

        IBufferWriter<byte> writer = Target;
        // +4 covers a high surrogate carried over from the previous call.
        Span<byte> span = writer.GetSpan(Utf8NoBom.GetMaxByteCount(buffer.Length) + 4);
        int written = _encoder.GetBytes(buffer, span, flush: false);
        writer.Advance(written);
    }

    public override void Flush()
    {
        IBufferWriter<byte> writer = Target;
        Span<byte> span = writer.GetSpan(8);
        int written = _encoder.GetBytes(ReadOnlySpan<char>.Empty, span, flush: true);
        if (written > 0)
            writer.Advance(written);
    }

    public override Task FlushAsync()
    {
        Flush();
        return Task.CompletedTask;
    }

    private IBufferWriter<byte> Target =>
        _writer ?? throw new InvalidOperationException("Utf8BufferTextWriter has no target buffer; call Reset first.");
}
