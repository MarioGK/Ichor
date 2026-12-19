using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Noe.Web.Rendering;
using Noe.Web.Projections.Live;

namespace Noe.Web.Endpoints;

/// <summary>Health endpoints for hosts without their own liveness and readiness probes.</summary>
public static class NoeWebEndpoints
{
    public const string LivenessPattern = "/_noe/livez";
    public const string ReadinessPattern = "/_noe/readyz";

    public static IEndpointRouteBuilder MapNoeWebCore(this IEndpointRouteBuilder endpoints, bool mapHealthEndpoints = true)
    {
        ArgumentNullException.ThrowIfNull(endpoints);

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
