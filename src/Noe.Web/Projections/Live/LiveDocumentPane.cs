using Microsoft.AspNetCore.Components;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Pages.Host;
using Noe.Web.Pages.Pane;

namespace Noe.Web.Projections.Live;

public sealed partial class SqliteNoeProjectionReader
{
    internal async ValueTask<RenderFragment?> DocumentPaneAsync(ViewerContext viewer, string slug, string? selected, string tab,
        bool open, CancellationToken ct)
    {
        var projects = (await GetSidebarAsync(viewer.WorkspaceId, ct)).Projects;
        var project = projects.FirstOrDefault(p => p.Slug.Equals(slug, StringComparison.OrdinalIgnoreCase));
        if (project is null) return null;
        var thread = project.BotThreadId;
        if (selected is not null && !ThreadId.TryParse(selected, out thread)) return null;
        var chat = await GetChatPageAsync(project.ProjectId, thread, null, 1, ct);
        if (chat is null) return null;
        using var db = store.Open();
        var proposals = db.Query("""
            SELECT p.id,p.path,p.expected_version,p.content,a.actor_id,a.actor_name,a.created_at_ms
            FROM app_drive_proposals p JOIN app_audit_log a ON a.target=p.id AND a.action='proposal.created'
            WHERE p.project_id=$0 AND p.status='pending' AND a.workspace_id=$1
            """, r => new PaneDriveProposalView(new(r.GetString(0), project.ProjectId, r.GetString(1), r.GetInt64(2), r.GetString(3),
                new UserId(r.GetString(4)), null, LearningProposalState.Open), r.GetString(5), r.Date(6)), project.ProjectId.Value, viewer.WorkspaceId.Value);
        var pinned = db.Query("SELECT page_id FROM app_library_pages WHERE project_id=$0 AND pinned=1",
            r => r.GetString(0), project.ProjectId.Value).ToHashSet();
        var detail = GetSidePaneDetail(thread);
        var pages = detail.LibraryPages.Select(p => new PaneLibraryItem(p.PageId, p.Title, p.AuthorLabel, p.UpdatedAt, p.Summary,
            pinned.Contains(p.PageId))).ToArray();
        return NoeFragments.Component<SidePaneContainer>(("ProjectSlug", project.Slug), ("ThreadId", thread), ("ActiveTab", tab),
            ("Open", true), ("Projection", chat.SidePane), ("Detail", detail), ("ViewerRole", viewer.Role), ("IsOwner", viewer.Role == WorkspaceRole.Owner),
            ("LearningProposals", proposals), ("LibraryPages", pages), ("data-init", open ? "el.matches(':popover-open') || el.showPopover()" : null));
    }
}
