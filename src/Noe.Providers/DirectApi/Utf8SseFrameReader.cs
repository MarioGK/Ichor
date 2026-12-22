using System.Buffers;
using System.Text;

namespace Noe.Providers.DirectApi;

internal sealed class SseFrameTooLargeException(string message) : IOException(message);

/// <summary>
/// Pooled UTF-8 SSE frame reader with a zero-copy single-line <c>data:</c> fast path,
/// avoiding per-line substring/StringBuilder allocations and UTF-8/UTF-16/UTF-8 round-trips
/// while preserving CRLF/LF/CR framing, multi-line <c>data:</c> joining, and strict line/frame caps.
/// </summary>
internal sealed class Utf8SseFrameReader : IDisposable
{
    private const int DefaultBufferSize = 8192;
    private static ReadOnlySpan<byte> Utf8Bom => [0xEF, 0xBB, 0xBF];

    private readonly Stream _stream;
    private readonly int _maxLineChars;
    private readonly int _maxFrameChars;
    private byte[]? _readBuffer;
    private int _pos;
    private int _len;
    private bool _bomChecked;
    private int _bomMatched;
    private bool _pendingLfAfterCr;
    private bool _eof;

    private byte[]? _lineBuffer;
    private int _lineBufferLen;

    private byte[]? _frameBuffer;
    private int _frameBufferLen;

    private string? _eventName;
    private string? _eventId;
    private bool _hasSingleDataInReadBuffer;
    private int _singleDataStart;
    private int _singleDataLen;
    private bool _hasFrameInFrameBuffer;

    public Utf8SseFrameReader(Stream stream, int maxLineChars, int maxFrameChars)
    {
        _stream = stream;
        _maxLineChars = maxLineChars;
        _maxFrameChars = maxFrameChars;
        _readBuffer = ArrayPool<byte>.Shared.Rent(DefaultBufferSize);
    }

    public string? EventName => _eventName;

    public ReadOnlyMemory<byte> CurrentData => _hasSingleDataInReadBuffer
        ? _readBuffer.AsMemory(_singleDataStart, _singleDataLen)
        : _hasFrameInFrameBuffer
            ? _frameBuffer.AsMemory(0, _frameBufferLen)
            : ReadOnlyMemory<byte>.Empty;

    public SseFrame MaterializeFrame()
    {
        var dataSpan = CurrentData.Span;
        string data;
        if (dataSpan.Length == 0)
        {
            data = string.Empty;
        }
        else if (dataSpan.SequenceEqual("[DONE]"u8))
        {
            data = "[DONE]";
        }
        else
        {
            data = Encoding.UTF8.GetString(dataSpan);
        }

        return new SseFrame(_eventName, _eventId, data);
    }

