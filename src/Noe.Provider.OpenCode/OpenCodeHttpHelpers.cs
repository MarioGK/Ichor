using System.Buffers;
using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Provider.OpenCode.Probe;
using Noe.Provider.OpenCode.V1;
using Noe.Provider.OpenCode.V2;

namespace Noe.Provider.OpenCode;

/// <summary>
/// Shared HTTP validation, path-traversal protection, UTF-8 JSON extraction, and probe-mapping helpers
/// for OpenCode v1 and v2 direct HTTP/SSE adapters.
/// </summary>
internal static partial class OpenCodeHttpHelpers
{
    public const int MaxControlBodyBytes = 1 * 1024 * 1024;
    public const int MaxMessageListBodyBytes = 16 * 1024 * 1024;
    public const int MaxCompactionSummaryChars = 512 * 1024;

    [GeneratedRegex(@"Basic\s+[A-Za-z0-9+/=]+", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex BasicAuthPattern();

    public static Uri ParseAndValidateBaseUri(string baseUrl)
    {
        if (string.IsNullOrWhiteSpace(baseUrl) ||
            !Uri.TryCreate(baseUrl.Trim(), UriKind.Absolute, out var uri) ||
            (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps))
        {
            throw new ArgumentException("OpenCode server URL must be a valid http:// or https:// URI.", nameof(baseUrl));
        }

        if (!string.IsNullOrEmpty(uri.UserInfo))
        {
            throw new ArgumentException("OpenCode server URL must not contain embedded credentials.", nameof(baseUrl));
        }

        return uri;
    }

    /// <summary>
    /// Strictly validates an OpenCode session or message identifier before interpolating it into an HTTP URL segment.
    /// Rejects path traversal (<c>..</c>), separators (<c>/</c>, <c>\</c>), query/fragment/percent delimiters, whitespace,
    /// and control characters.
    /// </summary>
    public static string ValidatePathSegment(string? value, string paramName)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            throw new ArgumentException("OpenCode path identifier cannot be null or empty.", paramName);
        }

        var span = value.AsSpan();
        if (span.Length > 128)
        {
            throw new ArgumentException("OpenCode path identifier exceeds maximum allowed length (128).", paramName);
        }

        if (span.SequenceEqual(".") || span.SequenceEqual("..") || value.Contains("..", StringComparison.Ordinal))
        {
            throw new ArgumentException("OpenCode path identifier must not contain path traversal segments.", paramName);
        }

        for (var i = 0; i < span.Length; i++)
        {
            var ch = span[i];
            var allowed = (ch is >= 'a' and <= 'z') ||
                          (ch is >= 'A' and <= 'Z') ||
                          (ch is >= '0' and <= '9') ||
                          ch is '-' or '_' or '.';
            if (!allowed)
            {
                throw new ArgumentException(
                    $"OpenCode path identifier contains disallowed character at index {i}.",
                    paramName);
            }
        }

        return value;
    }

    public static Uri BuildUri(Uri baseUri, string relativePath, IReadOnlyList<KeyValuePair<string, string?>>? query = null)
    {
        var builder = new UriBuilder(baseUri)
        {
            Query = string.Empty,
            Fragment = string.Empty,
        };

        var trimmedBase = builder.Path.TrimEnd('/');
        var normalizedRelative = relativePath.StartsWith('/') ? relativePath : "/" + relativePath;
        builder.Path = $"{trimmedBase}{normalizedRelative}";

        if (query is { Count: > 0 })
        {
            var sb = new StringBuilder();
            foreach (var (key, val) in query)
            {
                if (string.IsNullOrEmpty(key) || string.IsNullOrEmpty(val))
                {
                    continue;
                }

                if (sb.Length > 0)
                {
                    sb.Append('&');
                }

                sb.Append(Uri.EscapeDataString(key));
                sb.Append('=');
                sb.Append(Uri.EscapeDataString(val));
            }

            builder.Query = sb.ToString();
        }

        return builder.Uri;
    }

