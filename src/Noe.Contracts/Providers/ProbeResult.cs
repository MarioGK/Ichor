using System.Text.Json.Serialization;
using Noe.Primitives;

namespace Noe.Contracts.Providers;

public enum ProbeStatus
{
    Ready,
    Degraded,
    Unauthenticated,
    /// <summary>The endpoint answered but is not this harness (for example an HTML 200 for OpenCode).</summary>
    NotThisProvider,
    UnsupportedVersion,
    Unreachable
}

/// <summary>Outcome of <c>INoeProviderAdapter.ProbeAsync</c>: detected generation and probed capabilities.</summary>
public sealed record ProbeResult(
    ProviderInstanceId InstanceId,
    ProbeStatus Status,
    ProviderGeneration? Generation,
    ProviderCapabilities Capabilities,
    DateTimeOffset ProbedAt,
    IReadOnlyList<string> Diagnostics)
{
    [JsonIgnore]
    public bool IsUsable => Status is ProbeStatus.Ready or ProbeStatus.Degraded && Generation is not null;
}
