using System.Buffers;
using System.Buffers.Text;
using System.Text;
using Noe.Primitives;

namespace Noe.Web.Sse;

/// <summary>
/// Zero-allocation Datastar 1.0.5 SSE wire formatting into any <see cref="IBufferWriter{T}"/>
/// (a response <c>PipeWriter</c>, or a shared buffer that is formatted once and fanned out to N viewers).
/// </summary>
/// <remarks>
/// Wire format (verified against <c>wwwroot/js/datastar-1.0.5.js</c> in F01):
/// <code>
/// event: datastar-patch-elements      event: datastar-patch-signals      : comment
/// id: 918273                          id: 918291
/// data: selector #blk-t42-17          data: onlyIfMissing true
/// data: mode append                   data: signals {"_hb":1}
/// data: elements &lt;span&gt;…&lt;/span&gt;
/// (blank line)                        (blank line)                       (blank line)
/// </code>
/// <c>mode</c> is omitted for <see cref="PatchMode.Outer"/> (Datastar's default). Every payload line, split on
/// <c>\r\n</c>, <c>\n</c> or <c>\r</c>, gets its own <c>data:</c> prefix.
/// </remarks>
public static class DatastarSseFormatter
{
    public const string PatchElementsEventType = "datastar-patch-elements";
    public const string PatchSignalsEventType = "datastar-patch-signals";

    public static void WritePatchElements(
        IBufferWriter<byte> output,
        ReadOnlySpan<byte> htmlUtf8,
        string? selector = null,
        PatchMode mode = PatchMode.Outer,
        bool useViewTransition = false,
        long? eventId = null)
    {
        ArgumentNullException.ThrowIfNull(output);
        if (selector is not null)
            ThrowIfMultiline(selector, nameof(selector));

        WriteBytes(output, "event: datastar-patch-elements\n"u8);
        WriteEventId(output, eventId);

        if (!string.IsNullOrEmpty(selector))
        {
            WriteBytes(output, "data: selector "u8);
            WriteUtf8(output, selector);
            WriteByte(output, (byte)'\n');
        }

        if (mode != PatchMode.Outer)
        {
            WriteBytes(output, "data: mode "u8);
            WriteBytes(output, ModeUtf8(mode));
            WriteByte(output, (byte)'\n');
        }

        if (useViewTransition)
            WriteBytes(output, "data: useViewTransition true\n"u8);

        WritePrefixedLines(output, "data: elements "u8, htmlUtf8);
        WriteByte(output, (byte)'\n');
    }

    public static void WritePatchSignals(
        IBufferWriter<byte> output,
        ReadOnlySpan<byte> signalsJsonUtf8,
        bool onlyIfMissing = false,
        long? eventId = null)
    {
        ArgumentNullException.ThrowIfNull(output);

        WriteBytes(output, "event: datastar-patch-signals\n"u8);
        WriteEventId(output, eventId);

        if (onlyIfMissing)
            WriteBytes(output, "data: onlyIfMissing true\n"u8);

        WritePrefixedLines(output, "data: signals "u8, signalsJsonUtf8);
        WriteByte(output, (byte)'\n');
    }

    /// <summary>Writes an SSE comment (<c>: text</c>), one comment line per text line, then a blank line.</summary>
    public static void WriteComment(IBufferWriter<byte> output, ReadOnlySpan<char> text)
    {
        ArgumentNullException.ThrowIfNull(output);

        ReadOnlySpan<char> remaining = text;
        do
        {
            int idx = remaining.IndexOfAny('\r', '\n');
            ReadOnlySpan<char> line = idx < 0 ? remaining : remaining[..idx];
            WriteBytes(output, ": "u8);
            WriteUtf8(output, line);
            WriteByte(output, (byte)'\n');
            if (idx < 0)
                break;

            int advance = remaining[idx] == '\r' && idx + 1 < remaining.Length && remaining[idx + 1] == '\n' ? 2 : 1;
            remaining = remaining[(idx + advance)..];
        }
        while (!remaining.IsEmpty);

        WriteByte(output, (byte)'\n');
    }

