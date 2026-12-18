using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.Abstractions.Agents;

public interface IMergeExecutor
{
    Task<NoeResult<MergeOutcome>> ExecuteMergeAsync(MergeRequest request, CancellationToken ct);
    Task<NoeResult<CleanupOutcome>> CleanupAfterMergeAsync(
        ProjectId projectId,
        string repositoryId,
        int prNumber,
        GitRevision verifiedTipSha,
        string baseBranch,
        CancellationToken ct);
}
