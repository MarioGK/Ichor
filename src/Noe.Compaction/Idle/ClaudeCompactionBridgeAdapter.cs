using Noe.Abstractions.Providers;
using Noe.Compaction.Claude;
using Noe.Contracts.Providers;

namespace Noe.Compaction.Idle;

/// <summary>
/// The Claude session owner runs /compact on the isolated fork and coordinates StageAsync
/// and Recover under its adoption lease. Recheck cancellation and both epochs before
/// closing a live writer or swapping a pointer. Leave abandoned forks for K03 recovery.
/// </summary>
public delegate Task<CompactionOutcome> ClaudeIdleForkHandler(ClaudeIdleSessionSnapshot snapshot,
    ClaudeCompactionBridge bridge, ClaudeFork fork, CancellationToken ct);

/// <summary>
/// Without an explicitly wired bridge and owner, only native idle /compact is available.
/// The bridge independently verifies the probed CLI version against its own allowlist.
/// </summary>
public sealed class ClaudeCompactionBridgeAdapter(IProviderCapabilityRegistry providers,
    ClaudeCompactionBridge? bridge = null, ClaudeIdleForkHandler? compactFork = null) : IClaudeIdleCompactionExecutor
{
    public Task<CompactionOutcome> CompactAsync(ClaudeIdleSessionSnapshot snapshot, CompactionRequest request,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var session = snapshot.Session;
        if (!snapshot.IsAwake || snapshot.IsBusy ||
            session.Generation.Parity != HarnessParity.ClaudeCode ||
            providers.Get(session.InstanceId) is not { } provider || provider.InstanceId != session.InstanceId ||
            provider.Generation != session.Generation)
            return Skip();

        if (snapshot.CliVersionVerified && request.Mode == CompactionMode.IdleWarmCache &&
            bridge != null && compactFork != null && Guid.TryParse(session.NativeSessionId.Value, out var source))
        {
            var prepared = bridge.Prepare(session.Generation.Version, session.ThreadId, session.OwnerEpoch, source);
            ct.ThrowIfCancellationRequested();
            if (prepared is { IsSuccess: true, Value: { } fork })
                return compactFork(snapshot, bridge, fork, ct);

            // Never retry an uncertain or conflicting adoption on the live session.
            if (prepared.Reason != FallbackReason.UnverifiedCliVersion) return Skip();
        }

        if (snapshot.HasForegroundFocus) return Skip();
        ct.ThrowIfCancellationRequested();
        return provider.CompactAsync(session, new(CompactionMode.Native, CompactionTrigger.Idle, null, null, null), ct);
    }

    private static Task<CompactionOutcome> Skip() =>
        Task.FromResult(new CompactionOutcome(CompactionOutcomeKind.Skipped, 0, 0, null, null, null));
}
