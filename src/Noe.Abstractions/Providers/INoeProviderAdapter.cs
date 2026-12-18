using Noe.Contracts.Providers;
using Noe.Primitives;

namespace Noe.Abstractions.Providers;

/// <summary>
/// A harness adapter addressed by <see cref="ProviderInstanceId"/> (§12.1, §22). Generation and capabilities are
/// probed, never assumed.
/// </summary>
public interface INoeProviderAdapter
{
    ProviderInstanceId InstanceId { get; }
    ProviderGeneration Generation { get; }        // e.g. OpenCode V1/V2, Codex app-server x.y, Claude CLI x.y
    ProviderCapabilities Capabilities { get; }    // probed, never faked
    Task<ProbeResult> ProbeAsync(CancellationToken ct);
    Task<ProviderSession> OpenSessionAsync(OpenSessionRequest request, CancellationToken ct);   // carries (threadId, ownerEpoch)
    IAsyncEnumerable<ProviderEvent> RunTurnAsync(ProviderSession session, TurnRequest turn, CancellationToken ct);
    Task SteerAsync(ProviderSession session, SteerRequest steer, CancellationToken ct);
    Task InterruptAsync(ProviderSession session, CancellationToken ct);
    Task<CompactionOutcome> CompactAsync(ProviderSession session, CompactionRequest request, CancellationToken ct);
    IPreparedCompactionSupport? PreparedCompaction { get; }   // null when unsupported or the generation forbids it
    Task<ForkOutcome> ForkAsync(ProviderSession session, ForkRequest request, CancellationToken ct);
}

/// <summary>Speculative prepared compaction (§14.2): prepare a copy, check it, adopt it or discard it.</summary>
public interface IPreparedCompactionSupport
{
    Task<NoeResult<PreparedCompactionHandle>> PrepareAsync(ProviderSession session, CompactionRequest request, CancellationToken ct);

    /// <summary>Checks the handle against the current source cursor and owner epoch, plus native source identity.</summary>
    Task<PreparedCompactionValidity> CheckValidityAsync(PreparedCompactionHandle handle, long currentCursor, OwnerEpoch currentEpoch, CancellationToken ct);

    /// <summary>Swaps the native pointer. The <paramref name="intent"/> must already be persisted as <c>adopting</c>.</summary>
    Task<CompactionOutcome> AdoptAsync(ProviderSession session, PreparedCompactionHandle handle, CompactionAdoptionIntent intent, CancellationToken ct);

    /// <summary>Discards a Noe-created copy that no session uses.</summary>
    Task DiscardAsync(PreparedCompactionHandle handle, CancellationToken ct);
}

/// <summary>Per-provider registration, capability lookup and startup reference validation (E09).</summary>
public interface IProviderCapabilityRegistry
{
    NoeResult<ProviderRegistration> Register(INoeProviderAdapter adapter);
    INoeProviderAdapter? Get(ProviderInstanceId instanceId);
    IReadOnlyList<ProviderRegistration> List();

    /// <summary>All seven parity generations (OpenCode v1 and v2 distinct) and whether a registered adapter covers each.</summary>
    IReadOnlyDictionary<HarnessParity, IReadOnlyList<ProviderRegistration>> ListParityGenerations();

    ReferenceValidationReport ValidateReferences(IReadOnlyList<ModelProfile> profiles, IReadOnlyList<SpecialistProfileRef> specialists);
}
