using System.Collections.Immutable;
using Microsoft.Extensions.Time.Testing;
using Noe.Providers.Profiles;
using Noe.Providers.Routing;

namespace Noe.UnitTests.Providers;

internal static class FlashRouterFixtures
{
    // 2026-12-18 is a Friday.
    public static readonly DateTimeOffset FridayOffPeak = new(2026, 12, 18, 12, 0, 0, TimeSpan.Zero);
    public static readonly DateTimeOffset FridayPeak = new(2026, 12, 18, 2, 30, 0, TimeSpan.Zero);
    public static readonly DateOnly AsOf = new(2026, 12, 18);

    public static EndpointWireCatalog Wire { get; } = EndpointWireCatalog.CreateDefault();

    public static VersionedPricingCatalog Pricing { get; } = VersionedPricingCatalog.CreateDefault();

    public static ProfileValidationResult Validate(IReadOnlyCollection<ModelProfile> profiles, params SpecialistProfileRef[] refs) =>
        ProfileValidator.Validate(profiles, refs, Wire, Pricing, AsOf);

    public static (FlashRouter Router, FakeTimeProvider Time) Router(
        DateTimeOffset at, FlashRouterOptions? options = null, EscalationOptions? escalation = null)
    {
        var time = new FakeTimeProvider(at);
        var router = FlashRouter.CreateDefault(time, options);
        if (escalation is not null)
        {
            var registry = ModelProfileRegistry.CreateBuiltIn(Wire, Pricing, AsOf);
            router = new FlashRouter(registry, Wire, Pricing, new EscalationPolicy(escalation), timeProvider: time, options: options);
        }

        return (router, time);
    }
}

public sealed class FlashRouterProfileTests
{
    [Fact]
    public void BuiltIn_registry_validates_without_errors_or_warnings_for_flash_pricing_of_ember_and_deepseek()
    {
        var registry = ModelProfileRegistry.CreateBuiltIn(FlashRouterFixtures.Wire, FlashRouterFixtures.Pricing, FlashRouterFixtures.AsOf);

        Assert.True(registry.Validation.IsValid);
        Assert.Empty(registry.Validation.Errors);
        Assert.Equal(
            ["flash-code", "flash-default", "flash-fast", "frontier-escalate", "frontier-opus-astra", "frontier-plan", "frontier-review"],
            registry.Profiles.Select(p => p.Name));
        Assert.DoesNotContain(registry.Validation.Warnings, w => w.Message.Contains("muse-ember", StringComparison.Ordinal));
        Assert.DoesNotContain(registry.Validation.Warnings, w => w.Message.Contains("'deepseek-flash'", StringComparison.Ordinal));
    }

    [Fact]
    public void Flash_profiles_have_the_documented_model_order()
    {
        var byName = BuiltInModelProfiles.All.ToDictionary(p => p.Name);

        Assert.Equal(["meta/muse-ember-1.1", "deepseek-flash"], byName["flash-default"].Models.Select(m => m.Id));
        Assert.Equal("deepseek-flash", byName["flash-code"].Primary.Id);
        Assert.Equal(["meta/muse-ember-1.1"], byName["flash-code"].PeakOverride.Select(m => m.Id));
        Assert.Equal(["opencode-go/deepseek-v4.1-flash-fast"], byName["flash-fast"].Models.Select(m => m.Id));
        Assert.All(byName.Values.Where(p => p.Name.StartsWith("flash-", StringComparison.Ordinal)),
            p => Assert.Equal(ProfileTier.Flash, p.Tier));
    }

    [Theory]
    [InlineData("frontier-plan")]
    [InlineData("frontier-review")]
    [InlineData("frontier-escalate")]
    public void Frontier_profiles_use_the_ordered_frontier_list(string name)
    {
        var profile = BuiltInModelProfiles.All.Single(p => p.Name == name);

        Assert.Equal(ProfileTier.Frontier, profile.Tier);
        Assert.Equal(["gpt-6.3-astra", "claude-opus-5-5", "gemini-4-neon", "deepseek-v4-pro"], profile.Models.Select(m => m.Id));
    }

    [Fact]
    public void Frontier_opus_astra_assigns_opus_to_builders_and_astra_to_reviewers()
    {
        var profile = BuiltInModelProfiles.All.Single(p => p.Name == "frontier-opus-astra");

        Assert.Equal("claude-opus-5-5", profile.RoleAssignments[SpecialistRole.Coding].Id);
        Assert.Equal("claude-opus-5-5", profile.RoleAssignments[SpecialistRole.PM].Id);
        Assert.Equal("claude-opus-5-5", profile.RoleAssignments[SpecialistRole.QA].Id);
        Assert.Equal("gpt-6.3-astra", profile.RoleAssignments[SpecialistRole.Review].Id);
        Assert.Equal("gpt-6.3-astra", profile.RoleAssignments[SpecialistRole.Advisor].Id);
    }

    [Fact]
    public void Every_builtin_specialist_reference_resolves()
    {
        var names = BuiltInModelProfiles.All.Select(p => p.Name).ToHashSet();
        Assert.All(BuiltInModelProfiles.SpecialistRefs, r => Assert.Contains(r.Profile, names));
        Assert.All(Enum.GetValues<SpecialistRole>(), role =>
        {
            Assert.Contains(BuiltInModelProfiles.DefaultProfileFor(role), names);
            Assert.Contains(BuiltInModelProfiles.EscalationProfileFor(role), names);
        });
    }