    public static string RedactSecrets(string? text, string? serverPassword)
    {
        if (string.IsNullOrEmpty(text))
        {
            return string.Empty;
        }

        var redacted = BasicAuthPattern().Replace(text, "Basic <redacted>");
        if (!string.IsNullOrEmpty(serverPassword))
        {
            redacted = redacted.Replace(serverPassword, "<redacted>", StringComparison.Ordinal);
            var encoded = Convert.ToBase64String(Encoding.UTF8.GetBytes($"{OpenCodeVersionProbe.BasicAuthUsername}:{serverPassword}"));
            redacted = redacted.Replace(encoded, "<redacted>", StringComparison.Ordinal);
        }

        return redacted;
    }

    public static void AppendBounded(StringBuilder buffer, string value, int maxChars)
    {
        if (string.IsNullOrEmpty(value) || buffer.Length >= maxChars)
        {
            return;
        }

        var remaining = maxChars - buffer.Length;
        if (value.Length <= remaining)
        {
            buffer.Append(value);
        }
        else
        {
            buffer.Append(value.AsSpan(0, remaining));
        }
    }

    public static TimeSpan ComputeReconnectDelay(
        int attempt,
        TimeSpan baseDelay,
        TimeSpan maxDelay,
        TimeSpan? retryHint)
    {
        TimeSpan Clamp(TimeSpan candidate)
        {
            if (candidate <= TimeSpan.Zero)
            {
                return TimeSpan.Zero;
            }

            return maxDelay > TimeSpan.Zero && candidate > maxDelay ? maxDelay : candidate;
        }

        if (retryHint is { } hint && hint > TimeSpan.Zero)
        {
            return Clamp(hint);
        }

        if (baseDelay <= TimeSpan.Zero)
        {
            return TimeSpan.Zero;
        }

        var exponent = Math.Clamp(attempt - 1, 0, 30);
        var scaledMs = baseDelay.TotalMilliseconds * Math.Pow(2, exponent);
        if (double.IsNaN(scaledMs) || double.IsInfinity(scaledMs) || scaledMs >= TimeSpan.MaxValue.TotalMilliseconds)
        {
            return maxDelay > TimeSpan.Zero ? maxDelay : TimeSpan.FromSeconds(10);
        }

        return Clamp(TimeSpan.FromMilliseconds(scaledMs));
    }

    public static void ApplyStandardHeaders(HttpRequestMessage request, AuthenticationHeaderValue? authorization)
    {
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        request.Headers.Authorization = authorization;
    }

    public static bool IsApplicationJson(string? contentType)
    {
        if (string.IsNullOrWhiteSpace(contentType))
        {
            return false;
        }

        var semicolonIndex = contentType.IndexOf(';');
        var mediaType = (semicolonIndex >= 0 ? contentType[..semicolonIndex] : contentType).Trim();
        return string.Equals(mediaType, "application/json", StringComparison.OrdinalIgnoreCase);
    }

    public static bool IsHtmlContentType(string? contentType)
    {
        if (string.IsNullOrWhiteSpace(contentType))
        {
            return false;
        }

        var semicolonIndex = contentType.IndexOf(';');
        var mediaType = (semicolonIndex >= 0 ? contentType[..semicolonIndex] : contentType).Trim();
        return string.Equals(mediaType, "text/html", StringComparison.OrdinalIgnoreCase) ||
               string.Equals(mediaType, "application/xhtml+xml", StringComparison.OrdinalIgnoreCase);
    }

    public static void EnsureNoRedirectOrHtmlTrap(HttpResponseMessage response, string operation)
    {
        var code = (int)response.StatusCode;
        if (code is >= 300 and < 400)
        {
            throw new OpenCodeProtocolException(
                $"OpenCode operation '{operation}' returned unexpected redirect HTTP {code}.",
                response.StatusCode);
        }

        var contentType = response.Content.Headers.ContentType?.ToString();
        if (IsHtmlContentType(contentType))
        {
            throw new OpenCodeProtocolException(
                $"OpenCode operation '{operation}' returned HTML instead of JSON (SPA fallback trap rejected).",
                response.StatusCode);
        }
    }

    public static async Task<string> ReadBoundedStringAsync(
        HttpContent content,
        int maxBytes,
        string operation,
        HttpStatusCode? statusCode,
        CancellationToken ct)
    {
        return await TryReadBoundedStringAsync(content, maxBytes, ct).ConfigureAwait(false)
            ?? throw new OpenCodeProtocolException(
                $"OpenCode operation '{operation}' response exceeded maximum allowed size of {maxBytes} bytes.",
                statusCode);
    }

