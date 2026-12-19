using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Timeouts;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Noe.Web.Rendering;
using Noe.Web.Projections.Live;
using Noe.Web.Sse;

namespace Noe.Web.Endpoints;

/// <summary>Base web transport endpoints (packet U01b). Pages, <c>/frag/*</c> and feature commands map elsewhere.</summary>
public static class NoeWebEndpoints
{
    public const string AppStreamPattern = "/sse/app";
    public const string FocusPattern = "/cmd/ui/focus";
    public const string HeartbeatPattern = "/cmd/ui/heartbeat";
    public const string LivenessPattern = "/_noe/livez";
    public const string ReadinessPattern = "/_noe/readyz";

    /// <summary>
    /// Maps <c>GET /sse/app</c>, <c>POST /cmd/ui/focus</c>, <c>POST /cmd/ui/heartbeat</c>, and optionally
    /// <c>GET /_noe/livez</c> and <c>GET /_noe/readyz</c>. Requires <see cref="NoeWebServiceCollectionExtensions.AddNoeWebCore"/>.
    /// </summary>
    public static IEndpointRouteBuilder MapNoeWebCore(this IEndpointRouteBuilder endpoints, bool mapHealthEndpoints = true)
    {
        ArgumentNullException.ThrowIfNull(endpoints);

        endpoints.MapGet(AppStreamPattern, static context =>
                context.RequestServices.GetRequiredService<NoeSseAppHandler>().HandleAsync(context))
            .WithDisplayName("Noe SSE app stream")
            .DisableRequestTimeout(); // lives as long as the tab; liveness is the keepalive + client watchdog

        endpoints.MapPost(FocusPattern, static context =>
                context.RequestServices.GetRequiredService<NoeUiCommandHandler>().HandleFocusAsync(context))
            .WithDisplayName("Noe UI focus");

        endpoints.MapPost(HeartbeatPattern, static context =>
                context.RequestServices.GetRequiredService<NoeUiCommandHandler>().HandleHeartbeatAsync(context))
            .WithDisplayName("Noe UI heartbeat");

        if (mapHealthEndpoints)
        {
            endpoints.MapGet(LivenessPattern, static context => WritePlainAsync(context, StatusCodes.Status200OK, "ok"))
                .WithDisplayName("Noe liveness");

            endpoints.MapGet(ReadinessPattern, static context =>
                {
                    bool ready = context.RequestServices.GetService<PooledFragmentRenderer>() is not { IsDisposed: true };
                    if (ready && context.RequestServices.GetService<SqliteLiveWorkspaceStore>() is { } live
                        && !live.IsReady())
                        return WritePlainAsync(context, StatusCodes.Status503ServiceUnavailable, "workspace database unavailable");
                    return ready
                        ? WritePlainAsync(context, StatusCodes.Status200OK, "ready")
                        : WritePlainAsync(context, StatusCodes.Status503ServiceUnavailable, "renderer unavailable");
                })
                .WithDisplayName("Noe readiness");
        }

        return endpoints;
    }

    private static Task WritePlainAsync(HttpContext context, int statusCode, string body)
    {
        context.Response.StatusCode = statusCode;
        context.Response.ContentType = "text/plain; charset=utf-8";
        context.Response.Headers.CacheControl = "no-store";
        return context.Response.WriteAsync(body, context.RequestAborted);
    }
}
