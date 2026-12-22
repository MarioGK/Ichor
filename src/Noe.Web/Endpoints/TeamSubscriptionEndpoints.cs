using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Web.Projections.Live;

namespace Noe.Web.Endpoints;

public static class TeamSubscriptionEndpoints
{
    public static IEndpointRouteBuilder MapNoeTeamSubscriptionEndpoints(this IEndpointRouteBuilder app)
    {
        var teams = app.MapGroup("/api/teams");
        teams.AddEndpointFilter(async (invocation, next) =>
        {
            var context = invocation.HttpContext;
            var guard = await NoeEndpointGuards.AuthorizeAsync(
                context,
                requireAuthenticatedSession: true,
                requireBrowserCsrfOnMutation: true,
                jsonErrorBody: false).ConfigureAwait(false);
            if (guard.Denied is not null)
                return guard.Denied;

            context.Items[typeof(TeamSubscriptionEndpoints)] = guard.Access!.Viewer;
            try
            {
                return await next(invocation).ConfigureAwait(false);
            }
            catch (UnauthorizedAccessException) { return Results.StatusCode(StatusCodes.Status403Forbidden); }
            catch (LiveCommandException ex) { return NoeEndpointGuards.JsonError(ex.Status, ex.Message); }
        });

        teams.MapGet("", (HttpContext ctx, INoeTeamSubscriptionService service, CancellationToken ct) =>
            service.ListMyTeamsAsync(Viewer(ctx), ct));
        teams.MapPost("", async (HttpContext ctx, INoeTeamSubscriptionService service, CancellationToken ct) =>
        {
            var (body, error) = await ReadBodyAsync<CreateTeamRequest>(ctx, ct).ConfigureAwait(false);
            return error ?? Results.Ok(await service.CreateTeamAsync(Viewer(ctx), body!, ct).ConfigureAwait(false));
        });
        teams.MapGet("/current/catalog", (HttpContext ctx, INoeTeamSubscriptionService service, CancellationToken ct) =>
            service.GetTeamCatalogAsync(Viewer(ctx), ct));
        teams.MapPost("/current/subscriptions", async (HttpContext ctx, INoeTeamSubscriptionService service, CancellationToken ct) =>
        {
            var (body, error) = await ReadBodyAsync<UpsertTeamSubscriptionRequest>(ctx, ct).ConfigureAwait(false);
            return error ?? Results.Ok(await service.UpsertSubscriptionAsync(Viewer(ctx), body!, ct: ct).ConfigureAwait(false));
        });
        teams.MapPut("/current/subscriptions/{subscriptionId}", async (HttpContext ctx, INoeTeamSubscriptionService service,
            string subscriptionId, CancellationToken ct) =>
        {
            var (body, error) = await ReadBodyAsync<UpsertTeamSubscriptionRequest>(ctx, ct).ConfigureAwait(false);
            return error ?? Results.Ok(await service.UpsertSubscriptionAsync(Viewer(ctx), body!, subscriptionId, ct).ConfigureAwait(false));
        });
        teams.MapPut("/current/subscriptions/{subscriptionId}/hidden-models", async (HttpContext ctx, INoeTeamSubscriptionService service,
            string subscriptionId, CancellationToken ct) =>
        {
            var (body, error) = await ReadBodyAsync<SetModelsHiddenRequest>(ctx, ct).ConfigureAwait(false);
            return error ?? Results.Ok(await service.SetModelsHiddenAsync(Viewer(ctx), subscriptionId, body!, ct).ConfigureAwait(false));
        });
        teams.MapDelete("/current/subscriptions/{subscriptionId}", async (HttpContext ctx, INoeTeamSubscriptionService service,
            string subscriptionId, CancellationToken ct) =>
            await service.DeleteSubscriptionAsync(Viewer(ctx), subscriptionId, ct).ConfigureAwait(false) ? Results.NoContent() : Results.NotFound());
        teams.MapPut("/current/model-defaults", async (HttpContext ctx, INoeTeamSubscriptionService service, CancellationToken ct) =>
        {
            var (body, error) = await ReadBodyAsync<UpdateTeamModelDefaultsRequest>(ctx, ct).ConfigureAwait(false);
            return error ?? Results.Ok(await service.UpdateModelDefaultsAsync(Viewer(ctx), body!, ct).ConfigureAwait(false));
        });
        teams.MapGet("/current/load-balancer", (HttpContext ctx) =>
            ctx.RequestServices.GetService<IAccountPoolStatusProvider>()?.GetStatus(Viewer(ctx).WorkspaceId)
                ?? Array.Empty<TeamAccountHealthDto>());
        return app;
    }

    private static ValueTask<(T? Body, IResult? Error)> ReadBodyAsync<T>(HttpContext http, CancellationToken ct) where T : class
    {
        var jsonOptions = http.RequestServices.GetService<IOptions<Microsoft.AspNetCore.Http.Json.JsonOptions>>()?.Value.SerializerOptions
            ?? JsonSerializerOptions.Web;
        return NoeEndpointGuards.ReadJsonBodyAsync<T>(http, NoeEndpointGuards.SmallJsonBodyLimit, jsonOptions, ct);
    }

    private static ViewerContext Viewer(HttpContext context) => (ViewerContext)context.Items[typeof(TeamSubscriptionEndpoints)]!;
}