    public static async ValueTask<string?> TryReadBoundedStringAsync(
        HttpContent content, int maxBytes, CancellationToken ct)
    {
        var length = content.Headers.ContentLength;
        if (length > maxBytes)
        {
            return null;
        }

        await using var stream = await content.ReadAsStreamAsync(ct).ConfigureAwait(false);
        // Keep room to detect an over-limit body even when Content-Length is absent or inaccurate.
        var pool = ArrayPool<byte>.Shared;
        var buffer = pool.Rent(length is { } size ? Math.Min((int)size + 1, 8192) : 4096);
        var used = 0;
        try
        {
            while (true)
            {
                if (used == buffer.Length)
                {
                    var larger = pool.Rent(Math.Min(used * 2, maxBytes + 1));
                    buffer.AsSpan(0, used).CopyTo(larger);
                    pool.Return(buffer, clearArray: true);
                    buffer = larger;
                }

                var available = Math.Min(buffer.Length, maxBytes + 1) - used;
                var read = await stream.ReadAsync(buffer.AsMemory(used, available), ct).ConfigureAwait(false);
                if (read == 0)
                {
                    return Encoding.UTF8.GetString(buffer, 0, used);
                }

                used += read;
                if (used > maxBytes)
                {
                    return null;
                }
            }
        }
        finally
        {
            pool.Return(buffer, clearArray: true);
        }
    }

    public static async Task<JsonDocument?> ReadValidatedJsonAsync(
        HttpResponseMessage response,
        string operation,
        bool allowEmptyOrNoContent,
        CancellationToken ct,
        int maxBytes = MaxControlBodyBytes)
    {
        EnsureNoRedirectOrHtmlTrap(response, operation);

        if (response.StatusCode == HttpStatusCode.Unauthorized)
        {
            throw new OpenCodeProtocolException(
                $"OpenCode operation '{operation}' failed with HTTP 401 Unauthorized.",
                HttpStatusCode.Unauthorized);
        }

        if (response.StatusCode == HttpStatusCode.NoContent)
        {
            if (allowEmptyOrNoContent)
            {
                return null;
            }

            throw new OpenCodeProtocolException(
                $"OpenCode operation '{operation}' returned HTTP 204 No Content when a JSON payload was required.",
                HttpStatusCode.NoContent);
        }

        var body = await ReadBoundedStringAsync(response.Content, maxBytes, operation, response.StatusCode, ct)
            .ConfigureAwait(false);
        var contentType = response.Content.Headers.ContentType?.ToString();

        if (!response.IsSuccessStatusCode)
        {
            throw new OpenCodeProtocolException(
                $"OpenCode operation '{operation}' failed with HTTP {(int)response.StatusCode}.",
                response.StatusCode);
        }

        if (string.IsNullOrWhiteSpace(body))
        {
            if (allowEmptyOrNoContent)
            {
                return null;
            }

            throw new OpenCodeProtocolException(
                $"OpenCode operation '{operation}' returned an empty body when a JSON payload was required.",
                response.StatusCode);
        }

        // Strict application/json check rejects text/plain or text/html 200 OK SPA traps.
        if (!IsApplicationJson(contentType))
        {
            throw new OpenCodeProtocolException(
                $"OpenCode operation '{operation}' returned non-JSON Content-Type '{contentType ?? "<none>"}'.",
                response.StatusCode);
        }

        try
        {
            return JsonDocument.Parse(body);
        }
        catch (JsonException ex)
        {
            throw new OpenCodeProtocolException(
                $"OpenCode operation '{operation}' returned malformed JSON.",
                response.StatusCode,
                ex);
        }
    }

