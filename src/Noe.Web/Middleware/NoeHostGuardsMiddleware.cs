using System.Net;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Mesh;
using Noe.Contracts.Policy;
using Noe.Identity.Sessions;
using Noe.Primitives;

namespace Noe.Web.Middleware;

/// <summary>Per-pipeline settings for <see cref="NoeHostGuardsMiddleware"/>; host lists live in <see cref="NoeHostGuardOptions"/>.</summary>
public sealed class NoeHostGuardsMiddlewareOptions
{
    /// <summary>
    /// Maps a request to the listener that accepted it. The host wires this to its listener tags
    /// (<c>PublicWebhook</c> → <see cref="NoeRequestSurface.Public"/>, <c>Loopback</c> → <see cref="NoeRequestSurface.Loopback"/>).
    /// Unset means <see cref="NoeRequestSurface.Private"/>, so webhook paths stay closed until the host says otherwise.
    /// </summary>
    public Func<HttpContext, NoeRequestSurface>? ResolveSurface { get; set; }

    /// <summary>Resolve the source mesh IP to a peer through <see cref="IMeshProvider"/> for session peer binding (§8.2 hardening).</summary>
    public bool ResolveMeshPeer { get; set; }

    /// <summary>When set, unauthenticated top-level HTML navigations are redirected here instead of receiving 401.</summary>
    public string? LoginPath { get; set; } = "/auth/login";

    /// <summary>
    /// The workspace a session request acts in (for example from the listener, the route or the host's single
    /// workspace). Membership is always verified against the identity store; <see langword="null"/> leaves the principal
    /// without workspace privileges. Unset: the user's only active membership, if it has exactly one.
    /// </summary>
    public Func<HttpContext, DeviceSession, WorkspaceId?>? ResolveWorkspace { get; set; }
}

/// <summary>
/// Request gate in front of every Noe endpoint: <c>Host</c> allow-list (DNS rebinding, 421), same-origin <c>Origin</c>
/// and <c>X-Noe-Csrf</c> on unsafe methods (403), and the device-session cookie (401).
/// A resolved session is attached to <see cref="HttpContext.Items"/>; read it with <see cref="NoeHostGuards.GetNoeSession"/>.
/// Its principal (<see cref="NoeHostGuards.GetNoePrincipal"/>) is resolved through
/// <see cref="IdentitySessionService.ResolvePrincipalAsync"/>: bound to a workspace (with the stored membership role) only
/// when the workspace is known and the membership is active, otherwise holding no workspace privileges.
/// Nothing here logs cookies, tokens, codes or request paths (paths can carry invite tokens).
/// </summary>
public sealed partial class NoeHostGuardsMiddleware
{
    private const string SecFetchSiteHeader = "Sec-Fetch-Site";

    private readonly RequestDelegate _next;
    private readonly HostOriginCsrfGuard _guard;
    private readonly NoeHostGuardsMiddlewareOptions _options;
    private readonly IDeviceSessionTokenService? _sessions;
    private readonly IMeshProvider? _mesh;
    private readonly ILogger _logger;
    private readonly IdentitySessionService? _identity;
    private readonly IIdentityStore? _store;
    private readonly TimeProvider _time;

    /// <param name="identity">Resolves workspace-bound principals; defaults to <paramref name="sessions"/> when that is the identity service.</param>
    /// <param name="store">Finds a user's single active membership when <see cref="NoeHostGuardsMiddlewareOptions.ResolveWorkspace"/> is unset.</param>
    /// <param name="time">Clock used to check session expiration against the identity store; defaults to <see cref="TimeProvider.System"/>.</param>
    public NoeHostGuardsMiddleware(
        RequestDelegate next,
        HostOriginCsrfGuard guard,
        NoeHostGuardsMiddlewareOptions options,
        IDeviceSessionTokenService? sessions = null,
        IMeshProvider? mesh = null,
        ILogger<NoeHostGuardsMiddleware>? logger = null,
        IdentitySessionService? identity = null,
        IIdentityStore? store = null,
        TimeProvider? time = null)
    {
        ArgumentNullException.ThrowIfNull(next);
        ArgumentNullException.ThrowIfNull(guard);
        ArgumentNullException.ThrowIfNull(options);
        _next = next;
        _guard = guard;
        _options = options;
        _sessions = sessions;
        _mesh = mesh;
        _logger = logger ?? NullLogger<NoeHostGuardsMiddleware>.Instance;
        _identity = identity ?? sessions as IdentitySessionService;
        _store = store;
        _time = time ?? TimeProvider.System;
    }

