using System.Collections.Immutable;
using System.Diagnostics.CodeAnalysis;

namespace Noe.Providers.Profiles;

/// <summary>Wire protocol spoken by an endpoint (Astra M14).</summary>
public enum WireApi
{
    ChatCompletions,
    Responses,

    /// <summary>Responses API without server-side conversation state (<c>store=false</c>, no <c>previous_response_id</c>).</summary>
    StatelessResponses,
    AnthropicMessages,
    GeminiGenerateContent,
}

/// <summary>How the model ID is spelled on the wire.</summary>
public enum ModelIdFormat
{
    /// <summary>Bare ID, e.g. <c>muse-ember-1.1</c>.</summary>
    Bare,

    /// <summary>Provider-prefixed ID, e.g. <c>meta/muse-ember-1.1</c>.</summary>
    Prefixed,
}

/// <summary>Where the reasoning-effort knob lives in the request body.</summary>
public enum ReasoningParameterStyle
{
    None,

    /// <summary>Top-level <c>reasoning_effort</c> (Chat Completions style).</summary>
    FlatReasoningEffort,

    /// <summary>Nested <c>reasoning.effort</c> (Responses style).</summary>
    NestedReasoningEffort,
}

/// <summary>
/// Versioned per-(model, endpoint) wire contract: model ID format, wire API, parameter mapping and
/// capability flags. Profiles are data with effective dates; the newest effective version wins.
/// </summary>
public sealed record EndpointWireProfile
{
    public required ModelRef Model { get; init; }

    /// <summary>Endpoint key, e.g. <c>google-vertex</c>, <c>deepseek</c>, <c>openrouter</c>.</summary>
    public required string Endpoint { get; init; }

    public required WireApi Api { get; init; }

    public required ModelIdFormat IdFormat { get; init; }

    public ReasoningParameterStyle ReasoningParameter { get; init; } = ReasoningParameterStyle.None;

    public bool ParallelToolCalls { get; init; } = true;

    public bool StrictToolSchemas { get; init; } = true;

    /// <summary>Serving precision, e.g. <c>bf16</c> or <c>fp8</c>; <see langword="null"/> when undisclosed.</summary>
    public string? Precision { get; init; }

    public DateOnly EffectiveFrom { get; init; } = DateOnly.MinValue;

    /// <summary>The model ID as it must be sent to this endpoint.</summary>
    public string WireModelId => IdFormat == ModelIdFormat.Bare ? Model.BareId : Model.Id;

    /// <summary>The JSON path of the reasoning-effort parameter, or <see langword="null"/> when unsupported.</summary>
    public string? ReasoningParameterPath => ReasoningParameter switch
    {
        ReasoningParameterStyle.FlatReasoningEffort => "reasoning_effort",
        ReasoningParameterStyle.NestedReasoningEffort => "reasoning.effort",
        _ => null,
    };

    public string Describe() =>
        $"{Endpoint}: {Api} model='{WireModelId}' ({IdFormat})"
        + (ReasoningParameterPath is { } p ? $", effort via '{p}'" : "")
        + (Precision is { } prec ? $", {prec}" : "")
        + $", parallel_tool_calls={ParallelToolCalls}, strict_schemas={StrictToolSchemas}";
}

/// <summary>Versioned catalog of <see cref="EndpointWireProfile"/> entries.</summary>
public sealed class EndpointWireCatalog
{
    private readonly ImmutableArray<EndpointWireProfile> _entries;
    private readonly ImmutableDictionary<string, string> _defaultEndpoints;

    public EndpointWireCatalog(
        IEnumerable<EndpointWireProfile> entries,
        IReadOnlyDictionary<string, string>? defaultEndpoints = null)
    {
        ArgumentNullException.ThrowIfNull(entries);
        _entries = [.. entries];
        _defaultEndpoints = (defaultEndpoints ?? new Dictionary<string, string>())
            .ToImmutableDictionary(StringComparer.OrdinalIgnoreCase);
    }

    public ImmutableArray<EndpointWireProfile> Entries => _entries;

    /// <summary>The endpoint used when a caller does not pin one.</summary>
    public string? DefaultEndpointFor(ModelRef model)
    {
        if (_defaultEndpoints.TryGetValue(model.Id, out var endpoint))
        {
            return endpoint;
        }

        return _entries.Where(e => Same(e.Model, model)).Select(e => e.Endpoint).FirstOrDefault();
    }

    /// <summary>Resolves the newest wire profile effective on <paramref name="on"/>.</summary>
    public bool TryResolve(ModelRef model, string? endpoint, DateOnly on, [NotNullWhen(true)] out EndpointWireProfile? profile)
    {
        endpoint ??= DefaultEndpointFor(model);
        var match = _entries
            .Where(e => Same(e.Model, model)
                        && string.Equals(e.Endpoint, endpoint, StringComparison.OrdinalIgnoreCase)
                        && e.EffectiveFrom <= on)
            .OrderByDescending(e => e.EffectiveFrom)
            .FirstOrDefault();
        profile = match;
        return match is not null;
    }

