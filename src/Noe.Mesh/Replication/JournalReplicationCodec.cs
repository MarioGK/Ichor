using System.Buffers.Binary;
using System.Text.Json;
using Noe.Primitives.Serialization;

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

    public static byte[] Encode(ReplicationMessageKind kind, ReplicationHeader header, ReadOnlySpan<byte> payload = default)
    {
        ArgumentNullException.ThrowIfNull(header);
        var headerBytes = JsonSerializer.SerializeToUtf8Bytes(header, NoeJsonConventions.Options);
        if (headerBytes.Length > MaxHeaderBytes)
            throw new InvalidOperationException($"Replication header ({headerBytes.Length} bytes) exceeds maximum ({MaxHeaderBytes} bytes).");

        var buffer = new byte[PrefixSize + headerBytes.Length + payload.Length];
        buffer[0] = (byte)kind;
        BinaryPrimitives.WriteInt32LittleEndian(buffer.AsSpan(1, 4), headerBytes.Length);
        headerBytes.CopyTo(buffer.AsSpan(PrefixSize));
        if (!payload.IsEmpty)
            payload.CopyTo(buffer.AsSpan(PrefixSize + headerBytes.Length));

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
        if (!Enum.IsDefined(kind))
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
            header = JsonSerializer.Deserialize<ReplicationHeader>(
                span.Slice(PrefixSize, headerLen),
                NoeJsonConventions.Options);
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
}