    public async Task InvokeAsync(HttpContext context)
    {
        ArgumentNullException.ThrowIfNull(context);
        var request = context.Request;
        var remote = context.Connection.RemoteIpAddress;
        if (remote is not null && remote.IsIPv4MappedToIPv6)
        {
            remote = remote.MapToIPv4();
        }

        var guardOptions = _guard.Options;

        // Only marked POST endpoints can validate a native form instead of a CSRF header.
        // The endpoint must do this after the claims bridge has populated HttpContext.User.
        bool nativeForm = request.HasFormContentType && HttpMethods.IsPost(request.Method)
            && context.GetEndpoint()?.Metadata.GetMetadata<NoeAuthForm>() is not null;
        var extendedConnect = context.Features.Get<Microsoft.AspNetCore.Http.Features.IHttpExtendedConnectFeature>();
        bool websocket = context.WebSockets.IsWebSocketRequest
            || (extendedConnect is { IsExtendedConnect: true }
                && string.Equals(extendedConnect.Protocol, "websocket", StringComparison.OrdinalIgnoreCase))
            || (HttpMethods.IsGet(request.Method)
                && request.Headers.Upgrade.Any(value => string.Equals(value, "websocket", StringComparison.OrdinalIgnoreCase)));
        var decision = _guard.Evaluate(new HostGuardRequest(
            request.Method,
            string.IsNullOrEmpty(request.Path.Value) ? "/" : request.Path.Value,
            request.Scheme,
            request.Headers.Host.ToString(),
            NullIfEmpty(request.Headers.Origin.ToString()),
            _options.ResolveSurface?.Invoke(context) ?? NoeRequestSurface.Private,
            remote is not null && IPAddress.IsLoopback(remote),
            NullIfEmpty(request.Headers[guardOptions.CsrfHeaderName].ToString()),
            NullIfEmpty(request.Headers[SecFetchSiteHeader].ToString()),
            websocket,
            nativeForm));

        if (!decision.Allowed)
        {
            Log.Rejected(_logger, decision.Verdict, request.Method);
            EndWith(context, decision.StatusCode);
            return;
        }

        if (decision.Session == SessionRequirement.None)
        {
            if (decision.AnonymousDemo)
                context.Items[NoeHostGuards.AnonymousDemoKey] = true;
            await _next(context);
            return;
        }

        DeviceSession? session = null;
        Principal? principal = null;
        string cookieName = NoeHostGuards.SessionCookieNameFor(request.IsHttps, guardOptions);
        // Without a session service nothing can be authenticated (fail closed), but the cookie is left alone.
        if (_sessions is not null && request.Cookies.TryGetValue(cookieName, out var token) && !string.IsNullOrEmpty(token))
        {
            var result = await _sessions.AuthenticateSessionTokenAsync(
                token,
                IdentityTokens.ComputeUserAgentDigest(request.Headers.UserAgent.ToString()),
                await ResolvePeerAsync(remote, context.RequestAborted),
                context.RequestAborted);
            if (result.IsSuccess)
            {
                session = result.Value;
                principal = await ResolvePrincipalAsync(context, session, context.RequestAborted);
                if (principal is null)
                    session = null;
            }

            if (session is null)
            {
                Log.SessionRejected(_logger);
                // Keep the preference through reauthentication. Login revalidates it for the new session.
                NoeHostGuards.DeleteSessionCookie(context, guardOptions, clearWorkspace: false);
            }
        }

        if (session is not null && principal is not null)
        {
            if (context.Items.ContainsKey(NoeHostGuards.ChooseWorkspaceKey))
            {
                context.Response.Headers.CacheControl = "no-store";
                var next = RequestedPath(request);
                context.Response.Redirect(next == "/" ? "/auth/workspaces" : "/auth/workspaces" + QueryString.Create("next", next));
                return;
            }
            context.Items[NoeHostGuards.SessionKey] = session;
            context.Items[NoeHostGuards.PrincipalKey] = principal;
        }
        else if (decision.Session == SessionRequirement.Required)
        {
            await UnauthenticatedAsync(context);
            return;
        }
        else if (decision.AnonymousDemo)
        {
            context.Items[NoeHostGuards.AnonymousDemoKey] = true;
        }

        await _next(context);
    }

