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

    private PooledByteBufferWriter(bool rentBuffer)
    {
        if (rentBuffer)
            _buffer = ArrayPool<byte>.Shared.Rent(1024);
    }

    /// <summary>Creates a reusable writer with no initial rented array; call <see cref="Prepare"/> before writing.</summary>
    internal static PooledByteBufferWriter CreateReusable() => new(rentBuffer: false);

    public int WrittenCount => _written;

    public ReadOnlySpan<byte> WrittenSpan => Buffer.AsSpan(0, _written);

    public ReadOnlyMemory<byte> WrittenMemory => Buffer.AsMemory(0, _written);

    public void Clear() => _written = 0;

    /// <summary>Resets the write cursor and ensures a rented buffer of at least <paramref name="initialCapacity"/> bytes.</summary>
    internal void Prepare(int initialCapacity)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(initialCapacity);
        _written = 0;

        byte[]? buffer = _buffer;
        if (buffer is null)
        {
            _buffer = ArrayPool<byte>.Shared.Rent(initialCapacity);
        }
        else if (buffer.Length < initialCapacity)
        {
            _buffer = ArrayPool<byte>.Shared.Rent(initialCapacity);
            ArrayPool<byte>.Shared.Return(buffer);
        }
    }

    /// <summary>Resets the write cursor and returns the backing array to the pool if it exceeds <paramref name="maxRetainedCapacity"/>.</summary>
    internal void ResetOrShed(int maxRetainedCapacity)
    {
        _written = 0;
        byte[]? buffer = _buffer;
        if (buffer is not null && buffer.Length > maxRetainedCapacity)
        {
            _buffer = null;
            ArrayPool<byte>.Shared.Return(buffer);
        }
    }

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
    public byte[] ToArray()
    {
        ReadOnlySpan<byte> span = WrittenSpan;
        return span.IsEmpty ? [] : span.ToArray();
    }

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
