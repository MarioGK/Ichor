using System.Collections.Immutable;
using System.Diagnostics.CodeAnalysis;

namespace Noe.Providers.Profiles;

/// <summary>A specialist's reference to a profile (plan §15.2), validated at startup (Astra L06).</summary>
public sealed record SpecialistProfileRef(string Specialist, SpecialistRole Role, string Profile);

/// <summary>The bundled model profiles and specialist defaults.</summary>
public static class BuiltInModelProfiles
{
    public const string FlashDefault = "flash-default";
    public const string FlashCode = "flash-code";
    public const string FlashFast = "flash-fast";
    public const string FrontierPlan = "frontier-plan";
    public const string FrontierReview = "frontier-review";
    public const string FrontierEscalate = "frontier-escalate";
    public const string FrontierOpusAstra = "frontier-opus-astra";

    /// <summary>Ordered frontier preference shared by the frontier-* profiles.</summary>
    public static ImmutableArray<ModelRef> FrontierOrder { get; } =
        [KnownModels.GptAstra, KnownModels.ClaudeOpus, KnownModels.GeminiNeon, KnownModels.DeepSeekPro];

    public static ImmutableArray<ModelProfile> All { get; } =
    [
        new()
        {
            Name = FlashDefault, Tier = ProfileTier.Flash,
            Models = [KnownModels.MuseEmber, KnownModels.DeepSeekFlash],
            Description = "Muse Ember 1.1, overflowing to DeepSeek Flash.",
        },
        new()
        {
            Name = FlashCode, Tier = ProfileTier.Flash,
            Models = [KnownModels.DeepSeekFlash, KnownModels.MuseEmber],
            PeakOverride = [KnownModels.MuseEmber],
            Description = "DeepSeek Flash; Muse Ember (or a pinned FP8 third party) during DeepSeek peak.",
        },
        new()
        {
            Name = FlashFast, Tier = ProfileTier.Flash,
            Models = [KnownModels.DeepSeekFlashFast],
            Description = "OpenCode Go DeepSeek V4.1 Flash Fast.",
        },
        new()
        {
            Name = FrontierPlan, Tier = ProfileTier.Frontier, Models = FrontierOrder,
            Description = "Frontier planning.",
        },
        new()
        {
            Name = FrontierReview, Tier = ProfileTier.Frontier, Models = FrontierOrder,
            Description = "Frontier review critic.",
        },
        new()
        {
            Name = FrontierEscalate, Tier = ProfileTier.Frontier, Models = FrontierOrder,
            Description = "Automatic flash → frontier escalation target.",
        },
        new()
        {
            Name = FrontierOpusAstra, Tier = ProfileTier.Frontier,
            Models = [KnownModels.ClaudeOpus, KnownModels.GptAstra],
            RoleAssignments = new Dictionary<SpecialistRole, ModelRef>
            {
                [SpecialistRole.Coding] = KnownModels.ClaudeOpus,
                [SpecialistRole.PM] = KnownModels.ClaudeOpus,
                [SpecialistRole.QA] = KnownModels.ClaudeOpus,
                [SpecialistRole.Review] = KnownModels.GptAstra,
                [SpecialistRole.Advisor] = KnownModels.GptAstra,
            }.ToImmutableDictionary(),
            Description = "Claude Opus 5.5 for coder/PM/QA, GPT-6.3 Astra for review/advisor.",
        },
    ];

    /// <summary>Built-in specialist profile references (plan §15.2).</summary>
    public static ImmutableArray<SpecialistProfileRef> SpecialistRefs { get; } =
    [
        new("PM", SpecialistRole.PM, FlashDefault),
        new("PM", SpecialistRole.PM, FrontierPlan),
        new("Coding", SpecialistRole.Coding, FlashCode),
        new("QA", SpecialistRole.QA, FlashDefault),
        new("Review", SpecialistRole.Review, FlashCode),
        new("Review", SpecialistRole.Review, FrontierReview),
        new("Escalation", SpecialistRole.Subagent, FrontierEscalate),
    ];

    /// <summary>Default profile for a role when the caller does not name one.</summary>
    public static string DefaultProfileFor(SpecialistRole role) => role switch
    {
        SpecialistRole.Coding or SpecialistRole.Review => FlashCode,
        _ => FlashDefault,
    };

    /// <summary>Frontier profile a flash run escalates to for a role.</summary>
    public static string EscalationProfileFor(SpecialistRole role) => role switch
    {
        SpecialistRole.PM => FrontierPlan,
        SpecialistRole.Review => FrontierReview,
        _ => FrontierEscalate,
    };
}

/// <summary>An immutable, startup-validated set of profiles.</summary>
public sealed class ModelProfileRegistry
{
    private readonly ImmutableDictionary<string, ModelProfile> _profiles;

    private ModelProfileRegistry(ImmutableDictionary<string, ModelProfile> profiles, ProfileValidationResult validation)
    {
        _profiles = profiles;
        Validation = validation;
    }

    public ProfileValidationResult Validation { get; }

    public IEnumerable<ModelProfile> Profiles => _profiles.Values.OrderBy(p => p.Name, StringComparer.Ordinal);

    public bool TryGet(string name, [NotNullWhen(true)] out ModelProfile? profile) =>
        _profiles.TryGetValue(name, out profile);

    public ModelProfile Get(string name) =>
        _profiles.TryGetValue(name, out var p) ? p : throw new KeyNotFoundException($"Unknown model profile '{name}'.");

    /// <summary>
    /// Validates and builds a registry. Throws <see cref="ProfileValidationException"/> on any error so an
    /// unknown specialist reference fails fast at startup (Astra L06).
    /// </summary>
    public static ModelProfileRegistry CreateValidated(
        IEnumerable<ModelProfile> profiles,
        IEnumerable<SpecialistProfileRef> specialistRefs,
        EndpointWireCatalog wireCatalog,
        VersionedPricingCatalog pricing,
        DateOnly asOf)
    {
        var list = profiles.ToImmutableArray();
        var result = ProfileValidator.Validate(list, specialistRefs, wireCatalog, pricing, asOf);
        result.ThrowIfInvalid();
        var dict = list.ToImmutableDictionary(p => p.Name, StringComparer.OrdinalIgnoreCase);
        return new ModelProfileRegistry(dict, result);
    }

    /// <summary>The validated built-in registry.</summary>
    public static ModelProfileRegistry CreateBuiltIn(
        EndpointWireCatalog wireCatalog, VersionedPricingCatalog pricing, DateOnly asOf) =>
        CreateValidated(BuiltInModelProfiles.All, BuiltInModelProfiles.SpecialistRefs, wireCatalog, pricing, asOf);
}
