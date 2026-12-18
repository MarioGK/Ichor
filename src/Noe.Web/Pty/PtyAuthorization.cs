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
            // The workspace the principal was resolved for (by the host guards); a claimed workspace must match it.
            WorkspaceId? bound = hostPrincipal.WorkspaceId is { } own && own != default ? own : null;
            WorkspaceId? workspaceId = ResolveWorkspaceId(httpContext.User, _options.WorkspaceClaimType, bound);
            if (workspaceId is null)
            {
                return PtyAccessDecision.Deny(
                    StatusCodes.Status401Unauthorized,
                    "Authenticated principal has an invalid workspace identifier.");
            }

            if (hostPrincipal.WorkspaceRole is { } hostRole && !Enum.IsDefined(hostRole))
            {
                return PtyAccessDecision.Deny(
                    StatusCodes.Status403Forbidden,
                    "Authenticated principal has an invalid workspace role.");
            }

            // A role resolved for workspace A never authorizes workspace B: a principal bound to another workspace is
            // refused outright unless it is an instance administrator, whose role is then re-derived for the claimed
            // workspace instead of carried over.
            bool boundElsewhere = bound is { } boundWorkspace && boundWorkspace != workspaceId.Value;
            if (boundElsewhere && !hostPrincipal.IsInstanceAdmin)
            {
                return PtyAccessDecision.Deny(
                    StatusCodes.Status403Forbidden,
                    "Authenticated principal is bound to a different workspace.");
            }

            WorkspaceRole? resolvedRole = boundElsewhere
                ? null
                : hostPrincipal.WorkspaceRole ?? ResolveRole(httpContext.User, _options.RoleClaimType);
            if (resolvedRole is null && _identitySessions is not null)
            {
                MembershipLookupResult membership = await ResolveMembershipRoleAsync(hostUserId, workspaceId.Value, ct)
                    .ConfigureAwait(false);
                if (membership.Status != MembershipLookupStatus.Found)
                {
                    return MapMembershipDenial(membership.Status);
                }

                resolvedRole = membership.Role;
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
                MembershipLookupResult membership = await ResolveMembershipRoleAsync(userId, workspaceId.Value, ct)
                    .ConfigureAwait(false);
                if (membership.Status != MembershipLookupStatus.Found)
                {
                    return MapMembershipDenial(membership.Status);
                }

                resolvedRole = membership.Role;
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

    private enum MembershipLookupStatus
    {
        Found,
        NotActiveMember,
        NotFound,
        Unauthorized,
        TransientError,
    }

    private readonly record struct MembershipLookupResult(MembershipLookupStatus Status, WorkspaceRole Role = default)
    {
        public static MembershipLookupResult Found(WorkspaceRole role) => new(MembershipLookupStatus.Found, role);
        public static MembershipLookupResult NotActiveMember => new(MembershipLookupStatus.NotActiveMember);
        public static MembershipLookupResult NotFound => new(MembershipLookupStatus.NotFound);
        public static MembershipLookupResult Unauthorized => new(MembershipLookupStatus.Unauthorized);
        public static MembershipLookupResult TransientError => new(MembershipLookupStatus.TransientError);
    }

    private static PtyAccessDecision MapMembershipDenial(MembershipLookupStatus status) => status switch
    {
        MembershipLookupStatus.NotActiveMember => PtyAccessDecision.Deny(
            StatusCodes.Status403Forbidden,
            "Authenticated principal is not an active member of this workspace."),
        MembershipLookupStatus.NotFound => PtyAccessDecision.Deny(
            StatusCodes.Status403Forbidden,
            "Authenticated principal's workspace was not found."),
        MembershipLookupStatus.Unauthorized => PtyAccessDecision.Deny(
            StatusCodes.Status403Forbidden,
            "Authenticated principal is not authorized to access this workspace."),
        _ => PtyAccessDecision.Deny(
            StatusCodes.Status503ServiceUnavailable,
            "Workspace membership lookup is temporarily unavailable."),
    };

    private async ValueTask<MembershipLookupResult> ResolveMembershipRoleAsync(
        UserId userId,
        WorkspaceId workspaceId,
        CancellationToken ct)
    {
        if (_identitySessions is null)
        {
            return MembershipLookupResult.TransientError;
        }

        NoeResult<IReadOnlyList<WorkspaceMember>> membersResult = await _identitySessions
            .ListMembersAsync(MembershipLookupActor, workspaceId, ct)
            .ConfigureAwait(false);

        if (!membersResult.IsSuccess || membersResult.Value is null)
        {
            return membersResult.Error?.Code switch
            {
                NoeErrorCode.NotFound => MembershipLookupResult.NotFound,
                NoeErrorCode.PolicyDenied => MembershipLookupResult.Unauthorized,
                _ => MembershipLookupResult.TransientError,
            };
        }

        foreach (WorkspaceMember member in membersResult.Value)
        {
            if (member.UserId == userId && member.RemovedAt is null)
            {
                return Enum.IsDefined(member.Role)
                    ? MembershipLookupResult.Found(member.Role)
                    : MembershipLookupResult.NotActiveMember;
            }
        }

        return MembershipLookupResult.NotActiveMember;
    }

    /// <summary>
    /// The claimed workspace; without a claim, the workspace the principal is bound to (<paramref name="bound"/>), else
    /// <c>local</c>. An unparsable claim is <see langword="null"/> (fail closed).
    /// </summary>
    private static WorkspaceId? ResolveWorkspaceId(ClaimsPrincipal user, string workspaceClaimType, WorkspaceId? bound = null)
    {
        string? raw =
            user.FindFirstValue(workspaceClaimType)
            ?? user.FindFirstValue("noe:workspace_id");

        if (string.IsNullOrWhiteSpace(raw))
        {
            return bound ?? new WorkspaceId("local");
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
