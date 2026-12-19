using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Abstractions.Ui;

/// <summary>Reads and expands the Bot -> Agents -> Child Threads hierarchy for a project.</summary>
public interface INoeProjectThreadTreeService
{
    Task<ProjectThreadTreeProjection?> GetTreeAsync(ViewerContext viewer, ProjectId projectId, CancellationToken ct = default);
    Task<ProjectThreadTreeNode?> SpawnChildThreadAsync(ViewerContext viewer, ProjectId projectId, SpawnProjectThreadRequest request, CancellationToken ct = default);
}
