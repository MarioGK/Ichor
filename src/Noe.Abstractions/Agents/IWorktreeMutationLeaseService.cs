using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.Abstractions.Agents;

public interface IWorktreeMutationLeaseService
{
    Task<MutationLease?> GetActiveLeaseAsync(string worktreeId, CancellationToken ct);
    Task<NoeResult<MutationLease>> AcquireAsync(MutationLeaseRequest request, CancellationToken ct);
    Task<NoeResult<MutationLease>> TakeOverAsync(MutationLeaseRequest request, CancellationToken ct);
    Task<NoeResult<bool>> ValidateFenceTokenAsync(string worktreeId, long fenceToken, CancellationToken ct);
    Task<NoeResult<bool>> ReleaseAsync(LeaseId leaseId, long fenceToken, CancellationToken ct);
}
