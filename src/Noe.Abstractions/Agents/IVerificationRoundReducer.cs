using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.Abstractions.Agents;

/// <summary>
/// Trusted C# reducer joining immutable evidence into a VerificationRoundSnapshot and ProofOfWorkPacket.
/// </summary>
public interface IVerificationRoundReducer
{
    VerificationRoundSnapshot Reduce(VerificationRoundSnapshot current, EvidenceRecord evidence);
    VerificationRoundSnapshot ReduceExternalCheck(VerificationRoundSnapshot current, ExternalCheckRecord check);
    VerificationRoundSnapshot ApplyFindings(VerificationRoundSnapshot current, IReadOnlyList<ReviewFinding> findings);
    VerificationRoundSnapshot Invalidate(VerificationRoundSnapshot current, VerificationState newState, string reason, DateTimeOffset timestampUtc);
    NoeResult<ProofOfWorkPacket> BuildProofOfWork(
        VerificationRoundSnapshot snapshot,
        PowId powId,
        WorkItemId workItemId,
        Sha256Digest treeDigest,
        IReadOnlyList<EvidenceCheckResult> checkResults,
        IReadOnlyList<ProofOfWorkClaim> claims,
        DateTimeOffset generatedAtUtc);
}