    /// <summary>
    /// The principal <paramref name="session"/> acts as: bound to the request's workspace with its stored membership role
    /// when that workspace is known and the membership is active; otherwise without workspace privileges (fail closed).
    /// <see langword="null"/> when the identity store no longer accepts the session.
    /// </summary>
    private async ValueTask<Principal?> ResolvePrincipalAsync(HttpContext context, DeviceSession session, CancellationToken ct)
    {
        if (_identity is null)
            return IdentitySessionService.ToPrincipal(session); // no membership source: no workspace privileges

        if (_store is not null)
        {
            WorkspaceId? explicitTarget = _options.ResolveWorkspace?.Invoke(context, session);
            bool hasResolver = _options.ResolveWorkspace is not null;
            WorkspaceId? selected = hasResolver ? null : NoeHostGuards.SelectedWorkspace(context);
            bool canPromptWorkspace = !hasResolver
                && !context.Request.Path.StartsWithSegments("/auth")
                && IsHtmlNavigation(context.Request);

            var resolved = await _store.ExecuteAsync<(Principal? Principal, bool ChooseWorkspace, bool MembershipMissing)>(tx =>
            {
                DateTimeOffset now = _time.GetUtcNow();
                var record = tx.FindSession(session.SessionId);
                if (record is null || record.Session.UserId != session.UserId
                    || record.Session.RevokedAt is not null
                    || now >= record.Session.ExpiresAt
                    || now >= record.AbsoluteExpiresAt)
                {
                    return (Principal: (Principal?)null, ChooseWorkspace: false, MembershipMissing: false);
                }

                if (tx.FindUser(session.UserId) is not { Account.DisabledAt: null } user)
                    return (null, false, false);

                var principal = IdentitySessionService.ToPrincipal(record.Session) with { IsInstanceAdmin = user.IsInstanceAdmin };
                if (hasResolver)
                {
                    if (explicitTarget is { } workspace && workspace != default)
                    {
                        if (tx.FindWorkspace(workspace) is not null
                            && tx.FindMember(workspace, session.UserId) is { RemovedAt: null } member)
                        {
                            return (principal with { WorkspaceId = workspace, WorkspaceRole = member.Role }, false, false);
                        }

                        return (principal, false, true);
                    }

                    return (principal, false, false);
                }

                WorkspaceMember? sole = null;
                WorkspaceMember? matched = null;
                int validWorkspaces = 0;
                HashSet<WorkspaceId>? seen = null;
                foreach (var membership in tx.ListMemberships(session.UserId))
                {
                    if (membership.UserId != session.UserId || membership.RemovedAt is not null)
                        continue;
                    if (tx.FindWorkspace(membership.WorkspaceId) is null)
                        continue;

                    if (validWorkspaces == 0)
                    {
                        sole = membership;
                        validWorkspaces = 1;
                    }
                    else if (sole!.WorkspaceId != membership.WorkspaceId)
                    {
                        seen ??= [sole.WorkspaceId];
                        if (seen.Add(membership.WorkspaceId))
                            validWorkspaces++;
                    }

                    if (selected is { } cookieWorkspace && membership.WorkspaceId == cookieWorkspace)
                        matched = membership;
                }

                var active = validWorkspaces == 1 ? sole : matched;
                if (active is not null)
                    return (principal with { WorkspaceId = active.WorkspaceId, WorkspaceRole = active.Role }, false, false);

                return (principal, validWorkspaces > 1 && canPromptWorkspace, false);
            }, ct);

            if (resolved.MembershipMissing)
                Log.WorkspaceMembershipMissing(_logger);
            if (resolved.ChooseWorkspace)
                context.Items[NoeHostGuards.ChooseWorkspaceKey] = true;
            return resolved.Principal;
        }

        WorkspaceId? target = _options.ResolveWorkspace is { } resolve
            ? resolve(context, session)
            : NoeHostGuards.SelectedWorkspace(context);
        if (target is { } targetWorkspace && targetWorkspace != default)
        {
            var scoped = await _identity.ResolvePrincipalAsync(session, targetWorkspace, ct);
            if (scoped.IsSuccess)
                return scoped.Value;
            if (scoped.Error.Code != NoeErrorCode.NotFound)
                return null; // the session itself was refused
            Log.WorkspaceMembershipMissing(_logger);
        }

        var unscoped = await _identity.ResolvePrincipalAsync(session, null, ct);
        return unscoped.IsSuccess ? unscoped.Value : null;
    }