    /// <summary>Formats one <c>datastar-patch-elements</c> frame into a new array (for shared N-viewer fan-out).</summary>
    public static byte[] FormatPatchElements(
        ReadOnlySpan<byte> htmlUtf8,
        string? selector = null,
        PatchMode mode = PatchMode.Outer,
        bool useViewTransition = false,
        long? eventId = null)
    {
        var buffer = new ArrayBufferWriter<byte>(htmlUtf8.Length + 96);
        WritePatchElements(buffer, htmlUtf8, selector, mode, useViewTransition, eventId);
        return buffer.WrittenSpan.ToArray();
    }

    /// <summary>Formats one <c>datastar-patch-signals</c> frame into a new array (for shared N-viewer fan-out).</summary>
    public static byte[] FormatPatchSignals(ReadOnlySpan<byte> signalsJsonUtf8, bool onlyIfMissing = false, long? eventId = null)
    {
        var buffer = new ArrayBufferWriter<byte>(signalsJsonUtf8.Length + 80);
        WritePatchSignals(buffer, signalsJsonUtf8, onlyIfMissing, eventId);
        return buffer.WrittenSpan.ToArray();
    }

    public static ReadOnlySpan<byte> ModeUtf8(PatchMode mode) => mode switch
    {
        PatchMode.Outer => "outer"u8,
        PatchMode.Inner => "inner"u8,
        PatchMode.Replace => "replace"u8,
        PatchMode.Prepend => "prepend"u8,
        PatchMode.Append => "append"u8,
        PatchMode.Before => "before"u8,
        PatchMode.After => "after"u8,
        PatchMode.Remove => "remove"u8,
        _ => throw new ArgumentOutOfRangeException(nameof(mode), mode, "Unknown Datastar patch mode."),
    };

    private static void WriteEventId(IBufferWriter<byte> output, long? eventId)
    {
        if (eventId is not { } id)
            return;

        WriteBytes(output, "id: "u8);
        Span<byte> span = output.GetSpan(20);
        if (!Utf8Formatter.TryFormat(id, span, out int written))
            throw new InvalidOperationException("Failed to format the SSE event id.");
        output.Advance(written);
        WriteByte(output, (byte)'\n');
    }

    private static void WritePrefixedLines(IBufferWriter<byte> output, ReadOnlySpan<byte> prefix, ReadOnlySpan<byte> payload)
    {
        if (payload.IsEmpty)
            return;

        ReadOnlySpan<byte> remaining = payload;
        while (true)
        {
            int idx = remaining.IndexOfAny((byte)'\r', (byte)'\n');
            if (idx < 0)
            {
                WriteBytes(output, prefix);
                WriteBytes(output, remaining);
                WriteByte(output, (byte)'\n');
                return;
            }

            WriteBytes(output, prefix);
            WriteBytes(output, remaining[..idx]);
            WriteByte(output, (byte)'\n');

            int advance = remaining[idx] == (byte)'\r' && idx + 1 < remaining.Length && remaining[idx + 1] == (byte)'\n' ? 2 : 1;
            remaining = remaining[(idx + advance)..];
            if (remaining.IsEmpty)
                return;
        }
    }

    private static void WriteUtf8(IBufferWriter<byte> output, ReadOnlySpan<char> chars)
    {
        if (chars.IsEmpty)
            return;

        Span<byte> span = output.GetSpan(Encoding.UTF8.GetMaxByteCount(chars.Length));
        int written = Encoding.UTF8.GetBytes(chars, span);
        output.Advance(written);
    }

    private static void WriteBytes(IBufferWriter<byte> output, ReadOnlySpan<byte> bytes)
    {
        if (bytes.IsEmpty)
            return;

        Span<byte> span = output.GetSpan(bytes.Length);
        bytes.CopyTo(span);
        output.Advance(bytes.Length);
    }

    private static void WriteByte(IBufferWriter<byte> output, byte value)
    {
        Span<byte> span = output.GetSpan(1);
        span[0] = value;
        output.Advance(1);
    }

    private static void ThrowIfMultiline(string value, string paramName)
    {
        if (value.AsSpan().ContainsAny('\r', '\n'))
            throw new ArgumentException("SSE field values must not contain line breaks.", paramName);
    }
}