    public EndpointWireProfile Resolve(ModelRef model, string? endpoint, DateOnly on) =>
        TryResolve(model, endpoint, on, out var p)
            ? p
            : throw new KeyNotFoundException(
                $"No wire profile for model '{model}' at endpoint '{endpoint ?? DefaultEndpointFor(model) ?? "<none>"}' effective {on:yyyy-MM-dd}.");

    private static bool Same(ModelRef a, ModelRef b) => string.Equals(a.Id, b.Id, StringComparison.OrdinalIgnoreCase);

    /// <summary>Default December 2026 wire profiles for every built-in model.</summary>
    public static EndpointWireCatalog CreateDefault()
    {
        var from = new DateOnly(2026, 12, 1);
        EndpointWireProfile[] entries =
        [
            // Google-hosted Muse: stateless Responses, bare model IDs, nested reasoning.effort (Astra M14).
            new()
            {
                Model = KnownModels.MuseEmber, Endpoint = "google-vertex", Api = WireApi.StatelessResponses,
                IdFormat = ModelIdFormat.Bare, ReasoningParameter = ReasoningParameterStyle.NestedReasoningEffort,
                Precision = "bf16", EffectiveFrom = from,
            },
            new()
            {
                Model = KnownModels.MuseEmber, Endpoint = "openrouter", Api = WireApi.ChatCompletions,
                IdFormat = ModelIdFormat.Prefixed, ReasoningParameter = ReasoningParameterStyle.FlatReasoningEffort,
                EffectiveFrom = from,
            },
            new()
            {
                Model = KnownModels.DeepSeekFlash, Endpoint = "deepseek", Api = WireApi.ChatCompletions,
                IdFormat = ModelIdFormat.Bare, ReasoningParameter = ReasoningParameterStyle.FlatReasoningEffort,
                Precision = "fp8", EffectiveFrom = from,
            },
            new()
            {
                Model = KnownModels.DeepSeekFlash, Endpoint = "openrouter", Api = WireApi.ChatCompletions,
                IdFormat = ModelIdFormat.Prefixed, ReasoningParameter = ReasoningParameterStyle.FlatReasoningEffort,
                Precision = "fp8", EffectiveFrom = from,
            },
            new()
            {
                Model = KnownModels.DeepSeekFlashFast, Endpoint = "opencode-go", Api = WireApi.ChatCompletions,
                IdFormat = ModelIdFormat.Bare, ReasoningParameter = ReasoningParameterStyle.FlatReasoningEffort,
                EffectiveFrom = from,
            },
            new()
            {
                Model = KnownModels.DeepSeekPro, Endpoint = "deepseek", Api = WireApi.ChatCompletions,
                IdFormat = ModelIdFormat.Bare, ReasoningParameter = ReasoningParameterStyle.FlatReasoningEffort,
                EffectiveFrom = from,
            },
            new()
            {
                Model = KnownModels.GptAstra, Endpoint = "openai", Api = WireApi.Responses,
                IdFormat = ModelIdFormat.Bare, ReasoningParameter = ReasoningParameterStyle.NestedReasoningEffort,
                EffectiveFrom = from,
            },
            new()
            {
                Model = KnownModels.ClaudeOpus, Endpoint = "anthropic", Api = WireApi.AnthropicMessages,
                IdFormat = ModelIdFormat.Bare, EffectiveFrom = from,
            },
            new()
            {
                Model = KnownModels.GeminiNeon, Endpoint = "google", Api = WireApi.GeminiGenerateContent,
                IdFormat = ModelIdFormat.Bare, EffectiveFrom = from,
            },
            new()
            {
                Model = KnownModels.FireworksEmber1, Endpoint = "fireworks", Api = WireApi.ChatCompletions,
                IdFormat = ModelIdFormat.Prefixed, EffectiveFrom = from,
            },
        ];

        var defaults = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            [KnownModels.MuseEmber.Id] = "google-vertex",
            [KnownModels.DeepSeekFlash.Id] = "deepseek",
            [KnownModels.DeepSeekFlashFast.Id] = "opencode-go",
            [KnownModels.DeepSeekPro.Id] = "deepseek",
            [KnownModels.GptAstra.Id] = "openai",
            [KnownModels.ClaudeOpus.Id] = "anthropic",
            [KnownModels.GeminiNeon.Id] = "google",
            [KnownModels.FireworksEmber1.Id] = "fireworks",
        };

        return new EndpointWireCatalog(entries, defaults);
    }
}
