using System.Buffers;
using System.Buffers.Binary;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using Noe.Primitives;
using Noe.Primitives.Serialization;

[assembly: InternalsVisibleTo("Noe.Benchmarks")]

namespace Noe.Mesh.Replication;

/// <summary>
/// Compact binary framing codec for <c>PeerStream.Journals</c> RPC payloads:
/// <c>[1 byte kind][4 bytes LE headerJsonLen][headerJson UTF-8][raw binary payload]</c>.
/// Avoids base64 bloat for journal chunks and attachment blobs.
/// </summary>
internal static class JournalReplicationCodec
{
    private const int PrefixSize = 5;
    private const int MaxHeaderBytes = 256 * 1024;
    private const int StreamReadChunkSize = 64 * 1024;

    private static readonly JsonTypeInfo<ReplicationHeader> HeaderTypeInfo =
        (JsonTypeInfo<ReplicationHeader>)NoeJsonConventions.Options.GetTypeInfo(typeof(ReplicationHeader));

    private static readonly JsonWriterOptions HeaderWriterOptions = new()
    {
        Indented = NoeJsonConventions.Options.WriteIndented,
        Encoder = NoeJsonConventions.Options.Encoder,
        SkipValidation = true
    };

    [ThreadStatic]
    private static PooledHeaderWriter? t_headerWriter;

    public static byte[] Encode(ReplicationMessageKind kind, ReplicationHeader header, ReadOnlySpan<byte> payload = default)
    {
        ArgumentNullException.ThrowIfNull(header);

        var writer = RentHeaderWriter();
        try
        {
            writer.Begin();
            JsonSerializer.Serialize(writer.JsonWriter, header, HeaderTypeInfo);
            writer.JsonWriter.Flush();

            int headerLen = writer.WrittenCount;
            if (headerLen > MaxHeaderBytes)
                throw new InvalidOperationException($"Replication header ({headerLen} bytes) exceeds maximum ({MaxHeaderBytes} bytes).");

            var buffer = GC.AllocateUninitializedArray<byte>(checked(PrefixSize + headerLen + payload.Length));
            buffer[0] = (byte)kind;
            BinaryPrimitives.WriteInt32LittleEndian(buffer.AsSpan(1, 4), headerLen);
            writer.WrittenSpan.CopyTo(buffer.AsSpan(PrefixSize));
            if (!payload.IsEmpty)
                payload.CopyTo(buffer.AsSpan(PrefixSize + headerLen));

            return buffer;
        }
        finally
        {
            ReturnHeaderWriter(writer);
        }
    }

    /// <summary>
    /// Encodes a replication message whose binary payload is streamed directly from <paramref name="payloadStream"/>
    /// into the single wire frame buffer while optionally verifying its exact length and SHA-256 digest.
    /// Avoids allocating an intermediate <c>new byte[stream.Length]</c> LOH buffer and double-copying the payload.
    /// Returns <see langword="null"/> if the stream ends early, contains unexpected trailing bytes, or fails digest verification.
    /// </summary>
    public static async ValueTask<byte[]?> EncodeFromStreamAsync(
        ReplicationMessageKind kind,
        ReplicationHeader header,
        Stream payloadStream,
        long payloadLength,
        Sha256Digest? expectedDigest,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(header);
        ArgumentNullException.ThrowIfNull(payloadStream);
        ArgumentOutOfRangeException.ThrowIfNegative(payloadLength);
        if (payloadLength > Array.MaxLength - PrefixSize - MaxHeaderBytes)
            throw new InvalidOperationException($"Replication payload ({payloadLength} bytes) exceeds maximum array size.");

        byte[] buffer;
        int payloadOffset;
        var writer = RentHeaderWriter();
        try
        {
            writer.Begin();
            JsonSerializer.Serialize(writer.JsonWriter, header, HeaderTypeInfo);
            writer.JsonWriter.Flush();

            int headerLen = writer.WrittenCount;
            if (headerLen > MaxHeaderBytes)
                throw new InvalidOperationException($"Replication header ({headerLen} bytes) exceeds maximum ({MaxHeaderBytes} bytes).");

            payloadOffset = PrefixSize + headerLen;
            buffer = GC.AllocateUninitializedArray<byte>(checked(payloadOffset + (int)payloadLength));
            buffer[0] = (byte)kind;
            BinaryPrimitives.WriteInt32LittleEndian(buffer.AsSpan(1, 4), headerLen);
            writer.WrittenSpan.CopyTo(buffer.AsSpan(PrefixSize));
        }
        finally
        {
            ReturnHeaderWriter(writer);
        }

        using var hash = expectedDigest.HasValue ? IncrementalHash.CreateHash(HashAlgorithmName.SHA256) : null;
        int remaining = (int)payloadLength;
        int writePos = payloadOffset;

        while (remaining > 0)
        {
            int toRead = Math.Min(remaining, StreamReadChunkSize);
            int read = await payloadStream.ReadAsync(buffer.AsMemory(writePos, toRead), ct).ConfigureAwait(false);
            if (read == 0)
                return null;

            hash?.AppendData(buffer.AsSpan(writePos, read));
            writePos += read;
            remaining -= read;
        }

        // Verify the stream has no unexpected trailing bytes past the declared payload length.
        var probe = ArrayPool<byte>.Shared.Rent(1);
        try
        {
            int extra = await payloadStream.ReadAsync(probe.AsMemory(0, 1), ct).ConfigureAwait(false);
            if (extra > 0)
                return null;
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(probe);
        }

        if (hash is not null)
        {
            Span<byte> digestBytes = stackalloc byte[32];
            hash.GetHashAndReset(digestBytes);
            var actual = new Sha256Digest(Convert.ToHexStringLower(digestBytes));
            if (actual != expectedDigest!.Value)
                return null;
        }

        return buffer;
    }

