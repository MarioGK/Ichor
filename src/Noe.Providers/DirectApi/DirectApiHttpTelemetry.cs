using System.Globalization;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Unicode;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Providers.Profiles;
using ContractsTokenUsage = Noe.Contracts.Providers.TokenUsage;
using PricingTokenUsage = Noe.Providers.Profiles.TokenUsage;

namespace Noe.Providers.DirectApi;

internal enum SseFastPathOutcome
{
    EmptyOrWhitespace,
    Handled,
    Fallback,
    Malformed,
}

internal sealed class DirectApiEventStamp(
    ProviderInstanceId instanceId,
    ThreadId threadId,
    OwnerEpoch ownerEpoch,
    RunId runId,
    TimeProvider timeProvider)
{
    private long _sequence;

    private long NextSeq() => ++_sequence;
    private DateTimeOffset Now => timeProvider.GetUtcNow();

    public ProviderEvent.TextDelta TextDelta(string text, string? messageId) => new(text, messageId)
    {
        InstanceId = instanceId,
        ThreadId = threadId,
        OwnerEpoch = ownerEpoch,
        RunId = runId,
        Sequence = NextSeq(),
        OccurredAt = Now,
    };

    public ProviderEvent.ReasoningDelta ReasoningDelta(string text) => new(text)
    {
        InstanceId = instanceId,
        ThreadId = threadId,
        OwnerEpoch = ownerEpoch,
        RunId = runId,
        Sequence = NextSeq(),
        OccurredAt = Now,
    };

    public ProviderEvent.ToolCallStarted ToolCallStarted(string callId, string toolName, string? argumentsJson) =>
        new(callId, toolName, argumentsJson, ParentToolCallId: null)
        {
            InstanceId = instanceId,
            ThreadId = threadId,
            OwnerEpoch = ownerEpoch,
            RunId = runId,
            Sequence = NextSeq(),
            OccurredAt = Now,
        };

    public ProviderEvent.ToolCallCompleted ToolCallCompleted(string callId, ToolCallOutcome outcome, string? summary) =>
        new(callId, outcome, summary)
        {
            InstanceId = instanceId,
            ThreadId = threadId,
            OwnerEpoch = ownerEpoch,
            RunId = runId,
            Sequence = NextSeq(),
            OccurredAt = Now,
        };

    public ProviderEvent.UsageUpdated UsageUpdated(ContractsTokenUsage usage, long? usedContext, long? contextWindow) =>
        new(usage, usedContext, contextWindow)
        {
            InstanceId = instanceId,
            ThreadId = threadId,
            OwnerEpoch = ownerEpoch,
            RunId = runId,
            Sequence = NextSeq(),
            OccurredAt = Now,
        };

    public ProviderEvent.TurnCompleted TurnCompleted(ContractsTokenUsage usage, TurnStopReason stopReason) =>
        new(usage, stopReason)
        {
            InstanceId = instanceId,
            ThreadId = threadId,
            OwnerEpoch = ownerEpoch,
            RunId = runId,
            Sequence = NextSeq(),
            OccurredAt = Now,
        };

    public ProviderEvent.TurnFailed TurnFailed(ProviderFailureKind kind, string message, bool retryable) =>
        new(kind, message, retryable)
        {
            InstanceId = instanceId,
            ThreadId = threadId,
            OwnerEpoch = ownerEpoch,
            RunId = runId,
            Sequence = NextSeq(),
            OccurredAt = Now,
        };
}

internal sealed class DirectApiToolCallAccumulator
{
    public string? Id { get; set; }
    public string? Name { get; set; }
    public StringBuilder Arguments { get; } = new();
    public bool Started { get; set; }
}

internal static class DirectApiHttpTelemetry
{
    private const double MaxRetryAfterSeconds = 86_400d;

