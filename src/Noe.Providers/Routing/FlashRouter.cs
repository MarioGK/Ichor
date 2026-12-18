using System.Collections.Immutable;
using System.Globalization;
using Noe.Providers.Profiles;

namespace Noe.Providers.Routing;

/// <summary>How <c>flash-code</c> avoids DeepSeek peak pricing.</summary>
public enum PeakOverrideStrategy
{
    /// <summary>Switch to the profile's peak override model (Muse Ember).</summary>
    ProfileOverride,

    /// <summary>Keep DeepSeek Flash but pin an eligible FP8+ third-party OpenRouter endpoint; fall back to the profile override.</summary>
    PinnedThirdParty,
}

public sealed record FlashRouterOptions
{
    public PeakOverrideStrategy PeakStrategy { get; init; } = PeakOverrideStrategy.ProfileOverride;
}

/// <summary>One routing request.</summary>
public sealed record RoutingRequest
{
    public SpecialistRole Role { get; init; } = SpecialistRole.Subagent;

    /// <summary>Profile name; <see langword="null"/> uses the role's default.</summary>
    public string? Profile { get; init; }

    /// <summary><see langword="null"/> derives the kind from the role.</summary>
    public TaskKind? TaskKind { get; init; }

    public EscalationSignals Signals { get; init; } = EscalationSignals.None;

    public EmberQuotaSnapshot EmberQuota { get; init; } = EmberQuotaSnapshot.Idle;

    /// <summary>Estimated tokens of this request, counted against the Ember TPM cap.</summary>
    public long EstimatedRequestTokens { get; init; }

    public int? RequestedMaxTokens { get; init; }

    public ReasoningEffort? RequestedEffort { get; init; }

    /// <summary>Optional endpoint pin; ignored (with an explanation) when it has no wire profile for the chosen model.</summary>
    public string? Endpoint { get; init; }

    /// <summary>Number of sibling requests in the enclosing <c>fan_out</c> (0 = not a fan-out).</summary>
    public int FanOutSiblings { get; init; }

    /// <summary>Hash of the frozen prompt prefix shared by the fan-out siblings.</summary>
    public string? FrozenPrefixHash { get; init; }

    public string? WorkspaceId { get; init; }

    public string? OwnerUserId { get; init; }

    public ImmutableArray<OpenRouterEndpointCandidate> OpenRouterCandidates { get; init; } = [];

    /// <summary>Optional usage estimate for <see cref="RoutingDecision.EstimatedCostUsd"/>.</summary>
    public TokenUsage? EstimatedUsage { get; init; }
}

/// <summary>An immutable, fully explained routing decision. Nothing about the choice is hidden.</summary>
public sealed record RoutingDecision
{
    public required DateTimeOffset DecidedAt { get; init; }

    public required string RequestedProfile { get; init; }

    public required ModelProfile Profile { get; init; }

    public required ModelRef Model { get; init; }

    public required EndpointWireProfile Wire { get; init; }

    public required ImmutableArray<ModelRef> Fallbacks { get; init; }

    public required EscalationVerdict Escalation { get; init; }

    public required EscalationVerdict Overflow { get; init; }

    public required bool DeepSeekPeak { get; init; }

    public required bool PeakOverrideApplied { get; init; }

    public OpenRouterEndpointCandidate? PinnedEndpoint { get; init; }

    public required OutputLimits Limits { get; init; }

    public required PrimingDecision Priming { get; init; }

    /// <summary>Deterministic shared <c>user_id</c> (DeepSeek only).</summary>
    public string? CacheUserId { get; init; }

    public PriceEntry? Price { get; init; }

    public bool PeakPriced { get; init; }

    public decimal? EstimatedCostUsd { get; init; }

    public required ImmutableArray<string> Explanation { get; init; }

    public bool Escalated => Escalation.Kind == EscalationKind.EscalateToFrontier;

    public bool Overflowed => Overflow.Kind == EscalationKind.OverflowToFlash;

