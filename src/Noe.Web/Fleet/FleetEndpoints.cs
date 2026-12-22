using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Endpoints;
using Noe.Web.Projections.Live;

namespace Noe.Web.Fleet;

public static class FleetEndpoints
{
    public static IEndpointRouteBuilder MapNoeFleetEndpoints(this IEndpointRouteBuilder app)
    {
        FleetReporterEndpoint.Map(app);
        var fleet = app.MapGroup("/api/fleet");
        fleet.AddEndpointFilter(async (invocation, next) =>
        {
            var http = invocation.HttpContext;
            var guard = await NoeEndpointGuards.AuthorizeAsync(
                http,
                requireAuthenticatedSession: true,
                requireWriteRole: true,
                requireCsrfOnMutation: true,
                jsonErrorBody: false).ConfigureAwait(false);
            if (guard.Denied is not null)
                return guard.Denied;

            http.Items[typeof(FleetEndpoints)] = guard.Access!.WorkspaceId;
            try
            {
                return await next(invocation).ConfigureAwait(false);
            }
            catch (LiveCommandException ex) { return NoeEndpointGuards.JsonError(ex.Status, ex.Message); }
        });

        fleet.MapGet("/snapshot", (HttpContext http, FleetTelemetryService service, CancellationToken ct) =>
            service.GetSnapshotAsync(Workspace(http), ct));
        fleet.MapPost("/nodes/heartbeat", async (HttpContext http, FleetTelemetryService service, CancellationToken ct) =>
        {
            var (heartbeat, error) = await ReadBodyAsync<FleetNodeUtilizationDto>(http, ct).ConfigureAwait(false);
            if (error is not null)
                return error;
            await service.RecordNodeHeartbeatAsync(Workspace(http), heartbeat!, ct).ConfigureAwait(false);
            return Results.NoContent();
        });
        fleet.MapPost("/spend", async (HttpContext http, FleetTelemetryService service, CancellationToken ct) =>
        {
            var (entry, error) = await ReadBodyAsync<RecordExternalSpendRequest>(http, ct).ConfigureAwait(false);
            if (error is not null)
                return error;
            await service.RecordSpendAsync(Workspace(http), entry!, ct).ConfigureAwait(false);
            return Results.NoContent();
        });
        return app;
    }

    private static ValueTask<(T? Body, IResult? Error)> ReadBodyAsync<T>(HttpContext http, CancellationToken ct) where T : class
    {
        var jsonOptions = http.RequestServices.GetService<IOptions<Microsoft.AspNetCore.Http.Json.JsonOptions>>()?.Value.SerializerOptions
            ?? JsonSerializerOptions.Web;
        return NoeEndpointGuards.ReadJsonBodyAsync<T>(http, NoeEndpointGuards.SmallJsonBodyLimit, jsonOptions, ct);
    }

    private static WorkspaceId Workspace(HttpContext http) => (WorkspaceId)http.Items[typeof(FleetEndpoints)]!;
}
