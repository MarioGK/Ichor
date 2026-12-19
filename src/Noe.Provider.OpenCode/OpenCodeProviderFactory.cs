using System.Buffers;
using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Provider.OpenCode.Lifecycle;
using Noe.Provider.OpenCode.Probe;
using Noe.Provider.OpenCode.V1;
using Noe.Provider.OpenCode.V2;

namespace Noe.Provider.OpenCode;

/// <summary>
/// Exception thrown when an OpenCode HTTP/SSE endpoint violates the direct HTTP/JSON protocol
/// (for example returning an SPA HTML 200 trap, an unexpected redirect, or a malformed JSON payload).
/// Never echoes credentials or sensitive query parameters.
/// </summary>
public sealed class OpenCodeProtocolException : Exception
{
    public OpenCodeProtocolException(string message, HttpStatusCode? statusCode = null, Exception? innerException = null)
        : base(message, innerException)
    {
        StatusCode = statusCode;
    }

    public HttpStatusCode? StatusCode { get; }
}

/// <summary>
/// Configuration options for creating an OpenCode v1 or v2 direct HTTP/SSE provider adapter instance.
/// </summary>
public sealed class OpenCodeProviderOptions
{
    /// <summary>Stable provider instance identity registered with Noe.</summary>
    public ProviderInstanceId InstanceId { get; set; } = new("opencode-default");

    /// <summary>
    /// Base URL of an existing OpenCode server (for example <c>http://127.0.0.1:4096</c>).
    /// When omitted, <see cref="OpenCodeProviderFactory"/> acquires a managed server via <see cref="OpenCodeServerOwner"/>.
    /// </summary>
    public string? BaseUrl { get; set; }

    /// <summary>Optional Basic auth password sent with UTF-8 username <c>opencode</c>.</summary>
    [JsonIgnore]
    public string? ServerPassword { get; set; }

    /// <summary>Executable name or absolute path to the OpenCode CLI binary (used for managed servers).</summary>
    public string BinaryPath { get; set; } = "opencode";

    /// <summary>Default working directory for managed servers and newly opened sessions.</summary>
    public string WorkingDirectory { get; set; } = Environment.CurrentDirectory;

    /// <summary>Optional root directory isolating per-instance OpenCode config and state.</summary>
    public string? InstanceStateDirectory { get; set; }

    /// <summary>Loopback hostname bound by managed <c>opencode serve</c> instances.</summary>
    public string Hostname { get; set; } = "127.0.0.1";

    /// <summary>Explicit port for managed servers; <c>0</c> allocates an ephemeral loopback port.</summary>
    public int Port { get; set; }

    /// <summary>Explicit caller-supplied environment overrides for managed servers.</summary>
    public IReadOnlyDictionary<string, string>? EnvironmentOverrides { get; set; }

    /// <summary>Startup timeout when launching a managed server.</summary>
    public TimeSpan StartupTimeout { get; set; } = TimeSpan.FromSeconds(30);

    /// <summary>Per-endpoint HTTP version probe timeout.</summary>
    public TimeSpan ProbeTimeout { get; set; } = TimeSpan.FromSeconds(5);

    /// <summary>Per-request timeout for synchronous OpenCode REST calls.</summary>
    public TimeSpan RequestTimeout { get; set; } = TimeSpan.FromSeconds(30);

    /// <summary>Grace period between <c>SIGTERM</c> and <c>SIGKILL</c> when shutting down a managed server.</summary>
    public TimeSpan ShutdownGracePeriod { get; set; } = TimeSpan.FromSeconds(5);

    /// <summary>Optional idle shutdown delay for managed servers after the last lease is released.</summary>
    public TimeSpan IdleShutdownDelay { get; set; } = TimeSpan.Zero;

    /// <summary>Maximum SSE silence before treating the stream as stalled (defaults to 45s).</summary>
    public TimeSpan SseStallTimeout { get; set; } = TimeSpan.FromSeconds(45);

    /// <summary>Timeout for establishing an SSE HTTP subscription.</summary>
    public TimeSpan SseConnectTimeout { get; set; } = TimeSpan.FromSeconds(10);

    /// <summary>Initial reconnect backoff delay on SSE disconnect or stall.</summary>
    public TimeSpan SseReconnectDelay { get; set; } = TimeSpan.FromMilliseconds(250);