    private async ValueTask<PeerId?> ResolvePeerAsync(IPAddress? remote, CancellationToken ct)
    {
        if (!_options.ResolveMeshPeer || _mesh is null || remote is null)
            return null;

        var address = remote.IsIPv4MappedToIPv6 ? remote.MapToIPv4() : remote;
        if (IPAddress.IsLoopback(address))
            return null;

        try
        {
            var identity = await _mesh.ResolvePeerByAddressAsync(address, ct);
            return identity?.Peer.PeerId;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            // Unresolvable peers fall back to the session's own binding rules (rejected when binding is enforced).
            Log.MeshResolveFailed(_logger, ex);
            return null;
        }
    }

    private static bool IsHtmlNavigation(HttpRequest request) =>
        HttpMethods.IsGet(request.Method)
            && !request.Path.StartsWithSegments("/cmd") && !request.Path.StartsWithSegments("/api")
            && !request.Path.StartsWithSegments("/stream") && !request.Path.StartsWithSegments("/frag")
            && !request.Path.StartsWithSegments("/_blazor") && !request.Path.StartsWithSegments("/hubs")
            && !request.Path.StartsWithSegments("/ws")
            && !request.HttpContext.WebSockets.IsWebSocketRequest
            && request.GetTypedHeaders().Accept?.Any(a => a.Quality != 0 && a.MediaType.Equals("text/html", StringComparison.OrdinalIgnoreCase)) == true;

    private async Task UnauthenticatedAsync(HttpContext context)
    {
        var request = context.Request;
        if (_options.LoginPath is { Length: > 0 } && IsHtmlNavigation(request))
        {
            context.Response.Headers.CacheControl = "no-store";
            var setup = _identity is not null && !await _identity.HasUsersAsync(context.RequestAborted);
            context.Response.Redirect(setup ? "/auth/setup" : _options.LoginPath + QueryString.Create("next", RequestedPath(request)));
            return;
        }

        EndWith(context, StatusCodes.Status401Unauthorized);
        context.Response.ContentType = "application/json";
        await context.Response.WriteAsync("""{"error":"authentication_required"}""", context.RequestAborted);
    }

    private static string RequestedPath(HttpRequest request) =>
        (request.PathBase + request.Path).ToUriComponent() + request.QueryString.ToUriComponent();

    private static void EndWith(HttpContext context, int statusCode)
    {
        context.Response.StatusCode = statusCode;
        context.Response.Headers.CacheControl = "no-store";
    }

    private static string? NullIfEmpty(string? value) => string.IsNullOrEmpty(value) ? null : value;

    private static partial class Log
    {
        [LoggerMessage(EventId = 1, Level = LogLevel.Information, Message = "Request rejected by host guard: {Verdict} ({Method}).")]
        public static partial void Rejected(ILogger logger, HostGuardVerdict verdict, string method);