    public static ProbeResult MapProbeResult(
        ProviderInstanceId instanceId,
        OpenCodeProbeResult probe,
        OpenCodeGeneration? expectedGeneration,
        bool disableV2BackgroundCompaction,
        DateTimeOffset probedAt)
    {
        var diagnostics = new List<string>();
        if (!string.IsNullOrWhiteSpace(probe.MatchedEndpoint))
        {
            diagnostics.Add($"endpoint={probe.MatchedEndpoint}");
        }

        if (probe.ServerPid is { } pid)
        {
            diagnostics.Add($"pid={pid}");
        }

        if (!string.IsNullOrWhiteSpace(probe.ErrorDetail))
        {
            diagnostics.Add(probe.ErrorDetail);
        }

        if (!probe.IsSuccess || probe.Version is not { } version)
        {
            var status = probe.Status switch
            {
                OpenCodeProbeStatus.Unauthorized => ProbeStatus.Unauthenticated,
                OpenCodeProbeStatus.NotOpenCode or OpenCodeProbeStatus.InvalidUrl => ProbeStatus.NotThisProvider,
                OpenCodeProbeStatus.Unreachable or OpenCodeProbeStatus.TimedOut => ProbeStatus.Unreachable,
                _ => ProbeStatus.NotThisProvider,
            };

            return new ProbeResult(instanceId, status, null, ProviderCapabilities.None, probedAt, diagnostics);
        }

        if (expectedGeneration is { } expected && probe.Generation != expected)
        {
            diagnostics.Add($"generation_mismatch:expected={expected},actual={probe.Generation}");
            return new ProbeResult(
                instanceId,
                ProbeStatus.UnsupportedVersion,
                null,
                ProviderCapabilities.None,
                probedAt,
                diagnostics);
        }

        return probe.Generation switch
        {
            OpenCodeGeneration.V1 => new ProbeResult(
                instanceId,
                ProbeStatus.Ready,
                ProviderGeneration.OpenCodeV1(version.Raw),
                OpenCodeV1Adapter.DefaultCapabilities,
                probedAt,
                diagnostics),
            OpenCodeGeneration.V2 => new ProbeResult(
                instanceId,
                ProbeStatus.Ready,
                ProviderGeneration.OpenCodeV2(version.Raw),
                OpenCodeV2Adapter.ComputeCapabilities(probe.SupportsV2NativeBackgroundCompaction && !disableV2BackgroundCompaction),
                probedAt,
                diagnostics),
            _ => new ProbeResult(
                instanceId,
                ProbeStatus.NotThisProvider,
                null,
                ProviderCapabilities.None,
                probedAt,
                diagnostics),
        };
    }

    public static DateTimeOffset FromUnixTimeMsOrFallback(long? ms, DateTimeOffset fallback)
    {
        if (ms is not > 0)
        {
            return fallback;
        }

        try
        {
            return DateTimeOffset.FromUnixTimeMilliseconds(ms.Value);
        }
        catch (ArgumentOutOfRangeException)
        {
            return fallback;
        }
    }

    public static DateTimeOffset ParseUnixTimeMsOrFallback(JsonElement element, ReadOnlySpan<byte> propertyName, DateTimeOffset fallback)
    {
        if (element.ValueKind == JsonValueKind.Object &&
            element.TryGetProperty(propertyName, out var prop) &&
            prop.ValueKind == JsonValueKind.Number &&
            prop.TryGetInt64(out var ms) &&
            ms > 0)
        {
            return FromUnixTimeMsOrFallback(ms, fallback);
        }

        return fallback;
    }

    public static long SaturatingAdd(long left, long right)
    {
        if (left <= 0)
        {
            return Math.Max(0, right);
        }

        if (right <= 0)
        {
            return left;
        }

        return left > long.MaxValue - right ? long.MaxValue : left + right;
    }

    public static long ComputeContextTokens(TokenUsage usage) =>
        SaturatingAdd(SaturatingAdd(Math.Max(0, usage.Input), Math.Max(0, usage.CacheRead)), Math.Max(0, usage.CacheWrite));

