using System.Net;
using System.Security.Claims;
using Microsoft.AspNetCore.Http;
using Noe.Abstractions.Policy;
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
    private static readonly Principal MembershipLookupActor = new(PrincipalKind.System);

    private readonly PtyTicketOptions _options;
    private readonly IIdentitySessionService? _identitySessions;

    public DefaultPtyAccessAuthorizer(
        PtyTicketOptions options,
        IIdentitySessionService? identitySessions = null)
    {
        ArgumentNullException.ThrowIfNull(options);
        _options = options;
        _identitySessions = identitySessions;
    }

    public async ValueTask<PtyAccessDecision> AuthorizeAsync(PtyAccessRequest request, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        ArgumentNullException.ThrowIfNull(request.HttpContext);
        ct.ThrowIfCancellationRequested();

        HttpContext httpContext = request.HttpContext;

        // 1. Prefer session-backed Principal installed by NoeHostGuardsMiddleware.
        Principal? hostPrincipal = httpContext.GetNoePrincipal();
        if (hostPrincipal is { Kind: PrincipalKind.User, UserId: { } hostUserId })
        {
            WorkspaceId? workspaceId = ResolveWorkspaceId(httpContext.User, _options.WorkspaceClaimType);
            if (workspaceId is null)
            {
                return PtyAccessDecision.Deny(
                    StatusCodes.Status401Unauthorized,
                    "Authenticated principal has an invalid workspace identifier.");
            }

            WorkspaceRole? resolvedRole = hostPrincipal.WorkspaceRole
                ?? ResolveRole(httpContext.User, _options.RoleClaimType);
            if (resolvedRole is null && _identitySessions is not null)
            {
                resolvedRole = await ResolveMembershipRoleAsync(hostUserId, workspaceId.Value, ct).ConfigureAwait(false);
            }

            WorkspaceRole role = resolvedRole ?? WorkspaceRole.Viewer;
            bool readOnly = _options.ForceReadOnly || role == WorkspaceRole.Viewer || request.RequestedReadOnly;
            return PtyAccessDecision.Allow(hostUserId, workspaceId.Value, readOnly);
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
                return PtyAccessDecision.Deny(
                    StatusCodes.Status401Unauthorized,
                    "Authenticated principal is missing a valid user identifier.");
            }

            WorkspaceId? workspaceId = ResolveWorkspaceId(user, _options.WorkspaceClaimType);
            if (workspaceId is null)
            {
                return PtyAccessDecision.Deny(
                    StatusCodes.Status401Unauthorized,
                    "Authenticated principal has an invalid workspace identifier.");
            }

            // Missing role resolves from workspace membership if available, otherwise defaults to Viewer (least privilege: read-only).
            WorkspaceRole? resolvedRole = ResolveRole(user, _options.RoleClaimType);
            if (resolvedRole is null && _identitySessions is not null)
            {
                resolvedRole = await ResolveMembershipRoleAsync(userId, workspaceId.Value, ct).ConfigureAwait(false);
            }

            WorkspaceRole role = resolvedRole ?? WorkspaceRole.Viewer;
            bool readOnly = _options.ForceReadOnly || role == WorkspaceRole.Viewer || request.RequestedReadOnly;
            return PtyAccessDecision.Allow(userId, workspaceId.Value, readOnly);
        }

        // 3. Explicit loopback demo mode (opt-in only, strictly loopback, always read-only).
        if ((_options.AllowAnonymousLoopbackDemo || httpContext.IsNoeAnonymousDemo()) && IsLoopbackDemoEligible(httpContext))
        {
            UserId demoUser = UserId.TryParse(_options.DemoUserId, out UserId parsedUser)
                ? parsedUser
                : new UserId("demo-viewer");
            WorkspaceId demoWorkspace = WorkspaceId.TryParse(_options.DemoWorkspaceId, out WorkspaceId parsedWorkspace)
                ? parsedWorkspace
                : new WorkspaceId("demo");

            return PtyAccessDecision.Allow(demoUser, demoWorkspace, readOnly: true);
        }

        return PtyAccessDecision.Deny(
            StatusCodes.Status401Unauthorized,
            "Authentication is required to issue a PTY attach ticket.");
    }

    private async ValueTask<WorkspaceRole?> ResolveMembershipRoleAsync(
        UserId userId,
        WorkspaceId workspaceId,
        CancellationToken ct)
    {
        if (_identitySessions is null)
        {
            return null;
        }

        NoeResult<IReadOnlyList<WorkspaceMember>> membersResult = await _identitySessions
            .ListMembersAsync(MembershipLookupActor, workspaceId, ct)
            .ConfigureAwait(false);

        if (!membersResult.IsSuccess || membersResult.Value is null)
        {
            return null;
        }

        foreach (WorkspaceMember member in membersResult.Value)
        {
            if (member.UserId == userId && member.RemovedAt is null && Enum.IsDefined(member.Role))
            {
                return member.Role;
            }
        }

        return null;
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
        if (remote is null)
        {
            return false;
        }

        IPAddress normalizedRemote = remote.IsIPv4MappedToIPv6 ? remote.MapToIPv4() : remote;
        if (!IPAddress.IsLoopback(normalizedRemote))
        {
            return false;
        }

        string hostHeader = context.Request.Headers.Host.ToString();
        return PtyOriginValidator.IsLoopbackHost(hostHeader);
    }
}
