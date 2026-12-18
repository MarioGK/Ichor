using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.Abstractions.Agents;

public interface ITaskFolderService
{
    Task<TaskFolderDescriptor?> GetFolderAsync(WorkItemId workItemId, CancellationToken ct);
    Task<NoeResult<TaskFolderDescriptor>> CreateFolderAsync(TaskFolderDescriptor descriptor, CancellationToken ct);
    Task<NoeResult<TaskFolderDescriptor>> UpdateRepositoryStateAsync(
        WorkItemId workItemId,
        ProjectId projectId,
        TaskFolderRepoEntry entry,
        CancellationToken ct);

    Task<NoeResult<bool>> ReleaseFolderAsync(WorkItemId workItemId, CancellationToken ct);
}
