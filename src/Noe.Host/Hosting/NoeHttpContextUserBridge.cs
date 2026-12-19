using System.Security.Claims;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Noe.Contracts.Policy;
using Noe.Primitives;
using Noe.Web;
using Noe.Web.Middleware;
using Noe.Web.Pty;

namespace Noe.Host.Hosting;

/// <summary>
/// Bridges session-authenticated principals installed by <see cref="NoeHostGuardsMiddleware"/> into
/// <see cref="HttpContext.User"/> so downstream endpoints and resolvers (<c>DefaultNoeSseViewerResolver</c>,
/// <c>PushEndpoints</c>, and <c>DefaultPtyAccessAuthorizer</c>) see a consistent <see cref="ClaimsPrincipal"/>.
/// </summary>
public static class NoeHttpContextUserBridge
{
    public const string AuthenticationType = "NoeSession";
    public const string UserIdClaimType = "noe:user_id";
    public const string SubClaimType = "sub";
    public const string WorkspaceClaimType = "noe:workspace";
    public const string WorkspaceIdClaimType = "noe:workspace_id";
    public const string RoleClaimType = "noe:role";
    public const string RoleShortClaimType = "role";
    public const string SessionIdClaimType = "noe:session_id";

    /// <summary>
    /// Registers middleware immediately after <c>UseNoeHostGuards(...)</c> to project an authenticated
    /// <see cref="NoeHostGuards.GetNoePrincipal"/> onto <see cref="HttpContext.User"/>.
    /// Existing authenticated principals are left untouched, and anonymous/loopback-demo requests are never elevated.
    /// </summary>
    public static IApplicationBuilder UseNoeHttpContextUserBridge(this IApplicationBuilder app)
    {
        ArgumentNullException.ThrowIfNull(app);

        NoeWebOptions? webOptions = app.ApplicationServices.GetService<IOptions<NoeWebOptions>>()?.Value;
        PtyTicketOptions? ptyOptions = app.ApplicationServices.GetService<PtyTicketOptions>();

        return app.Use((context, next) =>
        {
            Apply(context, webOptions, ptyOptions);
            return next();
        });
    }

    internal static void Apply(
        HttpContext context,
        NoeWebOptions? webOptions = null,
        PtyTicketOptions? ptyOptions = null)
    {
        ArgumentNullException.ThrowIfNull(context);

        if (context.User?.Identity?.IsAuthenticated == true)
        {
            return;
        }

        Principal? principal = context.GetNoePrincipal();
        if (principal is not { Kind: PrincipalKind.User, UserId: { } userId }
            || string.IsNullOrWhiteSpace(userId.Value))
        {
            // Leave anonymous and loopback-demo requests unauthenticated; resolvers enforce
            // AllowAnonymousLocalViewer / AllowAnonymousLoopbackDemo with least privilege.
            return;
        }

        DeviceSession? session = context.GetNoeSession();

        // Only project a cookie selection after the guard has verified its membership.
        WorkspaceId? workspaceId = principal.WorkspaceId is { } boundWorkspace && !string.IsNullOrWhiteSpace(boundWorkspace.Value)
            ? boundWorkspace
            : NoeHostGuards.SelectedWorkspace(context) is null && webOptions is not null && WorkspaceId.TryParse(webOptions.LocalWorkspaceId, out WorkspaceId configuredWorkspace)
                ? configuredWorkspace
                : null;

        context.User = CreateClaimsPrincipal(
            principal,
            session,
            workspaceId,
            webOptions?.WorkspaceClaimType,
            ptyOptions?.WorkspaceClaimType,
            ptyOptions?.RoleClaimType);
    }

    public static ClaimsPrincipal CreateClaimsPrincipal(
        Principal principal,
        DeviceSession? session = null,
        WorkspaceId? workspaceId = null,
        string? webWorkspaceClaimType = null,
        string? ptyWorkspaceClaimType = null,
        string? ptyRoleClaimType = null)
    {
        ArgumentNullException.ThrowIfNull(principal);

        if (principal is not { Kind: PrincipalKind.User, UserId: { } userId }
            || string.IsNullOrWhiteSpace(userId.Value))
        {
            throw new ArgumentException("Principal must be an authenticated user with a valid UserId.", nameof(principal));
        }

        var claims = new List<Claim>(capacity: 10);
        var addedTypes = new HashSet<string>(StringComparer.Ordinal);

        void AddUnique(string type, string value)
        {
            if (!string.IsNullOrWhiteSpace(type) && addedTypes.Add(type))
            {
                claims.Add(new Claim(type, value));
            }
        }

        // User identifier claims read by DefaultNoeSseViewerResolver, PushEndpoints, and DefaultPtyAccessAuthorizer.
        AddUnique(ClaimTypes.NameIdentifier, userId.Value);
        AddUnique(SubClaimType, userId.Value);
        AddUnique(UserIdClaimType, userId.Value);

        // Session identifier claim (no raw tokens, cookies, or user-agent digests).
        SessionId? sessionId = principal.SessionId ?? session?.SessionId;
        if (sessionId is { } sid && !string.IsNullOrWhiteSpace(sid.Value))
        {
            AddUnique(SessionIdClaimType, sid.Value);
        }

        // Workspace identifier claims only when known from host configuration.
        if (workspaceId is { } wid && !string.IsNullOrWhiteSpace(wid.Value))
        {
            AddUnique(WorkspaceClaimType, wid.Value);
            AddUnique(WorkspaceIdClaimType, wid.Value);
            if (!string.IsNullOrWhiteSpace(webWorkspaceClaimType))
            {
                AddUnique(webWorkspaceClaimType, wid.Value);
            }

            if (!string.IsNullOrWhiteSpace(ptyWorkspaceClaimType))
            {
                AddUnique(ptyWorkspaceClaimType, wid.Value);
            }
        }

        // Role claims only when explicitly present on Principal; missing role stays absent (Viewer least privilege).
        if (principal.WorkspaceRole is { } role)
        {
            string roleValue = role.ToString();
            AddUnique(ClaimTypes.Role, roleValue);
            AddUnique(RoleShortClaimType, roleValue);
            AddUnique(RoleClaimType, roleValue);
            if (!string.IsNullOrWhiteSpace(ptyRoleClaimType))
            {
                AddUnique(ptyRoleClaimType, roleValue);
            }
        }

        var identity = new ClaimsIdentity(claims, AuthenticationType, ClaimTypes.NameIdentifier, ClaimTypes.Role);
        return new ClaimsPrincipal(identity);
    }
}