    /// <summary>Upper bound on SSE reconnect delay.</summary>
    public TimeSpan SseMaxReconnectDelay { get; set; } = TimeSpan.FromSeconds(10);

    /// <summary>Maximum SSE reconnect attempts per turn before failing closed.</summary>
    public int SseMaxReconnectAttempts { get; set; } = 3;

    /// <summary>
    /// Explicitly disables OpenCode v2 native background compaction (even when version &gt;= 2.3.1).
    /// </summary>
    public bool DisableV2BackgroundCompaction { get; set; }

    /// <summary>Optional fallback provider ID for OpenCode v1 <c>session.summarize</c>.</summary>
    public string? DefaultProviderId { get; set; }

    /// <summary>Optional fallback model ID for OpenCode v1 <c>session.summarize</c>.</summary>
    public string? DefaultModelId { get; set; }

    public override string ToString()
    {
        var passwordDisplay = string.IsNullOrEmpty(ServerPassword) ? "<null>" : "<redacted>";
        return $"OpenCodeProviderOptions {{ InstanceId = {InstanceId}, BaseUrl = {BaseUrl ?? "<null>"}, ServerPassword = {passwordDisplay}, BinaryPath = {BinaryPath}, WorkingDirectory = {WorkingDirectory}, Hostname = {Hostname}, Port = {Port} }}";
    }
}

/// <summary>
/// Shared HTTP validation, path-traversal protection, and probe-mapping helpers for OpenCode v1 and v2 direct HTTP/SSE adapters.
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

    public static DateTimeOffset ParseUnixTimeMsOrFallback(JsonElement element, string propertyName, DateTimeOffset fallback)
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

        var input = Math.Max(0, ReadInt64(tokens, "input"));
        var output = Math.Max(0, ReadInt64(tokens, "output"));
        var reasoning = Math.Max(0, ReadInt64(tokens, "reasoning"));
        long cacheRead = 0;
        long cacheWrite = 0;

        if (tokens.TryGetProperty("cache", out var cache) && cache.ValueKind == JsonValueKind.Object)
        {
            cacheRead = Math.Max(0, ReadInt64(cache, "read"));
            cacheWrite = Math.Max(0, ReadInt64(cache, "write"));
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

    public static long ReadInt64(JsonElement obj, string name)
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

    public static decimal ReadDecimal(JsonElement obj, string name)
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

    public static string? ReadString(JsonElement obj, string name)
    {
        if (obj.ValueKind == JsonValueKind.Object &&
            obj.TryGetProperty(name, out var prop) &&
            prop.ValueKind == JsonValueKind.String)
        {
            return prop.GetString();
        }

        return null;
    }

    public static bool ReadBool(JsonElement obj, string name)
    {
        if (obj.ValueKind == JsonValueKind.Object &&
            obj.TryGetProperty(name, out var prop) &&
            prop.ValueKind is JsonValueKind.True or JsonValueKind.False)
        {
            return prop.GetBoolean();
        }

        return false;
    }
}

/// <summary>
/// Probes an OpenCode HTTP server (or launches a managed <c>opencode serve</c> via <see cref="OpenCodeServerOwner"/>)
/// and instantiates either <see cref="OpenCodeV1Adapter"/> (<see cref="HarnessParity.OpenCodeV1"/>) or
/// <see cref="OpenCodeV2Adapter"/> (<see cref="HarnessParity.OpenCodeV2"/>). Fails closed on unknown generation or HTML 200 traps.
/// </summary>
public sealed class OpenCodeProviderFactory
{
    private readonly Func<HttpMessageHandler>? _handlerFactory;
    private readonly IOpenCodeProcessLauncher? _processLauncher;
    private readonly OpenCodeServerLedger? _serverLedger;
    private readonly IProcessInspector? _processInspector;
    private readonly Func<int>? _portAllocator;
    private readonly TimeProvider _timeProvider;

