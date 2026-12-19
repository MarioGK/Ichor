using System.Collections.Immutable;

namespace Noe.Providers.Profiles;

/// <summary>Cost/capability tier of a model profile.</summary>
public enum ProfileTier
{
    /// <summary>Cheap, high-throughput flash models (Muse Ember, DeepSeek Flash).</summary>
    Flash,

    /// <summary>Frontier models used for planning, review and escalation.</summary>
    Frontier,
}

/// <summary>Built-in specialist roles (plan §15.2) plus generic subagents.</summary>
public enum SpecialistRole
{
    Subagent,
    PM,
    Coding,
    QA,
    Review,
    Advisor,
}

/// <summary>
/// A canonical model reference such as <c>meta/muse-ember-1.1</c>, <c>deepseek-flash</c> or
/// <c>claude-opus-5-5</c>. The text is kept verbatim; <see cref="Family"/> classifies it.
/// </summary>
public readonly record struct ModelRef
{
    private readonly string? _id;

    public ModelRef(string id)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(id);
        _id = id.Trim();
    }

    /// <summary>The canonical reference; empty only for <c>default(ModelRef)</c>.</summary>
    public string Id => _id ?? "";

    public bool IsEmpty => string.IsNullOrWhiteSpace(_id);

    /// <summary>The prefix before the first <c>/</c>, or <see langword="null"/> for a bare reference.</summary>
    public string? Prefix => Id.IndexOf('/') is var i and > 0 ? Id[..i] : null;

    /// <summary>The model ID without any provider prefix.</summary>
    public string BareId => Id.IndexOf('/') is var i and > 0 ? Id[(i + 1)..] : Id;

    public ModelFamily Family => ModelFamilies.Classify(this);

    public bool IsEmber => Family == ModelFamily.MuseEmber;

    public bool IsDeepSeek => Family is ModelFamily.DeepSeekFlash or ModelFamily.DeepSeekPro;

    public override string ToString() => Id;

    public static implicit operator ModelRef(string id) => new(id);
}

/// <summary>Coarse model families the router reasons about.</summary>
public enum ModelFamily
{
    Unknown,
    MuseEmber,
    FireworksEmber,
    DeepSeekFlash,
    DeepSeekPro,
    Gpt,
    Claude,
    Gemini,
}

/// <summary>Well-known model references used by the built-in profiles.</summary>
public static class KnownModels
{
    public static readonly ModelRef MuseEmber = new("meta/muse-ember-1.1");
    public static readonly ModelRef DeepSeekFlash = new("deepseek-flash");
    public static readonly ModelRef DeepSeekFlashFast = new("opencode-go/deepseek-v4.1-flash-fast");
    public static readonly ModelRef DeepSeekPro = new("deepseek-v4-pro");
    public static readonly ModelRef GptAstra = new("gpt-6.3-astra");
    public static readonly ModelRef ClaudeOpus = new("claude-opus-5-5");
    public static readonly ModelRef GeminiNeon = new("gemini-4-neon");

    /// <summary>Fireworks-hosted Ember-1 ($3 / $15 per M): never a flash model.</summary>
    public static readonly ModelRef FireworksEmber1 = new("fireworks/ember-1");
}

internal static class ModelFamilies
{
    public static ModelFamily Classify(ModelRef model)
    {
        var id = model.Id.AsSpan();
        var slash = id.IndexOf('/');
        var bare = slash > 0 ? id[(slash + 1)..] : id;

        if (id.Contains("fireworks/", StringComparison.OrdinalIgnoreCase)
            && bare.Contains("ember", StringComparison.OrdinalIgnoreCase))
        {
            return ModelFamily.FireworksEmber;
        }

        if (bare.StartsWith("muse-ember", StringComparison.OrdinalIgnoreCase))
        {
            return ModelFamily.MuseEmber;
        }

        if (bare.StartsWith("deepseek", StringComparison.OrdinalIgnoreCase))
        {
            return bare.Contains("pro", StringComparison.OrdinalIgnoreCase) ? ModelFamily.DeepSeekPro : ModelFamily.DeepSeekFlash;
        }

        if (bare.StartsWith("gpt-", StringComparison.OrdinalIgnoreCase))
        {
            return ModelFamily.Gpt;
        }

        if (bare.StartsWith("claude-", StringComparison.OrdinalIgnoreCase))
        {
            return ModelFamily.Claude;
        }

        return bare.StartsWith("gemini-", StringComparison.OrdinalIgnoreCase) ? ModelFamily.Gemini : ModelFamily.Unknown;
    }
}

/// <summary>
/// A named, data-driven routing profile. <see cref="Models"/> is the ordered preference list
/// (first = primary, the rest are fallbacks in order). <see cref="PeakOverride"/> replaces the
/// primary while the DeepSeek peak window is active. <see cref="RoleAssignments"/> pins a model
/// per specialist role (e.g. <c>frontier-opus-astra</c>).
/// </summary>
public sealed record ModelProfile
{
    public required string Name { get; init; }

    public required ProfileTier Tier { get; init; }

    public required ImmutableArray<ModelRef> Models { get; init; }

    public ImmutableArray<ModelRef> PeakOverride { get; init; } = [];

    public ImmutableDictionary<SpecialistRole, ModelRef> RoleAssignments { get; init; } =
        ImmutableDictionary<SpecialistRole, ModelRef>.Empty;

    public string Description { get; init; } = "";

    public ModelRef Primary => Models[0];

    public ImmutableArray<ModelRef> Fallbacks => Models.IsDefaultOrEmpty ? [] : Models.RemoveAt(0);

    /// <summary>Every model this profile can route to, in declaration order without duplicates.</summary>
    public IEnumerable<ModelRef> AllModels()
    {
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var m in (Models.IsDefault ? [] : Models)
                     .Concat(PeakOverride.IsDefault ? [] : PeakOverride)
                     .Concat(RoleAssignments.Values))
        {
            if (seen.Add(m.Id))
            {
                yield return m;
            }
        }
    }
}
