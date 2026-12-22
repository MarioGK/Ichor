using System.Buffers;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;

namespace Noe.Events.Filtering;

/// <summary>
/// Pre-compiled RFC 6901 segment holding both its UTF-8 bytes (for zero-alloc <see cref="JsonElement.TryGetProperty(ReadOnlySpan{byte}, out JsonElement)"/>)
/// and pre-parsed non-negative RFC 6901 array index (when valid).
/// </summary>
internal readonly struct CompiledPointerSegment
{
    private static readonly UTF8Encoding StrictUtf8 = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);

    public readonly string Text;
    public readonly byte[]? Utf8Bytes;
    public readonly int ArrayIndex;

    public CompiledPointerSegment(string text)
    {
        Text = text;
        Utf8Bytes = TryEncodeStrictUtf8(text);
        ArrayIndex = TryParseRfc6901ArrayIndex(text);
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    public bool TryStep(in JsonElement current, out JsonElement next)
    {
        var kind = current.ValueKind;
        if (kind == JsonValueKind.Object)
        {
            if (Utf8Bytes is not null)
            {
                return current.TryGetProperty(Utf8Bytes, out next);
            }

            // A segment containing an unpaired UTF-16 surrogate cannot match any valid JSON property name.
            next = default;
            return false;
        }

        if (kind == JsonValueKind.Array)
        {
            var index = ArrayIndex;
            if (index >= 0 && (uint)index < (uint)current.GetArrayLength())
            {
                next = current[index];
                return true;
            }
        }

        next = default;
        return false;
    }

    internal static byte[]? TryEncodeStrictUtf8(string value)
    {
        if (value.Length == 0)
        {
            return [];
        }

        try
        {
            return StrictUtf8.GetBytes(value);
        }
        catch (EncoderFallbackException)
        {
            return null;
        }
    }

    internal static bool TryParseRfc6901Segments(string rawPointer, out CompiledPointerSegment[] segments)
    {
        if (rawPointer.Length == 0)
        {
            segments = [];
            return true;
        }

        if (rawPointer[0] != '/')
        {
            segments = [];
            return false;
        }

        var segmentCount = 0;
        for (var i = 0; i < rawPointer.Length; i++)
        {
            if (rawPointer[i] == '/')
            {
                segmentCount++;
            }
        }

        var result = new CompiledPointerSegment[segmentCount];
        var segIndex = 0;
        var pos = 1;
        while (segIndex < segmentCount)
        {
            var nextSlash = rawPointer.IndexOf('/', pos);
            var end = nextSlash < 0 ? rawPointer.Length : nextSlash;
            var slice = rawPointer.AsSpan(pos, end - pos);

            if (!TryUnescapeSegment(slice, out var decoded))
            {
                segments = [];
                return false;
            }

            result[segIndex++] = new CompiledPointerSegment(decoded);
            pos = end + 1;
        }

        segments = result;
        return true;
    }

    private static bool TryUnescapeSegment(ReadOnlySpan<char> rawSegment, out string decoded)
    {
        var firstTilde = rawSegment.IndexOf('~');
        if (firstTilde < 0)
        {
            decoded = rawSegment.Length == 0 ? string.Empty : rawSegment.ToString();
            return true;
        }

        char[]? rented = null;
        var buffer = rawSegment.Length <= 256
            ? stackalloc char[256]
            : (rented = ArrayPool<char>.Shared.Rent(rawSegment.Length)).AsSpan(0, rawSegment.Length);
        try
        {
            var write = 0;
            for (var i = 0; i < rawSegment.Length; i++)
            {
                var ch = rawSegment[i];
                if (ch == '~')
                {
                    if (i + 1 >= rawSegment.Length)
                    {
                        decoded = string.Empty;
                        return false;
                    }

                    var next = rawSegment[++i];
                    if (next == '0')
                    {
                        buffer[write++] = '~';
                    }
                    else if (next == '1')
                    {
                        buffer[write++] = '/';
                    }
                    else
                    {
                        decoded = string.Empty;
                        return false;
                    }
                }
                else
                {
                    buffer[write++] = ch;
                }
            }

            decoded = new string(buffer[..write]);
            return true;
        }
        finally
        {
            if (rented is not null)
            {
                ArrayPool<char>.Shared.Return(rented);
            }
        }
    }

    /// <summary>
    /// Parses an RFC 6901 array-index token: <c>"0"</c> or <c>[1-9][0-9]*</c> fitting in <see cref="int"/>.
    /// Rejects leading zeros (<c>"00"</c>, <c>"01"</c>), signs, whitespace, and <c>"-"</c>.
    /// </summary>
    internal static int TryParseRfc6901ArrayIndex(ReadOnlySpan<char> token)
    {
        if (token.Length == 0)
        {
            return -1;
        }

        if (token.Length == 1)
        {
            var d = token[0] - '0';
            return (uint)d <= 9u ? d : -1;
        }

        var first = token[0] - '0';
        if (first < 1 || first > 9)
        {
            return -1;
        }

        long value = first;
        for (var i = 1; i < token.Length; i++)
        {
            var d = token[i] - '0';
            if ((uint)d > 9u)
            {
                return -1;
            }

            value = (value * 10) + d;
            if (value > int.MaxValue)
            {
                return -1;
            }
        }

        return (int)value;
    }
}
