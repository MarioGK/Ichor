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

    public static string Sha256Hex(string value) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(value)));

    /// <summary>
    /// Canonical JSON: object keys sorted ordinally at every depth, no insignificant whitespace, numbers in their
    /// shortest round-trip form.
    /// </summary>
    public static string CanonicalJson(JsonNode? node, IReadOnlySet<string>? excludeTopLevel = null)
    {
        using var stream = new MemoryStream();
        using (var writer = new Utf8JsonWriter(stream))
        {
            Write(writer, node, excludeTopLevel);
        }

        return Encoding.UTF8.GetString(stream.ToArray());
    }

    /// <summary>sha256 of the canonical JSON of the call arguments, without the identity fields.</summary>
    public static string CanonicalArgumentDigest(JsonNode? arguments) => Sha256Hex(CanonicalJson(arguments, IdentityFields));

    private static void Write(Utf8JsonWriter writer, JsonNode? node, IReadOnlySet<string>? exclude)
    {
        switch (node)
        {
            case null:
                writer.WriteNullValue();
                break;
            case JsonObject obj:
                writer.WriteStartObject();
                foreach (var (key, value) in obj.OrderBy(static p => p.Key, StringComparer.Ordinal))
                {
                    if (exclude is not null && exclude.Contains(key))
                    {
                        continue;
                    }

                    writer.WritePropertyName(key);
                    Write(writer, value, null);
                }

                writer.WriteEndObject();
                break;
            case JsonArray array:
                writer.WriteStartArray();
                foreach (var item in array)
                {
                    Write(writer, item, null);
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
}
