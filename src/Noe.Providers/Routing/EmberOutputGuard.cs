using Noe.Providers.Profiles;

namespace Noe.Providers.Routing;

/// <summary>Reasoning effort levels, ordered from cheapest to most expensive.</summary>
public enum ReasoningEffort
{
    Minimal,
    Low,
    Medium,
    High,
}

/// <summary>What kind of work a request performs (drives Ember output caps).</summary>
public enum TaskKind
{
    Subagent,
    Coding,
}

public sealed record EmberGuardOptions
{
    public int SubagentMaxTokens { get; init; } = 16_384;

    public int CodingMaxTokens { get; init; } = 32_768;

    public ReasoningEffort SubagentMaxEffort { get; init; } = ReasoningEffort.Low;

    public ReasoningEffort CodingMaxEffort { get; init; } = ReasoningEffort.Medium;
}

/// <summary>The output limits a request is sent with.</summary>
public sealed record OutputLimits(int? MaxTokens, ReasoningEffort? Effort, bool Capped, string? Explanation);

/// <summary>
/// Caps <c>max_tokens</c> and reasoning effort on Muse Ember to curb its verbosity. Requested values above
/// the cap are clamped; missing values default to the cap. Other models pass through untouched.
/// </summary>
public sealed class EmberOutputGuard
{
    public EmberOutputGuard(EmberGuardOptions? options = null)
    {
        Options = options ?? new EmberGuardOptions();
        if (Options.SubagentMaxTokens <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(options), "SubagentMaxTokens must be positive.");
        }

        if (Options.CodingMaxTokens <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(options), "CodingMaxTokens must be positive.");
        }
    }

    public EmberGuardOptions Options { get; }

    public OutputLimits Apply(ModelRef model, TaskKind kind, int? requestedMaxTokens, ReasoningEffort? requestedEffort)
    {
        if (requestedMaxTokens is <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(requestedMaxTokens), "max_tokens must be positive.");
        }

        if (!model.IsEmber)
        {
            return new OutputLimits(requestedMaxTokens, requestedEffort, Capped: false, Explanation: null);
        }

        var (tokenCap, effortCap) = kind == TaskKind.Coding
            ? (Options.CodingMaxTokens, Options.CodingMaxEffort)
            : (Options.SubagentMaxTokens, Options.SubagentMaxEffort);

        var maxTokens = Math.Min(requestedMaxTokens ?? tokenCap, tokenCap);
        var effort = requestedEffort is { } e && e < effortCap ? e : effortCap;
        var clamped = requestedMaxTokens > tokenCap || requestedEffort > effortCap;

        var explanation =
            $"Ember output guard ({kind}): max_tokens={maxTokens} (cap {tokenCap}), effort={effort.ToString().ToLowerInvariant()} (cap {effortCap.ToString().ToLowerInvariant()})"
            + (clamped ? "; requested values were clamped" : "");
        return new OutputLimits(maxTokens, effort, Capped: true, explanation);
    }
}
