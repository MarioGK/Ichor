using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Web.Pages.Host;
using Noe.Web.Projections.Live;
using Noe.Web.Streaming;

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
            var resolver = context.RequestServices.GetRequiredService<NoeSseViewerResolver>();
            var (access, denial) = await resolver.EvaluateAccessAsync(context, context.RequestAborted);
            if (access is not { Demo: false } || access.Actor.SessionId is null && context.User.Identity?.IsAuthenticated != true)
                return Results.StatusCode(denial switch
                {
                    NoeSseViewerResolver.AccessDenial.Forbidden => 403,
                    NoeSseViewerResolver.AccessDenial.Unavailable => 503,
                    _ => 401
                });
            context.Items[typeof(TeamSubscriptionEndpoints)] = context.RequestServices
                .GetRequiredService<NoeAppViewComposer>().CreateViewer(access, "oled");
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
        teams.MapDelete("/current/subscriptions/{subscriptionId}", async (HttpContext ctx, INoeTeamSubscriptionService service,
            string subscriptionId, CancellationToken ct) =>
            await service.DeleteSubscriptionAsync(Viewer(ctx), subscriptionId, ct) ? Results.NoContent() : Results.NotFound());
        teams.MapPut("/current/model-defaults", (HttpContext ctx, INoeTeamSubscriptionService service,
            UpdateTeamModelDefaultsRequest body, CancellationToken ct) => service.UpdateModelDefaultsAsync(Viewer(ctx), body, ct));
        return app;
    }

    private static ViewerContext Viewer(HttpContext context) => (ViewerContext)context.Items[typeof(TeamSubscriptionEndpoints)]!;
}
