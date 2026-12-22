using System.Security.Cryptography;
using Noe.Data.Journals;
using Noe.Primitives;

namespace Noe.Mesh.Replication;

/// <summary>
/// Verifies streaming SHA-256 digest and exact byte length while <see cref="AttachmentCasStore.StageAsync"/>
/// reads content. Throws <see cref="InvalidDataException"/> BEFORE returning EOF so tampered blobs are
/// never renamed into the CAS directory and <c>.tmp/</c> files are cleaned up automatically.
/// </summary>
internal sealed class DigestVerifyingReadStream : Stream
{
    private readonly Stream _inner;
    private readonly Sha256Digest _expectedDigest;
    private readonly long _expectedLength;
    private readonly IncrementalHash _hash;
    private long _bytesRead;

    public DigestVerifyingReadStream(Stream inner, Sha256Digest expectedDigest, long expectedLength)
    {
        _inner = inner;
        _expectedDigest = expectedDigest;
        _expectedLength = expectedLength;
        _hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
    }

    public override bool CanRead => _inner.CanRead;
    public override bool CanSeek => false;
    public override bool CanWrite => false;
    public override long Length => _inner.CanSeek ? _inner.Length : _expectedLength;
    public override long Position
    {
        get => _bytesRead;
        set => throw new NotSupportedException();
    }

    // Probe one byte past the declared end so an oversized stream fails immediately.
    private int LimitRead(int count) => (int)Math.Min(count, _expectedLength - _bytesRead + 1);

    public override int Read(byte[] buffer, int offset, int count)
    {
        int read = _inner.Read(buffer, offset, LimitRead(count));
        ProcessRead(buffer.AsSpan(offset, read), read);
        return read;
    }

    public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
    {
        int read = await _inner.ReadAsync(buffer[..LimitRead(buffer.Length)], cancellationToken).ConfigureAwait(false);
        ProcessRead(buffer.Span[..read], read);
        return read;
    }

    public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
        ReadAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();

    private void ProcessRead(ReadOnlySpan<byte> chunk, int read)
    {
        if (read > 0)
        {
            // The declared length is already capped by both the configured and hard limits.
            // Reject the first excess read before CopyToAsync can write it to disk.
            if (read > _expectedLength - _bytesRead)
                throw new InvalidDataException($"Attachment exceeds declared length of {_expectedLength} bytes.");
            _hash.AppendData(chunk);
            _bytesRead += read;
            return;
        }

        if (_bytesRead != _expectedLength)
        {
            throw new InvalidDataException(
                $"Attachment length mismatch: expected {_expectedLength} bytes, received {_bytesRead} bytes.");
        }

        Span<byte> digestBytes = stackalloc byte[32];
        _hash.GetHashAndReset(digestBytes);
        var actual = new Sha256Digest(Convert.ToHexStringLower(digestBytes));
        if (actual != _expectedDigest)
        {
            throw new InvalidDataException(
                $"Attachment SHA-256 mismatch: expected '{_expectedDigest.Value}', computed '{actual.Value}'.");
        }
    }

    public override void Flush() => throw new NotSupportedException();
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

    protected override void Dispose(bool disposing)
    {
        if (disposing)
            _hash.Dispose();
        base.Dispose(disposing);
    }
}

internal sealed class BoundedReadStream : Stream
{
    private readonly Stream _inner;
    private readonly long _limit;
    private long _position;

    public BoundedReadStream(Stream inner, long limit)
    {
        _inner = inner;
        _limit = limit;
    }

    public override bool CanRead => true;
    public override bool CanSeek => false;
    public override bool CanWrite => false;
    public override long Length => _limit;
    public override long Position
    {
        get => _position;
        set => throw new NotSupportedException();
    }

    public override int Read(byte[] buffer, int offset, int count)
    {
        long remaining = _limit - _position;
        if (remaining <= 0)
            return 0;
        int toRead = (int)Math.Min(count, remaining);
        int read = _inner.Read(buffer, offset, toRead);
        _position += read;
        return read;
    }

    public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
    {
        long remaining = _limit - _position;
        if (remaining <= 0)
            return 0;
        int toRead = (int)Math.Min(buffer.Length, remaining);
        int read = await _inner.ReadAsync(buffer[..toRead], cancellationToken).ConfigureAwait(false);
        _position += read;
        return read;
    }

    public override void Flush() => throw new NotSupportedException();
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

    protected override void Dispose(bool disposing)
    {
        if (disposing)
            _inner.Dispose();
        base.Dispose(disposing);
    }

    public override async ValueTask DisposeAsync()
    {
        await _inner.DisposeAsync().ConfigureAwait(false);
        await base.DisposeAsync().ConfigureAwait(false);
    }
}

internal sealed class ReadOnlyMemoryStream(ReadOnlyMemory<byte> memory) : Stream
{
    private int _position;

    public override bool CanRead => true;
    public override bool CanSeek => true;
    public override bool CanWrite => false;
    public override long Length => memory.Length;
    public override long Position
    {
        get => _position;
        set
        {
            if (value < 0 || value > memory.Length)
                throw new ArgumentOutOfRangeException(nameof(value));
            _position = (int)value;
        }
    }

    public override int Read(byte[] buffer, int offset, int count) =>
        Read(buffer.AsSpan(offset, count));

    public override int Read(Span<byte> buffer)
    {
        int available = memory.Length - _position;
        if (available <= 0 || buffer.IsEmpty)
            return 0;

        int toCopy = Math.Min(available, buffer.Length);
        memory.Span.Slice(_position, toCopy).CopyTo(buffer);
        _position += toCopy;
        return toCopy;
    }

    public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) =>
        cancellationToken.IsCancellationRequested
            ? ValueTask.FromCanceled<int>(cancellationToken)
            : ValueTask.FromResult(Read(buffer.Span));

    public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
        cancellationToken.IsCancellationRequested
            ? Task.FromCanceled<int>(cancellationToken)
            : Task.FromResult(Read(buffer.AsSpan(offset, count)));

    public override long Seek(long offset, SeekOrigin origin)
    {
        long target = origin switch
        {
            SeekOrigin.Begin => offset,
            SeekOrigin.Current => _position + offset,
            SeekOrigin.End => memory.Length + offset,
            _ => throw new ArgumentOutOfRangeException(nameof(origin))
        };
        if (target < 0 || target > memory.Length)
            throw new IOException("Attempted to seek outside the memory stream bounds.");
        _position = (int)target;
        return _position;
    }

    public override void Flush() { }
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
}
