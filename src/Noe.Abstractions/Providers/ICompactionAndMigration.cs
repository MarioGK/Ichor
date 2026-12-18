using Noe.Contracts.Providers;
using Noe.Primitives;

namespace Noe.Abstractions.Providers;

/// <summary>Speculative background compaction with persisted adoption intents and scavenging (§14.2, K01).</summary>
public interface IBackgroundCompactionService
{
    ValueTask ScheduleAsync(ThreadId threadId, OwnerEpoch ownerEpoch, CompactionTrigger trigger, CancellationToken ct);
    ValueTask<PreparedCompactionHandle?> GetPreparedAsync(ThreadId threadId, CancellationToken ct);
    ValueTask<NoeResult<CompactionAdoptionIntent>> RecordAdoptionIntentAsync(CompactionAdoptionIntent intent, CancellationToken ct);

    /// <summary>Resolves <c>adopting</c> rows after a restart: roll forward, roll back or block for native fallback.</summary>
    IAsyncEnumerable<(CompactionAdoptionIntent Intent, AdoptionRecoveryAction Action)> RecoverAsync(CancellationToken ct);

    /// <summary>Removes only provably unused, Noe-created copies. Returns the number removed.</summary>
    ValueTask<int> ScavengeAsync(CancellationToken ct);
}

/// <summary>Deterministic zero-LLM handoff (§14.4, K05).</summary>
public interface IContextHandoffService
{
    ValueTask<NoeResult<ContextHandoffPackage>> BuildAsync(HandoffRequest request, CancellationToken ct);
    ValueTask<NoeResult<ContextHandoffPackage>> TransitionAsync(ThreadId threadId, Sha256Digest payloadDigest, HandoffState next, CancellationToken ct);
}

/// <summary>Authoritative 7-state thread migration (§14.6, K06).</summary>
public interface IThreadTransferService
{
    ValueTask<NoeResult<ThreadTransferRecord>> RequestAsync(TransferRequest request, CancellationToken ct);

    /// <summary>Drives the transfer one state forward; the ownership commit is a single AUTH command.</summary>
    ValueTask<NoeResult<ThreadTransferRecord>> AdvanceAsync(TransferId transferId, CancellationToken ct);

    /// <summary>Refused at or after <see cref="TransferStateMachine.PointOfNoReturn"/>.</summary>
    ValueTask<NoeResult<ThreadTransferRecord>> AbortAsync(TransferId transferId, string reason, CancellationToken ct);

    ValueTask<ThreadTransferRecord?> GetAsync(TransferId transferId, CancellationToken ct);
    ValueTask<TransferPackageManifest?> GetManifestAsync(TransferId transferId, CancellationToken ct);

    /// <summary>Receipt lookup after an uncertain destination response, by the original transfer ID and package digest.</summary>
    ValueTask<ThreadTransferRecord?> LookupReceiptAsync(TransferId transferId, Sha256Digest packageDigest, CancellationToken ct);
}
