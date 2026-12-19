using System.Collections.Immutable;
using Noe.Providers.Profiles;

namespace Noe.Providers.Routing;

/// <summary>Signals that may push a flash run to a frontier profile.</summary>
public sealed record EscalationSignals
{
    public static EscalationSignals None { get; } = new();

    public int ConsecutiveFailures { get; init; }

    /// <summary>Current rework round on the edge (0-based count of returns so far).</summary>
    public int ReworkRound { get; init; }

    /// <summary>The edge's <c>maxReturns</c> breaker (e.g. review→coding 2, gates→coding 3).</summary>
    public int MaxReturns { get; init; } = 2;

    public bool TouchesProtectedOrSecurityPaths { get; init; }

    public bool CrossRepoArchitecture { get; init; }

    public bool ExplicitEscalationRequested { get; init; }
}

/// <summary>Recent Ember usage, tracked against its RPM/TPM caps.</summary>
public sealed record EmberQuotaSnapshot(int RequestsLastMinute, long TokensLastMinute)
{
    public static EmberQuotaSnapshot Idle { get; } = new(0, 0);
}

public sealed record EscalationOptions
{
    public int FailureThreshold { get; init; } = 3;

    public int EmberRequestsPerMinute { get; init; } = 150;

    public long EmberTokensPerMinute { get; init; } = 3_000_000;
}

public enum EscalationKind
{
    Stay,

    /// <summary>Ember RPM/TPM cap hit: overflow sideways to DeepSeek Flash (not to frontier).</summary>
    OverflowToFlash,
    EscalateToFrontier,
}

public sealed record EscalationVerdict(EscalationKind Kind, string? TargetProfile, ModelRef? TargetModel, ImmutableArray<string> Reasons)
{
    public static EscalationVerdict Stay { get; } = new(EscalationKind.Stay, null, null, []);
}

/// <summary>
/// Decides automatic flash → frontier escalation, and Ember overflow to DeepSeek Flash.
/// Frontier triggers: (a) consecutive failures ≥ threshold, (b) rework round ≥ maxReturns − 1,
/// (c) protected/security paths, (d) cross-repo architecture, (e) explicit request.
/// (f) An Ember RPM/TPM cap hit overflows to <c>deepseek-flash</c> first, never straight to frontier.
/// </summary>
public sealed class EscalationPolicy(EscalationOptions? options = null)
{
    public EscalationOptions Options { get; } = options ?? new EscalationOptions();

    /// <summary>Evaluates triggers (a)–(e) for a run currently on <paramref name="current"/>.</summary>
    public EscalationVerdict EvaluateFrontier(ModelProfile current, SpecialistRole role, EscalationSignals signals)
    {
        ArgumentNullException.ThrowIfNull(current);
        ArgumentNullException.ThrowIfNull(signals);
        if (current.Tier != ProfileTier.Flash)
        {
            return EscalationVerdict.Stay;
        }

        ImmutableArray<string>.Builder? reasons = null;
        if (signals.ConsecutiveFailures >= Options.FailureThreshold)
        {
            (reasons ??= ImmutableArray.CreateBuilder<string>()).Add($"(a) {signals.ConsecutiveFailures} consecutive failures ≥ {Options.FailureThreshold}");
        }

        if (signals.MaxReturns > 0 && signals.ReworkRound >= signals.MaxReturns - 1)
        {
            (reasons ??= ImmutableArray.CreateBuilder<string>()).Add($"(b) rework round {signals.ReworkRound} ≥ maxReturns − 1 ({signals.MaxReturns - 1})");
        }

        if (signals.TouchesProtectedOrSecurityPaths)
        {
            (reasons ??= ImmutableArray.CreateBuilder<string>()).Add("(c) touches protected or security-sensitive paths");
        }

        if (signals.CrossRepoArchitecture)
        {
            (reasons ??= ImmutableArray.CreateBuilder<string>()).Add("(d) cross-repo architecture change");
        }

        if (signals.ExplicitEscalationRequested)
        {
            (reasons ??= ImmutableArray.CreateBuilder<string>()).Add("(e) escalation explicitly requested");
        }

        return reasons is null
            ? EscalationVerdict.Stay
            : new EscalationVerdict(
                EscalationKind.EscalateToFrontier,
                BuiltInModelProfiles.EscalationProfileFor(role),
                null,
                reasons.ToImmutable());
    }

    /// <summary>Whether an Ember request must overflow to DeepSeek Flash (trigger f).</summary>
    public EscalationVerdict EvaluateEmberOverflow(ModelRef model, EmberQuotaSnapshot quota, long estimatedRequestTokens = 0)
    {
        ArgumentNullException.ThrowIfNull(quota);
        if (!model.IsEmber)
        {
            return EscalationVerdict.Stay;
        }

        ImmutableArray<string>.Builder? reasons = null;
        if (quota.RequestsLastMinute >= Options.EmberRequestsPerMinute)
        {
            (reasons ??= ImmutableArray.CreateBuilder<string>()).Add($"(f) Ember RPM cap hit: {quota.RequestsLastMinute}/{Options.EmberRequestsPerMinute}");
        }

        if (quota.TokensLastMinute + Math.Max(0, estimatedRequestTokens) > Options.EmberTokensPerMinute)
        {
            (reasons ??= ImmutableArray.CreateBuilder<string>()).Add($"(f) Ember TPM cap hit: {quota.TokensLastMinute + Math.Max(0, estimatedRequestTokens)}/{Options.EmberTokensPerMinute}");
        }

        return reasons is null
            ? EscalationVerdict.Stay
            : new EscalationVerdict(EscalationKind.OverflowToFlash, null, KnownModels.DeepSeekFlash, reasons.ToImmutable());
    }
}
