using System.Collections.Frozen;
using System.Collections.Immutable;

namespace Noe.Providers.Routing;

/// <summary>A third-party endpoint OpenRouter offers for a model.</summary>
public sealed record OpenRouterEndpointCandidate
{
    public required string ProviderName { get; init; }

    public required string ModelId { get; init; }

    public string? Quantization { get; init; }

    public bool ParallelToolCalls { get; init; }

    public bool StrictToolSchemas { get; init; }

    /// <summary>Spot / preemptible capacity.</summary>
    public bool IsSpot { get; init; }

    public decimal InputPerMillion { get; init; }

    public decimal OutputPerMillion { get; init; }
}

public sealed record RejectedEndpoint(OpenRouterEndpointCandidate Candidate, ImmutableArray<string> Reasons);

public sealed record EndpointFilterResult(
    ImmutableArray<OpenRouterEndpointCandidate> Accepted,
    ImmutableArray<RejectedEndpoint> Rejected)
{
    public OpenRouterEndpointCandidate? Best => Accepted.IsDefaultOrEmpty ? null : Accepted[0];
}

/// <summary>
/// Pins OpenRouter traffic to endpoints that support parallel tool calls and strict tool schemas at
/// FP8 or better precision. FP4, unknown quantization and spot capacity are excluded.
/// </summary>
public static class OpenRouterEndpointFilter
{
    public static FrozenSet<string> AllowedQuantizations { get; } =
        new[] { "fp8", "bf16", "fp16" }.ToFrozenSet(StringComparer.OrdinalIgnoreCase);

    /// <summary>Filters and orders accepted candidates by blended price (input + output), then name.</summary>
    public static EndpointFilterResult Filter(IEnumerable<OpenRouterEndpointCandidate> candidates)
    {
        ArgumentNullException.ThrowIfNull(candidates);
        var accepted = new List<OpenRouterEndpointCandidate>();
        var rejected = ImmutableArray.CreateBuilder<RejectedEndpoint>();

        foreach (var c in candidates)
        {
            var reasons = ImmutableArray.CreateBuilder<string>();
            if (!c.ParallelToolCalls)
            {
                reasons.Add("parallel_tool_calls unsupported");
            }

            if (!c.StrictToolSchemas)
            {
                reasons.Add("strict tool schemas unsupported");
            }

            var q = c.Quantization?.Trim();
            if (string.IsNullOrEmpty(q))
            {
                reasons.Add("quantization undisclosed");
            }
            else if (!AllowedQuantizations.Contains(q))
            {
                reasons.Add($"quantization '{q}' below fp8");
            }

            if (c.IsSpot)
            {
                reasons.Add("spot capacity");
            }

            if (reasons.Count == 0)
            {
                accepted.Add(c);
            }
            else
            {
                rejected.Add(new RejectedEndpoint(c, reasons.ToImmutable()));
            }
        }

        return new EndpointFilterResult(
            [.. accepted
                .OrderBy(c => c.InputPerMillion + c.OutputPerMillion)
                .ThenBy(c => c.ProviderName, StringComparer.Ordinal)],
            rejected.ToImmutable());
    }
}
