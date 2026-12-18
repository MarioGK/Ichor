using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.Abstractions.Agents;

/// <summary>
/// Version-CAS Drive store with retained revisions, conflict copies, nested AGENTS.md loading,
/// and owner-gated learning proposals.
/// </summary>
public interface IDriveStore
{
    Task<DriveDocument?> ReadAsync(ProjectId projectId, string path, UserId? viewerUserId, CancellationToken ct);
    Task<IReadOnlyList<DriveDocument>> ListAsync(ProjectId projectId, string? pathPrefix, UserId? viewerUserId, CancellationToken ct);
    Task<NoeResult<DriveWriteOutcome>> WriteAsync(DriveWriteRequest request, CancellationToken ct);
    Task<IReadOnlyList<DriveDocument>> GetRevisionsAsync(ProjectId projectId, string path, UserId? viewerUserId, CancellationToken ct);
    Task<IReadOnlyList<NestedAgentsDocument>> LoadNestedAgentsAsync(ProjectId projectId, string touchedFilePath, CancellationToken ct);
    Task<NoeResult<DriveLearningProposal>> ProposeLearningAsync(DriveLearningProposal proposal, CancellationToken ct);
    Task<NoeResult<DriveWriteOutcome>> DecideLearningProposalAsync(RequestId proposalId, bool approved, UserId approverUserId, CancellationToken ct);
}
