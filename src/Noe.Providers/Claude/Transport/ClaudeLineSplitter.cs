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
    private byte[] _buffer;
    private int _length;
    private long _discarded = -1;

    public ClaudeLineSplitter(int maxLineBytes)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxLineBytes);
        _maxLineBytes = maxLineBytes;
        _buffer = new byte[Math.Min(maxLineBytes, 16 * 1024)];
    }

    /// <summary>Consumes <paramref name="chunk"/> and appends every completed line to <paramref name="output"/>.</summary>
    public void Push(ReadOnlySpan<byte> chunk, List<ClaudeStreamLine> output)
    {
        ArgumentNullException.ThrowIfNull(output);
        while (!chunk.IsEmpty)
        {
            int newline = chunk.IndexOf((byte)'\n');
            var segment = newline < 0 ? chunk : chunk[..newline];
            Append(segment);
            if (newline < 0)
                return;
            Complete(output);
            chunk = chunk[(newline + 1)..];
        }
    }

    /// <summary>Flushes an unterminated final line at EOF.</summary>
    public void Finish(List<ClaudeStreamLine> output)
    {
        ArgumentNullException.ThrowIfNull(output);
        if (_length > 0 || _discarded >= 0)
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
        if ((long)_length + segment.Length > _maxLineBytes)
        {
            _discarded = (long)_length + segment.Length;
            _length = 0;
            return;
        }
        if (_length + segment.Length > _buffer.Length)
            Array.Resize(ref _buffer, Math.Min(_maxLineBytes, Math.Max(_buffer.Length * 2, _length + segment.Length)));
        segment.CopyTo(_buffer.AsSpan(_length));
        _length += segment.Length;
    }

    private void Complete(List<ClaudeStreamLine> output)
    {
        if (_discarded >= 0)
        {
            output.Add(ClaudeStreamLine.TooLong(_discarded));
            _discarded = -1;
            _length = 0;
            return;
        }
        int length = _length;
        if (length > 0 && _buffer[length - 1] == (byte)'\r')
            length--;
        _length = 0;
        if (length == 0)
            return;
        output.Add(new ClaudeStreamLine(Utf8.GetString(_buffer, 0, length), length, false));
    }
}
