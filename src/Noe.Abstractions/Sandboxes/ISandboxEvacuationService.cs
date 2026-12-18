using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Abstractions.Sandboxes;

/// <summary>
/// Generation-bound evacuation manifest builder, acknowledgement verifier, and deletion-receipt issuer (§10.6, S04b).
/// </summary>
public interface ISandboxEvacuationService
{
    ValueTask<NoeResult<EvacuationManifest>> BuildManifestAsync(SandboxId sandboxId, CancellationToken ct);
    ValueTask<NoeResult<EvacuationManifest>> RecordExclusionAsync(
        SandboxId sandboxId,
        JournalGeneration generation,
        EvacuationExclusion exclusion,
        CancellationToken ct);
    ValueTask<NoeResult<EvacuationAck>> VerifyEvacuationAsync(EvacuationManifest manifest, AuthorityTerm term, CancellationToken ct);
    ValueTask<NoeResult<DeletionReceipt>> IssueDeletionReceiptAsync(EvacuationManifest manifest, EvacuationAck ack, CancellationToken ct);
    ValueTask<DeletionReceipt?> GetDeletionReceiptAsync(DeletionReceiptId receiptId, CancellationToken ct);
    ValueTask<NoeResult<DeletionReceipt>> EvacuateAndDeleteAsync(SandboxId sandboxId, AuthorityTerm term, CancellationToken ct);
}
