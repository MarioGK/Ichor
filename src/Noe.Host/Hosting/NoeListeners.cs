using Microsoft.AspNetCore.Connections.Features;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Server.Kestrel.Core;
using Noe.Host.Config;

namespace Noe.Host.Hosting;

/// <summary>Which Kestrel listener accepted a connection.</summary>
public enum NoeListenerKind
{
    /// <summary>UI, SSE, commands, uploads, PTY and health. Mesh source ranges only.</summary>
    PrivateUi,

    /// <summary>Webhook ingress: <c>/hooks/*</c> (plus <c>/s/*</c> when public sharing is on). Nothing else.</summary>
    PublicWebhook,

    /// <summary>Desktop shell loopback (HTTP/1.1). Same surface as <see cref="PrivateUi"/>.</summary>
    Loopback,
}

/// <summary>One Kestrel endpoint derived from configuration.</summary>
/// <param name="Kind">The listener's role.</param>
/// <param name="Endpoint">Bind address.</param>
/// <param name="Protocols">HTTP protocols offered.</param>
/// <param name="MaxRequestBodyBytes">Request-body cap applied to every request on this listener.</param>
public sealed record NoeListenerDescriptor(NoeListenerKind Kind, NoeListenEndpoint Endpoint, HttpProtocols Protocols, long MaxRequestBodyBytes);

/// <summary>Listener layout and per-request listener scoping.</summary>
public static class NoeListeners
{
    public const string HooksPathPrefix = "/hooks";
    public const string SharePathPrefix = "/s";

    private static readonly object ListenerItemKey = typeof(NoeListenerKind);

    /// <summary>
    /// The listeners <paramref name="config"/> asks for: the private UI listener always, the public webhook
    /// listener when <c>web.public_listen</c> is set, and the loopback listener when <c>web.loopback_port</c> is non-zero.
    /// HTTP/2 needs TLS (ALPN), so plain-http listeners offer HTTP/1.1 only.
    /// </summary>
    public static IReadOnlyList<NoeListenerDescriptor> Describe(NoeConfig config)
    {
        ArgumentNullException.ThrowIfNull(config);
        var web = config.Web;
        var result = new List<NoeListenerDescriptor>(3);

        var privateEndpoint = NoeListenEndpoint.Parse(web.PrivateListen);
        var privateProtocols = !privateEndpoint.IsHttps
            ? HttpProtocols.Http1
            : web.Protocols == NoeHttpProtocols.Http1AndHttp2AndHttp3 ? HttpProtocols.Http1AndHttp2AndHttp3 : HttpProtocols.Http1AndHttp2;
        result.Add(new NoeListenerDescriptor(NoeListenerKind.PrivateUi, privateEndpoint, privateProtocols, web.MaxRequestBodyBytes));

        if (!string.IsNullOrEmpty(web.PublicListen))
        {
            var publicEndpoint = NoeListenEndpoint.Parse(web.PublicListen);
            var publicProtocols = publicEndpoint.IsHttps ? HttpProtocols.Http1AndHttp2 : HttpProtocols.Http1;
            result.Add(new NoeListenerDescriptor(NoeListenerKind.PublicWebhook, publicEndpoint, publicProtocols, config.GitHub.WebhookMaxBodyBytes));
        }

        if (web.LoopbackPort is { } loopback and > 0)
        {
            result.Add(new NoeListenerDescriptor(
                NoeListenerKind.Loopback,
                new NoeListenEndpoint("http", "127.0.0.1", loopback),
                HttpProtocols.Http1,
                web.MaxRequestBodyBytes));
        }

        return result;
    }

    /// <summary>The listener that accepted this request (<see cref="NoeListenerKind.PrivateUi"/> outside Kestrel, e.g. TestServer).</summary>
    /// <remarks>
    /// Security decisions must use <see cref="TryGetNoeListener"/>: this convenience overload cannot tell an untagged
    /// connection from the private listener.
    /// </remarks>
    public static NoeListenerKind GetNoeListener(this HttpContext context) => context.TryGetNoeListener() ?? NoeListenerKind.PrivateUi;

    /// <summary>
    /// The Noe listener that accepted this request, or <see langword="null"/> when the connection was not tagged by
    /// <see cref="TagConnections"/>: a request outside Kestrel (e.g. TestServer) or one on a listener Noe did not
    /// configure. An untagged connection is never trusted as private.
    /// </summary>
    public static NoeListenerKind? TryGetNoeListener(this HttpContext context)
    {
        ArgumentNullException.ThrowIfNull(context);
        var items = context.Features.Get<IConnectionItemsFeature>()?.Items;
        return items is not null && items.TryGetValue(ListenerItemKey, out var value) && value is NoeListenerKind kind
            ? kind
            : null;
    }

    /// <summary>
    /// A real server connection (it carries connection items) that no Noe listener tagged: a listener added outside
    /// <see cref="Describe"/>, e.g. through <c>Kestrel:Endpoints</c> or hosting URLs.
    /// </summary>
    internal static bool IsUntaggedServerConnection(HttpContext context) =>
        context.Features.Get<IConnectionItemsFeature>() is not null && context.TryGetNoeListener() is null;

    /// <summary>Tags every connection accepted by <paramref name="listenOptions"/> with <paramref name="kind"/>.</summary>
    internal static void TagConnections(ListenOptions listenOptions, NoeListenerKind kind) =>
        listenOptions.Use(next => connection =>
        {
            connection.Items[ListenerItemKey] = kind;
            return next(connection);
        });

    /// <summary>
    /// Enforces listener separation: the public listener serves only <c>/hooks/*</c> (and <c>/s/*</c> when
    /// <c>share.public_route</c> is on) with the webhook body cap; the private listeners never serve <c>/hooks/*</c>;
    /// a server connection no Noe listener tagged serves nothing. Everything else is a plain 404, so the public
    /// listener reveals nothing about the UI.
    /// </summary>
    internal static RequestDelegate ScopeMiddleware(RequestDelegate next, NoeConfig config, IReadOnlyList<NoeListenerDescriptor> listeners)
    {
        var publicBodyLimit = listeners.FirstOrDefault(l => l.Kind == NoeListenerKind.PublicWebhook)?.MaxRequestBodyBytes
            ?? config.GitHub.WebhookMaxBodyBytes;
        var publicShares = config.Share.PublicRoute;

        return context =>
        {
            // Every Noe listener tags its connections; anything else reached Kestrel some other way and serves nothing.
            if (IsUntaggedServerConnection(context))
            {
                context.Response.StatusCode = StatusCodes.Status404NotFound;
                return Task.CompletedTask;
            }

            var path = context.Request.Path;
            if (context.GetNoeListener() == NoeListenerKind.PublicWebhook)
            {
                var allowed = path.StartsWithSegments(HooksPathPrefix, StringComparison.Ordinal)
                    || (publicShares && path.StartsWithSegments(SharePathPrefix, StringComparison.Ordinal));
                if (!allowed)
                {
                    context.Response.StatusCode = StatusCodes.Status404NotFound;
                    return Task.CompletedTask;
                }

                if (context.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } bodySize)
                {
                    bodySize.MaxRequestBodySize = publicBodyLimit;
                }
            }
            else if (path.StartsWithSegments(HooksPathPrefix, StringComparison.OrdinalIgnoreCase))
            {
                context.Response.StatusCode = StatusCodes.Status404NotFound;
                return Task.CompletedTask;
            }

            return next(context);
        };
    }
}