    [Fact]
    public void Unknown_specialist_profile_fails_fast_at_startup()
    {
        var refs = BuiltInModelProfiles.SpecialistRefs.Add(new SpecialistProfileRef("PM", SpecialistRole.PM, "standard"));

        var ex = Assert.Throws<ProfileValidationException>(() => ModelProfileRegistry.CreateValidated(
            BuiltInModelProfiles.All, refs, FlashRouterFixtures.Wire, FlashRouterFixtures.Pricing, FlashRouterFixtures.AsOf));

        var issue = Assert.Single(ex.Result.Errors);
        Assert.Equal("PRV004", issue.Code);
        Assert.Contains("standard", ex.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void Fireworks_ember_in_a_flash_profile_is_an_error()
    {
        ModelProfile bad = new()
        {
            Name = "flash-cheap", Tier = ProfileTier.Flash, Models = [KnownModels.FireworksEmber1, KnownModels.DeepSeekFlash],
        };

        var result = FlashRouterFixtures.Validate([bad]);

        var issue = Assert.Single(result.Errors);
        Assert.Equal("PRV003", issue.Code);
        Assert.Contains("$3/$15", issue.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void Fireworks_ember_in_a_peak_override_of_a_flash_profile_is_an_error()
    {
        ModelProfile bad = new()
        {
            Name = "flash-x", Tier = ProfileTier.Flash, Models = [KnownModels.DeepSeekFlash], PeakOverride = [KnownModels.FireworksEmber1],
        };

        Assert.Contains(FlashRouterFixtures.Validate([bad]).Errors, i => i.Code == "PRV003");
    }

    [Fact]
    public void Fireworks_ember_in_a_frontier_profile_is_only_a_warning()
    {
        ModelProfile p = new() { Name = "frontier-x", Tier = ProfileTier.Frontier, Models = [KnownModels.FireworksEmber1] };

        var result = FlashRouterFixtures.Validate([p]);

        Assert.True(result.IsValid);
        Assert.Contains(result.Warnings, i => i.Code == "PRV003");
    }

    [Fact]
    public void Empty_profiles_and_references_are_errors()
    {
        ModelProfile noModels = new() { Name = "flash-empty", Tier = ProfileTier.Flash, Models = [] };
        ModelProfile emptyRef = new() { Name = "frontier-empty", Tier = ProfileTier.Frontier, Models = [default] };
        ModelProfile noName = new() { Name = " ", Tier = ProfileTier.Frontier, Models = [KnownModels.ClaudeOpus] };

        var result = FlashRouterFixtures.Validate([noModels, emptyRef, noName]);

        Assert.Equal(3, result.Errors.Count(i => i.Code == "PRV001"));
        Assert.Throws<ArgumentException>(() => new ModelRef(" "));
    }

    [Fact]
    public void Duplicate_names_tier_mismatch_and_unknown_wire_are_errors()
    {
        ModelProfile a = new() { Name = "flash-a", Tier = ProfileTier.Frontier, Models = [KnownModels.ClaudeOpus] };
        ModelProfile dup = new() { Name = "FLASH-A", Tier = ProfileTier.Flash, Models = [new ModelRef("acme/unknown-1")] };

        var codes = FlashRouterFixtures.Validate([a, dup]).Errors.Select(e => e.Code).ToList();

        Assert.Contains("PRV002", codes);
        Assert.Contains("PRV007", codes);
        Assert.Contains("PRV005", codes);
    }

    [Fact]
    public void Unpriced_flash_model_is_a_warning_not_an_error()
    {
        var result = FlashRouterFixtures.Validate([BuiltInModelProfiles.All.Single(p => p.Name == "flash-fast")]);

        Assert.True(result.IsValid);
        Assert.Contains(result.Warnings, w => w.Code == "PRV006");
    }

    [Fact]
    public void Model_ref_classifies_families_and_strips_prefixes()
    {
        Assert.Equal(ModelFamily.MuseEmber, KnownModels.MuseEmber.Family);
        Assert.Equal("muse-ember-1.1", KnownModels.MuseEmber.BareId);
        Assert.Equal("meta", KnownModels.MuseEmber.Prefix);
        Assert.Equal(ModelFamily.FireworksEmber, KnownModels.FireworksEmber1.Family);
        Assert.Equal(ModelFamily.FireworksEmber, new ModelRef("openrouter/fireworks/ember-1").Family);
        Assert.Equal(ModelFamily.FireworksEmber, new ModelRef("accounts/Fireworks/models/ember-1").Family);
        Assert.False(KnownModels.FireworksEmber1.IsEmber);
        Assert.Equal(ModelFamily.DeepSeekFlash, KnownModels.DeepSeekFlashFast.Family);
        Assert.Equal(ModelFamily.DeepSeekPro, KnownModels.DeepSeekPro.Family);
        Assert.Null(KnownModels.ClaudeOpus.Prefix);
        Assert.True(default(ModelRef).IsEmpty);
    }

    [Theory]
    [InlineData("standard")]
    [InlineData("STANDARD")]
    [InlineData("Standard")]
    public void Legacy_standard_profile_name_is_rejected_with_error(string profileName)
    {
        ModelProfile legacy = new()
        {
            Name = profileName,
            Tier = ProfileTier.Frontier,
            Models = [KnownModels.ClaudeOpus],
        };

        var result = FlashRouterFixtures.Validate([legacy]);

        Assert.False(result.IsValid);
        var issue = Assert.Single(result.Errors);
        Assert.Equal("PRV009", issue.Code);
    }
}

public sealed class FlashRouterWireProfileTests
{
    [Fact]
    public void Google_hosted_muse_uses_stateless_responses_bare_ids_and_nested_effort()
    {
        var wire = FlashRouterFixtures.Wire.Resolve(KnownModels.MuseEmber, null, FlashRouterFixtures.AsOf);

        Assert.Equal("google-vertex", wire.Endpoint);
        Assert.Equal(WireApi.StatelessResponses, wire.Api);
        Assert.Equal("muse-ember-1.1", wire.WireModelId);
        Assert.Equal("reasoning.effort", wire.ReasoningParameterPath);
    }

    [Fact]
    public void Same_model_on_openrouter_uses_prefixed_ids_and_flat_effort()
    {
        var wire = FlashRouterFixtures.Wire.Resolve(KnownModels.MuseEmber, "openrouter", FlashRouterFixtures.AsOf);

        Assert.Equal(WireApi.ChatCompletions, wire.Api);
        Assert.Equal("meta/muse-ember-1.1", wire.WireModelId);
        Assert.Equal("reasoning_effort", wire.ReasoningParameterPath);
    }

    [Fact]
    public void Newest_effective_version_wins_and_future_versions_are_ignored()
    {
        var model = new ModelRef("acme/m-1");
        var catalog = new EndpointWireCatalog(
        [
            new() { Model = model, Endpoint = "acme", Api = WireApi.ChatCompletions, IdFormat = ModelIdFormat.Prefixed, EffectiveFrom = new(2026, 1, 1) },
            new() { Model = model, Endpoint = "acme", Api = WireApi.Responses, IdFormat = ModelIdFormat.Bare, EffectiveFrom = new(2026, 12, 1) },
            new() { Model = model, Endpoint = "acme", Api = WireApi.StatelessResponses, IdFormat = ModelIdFormat.Bare, EffectiveFrom = new(2027, 6, 1) },
        ]);

        Assert.Equal(WireApi.ChatCompletions, catalog.Resolve(model, null, new DateOnly(2026, 6, 1)).Api);
        Assert.Equal(WireApi.Responses, catalog.Resolve(model, null, FlashRouterFixtures.AsOf).Api);
        Assert.False(catalog.TryResolve(model, null, new DateOnly(2025, 1, 1), out _));
        Assert.Throws<KeyNotFoundException>(() => catalog.Resolve(model, "other", FlashRouterFixtures.AsOf));
    }
}

public sealed class FlashRouterPricingTests
{
    [Fact]
    public void DeepSeek_flash_off_peak_cost_uses_catalog_prices()
    {
        var cost = FlashRouterFixtures.Pricing.EstimateCostUsd(
            KnownModels.DeepSeekFlash, FlashRouterFixtures.FridayOffPeak, 1_000_000, 1_000_000, 1_000_000);

        Assert.Equal(0.15m + 0.003m + 0.60m, cost);
    }

    [Fact]
    public void DeepSeek_flash_peak_cost_is_doubled()
    {
        var cost = FlashRouterFixtures.Pricing.EstimateCostUsd(
            KnownModels.DeepSeekFlash, FlashRouterFixtures.FridayPeak, new TokenUsage(2_000_000, 0, 500_000));

        Assert.Equal(2m * ((2m * 0.15m) + (0.5m * 0.60m)), cost);
    }

    [Fact]
    public void Muse_ember_is_flat_priced_at_peak()
    {
        var offPeak = FlashRouterFixtures.Pricing.EstimateCostUsd(KnownModels.MuseEmber, FlashRouterFixtures.FridayOffPeak, 1_000_000, 1_000_000, 1_000_000);
        var peak = FlashRouterFixtures.Pricing.EstimateCostUsd(KnownModels.MuseEmber, FlashRouterFixtures.FridayPeak, 1_000_000, 1_000_000, 1_000_000);

        Assert.Equal(0.07m + 0.002m + 0.35m, offPeak);
        Assert.Equal(offPeak, peak);
    }

    [Fact]
    public void Prices_are_versioned_by_effective_date()
    {
        Assert.False(FlashRouterFixtures.Pricing.TryGet(KnownModels.DeepSeekFlash, new DateOnly(2026, 12, 13), out _));
        Assert.Equal("DeepSeek-V4.1-Flash-1214", FlashRouterFixtures.Pricing.Get(KnownModels.DeepSeekFlash, new DateOnly(2026, 12, 14)).Snapshot);

        var catalog = new VersionedPricingCatalog(
            [
                .. VersionedPricingCatalog.DefaultEntries,
                VersionedPricingCatalog.DefaultEntries[0] with { Snapshot = "next", EffectiveFrom = new DateOnly(2027, 2, 1), InputPerMillion = 0.10m },
            ],
            new DeepSeekPeakSchedule());
        Assert.Equal("DeepSeek-V4.1-Flash-1214", catalog.Get(KnownModels.DeepSeekFlash, FlashRouterFixtures.AsOf).Snapshot);
        Assert.Equal("next", catalog.Get(KnownModels.DeepSeekFlash, new DateOnly(2027, 2, 1)).Snapshot);
    }

    [Fact]
    public void Invalid_inputs_are_rejected()
    {
        Assert.Throws<ArgumentOutOfRangeException>(() =>
            FlashRouterFixtures.Pricing.EstimateCostUsd(KnownModels.MuseEmber, FlashRouterFixtures.FridayOffPeak, -1, 0, 0));
        Assert.Throws<KeyNotFoundException>(() =>
            FlashRouterFixtures.Pricing.EstimateCostUsd(KnownModels.ClaudeOpus, FlashRouterFixtures.FridayOffPeak, 1, 0, 0));
        Assert.Throws<ArgumentException>(() => new VersionedPricingCatalog(
            [VersionedPricingCatalog.DefaultEntries[0] with { InputPerMillion = -1m }], new DeepSeekPeakSchedule()));
    }
}

public sealed class FlashRouterPeakScheduleTests
{
    [Theory]
    [InlineData("2026-12-18T00:59:59Z", false)]
    [InlineData("2026-12-18T01:00:00Z", true)]
    [InlineData("2026-12-18T03:59:59Z", true)]
    [InlineData("2026-12-18T04:00:00Z", false)]
    [InlineData("2026-12-18T05:30:00Z", false)]
    [InlineData("2026-12-18T06:00:00Z", true)]
    [InlineData("2026-12-18T09:59:00Z", true)]
    [InlineData("2026-12-18T10:00:00Z", false)]
    [InlineData("2026-12-14T07:00:00Z", true)] // Monday
    [InlineData("2026-12-19T02:00:00Z", false)] // Saturday
    [InlineData("2026-12-20T07:00:00Z", false)] // Sunday
    [InlineData("2026-12-18T08:30:00+05:00", true)] // 03:30 UTC
    [InlineData("2026-12-17T23:30:00-02:00", true)] // 01:30 UTC Friday
    public void Peak_windows_are_weekday_utc(string at, bool expected) =>
        Assert.Equal(expected, new DeepSeekPeakSchedule().IsPeak(DateTimeOffset.Parse(at, System.Globalization.CultureInfo.InvariantCulture)));

    [Fact]
    public void Holidays_are_off_peak()
    {
        var christmas = new DateOnly(2026, 12, 25);
        var schedule = new DeepSeekPeakSchedule([christmas]);
        var at = new DateTimeOffset(2026, 12, 25, 2, 0, 0, TimeSpan.Zero);

        Assert.True(new DeepSeekPeakSchedule().IsPeak(at));
        Assert.False(schedule.IsPeak(at));
        Assert.Contains(christmas, schedule.Holidays);
    }
}

public sealed class FlashRouterSharedCacheUserIdTests
{
    [Fact]
    public void Same_workspace_and_owner_always_yield_the_same_id()
    {
        var a = SharedCacheUserId.For("ws-1", "user-1");
        var b = SharedCacheUserId.For("ws-1", "user-1");

        Assert.Equal(a, b);
        Assert.StartsWith("noe-", a, StringComparison.Ordinal);
        Assert.Equal(36, a.Length);
        Assert.False(Guid.TryParse(a, out _));
    }

    [Fact]
    public void Different_inputs_yield_different_ids_without_concatenation_collisions()
    {
        var ids = new[]
        {
            SharedCacheUserId.For("ws-1", "user-1"),
            SharedCacheUserId.For("ws-2", "user-1"),
            SharedCacheUserId.For("ws-1", "user-2"),
            SharedCacheUserId.For("ab", "c"),
            SharedCacheUserId.For("a", "bc"),
        };

        Assert.Equal(ids.Length, ids.Distinct().Count());
    }

    [Theory]
    [InlineData("", "u")]
    [InlineData("w", " ")]
    public void Blank_inputs_are_rejected(string workspace, string owner) =>
        Assert.Throws<ArgumentException>(() => SharedCacheUserId.For(workspace, owner));
}

public sealed class FlashRouterOpenRouterFilterTests
{
    private static OpenRouterEndpointCandidate Good(string name, string quant = "fp8", decimal input = 0.2m) => new()
    {
        ProviderName = name, ModelId = "deepseek/deepseek-v4.1-flash", Quantization = quant,
        ParallelToolCalls = true, StrictToolSchemas = true, InputPerMillion = input, OutputPerMillion = 0.8m,
    };

    [Theory]
    [InlineData("fp8")]
    [InlineData("BF16")]
    [InlineData("fp16")]
    public void Accepts_fp8_or_better(string quant) =>
        Assert.Single(OpenRouterEndpointFilter.Filter([Good("p", quant)]).Accepted);

    [Fact]
    public void Rejects_fp4_unknown_spot_and_missing_capabilities()
    {
        OpenRouterEndpointCandidate[] candidates =
        [
            Good("fp4", "fp4"),
            Good("int8", "int8"),
            Good("unknown") with { Quantization = null },
            Good("spot") with { IsSpot = true },
            Good("noparallel") with { ParallelToolCalls = false },
            Good("nostrict") with { StrictToolSchemas = false },
        ];

        var result = OpenRouterEndpointFilter.Filter(candidates);

        Assert.Empty(result.Accepted);
        Assert.Null(result.Best);
        Assert.Equal(6, result.Rejected.Length);
        Assert.Contains("quantization 'fp4' below fp8", result.Rejected.Single(r => r.Candidate.ProviderName == "fp4").Reasons);
        Assert.Contains("spot capacity", result.Rejected.Single(r => r.Candidate.ProviderName == "spot").Reasons);
        Assert.Contains("parallel_tool_calls unsupported", result.Rejected.Single(r => r.Candidate.ProviderName == "noparallel").Reasons);
        Assert.Contains("strict tool schemas unsupported", result.Rejected.Single(r => r.Candidate.ProviderName == "nostrict").Reasons);
        Assert.Contains("quantization undisclosed", result.Rejected.Single(r => r.Candidate.ProviderName == "unknown").Reasons);
    }

    [Fact]
    public void Accepted_endpoints_are_ordered_by_price()
    {
        var result = OpenRouterEndpointFilter.Filter([Good("pricey", input: 0.5m), Good("cheap", input: 0.1m), Good("mid", "bf16", 0.3m)]);

        Assert.Equal(["cheap", "mid", "pricey"], result.Accepted.Select(c => c.ProviderName));
        Assert.Equal("cheap", result.Best!.ProviderName);
    }
}

public sealed class FlashRouterEmberGuardTests
{
    private readonly EmberOutputGuard _guard = new();

    [Fact]
    public void Defaults_apply_per_task_kind()
    {
        var sub = _guard.Apply(KnownModels.MuseEmber, TaskKind.Subagent, null, null);
        var code = _guard.Apply(KnownModels.MuseEmber, TaskKind.Coding, null, null);

        Assert.Equal((16_384, ReasoningEffort.Low), (sub.MaxTokens!.Value, sub.Effort!.Value));
        Assert.Equal((32_768, ReasoningEffort.Medium), (code.MaxTokens!.Value, code.Effort!.Value));
        Assert.True(sub.Capped);
    }

    [Fact]
    public void Requests_above_the_cap_are_clamped_and_below_are_kept()
    {
        var clamped = _guard.Apply(KnownModels.MuseEmber, TaskKind.Subagent, 100_000, ReasoningEffort.High);
        var kept = _guard.Apply(KnownModels.MuseEmber, TaskKind.Coding, 4_000, ReasoningEffort.Minimal);

        Assert.Equal(16_384, clamped.MaxTokens);
        Assert.Equal(ReasoningEffort.Low, clamped.Effort);
        Assert.Contains("clamped", clamped.Explanation, StringComparison.Ordinal);
        Assert.Equal(4_000, kept.MaxTokens);
        Assert.Equal(ReasoningEffort.Minimal, kept.Effort);
    }

    [Fact]
    public void Other_models_pass_through()
    {
        var limits = _guard.Apply(KnownModels.DeepSeekFlash, TaskKind.Subagent, 100_000, ReasoningEffort.High);

        Assert.Equal(new OutputLimits(100_000, ReasoningEffort.High, false, null), limits);
        Assert.False(_guard.Apply(KnownModels.FireworksEmber1, TaskKind.Coding, null, null).Capped);
    }

    [Fact]
    public void Non_positive_max_tokens_is_rejected()
    {
        Assert.Throws<ArgumentOutOfRangeException>(() => _guard.Apply(KnownModels.MuseEmber, TaskKind.Coding, 0, null));
        Assert.Throws<ArgumentOutOfRangeException>(() => new EmberOutputGuard(new EmberGuardOptions { SubagentMaxTokens = 0 }));
        Assert.Throws<ArgumentOutOfRangeException>(() => new EmberOutputGuard(new EmberGuardOptions { CodingMaxTokens = -1 }));
    }
}

public sealed class FlashRouterEscalationPolicyTests
{
    private static readonly ModelProfile FlashDefault = BuiltInModelProfiles.All.Single(p => p.Name == "flash-default");
    private static readonly ModelProfile FrontierPlan = BuiltInModelProfiles.All.Single(p => p.Name == "frontier-plan");
    private readonly EscalationPolicy _policy = new();

    private static EscalationSignals Signals(string tag) => tag switch
    {
        "a" => new EscalationSignals { ConsecutiveFailures = 3 },
        "b2" => new EscalationSignals { ReworkRound = 1, MaxReturns = 2 },
        "b3" => new EscalationSignals { ReworkRound = 2, MaxReturns = 3 },
        "c" => new EscalationSignals { TouchesProtectedOrSecurityPaths = true },
        "d" => new EscalationSignals { CrossRepoArchitecture = true },
        "e" => new EscalationSignals { ExplicitEscalationRequested = true },
        _ => throw new ArgumentOutOfRangeException(nameof(tag)),
    };

    [Theory]
    [InlineData("a", "(a)")]
    [InlineData("b2", "(b)")]
    [InlineData("b3", "(b)")]
    [InlineData("c", "(c)")]
    [InlineData("d", "(d)")]
    [InlineData("e", "(e)")]
    public void Each_trigger_escalates_flash_to_frontier(string signal, string tag)
    {
        var verdict = _policy.EvaluateFrontier(FlashDefault, SpecialistRole.Subagent, Signals(signal));

        Assert.Equal(EscalationKind.EscalateToFrontier, verdict.Kind);
        Assert.Equal("frontier-escalate", verdict.TargetProfile);
        Assert.Contains(verdict.Reasons, r => r.StartsWith(tag, StringComparison.Ordinal));
    }

    [Fact]
    public void Below_thresholds_stays_on_flash()
    {
        var verdict = _policy.EvaluateFrontier(FlashDefault, SpecialistRole.Coding,
            new EscalationSignals { ConsecutiveFailures = 2, ReworkRound = 0, MaxReturns = 3 });

        Assert.Same(EscalationVerdict.Stay, verdict);
    }

    [Fact]
    public void All_reasons_are_reported_together()
    {
        var verdict = _policy.EvaluateFrontier(FlashDefault, SpecialistRole.Subagent, new EscalationSignals
        {
            ConsecutiveFailures = 5, ReworkRound = 4, TouchesProtectedOrSecurityPaths = true,
            CrossRepoArchitecture = true, ExplicitEscalationRequested = true,
        });

        Assert.Equal(5, verdict.Reasons.Length);
    }

    [Theory]
    [InlineData(SpecialistRole.PM, "frontier-plan")]
    [InlineData(SpecialistRole.Review, "frontier-review")]
    [InlineData(SpecialistRole.Coding, "frontier-escalate")]
    [InlineData(SpecialistRole.QA, "frontier-escalate")]
    public void Target_profile_depends_on_role(SpecialistRole role, string expected) =>
        Assert.Equal(expected, _policy.EvaluateFrontier(FlashDefault, role, new EscalationSignals { ExplicitEscalationRequested = true }).TargetProfile);

    [Fact]
    public void Frontier_runs_never_escalate_further() =>
        Assert.Equal(EscalationKind.Stay,
            _policy.EvaluateFrontier(FrontierPlan, SpecialistRole.PM, new EscalationSignals { ConsecutiveFailures = 9 }).Kind);

    [Theory]
    [InlineData(150, 0L, 0L)]
    [InlineData(0, 3_000_001L, 0L)]
    [InlineData(10, 2_999_000L, 5_000L)]
    public void Ember_cap_hit_overflows_to_deepseek_flash_not_frontier(int rpm, long tpm, long estimate)
    {
        var verdict = _policy.EvaluateEmberOverflow(KnownModels.MuseEmber, new EmberQuotaSnapshot(rpm, tpm), estimate);

        Assert.Equal(EscalationKind.OverflowToFlash, verdict.Kind);
        Assert.Equal(KnownModels.DeepSeekFlash, verdict.TargetModel);
        Assert.Null(verdict.TargetProfile);
        Assert.All(verdict.Reasons, r => Assert.StartsWith("(f)", r, StringComparison.Ordinal));
    }

    [Fact]
    public void Ember_under_caps_or_non_ember_models_do_not_overflow()
    {
        Assert.Equal(EscalationKind.Stay, _policy.EvaluateEmberOverflow(KnownModels.MuseEmber, new EmberQuotaSnapshot(149, 2_000_000), 1_000).Kind);
        Assert.Equal(EscalationKind.Stay, _policy.EvaluateEmberOverflow(KnownModels.DeepSeekFlash, new EmberQuotaSnapshot(999, 9_000_000)).Kind);
    }
}

public sealed class FlashRouterPrimerTests
{
    private static readonly PrefixKey Key = new("deepseek", "prefix-abc");

    private static FanOutCacheObservation Primed(long siblingHit, long siblingMiss, long primerMiss = 10_000) => new()
    {
        Primed = true, PrimerCacheMissTokens = primerMiss, PrimerOutputTokens = 1,
        SiblingCacheHitTokens = siblingHit, SiblingCacheMissTokens = siblingMiss,
    };

    [Fact]
    public void Primes_only_deepseek_fan_outs_of_three_or_more_with_a_shared_prefix()
    {
        var primer = new AdaptivePrefixPrimer(new FakeTimeProvider(FlashRouterFixtures.FridayOffPeak));

        Assert.False(primer.Decide(KnownModels.DeepSeekFlash, "deepseek", "p", 2).Prime);
        Assert.False(primer.Decide(KnownModels.DeepSeekFlash, "deepseek", null, 5).Prime);
        Assert.False(primer.Decide(KnownModels.MuseEmber, "google-vertex", "p", 5).Prime);

        var decision = primer.Decide(KnownModels.DeepSeekFlash, "deepseek", "p", 3);
        Assert.True(decision.Prime);
        Assert.Equal(1, decision.WarmUpMaxTokens);
        Assert.True(decision.LaunchSiblingsAfterWarmUpCompletes);
        Assert.Contains("trial", decision.Reason, StringComparison.Ordinal);
    }

    [Fact]
    public void Negative_measured_savings_disable_priming_until_cool_down()
    {
        var time = new FakeTimeProvider(FlashRouterFixtures.FridayOffPeak);
        var primer = new AdaptivePrefixPrimer(time, new PrimerOptions { CoolDown = TimeSpan.FromHours(1) });

        // Warm-up paid 10k miss tokens but siblings got no hits: negative savings.
        Assert.True(primer.Record(Key, Primed(siblingHit: 0, siblingMiss: 30_000)) < 0);
        Assert.True(primer.Decide(KnownModels.DeepSeekFlash, Key.Endpoint, Key.PrefixHash, 4).Prime); // 1 sample < min
        primer.Record(Key, Primed(siblingHit: 0, siblingMiss: 30_000));

        var stats = primer.GetStats(Key);
        Assert.False(stats.Enabled);
        Assert.Equal(time.GetUtcNow().AddHours(1), stats.DisabledUntil);
        var off = primer.Decide(KnownModels.DeepSeekFlash, Key.Endpoint, Key.PrefixHash, 4);
        Assert.False(off.Prime);
        Assert.Contains("disabled", off.Reason, StringComparison.Ordinal);

        // Other prefixes and endpoints are unaffected.
        Assert.True(primer.Decide(KnownModels.DeepSeekFlash, Key.Endpoint, "other-prefix", 4).Prime);
        Assert.True(primer.Decide(KnownModels.DeepSeekFlash, "openrouter", Key.PrefixHash, 4).Prime);

        time.Advance(TimeSpan.FromMinutes(59));
        Assert.False(primer.Decide(KnownModels.DeepSeekFlash, Key.Endpoint, Key.PrefixHash, 4).Prime);

        time.Advance(TimeSpan.FromMinutes(1));
        var retrial = primer.Decide(KnownModels.DeepSeekFlash, Key.Endpoint, Key.PrefixHash, 4);
        Assert.True(retrial.Prime);
        Assert.Contains("cool-down elapsed", retrial.Reason, StringComparison.Ordinal);
        Assert.Equal(0, primer.GetStats(Key).PrimedSamples);
    }

    [Fact]
    public void Positive_measured_savings_keep_priming_enabled()
    {
        var primer = new AdaptivePrefixPrimer(new FakeTimeProvider(FlashRouterFixtures.FridayOffPeak));

        for (var i = 0; i < 5; i++)
        {
            Assert.True(primer.Record(Key, Primed(siblingHit: 30_000, siblingMiss: 600)) > 0);
        }

        var stats = primer.GetStats(Key);
        Assert.True(stats.Enabled);
        Assert.Equal(5, stats.PrimedSamples);
        Assert.Contains("measured net savings", primer.Decide(KnownModels.DeepSeekFlash, Key.Endpoint, Key.PrefixHash, 3).Reason, StringComparison.Ordinal);
    }

    [Fact]
    public void Savings_are_measured_against_the_unprimed_baseline()
    {
        var primer = new AdaptivePrefixPrimer(new FakeTimeProvider(FlashRouterFixtures.FridayOffPeak));

        // Unprimed fan-outs already hit 90% of the time.
        primer.Record(Key, new FanOutCacheObservation { Primed = false, SiblingCacheHitTokens = 27_000, SiblingCacheMissTokens = 3_000 });
        Assert.Equal(0.9, primer.GetStats(Key).BaselineHitRatio!.Value, 6);

        // Priming lifts hits to 92%: 600 extra hits cannot pay for a 10k-token warm-up.
        Assert.True(primer.Record(Key, Primed(siblingHit: 27_600, siblingMiss: 2_400)) < 0);
        primer.Record(Key, Primed(siblingHit: 27_600, siblingMiss: 2_400));

        Assert.False(primer.GetStats(Key).Enabled);
    }

    [Fact]
    public void Rolling_window_forgets_old_samples()
    {
        var primer = new AdaptivePrefixPrimer(
            new FakeTimeProvider(FlashRouterFixtures.FridayOffPeak),
            new PrimerOptions { WindowSize = 2, MinSamplesBeforeDisable = 2 });

        var small = primer.Record(Key, Primed(siblingHit: 20_000, siblingMiss: 0));          // modest gain
        var big = primer.Record(Key, Primed(siblingHit: 60_000, siblingMiss: 0, primerMiss: 0)); // large gain
        primer.Record(Key, Primed(siblingHit: 60_000, siblingMiss: 0, primerMiss: 0));

        var stats = primer.GetStats(Key);
        Assert.Equal(2, stats.PrimedSamples);
        Assert.Equal(2 * big, stats.NetSavingsMissTokenEquivalents, 6);
        Assert.NotEqual(small + big + big, stats.NetSavingsMissTokenEquivalents);
        Assert.True(stats.Enabled);
    }

    [Fact]
    public void Price_ratios_come_from_the_versioned_catalog()
    {
        var options = PrimerOptions.FromPrice(FlashRouterFixtures.Pricing.Get(KnownModels.DeepSeekFlash, FlashRouterFixtures.AsOf));

        Assert.Equal(0.02, options.CacheHitPriceRatio, 9);
        Assert.Equal(4.0, options.OutputPriceRatio, 9);
    }

    [Fact]
    public void Invalid_observations_and_options_are_rejected()
    {
        var primer = new AdaptivePrefixPrimer();

        Assert.Throws<ArgumentOutOfRangeException>(() => primer.Record(Key, Primed(-1, 0)));
        Assert.Throws<ArgumentException>(() => primer.Record(new PrefixKey("deepseek", ""), Primed(1, 0)));
        Assert.Throws<ArgumentOutOfRangeException>(() => new AdaptivePrefixPrimer(options: new PrimerOptions { MinSiblings = 1 }));
        Assert.Throws<ArgumentOutOfRangeException>(() => new AdaptivePrefixPrimer(options: new PrimerOptions { WindowSize = 2, MinSamplesBeforeDisable = 3 }));
        Assert.Throws<ArgumentOutOfRangeException>(() => new AdaptivePrefixPrimer(options: new PrimerOptions { CacheHitPriceRatio = double.NaN }));
        Assert.Throws<ArgumentOutOfRangeException>(() => new AdaptivePrefixPrimer(options: new PrimerOptions { CacheHitPriceRatio = double.PositiveInfinity }));
        Assert.Throws<ArgumentOutOfRangeException>(() => new AdaptivePrefixPrimer(options: new PrimerOptions { CacheHitPriceRatio = -0.1 }));
        Assert.Throws<ArgumentOutOfRangeException>(() => new AdaptivePrefixPrimer(options: new PrimerOptions { OutputPriceRatio = double.NaN }));
        Assert.Throws<ArgumentOutOfRangeException>(() => new AdaptivePrefixPrimer(options: new PrimerOptions { OutputPriceRatio = -1.0 }));
    }
}

public sealed class FlashRouterTests
{
    [Fact]
    public void Pm_defaults_to_ember_on_google_vertex_with_guard_caps()
    {
        var (router, _) = FlashRouterFixtures.Router(FlashRouterFixtures.FridayOffPeak);

        var d = router.Route(new RoutingRequest { Role = SpecialistRole.PM });

        Assert.Equal("flash-default", d.Profile.Name);
        Assert.Equal(KnownModels.MuseEmber, d.Model);
        Assert.Equal(WireApi.StatelessResponses, d.Wire.Api);
        Assert.Equal("muse-ember-1.1", d.Wire.WireModelId);
        Assert.Equal("reasoning.effort", d.Wire.ReasoningParameterPath);
        Assert.Equal(16_384, d.Limits.MaxTokens);
        Assert.Equal(ReasoningEffort.Low, d.Limits.Effort);
        Assert.Equal(["deepseek-flash"], d.Fallbacks.Select(m => m.Id));
        Assert.Null(d.CacheUserId);
        Assert.False(d.Escalated);
        Assert.False(d.Overflowed);
        Assert.Contains(d.Explanation, l => l.Contains("default for role PM", StringComparison.Ordinal));
    }

    [Fact]
    public void Coding_off_peak_routes_to_deepseek_with_shared_user_id_and_priming()
    {
        var (router, _) = FlashRouterFixtures.Router(FlashRouterFixtures.FridayOffPeak);
        var request = new RoutingRequest
        {
            Role = SpecialistRole.Coding, WorkspaceId = "ws", OwnerUserId = "owner",
            FanOutSiblings = 4, FrozenPrefixHash = "h1",
            EstimatedUsage = new TokenUsage(1_000_000, 0, 0),
        };

        var d = router.Route(request);
        var sibling = router.Route(request with { FanOutSiblings = 4 });

        Assert.Equal("flash-code", d.Profile.Name);
        Assert.Equal(KnownModels.DeepSeekFlash, d.Model);
        Assert.Equal("deepseek", d.Endpoint);
        Assert.False(d.DeepSeekPeak);
        Assert.False(d.PeakOverrideApplied);
        Assert.Equal(SharedCacheUserId.For("ws", "owner"), d.CacheUserId);
        Assert.Equal(d.CacheUserId, sibling.CacheUserId);
        Assert.True(d.Priming.Prime);
        Assert.False(d.PeakPriced);
        Assert.Equal(0.15m, d.EstimatedCostUsd);
        Assert.Null(d.Limits.MaxTokens); // guard is Ember-only
    }

    [Fact]
    public void Coding_at_peak_overrides_to_ember_with_coding_caps()
    {
        var (router, _) = FlashRouterFixtures.Router(FlashRouterFixtures.FridayPeak);

        var d = router.Route(new RoutingRequest { Role = SpecialistRole.Coding, FanOutSiblings = 5, FrozenPrefixHash = "h" });

        Assert.True(d.DeepSeekPeak);
        Assert.True(d.PeakOverrideApplied);
        Assert.Equal(KnownModels.MuseEmber, d.Model);
        Assert.Equal(32_768, d.Limits.MaxTokens);
        Assert.Equal(ReasoningEffort.Medium, d.Limits.Effort);
        Assert.False(d.Priming.Prime);
        Assert.Contains(d.Explanation, l => l.Contains("peak override: 'deepseek-flash' → 'meta/muse-ember-1.1'", StringComparison.Ordinal));
    }

    [Fact]
    public void Peak_with_pinned_third_party_strategy_keeps_deepseek_on_an_fp8_openrouter_endpoint()
    {
        var (router, _) = FlashRouterFixtures.Router(
            FlashRouterFixtures.FridayPeak, new FlashRouterOptions { PeakStrategy = PeakOverrideStrategy.PinnedThirdParty });
        ImmutableArray<OpenRouterEndpointCandidate> candidates =
        [
            new() { ProviderName = "cheap-fp4", ModelId = "deepseek/deepseek-v4.1-flash", Quantization = "fp4", ParallelToolCalls = true, StrictToolSchemas = true, InputPerMillion = 0.05m, OutputPerMillion = 0.2m },
            new() { ProviderName = "good-fp8", ModelId = "deepseek/deepseek-v4.1-flash", Quantization = "fp8", ParallelToolCalls = true, StrictToolSchemas = true, InputPerMillion = 0.2m, OutputPerMillion = 0.8m },
        ];

        var d = router.Route(new RoutingRequest
        {
            Role = SpecialistRole.Coding, OpenRouterCandidates = candidates,
            EstimatedUsage = new TokenUsage(1_000_000, 0, 1_000_000), WorkspaceId = "w", OwnerUserId = "o",
        });

        Assert.Equal(KnownModels.DeepSeekFlash, d.Model);
        Assert.True(d.PeakOverrideApplied);
        Assert.Equal("openrouter", d.Endpoint);
        Assert.Equal("deepseek-flash", d.Wire.WireModelId);
        Assert.Equal("good-fp8", d.PinnedEndpoint!.ProviderName);
        Assert.Equal(1.0m, d.EstimatedCostUsd);
        Assert.NotNull(d.CacheUserId);
        Assert.Contains(d.Explanation, l => l.Contains("'cheap-fp4' rejected", StringComparison.Ordinal));
    }

    [Fact]
    public void Pinned_third_party_strategy_without_eligible_endpoints_falls_back_to_ember()
    {
        var (router, _) = FlashRouterFixtures.Router(
            FlashRouterFixtures.FridayPeak, new FlashRouterOptions { PeakStrategy = PeakOverrideStrategy.PinnedThirdParty });

        var d = router.Route(new RoutingRequest { Role = SpecialistRole.Coding });

        Assert.Equal(KnownModels.MuseEmber, d.Model);
        Assert.Null(d.PinnedEndpoint);
        Assert.Contains(d.Explanation, l => l.Contains("no eligible pinned third-party", StringComparison.Ordinal));
    }

    [Fact]
    public void Ember_cap_hit_overflows_to_deepseek_flash_first()
    {
        var (router, _) = FlashRouterFixtures.Router(FlashRouterFixtures.FridayOffPeak);

        var d = router.Route(new RoutingRequest
        {
            Role = SpecialistRole.QA, EmberQuota = new EmberQuotaSnapshot(150, 0), WorkspaceId = "w", OwnerUserId = "o",
        });

        Assert.True(d.Overflowed);
        Assert.False(d.Escalated);
        Assert.Equal("flash-default", d.Profile.Name);
        Assert.Equal(KnownModels.DeepSeekFlash, d.Model);
        Assert.Equal("deepseek", d.Endpoint);
        Assert.Empty(d.Fallbacks);
        Assert.NotNull(d.CacheUserId);
        Assert.Contains(d.Explanation, l => l.Contains("(f) Ember RPM cap hit", StringComparison.Ordinal));
    }

    [Fact]
    public void Peak_override_to_capped_ember_overflows_back_to_deepseek_at_peak_price()
    {
        var (router, _) = FlashRouterFixtures.Router(FlashRouterFixtures.FridayPeak);

        var d = router.Route(new RoutingRequest
        {
            Role = SpecialistRole.Coding, EmberQuota = new EmberQuotaSnapshot(0, 2_999_999), EstimatedRequestTokens = 10,
        });

        Assert.True(d.PeakOverrideApplied);
        Assert.True(d.Overflowed);
        Assert.Equal(KnownModels.DeepSeekFlash, d.Model);
        Assert.True(d.PeakPriced);
        Assert.Contains(d.Explanation, l => l.Contains("DeepSeek peak pricing applies", StringComparison.Ordinal));
    }

    [Theory]
    [InlineData(SpecialistRole.Subagent, "frontier-escalate")]
    [InlineData(SpecialistRole.Coding, "frontier-escalate")]
    [InlineData(SpecialistRole.PM, "frontier-plan")]
    [InlineData(SpecialistRole.Review, "frontier-review")]
    public void Escalation_moves_to_the_first_frontier_model(SpecialistRole role, string profile)
    {
        var (router, _) = FlashRouterFixtures.Router(FlashRouterFixtures.FridayPeak);

        var d = router.Route(new RoutingRequest
        {
            Role = role, Signals = new EscalationSignals { ConsecutiveFailures = 3 },
            EmberQuota = new EmberQuotaSnapshot(500, 0),
        });

        Assert.True(d.Escalated);
        Assert.False(d.Overflowed);
        Assert.False(d.PeakOverrideApplied);
        Assert.Equal(profile, d.Profile.Name);
        Assert.Equal(KnownModels.GptAstra, d.Model);
        Assert.Equal(WireApi.Responses, d.Wire.Api);
        Assert.Equal(["claude-opus-5-5", "gemini-4-neon", "deepseek-v4-pro"], d.Fallbacks.Select(m => m.Id));
        Assert.Contains(d.Explanation, l => l.StartsWith("escalated flash → frontier", StringComparison.Ordinal));
    }

    [Theory]
    [InlineData(SpecialistRole.Coding, "claude-opus-5-5")]
    [InlineData(SpecialistRole.PM, "claude-opus-5-5")]
    [InlineData(SpecialistRole.QA, "claude-opus-5-5")]
    [InlineData(SpecialistRole.Review, "gpt-6.3-astra")]
    [InlineData(SpecialistRole.Advisor, "gpt-6.3-astra")]
    public void Opus_astra_profile_routes_by_role(SpecialistRole role, string model)
    {
        var (router, _) = FlashRouterFixtures.Router(FlashRouterFixtures.FridayOffPeak);

        var d = router.Route(new RoutingRequest { Role = role, Profile = "frontier-opus-astra" });

        Assert.Equal(model, d.Model.Id);
        Assert.DoesNotContain(d.Model, d.Fallbacks);
        Assert.Contains(d.Explanation, l => l.Contains("is pinned to", StringComparison.Ordinal));
    }

    [Fact]
    public void Flash_fast_profile_routes_to_opencode_go()
    {
        var (router, _) = FlashRouterFixtures.Router(FlashRouterFixtures.FridayPeak);

        var d = router.Route(new RoutingRequest { Profile = "flash-fast" });

        Assert.Equal(KnownModels.DeepSeekFlashFast, d.Model);
        Assert.Equal("opencode-go", d.Endpoint);
        Assert.Null(d.Price);
        Assert.Contains(d.Explanation, l => l.Contains("no peak override applies", StringComparison.Ordinal));
    }

    [Fact]
    public void Unknown_profile_fails_fast()
    {
        var (router, _) = FlashRouterFixtures.Router(FlashRouterFixtures.FridayOffPeak);

        Assert.Throws<KeyNotFoundException>(() => router.Route(new RoutingRequest { Profile = "standard" }));
    }

    [Fact]
    public void Requested_endpoint_is_honoured_when_wired_and_explained_when_not()
    {
        var (router, _) = FlashRouterFixtures.Router(FlashRouterFixtures.FridayOffPeak);

        var viaOpenRouter = router.Route(new RoutingRequest { Role = SpecialistRole.PM, Endpoint = "openrouter" });
        var bogus = router.Route(new RoutingRequest { Role = SpecialistRole.PM, Endpoint = "nowhere" });

        Assert.Equal("openrouter", viaOpenRouter.Endpoint);
        Assert.Equal("meta/muse-ember-1.1", viaOpenRouter.Wire.WireModelId);
        Assert.Equal("google-vertex", bogus.Endpoint);
        Assert.Contains(bogus.Explanation, l => l.Contains("'nowhere' has no wire profile", StringComparison.Ordinal));
    }

    [Fact]
    public void Effort_without_a_wire_parameter_is_explained()
    {
        var (router, _) = FlashRouterFixtures.Router(FlashRouterFixtures.FridayOffPeak);

        var d = router.Route(new RoutingRequest
        {
            Role = SpecialistRole.Coding, Profile = "frontier-opus-astra", RequestedEffort = ReasoningEffort.High,
        });

        Assert.Equal(KnownModels.ClaudeOpus, d.Model);
        Assert.Contains(d.Explanation, l => l.Contains("effort is not sent", StringComparison.Ordinal));
    }

    [Fact]
    public void Priming_is_disabled_through_the_router_after_negative_measurements()
    {
        var (router, time) = FlashRouterFixtures.Router(FlashRouterFixtures.FridayOffPeak);
        var request = new RoutingRequest { Role = SpecialistRole.Coding, FanOutSiblings = 3, FrozenPrefixHash = "frozen" };
        var first = router.Route(request);
        Assert.True(first.Priming.Prime);

        var key = new PrefixKey(first.Endpoint, "frozen");
        var miss = new FanOutCacheObservation
        {
            Primed = true, PrimerCacheMissTokens = 20_000, SiblingCacheHitTokens = 0, SiblingCacheMissTokens = 60_000,
        };
        router.Primer.Record(key, miss);
        router.Primer.Record(key, miss);

        Assert.False(router.Route(request).Priming.Prime);
        time.Advance(router.Primer.Options.CoolDown);
        Assert.True(router.Route(request).Priming.Prime);
    }

    [Fact]
    public void Decision_is_immutable_and_fully_explained()
    {
        var (router, _) = FlashRouterFixtures.Router(FlashRouterFixtures.FridayOffPeak);

        var d = router.Route(new RoutingRequest
        {
            Role = SpecialistRole.Coding, WorkspaceId = "w", OwnerUserId = "o", FanOutSiblings = 3, FrozenPrefixHash = "p",
            EstimatedUsage = new TokenUsage(100, 100, 100),
        });
        var text = d.Explain();

        Assert.Equal(FlashRouterFixtures.FridayOffPeak, d.DecidedAt);
        Assert.StartsWith("1. profile 'flash-code'", text, StringComparison.Ordinal);
        Assert.Contains("wire: deepseek: ChatCompletions", text, StringComparison.Ordinal);
        Assert.Contains("prime: 1-shot warm-up", text, StringComparison.Ordinal);
        Assert.Contains("shared cache user_id", text, StringComparison.Ordinal);
        Assert.Contains("pricing: DeepSeek-V4.1-Flash-1214", text, StringComparison.Ordinal);
        Assert.Contains("fallbacks: [meta/muse-ember-1.1]", text, StringComparison.Ordinal);
        Assert.Equal(d.Explanation.Length, text.Split(Environment.NewLine).Length);
        Assert.All(typeof(RoutingDecision).GetProperties(), p => Assert.True(p.SetMethod is null || p.SetMethod.ReturnParameter.GetRequiredCustomModifiers().Any(m => m.Name == "IsExternalInit")));
    }

    [Fact]
    public void Default_router_honours_configured_deepseek_holidays()
    {
        var holiday = new DateTimeOffset(2026, 12, 25, 2, 0, 0, TimeSpan.Zero);
        var router = FlashRouter.CreateDefault(new FakeTimeProvider(holiday), deepSeekHolidays: [new DateOnly(2026, 12, 25)]);

        var d = router.Route(new RoutingRequest { Role = SpecialistRole.Coding });

        Assert.False(d.DeepSeekPeak);
        Assert.Equal(KnownModels.DeepSeekFlash, d.Model);
    }

    [Fact]
    public void AdaptivePrefixPrimer_recomputes_sum_before_disabling_on_zero_window_drift()
    {
        var primer = new AdaptivePrefixPrimer(new FakeTimeProvider(FlashRouterFixtures.FridayOffPeak));
        var key = new PrefixKey("deepseek", "drift-prefix");
        // Default CacheHitPriceRatio = 0.02 => siblingHit=1 gives 0.98, 50 gives 49, primerMiss=49 gives -49.
        (long hit, long miss)[] samples =
        [
            (1, 0), (50, 0), (0, 49), (0, 0), (0, 0), (0, 0), (0, 0), (0, 0), (0, 0),
        ];

        foreach (var (hit, miss) in samples)
        {
            primer.Record(key, new FanOutCacheObservation
            {
                Primed = true,
                SiblingCacheHitTokens = hit,
                SiblingCacheMissTokens = 0,
                PrimerCacheMissTokens = miss,
                PrimerOutputTokens = 0,
            });
        }

        var stats = primer.GetStats(key);
        Assert.True(stats.Enabled, "Floating-point eviction drift on a mathematically zero window must not disable priming.");
        Assert.Equal(0d, stats.NetSavingsMissTokenEquivalents);
        Assert.Null(stats.DisabledUntil);
    }
}
