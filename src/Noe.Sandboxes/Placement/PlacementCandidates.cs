using System.Collections.Concurrent;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Sandboxes.Placement;

/// <summary>
/// Describes a project already hosted or warmed on a sandbox or BYO host for trust-group and affinity evaluation (§7.6, §10.9).
/// </summary>
public sealed record HostedProjectOccupancy(
    ProjectId ProjectId,
    TrustGroup TrustGroup,
    string? RepositoryId = null,
    string? ExplicitTrustGroupName = null);

/// <summary>
/// Placement snapshot of a managed sandbox instance, its latest host metrics, readiness stage, and affinity metadata (§10.3, §10.9).
/// </summary>
public sealed record SandboxPlacementCandidate(
    SandboxInfo Sandbox,
    SandboxHostMetrics Metrics,
    GuestReadinessStage ReadinessStage = GuestReadinessStage.ExecutionReady,
    bool SupportsUnixUidIsolation = false,
    bool IsEvacuating = false,
    bool IsQuarantined = false,
    IReadOnlyCollection<ProjectId>? WarmProjectIds = null,
    IReadOnlyCollection<string>? WarmRepositoryIds = null,
    IReadOnlyList<HostedProjectOccupancy>? HostedProjects = null,
    int? MaxTurnSlotsOverride = null)
{
    public bool IsMarkedEvacuatingOrQuarantined =>
        IsEvacuating ||
        IsQuarantined ||
        HasTruthyMetadataFlag(Sandbox.Metadata, "evacuating") ||
        HasTruthyMetadataFlag(Sandbox.Metadata, "quarantined");

    private static bool HasTruthyMetadataFlag(IReadOnlyDictionary<string, string>? metadata, string key) =>
        metadata is not null &&
        metadata.TryGetValue(key, out var value) &&
        (string.Equals(value, "true", StringComparison.OrdinalIgnoreCase) ||
         string.Equals(value, "1", StringComparison.Ordinal));
}

/// <summary>
/// Placement snapshot of a bring-your-own (BYO) worker host (§10.9 priority tier 1).
/// </summary>
public sealed record ByoHostCandidate(
    PeerId HostPeerId,
    string Name,
    SandboxShape Shape,
    int DiskGb,
    SandboxHostMetrics Metrics,
    bool IsAwake = true,
    bool IsDraining = false,
    bool IsQuarantined = false,
    bool SupportsVmRuntime = true,
    bool SupportsUnixUidIsolation = false,
    IReadOnlyList<TrustGroup>? TrustGroups = null,
    IReadOnlyCollection<ProjectId>? WarmProjectIds = null,
    IReadOnlyCollection<string>? WarmRepositoryIds = null,
    IReadOnlyList<HostedProjectOccupancy>? HostedProjects = null,
    OwnerEpoch OwnerEpoch = default,
    int? MaxTurnSlotsOverride = null);

/// <summary>
/// Read-only view of placement candidates (BYO hosts and managed sandboxes) consulted during scoring and pre-wake.
/// </summary>
public interface IPlacementInventory
{
    ValueTask<IReadOnlyList<ByoHostCandidate>> ListByoHostsAsync(CancellationToken ct);
    ValueTask<IReadOnlyList<SandboxPlacementCandidate>> ListSandboxesAsync(CancellationToken ct);
    ValueTask<SandboxPlacementCandidate?> GetSandboxAsync(SandboxId sandboxId, CancellationToken ct);
}

/// <summary>
/// Thread-safe in-memory <see cref="IPlacementInventory"/> implementation for host state and unit testing.
/// </summary>
public sealed class InMemoryPlacementInventory : IPlacementInventory
{
    private readonly ConcurrentDictionary<SandboxId, SandboxPlacementCandidate> _sandboxes = new();
    private readonly ConcurrentDictionary<PeerId, ByoHostCandidate> _byoHosts = new();

    public void UpsertSandbox(SandboxPlacementCandidate candidate)
    {
        ArgumentNullException.ThrowIfNull(candidate);
        _sandboxes[candidate.Sandbox.SandboxId] = candidate;
    }

    public bool RemoveSandbox(SandboxId sandboxId) => _sandboxes.TryRemove(sandboxId, out _);

    public void UpsertByoHost(ByoHostCandidate candidate)
    {
        ArgumentNullException.ThrowIfNull(candidate);
        _byoHosts[candidate.HostPeerId] = candidate;
    }

    public bool RemoveByoHost(PeerId hostPeerId) => _byoHosts.TryRemove(hostPeerId, out _);

    public bool TryUpdateSandboxState(SandboxId sandboxId, SandboxState state, GuestReadinessStage? readinessStage = null)
    {
        while (_sandboxes.TryGetValue(sandboxId, out var existing))
        {
            var updated = existing with
            {
                Sandbox = existing.Sandbox with { State = state },
                ReadinessStage = readinessStage ?? existing.ReadinessStage
            };

            if (_sandboxes.TryUpdate(sandboxId, updated, existing))
                return true;
        }

        return false;
    }

    public ValueTask<IReadOnlyList<ByoHostCandidate>> ListByoHostsAsync(CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult<IReadOnlyList<ByoHostCandidate>>(_byoHosts.Values.ToArray());
    }

    public ValueTask<IReadOnlyList<SandboxPlacementCandidate>> ListSandboxesAsync(CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult<IReadOnlyList<SandboxPlacementCandidate>>(_sandboxes.Values.ToArray());
    }

    public ValueTask<SandboxPlacementCandidate?> GetSandboxAsync(SandboxId sandboxId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        _sandboxes.TryGetValue(sandboxId, out var candidate);
        return ValueTask.FromResult(candidate);
    }
}