    public static DirectApiRateLimitInfo ParseRateLimitHeaders(HttpResponseHeaders headers, TimeProvider timeProvider)
    {
        ArgumentNullException.ThrowIfNull(headers);
        ArgumentNullException.ThrowIfNull(timeProvider);

        TimeSpan? retryAfter = null;
        DateTimeOffset? resetAt = null;
        var now = timeProvider.GetUtcNow();
        var maxRetryAfter = TimeSpan.FromSeconds(MaxRetryAfterSeconds);

        if (headers.RetryAfter is { } ra)
        {
            if (ra.Delta is { } delta && delta >= TimeSpan.Zero)
            {
                var clamped = delta > maxRetryAfter ? maxRetryAfter : delta;
                retryAfter = clamped;
                resetAt = now + clamped;
            }
            else if (ra.Date is { } date)
            {
                resetAt = date;
                var diff = date - now;
                retryAfter = diff <= TimeSpan.Zero ? TimeSpan.Zero : (diff > maxRetryAfter ? maxRetryAfter : diff);
            }
        }
        else if (TryGetHeader(headers, "retry-after", out var rawRetry))
        {
            if (double.TryParse(rawRetry, NumberStyles.Float, CultureInfo.InvariantCulture, out var seconds)
                && double.IsFinite(seconds)
                && seconds >= 0)
            {
                var clampedSeconds = Math.Min(seconds, MaxRetryAfterSeconds);
                retryAfter = TimeSpan.FromSeconds(clampedSeconds);
                resetAt = now + retryAfter.Value;
            }
            else if (DateTimeOffset.TryParse(rawRetry, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var date))
            {
                resetAt = date;
                var diff = date - now;
                retryAfter = diff <= TimeSpan.Zero ? TimeSpan.Zero : (diff > maxRetryAfter ? maxRetryAfter : diff);
            }
        }

        int? limitReq = TryParseInt(headers, "x-ratelimit-limit-requests");
        int? remReq = TryParseInt(headers, "x-ratelimit-remaining-requests");
        long? limitTok = TryParseLong(headers, "x-ratelimit-limit-tokens");
        long? remTok = TryParseLong(headers, "x-ratelimit-remaining-tokens");
        TryGetHeader(headers, "x-request-id", out var requestId);

        return new DirectApiRateLimitInfo(retryAfter, resetAt, limitReq, remReq, limitTok, remTok, requestId);
    }

    public static (string Message, string? Code) ParseErrorBody(string? body, int statusCode)
    {
        if (!string.IsNullOrWhiteSpace(body))
        {
            try
            {
                using var doc = JsonDocument.Parse(body);
                if (doc.RootElement.ValueKind == JsonValueKind.Object
                    && doc.RootElement.TryGetProperty("error"u8, out var err)
                    && err.ValueKind == JsonValueKind.Object)
                {
                    var message = GetString(err, "message"u8) ?? $"HTTP {statusCode}";
                    var code = GetString(err, "code"u8) ?? GetString(err, "type"u8);
                    return (message, code);
                }
            }
            catch (JsonException)
            {
                // Fall back to sanitized status description below.
            }
        }

        return ($"Direct API returned HTTP {statusCode}.", null);
    }

    public static ProviderFailureKind ClassifyFailure(string? code, string? message)
    {
        if (!string.IsNullOrEmpty(code))
        {
            if (code.Contains("rate_limit", StringComparison.OrdinalIgnoreCase) || string.Equals(code, "429", StringComparison.Ordinal))
            {
                return ProviderFailureKind.RateLimited;
            }
            if (code.Contains("overloaded", StringComparison.OrdinalIgnoreCase) || string.Equals(code, "529", StringComparison.Ordinal))
            {
                return ProviderFailureKind.Overloaded;
            }
            if (code.Contains("auth", StringComparison.OrdinalIgnoreCase) || code.Contains("invalid_api_key", StringComparison.OrdinalIgnoreCase))
            {
                return ProviderFailureKind.Authentication;
            }
            if (code.Contains("context_length", StringComparison.OrdinalIgnoreCase) || code.Contains("context_overflow", StringComparison.OrdinalIgnoreCase))
            {
                return ProviderFailureKind.ContextOverflow;
            }
        }

        if (!string.IsNullOrEmpty(message))
        {
            if (message.Contains("rate limit", StringComparison.OrdinalIgnoreCase))
            {
                return ProviderFailureKind.RateLimited;
            }
            if (message.Contains("overloaded", StringComparison.OrdinalIgnoreCase))
            {
                return ProviderFailureKind.Overloaded;
            }
        }

        return ProviderFailureKind.Unknown;
    }

