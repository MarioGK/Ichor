using System.Net;
using Noe.Primitives;
using Noe.Providers.Profiles;
using Noe.Providers.Routing;

namespace Noe.Providers.DirectApi;

/// <summary>
/// Configuration for <see cref="DirectApiProviderAdapter"/> (E03). Deliberately holds no secret material:
/// API keys are resolved dynamically per request through <see cref="IApiKeyProvider"/>.
/// </summary>
public sealed record DirectApiOptions
{
    public ProviderInstanceId InstanceId { get; init; } = new("direct-api");

    public required Uri BaseAddress { get; init; }

    public string ProfileVersion { get; init; } = "2026-12";

    /// <summary>Endpoint key in <see cref="EndpointWireCatalog"/> (e.g. <c>deepseek</c>, <c>google-vertex</c>, <c>openai</c>, <c>openrouter</c>, <c>anthropic</c>).</summary>
    public string? EndpointKey { get; init; }

    /// <summary>Default canonical model ID used when a profile reference does not map to a specific model.</summary>
    public string? DefaultModel { get; init; }

    /// <summary>Optional workspace identifier used to derive the deterministic <see cref="SharedCacheUserId"/>.</summary>
    public string? WorkspaceId { get; init; }

    /// <summary>Optional owner user identifier used to derive the deterministic <see cref="SharedCacheUserId"/>.</summary>
    public string? OwnerUserId { get; init; }

    /// <summary>Default task classification for <see cref="EmberOutputGuard"/>.</summary>
    public TaskKind TaskKind { get; init; } = TaskKind.Coding;

    public ReasoningEffort? DefaultReasoningEffort { get; init; } = ReasoningEffort.Medium;

    public int? DefaultMaxOutputTokens { get; init; }

    public bool EnableEmberOutputGuard { get; init; } = true;

    public int MaxRetries { get; init; } = 3;

    public TimeSpan BaseRetryDelay { get; init; } = TimeSpan.FromSeconds(1);

    public TimeSpan MaxRetryDelay { get; init; } = TimeSpan.FromSeconds(30);

    public TimeSpan RequestTimeout { get; init; } = TimeSpan.FromMinutes(2);

    /// <summary>Maximum allowed characters for a single SSE line before failing closed with a protocol error.</summary>
    public int MaxSseLineChars { get; init; } = DirectApiSseParser.DefaultMaxSseLineChars;

    /// <summary>Maximum allowed characters for a single SSE frame payload before failing closed with a protocol error.</summary>
    public int MaxSseFrameChars { get; init; } = DirectApiSseParser.DefaultMaxSseFrameChars;

    /// <summary>Maps a <see cref="Noe.Contracts.Providers.ModelProfileRef.ProfileId"/> to a canonical <see cref="ModelRef"/>.</summary>
    public IReadOnlyDictionary<string, string>? ProfileModelMap { get; init; }

    /// <summary>Optional system prompt applied to outbound requests when a session has no explicit system message.</summary>
    public string? DefaultSystemPrompt { get; init; }

    /// <summary>Optional Anthropic API version header value.</summary>
    public string AnthropicVersion { get; init; } = "2023-06-01";

    /// <summary>Optional effective date for wire-profile and pricing lookup (defaults to <c>TimeProvider</c> UTC date).</summary>
    public DateOnly? EffectiveDate { get; init; }

    /// <summary>
    /// Creates a hardened HTTP handler that never follows redirects (prevents auth header leakage and SSRF)
    /// and is tuned for concurrent HTTP/2 streaming SSE traffic.
    /// </summary>
    public static SocketsHttpHandler CreateNoRedirectHandler() => new()
    {
        AllowAutoRedirect = false,
        UseCookies = false,
        EnableMultipleHttp2Connections = true,
        PooledConnectionLifetime = TimeSpan.FromMinutes(15),
        PooledConnectionIdleTimeout = TimeSpan.FromMinutes(2),
        AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Brotli | DecompressionMethods.Deflate,
    };

    public override string ToString() =>
        $"DirectApiOptions(InstanceId={InstanceId}, BaseAddress={BaseAddress}, EndpointKey={EndpointKey ?? "<default>"}, ProfileVersion={ProfileVersion}, ApiKey=<redacted>)";
}

/// <summary>Dynamic, scoped API key resolver. Adapters never persist keys in configuration or logs.</summary>
public interface IApiKeyProvider
{
    ValueTask<string?> GetApiKeyAsync(ProviderInstanceId instanceId, string endpointKey, CancellationToken ct);
}

/// <summary>In-memory API key provider whose <see cref="ToString"/> always redacts the key.</summary>
public sealed class DelegateApiKeyProvider(Func<ProviderInstanceId, string, CancellationToken, ValueTask<string?>> resolver) : IApiKeyProvider
{
    private readonly Func<ProviderInstanceId, string, CancellationToken, ValueTask<string?>> _resolver =
        resolver ?? throw new ArgumentNullException(nameof(resolver));

    public ValueTask<string?> GetApiKeyAsync(ProviderInstanceId instanceId, string endpointKey, CancellationToken ct) =>
        _resolver(instanceId, endpointKey, ct);

    public override string ToString() => "DelegateApiKeyProvider(<redacted>)";
}

/// <summary>Static API key provider for tests or simple local wiring; never exposes the key in <see cref="ToString"/>.</summary>
public sealed class StaticApiKeyProvider(string apiKey) : IApiKeyProvider
{
    private readonly string _apiKey = apiKey ?? throw new ArgumentNullException(nameof(apiKey));

    public ValueTask<string?> GetApiKeyAsync(ProviderInstanceId instanceId, string endpointKey, CancellationToken ct) =>
        ValueTask.FromResult<string?>(string.IsNullOrWhiteSpace(_apiKey) ? null : _apiKey);

    public override string ToString() => "StaticApiKeyProvider(<redacted>)";
}