    public async ValueTask<bool> ReadNextFrameAsync(CancellationToken ct)
    {
        _eventName = null;
        _eventId = null;
        _hasSingleDataInReadBuffer = false;
        _singleDataStart = 0;
        _singleDataLen = 0;
        _hasFrameInFrameBuffer = false;
        _frameBufferLen = 0;

        if (_eof)
        {
            return false;
        }

        while (true)
        {
            ct.ThrowIfCancellationRequested();
            _lineBufferLen = 0;

            while (true)
            {
                if (_pos >= _len)
                {
                    if (_hasSingleDataInReadBuffer)
                    {
                        SpillSingleDataToFrameBuffer();
                    }

                    _len = await _stream.ReadAsync(_readBuffer.AsMemory(), ct).ConfigureAwait(false);
                    _pos = 0;
                    if (_len == 0)
                    {
                        _eof = true;
                        if (!_bomChecked)
                        {
                            _bomChecked = true;
                            if (_bomMatched > 0)
                            {
                                AppendToLineBuffer(Utf8Bom[.._bomMatched], isCompleteLine: true);
                                _bomMatched = 0;
                            }
                        }

                        if (_lineBufferLen > 0)
                        {
                            var finalLine = _lineBuffer.AsSpan(0, _lineBufferLen);
                            if (ExceedsCharLimit(finalLine, _maxLineChars))
                            {
                                throw new SseFrameTooLargeException("SSE frame exceeded maximum size.");
                            }

                            ProcessLine(finalLine, lineInReadBuffer: false, readBufferOffset: 0);
                        }

                        return _hasSingleDataInReadBuffer || _hasFrameInFrameBuffer;
                    }

                    if (!_bomChecked)
                    {
                        var bom = Utf8Bom;
                        while (_pos < _len && _bomMatched < bom.Length)
                        {
                            if (_readBuffer![_pos] == bom[_bomMatched])
                            {
                                _pos++;
                                _bomMatched++;
                            }
                            else
                            {
                                _bomChecked = true;
                                if (_bomMatched > 0)
                                {
                                    AppendToLineBuffer(bom[.._bomMatched], isCompleteLine: false);
                                    _bomMatched = 0;
                                }

                                break;
                            }
                        }

                        if (_bomMatched == bom.Length)
                        {
                            _bomChecked = true;
                            _bomMatched = 0;
                        }

                        if (_pos >= _len)
                        {
                            continue;
                        }
                    }
                }

                if (_pendingLfAfterCr)
                {
                    _pendingLfAfterCr = false;
                    if (_readBuffer![_pos] == (byte)'\n')
                    {
                        _pos++;
                        if (_pos >= _len)
                        {
                            continue;
                        }
                    }
                }

                var start = _pos;
                var searchSpan = _readBuffer.AsSpan(start, _len - start);
                var rel = searchSpan.IndexOfAny((byte)'\n', (byte)'\r');
                if (rel >= 0)
                {
                    var termIndex = start + rel;
                    var termByte = _readBuffer![termIndex];
                    _pos = termIndex + 1;
                    if (termByte == (byte)'\r')
                    {
                        if (_pos < _len)
                        {
                            if (_readBuffer[_pos] == (byte)'\n')
                            {
                                _pos++;
                            }
                        }
                        else
                        {
                            _pendingLfAfterCr = true;
                        }
                    }

                    if (_lineBufferLen == 0)
                    {
                        var lineSpan = _readBuffer.AsSpan(start, rel);
                        if (ExceedsCharLimit(lineSpan, _maxLineChars))
                        {
                            throw new SseFrameTooLargeException("SSE frame exceeded maximum size.");
                        }

                        if (lineSpan.Length == 0)
                        {
                            if (_hasSingleDataInReadBuffer || _hasFrameInFrameBuffer)
                            {
                                return true;
                            }

                            _eventName = null;
                            _eventId = null;
                            break;
                        }

                        ProcessLine(lineSpan, lineInReadBuffer: true, readBufferOffset: start);
                        break;
                    }

                    if (rel > 0)
                    {
                        AppendToLineBuffer(_readBuffer.AsSpan(start, rel), isCompleteLine: true);
                    }
                    else if (ExceedsCharLimit(_lineBuffer.AsSpan(0, _lineBufferLen), _maxLineChars))
                    {
                        throw new SseFrameTooLargeException("SSE frame exceeded maximum size.");
                    }

                    ProcessLine(_lineBuffer.AsSpan(0, _lineBufferLen), lineInReadBuffer: false, readBufferOffset: 0);
                    break;
                }

                AppendToLineBuffer(searchSpan, isCompleteLine: false);
                _pos = _len;
            }
        }
    }

    public async ValueTask<(bool HasFrame, string? SizeError)> ReadNextFrameOrSizeErrorAsync(CancellationToken ct)
    {
        try
        {
            var hasFrame = await ReadNextFrameAsync(ct).ConfigureAwait(false);
            return (hasFrame, null);
        }
        catch (SseFrameTooLargeException ex)
        {
            return (false, ex.Message);
        }
    }

