using System.Net;
using System.Security.Claims;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Host.Hosting;
using Noe.Primitives;
using Noe.Web.Middleware;
using Noe.Web.Projections;

namespace Noe.Host.Cli.Diagnostics;

/// <summary>
/// Maps diagnostic HTTP JSON endpoints (<c>GET /api/diagnostics/recoverability</c> and <c>GET /api/diagnostics/doctor</c>)
/// using source-generated <see cref="System.Text.Json"/>. Health endpoints (<c>/_noe/livez</c>, <c>/_noe/readyz</c>)
/// are owned by <c>NoeHostBuilder</c> and intentionally never mapped here.
/// </summary>
/// <remarks>
/// Fail-closed authorization: both endpoints require an authenticated <see cref="WorkspaceRole.Owner"/> principal
/// (via <see cref="NoeHostGuards.GetNoePrincipal"/>) or an authenticated <see cref="ClaimsPrincipal"/> carrying an
/// <c>Owner</c> or <c>Admin</c> role claim (<see cref="ClaimTypes.Role"/>, <c>role</c>, or <c>noe:role</c>).
/// Unauthenticated requests receive <c>401 Unauthorized</c> unless <see cref="NoeDiagnosticsOptions.AllowAnonymousLocalAdmin"/>
/// is explicitly enabled for loopback-only access. Authenticated non-owner/non-admin callers (such as
/// <see cref="WorkspaceRole.Viewer"/> or <see cref="WorkspaceRole.Collaborator"/>) always receive <c>403 Forbidden</c>.
/// </remarks>
public static class NoeDiagnosticsEndpoints
{
    public const string RecoverabilityPath = "/api/diagnostics/recoverability";
    public const string DoctorPath = "/api/diagnostics/doctor";
    public const string LogsPath = "/api/diagnostics/logs";

    private const string JsonContentType = "application/json; charset=utf-8";

    public static IEndpointRouteBuilder MapNoeDiagnosticsEndpoints(this IEndpointRouteBuilder endpoints)
    {
        ArgumentNullException.ThrowIfNull(endpoints);

        endpoints.MapGet(RecoverabilityPath, async (
            HttpContext httpContext,
            RecoverabilityFactsService factsService,
            CancellationToken ct) =>
        {
            if (AuthorizeRequest(httpContext) is { } denied)
            {
                return denied;
            }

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
            if (AuthorizeRequest(httpContext) is { } denied)
            {
                return denied;
            }

            var strict = string.Equals(httpContext.Request.Query["strict"], "true", StringComparison.OrdinalIgnoreCase);
            var report = await doctorService.RunAsync(new DoctorRunOptions { Strict = strict }, ct).ConfigureAwait(false);
            var bytes = JsonSerializer.SerializeToUtf8Bytes(report, DiagnosticsJsonContext.Default.DoctorReport);
            httpContext.Response.Headers.CacheControl = "no-store";
            return Results.Bytes(bytes, JsonContentType);
        });

        // Recent warnings and errors. ?all=true adds the lifecycle of turns, servers and deployments.
        endpoints.MapGet(LogsPath, async (HttpContext httpContext, bool? all, int? limit, CancellationToken ct) =>
        {
            if (httpContext.GetNoePrincipal() is not { Kind: PrincipalKind.User, UserId: { } user } principal)
                return Deny(httpContext, StatusCodes.Status401Unauthorized);
            if (httpContext.RequestServices.GetService<INoeLogReader>() is not { } logs) return Results.NotFound();
            var viewer = new ViewerContext(user, "", "", principal.WorkspaceId ?? default, principal.WorkspaceRole ?? WorkspaceRole.Viewer);
            if (await logs.ReadAsync(viewer, all == true, limit ?? 200, ct).ConfigureAwait(false) is not { } entries)
                return Deny(httpContext, StatusCodes.Status403Forbidden);
            httpContext.Response.Headers.CacheControl = "no-store";
            return Results.Bytes(JsonSerializer.SerializeToUtf8Bytes(entries, DiagnosticsJsonContext.Default.IReadOnlyListNoeLogEntry), JsonContentType);
        });

        return endpoints;
    }

    private static IResult? AuthorizeRequest(HttpContext httpContext)
    {
        // 1. Prefer session-backed Principal installed by NoeHostGuardsMiddleware.
        Principal? principal = httpContext.GetNoePrincipal();
        if (principal is { Kind: PrincipalKind.User })
        {
            if (principal.WorkspaceRole is { } workspaceRole)
            {
                return workspaceRole == WorkspaceRole.Owner
                    ? null
                    : Deny(httpContext, StatusCodes.Status403Forbidden);
            }

            return HasOwnerOrAdminRoleClaim(httpContext.User)
                ? null
                : Deny(httpContext, StatusCodes.Status403Forbidden);
        }

        // 2. Fall back to authenticated ASP.NET Core ClaimsPrincipal (e.g. projected by NoeHttpContextUserBridge).
        if (httpContext.User?.Identity?.IsAuthenticated == true)
        {
            return HasOwnerOrAdminRoleClaim(httpContext.User)
                ? null
                : Deny(httpContext, StatusCodes.Status403Forbidden);
        }

        // 3. Unauthenticated caller: fail closed unless explicitly opted in for loopback-only local admin access.
        var allowAnonymousLocalAdmin = httpContext.RequestServices
            .GetService<NoeDiagnosticsOptions>()?.AllowAnonymousLocalAdmin == true;
        if (allowAnonymousLocalAdmin && IsLoopbackRemoteIp(httpContext.Connection.RemoteIpAddress))
        {
            return null;
        }

        return Deny(httpContext, StatusCodes.Status401Unauthorized);
    }

    private static bool HasOwnerOrAdminRoleClaim(ClaimsPrincipal? user)
    {
        if (user is null)
        {
            return false;
        }

        return HasAllowedRole(user, ClaimTypes.Role)
            || HasAllowedRole(user, NoeHttpContextUserBridge.RoleShortClaimType)
            || HasAllowedRole(user, NoeHttpContextUserBridge.RoleClaimType);
    }

    private static bool HasAllowedRole(ClaimsPrincipal user, string claimType)
    {
        foreach (var claim in user.FindAll(claimType))
        {
            if (string.Equals(claim.Value, nameof(WorkspaceRole.Owner), StringComparison.OrdinalIgnoreCase)
                || string.Equals(claim.Value, "Admin", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        return false;
    }

    private static bool IsLoopbackRemoteIp(IPAddress? remoteIp)
    {
        if (remoteIp is null)
        {
            return false;
        }

        if (remoteIp.IsIPv4MappedToIPv6)
        {
            remoteIp = remoteIp.MapToIPv4();
        }

        return IPAddress.IsLoopback(remoteIp);
    }

    private static IResult Deny(HttpContext httpContext, int statusCode)
    {
        httpContext.Response.Headers.CacheControl = "no-store";
        return Results.StatusCode(statusCode);
    }
}
