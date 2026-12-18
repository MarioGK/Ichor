using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;

namespace Noe.Host.Cli.Diagnostics;

/// <summary>
/// Maps diagnostic HTTP JSON endpoints (<c>GET /api/diagnostics/recoverability</c> and <c>GET /api/diagnostics/doctor</c>)
/// using source-generated <see cref="System.Text.Json"/>. Health endpoints (<c>/_noe/livez</c>, <c>/_noe/readyz</c>)
/// are owned by <c>NoeHostBuilder</c> and intentionally never mapped here.
/// </summary>
public static class NoeDiagnosticsEndpoints
{
    public const string RecoverabilityPath = "/api/diagnostics/recoverability";
    public const string DoctorPath = "/api/diagnostics/doctor";

    private const string JsonContentType = "application/json; charset=utf-8";

    public static IEndpointRouteBuilder MapNoeDiagnosticsEndpoints(this IEndpointRouteBuilder endpoints)
    {
        ArgumentNullException.ThrowIfNull(endpoints);

        endpoints.MapGet(RecoverabilityPath, async (
            HttpContext httpContext,
            RecoverabilityFactsService factsService,
            CancellationToken ct) =>
        {
            var report = await factsService.GetFactsAsync(ct).ConfigureAwait(false);
            var bytes = JsonSerializer.SerializeToUtf8Bytes(report, DiagnosticsJsonContext.Default.RecoverabilityFactsReport);
            httpContext.Response.Headers.CacheControl = "no-store";
            return Results.Bytes(bytes, JsonContentType);
        });

        endpoints.MapGet(DoctorPath, async (
            HttpContext httpContext,
            NoeDoctorService doctorService,
            CancellationToken ct) =>
        {
            var strict = string.Equals(httpContext.Request.Query["strict"], "true", StringComparison.OrdinalIgnoreCase);
            var report = await doctorService.RunAsync(new DoctorRunOptions { Strict = strict }, ct).ConfigureAwait(false);
            var bytes = JsonSerializer.SerializeToUtf8Bytes(report, DiagnosticsJsonContext.Default.DoctorReport);
            httpContext.Response.Headers.CacheControl = "no-store";
            return Results.Bytes(bytes, JsonContentType);
        });

        return endpoints;
    }
}
