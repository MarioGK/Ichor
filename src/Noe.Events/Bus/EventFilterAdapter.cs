using System.Buffers;
using System.Globalization;
using System.Text.Json;
using Noe.Contracts.Events;
using Noe.Events.Breakers;
using Noe.Events.Coalescing;
using Noe.Events.Filtering;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Events.Bus;

/// <summary>
/// Adapts <see cref="NoeEventEnvelope"/> and <see cref="EventFilter"/> contracts to
/// <see cref="JsonPointerFilterEngine"/>, <see cref="SelfFeedbackSuppressor"/>, and <see cref="DeadlineBoundedCoalescer"/>.
/// </summary>
internal static class EventFilterAdapter
{
    private const int MaxMarkerScanNodes = 256;

    /// <summary>
    /// Builds the envelope JSON document against which RFC 6901 JSON-Pointer filters evaluate
    /// (e.g., <c>/payload/draft</c>, <c>/payload/baseRef</c>, <c>/eventType</c>).
    /// </summary>
    public static JsonDocument BuildEnvelopeFilterDocument(NoeEventEnvelope envelope)
    {
        ArgumentNullException.ThrowIfNull(envelope);

        var buffer = new ArrayBufferWriter<byte>(512);
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            writer.WriteString("eventId", envelope.EventId.Value);
            writer.WriteString("eventType", envelope.EventType);
            writer.WriteString("projectId", envelope.ProjectId.Value);
            writer.WriteString("workspaceId", envelope.WorkspaceId.Value);
            writer.WriteString("source", envelope.Source);
            writer.WriteString("occurredAt", NoeJsonConventions.UtcIso8601(envelope.OccurredAt));
            if (envelope.CorrelationId is not null)
            {
                writer.WriteString("correlationId", envelope.CorrelationId);
            }
            else
            {
                writer.WriteNull("correlationId");
            }

            if (envelope.CausationId is not null)
            {
                writer.WriteString("causationId", envelope.CausationId);
            }
            else
            {
                writer.WriteNull("causationId");
            }

            if (envelope.OriginEffectId is { } originEffect)
            {
                writer.WriteString("originEffectId", originEffect.Value);
            }
            else
            {
                writer.WriteNull("originEffectId");
            }

            writer.WriteNumber("causationDepth", envelope.CausationDepth);
            writer.WriteBoolean("isTerminal", envelope.IsTerminal);

            writer.WritePropertyName("payload");
            WritePayloadElement(writer, envelope.PayloadJson);

            writer.WriteEndObject();
        }