    public string Endpoint => Wire.Endpoint;

    public string Explain() => string.Join(Environment.NewLine, Explanation.Select((line, i) => $"{i + 1}. {line}"));
}

/// <summary>
/// Flash-first router (plan §15.4). Combines profile resolution, escalation, DeepSeek peak override,
/// Ember overflow, Ember output caps, endpoint wire profiles, adaptive prefix priming and pricing into
/// one immutable <see cref="RoutingDecision"/> with a complete explanation.
/// </summary>
public sealed class FlashRouter
{
    private readonly ModelProfileRegistry _profiles;
    private readonly EndpointWireCatalog _wire;
    private readonly VersionedPricingCatalog _pricing;
    private readonly EscalationPolicy _escalation;
    private readonly EmberOutputGuard _emberGuard;
    private readonly AdaptivePrefixPrimer _primer;
    private readonly TimeProvider _time;
    private readonly FlashRouterOptions _options;

    public FlashRouter(
        ModelProfileRegistry profiles,
        EndpointWireCatalog wire,
        VersionedPricingCatalog pricing,
        EscalationPolicy? escalation = null,
        EmberOutputGuard? emberGuard = null,
        AdaptivePrefixPrimer? primer = null,
        TimeProvider? timeProvider = null,
        FlashRouterOptions? options = null)
    {
        _profiles = profiles ?? throw new ArgumentNullException(nameof(profiles));
        _wire = wire ?? throw new ArgumentNullException(nameof(wire));
        _pricing = pricing ?? throw new ArgumentNullException(nameof(pricing));
        _time = timeProvider ?? TimeProvider.System;
        _escalation = escalation ?? new EscalationPolicy();
        _emberGuard = emberGuard ?? new EmberOutputGuard();
        _primer = primer ?? new AdaptivePrefixPrimer(_time);
        _options = options ?? new FlashRouterOptions();
    }

    public AdaptivePrefixPrimer Primer => _primer;

    /// <summary>Builds a router over the validated built-in profiles and December 2026 defaults.</summary>
    public static FlashRouter CreateDefault(
        TimeProvider? timeProvider = null,
        FlashRouterOptions? options = null,
        IEnumerable<DateOnly>? deepSeekHolidays = null)
    {
        var time = timeProvider ?? TimeProvider.System;
        var wire = EndpointWireCatalog.CreateDefault();
        var pricing = VersionedPricingCatalog.CreateDefault(new DeepSeekPeakSchedule(deepSeekHolidays));
        var asOf = DateOnly.FromDateTime(time.GetUtcNow().UtcDateTime);
        var registry = ModelProfileRegistry.CreateBuiltIn(wire, pricing, asOf);
        var primerOptions = pricing.TryGet(KnownModels.DeepSeekFlash, asOf, out var dsPrice)
            ? PrimerOptions.FromPrice(dsPrice)
            : null;
        return new FlashRouter(registry, wire, pricing, primer: new AdaptivePrefixPrimer(time, primerOptions),
            timeProvider: time, options: options);
    }

    public RoutingDecision Route(RoutingRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);
        var now = _time.GetUtcNow();
        var today = DateOnly.FromDateTime(now.UtcDateTime);
        var explain = ImmutableArray.CreateBuilder<string>();
        var role = request.Role;

        // 1. Profile resolution.
        var requestedName = request.Profile ?? BuiltInModelProfiles.DefaultProfileFor(role);
        var profile = _profiles.Get(requestedName);
        explain.Add(request.Profile is null
            ? $"profile '{profile.Name}' ({profile.Tier}) is the default for role {role}"
            : $"profile '{profile.Name}' ({profile.Tier}) requested for role {role}");

