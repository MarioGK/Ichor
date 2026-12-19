using System.Buffers;
using System.Buffers.Text;
using System.Diagnostics;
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

    private const int MaxSingleSpanHint = 4096;

    private static ReadOnlySpan<byte> PatchElementsEventLine => "event: datastar-patch-elements\n"u8;
    private static ReadOnlySpan<byte> PatchSignalsEventLine => "event: datastar-patch-signals\n"u8;
    private static ReadOnlySpan<byte> IdPrefix => "id: "u8;
    private static ReadOnlySpan<byte> SelectorPrefix => "data: selector "u8;
    private static ReadOnlySpan<byte> ModePrefix => "data: mode "u8;
    private static ReadOnlySpan<byte> UseViewTransitionLine => "data: useViewTransition true\n"u8;
    private static ReadOnlySpan<byte> OnlyIfMissingLine => "data: onlyIfMissing true\n"u8;
    private static ReadOnlySpan<byte> ElementsPrefix => "data: elements "u8;
    private static ReadOnlySpan<byte> SignalsPrefix => "data: signals "u8;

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

        Span<byte> idBuf = stackalloc byte[20];
        int idLen = FormatEventIdDigits(eventId, idBuf);
        int selectorByteCount = string.IsNullOrEmpty(selector) ? 0 : Encoding.UTF8.GetByteCount(selector);
        ReadOnlySpan<byte> modeUtf8 = mode == PatchMode.Outer ? default : ModeUtf8(mode);

        int headerLen = MeasurePatchElementsHeader(idLen, selectorByteCount, modeUtf8.Length, useViewTransition);
        int firstBreak = htmlUtf8.IsEmpty ? -1 : htmlUtf8.IndexOfAny((byte)'\r', (byte)'\n');

        if (htmlUtf8.IsEmpty || firstBreak < 0)
        {
            int singleLineTotal = htmlUtf8.IsEmpty
                ? checked(headerLen + 1)
                : checked(headerLen + ElementsPrefix.Length + htmlUtf8.Length + 2);
            if (singleLineTotal <= MaxSingleSpanHint)
            {
                Span<byte> dst = output.GetSpan(singleLineTotal);
                int pos = WritePatchElementsHeader(dst, idBuf[..idLen], selector, selectorByteCount, modeUtf8, useViewTransition);
                if (!htmlUtf8.IsEmpty)
                {
                    ElementsPrefix.CopyTo(dst[pos..]);
                    pos += ElementsPrefix.Length;
                    htmlUtf8.CopyTo(dst[pos..]);
                    pos += htmlUtf8.Length;
                    dst[pos++] = (byte)'\n';
                }

                dst[pos++] = (byte)'\n';
                Debug.Assert(pos == singleLineTotal);
                output.Advance(pos);
                return;
            }
        }

        Span<byte> span = output.GetSpan(headerLen);
        int offset = WritePatchElementsHeader(span, idBuf[..idLen], selector, selectorByteCount, modeUtf8, useViewTransition);
        WritePrefixedLinesBuffered(output, ref span, ref offset, ElementsPrefix, htmlUtf8, firstBreak);
        WriteTrailingNewlineAndAdvance(output, ref span, offset);
    }

    public static void WritePatchSignals(
        IBufferWriter<byte> output,
        ReadOnlySpan<byte> signalsJsonUtf8,
        bool onlyIfMissing = false,
        long? eventId = null)
    {
        ArgumentNullException.ThrowIfNull(output);

        Span<byte> idBuf = stackalloc byte[20];
        int idLen = FormatEventIdDigits(eventId, idBuf);

        int headerLen = MeasurePatchSignalsHeader(idLen, onlyIfMissing);
        int firstBreak = signalsJsonUtf8.IsEmpty ? -1 : signalsJsonUtf8.IndexOfAny((byte)'\r', (byte)'\n');

        if (signalsJsonUtf8.IsEmpty || firstBreak < 0)
        {
            int singleLineTotal = signalsJsonUtf8.IsEmpty
                ? checked(headerLen + 1)
                : checked(headerLen + SignalsPrefix.Length + signalsJsonUtf8.Length + 2);
            if (singleLineTotal <= MaxSingleSpanHint)
            {
                Span<byte> dst = output.GetSpan(singleLineTotal);
                int pos = WritePatchSignalsHeader(dst, idBuf[..idLen], onlyIfMissing);
                if (!signalsJsonUtf8.IsEmpty)
                {
                    SignalsPrefix.CopyTo(dst[pos..]);
                    pos += SignalsPrefix.Length;
                    signalsJsonUtf8.CopyTo(dst[pos..]);
                    pos += signalsJsonUtf8.Length;
                    dst[pos++] = (byte)'\n';
                }

                dst[pos++] = (byte)'\n';
                Debug.Assert(pos == singleLineTotal);
                output.Advance(pos);
                return;
            }
        }

        Span<byte> span = output.GetSpan(headerLen);
        int offset = WritePatchSignalsHeader(span, idBuf[..idLen], onlyIfMissing);
        WritePrefixedLinesBuffered(output, ref span, ref offset, SignalsPrefix, signalsJsonUtf8, firstBreak);
        WriteTrailingNewlineAndAdvance(output, ref span, offset);
    }

    /// <summary>Writes an SSE comment (<c>: text</c>), one comment line per text line, then a blank line.</summary>
    public static void WriteComment(IBufferWriter<byte> output, ReadOnlySpan<char> text)
    {
        ArgumentNullException.ThrowIfNull(output);

        int firstBreak = text.IndexOfAny('\r', '\n');
        if (firstBreak < 0)
        {
            int utf8Len = text.IsEmpty ? 0 : Encoding.UTF8.GetByteCount(text);
            int totalLen = checked(2 + utf8Len + 2);
            if (totalLen <= MaxSingleSpanHint)
            {
                Span<byte> dst = output.GetSpan(totalLen);
                dst[0] = (byte)':';
                dst[1] = (byte)' ';
                if (utf8Len > 0)
                    Encoding.UTF8.GetBytes(text, dst.Slice(2, utf8Len));
                dst[2 + utf8Len] = (byte)'\n';
                dst[3 + utf8Len] = (byte)'\n';
                output.Advance(totalLen);
                return;
            }
        }

        Span<byte> span = default;
        int pos = 0;
        ReadOnlySpan<char> remaining = text;
        int idx = firstBreak;
        do
        {
            ReadOnlySpan<char> line = idx < 0 ? remaining : remaining[..idx];
            int utf8Len = line.IsEmpty ? 0 : Encoding.UTF8.GetByteCount(line);

            if (utf8Len <= span.Length - pos - 3)
            {
                span[pos++] = (byte)':';
                span[pos++] = (byte)' ';
                if (utf8Len > 0)
                {
                    Encoding.UTF8.GetBytes(line, span.Slice(pos, utf8Len));
                    pos += utf8Len;
                }

                span[pos++] = (byte)'\n';
            }
            else
            {
                if (pos > 0)
                {
                    output.Advance(pos);
                    pos = 0;
                }

                int lineTotalLen = checked(2 + utf8Len + 1);
                span = output.GetSpan(lineTotalLen);
                span[0] = (byte)':';
                span[1] = (byte)' ';
                pos = 2;
                if (utf8Len > 0)
                {
                    Encoding.UTF8.GetBytes(line, span.Slice(pos, utf8Len));
                    pos += utf8Len;
                }

                span[pos++] = (byte)'\n';
            }

            if (idx < 0)
                break;

            int advance = remaining[idx] == '\r' && idx + 1 < remaining.Length && remaining[idx + 1] == '\n' ? 2 : 1;
            remaining = remaining[(idx + advance)..];
            idx = remaining.IsEmpty ? -1 : remaining.IndexOfAny('\r', '\n');
        }
        while (!remaining.IsEmpty);

        WriteTrailingNewlineAndAdvance(output, ref span, pos);
    }

    /// <summary>Formats one <c>datastar-patch-elements</c> frame into a new array (for shared N-viewer fan-out).</summary>
    public static byte[] FormatPatchElements(
        ReadOnlySpan<byte> htmlUtf8,
        string? selector = null,
        PatchMode mode = PatchMode.Outer,
        bool useViewTransition = false,
        long? eventId = null)
    {
        if (selector is not null)
            ThrowIfMultiline(selector, nameof(selector));

        Span<byte> idBuf = stackalloc byte[20];
        int idLen = FormatEventIdDigits(eventId, idBuf);
        int selectorByteCount = string.IsNullOrEmpty(selector) ? 0 : Encoding.UTF8.GetByteCount(selector);
        ReadOnlySpan<byte> modeUtf8 = mode == PatchMode.Outer ? default : ModeUtf8(mode);

        int headerLen = MeasurePatchElementsHeader(idLen, selectorByteCount, modeUtf8.Length, useViewTransition);
        int firstBreak = htmlUtf8.IsEmpty ? -1 : htmlUtf8.IndexOfAny((byte)'\r', (byte)'\n');
        int payloadLen = MeasurePrefixedLines(ElementsPrefix.Length, htmlUtf8, firstBreak);
        int totalLen = checked(headerLen + payloadLen + 1);

        byte[] result = GC.AllocateUninitializedArray<byte>(totalLen);
        Span<byte> dst = result;
        int pos = WritePatchElementsHeader(dst, idBuf[..idLen], selector, selectorByteCount, modeUtf8, useViewTransition);
        pos += WritePrefixedLinesToSpan(dst[pos..], ElementsPrefix, htmlUtf8, firstBreak);
        dst[pos++] = (byte)'\n';
        Debug.Assert(pos == totalLen);
        return result;
    }

    /// <summary>Formats one <c>datastar-patch-signals</c> frame into a new array (for shared N-viewer fan-out).</summary>
    public static byte[] FormatPatchSignals(ReadOnlySpan<byte> signalsJsonUtf8, bool onlyIfMissing = false, long? eventId = null)
    {
        Span<byte> idBuf = stackalloc byte[20];
        int idLen = FormatEventIdDigits(eventId, idBuf);

        int headerLen = MeasurePatchSignalsHeader(idLen, onlyIfMissing);
        int firstBreak = signalsJsonUtf8.IsEmpty ? -1 : signalsJsonUtf8.IndexOfAny((byte)'\r', (byte)'\n');
        int payloadLen = MeasurePrefixedLines(SignalsPrefix.Length, signalsJsonUtf8, firstBreak);
        int totalLen = checked(headerLen + payloadLen + 1);

        byte[] result = GC.AllocateUninitializedArray<byte>(totalLen);
        Span<byte> dst = result;
        int pos = WritePatchSignalsHeader(dst, idBuf[..idLen], onlyIfMissing);
        pos += WritePrefixedLinesToSpan(dst[pos..], SignalsPrefix, signalsJsonUtf8, firstBreak);
        dst[pos++] = (byte)'\n';
        Debug.Assert(pos == totalLen);
        return result;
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

    private static int FormatEventIdDigits(long? eventId, Span<byte> destination)
    {
        if (eventId is not { } id)
            return 0;

        if (!Utf8Formatter.TryFormat(id, destination, out int written))
            throw new InvalidOperationException("Failed to format the SSE event id.");
        return written;
    }

    private static int MeasurePatchElementsHeader(int idLen, int selectorByteCount, int modeByteCount, bool useViewTransition)
    {
        int len = PatchElementsEventLine.Length;
        if (idLen > 0)
            len += IdPrefix.Length + idLen + 1;
        if (selectorByteCount > 0)
            len = checked(len + SelectorPrefix.Length + selectorByteCount + 1);
        if (modeByteCount > 0)
            len += ModePrefix.Length + modeByteCount + 1;
        if (useViewTransition)
            len += UseViewTransitionLine.Length;
        return len;
    }

    private static int WritePatchElementsHeader(
        Span<byte> destination,
        ReadOnlySpan<byte> idDigits,
        string? selector,
        int selectorByteCount,
        ReadOnlySpan<byte> modeUtf8,
        bool useViewTransition)
    {
        int pos = 0;
        PatchElementsEventLine.CopyTo(destination);
        pos += PatchElementsEventLine.Length;

        if (!idDigits.IsEmpty)
        {
            IdPrefix.CopyTo(destination[pos..]);
            pos += IdPrefix.Length;
            idDigits.CopyTo(destination[pos..]);
            pos += idDigits.Length;
            destination[pos++] = (byte)'\n';
        }

        if (selectorByteCount > 0)
        {
            SelectorPrefix.CopyTo(destination[pos..]);
            pos += SelectorPrefix.Length;
            int written = Encoding.UTF8.GetBytes(selector.AsSpan(), destination.Slice(pos, selectorByteCount));
            Debug.Assert(written == selectorByteCount);
            pos += written;
            destination[pos++] = (byte)'\n';
        }

        if (!modeUtf8.IsEmpty)
        {
            ModePrefix.CopyTo(destination[pos..]);
            pos += ModePrefix.Length;
            modeUtf8.CopyTo(destination[pos..]);
            pos += modeUtf8.Length;
            destination[pos++] = (byte)'\n';
        }

        if (useViewTransition)
        {
            UseViewTransitionLine.CopyTo(destination[pos..]);
            pos += UseViewTransitionLine.Length;
        }

        return pos;
    }

    private static int MeasurePatchSignalsHeader(int idLen, bool onlyIfMissing)
    {
        int len = PatchSignalsEventLine.Length;
        if (idLen > 0)
            len += IdPrefix.Length + idLen + 1;
        if (onlyIfMissing)
            len += OnlyIfMissingLine.Length;
        return len;
    }

    private static int WritePatchSignalsHeader(Span<byte> destination, ReadOnlySpan<byte> idDigits, bool onlyIfMissing)
    {
        int pos = 0;
        PatchSignalsEventLine.CopyTo(destination);
        pos += PatchSignalsEventLine.Length;

        if (!idDigits.IsEmpty)
        {
            IdPrefix.CopyTo(destination[pos..]);
            pos += IdPrefix.Length;
            idDigits.CopyTo(destination[pos..]);
            pos += idDigits.Length;
            destination[pos++] = (byte)'\n';
        }

        if (onlyIfMissing)
        {
            OnlyIfMissingLine.CopyTo(destination[pos..]);
            pos += OnlyIfMissingLine.Length;
        }

        return pos;
    }

    private static int MeasurePrefixedLines(int prefixLength, ReadOnlySpan<byte> payload, int firstBreak)
    {
        if (payload.IsEmpty)
            return 0;

        if (firstBreak < 0)
            return checked(prefixLength + payload.Length + 1);

        int total = 0;
        ReadOnlySpan<byte> remaining = payload;
        int idx = firstBreak;
        while (true)
        {
            total = checked(total + prefixLength + idx + 1);
            int advance = remaining[idx] == (byte)'\r' && idx + 1 < remaining.Length && remaining[idx + 1] == (byte)'\n' ? 2 : 1;
            remaining = remaining[(idx + advance)..];
            if (remaining.IsEmpty)
                return total;

            idx = remaining.IndexOfAny((byte)'\r', (byte)'\n');
            if (idx < 0)
                return checked(total + prefixLength + remaining.Length + 1);
        }
    }

    private static int WritePrefixedLinesToSpan(
        Span<byte> destination,
        ReadOnlySpan<byte> prefix,
        ReadOnlySpan<byte> payload,
        int firstBreak)
    {
        if (payload.IsEmpty)
            return 0;

        if (firstBreak < 0)
        {
            prefix.CopyTo(destination);
            int singlePos = prefix.Length;
            payload.CopyTo(destination[singlePos..]);
            singlePos += payload.Length;
            destination[singlePos++] = (byte)'\n';
            return singlePos;
        }

        int pos = 0;
        ReadOnlySpan<byte> remaining = payload;
        int idx = firstBreak;
        while (true)
        {
            prefix.CopyTo(destination[pos..]);
            pos += prefix.Length;
            if (idx > 0)
            {
                remaining[..idx].CopyTo(destination[pos..]);
                pos += idx;
            }

            destination[pos++] = (byte)'\n';

            int advance = remaining[idx] == (byte)'\r' && idx + 1 < remaining.Length && remaining[idx + 1] == (byte)'\n' ? 2 : 1;
            remaining = remaining[(idx + advance)..];
            if (remaining.IsEmpty)
                return pos;

            idx = remaining.IndexOfAny((byte)'\r', (byte)'\n');
            if (idx < 0)
            {
                prefix.CopyTo(destination[pos..]);
                pos += prefix.Length;
                remaining.CopyTo(destination[pos..]);
                pos += remaining.Length;
                destination[pos++] = (byte)'\n';
                return pos;
            }
        }
    }

    private static void WritePrefixedLinesBuffered(
        IBufferWriter<byte> output,
        ref Span<byte> span,
        ref int pos,
        ReadOnlySpan<byte> prefix,
        ReadOnlySpan<byte> payload,
        int firstBreak)
    {
        if (payload.IsEmpty)
            return;

        ReadOnlySpan<byte> remaining = payload;
        int idx = firstBreak;
        while (true)
        {
            ReadOnlySpan<byte> line = idx < 0 ? remaining : remaining[..idx];
            if (line.Length <= span.Length - pos - prefix.Length - 1)
            {
                prefix.CopyTo(span[pos..]);
                pos += prefix.Length;
                if (!line.IsEmpty)
                {
                    line.CopyTo(span[pos..]);
                    pos += line.Length;
                }

                span[pos++] = (byte)'\n';
            }
            else
            {
                if (pos > 0)
                {
                    output.Advance(pos);
                    pos = 0;
                }

                if (line.Length <= MaxSingleSpanHint - prefix.Length - 1)
                {
                    int lineTotalLen = prefix.Length + line.Length + 1;
                    span = output.GetSpan(lineTotalLen);
                    prefix.CopyTo(span);
                    pos = prefix.Length;
                    if (!line.IsEmpty)
                    {
                        line.CopyTo(span[pos..]);
                        pos += line.Length;
                    }

                    span[pos++] = (byte)'\n';
                }
                else
                {
                    span = output.GetSpan(prefix.Length);
                    prefix.CopyTo(span);
                    output.Advance(prefix.Length);
                    output.Write(line);
                    span = output.GetSpan(1);
                    span[0] = (byte)'\n';
                    pos = 1;
                }
            }

            if (idx < 0)
                return;

            int advance = remaining[idx] == (byte)'\r' && idx + 1 < remaining.Length && remaining[idx + 1] == (byte)'\n' ? 2 : 1;
            remaining = remaining[(idx + advance)..];
            if (remaining.IsEmpty)
                return;

            idx = remaining.IndexOfAny((byte)'\r', (byte)'\n');
        }
    }

    private static void WriteTrailingNewlineAndAdvance(IBufferWriter<byte> output, ref Span<byte> span, int pos)
    {
        if (pos < span.Length)
        {
            span[pos++] = (byte)'\n';
            output.Advance(pos);
            return;
        }

        if (pos > 0)
            output.Advance(pos);

        span = output.GetSpan(1);
        span[0] = (byte)'\n';
        output.Advance(1);
    }

    private static void ThrowIfMultiline(string value, string paramName)
    {
        if (value.AsSpan().ContainsAny('\r', '\n'))
            throw new ArgumentException("SSE field values must not contain line breaks.", paramName);
    }
}
