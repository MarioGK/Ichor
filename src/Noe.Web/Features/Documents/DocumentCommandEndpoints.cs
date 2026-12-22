using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Web.Endpoints;

public static partial class NoeAppEndpoints
{
    private static void MapDocumentCommands(IEndpointRouteBuilder endpoints)
    {
        Command(endpoints, "/cmd/drive/{slug}/save", DriveSaveAsync,
            endpoints.ServiceProvider.GetService<LiveWorkspaceMutator>() is null ? WorkspaceRole.Owner : WorkspaceRole.Collaborator);
    }

    private static void MapLiveDocumentCommands(IEndpointRouteBuilder endpoints)
    {
        const WorkspaceRole write = WorkspaceRole.Collaborator;
        Command(endpoints, "/cmd/drive/{slug}/create", c => DocumentAsync(c, "create"));
        Command(endpoints, "/cmd/drive/{slug}/proposals", c => DocumentAsync(c, "propose"), write);
        foreach (string action in (string[])["approve", "reject"])
            Command(endpoints, "/cmd/drive/{slug}/proposals/{proposalId}/" + action, c => DocumentAsync(c, action));
        Command(endpoints, "/cmd/library/{slug}/create", c => DocumentAsync(c, "page"), write);
        Command(endpoints, "/cmd/library/{slug}/save", c => DocumentAsync(c, "update"), write);
        foreach (string action in (string[])["update", "pin", "share"])
            Command(endpoints, "/cmd/library/{slug}/{pageId}/" + action, c => DocumentAsync(c, action), write);
    }

    private static async ValueTask<CommandReply> DriveSaveAsync(CommandContext c)
    {
        if (c.Live is not null) return await DocumentAsync(c, "save").ConfigureAwait(false);
        if (!c.IsDemo)
            return CommandReply.Unavailable;
        var sidebar = await c.Reader.GetSidebarAsync(c.WorkspaceId, c.Ct).ConfigureAwait(false);
        if (sidebar.Projects.FirstOrDefault(p => string.Equals(p.Slug, c.Route("slug"), StringComparison.OrdinalIgnoreCase)) is not { } project)
            return CommandReply.NotFound;

        string? path = Truncate(c.Input.Get("path") ?? c.Input.Get("docId"), 512);
        string json = Json(w =>
        {
            w.WriteString("projectSlug", project.Slug);
            if (path is not null)
                w.WriteString("path", path);
        });
        return await c.PublishCommittedAsync(CommandReply.Accepted(),
            async ct => await c.PublishAsync("drive.saved", json, ct, project.ProjectId).ConfigureAwait(false)).ConfigureAwait(false);
    }

    private static async ValueTask<CommandReply> DocumentAsync(CommandContext c, string action)
    {
        if (await LiveProjectAsync(c).ConfigureAwait(false) is not { } project) return CommandReply.NotFound;
        if (action == "share")
        {
            using (var db = c.Store.OpenRead())
            {
                if (db.Text("SELECT page_id FROM app_library_pages WHERE project_id=$0 AND page_id=$1", project.ProjectId.Value, c.Route("pageId")) is null)
                    return CommandReply.NotFound;
            }
            if (c.Services.GetService<IShareSnapshotService>() is not { } shares) return CommandReply.Unavailable;
            var expiry = c.Services.GetRequiredService<TimeProvider>().GetUtcNow().AddDays(7);
            var request = new ShareSnapshotRequest(c.WorkspaceId, ShareSnapshotKind.Page, c.Route("pageId")!, expiry);
            var frozen = await shares.FreezeAsync(c.Actor, request, c.Ct).ConfigureAwait(false);
            if (!frozen.IsSuccess) return ServiceFailure(frozen.Error);
            var token = await shares.CreateTokenAsync(c.Actor, frozen.Value.SnapshotId, expiry, c.Ct).ConfigureAwait(false);
            if (!token.IsSuccess) return ServiceFailure(token.Error);
            c.Live!.Set(c.Viewer, "share." + frozen.Value.SnapshotId.Value, project.BotThreadId.Value);
            return c.Commit(new(201, Json(w =>
            {
                w.WriteString("snapshotId", frozen.Value.SnapshotId.Value);
                w.WriteString("url", "/s/" + Uri.EscapeDataString(token.Value));
            })));
        }
        bool page = action is "page" or "update" or "pin";
        if (action == "save" && c.Viewer.Role != WorkspaceRole.Owner)
        {
            using var db = c.Store.OpenRead();
            if (db.Setting(c.WorkspaceId, "driveApproval") != "false") action = "propose";
        }
        var result = c.Live!.Document(c.Viewer, project.ProjectId, action, c.Route("proposalId") ?? c.Route("pageId") ??
            c.Input.Get(page ? "pageId" : "docId"), c.Input.Get(page ? "slug" : "path"), c.Input.Get("title"),
            c.Input.Get("content") ?? c.Input.Get("markdown"), c.Input.Get("expectedVersion") ?? c.Input.Get("version"), c.Input.GetBool("pinned"));
        string json = Json(w =>
        {
            w.WriteBoolean("ok", true);
            w.WriteString(page ? "pageId" : action == "propose" ? "proposalId" : "docId", result.Id);
            w.WriteString("path", result.Path);
            w.WriteNumber("version", result.Version);
            if (page) w.WriteBoolean("pinned", result.Pinned);
        });
        return await c.PublishCommittedAsync(CommandReply.Accepted(bodyJson: json),
            async ct => await c.PublishAsync(page ? "library.updated" : "drive.updated", json, ct, project.ProjectId).ConfigureAwait(false)).ConfigureAwait(false);
    }
}
