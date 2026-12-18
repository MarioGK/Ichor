using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.Abstractions.Agents;

public interface IProjectBotService
{
    Task<NoeResult<ProjectBotDescriptor>> EnsureBotAsync(
        ProjectId projectId,
        WorkspaceId workspaceId,
        string repositoryId,
        string defaultBranch,
        string accentToken,
        CancellationToken ct);

    Task<ProjectBotDescriptor?> GetBotAsync(ProjectId projectId, CancellationToken ct);
    Task<ProjectBotDescriptor?> GetBotByThreadIdAsync(ThreadId botId, CancellationToken ct);
    Task<IReadOnlyList<ProjectBotDescriptor>> ListBotsAsync(WorkspaceId workspaceId, CancellationToken ct);
}
