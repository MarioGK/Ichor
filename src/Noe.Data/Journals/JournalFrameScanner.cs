using System.Buffers;
using Noe.Primitives;

namespace Noe.Data.Journals;

internal readonly record struct ScannedJournalLine(
    ReadOnlyMemory<byte> LineBytesWithoutNewline,
    int TotalConsumedBytes,
    bool HasNewline,
    bool ExceededMaxLength);

/// <summary>
/// Sequential buffered line scanner backed by <see cref="ArrayPool{T}"/> that scans JSONL frames from a
/// <see cref="FileStream"/> without per-line seeks, <see cref="MemoryStream"/> allocations, or <c>ToArray()</c> copies.
/// </summary>
internal sealed class BufferedJournalLineScanner : IDisposable
{
    private const int MinBufferSize = 4_096;
    private const int InitialMaxBufferSize = 65_536;

    private readonly FileStream _stream;
    private readonly long _limitOffset;
    private readonly int _maxLineBytes;
    private byte[]? _buffer;
    private int _bufferedStart;
    private int _bufferedEnd;
    private long _streamPosition;
    private bool _eof;

    public BufferedJournalLineScanner(FileStream stream, long startOffset, long limitOffset, int maxLineBytes)
    {
        ArgumentNullException.ThrowIfNull(stream);
        _stream = stream;
        _limitOffset = limitOffset;
        _maxLineBytes = maxLineBytes;
        _streamPosition = startOffset;

        if (_stream.Position != startOffset)
            _stream.Seek(startOffset, SeekOrigin.Begin);

        long totalRange = Math.Max(0, limitOffset - startOffset);
        int initialSize = (int)Math.Clamp(totalRange, MinBufferSize, InitialMaxBufferSize);
        _buffer = ArrayPool<byte>.Shared.Rent(initialSize);
    }

    /// <summary>
    /// Reads the next newline-delimited frame line up to the configured limit.
    /// The returned <see cref="ScannedJournalLine.LineBytesWithoutNewline"/> slice remains valid until the next
    /// <see cref="ReadNextLineAsync"/> call or <see cref="Dispose"/>.
    /// </summary>
    public async ValueTask<ScannedJournalLine> ReadNextLineAsync(CancellationToken ct)
    {
        var buffer = _buffer ?? throw new ObjectDisposedException(nameof(BufferedJournalLineScanner));

        long lineStart = _streamPosition - (_bufferedEnd - _bufferedStart);
        long maxAvailable = _limitOffset - lineStart;
        if (maxAvailable <= 0)
            return default;

        int scanCap = (int)Math.Min(maxAvailable, _maxLineBytes);
        int scanned = 0;

        while (true)
        {
            int availableInBuffer = _bufferedEnd - _bufferedStart;
            int searchable = Math.Min(availableInBuffer, scanCap);
            if (searchable > scanned)
            {
                int nlRel = buffer.AsSpan(_bufferedStart + scanned, searchable - scanned).IndexOf((byte)'\n');
                if (nlRel >= 0)
                {
                    int lineLenWithoutNl = scanned + nlRel;
                    int totalConsumed = lineLenWithoutNl + 1;
                    var lineMemory = buffer.AsMemory(_bufferedStart, lineLenWithoutNl);
                    _bufferedStart += totalConsumed;
                    return new ScannedJournalLine(lineMemory, totalConsumed, HasNewline: true, ExceededMaxLength: false);
                }

                scanned = searchable;
            }

            if (scanned >= scanCap || _eof)
            {
                bool exceeded = scanned == _maxLineBytes && maxAvailable > _maxLineBytes;
                var lineMemory = buffer.AsMemory(_bufferedStart, scanned);
                _bufferedStart += scanned;
                return new ScannedJournalLine(lineMemory, scanned, HasNewline: false, ExceededMaxLength: exceeded);
            }

            long remainingInLimit = _limitOffset - _streamPosition;
            if (remainingInLimit <= 0)
            {
                _eof = true;
                continue;
            }

            if (_bufferedStart > 0)
            {
                int live = _bufferedEnd - _bufferedStart;
                if (live > 0)
                    Buffer.BlockCopy(buffer, _bufferedStart, buffer, 0, live);
                _bufferedStart = 0;
                _bufferedEnd = live;
            }

            if (_bufferedEnd == buffer.Length)
            {
                long doubled = Math.Min((long)buffer.Length * 2, _maxLineBytes);
                int targetSize = (int)Math.Max(doubled, _bufferedEnd + 1);
                var next = ArrayPool<byte>.Shared.Rent(targetSize);
                Buffer.BlockCopy(buffer, 0, next, 0, _bufferedEnd);
                ArrayPool<byte>.Shared.Return(buffer);
                _buffer = next;
                buffer = next;
            }

            int toRead = (int)Math.Min(buffer.Length - _bufferedEnd, remainingInLimit);
            int read = await _stream.ReadAsync(buffer.AsMemory(_bufferedEnd, toRead), ct).ConfigureAwait(false);
            if (read == 0)
            {
                _eof = true;
                continue;
            }

            _bufferedEnd += read;
            _streamPosition += read;
        }
    }

