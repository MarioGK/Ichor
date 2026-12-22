using System.Buffers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Noe.Events.Replay;

/// <summary>
/// The durable identity of one host call (Astra B10): <c>sha256(handlerRunId ‖ "\0" ‖ stepKey ‖ "\0" ‖ (itemKey ?? ""))</c>.
/// It deliberately excludes the operation and arguments, so a changed argument can never mint a fresh identity and
/// execute a second side effect: it is caught by <see cref="StoredValidation"/> instead.
/// </summary>
public readonly record struct CallIdentity(string Value)
{
    public static CallIdentity Compute(string handlerRunId, string stepKey, string? itemKey)
    {
        ArgumentException.ThrowIfNullOrEmpty(handlerRunId);
        ArgumentException.ThrowIfNullOrEmpty(stepKey);
        return new(Hashing.Sha256Hex(handlerRunId + "\0" + stepKey + "\0" + (itemKey ?? string.Empty)));
    }

    public override string ToString() => Value;
}

/// <summary>
/// What a replayed call must match to reuse a recorded result: the operation, the canonical digest of its arguments
/// (without <c>stepKey</c>/<c>itemKey</c>) and the digest of the script version that made it.
/// </summary>
public sealed record StoredValidation(string Operation, string CanonicalArgumentDigest, string ScriptDigest)
{
    /// <summary>The names of the fields that differ between the stored and the replayed validation.</summary>
    public IReadOnlyList<string> Differences(StoredValidation replayed)
    {
        var fields = new List<string>(3);
        if (!string.Equals(Operation, replayed.Operation, StringComparison.Ordinal))
        {
            fields.Add(nameof(Operation));
        }

        if (!string.Equals(CanonicalArgumentDigest, replayed.CanonicalArgumentDigest, StringComparison.Ordinal))
        {
            fields.Add(nameof(CanonicalArgumentDigest));
        }

        if (!string.Equals(ScriptDigest, replayed.ScriptDigest, StringComparison.Ordinal))
        {
            fields.Add(nameof(ScriptDigest));
        }

        return fields;
    }
}

/// <summary>Hashing and canonical JSON helpers for the call ledger.</summary>
public static class Hashing
{
    /// <summary>The identity fields excluded from <see cref="StoredValidation.CanonicalArgumentDigest"/>.</summary>
    public static readonly IReadOnlySet<string> IdentityFields = new HashSet<string>(StringComparer.Ordinal) { "stepKey", "itemKey" };

    public static string Sha256Hex(string value)
    {
        ArgumentNullException.ThrowIfNull(value);
        var maxBytes = Encoding.UTF8.GetMaxByteCount(value.Length);
        byte[]? rented = null;
        var buffer = maxBytes <= 256
            ? stackalloc byte[256]
            : (rented = ArrayPool<byte>.Shared.Rent(maxBytes)).AsSpan(0, maxBytes);
        try
        {
            var written = Encoding.UTF8.GetBytes(value.AsSpan(), buffer);
            Span<byte> hash = stackalloc byte[SHA256.HashSizeInBytes];
            SHA256.HashData(buffer[..written], hash);
            return Convert.ToHexStringLower(hash);
        }
        finally
        {
            if (rented is not null)
            {
                ArrayPool<byte>.Shared.Return(rented);
            }
        }
    }

    /// <summary>
    /// Canonical JSON: object keys sorted ordinally at every depth, no insignificant whitespace, numbers in their
    /// shortest round-trip form.
    /// </summary>
    public static string CanonicalJson(JsonNode? node, IReadOnlySet<string>? excludeTopLevel = null)
    {
        using var buffer = new PooledByteBufferWriter(512);
        using (var writer = new Utf8JsonWriter(buffer))
        {
            WriteCanonical(writer, node, excludeTopLevel);
        }

        return Encoding.UTF8.GetString(buffer.WrittenSpan);
    }

    /// <summary>sha256 of the canonical JSON of the call arguments, without the identity fields.</summary>
    public static string CanonicalArgumentDigest(JsonNode? arguments) => CanonicalSha256Hex(arguments, IdentityFields);

    internal static string CanonicalSha256Hex(JsonNode? node, IReadOnlySet<string>? excludeTopLevel = null)
    {
        using var buffer = new PooledByteBufferWriter(512);
        using (var writer = new Utf8JsonWriter(buffer))
        {
            WriteCanonical(writer, node, excludeTopLevel);
        }

        Span<byte> hash = stackalloc byte[SHA256.HashSizeInBytes];
        SHA256.HashData(buffer.WrittenSpan, hash);
        return Convert.ToHexStringLower(hash);
    }

