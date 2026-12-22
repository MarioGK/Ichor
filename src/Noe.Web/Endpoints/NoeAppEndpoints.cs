using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Middleware;
using Noe.Web.Projections.Live;
using Noe.Web.Realtime;
using Noe.Web.Streaming;

namespace Noe.Web.Endpoints;

/// <summary>JSON commands, anonymous snapshots, exports, uploads and device bootstrap.</summary>
public static partial class NoeAppEndpoints
{
    public const string AuditExportPattern = "/api/audit/export.jsonl";
    public const string AnalyticsCsvExportPattern = "/api/analytics/export.csv";
    public const string AnalyticsJsonlExportPattern = "/api/analytics/export.jsonl";
    public const string CsvContentType = "text/csv; charset=utf-8";
    public const string BootstrapPattern = "/auth/bootstrap";
    public const string NdjsonContentType = "application/x-ndjson";
    public const string DeviceCookieName = "noe_device";

    public static IEndpointRouteBuilder MapNoeAppPagesAndCommands(this IEndpointRouteBuilder endpoints)
    {
        ArgumentNullException.ThrowIfNull(endpoints);

        endpoints.MapMethods("/favicon.ico", ["GET", "HEAD"], static (HttpContext context) =>
        {
            var env = context.RequestServices.GetService<IWebHostEnvironment>();
            if (env is not null)
            {
                var icon = env.WebRootFileProvider.GetFileInfo("_content/Noe.Web/icons/icon.svg");
                if (!icon.Exists)
                    icon = env.WebRootFileProvider.GetFileInfo("icons/icon.svg");
                if (icon.Exists)
                    return Results.Stream(icon.CreateReadStream(), "image/svg+xml");
            }
            return Results.NoContent();
        });

        MapShareSnapshotEndpoints(endpoints);

        endpoints.MapGet("/api/search", SearchAsync);
        endpoints.MapPost(McpThreadPattern, (RequestDelegate)HandleThreadMcpAsync);

        MapCommands(endpoints);
        if (endpoints.ServiceProvider.GetService<LiveWorkspaceMutator>() is not null)
            MapLiveCommands(endpoints);

        MapExportAndUploadEndpoints(endpoints);
        MapBootstrapEndpoints(endpoints);

        return endpoints;
    }

    private static void MapCommands(IEndpointRouteBuilder endpoints)
    {
        MapChatCommands(endpoints);
        MapNeedsYouCommands(endpoints);
        MapOperationsCommands(endpoints);
        MapDocumentCommands(endpoints);
        MapShareCommands(endpoints);
        MapVaultCommands(endpoints);
        MapAdminOnboardingCommands(endpoints);

        Command(endpoints, "/cmd/{**path}", FallbackAsync, WorkspaceRole.Viewer);
    }

    private static void MapLiveCommands(IEndpointRouteBuilder endpoints)
    {
        MapLiveChatCommands(endpoints);
        MapLiveNeedsYouCommands(endpoints);
        MapLiveShareCommands(endpoints);
        MapLiveDocumentCommands(endpoints);
        MapLiveOperationsCommands(endpoints);
        MapLiveAdminCommands(endpoints);
    }

    internal sealed record RequestAccess(ViewerContext Viewer, Principal Actor, bool Demo)
    {
        public WorkspaceId WorkspaceId => Viewer.WorkspaceId;
        public UserId UserId => Viewer.UserId;
    }

    internal static async ValueTask<RequestAccess?> ResolveAccessAsync(HttpContext context)
    {
        var circuit = context.RequestServices.GetRequiredService<NoeCircuitContext>();
        var viewer = await circuit.CaptureAsync(context, context.RequestAborted).ConfigureAwait(false);
        if (viewer is null)
        {
            bool authenticated = context.GetNoePrincipal() is not null || context.GetNoeSession() is not null
                || context.User.Identity?.IsAuthenticated == true;
            bool unavailable = circuit.IsAuthorityUnavailable
                || (authenticated && context.GetNoePrincipal()?.WorkspaceRole is null
                    && context.RequestServices.GetService<IIdentityStore>() is null
                    && context.RequestServices.GetService<IIdentitySessionService>() is null);
            var (status, code) = unavailable ? (StatusCodes.Status503ServiceUnavailable, "identity_unavailable")
                : authenticated ? (StatusCodes.Status403Forbidden, "forbidden")
                : (StatusCodes.Status401Unauthorized, "unauthenticated");
            await WriteJsonAsync(context, status, Json(w => w.WriteString("error", code))).ConfigureAwait(false);
            return null;
        }

        var streamingKey = context.RequestServices.GetService<IOptions<NoeWebStreamingOptions>>()?.Value.ViewerItemKey ?? "noe.viewer";
        var itemSession = context.Items.TryGetValue(streamingKey, out var item) ? item as DeviceSession : null;
        var resolvedSession = context.GetNoeSession() ?? itemSession;
        var principal = context.GetNoePrincipal() ?? (resolvedSession is { } session
            ? IdentitySessionService.ToPrincipal(session)
            : new Principal(PrincipalKind.User, viewer.UserId));
        var actor = principal with
        {
            WorkspaceId = viewer.WorkspaceId,
            WorkspaceRole = viewer.Role,
            SessionId = circuit.SessionId,
            IsInstanceAdmin = circuit.IsInstanceAdmin,
            StepUpVerifiedAt = viewer.StepUpActive ? principal.StepUpVerifiedAt : null,
        };
        context.Items[typeof(SqliteNoeProjectionReader)] = actor;
        return new RequestAccess(viewer, actor, circuit.IsDemo);
    }

    internal static bool HasAntiForgeryHeader(HttpRequest request) =>
        !string.IsNullOrWhiteSpace(request.Headers[GuardOptions(request.HttpContext.RequestServices).CsrfHeaderName]);

    internal static ValueTask<object?> GuardBrowserMutationAsync(EndpointFilterInvocationContext invocation, EndpointFilterDelegate next)
    {
        HttpContext context = invocation.HttpContext;
        HttpRequest request = context.Request;
        var options = GuardOptions(context.RequestServices);
        string origin = request.Headers.Origin.ToString();
        string site = request.Headers["Sec-Fetch-Site"].ToString();
        bool cookie = request.Cookies.ContainsKey(options.SessionCookieName)
            || request.Cookies.ContainsKey(NoeHostGuards.SessionCookieNameFor(true, options));
        // Header-authenticated API clients have no ambient browser credentials.
        if (context.GetNoeSession() is null && !context.IsNoeAnonymousDemo()
            && (cookie || origin.Length != 0 || site.Length != 0))
        {
            bool sameOrigin = origin.Length == 0
                || string.Equals(origin, $"{request.Scheme}://{request.Host}", StringComparison.OrdinalIgnoreCase);
            if (!sameOrigin || site is not ("" or "same-origin") || !HasAntiForgeryHeader(request))
                return ValueTask.FromResult<object?>(Results.StatusCode(StatusCodes.Status403Forbidden));
        }
        return next(invocation);
    }

    internal static NoeHostGuardOptions GuardOptions(IServiceProvider services) =>
        services.GetService<HostOriginCsrfGuard>()?.Options ?? services.GetRequiredService<IOptions<NoeHostGuardOptions>>().Value;
}