    public static ContractsTokenUsage ParseOpenAiChatUsage(
        JsonElement usageEl,
        ModelRef model,
        VersionedPricingCatalog pricing,
        TimeProvider timeProvider)
    {
        var promptTokens = Math.Max(0, GetLong(usageEl, "prompt_tokens"u8) ?? 0);
        var rawOutput = Math.Max(0, GetLong(usageEl, "completion_tokens"u8) ?? 0);
        var cacheHit = GetLong(usageEl, "prompt_cache_hit_tokens"u8);
        if (cacheHit is null && usageEl.TryGetProperty("prompt_tokens_details"u8, out var ptd) && ptd.ValueKind == JsonValueKind.Object)
        {
            cacheHit = GetLong(ptd, "cached_tokens"u8);
        }

        var cacheRead = Math.Max(0, cacheHit ?? 0);
        var cacheMiss = Math.Max(0, GetLong(usageEl, "prompt_cache_miss_tokens"u8) ?? Math.Max(0, promptTokens - cacheRead));
        var reasoning = 0L;
        if (usageEl.TryGetProperty("completion_tokens_details"u8, out var ctd) && ctd.ValueKind == JsonValueKind.Object)
        {
            reasoning = Math.Max(0, GetLong(ctd, "reasoning_tokens"u8) ?? 0);
        }

        var output = rawOutput >= reasoning ? Math.Max(0, rawOutput - reasoning) : rawOutput;
        var cost = EstimateCostSafe(pricing, timeProvider, model, cacheMiss, cacheRead, rawOutput);
        return new ContractsTokenUsage(cacheMiss, output, cacheRead, CacheWrite: 0, reasoning, cost);
    }

    public static ContractsTokenUsage ParseResponsesUsage(
        JsonElement usageEl,
        ModelRef model,
        VersionedPricingCatalog pricing,
        TimeProvider timeProvider)
    {
        var inputTokens = Math.Max(0, GetLong(usageEl, "input_tokens"u8) ?? 0);
        var rawOutput = Math.Max(0, GetLong(usageEl, "output_tokens"u8) ?? 0);
        var cacheRead = 0L;
        if (usageEl.TryGetProperty("input_tokens_details"u8, out var itd) && itd.ValueKind == JsonValueKind.Object)
        {
            cacheRead = Math.Max(0, GetLong(itd, "cached_tokens"u8) ?? 0);
        }

        var reasoning = 0L;
        if (usageEl.TryGetProperty("output_tokens_details"u8, out var otd) && otd.ValueKind == JsonValueKind.Object)
        {
            reasoning = Math.Max(0, GetLong(otd, "reasoning_tokens"u8) ?? 0);
        }

        var cacheMiss = Math.Max(0, inputTokens - cacheRead);
        var output = rawOutput >= reasoning ? Math.Max(0, rawOutput - reasoning) : rawOutput;
        var cost = EstimateCostSafe(pricing, timeProvider, model, cacheMiss, cacheRead, rawOutput);
        return new ContractsTokenUsage(cacheMiss, output, cacheRead, CacheWrite: 0, reasoning, cost);
    }

    public static decimal EstimateCostSafe(
        VersionedPricingCatalog pricing,
        TimeProvider timeProvider,
        ModelRef model,
        long cacheMissInputTokens,
        long cacheHitInputTokens,
        long outputTokens)
    {
        var now = timeProvider.GetUtcNow();
        var today = DateOnly.FromDateTime(now.UtcDateTime);
        if (!pricing.TryGet(model, today, out _))
        {
            return 0m;
        }

        return pricing.EstimateCostUsd(model, now, new PricingTokenUsage(cacheMissInputTokens, cacheHitInputTokens, outputTokens));
    }

