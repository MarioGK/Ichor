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

namespace Noe.Web.Endpoints;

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
            RunWithBodyAsync<AttachProjectRepoRequest, ProjectRepoSummary>(http, (service, viewer, body, ct) =>
                service.AttachRepositoryAsync(viewer, projectId, body, ct)));
        app.MapDelete(project + "/repos/{repoId}", (HttpContext http, ProjectId projectId, string repoId) =>
            RunAsync(http, (service, viewer, ct) => service.RemoveRepositoryAsync(viewer, projectId, repoId, ct)));
        app.MapPost(project + "/work-items", (HttpContext http, ProjectId projectId) =>
            RunWithBodyAsync<CreateWorkItemRequest, WorkItemSummary>(http, (service, viewer, body, ct) =>
                service.CreateWorkItemAsync(viewer, projectId, body, ct)));
        app.MapPost(project + "/work-items/triage", (HttpContext http, ProjectId projectId) =>
            RunWithBodyAsync<TriageRequest, IReadOnlyList<WorkItemSummary>>(http, (service, viewer, body, ct) =>
                service.TriageBrainDumpAsync(viewer, projectId, body.PromptText, ct)));
        app.MapPatch(item, (HttpContext http, string workItemId) =>
            RunWithBodyAsync<UpdateWorkItemRequest, WorkItemSummary?>(http, (service, viewer, body, ct) =>
                service.UpdateWorkItemAsync(viewer, workItemId, body, ct)));
        app.MapPost(item + "/spawn", (HttpContext http, string workItemId) =>
            RunAsync(http, (service, viewer, ct) => service.SpawnWorkerForWorkItemAsync(viewer, workItemId, ct)));
        app.MapPost(item + "/heartbeat", (HttpContext http, string workItemId) =>
            RunWithBodyAsync<HeartbeatRequest, WorkItemSummary?>(http, async (service, viewer, body, ct) =>
            {
                if (service is not WorkboardOrchestrationService live)
                    throw new LiveCommandException("heartbeat_unavailable", 503);
                return await live.UpdateHeartbeatAsync(viewer, workItemId, body.StatusLine, ct).ConfigureAwait(false);
            }));
        return app;
    }

    private static async Task<IResult> RunWithBodyAsync<TBody, TResult>(HttpContext http,
        Func<INoeWorkboardService, ViewerContext, TBody, CancellationToken, Task<TResult>> action) where TBody : class
    {
        var guard = await NoeEndpointGuards.AuthorizeAsync(http, requireWriteRole: true, requireCsrfOnMutation: true).ConfigureAwait(false);
        if (guard.Denied is not null)
            return guard.Denied;

        CancellationToken ct = http.RequestAborted;
        var (body, bodyError) = await NoeEndpointGuards.ReadJsonBodyAsync<TBody>(
            http, NoeEndpointGuards.DefaultJsonBodyLimit, NoeJsonConventions.Options, ct).ConfigureAwait(false);
        if (bodyError is not null)
            return bodyError;

        return await ExecuteAsync(http, guard.Access!.Viewer, (service, viewer, token) => action(service, viewer, body!, token)).ConfigureAwait(false);
    }

    private static async Task<IResult> RunAsync<T>(HttpContext http,
        Func<INoeWorkboardService, ViewerContext, CancellationToken, Task<T>> action)
    {
        var guard = await NoeEndpointGuards.AuthorizeAsync(http, requireWriteRole: true, requireCsrfOnMutation: true).ConfigureAwait(false);
        if (guard.Denied is not null)
            return guard.Denied;

        return await ExecuteAsync(http, guard.Access!.Viewer, action).ConfigureAwait(false);
    }

    private static async Task<IResult> ExecuteAsync<T>(HttpContext http, ViewerContext viewer,
        Func<INoeWorkboardService, ViewerContext, CancellationToken, Task<T>> action)
    {
        try
        {
            var result = await action(http.RequestServices.GetRequiredService<INoeWorkboardService>(), viewer, http.RequestAborted).ConfigureAwait(false);
            return result is null or false ? Results.NotFound() : Results.Json(result, NoeJsonConventions.Options);
        }
        catch (KeyNotFoundException) { return Results.NotFound(); }
        catch (JsonException) { return NoeEndpointGuards.JsonError(StatusCodes.Status400BadRequest, "invalid_json"); }
        catch (LiveCommandException ex) { return NoeEndpointGuards.JsonError(ex.Status, ex.Message); }
        catch (InvalidOperationException ex) when (ex.Message == "revision_conflict")
        {
            return NoeEndpointGuards.JsonError(StatusCodes.Status409Conflict, ex.Message);
        }
    }
}
