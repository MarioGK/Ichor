using System.Globalization;
using System.Text.Json;
using Noe.Contracts.Events;
using Noe.Events.Breakers;
using Noe.Events.Coalescing;
using Noe.Events.Filtering;
using Noe.Events.Replay;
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

        using var buffer = new PooledByteBufferWriter(512);
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            writer.WriteString("eventId"u8, envelope.EventId.Value);
            writer.WriteString("eventType"u8, envelope.EventType);
            writer.WriteString("projectId"u8, envelope.ProjectId.Value);
            writer.WriteString("workspaceId"u8, envelope.WorkspaceId.Value);
            writer.WriteString("source"u8, envelope.Source);
            writer.WriteString("occurredAt"u8, NoeJsonConventions.UtcIso8601(envelope.OccurredAt));
            if (envelope.CorrelationId is not null)
            {
                writer.WriteString("correlationId"u8, envelope.CorrelationId);
            }
            else
            {
                writer.WriteNull("correlationId"u8);
            }

            if (envelope.CausationId is not null)
            {
                writer.WriteString("causationId"u8, envelope.CausationId);
            }
            else
            {
                writer.WriteNull("causationId"u8);
            }

            if (envelope.OriginEffectId is { } originEffect)
            {
                writer.WriteString("originEffectId"u8, originEffect.Value);
            }
            else
            {
                writer.WriteNull("originEffectId"u8);
            }

            writer.WriteNumber("causationDepth"u8, envelope.CausationDepth);
            writer.WriteBoolean("isTerminal"u8, envelope.IsTerminal);

            writer.WritePropertyName("payload"u8);
            if (string.IsNullOrWhiteSpace(envelope.PayloadJson))
            {
                writer.WriteStartObject();
                writer.WriteEndObject();
            }
            else
            {
                writer.WriteRawValue(envelope.PayloadJson);
            }

            writer.WriteEndObject();
        }

        var reader = new Utf8JsonReader(buffer.WrittenSpan);
        return JsonDocument.ParseValue(ref reader);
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
    /// Fast substring pre-check on raw <see cref="NoeEventEnvelope.PayloadJson"/> before walking JSON nodes
    /// for embedded Noe effect markers.
    /// </summary>
    public static bool MayContainEffectMarker(string? payloadJson) =>
        !string.IsNullOrEmpty(payloadJson)
        && (payloadJson.Contains("noe:effect:", StringComparison.Ordinal)
            || payloadJson.Contains("Noe-Effect:", StringComparison.Ordinal)
            || payloadJson.Contains("\\u", StringComparison.Ordinal));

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
        return JsonPointerFilterEngine.ParseJsonRule(filter.Pointer, doc.RootElement);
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