    public static bool TryDecode(ReadOnlyMemory<byte> bytes, out DecodedReplicationMessage? message, out string? error)
    {
        message = null;
        error = null;

        if (bytes.Length < PrefixSize)
        {
            error = $"Replication frame too short ({bytes.Length} bytes).";
            return false;
        }

        var span = bytes.Span;
        var kind = (ReplicationMessageKind)span[0];
        if (kind < ReplicationMessageKind.QueryTipRequest || kind > ReplicationMessageKind.PutAttachmentResponse)
        {
            error = $"Unknown replication message kind '{span[0]}'.";
            return false;
        }

        int headerLen = BinaryPrimitives.ReadInt32LittleEndian(span.Slice(1, 4));
        if (headerLen <= 0 || headerLen > MaxHeaderBytes || PrefixSize + headerLen > bytes.Length)
        {
            error = $"Invalid replication header length {headerLen} for frame size {bytes.Length}.";
            return false;
        }

        ReplicationHeader? header;
        try
        {
            header = JsonSerializer.Deserialize(
                span.Slice(PrefixSize, headerLen),
                HeaderTypeInfo);
        }
        catch (JsonException ex)
        {
            error = $"Malformed replication header JSON: {ex.Message}";
            return false;
        }

        if (header is null)
        {
            error = "Replication header deserialized to null.";
            return false;
        }

        var payload = bytes[(PrefixSize + headerLen)..];
        message = new DecodedReplicationMessage(kind, header, payload);
        return true;
    }

    private static PooledHeaderWriter RentHeaderWriter()
    {
        var writer = t_headerWriter;
        if (writer is not null)
        {
            t_headerWriter = null;
            return writer;
        }

        return new PooledHeaderWriter();
    }

    private static void ReturnHeaderWriter(PooledHeaderWriter writer)
    {
        writer.End();
        t_headerWriter ??= writer;
    }

    private sealed class PooledHeaderWriter : IBufferWriter<byte>
    {
        private const int InitialCapacity = 1024;

        private byte[]? _buffer;
        private int _written;

        public Utf8JsonWriter JsonWriter { get; }

        public PooledHeaderWriter()
        {
            JsonWriter = new Utf8JsonWriter(this, HeaderWriterOptions);
        }

        public int WrittenCount => _written;

        public ReadOnlySpan<byte> WrittenSpan => _buffer.AsSpan(0, _written);

        public void Begin()
        {
            _buffer = ArrayPool<byte>.Shared.Rent(InitialCapacity);
            _written = 0;
            JsonWriter.Reset(this);
        }

        public void End()
        {
            JsonWriter.Reset(this);
            var buffer = _buffer;
            _buffer = null;
            _written = 0;
            if (buffer is not null)
                ArrayPool<byte>.Shared.Return(buffer);
        }

        public void Advance(int count) => _written += count;

        public Memory<byte> GetMemory(int sizeHint = 0)
        {
            EnsureCapacity(sizeHint);
            return _buffer.AsMemory(_written);
        }

        public Span<byte> GetSpan(int sizeHint = 0)
        {
            EnsureCapacity(sizeHint);
            return _buffer.AsSpan(_written);
        }

        private void EnsureCapacity(int sizeHint)
        {
            int needed = sizeHint <= 0 ? 256 : sizeHint;
            var buffer = _buffer!;
            if (buffer.Length - _written >= needed)
                return;

            int newSize = Math.Max(buffer.Length * 2, _written + needed);
            var next = ArrayPool<byte>.Shared.Rent(newSize);
            buffer.AsSpan(0, _written).CopyTo(next);
            ArrayPool<byte>.Shared.Return(buffer);
            _buffer = next;
        }
    }
}