        // 2. Flash → frontier escalation, triggers (a)–(e).
        var escalation = _escalation.EvaluateFrontier(profile, role, request.Signals);
        if (escalation.Kind == EscalationKind.EscalateToFrontier)
        {
            profile = _profiles.Get(escalation.TargetProfile!);
            explain.Add($"escalated flash → frontier profile '{profile.Name}': {string.Join("; ", escalation.Reasons)}");
        }

        // 3. Model selection (role assignment, else ordered primary).
        ModelRef model;
        if (profile.RoleAssignments.TryGetValue(role, out var assigned))
        {
            model = assigned;
            explain.Add($"role {role} is pinned to '{model}' by profile '{profile.Name}'");
        }
        else
        {
            model = profile.Primary;
            explain.Add($"primary model '{model}' from ordered list [{string.Join(", ", profile.Models)}]");
        }

        // 4. DeepSeek peak awareness / override.
        var peak = _pricing.PeakSchedule.IsPeak(now);
        var peakOverrideApplied = false;
        string? endpoint = null;
        OpenRouterEndpointCandidate? pinned = null;
        if (peak && model.IsDeepSeek && profile.Tier == ProfileTier.Flash && !profile.PeakOverride.IsDefaultOrEmpty)
        {
            explain.Add(_pricing.PeakSchedule.Describe(now));
            if (_options.PeakStrategy == PeakOverrideStrategy.PinnedThirdParty)
            {
                var filtered = OpenRouterEndpointFilter.Filter(request.OpenRouterCandidates);
                foreach (var r in filtered.Rejected)
                {
                    explain.Add($"OpenRouter endpoint '{r.Candidate.ProviderName}' rejected: {string.Join(", ", r.Reasons)}");
                }

                pinned = filtered.Best;
                if (pinned is not null)
                {
                    endpoint = "openrouter";
                    peakOverrideApplied = true;
                    explain.Add($"peak override: keep '{model}' on pinned third-party '{pinned.ProviderName}' via OpenRouter ({pinned.Quantization}, parallel_tool_calls, strict schemas)");
                }
                else
                {
                    explain.Add("no eligible pinned third-party endpoint; using the profile's peak override model");
                }
            }

            if (!peakOverrideApplied)
            {
                var overrideModel = profile.PeakOverride[0];
                explain.Add($"peak override: '{model}' → '{overrideModel}'");
                model = overrideModel;
                peakOverrideApplied = true;
            }
        }
        else if (peak && model.IsDeepSeek)
        {
            explain.Add(_pricing.PeakSchedule.Describe(now) + "; no peak override applies, peak pricing is accepted");
        }

        // 5. Ember overflow (trigger f) goes sideways to DeepSeek Flash, not to frontier.
        var overflow = _escalation.EvaluateEmberOverflow(model, request.EmberQuota, request.EstimatedRequestTokens);
        if (overflow.Kind == EscalationKind.OverflowToFlash)
        {
            explain.Add($"overflow '{model}' → '{overflow.TargetModel}': {string.Join("; ", overflow.Reasons)}"
                        + (peak ? " (DeepSeek peak pricing applies)" : ""));
            model = overflow.TargetModel!.Value;
            endpoint = null;
            pinned = null;
        }

        // 6. Endpoint wire profile (Astra M14).
        if (endpoint is null && request.Endpoint is { } wanted)
        {
            if (_wire.TryResolve(model, wanted, today, out _))
            {
                endpoint = wanted;
            }
            else
            {
                explain.Add($"requested endpoint '{wanted}' has no wire profile for '{model}'; using the default endpoint");
            }
        }

        var wire = _wire.Resolve(model, endpoint, today);
        explain.Add($"wire: {wire.Describe()}");

        // 7. Ember output caps.
        var kind = request.TaskKind ?? (role == SpecialistRole.Coding ? TaskKind.Coding : TaskKind.Subagent);
        var limits = _emberGuard.Apply(model, kind, request.RequestedMaxTokens, request.RequestedEffort);
        if (limits.Explanation is { } guardText)
        {
            explain.Add(guardText);
        }

