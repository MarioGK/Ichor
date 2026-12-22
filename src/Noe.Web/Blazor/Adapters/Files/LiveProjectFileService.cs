using System.Runtime.CompilerServices;
using Microsoft.Extensions.Caching.Memory;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor.State;
using Noe.Web.Features.Projects;
using Noe.Web.Projections.Live;

namespace Noe.Web.Blazor.Adapters;

/// <summary>
/// The files a person sees in a project: its repositories, which are on a server, and the Drive documents and the bot's own
/// notes, which are data of this host.
/// </summary>
public sealed class LiveProjectFileService(SqliteLiveWorkspaceStore store, IProjectServer server, LiveWorkspaceMutator mutator) : INoeProjectFileService
{
    public const string BotFilesAlias = "@bot";

    // Attached to the singleton store: this service is scoped, and every page load is a new scope.
    private static readonly ConditionalWeakTable<SqliteLiveWorkspaceStore, MemoryCache> IconCaches = new();
    private MemoryCache ProjectIcons => IconCaches.GetValue(store, static _ => new(new MemoryCacheOptions { SizeLimit = 128 }));

    public async Task<NoeProjectFiles> ListFilesAsync(ViewerContext viewer, ProjectId projectId, CancellationToken ct = default)
    {
        var files = new List<string>();
        string? problem = null;
        try
        {
            if (server.HasFiles(viewer.WorkspaceId, projectId))
                files.AddRange(await server.CallAsync<List<string>>(viewer.WorkspaceId, projectId, new(ProjectOperation.ListFiles), ct) ?? []);
        }
        catch (ProjectUnavailableException ex) { problem = ex.Message; }

        try
        {
            if (BotFiles(viewer, projectId) is { } bot) files.AddRange(await Task.Run(() => bot.ListFiles(ct), ct));
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            // Bot storage may be unavailable while repository and Drive files are still readable.
        }
        using var db = store.Open();
        files.AddRange(db.Query("""
            SELECT path FROM app_drive_docs WHERE workspace_id=$0 AND project_id=$1 ORDER BY path LIMIT $2
            """, r => r.GetString(0), viewer.WorkspaceId.Value, projectId.Value, ProjectWork.MaxFiles).Where(ValidDrivePath).Select(path => $"drive/{path}"));
        files.Sort(StringComparer.Ordinal);
        return new(files, problem);
    }

    public async Task<string?> ReadFileAsync(ViewerContext viewer, ProjectId projectId, string path, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (!ProjectWork.TrySplit(path, out var alias, out var relative)) return null;
        if (alias == BotFilesAlias) return BotFiles(viewer, projectId) is { } bot ? await bot.ReadFileAsync(path, ct) : null;
        if (alias != "drive") return await server.CallAsync<string>(viewer.WorkspaceId, projectId, new(ProjectOperation.ReadFile, path), ct);
        if (!ValidDrivePath(relative)) return null;
        using var db = store.Open();
        return db.Text("""
            SELECT content FROM app_drive_docs WHERE workspace_id=$0 AND project_id=$1 AND path=$2
                AND length(CAST(content AS BLOB)) <= $3
            """, viewer.WorkspaceId.Value, projectId.Value, relative, ProjectWork.MaxBytes);
    }

    public async Task<bool> WriteFileAsync(ViewerContext viewer, ProjectId projectId, string path, string content,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (viewer.Role == WorkspaceRole.Viewer || !ProjectWork.TrySplit(path, out var alias, out var relative)
            || alias == BotFilesAlias || !ProjectWork.IsStorable(content)) return false;
        if (alias != "drive")
            return await server.CallAsync<bool>(viewer.WorkspaceId, projectId, new(ProjectOperation.WriteFile, path, content), ct);
        if (!ValidDrivePath(relative)) return false;
        try
        {
            // Document looks up globally unique project IDs. Verify workspace ownership before the upsert.
            if (!Exists(viewer, projectId)) return false;
            mutator.Document(viewer, projectId, "save", null, relative, null, content, null, null);
            return true;
        }
        catch (LiveCommandException) { return false; }
    }

    public async Task<IReadOnlyList<ProjectContentMatch>> SearchContentsAsync(ViewerContext viewer, ProjectId projectId,
        string query, CancellationToken ct)
    {
        query = query.Trim();
        if (query.Length is < 1 or > 120 || query.Any(char.IsControl)) return [];
        List<ProjectContentMatch> matches = [];
        if (BotFiles(viewer, projectId) is { } bot) matches.AddRange(await Task.Run(() => bot.SearchAsync(query, ct), ct));
        if (server.HasFiles(viewer.WorkspaceId, projectId))
            matches.AddRange(await server.CallAsync<List<ProjectContentMatch>>(viewer.WorkspaceId, projectId,
                new(ProjectOperation.Search, Text: query), ct) ?? []);
        return matches.Take(ProjectWork.MaxMatches).ToArray();
    }

    public async Task<string?> ReadProjectIconAsync(ViewerContext viewer, ProjectId project, CancellationToken ct = default)
    {
        var key = (viewer.WorkspaceId, project);
        if (ProjectIcons.TryGetValue(key, out string? cached)) return cached;
        string? icon = null;
        try
        {
            if (server.HasFiles(viewer.WorkspaceId, project))
                icon = await server.CallAsync<string>(viewer.WorkspaceId, project, new(ProjectOperation.Icon), ct);
        }
        catch (ProjectUnavailableException) { }
        return ProjectIcons.Set(key, icon, new MemoryCacheEntryOptions
            { Size = 1, AbsoluteExpirationRelativeToNow = TimeSpan.FromMinutes(icon is null ? 1 : 10) });
    }

    private bool Exists(ViewerContext viewer, ProjectId project)
    {
        using var db = store.Open();
        return db.Text("SELECT project_id FROM app_projects WHERE workspace_id=$0 AND project_id=$1", viewer.WorkspaceId.Value, project.Value) is not null;
    }

    private ProjectWork? BotFiles(ViewerContext viewer, ProjectId projectId) => Exists(viewer, projectId)
        ? new([new(BotFilesAlias, BotFilePaths.Resolve(store.DataDirectory, viewer.WorkspaceId, projectId))]) : null;

    private static bool ValidDrivePath(string path) => path.Length <= 512 && path == path.Trim() && ProjectWork.ValidPath(path);
}
