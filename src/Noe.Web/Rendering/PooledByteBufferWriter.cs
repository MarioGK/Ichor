using System.Buffers;
using Noe.Contracts.Ui;

namespace Noe.Web.Rendering;

/// <summary>
/// Growable <see cref="IBufferWriter{T}"/> over <see cref="ArrayPool{T}.Shared"/> arrays. The written bytes can be
/// handed off without a copy as a <see cref="PooledHtml"/> (<see cref="DetachToPooledHtml"/>), which returns the
/// array to the pool when it is disposed.
/// </summary>
public sealed class PooledByteBufferWriter : IBufferWriter<byte>, IDisposable
{
    private const int MinimumGrowth = 256;

    private byte[]? _buffer;
    private int _written;

    public PooledByteBufferWriter(int initialCapacity = 1024)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(initialCapacity);
        _buffer = ArrayPool<byte>.Shared.Rent(initialCapacity);
    }

    public int WrittenCount => _written;

    public ReadOnlySpan<byte> WrittenSpan => Buffer.AsSpan(0, _written);

    public ReadOnlyMemory<byte> WrittenMemory => Buffer.AsMemory(0, _written);

    public void Clear() => _written = 0;

    public void Advance(int count)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(count);
        if (_written > Buffer.Length - count)
            throw new InvalidOperationException("Cannot advance past the end of the buffer.");
        _written += count;
    }

    public Memory<byte> GetMemory(int sizeHint = 0)
    {
        EnsureCapacity(sizeHint);
        return Buffer.AsMemory(_written);
    }

    public Span<byte> GetSpan(int sizeHint = 0)
    {
        EnsureCapacity(sizeHint);
        return Buffer.AsSpan(_written);
    }

    /// <summary>Transfers ownership of the rented array to a <see cref="PooledHtml"/>; this writer becomes empty.</summary>
    public PooledHtml DetachToPooledHtml()
    {
        byte[] buffer = Buffer;
        int length = _written;
        _buffer = null;
        _written = 0;

        if (length == 0)
        {
            ArrayPool<byte>.Shared.Return(buffer);
            return PooledHtml.Empty;
        }

        return PooledHtml.Rent(buffer, length);
    }

    /// <summary>Copies the written bytes into a new exact-size array (for long-lived immutable caching).</summary>
    public byte[] ToArray() => WrittenSpan.ToArray();

    public void Dispose()
    {
        byte[]? buffer = _buffer;
        _buffer = null;
        _written = 0;
        if (buffer is not null)
            ArrayPool<byte>.Shared.Return(buffer);
    }

    private byte[] Buffer => _buffer ?? throw new ObjectDisposedException(nameof(PooledByteBufferWriter));

    private void EnsureCapacity(int sizeHint)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(sizeHint);
        byte[] buffer = Buffer;
        if (sizeHint == 0)
            sizeHint = 1;

        int available = buffer.Length - _written;
        if (sizeHint <= available)
            return;

        int growBy = Math.Max(sizeHint - available, Math.Max(buffer.Length, MinimumGrowth));
        long newSize = (long)buffer.Length + growBy;
        if (newSize > Array.MaxLength)
        {
            newSize = (long)_written + sizeHint;
            if (newSize > Array.MaxLength)
                throw new OutOfMemoryException("Rendered fragment exceeds the maximum array length.");
        }

        byte[] next = ArrayPool<byte>.Shared.Rent((int)newSize);
        buffer.AsSpan(0, _written).CopyTo(next);
        _buffer = next;
        ArrayPool<byte>.Shared.Return(buffer);
    }
}