        [LoggerMessage(EventId = 2, Level = LogLevel.Information, Message = "Session cookie rejected; cookie cleared.")]
        public static partial void SessionRejected(ILogger logger);

        [LoggerMessage(EventId = 3, Level = LogLevel.Warning, Message = "Mesh peer resolution failed.")]
        public static partial void MeshResolveFailed(ILogger logger, Exception exception);

        [LoggerMessage(EventId = 4, Level = LogLevel.Information, Message = "Session has no active membership in the request's workspace; acting without workspace privileges.")]
        public static partial void WorkspaceMembershipMissing(ILogger logger);
    }
}

/// <summary>Session accessors and cookie helpers shared by the guard middleware and the sign-in / bootstrap endpoints.</summary>
public static class NoeHostGuards
{
    internal static readonly object SessionKey = new();
    internal static readonly object PrincipalKey = new();
    internal static readonly object AnonymousDemoKey = new();

    internal static readonly object ChooseWorkspaceKey = new();

    internal static ValueTask<WorkspaceDescriptor[]> WorkspacesAsync(IIdentityStore store, UserId user, CancellationToken ct) =>
        store.ExecuteAsync(tx => tx.ListMemberships(user)
            .Where(m => m.UserId == user && m.RemovedAt is null)
            .Select(m => m.WorkspaceId).Distinct().Select(tx.FindWorkspace).OfType<WorkspaceDescriptor>()
            .OrderBy(w => w.Name, StringComparer.OrdinalIgnoreCase).ToArray(), ct);

    private const string HostPrefix = "__Host-";

    private static string WorkspaceCookie(HttpContext context) =>
        context.Request.IsHttps ? "__Host-noe_ws" : "noe_ws";

    private static string LegacyWorkspaceCookie(HttpContext context) =>
        context.Request.IsHttps ? "__Host-noe_workspace" : "noe_workspace";

    public static WorkspaceId? SelectedWorkspace(HttpContext context) =>
        WorkspaceId.TryParse(context.Request.Cookies[WorkspaceCookie(context)] ?? context.Request.Cookies[LegacyWorkspaceCookie(context)], out var id) ? id : null;

    internal static void SelectWorkspace(HttpContext context, WorkspaceId? workspace)
    {
        var options = new CookieOptions
        {
            HttpOnly = true, Secure = context.Request.IsHttps, SameSite = SameSiteMode.Strict, Path = "/", IsEssential = true,
        };
        if (context.Request.Cookies.ContainsKey(LegacyWorkspaceCookie(context)))
            context.Response.Cookies.Delete(LegacyWorkspaceCookie(context), options);
        if (workspace is { } id)
        {
            // Outlives the browser session like the session cookie does, so a restart reopens the same workspace instead of
            // the picker. It grants nothing: membership is checked on every request.
            options.MaxAge = TimeSpan.FromDays(365);
            context.Response.Cookies.Append(WorkspaceCookie(context), id.Value, options);
        }
        else if (context.Request.Cookies.ContainsKey(WorkspaceCookie(context)))
            context.Response.Cookies.Delete(WorkspaceCookie(context), options);
    }

    /// <summary>The session resolved for this request, or <see langword="null"/> when anonymous.</summary>
    public static DeviceSession? GetNoeSession(this HttpContext context)
    {
        ArgumentNullException.ThrowIfNull(context);
        return context.Items.TryGetValue(SessionKey, out var value) ? value as DeviceSession : null;
    }

    /// <summary>The user principal for this request's session, or <see langword="null"/> when anonymous.</summary>
    public static Principal? GetNoePrincipal(this HttpContext context)
    {
        ArgumentNullException.ThrowIfNull(context);
        return context.Items.TryGetValue(PrincipalKey, out var value) ? value as Principal : null;
    }

    /// <summary>True when the request was let through only by <see cref="NoeHostGuardOptions.AllowAnonymousLoopbackDemo"/>.</summary>
    public static bool IsNoeAnonymousDemo(this HttpContext context)
    {
        ArgumentNullException.ThrowIfNull(context);
        return context.Items.TryGetValue(AnonymousDemoKey, out var value) && value is true;
    }