    private void ProcessLine(ReadOnlySpan<byte> line, bool lineInReadBuffer, int readBufferOffset)
    {
        if (line.Length == 0 || line[0] == (byte)':')
        {
            return;
        }

        var colon = line.IndexOf((byte)':');
        ReadOnlySpan<byte> field;
        ReadOnlySpan<byte> value;
        int valueOffsetInLine;
        if (colon < 0)
        {
            field = line;
            value = ReadOnlySpan<byte>.Empty;
            valueOffsetInLine = line.Length;
        }
        else
        {
            field = line[..colon];
            var start = colon + 1;
            if (start < line.Length && line[start] == (byte)' ')
            {
                start++;
            }

            value = line[start..];
            valueOffsetInLine = start;
        }

        if (field.SequenceEqual("data"u8))
        {
            if (!_hasSingleDataInReadBuffer && !_hasFrameInFrameBuffer)
            {
                if (ExceedsCharLimit(value, _maxFrameChars))
                {
                    throw new SseFrameTooLargeException("SSE frame exceeded maximum size.");
                }

                if (lineInReadBuffer)
                {
                    _hasSingleDataInReadBuffer = true;
                    _singleDataStart = readBufferOffset + valueOffsetInLine;
                    _singleDataLen = value.Length;
                }
                else
                {
                    EnsureBufferCapacity(ref _frameBuffer, _frameBufferLen, value.Length);
                    if (value.Length > 0)
                    {
                        value.CopyTo(_frameBuffer);
                    }

                    _frameBufferLen = value.Length;
                    _hasFrameInFrameBuffer = true;
                }
            }
            else
            {
                if (_hasSingleDataInReadBuffer)
                {
                    SpillSingleDataToFrameBuffer();
                }

                var candidateBytes = (long)_frameBufferLen + 1 + value.Length;
                if (candidateBytes > _maxFrameChars)
                {
                    var hardMaxBytes = Math.Min((long)_maxFrameChars * 3, Array.MaxLength);
                    if (candidateBytes > hardMaxBytes)
                    {
                        throw new SseFrameTooLargeException("SSE frame exceeded maximum size.");
                    }

                    var existingChars = Encoding.UTF8.GetCharCount(_frameBuffer.AsSpan(0, _frameBufferLen));
                    var valueChars = Encoding.UTF8.GetCharCount(value);
                    if ((long)existingChars + 1 + valueChars > _maxFrameChars)
                    {
                        throw new SseFrameTooLargeException("SSE frame exceeded maximum size.");
                    }
                }

                EnsureBufferCapacity(ref _frameBuffer, _frameBufferLen, _frameBufferLen + 1 + value.Length);
                _frameBuffer![_frameBufferLen++] = (byte)'\n';
                if (value.Length > 0)
                {
                    value.CopyTo(_frameBuffer.AsSpan(_frameBufferLen));
                    _frameBufferLen += value.Length;
                }
            }
        }
        else if (field.SequenceEqual("event"u8))
        {
            _eventName = ParseEventName(value);
        }
        else if (field.SequenceEqual("id"u8))
        {
            _eventId = value.Length == 0 ? string.Empty : Encoding.UTF8.GetString(value);
        }
    }

    private void AppendToLineBuffer(ReadOnlySpan<byte> chunk, bool isCompleteLine)
    {
        var hadPriorBytes = _lineBufferLen > 0;
        var newLen = (long)_lineBufferLen + chunk.Length;
        var hardMaxBytes = Math.Min((long)_maxLineChars * 3, Array.MaxLength);
        if (newLen > hardMaxBytes)
        {
            throw new SseFrameTooLargeException("SSE frame exceeded maximum size.");
        }

        if (!hadPriorBytes && chunk.Length > _maxLineChars)
        {
            var checkLen = isCompleteLine ? chunk.Length : TrimTrailingIncompleteUtf8(chunk);
            if (checkLen > _maxLineChars && Encoding.UTF8.GetCharCount(chunk[..checkLen]) > _maxLineChars)
            {
                throw new SseFrameTooLargeException("SSE frame exceeded maximum size.");
            }
        }

        EnsureBufferCapacity(ref _lineBuffer, _lineBufferLen, (int)newLen);
        chunk.CopyTo(_lineBuffer.AsSpan(_lineBufferLen));
        _lineBufferLen += chunk.Length;

        if (hadPriorBytes && _lineBufferLen > _maxLineChars)
        {
            var lineSpan = _lineBuffer.AsSpan(0, _lineBufferLen);
            var checkLen = isCompleteLine ? lineSpan.Length : TrimTrailingIncompleteUtf8(lineSpan);
            if (checkLen > _maxLineChars && Encoding.UTF8.GetCharCount(lineSpan[..checkLen]) > _maxLineChars)
            {
                throw new SseFrameTooLargeException("SSE frame exceeded maximum size.");
            }
        }
    }

