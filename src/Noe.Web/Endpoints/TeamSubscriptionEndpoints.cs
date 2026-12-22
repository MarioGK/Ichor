using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Web.Projections.Live;
using Noe.Web.Realtime;

namespace Noe.Web.Endpoints;

public static class TeamSubscriptionEndpoints
{
    public static IEndpointRouteBuilder MapNoeTeamSubscriptionEndpoints(this IEndpointRouteBuilder app)
    {
        var teams = app.MapGroup("/api/teams");
        teams.AddEndpointFilter(async (invocation, next) =>
        {
            var context = invocation.HttpContext;
            context.Response.Headers.CacheControl = "no-store";
            if (context.RequestServices.GetService<NoeCircuitContext>() is null)
                return Results.StatusCode(503);
            var access = await NoeAppEndpoints.ResolveAccessAsync(context);
            if (access is null)
                return Results.Empty;
            if (access.Demo || (access.Actor.SessionId is null && context.User.Identity?.IsAuthenticated != true))
                return Results.StatusCode(401);
            context.Items[typeof(TeamSubscriptionEndpoints)] = access.Viewer;
            try { return await next(invocation); }
            catch (UnauthorizedAccessException) { return Results.StatusCode(403); }
            catch (LiveCommandException ex) { return Results.Json(new { error = ex.Message }, statusCode: ex.Status); }
        });

        teams.MapGet("", (HttpContext ctx, INoeTeamSubscriptionService service, CancellationToken ct) =>
            service.ListMyTeamsAsync(Viewer(ctx), ct));
        teams.MapPost("", (HttpContext ctx, INoeTeamSubscriptionService service, CreateTeamRequest body, CancellationToken ct) =>
            service.CreateTeamAsync(Viewer(ctx), body, ct));
        teams.MapGet("/current/catalog", (HttpContext ctx, INoeTeamSubscriptionService service, CancellationToken ct) =>
            service.GetTeamCatalogAsync(Viewer(ctx), ct));
        teams.MapPost("/current/subscriptions", (HttpContext ctx, INoeTeamSubscriptionService service,
            UpsertTeamSubscriptionRequest body, CancellationToken ct) => service.UpsertSubscriptionAsync(Viewer(ctx), body, ct: ct));
        teams.MapPut("/current/subscriptions/{subscriptionId}", (HttpContext ctx, INoeTeamSubscriptionService service,
            string subscriptionId, UpsertTeamSubscriptionRequest body, CancellationToken ct) =>
            service.UpsertSubscriptionAsync(Viewer(ctx), body, subscriptionId, ct));
        teams.MapPut("/current/subscriptions/{subscriptionId}/hidden-models", (HttpContext ctx, INoeTeamSubscriptionService service,
            string subscriptionId, SetModelsHiddenRequest body, CancellationToken ct) =>
            service.SetModelsHiddenAsync(Viewer(ctx), subscriptionId, body, ct));
        teams.MapDelete("/current/subscriptions/{subscriptionId}", async (HttpContext ctx, INoeTeamSubscriptionService service,
            string subscriptionId, CancellationToken ct) =>
            await service.DeleteSubscriptionAsync(Viewer(ctx), subscriptionId, ct) ? Results.NoContent() : Results.NotFound());
        teams.MapPut("/current/model-defaults", (HttpContext ctx, INoeTeamSubscriptionService service,
            UpdateTeamModelDefaultsRequest body, CancellationToken ct) => service.UpdateModelDefaultsAsync(Viewer(ctx), body, ct));
        teams.MapGet("/current/load-balancer", (HttpContext ctx) =>
            ctx.RequestServices.GetService<IAccountPoolStatusProvider>()?.GetStatus(Viewer(ctx).WorkspaceId)
                ?? Array.Empty<TeamAccountHealthDto>());
        return app;
    }

    private static ViewerContext Viewer(HttpContext context) => (ViewerContext)context.Items[typeof(TeamSubscriptionEndpoints)]!;
}
