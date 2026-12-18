using System.Text.Json.Serialization;
using Noe.Primitives;

namespace Noe.Contracts.Providers;

public enum ModelTier { Flash, Standard, Frontier }

/// <summary>Reference to one version of a versioned provider profile (§15.4).</summary>
public sealed record ModelProfileRef(string ProfileId, int Version);

/// <summary>Versioned model profile: data, never code (§15.4).</summary>
public sealed record ModelProfile(
    string ProfileId,
    int Version,
    ProviderInstanceId Provider,
    string ModelId,
    ModelTier Tier,
    long? ContextWindowTokens,
    long? MaxOutputTokens,
    string? ReasoningEffort,
    ProviderCapabilities RequiredCapabilities)
{
    [JsonIgnore]
    public ModelProfileRef Ref => new(ProfileId, Version);
}

/// <summary>A specialist's pinned profile and the capabilities it needs (§15.2).</summary>
public sealed record SpecialistProfileRef(string SpecialistName, ModelProfileRef Profile, ProviderCapabilities RequiredCapabilities);

/// <summary>A registered adapter as recorded by the capability registry.</summary>
public sealed record ProviderRegistration(
    ProviderInstanceId InstanceId,
    ProviderGeneration Generation,
    ProviderCapabilities Capabilities,
    DateTimeOffset RegisteredAt);

public enum ReferenceIssueKind { UnknownProfile, UnknownProvider, MissingCapability, ProfileVersionMismatch }

public sealed record ReferenceValidationIssue(string Reference, ReferenceIssueKind Kind, string Message);

/// <summary>Startup validation of profile and specialist references (E09).</summary>
public sealed record ReferenceValidationReport(IReadOnlyList<ReferenceValidationIssue> Issues)
{
    [JsonIgnore]
    public bool IsValid => Issues.Count == 0;
}