    private void SpillSingleDataToFrameBuffer()
    {
        EnsureBufferCapacity(ref _frameBuffer, _frameBufferLen, _singleDataLen);
        if (_singleDataLen > 0)
        {
            _readBuffer.AsSpan(_singleDataStart, _singleDataLen).CopyTo(_frameBuffer);
        }

        _frameBufferLen = _singleDataLen;
        _hasSingleDataInReadBuffer = false;
        _hasFrameInFrameBuffer = true;
    }

    private static void EnsureBufferCapacity(ref byte[]? buffer, int currentLen, int required)
    {
        if (buffer is not null && buffer.Length >= required)
        {
            return;
        }

        var nextSize = Math.Max(DefaultBufferSize, required);
        if (buffer is not null)
        {
            nextSize = (int)Math.Min(Math.Max((long)nextSize, (long)buffer.Length * 2), Array.MaxLength);
        }

        var next = ArrayPool<byte>.Shared.Rent(nextSize);
        if (buffer is not null)
        {
            if (currentLen > 0)
            {
                buffer.AsSpan(0, currentLen).CopyTo(next);
            }

            ArrayPool<byte>.Shared.Return(buffer);
        }

        buffer = next;
    }

    private static bool ExceedsCharLimit(ReadOnlySpan<byte> utf8, int maxChars)
    {
        if (utf8.Length <= maxChars)
        {
            return false;
        }

        var hardMaxBytes = Math.Min((long)maxChars * 3, int.MaxValue);
        if (utf8.Length > hardMaxBytes)
        {
            return true;
        }

        return Encoding.UTF8.GetCharCount(utf8) > maxChars;
    }

    private static int TrimTrailingIncompleteUtf8(ReadOnlySpan<byte> span)
    {
        var len = span.Length;
        var back = Math.Min(3, len);
        for (var i = 1; i <= back; i++)
        {
            var b = span[len - i];
            if ((b & 0x80) == 0)
            {
                return len;
            }

            if ((b & 0xC0) != 0x80)
            {
                var expectedLen = (b & 0xE0) == 0xC0 ? 2
                    : (b & 0xF0) == 0xE0 ? 3
                    : (b & 0xF8) == 0xF0 ? 4
                    : 1;
                return i < expectedLen ? len - i : len;
            }
        }

        return len;
    }

    private static string ParseEventName(ReadOnlySpan<byte> value)
    {
        if (value.Length == 0)
        {
            return string.Empty;
        }

        if (value.SequenceEqual("content_block_delta"u8)) return "content_block_delta";
        if (value.SequenceEqual("response.output_text.delta"u8)) return "response.output_text.delta";
        if (value.SequenceEqual("content_block_start"u8)) return "content_block_start";
        if (value.SequenceEqual("content_block_stop"u8)) return "content_block_stop";
        if (value.SequenceEqual("message_start"u8)) return "message_start";
        if (value.SequenceEqual("message_delta"u8)) return "message_delta";
        if (value.SequenceEqual("message_stop"u8)) return "message_stop";
        if (value.SequenceEqual("ping"u8)) return "ping";
        if (value.SequenceEqual("error"u8)) return "error";
        if (value.SequenceEqual("response.created"u8)) return "response.created";
        if (value.SequenceEqual("response.reasoning.delta"u8)) return "response.reasoning.delta";
        if (value.SequenceEqual("response.reasoning_summary_text.delta"u8)) return "response.reasoning_summary_text.delta";
        if (value.SequenceEqual("response.output_item.added"u8)) return "response.output_item.added";
        if (value.SequenceEqual("response.output_item.done"u8)) return "response.output_item.done";
        if (value.SequenceEqual("response.completed"u8)) return "response.completed";
        if (value.SequenceEqual("response.incomplete"u8)) return "response.incomplete";
        if (value.SequenceEqual("response.failed"u8)) return "response.failed";
        if (value.SequenceEqual("stream.aborted"u8)) return "stream.aborted";

        return Encoding.UTF8.GetString(value);
    }

    public void Dispose()
    {
        if (_readBuffer is not null)
        {
            ArrayPool<byte>.Shared.Return(_readBuffer);
            _readBuffer = null;
        }

        if (_lineBuffer is not null)
        {
            ArrayPool<byte>.Shared.Return(_lineBuffer);
            _lineBuffer = null;
        }

        if (_frameBuffer is not null)
        {
            ArrayPool<byte>.Shared.Return(_frameBuffer);
            _frameBuffer = null;
        }
    }
}