        if (limits.Effort is not null && wire.ReasoningParameterPath is null)
        {
            explain.Add($"endpoint '{wire.Endpoint}' has no reasoning-effort parameter; effort is not sent");
        }

        // 8. Adaptive prefix priming (Astra M15).
        var priming = request.FanOutSiblings > 0
            ? _primer.Decide(model, wire.Endpoint, request.FrozenPrefixHash, request.FanOutSiblings)
            : PrimingDecision.No("no priming: not part of a fan_out");
        if (request.FanOutSiblings > 0)
        {
            explain.Add(priming.Reason);
        }

        // 9. Shared deterministic cache user_id.
        string? cacheUserId = null;
        if (model.IsDeepSeek)
        {
            if (!string.IsNullOrWhiteSpace(request.WorkspaceId) && !string.IsNullOrWhiteSpace(request.OwnerUserId))
            {
                cacheUserId = SharedCacheUserId.For(request.WorkspaceId, request.OwnerUserId);
                explain.Add($"shared cache user_id '{cacheUserId}' for (workspace, owner)");
            }
            else
            {
                explain.Add("no shared cache user_id: workspace or owner unknown");
            }
        }

        // 10. Pricing (data-driven).
        PriceEntry? price = null;
        var peakPriced = false;
        decimal? cost = null;
        if (pinned is not null)
        {
            if (request.EstimatedUsage is { } u)
            {
                cost = ((u.CacheMissInputTokens + u.CacheHitInputTokens) * pinned.InputPerMillion
                        + u.OutputTokens * pinned.OutputPerMillion) / 1_000_000m;
            }

            explain.Add($"pricing: pinned endpoint '{pinned.ProviderName}' ${Usd(pinned.InputPerMillion)}/${Usd(pinned.OutputPerMillion)} per M"
                        + (cost is { } c0 ? $"; estimated ${Usd(c0)}" : ""));
        }
        else if (_pricing.TryGet(model, today, out price))
        {
            peakPriced = _pricing.IsPeakPriced(price, now);
            if (request.EstimatedUsage is { } u)
            {
                cost = _pricing.EstimateCostUsd(model, now, u);
            }

            explain.Add($"pricing: {price.Snapshot} ${Usd(price.InputPerMillion)}/${Usd(price.OutputPerMillion)}/${Usd(price.CachedInputPerMillion)} per M (in/out/cached)"
                        + (peakPriced ? $" × {price.PeakMultiplier.ToString(CultureInfo.InvariantCulture)} peak" : "")
                        + (cost is { } c1 ? $"; estimated ${Usd(c1)}" : ""));
        }
        else
        {
            explain.Add($"pricing: no catalog entry for '{model}' on {today:yyyy-MM-dd}");
        }

        var chosen = model;
        var fallbacks = profile.Models
            .Where(m => !string.Equals(m.Id, chosen.Id, StringComparison.OrdinalIgnoreCase))
            .Where(m => !(overflow.Kind == EscalationKind.OverflowToFlash && m.IsEmber)) // capped: not a fallback
            .ToImmutableArray();
        if (!fallbacks.IsEmpty)
        {
            explain.Add($"fallbacks: [{string.Join(", ", fallbacks)}]");
        }

        return new RoutingDecision
        {
            DecidedAt = now,
            RequestedProfile = requestedName,
            Profile = profile,
            Model = model,
            Wire = wire,
            Fallbacks = fallbacks,
            Escalation = escalation,
            Overflow = overflow,
            DeepSeekPeak = peak,
            PeakOverrideApplied = peakOverrideApplied,
            PinnedEndpoint = pinned,
            Limits = limits,
            Priming = priming,
            CacheUserId = cacheUserId,
            Price = price,
            PeakPriced = peakPriced,
            EstimatedCostUsd = cost,
            Explanation = explain.ToImmutable(),
        };
    }

    private static string Usd(decimal value) => value.ToString("0.######", CultureInfo.InvariantCulture);
}
