using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections.Live;
using Noe.Web.Sse;
using Noe.Web.Streaming;

namespace Noe.Web.Fleet;

public static class FleetEndpoints
{
    public static IEndpointRouteBuilder MapNoeFleetEndpoints(this IEndpointRouteBuilder app)
    {
        var fleet = app.MapGroup("/api/fleet");
        fleet.AddEndpointFilter(async (invocation, next) =>
        {
            var http = invocation.HttpContext;
            http.Response.Headers.CacheControl = "no-store";
            var resolver = http.RequestServices.GetRequiredService<NoeSseViewerResolver>();
            var (access, denial) = await resolver.EvaluateAccessAsync(http, http.RequestAborted);
            if (access is not { Demo: false } || access.Actor.SessionId is null && http.User.Identity?.IsAuthenticated != true)
                return Results.StatusCode(denial switch
                {
                    NoeSseViewerResolver.AccessDenial.Forbidden => 403,
                    NoeSseViewerResolver.AccessDenial.Unavailable => 503,
                    _ => 401
                });
            if (!HttpMethods.IsGet(http.Request.Method) &&
                (access.Actor.WorkspaceRole is not (WorkspaceRole.Owner or WorkspaceRole.Collaborator) ||
                 !NoeCommandRequest.HasAntiForgeryHeader(http.Request)))
                return Results.StatusCode(403);

            http.Items[typeof(FleetEndpoints)] = access.WorkspaceId;
            try { return await next(invocation); }
            catch (LiveCommandException ex) { return Results.Json(new { error = ex.Message }, statusCode: ex.Status); }
        });

        fleet.MapGet("/snapshot", (HttpContext http, FleetTelemetryService service, CancellationToken ct) =>
            service.GetSnapshotAsync(Workspace(http), ct));
        fleet.MapPost("/nodes/heartbeat", async (HttpContext http, FleetTelemetryService service,
            FleetNodeUtilizationDto heartbeat, CancellationToken ct) =>
        {
            await service.RecordNodeHeartbeatAsync(Workspace(http), heartbeat, ct);
            return Results.NoContent();
        });
        fleet.MapPost("/spend", async (HttpContext http, FleetTelemetryService service,
            RecordExternalSpendRequest entry, CancellationToken ct) =>
        {
            await service.RecordSpendAsync(Workspace(http), entry, ct);
            return Results.NoContent();
        });
        return app;
    }

    private static WorkspaceId Workspace(HttpContext http) => (WorkspaceId)http.Items[typeof(FleetEndpoints)]!;
}
