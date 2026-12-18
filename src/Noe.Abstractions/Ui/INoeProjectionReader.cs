using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Abstractions.Ui;

public interface INoeProjectionReader
{
    ValueTask<ShellProjection> GetShellAsync(WorkspaceId workspaceId, CancellationToken ct = default);
    ValueTask<SidebarProjection> GetSidebarAsync(WorkspaceId workspaceId, CancellationToken ct = default);
    ValueTask<ChatPageProjection?> GetChatPageAsync(ProjectId projectId, ThreadId threadId, long? beforeSeq = null, int limit = 100, CancellationToken ct = default);
    ValueTask<SandboxesPageProjection> GetSandboxesPageAsync(WorkspaceId workspaceId, CancellationToken ct = default);
    ValueTask<IReadOnlyList<RecoverabilityTileProjection>> GetRecoverabilityTilesAsync(WorkspaceId workspaceId, CancellationToken ct = default);
    ValueTask<EventsPageProjection> GetEventsPageAsync(WorkspaceId workspaceId, ProjectId? projectId = null, CancellationToken ct = default);
    ValueTask<SettingsPageProjection> GetSettingsPageAsync(WorkspaceId workspaceId, CancellationToken ct = default);
    ValueTask<AnalyticsPageProjection> GetAnalyticsPageAsync(WorkspaceId workspaceId, DateTimeOffset windowStart, DateTimeOffset windowEnd, CancellationToken ct = default);
    ValueTask<IReadOnlyList<AuditEntryProjection>> GetAuditEntriesAsync(WorkspaceId workspaceId, int limit = 100, CancellationToken ct = default);
    ValueTask<ShareSnapshotProjection?> GetShareSnapshotAsync(ShareSnapshotId snapshotId, CancellationToken ct = default);
    ValueTask<IReadOnlyList<CommandPaletteItem>> SearchCommandPaletteAsync(WorkspaceId workspaceId, string query, int limit = 20, CancellationToken ct = default);
    ValueTask<IReadOnlyList<PresenceMember>> GetPresenceAsync(WorkspaceId workspaceId, ProjectId? projectId = null, CancellationToken ct = default);
}