        return JsonDocument.Parse(buffer.WrittenMemory);
    }

    /// <summary>
    /// Converts contract <see cref="EventFilter"/> entries into <see cref="ScalarFilterRule"/> instances
    /// accepted by <see cref="JsonPointerFilterEngine"/> (supporting exact scalars and <c>eq/neq/in/startsWith/endsWith</c> operator objects).
    /// </summary>
    public static IReadOnlyList<ScalarFilterRule> ToScalarRules(
        IReadOnlyList<EventFilter>? contractFilters,
        IReadOnlyList<ScalarFilterRule>? scalarFilters = null)
    {
        var total = (contractFilters?.Count ?? 0) + (scalarFilters?.Count ?? 0);
        if (total == 0)
        {
            return Array.Empty<ScalarFilterRule>();
        }

        var rules = new List<ScalarFilterRule>(total);
        if (contractFilters is not null)
        {
            foreach (var filter in contractFilters)
            {
                ArgumentNullException.ThrowIfNull(filter);
                rules.Add(ParseContractFilter(filter));
            }
        }

        if (scalarFilters is not null)
        {
            rules.AddRange(scalarFilters);
        }

        return rules;
    }

    /// <summary>
    /// Extracts optional <c>prNumber</c> and <c>headSha</c> metadata from the envelope's <c>payload</c> element
    /// for <see cref="CoalescingBucketKey"/> construction (§16.2, Astra M17).
    /// </summary>
    public static (int? PrNumber, string? HeadSha) ExtractPrAndHeadMetadata(JsonElement payloadElement)
    {
        if (payloadElement.ValueKind != JsonValueKind.Object)
        {
            return (null, null);
        }

        int? prNumber = TryReadInt(payloadElement, "prNumber")
                        ?? TryReadInt(payloadElement, "pr_number")
                        ?? TryReadNestedInt(payloadElement, "pull_request", "number")
                        ?? TryReadNestedInt(payloadElement, "pr", "number")
                        ?? TryReadInt(payloadElement, "number");

        string? headSha = TryReadString(payloadElement, "headSha")
                          ?? TryReadString(payloadElement, "head_sha")
                          ?? TryReadNestedString(payloadElement, "pull_request", "head", "sha")
                          ?? TryReadNestedString(payloadElement, "head", "sha")
                          ?? TryReadString(payloadElement, "mergeSha")
                          ?? TryReadString(payloadElement, "sha");

        return (prNumber, string.IsNullOrWhiteSpace(headSha) ? null : headSha.Trim());
    }

    /// <summary>
    /// Scans unescaped string leaves of the event payload for embedded Noe effect markers
    /// (<c>&lt;!-- noe:effect:{id} --&gt;</c> or <c>Noe-Effect: {id}</c>) so <see cref="SelfFeedbackSuppressor"/>
    /// detects webhook echoes even when JSON-escaped.
    /// </summary>
    public static string? ExtractEffectMarkerBodyText(JsonElement payloadElement)
    {
        var stack = new Stack<JsonElement>();
        stack.Push(payloadElement);
        var visited = 0;

        while (stack.Count > 0 && visited < MaxMarkerScanNodes)
        {
            var current = stack.Pop();
            visited++;

            switch (current.ValueKind)
            {
                case JsonValueKind.String:
                    var text = current.GetString();
                    if (NoeEffectMarker.TryExtractEffectId(text, out _))
                    {
                        return text;
                    }

                    break;

                case JsonValueKind.Object:
                    foreach (var prop in current.EnumerateObject())
                    {
                        stack.Push(prop.Value);
                    }

                    break;

                case JsonValueKind.Array:
                    foreach (var item in current.EnumerateArray())
                    {
                        stack.Push(item);
                    }

                    break;
            }
        }

        return null;
    }

    public static EventRouteMode ToRouteMode(EventRouting routing) => routing switch
    {
        EventRouting.React => EventRouteMode.React,
        EventRouting.Context => EventRouteMode.Context,
        EventRouting.Ignore => EventRouteMode.Ignore,
        _ => throw new ArgumentOutOfRangeException(nameof(routing), routing, "Unsupported EventRouting value."),
    };

    public static string FormatBucketKey(string subscriptionId, CoalescingBucketKey key)
    {
        var prPart = key.PrNumber.HasValue
            ? key.PrNumber.Value.ToString(CultureInfo.InvariantCulture)
            : "-";
        var headPart = string.IsNullOrWhiteSpace(key.HeadSha) ? "-" : key.HeadSha;
        return $"{subscriptionId}|{key.ProjectId}|{prPart}|{headPart}|{key.EventFamily}";
    }

    public static string FormatBucketKey(string subscriptionId, long generation, CoalescingBucketKey key)
    {
        if (generation <= 0)
        {
            return FormatBucketKey(subscriptionId, key);
        }

        var prPart = key.PrNumber.HasValue
            ? key.PrNumber.Value.ToString(CultureInfo.InvariantCulture)
            : "-";
        var headPart = string.IsNullOrWhiteSpace(key.HeadSha) ? "-" : key.HeadSha;
        return string.Create(
            CultureInfo.InvariantCulture,
            $"{subscriptionId}#g{generation}|{key.ProjectId}|{prPart}|{headPart}|{key.EventFamily}");
    }

    private static void WritePayloadElement(Utf8JsonWriter writer, string? payloadJson)
    {
        if (string.IsNullOrWhiteSpace(payloadJson))
        {
            writer.WriteStartObject();
            writer.WriteEndObject();
            return;
        }

        using var payloadDoc = JsonDocument.Parse(payloadJson);
        payloadDoc.RootElement.WriteTo(writer);
    }

    private static ScalarFilterRule ParseContractFilter(EventFilter filter)
    {
        if (filter.Pointer is null)
        {
            throw new ArgumentException("EventFilter.Pointer cannot be null.", nameof(filter));
        }

        if (string.IsNullOrWhiteSpace(filter.ExpectedJson))
        {
            throw new ArgumentException(
                $"EventFilter for pointer '{filter.Pointer}' must specify non-empty ExpectedJson.",
                nameof(filter));
        }

        using var doc = JsonDocument.Parse(filter.ExpectedJson);
        var value = doc.RootElement;

        if (ScalarValue.TryFromJsonElement(value, out var scalar))
        {
            return ScalarFilterRule.Exact(filter.Pointer, scalar);
        }

        if (value.ValueKind != JsonValueKind.Object)
        {
            throw new ArgumentException(
                $"Filter value for pointer '{filter.Pointer}' must be a JSON scalar or operator object, got '{value.ValueKind}'.",
                nameof(filter));
        }

        ScalarFilterRule? parsed = null;
        foreach (var opProp in value.EnumerateObject())
        {
            if (parsed.HasValue)
            {
                throw new ArgumentException(
                    $"Operator object for pointer '{filter.Pointer}' must specify exactly one operator.",
                    nameof(filter));
            }

            parsed = opProp.Name switch
            {
                "eq" or "==" => ParseScalarOperand(filter.Pointer, opProp.Value, ScalarFilterOperator.Equals),
                "neq" or "!=" => ParseScalarOperand(filter.Pointer, opProp.Value, ScalarFilterOperator.NotEquals),
                "in" => ParseInOperand(filter.Pointer, opProp.Value),
                "startsWith" or "prefix" => ParseStringOperand(filter.Pointer, opProp.Value, ScalarFilterOperator.StartsWith),
                "endsWith" or "suffix" => ParseStringOperand(filter.Pointer, opProp.Value, ScalarFilterOperator.EndsWith),
                _ => throw new ArgumentException(
                    $"Unsupported filter operator '{opProp.Name}' for pointer '{filter.Pointer}'.",
                    nameof(filter)),
            };
        }

        return parsed ?? throw new ArgumentException(
            $"Operator object for pointer '{filter.Pointer}' cannot be empty.",
            nameof(filter));
    }

    private static ScalarFilterRule ParseScalarOperand(string pointer, JsonElement operand, ScalarFilterOperator op)
    {
        if (!ScalarValue.TryFromJsonElement(operand, out var scalar))
        {
            throw new ArgumentException(
                $"Operator '{op}' for pointer '{pointer}' requires a JSON scalar operand, got '{operand.ValueKind}'.");
        }

        return new ScalarFilterRule(pointer, scalar, op);
    }

    private static ScalarFilterRule ParseStringOperand(string pointer, JsonElement operand, ScalarFilterOperator op)
    {
        if (operand.ValueKind != JsonValueKind.String)
        {
            throw new ArgumentException(
                $"Operator '{op}' for pointer '{pointer}' requires a JSON string operand, got '{operand.ValueKind}'.");
        }

        return op == ScalarFilterOperator.StartsWith
            ? ScalarFilterRule.StartsWith(pointer, operand.GetString()!)
            : ScalarFilterRule.EndsWith(pointer, operand.GetString()!);
    }

    private static ScalarFilterRule ParseInOperand(string pointer, JsonElement operand)
    {
        if (operand.ValueKind != JsonValueKind.Array)
        {
            throw new ArgumentException(
                $"Operator 'in' for pointer '{pointer}' requires a JSON array of strings, got '{operand.ValueKind}'.");
        }

        var items = new List<string>();
        foreach (var element in operand.EnumerateArray())
        {
            if (element.ValueKind != JsonValueKind.String)
            {
                throw new ArgumentException(
                    $"Operator 'in' for pointer '{pointer}' only allows string elements, got '{element.ValueKind}'.");
            }

            items.Add(element.GetString()!);
        }

        return ScalarFilterRule.In(pointer, items);
    }

    private static int? TryReadInt(JsonElement obj, string propertyName)
    {
        if (obj.TryGetProperty(propertyName, out var prop)
            && prop.ValueKind == JsonValueKind.Number
            && prop.TryGetInt32(out var value))
        {
            return value;
        }

        return null;
    }

    private static int? TryReadNestedInt(JsonElement obj, string first, string second)
    {
        if (obj.TryGetProperty(first, out var nested) && nested.ValueKind == JsonValueKind.Object)
        {
            return TryReadInt(nested, second);
        }

        return null;
    }

    private static string? TryReadString(JsonElement obj, string propertyName)
    {
        if (obj.TryGetProperty(propertyName, out var prop) && prop.ValueKind == JsonValueKind.String)
        {
            return prop.GetString();
        }

        return null;
    }

    private static string? TryReadNestedString(JsonElement obj, string first, string second)
    {
        if (obj.TryGetProperty(first, out var nested) && nested.ValueKind == JsonValueKind.Object)
        {
            return TryReadString(nested, second);
        }

        return null;
    }

    private static string? TryReadNestedString(JsonElement obj, string first, string second, string third)
    {
        if (obj.TryGetProperty(first, out var nested) && nested.ValueKind == JsonValueKind.Object)
        {
            return TryReadNestedString(nested, second, third);
        }

        return null;
    }
}