    public OpenCodeProviderFactory(
        Func<HttpMessageHandler>? handlerFactory = null,
        IOpenCodeProcessLauncher? processLauncher = null,
        OpenCodeServerLedger? serverLedger = null,
        IProcessInspector? processInspector = null,
        Func<int>? portAllocator = null,
        TimeProvider? timeProvider = null)
    {
        _handlerFactory = handlerFactory;
        _processLauncher = processLauncher;
        _serverLedger = serverLedger;
        _processInspector = processInspector;
        _portAllocator = portAllocator;
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    /// <summary>
    /// Probes an OpenCode server URL and returns a Noe <see cref="ProbeResult"/> without creating an adapter.
    /// </summary>
    public async Task<ProbeResult> ProbeInstanceAsync(
        ProviderInstanceId instanceId,
        string baseUrl,
        string? serverPassword = null,
        TimeSpan? probeTimeout = null,
        bool disableV2BackgroundCompaction = false,
        CancellationToken ct = default)
    {
        OpenCodeHttpHelpers.ParseAndValidateBaseUri(baseUrl);
        using var probe = CreateProbe();
        var raw = await probe.ProbeServerAsync(
            baseUrl,
            new OpenCodeProbeOptions
            {
                ServerPassword = serverPassword,
                RequestTimeout = probeTimeout ?? TimeSpan.FromSeconds(5),
            },
            ct).ConfigureAwait(false);

        return OpenCodeHttpHelpers.MapProbeResult(
            instanceId,
            raw,
            expectedGeneration: null,
            disableV2BackgroundCompaction: disableV2BackgroundCompaction,
            probedAt: _timeProvider.GetUtcNow());
    }

    /// <summary>
    /// Probes the configured OpenCode instance first and returns either <see cref="OpenCodeV1Adapter"/> or
    /// <see cref="OpenCodeV2Adapter"/>. Fails closed with <see cref="OpenCodeServerException"/> on unknown generation,
    /// HTML 200 trap, authentication failure, or unreachable server.
    /// </summary>
    public Task<INoeProviderAdapter> CreateForInstanceAsync(
        ProviderInstanceId instanceId,
        string baseUrl,
        string? serverPassword = null,
        CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(baseUrl);
        return CreateForInstanceAsync(
            new OpenCodeProviderOptions
            {
                InstanceId = instanceId,
                BaseUrl = baseUrl,
                ServerPassword = serverPassword,
            },
            ct);
    }

    /// <summary>
    /// Probes the configured OpenCode instance (external URL or managed <see cref="OpenCodeServerOwner"/>) and selects
    /// the exact generation adapter (<see cref="OpenCodeV1Adapter"/> or <see cref="OpenCodeV2Adapter"/>).
    /// </summary>
    public async Task<INoeProviderAdapter> CreateForInstanceAsync(
        OpenCodeProviderOptions options,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(options);

        if (!string.IsNullOrWhiteSpace(options.BaseUrl))
        {
            OpenCodeHttpHelpers.ParseAndValidateBaseUri(options.BaseUrl);
            var probe = CreateProbe();
            try
            {
                var probeResult = await probe.ProbeWhenReadyAsync(
                    options.BaseUrl,
                    new OpenCodeProbeOptions
                    {
                        ServerPassword = options.ServerPassword,
                        RequestTimeout = options.ProbeTimeout,
                    },
                    ct).ConfigureAwait(false);

                if (!probeResult.IsSuccess || probeResult.Version is not { } version)
                {
                    throw new OpenCodeServerException(
                        probeResult.ErrorDetail ?? "Server failed OpenCode generation probe (fail-closed).",
                        probeResult.Status);
                }

                var adapter = CreateAdapterForGeneration(
                    options,
                    baseUrl: options.BaseUrl.Trim().TrimEnd('/'),
                    serverPassword: options.ServerPassword,
                    generation: probeResult.Generation,
                    version: version,
                    supportsV2NativeBackgroundCompaction: probeResult.SupportsV2NativeBackgroundCompaction && !options.DisableV2BackgroundCompaction,
                    probe: probe,
                    ownedServerOwner: null,
                    ownedServerLease: null);

                probe = null; // ownership transferred to adapter
                return adapter;
            }
            finally
            {
                probe?.Dispose();
            }
        }

        // Managed server lifecycle via OpenCodeServerOwner (E05a).
        var managedProbe = CreateProbe();
        var serverOwner = new OpenCodeServerOwner(
            new OpenCodeServerOwnerOptions
            {
                ProviderInstanceId = options.InstanceId.Value,
                BinaryPath = options.BinaryPath,
                WorkingDirectory = options.WorkingDirectory,
                InstanceStateDirectory = options.InstanceStateDirectory,
                ServerPassword = options.ServerPassword,
                Hostname = options.Hostname,
                Port = options.Port,
                EnvironmentOverrides = options.EnvironmentOverrides,
                StartupTimeout = options.StartupTimeout,
                ProbeTimeout = options.ProbeTimeout,
                ShutdownGracePeriod = options.ShutdownGracePeriod,
                IdleShutdownDelay = options.IdleShutdownDelay,
                DisableV2BackgroundCompaction = options.DisableV2BackgroundCompaction,
            },
            managedProbe,
            _processLauncher,
            _serverLedger,
            _processInspector,
            _portAllocator,
            hostEnvironment: null,
            timeProvider: _timeProvider);

        OpenCodeServerLease? lease = null;
        try
        {
            lease = await serverOwner.AcquireAsync(ct).ConfigureAwait(false);
            var adapter = CreateAdapterForGeneration(
                options,
                baseUrl: lease.BaseUrl,
                serverPassword: lease.ServerPassword,
                generation: lease.Generation,
                version: lease.Version,
                supportsV2NativeBackgroundCompaction: lease.SupportsV2NativeBackgroundCompaction && !options.DisableV2BackgroundCompaction,
                probe: managedProbe,
                ownedServerOwner: serverOwner,
                ownedServerLease: lease);

            managedProbe = null;
            serverOwner = null;
            lease = null;
            return adapter;
        }
        finally
        {
            if (lease is not null)
            {
                await lease.DisposeAsync().ConfigureAwait(false);
            }

            if (serverOwner is not null)
            {
                await serverOwner.DisposeAsync().ConfigureAwait(false);
            }

            managedProbe?.Dispose();
        }
    }

    private INoeProviderAdapter CreateAdapterForGeneration(
        OpenCodeProviderOptions options,
        string baseUrl,
        string? serverPassword,
        OpenCodeGeneration generation,
        OpenCodeSemanticVersion version,
        bool supportsV2NativeBackgroundCompaction,
        OpenCodeVersionProbe probe,
        OpenCodeServerOwner? ownedServerOwner,
        OpenCodeServerLease? ownedServerLease)
    {
        OpenCodeSseReader? sseReader = null;
        HttpClient? httpClient = null;
        try
        {
            // Keep caller-injected handlers independent for replay and custom transports.
            // Otherwise the probe owns one client for the entire adapter lifetime.
            if (_handlerFactory is null)
            {
                httpClient = probe.HttpClient;
                sseReader = new OpenCodeSseReader(httpClient, _timeProvider);
            }
            else
            {
                httpClient = new HttpClient(_handlerFactory(), disposeHandler: false)
                {
                    Timeout = Timeout.InfiniteTimeSpan,
                };
                sseReader = new OpenCodeSseReader(_handlerFactory(), disposeHandler: false, _timeProvider);
            }

            return generation switch
            {
                OpenCodeGeneration.V1 => new OpenCodeV1Adapter(
                    options: options,
                    baseUrl: baseUrl,
                    serverPassword: serverPassword,
                    version: version,
                    httpClient: httpClient,
                    ownsHttpClient: _handlerFactory is not null,
                    probe: probe,
                    ownsProbe: true,
                    sseReader: sseReader,
                    ownsSseReader: true,
                    ownedServerOwner: ownedServerOwner,
                    ownedServerLease: ownedServerLease,
                    timeProvider: _timeProvider),

                OpenCodeGeneration.V2 => new OpenCodeV2Adapter(
                    options: options,
                    baseUrl: baseUrl,
                    serverPassword: serverPassword,
                    version: version,
                    supportsV2NativeBackgroundCompaction: supportsV2NativeBackgroundCompaction,
                    httpClient: httpClient,
                    ownsHttpClient: _handlerFactory is not null,
                    probe: probe,
                    ownsProbe: true,
                    sseReader: sseReader,
                    ownsSseReader: true,
                    ownedServerOwner: ownedServerOwner,
                    ownedServerLease: ownedServerLease,
                    timeProvider: _timeProvider),

                _ => throw new OpenCodeServerException(
                    "Unknown OpenCode server generation (fail-closed).",
                    OpenCodeProbeStatus.NotOpenCode),
            };
        }
        catch
        {
            if (_handlerFactory is not null)
            {
                httpClient?.Dispose();
            }

            sseReader?.Dispose();
            throw;
        }
    }

    private OpenCodeVersionProbe CreateProbe()
    {
        var handler = _handlerFactory?.Invoke();
        return handler is not null
            ? new OpenCodeVersionProbe(handler, disposeHandler: false, _timeProvider)
            : new OpenCodeVersionProbe(_timeProvider);
    }
}