    public static TokenUsage ParseTokenUsage(JsonElement? tokensElement, decimal costUsd = 0m, bool inclusiveComponents = false)
    {
        var clampedCost = costUsd < 0m ? 0m : costUsd;
        if (tokensElement is not { ValueKind: JsonValueKind.Object } tokens)
        {
            return new TokenUsage(0, 0, 0, 0, 0, clampedCost);
        }

        var input = Math.Max(0, ReadInt64(tokens, "input"u8));
        var output = Math.Max(0, ReadInt64(tokens, "output"u8));
        var reasoning = Math.Max(0, ReadInt64(tokens, "reasoning"u8));
        long cacheRead = 0;
        long cacheWrite = 0;

        if (tokens.TryGetProperty("cache"u8, out var cache) && cache.ValueKind == JsonValueKind.Object)
        {
            cacheRead = Math.Max(0, ReadInt64(cache, "read"u8));
            cacheWrite = Math.Max(0, ReadInt64(cache, "write"u8));
        }

        if (inclusiveComponents)
        {
            var cacheTotal = SaturatingAdd(cacheRead, cacheWrite);
            input = input > cacheTotal ? input - cacheTotal : 0;
            output = output > reasoning ? output - reasoning : 0;
        }

        // Saturate across all components so TokenUsage.Total (checked sum) can never overflow.
        var budget = long.MaxValue;
        input = ClampToBudget(input, ref budget);
        output = ClampToBudget(output, ref budget);
        cacheRead = ClampToBudget(cacheRead, ref budget);
        cacheWrite = ClampToBudget(cacheWrite, ref budget);
        reasoning = ClampToBudget(reasoning, ref budget);

        return new TokenUsage(input, output, cacheRead, cacheWrite, reasoning, clampedCost);
    }

    private static long ClampToBudget(long value, ref long remainingBudget)
    {
        if (value <= 0 || remainingBudget <= 0)
        {
            return 0;
        }

        var clamped = Math.Min(value, remainingBudget);
        remainingBudget -= clamped;
        return clamped;
    }

    public static long ReadInt64(JsonElement obj, ReadOnlySpan<byte> name)
    {
        if (obj.ValueKind == JsonValueKind.Object &&
            obj.TryGetProperty(name, out var prop) &&
            prop.ValueKind == JsonValueKind.Number &&
            prop.TryGetInt64(out var value))
        {
            return value;
        }

        return 0;
    }

    public static decimal ReadDecimal(JsonElement obj, ReadOnlySpan<byte> name)
    {
        if (obj.ValueKind == JsonValueKind.Object &&
            obj.TryGetProperty(name, out var prop) &&
            prop.ValueKind == JsonValueKind.Number &&
            prop.TryGetDecimal(out var value))
        {
            return value;
        }

        return 0m;
    }

    public static string? ReadString(JsonElement obj, ReadOnlySpan<byte> name)
    {
        if (obj.ValueKind == JsonValueKind.Object &&
            obj.TryGetProperty(name, out var prop) &&
            prop.ValueKind == JsonValueKind.String)
        {
            return prop.GetString();
        }

        return null;
    }

    public static bool ReadBool(JsonElement obj, ReadOnlySpan<byte> name)
    {
        if (obj.ValueKind == JsonValueKind.Object &&
            obj.TryGetProperty(name, out var prop) &&
            prop.ValueKind is JsonValueKind.True or JsonValueKind.False)
        {
            return prop.GetBoolean();
        }

        return false;
    }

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

    /// <summary>
    /// Zero-allocation single-pass check for <c>{"type":"server.connected",...}</c> over raw UTF-8 SSE bytes.
    /// Malformed or non-matching frames return <c>false</c> so the caller routes them through normal processing.
    /// </summary>
    public static bool IsServerConnectedUtf8(ReadOnlySpan<byte> utf8)
    {
        if (utf8.IsEmpty)
        {
            return false;
        }

        try
        {
            var reader = new Utf8JsonReader(utf8, isFinalBlock: true, state: default);
            if (!reader.Read() || reader.TokenType != JsonTokenType.StartObject)
            {
                return false;
            }

            var matched = false;
            while (reader.Read() && reader.TokenType != JsonTokenType.EndObject)
            {
                if (reader.TokenType != JsonTokenType.PropertyName)
                {
                    return false;
                }

                var isType = reader.ValueTextEquals("type"u8);
                if (!reader.Read())
                {
                    return false;
                }

                if (isType)
                {
                    if (reader.TokenType != JsonTokenType.String || !reader.ValueTextEquals("server.connected"u8))
                    {
                        return false;
                    }

                    matched = true;
                }
                else if (!reader.TrySkip())
                {
                    return false;
                }
            }

            return matched && reader.TokenType == JsonTokenType.EndObject && !reader.Read();
        }
        catch (JsonException)
        {
            return false;
        }
    }
}
