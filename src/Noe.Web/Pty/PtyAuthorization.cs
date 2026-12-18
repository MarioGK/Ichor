using System.Net;
using System.Security.Claims;
using Microsoft.AspNetCore.Http;
using Noe.Contracts.Policy;
using Noe.Primitives;
using Noe.Web.Middleware;

namespace Noe.Web.Pty;

public sealed record PtyAccessRequest(
    HttpContext HttpContext,
    string SandboxId,
    string PtyId,
    bool RequestedReadOnly);

public sealed record PtyAccessDecision(
    bool Allowed,
    UserId UserId = default,
    WorkspaceId WorkspaceId = default,
    bool ReadOnly = true,
    int FailureStatusCode = StatusCodes.Status401Unauthorized,
    string? Reason = null)
{
    public static PtyAccessDecision Allow(UserId userId, WorkspaceId workspaceId, bool readOnly) =>
        new(true, userId, workspaceId, readOnly, StatusCodes.Status200OK, null);

    public static PtyAccessDecision Deny(int statusCode, string reason) =>
        new(false, default, default, true, statusCode, reason);
}

/// <summary>
/// Authorization seam for issuing PTY attach tickets.
/// Host/domain layers can replace the default implementation to enforce sandbox ownership or lease policies.
/// </summary>
public interface IPtyAccessAuthorizer
{
    ValueTask<PtyAccessDecision> AuthorizeAsync(PtyAccessRequest request, CancellationToken ct = default);
}

/// <summary>
/// Default fail-closed PTY authorizer:
/// denies unauthenticated callers unless explicit loopback demo mode is enabled, and forces <c>ReadOnly = true</c>
/// for <see cref="WorkspaceRole.Viewer"/> (or missing role claims) and for loopback demo mode.
/// </summary>
public sealed class DefaultPtyAccessAuthorizer : IPtyAccessAuthorizer
{
    private readonly PtyTicketOptions _options;

    public DefaultPtyAccessAuthorizer(PtyTicketOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        _options = options;
    }

    public ValueTask<PtyAccessDecision> AuthorizeAsync(PtyAccessRequest request, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        ArgumentNullException.ThrowIfNull(request.HttpContext);
        ct.ThrowIfCancellationRequested();

        HttpContext httpContext = request.HttpContext;

        // 1. Prefer session-backed Principal installed by NoeHostGuardsMiddleware.
        Principal? hostPrincipal = httpContext.GetNoePrincipal();
        if (hostPrincipal is { Kind: PrincipalKind.User, UserId: { } hostUserId })
        {
            WorkspaceId workspaceId = ResolveWorkspaceId(httpContext.User, _options.WorkspaceClaimType)
                ?? new WorkspaceId("local");
            WorkspaceRole role = hostPrincipal.WorkspaceRole
                ?? ResolveRole(httpContext.User, _options.RoleClaimType)
                ?? WorkspaceRole.Viewer;
            bool readOnly = role == WorkspaceRole.Viewer || request.RequestedReadOnly;
            return ValueTask.FromResult(PtyAccessDecision.Allow(hostUserId, workspaceId, readOnly));
        }

        // 2. Fall back to authenticated ASP.NET Core ClaimsPrincipal.
        ClaimsPrincipal user = httpContext.User;
        if (user.Identity?.IsAuthenticated == true)
        {
            string? rawUserId =
                user.FindFirstValue("noe:user_id")
                ?? user.FindFirstValue(ClaimTypes.NameIdentifier)
                ?? user.FindFirstValue("sub");

            if (!UserId.TryParse(rawUserId, out UserId userId))
            {
                return ValueTask.FromResult(PtyAccessDecision.Deny(
                    StatusCodes.Status401Unauthorized,
                    "Authenticated principal is missing a valid user identifier."));
            }

            WorkspaceId? workspaceId = ResolveWorkspaceId(user, _options.WorkspaceClaimType);
            if (workspaceId is null)
            {
                return ValueTask.FromResult(PtyAccessDecision.Deny(
                    StatusCodes.Status401Unauthorized,
                    "Authenticated principal has an invalid workspace identifier."));
            }

            // Missing role defaults to Viewer (least privilege: read-only).
            WorkspaceRole role = ResolveRole(user, _options.RoleClaimType) ?? WorkspaceRole.Viewer;
            bool readOnly = role == WorkspaceRole.Viewer || request.RequestedReadOnly;
            return ValueTask.FromResult(PtyAccessDecision.Allow(userId, workspaceId.Value, readOnly));
        }

        // 3. Explicit loopback demo mode (opt-in only, strictly loopback, always read-only).
        if (_options.AllowAnonymousLoopbackDemo && IsLoopbackDemoEligible(httpContext))
        {
            UserId demoUser = UserId.TryParse(_options.DemoUserId, out UserId parsedUser)
                ? parsedUser
                : new UserId("demo-viewer");
            WorkspaceId demoWorkspace = WorkspaceId.TryParse(_options.DemoWorkspaceId, out WorkspaceId parsedWorkspace)
                ? parsedWorkspace
                : new WorkspaceId("demo");

            return ValueTask.FromResult(PtyAccessDecision.Allow(demoUser, demoWorkspace, readOnly: true));
        }

        return ValueTask.FromResult(PtyAccessDecision.Deny(
            StatusCodes.Status401Unauthorized,
            "Authentication is required to issue a PTY attach ticket."));
    }

    private static WorkspaceId? ResolveWorkspaceId(ClaimsPrincipal user, string workspaceClaimType)
    {
        string? raw =
            user.FindFirstValue(workspaceClaimType)
            ?? user.FindFirstValue("noe:workspace_id");

        if (string.IsNullOrWhiteSpace(raw))
        {
            return new WorkspaceId("local");
        }

        return WorkspaceId.TryParse(raw, out WorkspaceId parsed) ? parsed : null;
    }

    private static WorkspaceRole? ResolveRole(ClaimsPrincipal user, string roleClaimType)
    {
        string? rawRole =
            user.FindFirstValue(roleClaimType)
            ?? user.FindFirstValue(ClaimTypes.Role)
            ?? user.FindFirstValue("role");

        if (!string.IsNullOrWhiteSpace(rawRole)
            && Enum.TryParse<WorkspaceRole>(rawRole.Trim(), ignoreCase: true, out WorkspaceRole parsed)
            && Enum.IsDefined(parsed))
        {
            return parsed;
        }

        return null;
    }

    private static bool IsLoopbackDemoEligible(HttpContext context)
    {
        IPAddress? remote = context.Connection.RemoteIpAddress;
        if (remote is null || !IPAddress.IsLoopback(remote))
        {
            return false;
        }

        string hostHeader = context.Request.Headers.Host.ToString();
        return PtyOriginValidator.IsLoopbackHost(hostHeader);
    }
}
