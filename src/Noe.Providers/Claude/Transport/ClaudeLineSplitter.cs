using System.Buffers;
using System.Text;

namespace Noe.Providers.Claude.Transport;

/// <summary>
/// Splits a UTF-8 byte stream into LF-delimited lines with a hard per-line ceiling. A line longer than the ceiling is
/// discarded as it streams (memory stays bounded) and surfaces as a single <see cref="ClaudeStreamLine.TooLong"/>.
/// A trailing CR is stripped and empty lines are skipped.
/// </summary>
public sealed class ClaudeLineSplitter
{
    private static readonly UTF8Encoding Utf8 = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: false);

    private readonly int _maxLineBytes;
    private readonly ArrayBufferWriter<byte> _partial = new();
    private long _discarded = -1;

    public ClaudeLineSplitter(int maxLineBytes)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxLineBytes);
        _maxLineBytes = maxLineBytes;
    }

    /// <summary>Consumes <paramref name="chunk"/> and appends every completed line to <paramref name="output"/>.</summary>
    public void Push(ReadOnlySpan<byte> chunk, List<ClaudeStreamLine> output)
    {
        ArgumentNullException.ThrowIfNull(output);
        while (!chunk.IsEmpty)
        {
            int newline = chunk.IndexOf((byte)'\n');
            var segment = newline < 0 ? chunk : chunk[..newline];
            // Decode complete lines directly from the caller's read buffer.
            if (newline >= 0 && _partial.WrittenCount == 0 && _discarded < 0)
            {
                if (segment.Length > _maxLineBytes)
                    output.Add(ClaudeStreamLine.TooLong(segment.Length));
                else
                    Emit(segment, output);
            }
            else
            {
                Append(segment);
                if (newline < 0)
                    return;
                Complete(output);
            }
            chunk = chunk[(newline + 1)..];
        }
    }

    /// <summary>Flushes an unterminated final line at EOF.</summary>
    public void Finish(List<ClaudeStreamLine> output)
    {
        ArgumentNullException.ThrowIfNull(output);
        if (_partial.WrittenCount > 0 || _discarded >= 0)
            Complete(output);
    }

    private void Append(ReadOnlySpan<byte> segment)
    {
        if (segment.IsEmpty)
            return;
        if (_discarded >= 0)
        {
            _discarded += segment.Length;
            return;
        }
        if ((long)_partial.WrittenCount + segment.Length > _maxLineBytes)
        {
            _discarded = (long)_partial.WrittenCount + segment.Length;
            _partial.ResetWrittenCount();
            return;
        }
        _partial.Write(segment);
    }

    private void Complete(List<ClaudeStreamLine> output)
    {
        if (_discarded >= 0)
        {
            output.Add(ClaudeStreamLine.TooLong(_discarded));
            _discarded = -1;
            return;
        }
        Emit(_partial.WrittenSpan, output);
        _partial.ResetWrittenCount();
    }

    private static void Emit(ReadOnlySpan<byte> line, List<ClaudeStreamLine> output)
    {
        if (!line.IsEmpty && line[^1] == (byte)'\r')
            line = line[..^1];
        if (!line.IsEmpty)
            output.Add(new ClaudeStreamLine(Utf8.GetString(line), line.Length, false));
    }
}
