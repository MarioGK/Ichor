using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Primitives;

namespace Noe.Compaction.Adapters;

/// <summary>
/// Expose a coordinated preparation path to K01 without changing the provider's probe or turn behavior.
/// <paramref name="available"/> lets the coordinator withdraw support (for example when its observed
/// transport is not installed) so K01 never prepares only to fail CapabilityNotSupported on cooldown.
/// </summary>
internal sealed class CompactionProvider(INoeProviderAdapter provider, IPreparedCompactionSupport support,
    Func<bool>? available = null) : INoeProviderAdapter
{
    public ProviderInstanceId InstanceId => provider.InstanceId;
    public ProviderGeneration Generation => provider.Generation;
    public ProviderCapabilities Capabilities => provider.Capabilities;
    public IPreparedCompactionSupport? PreparedCompaction =>
        provider.PreparedCompaction == null || available?.Invoke() == false ? null : support;
    public Task<ProbeResult> ProbeAsync(CancellationToken ct) => provider.ProbeAsync(ct);
    public Task<ProviderSession> OpenSessionAsync(OpenSessionRequest request, CancellationToken ct) =>
        provider.OpenSessionAsync(request, ct);
    public IAsyncEnumerable<ProviderEvent> RunTurnAsync(ProviderSession session, TurnRequest turn, CancellationToken ct) =>
        provider.RunTurnAsync(session, turn, ct);
    public Task SteerAsync(ProviderSession session, SteerRequest steer, CancellationToken ct) =>
        provider.SteerAsync(session, steer, ct);
    public Task InterruptAsync(ProviderSession session, CancellationToken ct) => provider.InterruptAsync(session, ct);
    public Task<CompactionOutcome> CompactAsync(ProviderSession session, CompactionRequest request, CancellationToken ct) =>
        provider.CompactAsync(session, request, ct);
    public Task<ForkOutcome> ForkAsync(ProviderSession session, ForkRequest request, CancellationToken ct) =>
        provider.ForkAsync(session, request, ct);

    internal static bool Matches(ProviderSession session, PreparedCompactionHandle handle, CompactionAdoptionIntent intent) =>
        handle.InstanceId == session.InstanceId && handle.ThreadId == session.ThreadId &&
        handle.SourceSessionId == session.NativeSessionId && handle.OwnerEpoch == session.OwnerEpoch &&
        handle.State == PreparedCompactionState.Ready && handle.CopySessionId != handle.SourceSessionId &&
        handle.CopyDigest != handle.SourceDigest && intent.ProviderThreadId == handle.SourceSessionId &&
        intent.CopyId == handle.CopySessionId && intent.SourceDigest == handle.SourceDigest &&
        intent.CopyDigest == handle.CopyDigest && intent.ThreadId == handle.ThreadId &&
        intent.OwnerEpoch == handle.OwnerEpoch && intent.State == CompactionAdoptionState.Adopting &&
        intent.CompletionReceipt == null;

    internal static CompactionOutcome Reject(string reason) => new(CompactionOutcomeKind.Failed, 0, 0, null, null, reason);
}