    /// <summary><c>__Host-noe_session</c> over HTTPS (§8.2), plain <c>noe_session</c> over loopback http.</summary>
    public static string SessionCookieNameFor(bool isHttps, NoeHostGuardOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        return isHttps ? HostPrefix + options.SessionCookieName : options.SessionCookieName;
    }

    /// <summary>
    /// Sets the session cookie: <c>HttpOnly; SameSite=Strict; Path=/</c>, plus <c>Secure</c> and the <c>__Host-</c>
    /// prefix over HTTPS, expiring at the session's absolute end. Bootstrap/sign-in endpoints should compute the
    /// user-agent digest server-side with <see cref="IdentityTokens.ComputeUserAgentDigest"/> before opening the session.
    /// </summary>
    public static void AppendSessionCookie(HttpContext context, IssuedDeviceSession issued, NoeHostGuardOptions options)
    {
        ArgumentNullException.ThrowIfNull(context);
        ArgumentNullException.ThrowIfNull(issued);
        SelectWorkspace(context, issued.WorkspaceId);
        bool https = context.Request.IsHttps;
        context.Response.Cookies.Append(SessionCookieNameFor(https, options), issued.Token, new CookieOptions
        {
            HttpOnly = true,
            Secure = https,
            SameSite = SameSiteMode.Strict,
            Path = "/",
            Expires = issued.AbsoluteExpiresAt,
            IsEssential = true,
        });
        context.Response.Headers.CacheControl = "no-store";
    }

    /// <summary>Expires the session cookie for this request's scheme.</summary>
    public static void DeleteSessionCookie(HttpContext context, NoeHostGuardOptions options) =>
        DeleteSessionCookie(context, options, clearWorkspace: true);

    internal static void DeleteSessionCookie(HttpContext context, NoeHostGuardOptions options, bool clearWorkspace)
    {
        ArgumentNullException.ThrowIfNull(context);
        if (clearWorkspace) SelectWorkspace(context, null);
        bool https = context.Request.IsHttps;
        context.Response.Cookies.Delete(SessionCookieNameFor(https, options), new CookieOptions
        {
            HttpOnly = true,
            Secure = https,
            SameSite = SameSiteMode.Strict,
            Path = "/",
        });
    }
}

/// <summary>POST endpoints which validate ASP.NET antiforgery tokens for native forms.</summary>
internal sealed class NoeAuthForm;

public static class NoeHostGuardsApplicationBuilderExtensions
{
    /// <summary>
    /// Adds <see cref="NoeHostGuardsMiddleware"/>. Register <c>AddNoeIdentitySessions(...)</c> first; without a
    /// <see cref="HostOriginCsrfGuard"/> registration the guard starts with an empty host allow-list and rejects everything.
    /// Place it after listener scoping and before endpoints and static files.
    /// </summary>
    public static IApplicationBuilder UseNoeHostGuards(this IApplicationBuilder app, Action<NoeHostGuardsMiddlewareOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(app);
        var services = app.ApplicationServices;
        var options = new NoeHostGuardsMiddlewareOptions();
        configure?.Invoke(options);

        var guard = services.GetService<HostOriginCsrfGuard>()
            ?? new HostOriginCsrfGuard(services.GetService<IOptions<NoeHostGuardOptions>>()?.Value ?? new NoeHostGuardOptions());
        var middleware = new Func<RequestDelegate, RequestDelegate>(next => new NoeHostGuardsMiddleware(
            next,
            guard,
            options,
            services.GetService<IDeviceSessionTokenService>(),
            services.GetService<IMeshProvider>(),
            services.GetService<ILogger<NoeHostGuardsMiddleware>>(),
            services.GetService<IdentitySessionService>(),
            services.GetService<IIdentityStore>(),
            services.GetService<TimeProvider>()).InvokeAsync);
        return app.Use(middleware);
    }
}