    public static TurnStopReason MapStopReason(JsonElement finishReason)
    {
        if (finishReason.ValueKind != JsonValueKind.String)
        {
            return TurnStopReason.EndTurn;
        }

        if (finishReason.ValueEquals("length"u8)
            || finishReason.ValueEquals("max_tokens"u8)
            || finishReason.ValueEquals("max_output_tokens"u8)
            || finishReason.ValueEquals("incomplete"u8))
        {
            return TurnStopReason.MaxTokens;
        }

        return TurnStopReason.EndTurn;
    }

    public static string? GetString(JsonElement obj, ReadOnlySpan<byte> name)
    {
        if (obj.ValueKind != JsonValueKind.Object
            || !obj.TryGetProperty(name, out var prop)
            || prop.ValueKind != JsonValueKind.String)
        {
            return null;
        }

        return GetValidatedString(prop);
    }

    public static string? GetValidatedString(JsonElement prop)
    {
        try
        {
            return prop.GetString();
        }
        catch (InvalidOperationException ex) when (ex is not ObjectDisposedException)
        {
            throw new JsonException("Malformed JSON string.", ex);
        }
    }

    public static int? GetInt(JsonElement obj, ReadOnlySpan<byte> name) =>
        obj.ValueKind == JsonValueKind.Object
        && obj.TryGetProperty(name, out var prop)
        && prop.ValueKind == JsonValueKind.Number
        && prop.TryGetInt32(out var v)
            ? v
            : null;

    public static long? GetLong(JsonElement obj, ReadOnlySpan<byte> name) =>
        obj.ValueKind == JsonValueKind.Object
        && obj.TryGetProperty(name, out var prop)
        && prop.ValueKind == JsonValueKind.Number
        && prop.TryGetInt64(out var v)
            ? v
            : null;

    public static bool IsUtf8WhiteSpace(ReadOnlySpan<byte> utf8)
    {
        foreach (var b in utf8)
        {
            if (b > 0x20)
            {
                if (b >= 0x80)
                {
                    return string.IsNullOrWhiteSpace(Encoding.UTF8.GetString(utf8));
                }

                return false;
            }

            if (b is not (byte)' ' and not (byte)'\t' and not (byte)'\n' and not (byte)'\r' and not (byte)'\v' and not (byte)'\f')
            {
                return false;
            }
        }

        return true;
    }

    public static JsonDocument? TryParseUtf8Json(ReadOnlyMemory<byte> data)
    {
        if (!Utf8.IsValid(data.Span))
        {
            return null;
        }

        try
        {
            return JsonDocument.Parse(data);
        }
        catch (JsonException)
        {
            return null;
        }
    }

    public static bool TrySkipValidatingUtf8(ref Utf8JsonReader reader)
    {
        switch (reader.TokenType)
        {
            case JsonTokenType.String:
                return ValidateStringToken(ref reader);

            case JsonTokenType.StartObject:
            case JsonTokenType.StartArray:
            {
                var depth = 1;
                while (depth > 0)
                {
                    if (!reader.Read())
                    {
                        return false;
                    }

                    switch (reader.TokenType)
                    {
                        case JsonTokenType.StartObject:
                        case JsonTokenType.StartArray:
                            depth++;
                            break;
                        case JsonTokenType.EndObject:
                        case JsonTokenType.EndArray:
                            depth--;
                            break;
                        case JsonTokenType.PropertyName:
                        case JsonTokenType.String:
                            if (!ValidateStringToken(ref reader))
                            {
                                return false;
                            }

                            break;
                    }
                }

                return true;
            }

            default:
                return true;
        }
    }

    public static bool ValidateStringToken(ref Utf8JsonReader reader) =>
        Utf8.IsValid(reader.ValueSpan);

    private static bool TryGetHeader(HttpResponseHeaders headers, string name, out string? value)
    {
        if (headers.TryGetValues(name, out var values))
        {
            value = values.FirstOrDefault();
            return value is not null;
        }

        value = null;
        return false;
    }

    private static int? TryParseInt(HttpResponseHeaders headers, string name) =>
        TryGetHeader(headers, name, out var text) && int.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out var v) ? v : null;

    private static long? TryParseLong(HttpResponseHeaders headers, string name) =>
        TryGetHeader(headers, name, out var text) && long.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out var v) ? v : null;
}
