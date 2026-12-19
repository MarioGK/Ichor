using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Web.Projections.Live;
using Noe.Web.Sse;
using Noe.Web.Streaming;

namespace Noe.Web.Endpoints;

public static partial class NoeAppEndpoints
{
    internal static ValueTask<ViewerContext?> WorkboardViewerAsync(HttpContext context) => ResolveViewerAsync(context);
}

public static class WorkboardEndpoints
{
    private sealed record TriageRequest(string PromptText);
    private sealed record HeartbeatRequest(string StatusLine);

    public static IEndpointRouteBuilder MapNoeWorkboardEndpoints(this IEndpointRouteBuilder app)
    {
        const string project = "/api/projects/{projectId}";
        const string item = "/api/work-items/{workItemId}";
        app.MapGet(project + "/workboard", (HttpContext http, ProjectId projectId) =>
            RunAsync(http, (service, viewer, ct) => service.GetWorkboardAsync(viewer, projectId, ct)));
        app.MapPost(project + "/repos", (HttpContext http, ProjectId projectId) =>
            RunAsync(http, async (service, viewer, ct) => await service.AttachRepositoryAsync(viewer, projectId,
                await BodyAsync<AttachProjectRepoRequest>(http, ct), ct)));
        app.MapDelete(project + "/repos/{repoId}", (HttpContext http, ProjectId projectId, string repoId) =>
            RunAsync(http, (service, viewer, ct) => service.RemoveRepositoryAsync(viewer, projectId, repoId, ct)));
        app.MapPost(project + "/work-items", (HttpContext http, ProjectId projectId) =>
            RunAsync(http, async (service, viewer, ct) => await service.CreateWorkItemAsync(viewer, projectId,
                await BodyAsync<CreateWorkItemRequest>(http, ct), ct)));
        app.MapPost(project + "/work-items/triage", (HttpContext http, ProjectId projectId) =>
            RunAsync(http, async (service, viewer, ct) => await service.TriageBrainDumpAsync(viewer, projectId,
                (await BodyAsync<TriageRequest>(http, ct)).PromptText, ct)));
        app.MapPatch(item, (HttpContext http, string workItemId) =>
            RunAsync(http, async (service, viewer, ct) => await service.UpdateWorkItemAsync(viewer, workItemId,
                await BodyAsync<UpdateWorkItemRequest>(http, ct), ct)));
        app.MapPost(item + "/spawn", (HttpContext http, string workItemId) =>
            RunAsync(http, (service, viewer, ct) => service.SpawnWorkerForWorkItemAsync(viewer, workItemId, ct)));
        app.MapPost(item + "/heartbeat", (HttpContext http, string workItemId) =>
            RunAsync(http, async (service, viewer, ct) =>
            {
                var heartbeat = await BodyAsync<HeartbeatRequest>(http, ct);
                if (service is not WorkboardOrchestrationService live)
                    throw new LiveCommandException("heartbeat_unavailable", 503);
                return await live.UpdateHeartbeatAsync(viewer, workItemId, heartbeat.StatusLine, ct);
            }));
        return app;
    }

    private static async Task<T> BodyAsync<T>(HttpContext http, CancellationToken ct) where T : class
    {
        if (!http.Request.HasJsonContentType()) throw new LiveCommandException("json_required", 415);
        return await http.Request.ReadFromJsonAsync<T>(NoeJsonConventions.Options, ct) ?? throw new JsonException();
    }

    private static async Task<IResult> RunAsync<T>(HttpContext http,
        Func<INoeWorkboardService, ViewerContext, CancellationToken, Task<T>> action)
    {
        if (http.RequestServices.GetRequiredService<NoeSseViewerResolver>().IsDemo(http)) return Results.Unauthorized();
        if (await NoeAppEndpoints.WorkboardViewerAsync(http) is not { } viewer) return Results.Empty;
        if (!HttpMethods.IsGet(http.Request.Method) &&
            (viewer.Role is not (WorkspaceRole.Owner or WorkspaceRole.Collaborator) ||
             !NoeCommandRequest.HasAntiForgeryHeader(http.Request)))
            return Results.Json(new { error = "forbidden" }, statusCode: 403);
        try
        {
            var result = await action(http.RequestServices.GetRequiredService<INoeWorkboardService>(), viewer, http.RequestAborted);
            return result is null or false ? Results.NotFound() : Results.Json(result, NoeJsonConventions.Options);
        }
        catch (KeyNotFoundException) { return Results.NotFound(); }
        catch (JsonException) { return Results.BadRequest(new { error = "invalid_json" }); }
        catch (LiveCommandException ex) { return Results.Json(new { error = ex.Message }, statusCode: ex.Status); }
        catch (InvalidOperationException ex) when (ex.Message == "revision_conflict")
        {
            return Results.Conflict(new { error = ex.Message });
        }
    }
}