    public void Dispose()
    {
        var buffer = _buffer;
        if (buffer is not null)
        {
            _buffer = null;
            ArrayPool<byte>.Shared.Return(buffer);
        }
    }
}

/// <summary>
/// Frame scanning, chunk verification, and exact byte-read utilities for <see cref="ThreadJournalStore"/>.
/// </summary>
internal static class JournalFrameScanner
{
    public static List<StoredJournalFrame> ParseAndVerifyBuffer(
        ReadOnlyMemory<byte> chunkBytes,
        JournalGeneration expectedGeneration,
        long startByteOffset,
        long expectedFirstSeq,
        Sha256Digest expectedFirstPrevSha256,
        OwnerEpoch? expectedEpoch,
        OwnerEpoch? maxAllowedEpoch,
        int maxFrameLineBytes)
    {
        var results = new List<StoredJournalFrame>();
        ReadOnlySpan<byte> span = chunkBytes.Span;
        int pos = 0;
        long cursor = startByteOffset;
        long expectedSeq = expectedFirstSeq;
        var expectedPrev = expectedFirstPrevSha256;

        while (pos < span.Length)
        {
            int newlineRel = span[pos..].IndexOf((byte)'\n');
            if (newlineRel < 0)
            {
                throw new JournalVerificationException(
                    JournalQuarantineReason.TruncatedLine,
                    $"Unterminated frame in chunk at byte offset {cursor}.");
            }

            if (newlineRel + 1 > maxFrameLineBytes)
            {
                throw new JournalVerificationException(
                    JournalQuarantineReason.InvalidSchema,
                    $"Frame line length ({newlineRel + 1} bytes) exceeds maximum ({maxFrameLineBytes} bytes).");
            }

            var lineWithoutNewline = chunkBytes.Slice(pos, newlineRel);
            var parsed = JournalFrameCodec.TryParseAndVerifyLine(
                lineWithoutNewline,
                expectedGeneration,
                expectedSeq,
                expectedPrev,
                expectedEpoch,
                maxAllowedEpoch);

            if (!parsed.IsValid)
            {
                throw new JournalVerificationException(
                    parsed.FailureReason,
                    parsed.FailureDetail ?? $"Frame verification failed at seq {expectedSeq}.");
            }

            long byteEnd = checked(cursor + newlineRel + 1);
            results.Add(new StoredJournalFrame(parsed.Frame!, cursor, byteEnd, parsed.LineDigest));

            pos += newlineRel + 1;
            cursor = byteEnd;
            expectedSeq++;
            expectedPrev = parsed.LineDigest;
        }

        return results;
    }

    public static async ValueTask ReadExactlyBytesAsync(FileStream stream, byte[] destination, CancellationToken ct)
    {
        int totalRead = 0;
        while (totalRead < destination.Length)
        {
            int read = await stream.ReadAsync(destination.AsMemory(totalRead), ct).ConfigureAwait(false);
            if (read == 0)
                throw new EndOfStreamException($"Unexpected EOF after reading {totalRead} of {destination.Length} bytes.");
            totalRead += read;
        }
    }
}
