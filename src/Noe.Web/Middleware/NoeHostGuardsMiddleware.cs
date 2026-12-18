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
    public string? LoginPath { get; set; }
}

/// <summary>
/// Request gate in front of every Noe endpoint: <c>Host</c> allow-list (DNS rebinding, 421), same-origin <c>Origin</c>
/// and <c>Datastar-Request</c>/<c>X-Noe-Csrf</c> on unsafe methods (403), and the device-session cookie (401).
/// A resolved session is attached to <see cref="HttpContext.Items"/>; read it with <see cref="NoeHostGuards.GetNoeSession"/>.
/// Nothing here logs cookies, tokens, codes or request paths (paths can carry invite tokens).
/// </summary>
public sealed partial class NoeHostGuardsMiddleware
{
    private const string DatastarRequestHeader = "Datastar-Request";
    private const string SecFetchSiteHeader = "Sec-Fetch-Site";

    private readonly RequestDelegate _next;
    private readonly HostOriginCsrfGuard _guard;
    private readonly NoeHostGuardsMiddlewareOptions _options;
    private readonly IDeviceSessionTokenService? _sessions;
    private readonly IMeshProvider? _mesh;
    private readonly ILogger _logger;

    public NoeHostGuardsMiddleware(
        RequestDelegate next,
        HostOriginCsrfGuard guard,
        NoeHostGuardsMiddlewareOptions options,
        IDeviceSessionTokenService? sessions = null,
        IMeshProvider? mesh = null,
        ILogger<NoeHostGuardsMiddleware>? logger = null)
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

        var decision = _guard.Evaluate(new HostGuardRequest(
            request.Method,
            string.IsNullOrEmpty(request.Path.Value) ? "/" : request.Path.Value,
            request.Scheme,
            request.Headers.Host.ToString(),
            NullIfEmpty(request.Headers.Origin.ToString()),
            _options.ResolveSurface?.Invoke(context) ?? NoeRequestSurface.Private,
            remote is not null && IPAddress.IsLoopback(remote),
            NullIfEmpty(request.Headers[DatastarRequestHeader].ToString()),
            NullIfEmpty(request.Headers[guardOptions.CsrfHeaderName].ToString()),
            NullIfEmpty(request.Headers[SecFetchSiteHeader].ToString()),
            context.WebSockets.IsWebSocketRequest));

        if (!decision.Allowed)
        {
            Log.Rejected(_logger, decision.Verdict, request.Method);
            EndWith(context, decision.StatusCode);
            return;
        }

        if (decision.Session == SessionRequirement.None)
        {
            await _next(context);
            return;
        }

        DeviceSession? session = null;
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
            }
            else
            {
                Log.SessionRejected(_logger);
                NoeHostGuards.DeleteSessionCookie(context, guardOptions);
            }
        }

        if (session is not null)
        {
            context.Items[NoeHostGuards.SessionKey] = session;
            context.Items[NoeHostGuards.PrincipalKey] = IdentitySessionService.ToPrincipal(session);
        }
        else if (decision.Session == SessionRequirement.Required)
        {
            Unauthenticated(context);
            return;
        }
        else if (decision.AnonymousDemo)
        {
            context.Items[NoeHostGuards.AnonymousDemoKey] = true;
        }

        await _next(context);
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

    private void Unauthenticated(HttpContext context)
    {
        var request = context.Request;
        bool navigation = _options.LoginPath is { Length: > 0 }
            && HttpMethods.IsGet(request.Method)
            && request.Headers[DatastarRequestHeader].Count == 0
            && request.Headers.Accept.ToString().Contains("text/html", StringComparison.OrdinalIgnoreCase);
        if (navigation)
        {
            context.Response.Headers.CacheControl = "no-store";
            context.Response.Redirect(_options.LoginPath!);
            return;
        }

        EndWith(context, StatusCodes.Status401Unauthorized);
    }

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
    }
}

/// <summary>Session accessors and cookie helpers shared by the guard middleware and the sign-in / bootstrap endpoints.</summary>
public static class NoeHostGuards
{
    internal static readonly object SessionKey = new();
    internal static readonly object PrincipalKey = new();
    internal static readonly object AnonymousDemoKey = new();

    private const string HostPrefix = "__Host-";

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
    public static void DeleteSessionCookie(HttpContext context, NoeHostGuardOptions options)
    {
        ArgumentNullException.ThrowIfNull(context);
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
            services.GetService<ILogger<NoeHostGuardsMiddleware>>()).InvokeAsync);
        return app.Use(middleware);
    }
}
