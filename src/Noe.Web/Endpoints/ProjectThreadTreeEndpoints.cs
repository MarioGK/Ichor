using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Web.Projections.Live;

namespace Noe.Web.Endpoints;

/// <summary>
/// HTTP endpoints for the Bot → Agents → Child Threads hierarchy:
/// <c>GET /api/projects/{slug}/threads/tree</c> and <c>POST /api/projects/{slug}/threads/spawn</c>.
/// </summary>
public static class ProjectThreadTreeEndpoints
{
    private const long MaxSpawnBodyBytes = 64 * 1024;

    public static IEndpointRouteBuilder MapNoeProjectThreadTreeEndpoints(this IEndpointRouteBuilder app)
    {
        ArgumentNullException.ThrowIfNull(app);

        app.MapGet("/api/projects/{slug}/threads/tree", GetTreeAsync)
            .WithDisplayName("Noe project thread tree");
        app.MapPost("/api/projects/{slug}/threads/spawn", SpawnThreadAsync)
            .WithDisplayName("Noe spawn project child thread");

        return app;
    }

    private static async Task<IResult> GetTreeAsync(HttpContext http, string slug)
    {
        if (await NoeAppEndpoints.ResolveAccessAsync(http).ConfigureAwait(false) is not { } access)
            return Results.Empty;
        if (access.Demo)
            return Results.Unauthorized();

        CancellationToken ct = http.RequestAborted;
        if (http.RequestServices.GetService<INoeProjectThreadTreeService>() is not { } service)
            return Error(StatusCodes.Status503ServiceUnavailable, "unavailable");

        if (await ResolveProjectIdAsync(http.RequestServices, access.Viewer.WorkspaceId, slug, ct).ConfigureAwait(false) is not { } projectId)
            return Error(StatusCodes.Status404NotFound, "project_not_found");

        try
        {
            var tree = await service.GetTreeAsync(access.Viewer, projectId, ct).ConfigureAwait(false);
            return tree is null
                ? Error(StatusCodes.Status404NotFound, "project_not_found")
                : Results.Json(tree, NoeJsonConventions.Options);
        }
        catch (LiveCommandException ex)
        {
            return Error(ex.Status, ex.Message);
        }
    }

    private static async Task<IResult> SpawnThreadAsync(HttpContext http, string slug)
    {
        if (await NoeAppEndpoints.ResolveAccessAsync(http).ConfigureAwait(false) is not { } access)
            return Results.Empty;
        if (access.Demo)
            return Results.Unauthorized();

        var viewer = access.Viewer;
        if (viewer.Role is not (WorkspaceRole.Owner or WorkspaceRole.Collaborator)
            || !NoeAppEndpoints.HasAntiForgeryHeader(http.Request))
            return Error(StatusCodes.Status403Forbidden, "forbidden");

        if (http.Request.ContentLength > MaxSpawnBodyBytes)
            return Error(StatusCodes.Status413PayloadTooLarge, "body_too_large");
        if (http.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } limit)
            limit.MaxRequestBodySize = MaxSpawnBodyBytes;
        if (!http.Request.HasJsonContentType())
            return Error(StatusCodes.Status415UnsupportedMediaType, "json_required");

        CancellationToken ct = http.RequestAborted;
        SpawnProjectThreadRequest? body;
        try
        {
            body = await http.Request.ReadFromJsonAsync<SpawnProjectThreadRequest>(NoeJsonConventions.Options, ct).ConfigureAwait(false);
        }
        catch (JsonException)
        {
            return Error(StatusCodes.Status400BadRequest, "invalid_json");
        }
        catch (BadHttpRequestException ex) when (ex.StatusCode == StatusCodes.Status413PayloadTooLarge)
        {
            return Error(StatusCodes.Status413PayloadTooLarge, "body_too_large");
        }

        if (body is null)
            return Error(StatusCodes.Status400BadRequest, "invalid_json");

        if (http.RequestServices.GetService<INoeProjectThreadTreeService>() is not { } service)
            return Error(StatusCodes.Status503ServiceUnavailable, "unavailable");

        if (await ResolveProjectIdAsync(http.RequestServices, viewer.WorkspaceId, slug, ct).ConfigureAwait(false) is not { } projectId)
            return Error(StatusCodes.Status404NotFound, "project_not_found");

        try
        {
            var created = await service.SpawnChildThreadAsync(viewer, projectId, body, ct).ConfigureAwait(false);
            if (created is null)
                return Error(StatusCodes.Status404NotFound, "project_not_found");

            http.Response.Headers.Location = $"/p/{Uri.EscapeDataString(slug)}/t/{Uri.EscapeDataString(created.ThreadId.Value)}";
            return Results.Json(created, NoeJsonConventions.Options, statusCode: StatusCodes.Status201Created);
        }
        catch (LiveCommandException ex)
        {
            return Error(ex.Status, ex.Message);
        }
    }

    private static async Task<ProjectId?> ResolveProjectIdAsync(
        IServiceProvider services,
        WorkspaceId workspaceId,
        string slug,
        CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(slug))
            return null;

        if (services.GetService<SqliteLiveWorkspaceStore>() is { } store)
            return LiveProjectThreadTreeService.ResolveProjectIdBySlug(store, workspaceId, slug);

        if (services.GetService<INoeProjectionReader>() is { } reader)
        {
            var sidebar = await reader.GetSidebarAsync(workspaceId, ct).ConfigureAwait(false);
            var match = sidebar.Projects.FirstOrDefault(p => string.Equals(p.Slug, slug.Trim(), StringComparison.OrdinalIgnoreCase));
            return match?.ProjectId;
        }

        return null;
    }

    private static IResult Error(int statusCode, string code) =>
        Results.Json(new { error = code }, NoeJsonConventions.Options, statusCode: statusCode);
}
