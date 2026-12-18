using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.Abstractions.Agents;

public interface ICheckpointService
{
    Task<NoeResult<CheckpointRecord>> CreateAsync(
        ThreadId threadId,
        string worktreeId,
        int ordinal,
        OwnerEpoch ownerEpoch,
        bool isPreRollback,
        CancellationToken ct);

    Task<IReadOnlyList<CheckpointRecord>> ListAsync(ThreadId threadId, CancellationToken ct);
    Task<CheckpointRecord?> GetAsync(ThreadId threadId, int ordinal, CancellationToken ct);
    Task<NoeResult<RollbackOutcome>> RollbackAsync(RollbackRequest request, CancellationToken ct);
}
