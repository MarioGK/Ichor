using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.Abstractions.Agents;

public interface IStackedPrService
{
    Task<PrStackDescriptor?> GetStackAsync(WorkItemId workItemId, CancellationToken ct);
    Task<NoeResult<PrStackDescriptor>> RegisterStackAsync(PrStackDescriptor stack, CancellationToken ct);
    Task<NoeResult<PrStackDescriptor>> AdvanceAfterMergeAsync(
        WorkItemId workItemId,
        int mergedPrNumber,
        GitRevision mergeCommitSha,
        CancellationToken ct);
}