    internal static void WriteCanonical(Utf8JsonWriter writer, JsonNode? node, IReadOnlySet<string>? exclude = null)
    {
        switch (node)
        {
            case null:
                writer.WriteNullValue();
                break;
            case JsonObject obj:
                writer.WriteStartObject();
                var count = obj.Count;
                if (count == 1)
                {
                    foreach (var pair in obj)
                    {
                        if (exclude is not null && exclude.Contains(pair.Key))
                        {
                            continue;
                        }

                        writer.WritePropertyName(pair.Key);
                        WriteCanonical(writer, pair.Value, null);
                    }
                }
                else if (count > 1)
                {
                    var rented = ArrayPool<KeyValuePair<string, JsonNode?>>.Shared.Rent(count);
                    var idx = 0;
                    try
                    {
                        foreach (var pair in obj)
                        {
                            if (exclude is not null && exclude.Contains(pair.Key))
                            {
                                continue;
                            }

                            rented[idx++] = pair;
                        }

                        if (idx > 1)
                        {
                            Array.Sort(rented, 0, idx, OrdinalKeyComparer.Instance);
                        }

                        for (var i = 0; i < idx; i++)
                        {
                            writer.WritePropertyName(rented[i].Key);
                            WriteCanonical(writer, rented[i].Value, null);
                        }
                    }
                    finally
                    {
                        Array.Clear(rented, 0, idx);
                        ArrayPool<KeyValuePair<string, JsonNode?>>.Shared.Return(rented);
                    }
                }

                writer.WriteEndObject();
                break;
            case JsonArray array:
                writer.WriteStartArray();
                foreach (var item in array)
                {
                    WriteCanonical(writer, item, null);
                }

                writer.WriteEndArray();
                break;
            case JsonValue value when value.TryGetValue<double>(out var number) && value.GetValueKind() == JsonValueKind.Number:
                writer.WriteNumberValue(number);
                break;
            default:
                node.WriteTo(writer);
                break;
        }
    }

    private sealed class OrdinalKeyComparer : IComparer<KeyValuePair<string, JsonNode?>>
    {
        public static readonly OrdinalKeyComparer Instance = new();

        public int Compare(KeyValuePair<string, JsonNode?> x, KeyValuePair<string, JsonNode?> y) =>
            string.CompareOrdinal(x.Key, y.Key);
    }
}

/// <summary>Pooled <see cref="IBufferWriter{T}"/> backed by <see cref="ArrayPool{T}.Shared"/> for zero-allocation UTF-8 JSON writing.</summary>
internal sealed class PooledByteBufferWriter(int initialCapacity) : IBufferWriter<byte>, IDisposable
{
    private byte[] _buffer = ArrayPool<byte>.Shared.Rent(initialCapacity);
    private int _index;

    public ReadOnlySpan<byte> WrittenSpan => _buffer.AsSpan(0, _index);

    public ReadOnlyMemory<byte> WrittenMemory => _buffer.AsMemory(0, _index);

    public void Advance(int count) => _index += count;

    public Memory<byte> GetMemory(int sizeHint = 0)
    {
        EnsureCapacity(sizeHint);
        return _buffer.AsMemory(_index);
    }

    public Span<byte> GetSpan(int sizeHint = 0)
    {
        EnsureCapacity(sizeHint);
        return _buffer.AsSpan(_index);
    }

    private void EnsureCapacity(int sizeHint)
    {
        var required = sizeHint > 0 ? sizeHint : 256;
        if (_buffer.Length - _index >= required)
        {
            return;
        }

        var newSize = Math.Max(_buffer.Length * 2, _index + required);
        var replacement = ArrayPool<byte>.Shared.Rent(newSize);
        _buffer.AsSpan(0, _index).CopyTo(replacement);
        var old = _buffer;
        _buffer = replacement;
        ArrayPool<byte>.Shared.Return(old, clearArray: true);
    }

    public void Dispose()
    {
        var buffer = _buffer;
        _buffer = [];
        if (buffer.Length > 0)
        {
            ArrayPool<byte>.Shared.Return(buffer, clearArray: true);
        }
    }
}
