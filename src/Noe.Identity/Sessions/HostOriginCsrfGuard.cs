using System.Globalization;
using System.Net;
using System.Net.Sockets;

namespace Noe.Identity.Sessions;

/// <summary>Which listener a request arrived on (mirrors the host's listener split).</summary>
public enum NoeRequestSurface
{
    /// <summary>Private UI listener (mesh only).</summary>
    Private,

    /// <summary>Desktop shell loopback listener. Same surface as <see cref="Private"/>.</summary>
    Loopback,

    /// <summary>Public webhook listener: only <see cref="NoeHostGuardOptions.PublicPathPrefixes"/> are served.</summary>
    Public,
}

/// <summary>Configuration for <see cref="HostOriginCsrfGuard"/>. Every list starts fail-closed: no host is trusted until configured.</summary>
public sealed class NoeHostGuardOptions
{
    /// <summary>Cookie carrying the device session token over plain-http loopback (§8.2).</summary>
    public const string DefaultSessionCookieName = "noe_session";

    /// <summary>Custom CSRF header required on unsafe AJAX/fetch/SignalR requests (§18.4).</summary>
    public const string DefaultCsrfHeaderName = "X-Noe-Csrf";

    /// <summary>
    /// Hostnames the private and loopback listeners answer to, as <c>host</c> (any port) or <c>host:port</c>; IPv6 as
    /// <c>[::1]:18400</c>. Matching is case-insensitive. An empty list rejects every request (DNS-rebinding defense).
    /// </summary>
    public IList<string> AllowedHosts { get; } = [];

    /// <summary>Hostnames the public webhook listener answers to. Empty rejects every public request.</summary>
    public IList<string> PublicHosts { get; } = [];

    /// <summary>
    /// Extra exact origins (<c>scheme://host[:port]</c>) accepted on unsafe requests besides the request's own origin,
    /// e.g. a TLS-terminating proxy's public origin.
    /// </summary>
    public IList<string> TrustedOrigins { get; } = [];

    /// <summary>Private-surface paths reachable without a session (any method; Origin and CSRF checks still apply).</summary>
    public IList<string> AnonymousPathPrefixes { get; } = ["/auth/bootstrap", "/auth/login", "/auth/setup", "/auth/invite"];

    /// <summary>Static assets reachable without a session by <c>GET</c>/<c>HEAD</c>.</summary>
    public IList<string> StaticPathPrefixes { get; } =
        ["/fonts", "/css", "/js", "/icons", "/vendor/monaco", "/_framework", "/_content", "/manifest.webmanifest", "/sw.js", "/offline.html"];

    /// <summary>Health endpoints: <c>GET</c>/<c>HEAD</c> bypass every check, so probes work with any <c>Host</c>.</summary>
    public IList<string> HealthPaths { get; } = ["/_noe/livez", "/_noe/readyz"];

    /// <summary>
    /// The only paths the public listener serves. They carry their own authentication (HMAC signatures), so they skip
    /// sessions, Origin and CSRF checks. Add <c>/s</c> when public snapshot links are enabled.
    /// </summary>
    public IList<string> PublicPathPrefixes { get; } = ["/hooks"];

    /// <summary>Base cookie name. Over HTTPS the middleware reads <c>__Host-</c> + this name first (§8.2).</summary>
    public string SessionCookieName { get; set; } = DefaultSessionCookieName;

    public string CsrfHeaderName { get; set; } = DefaultCsrfHeaderName;

    /// <summary>
    /// Unsafe requests without an <c>Origin</c> header are rejected (browsers always send it on non-GET requests).
    /// When turned off, a present <c>Sec-Fetch-Site</c> must still say <c>same-origin</c>.
    /// </summary>
    public bool RequireOriginOnUnsafeMethods { get; set; } = true;

    /// <summary>
    /// Explicit <c>--demo</c> mode only: loopback connections addressed to a loopback host may use the private surface
    /// without a session. Defaults to <see langword="false"/> (fail closed).
    /// </summary>
    public bool AllowAnonymousLoopbackDemo { get; set; }

    /// <summary>Adds <c>127.0.0.1</c>, <c>localhost</c> and <c>[::1]</c> on <paramref name="port"/> to <see cref="AllowedHosts"/> (desktop shell, §18.8).</summary>
    public NoeHostGuardOptions AddLoopbackHosts(int port)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(port, 1);
        ArgumentOutOfRangeException.ThrowIfGreaterThan(port, 65535);
        string p = port.ToString(CultureInfo.InvariantCulture);
        AllowedHosts.Add($"127.0.0.1:{p}");
        AllowedHosts.Add($"localhost:{p}");
        AllowedHosts.Add($"[::1]:{p}");
        return this;
    }
}

/// <summary>Everything the guard looks at, captured from one HTTP request.</summary>
/// <param name="Method">HTTP method.</param>
/// <param name="Path">Decoded request path (as routing sees it).</param>
/// <param name="Scheme"><c>http</c> or <c>https</c>, as the listener accepted it.</param>
/// <param name="Host">Raw <c>Host</c> header (HTTP/2 <c>:authority</c>).</param>
/// <param name="Origin">Raw <c>Origin</c> header.</param>
/// <param name="Surface">Listener that accepted the connection.</param>
/// <param name="IsLoopbackConnection">The TCP peer address is loopback.</param>
/// <param name="CsrfToken">Raw value of <see cref="NoeHostGuardOptions.CsrfHeaderName"/>.</param>
/// <param name="SecFetchSite">Raw <c>Sec-Fetch-Site</c> header.</param>
/// <param name="IsWebSocketUpgrade">A WebSocket handshake (cross-site WebSocket hijacking needs the Origin check too).</param>
/// <param name="ValidatesFormToken">The selected endpoint validates a native form token after session resolution.</param>
public sealed record HostGuardRequest(
    string Method,
    string Path,
    string Scheme,
    string? Host,
    string? Origin,
    NoeRequestSurface Surface,
    bool IsLoopbackConnection,
    string? CsrfToken = null,
    string? SecFetchSite = null,
    bool IsWebSocketUpgrade = false,
    bool ValidatesFormToken = false);

public enum HostGuardVerdict
{
    /// <summary>Continue; see <see cref="HostGuardDecision.Session"/>.</summary>
    Allow,

    /// <summary><c>Host</c> missing, malformed or not allow-listed (DNS rebinding). 421.</summary>
    UnknownHost,

    /// <summary>Path not served on this surface. 404.</summary>
    NotFound,

    /// <summary><c>Origin</c> missing, opaque or cross-origin on an unsafe request. 403.</summary>
    CrossOrigin,

    /// <summary>Missing or empty CSRF header on an unsafe request. 403.</summary>
    MissingCsrfHeader,
}

/// <summary>Whether a session cookie must, may or need not be resolved.</summary>
public enum SessionRequirement
{
    None,
    Optional,
    Required,
}

public readonly record struct HostGuardDecision(HostGuardVerdict Verdict, SessionRequirement Session, bool AnonymousDemo = false)
{
    public bool Allowed => Verdict == HostGuardVerdict.Allow;

    public int StatusCode => Verdict switch
    {
        HostGuardVerdict.Allow => 200,
        HostGuardVerdict.UnknownHost => 421,
        HostGuardVerdict.NotFound => 404,
        _ => 403,
    };
}

/// <summary>
/// Framework-neutral request guard (§18.4, §18.8): <c>Host</c> allow-list against DNS rebinding, same-origin
/// <c>Origin</c> plus a CSRF header on unsafe methods, and the session requirement per path. Webhook paths on the public
/// listener skip Origin/CSRF because they authenticate with HMAC signatures.
/// </summary>
public sealed class HostOriginCsrfGuard
{
    private readonly HostPattern[] _allowedHosts;
    private readonly HostPattern[] _publicHosts;
    private readonly OriginParts[] _trustedOrigins;
    private readonly string[] _anonymous;
    private readonly string[] _static;
    private readonly string[] _health;
    private readonly string[] _public;
    private readonly bool _requireOrigin;
    private readonly bool _demo;

    public HostOriginCsrfGuard(NoeHostGuardOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        ArgumentException.ThrowIfNullOrWhiteSpace(options.SessionCookieName);
        ArgumentException.ThrowIfNullOrWhiteSpace(options.CsrfHeaderName);
        _allowedHosts = [.. options.AllowedHosts.Select(ParsePattern)];
        _publicHosts = [.. options.PublicHosts.Select(ParsePattern)];
        _trustedOrigins = [.. options.TrustedOrigins.Select(o => TryParseOrigin(o, out var parts)
            ? parts : throw new ArgumentException("Trusted origins must be scheme://host[:port].", nameof(options)))];
        _anonymous = [.. options.AnonymousPathPrefixes];
        _static = [.. options.StaticPathPrefixes];
        _health = [.. options.HealthPaths];
        _public = [.. options.PublicPathPrefixes];
        _requireOrigin = options.RequireOriginOnUnsafeMethods;
        _demo = options.AllowAnonymousLoopbackDemo;
        Options = options;
    }

    public NoeHostGuardOptions Options { get; }

    public const string FleetReportPath = "/api/fleet/report";

    /// <summary>A server that runs work connects here with a WebSocket.</summary>
    public const string FleetWorkerPath = "/api/fleet/worker";

    /// <summary>The worker program that matches this version.</summary>
    public const string FleetWorkerPackagePath = "/api/fleet/worker/package";

    /// <summary>Machine requests carry their own bearer key. A browser always sends one of these headers across origins.</summary>
    private static bool IsFleetMachine(in HostGuardRequest request, bool clean) =>
        clean && string.IsNullOrEmpty(request.Origin) && string.IsNullOrEmpty(request.SecFetchSite) && request.Path switch
        {
            FleetReportPath => !request.IsWebSocketUpgrade && request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase),
            FleetWorkerPath => request.IsWebSocketUpgrade && (request.Method.Equals("GET", StringComparison.OrdinalIgnoreCase) ||
                request.Method.Equals("CONNECT", StringComparison.OrdinalIgnoreCase)),
            FleetWorkerPackagePath => !request.IsWebSocketUpgrade && (request.Method.Equals("GET", StringComparison.OrdinalIgnoreCase) ||
                request.Method.Equals("HEAD", StringComparison.OrdinalIgnoreCase)),
            _ => false,
        };

    public HostGuardDecision Evaluate(HostGuardRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);
        bool safe = IsSafeMethod(request.Method);
        bool clean = IsCleanPath(request.Path);

        if (request.Surface == NoeRequestSurface.Public)
        {
            if (!TryParseAuthority(request.Host, out var publicHost, out var publicPort)
                || !Matches(_publicHosts, publicHost, EffectivePort(publicPort, request.Scheme)))
            {
                return Deny(HostGuardVerdict.UnknownHost);
            }

            return clean && StartsWithAny(request.Path, _public)
                ? new HostGuardDecision(HostGuardVerdict.Allow, SessionRequirement.None)
                : Deny(HostGuardVerdict.NotFound);
        }

        if (safe && clean && _health.Any(p => string.Equals(p, request.Path, StringComparison.Ordinal)))
            return new HostGuardDecision(HostGuardVerdict.Allow, SessionRequirement.None);

        if (!TryParseAuthority(request.Host, out var host, out var port))
            return Deny(HostGuardVerdict.UnknownHost);
        int effectivePort = EffectivePort(port, request.Scheme);
        if (!Matches(_allowedHosts, host, effectivePort))
            return Deny(HostGuardVerdict.UnknownHost);

        // These endpoints authenticate their own scoped bearer credential.
        if (IsFleetMachine(request, clean))
            return new HostGuardDecision(HostGuardVerdict.Allow, SessionRequirement.None);

        if (!safe || request.IsWebSocketUpgrade)
        {
            // SignalR clients omit the CSRF header during negotiation and WebSocket handshakes.
            // Require an explicit Origin even if ordinary unsafe requests allow it to be absent.
            bool negotiate = request.Method.Equals("POST", StringComparison.OrdinalIgnoreCase)
                && request.Path is "/_blazor/negotiate" or "/hubs/noe/negotiate";
            if (!OriginAllowed(request, host, effectivePort, negotiate || request.IsWebSocketUpgrade))
                return Deny(HostGuardVerdict.CrossOrigin);
            bool websocketConnect = request.IsWebSocketUpgrade
                && string.Equals(request.Method, "CONNECT", StringComparison.OrdinalIgnoreCase);
            if (!safe && !websocketConnect && !negotiate && !request.ValidatesFormToken && !HasCsrfHeader(request))
                return Deny(HostGuardVerdict.MissingCsrfHeader);
        }

        bool demo = _demo && request.IsLoopbackConnection && IsLoopbackHost(host);
        if (clean && !request.IsWebSocketUpgrade
            && (request.Method.Equals("GET", StringComparison.OrdinalIgnoreCase) || request.Method.Equals("HEAD", StringComparison.OrdinalIgnoreCase)))
        {
            if (request.Path.StartsWith("/s/", StringComparison.OrdinalIgnoreCase) || request.Path.Equals("/favicon.ico", StringComparison.OrdinalIgnoreCase))
                return new HostGuardDecision(HostGuardVerdict.Allow, SessionRequirement.None, demo);
            if (request.Path == "/_noe/version" || StartsWithAny(request.Path, _static))
                return new HostGuardDecision(HostGuardVerdict.Allow, SessionRequirement.None);
        }

        if (clean && StartsWithAny(request.Path, _anonymous))
            return new HostGuardDecision(HostGuardVerdict.Allow, SessionRequirement.Optional);

        return new HostGuardDecision(HostGuardVerdict.Allow, demo ? SessionRequirement.Optional : SessionRequirement.Required, demo);
    }

    /// <summary>GET, HEAD, OPTIONS and TRACE. Every other method, known or not, is state-changing.</summary>
    /// <remarks>Case-insensitive because endpoint routing matches methods case-insensitively: <c>post</c> must count as unsafe.</remarks>
    public static bool IsSafeMethod(string method) =>
        string.Equals(method, "GET", StringComparison.OrdinalIgnoreCase)
        || string.Equals(method, "HEAD", StringComparison.OrdinalIgnoreCase)
        || string.Equals(method, "OPTIONS", StringComparison.OrdinalIgnoreCase)
        || string.Equals(method, "TRACE", StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// Parses a <c>Host</c> header or allow-list entry into a canonical lower-case host (IPv6 without brackets) and an
    /// optional port. Rejects user-info, paths, zone ids, whitespace and anything <see cref="Uri.CheckHostName"/> rejects.
    /// </summary>
    public static bool TryParseAuthority(string? value, out string host, out int? port)
    {
        host = string.Empty;
        port = null;
        if (string.IsNullOrEmpty(value) || value.Length > 300)
            return false;

        var span = value.AsSpan();
        if (span.ContainsAny(" \t\r\n@/\\?#%,") || span.ContainsAnyInRange('\0', '\u001f'))
            return false;

        ReadOnlySpan<char> hostPart;
        ReadOnlySpan<char> portPart = default;
        if (span[0] == '[')
        {
            int close = span.IndexOf(']');
            if (close < 0)
                return false;
            hostPart = span[1..close];
            var rest = span[(close + 1)..];
            if (!rest.IsEmpty)
            {
                if (rest[0] != ':' || rest.Length == 1)
                    return false;
                portPart = rest[1..];
            }

            if (!IPAddress.TryParse(hostPart, out var v6) || v6.AddressFamily != AddressFamily.InterNetworkV6)
                return false;
            host = v6.ToString();
        }
        else
        {
            int colon = span.IndexOf(':');
            if (colon >= 0)
            {
                if (span[(colon + 1)..].Contains(':'))
                    return false; // bare IPv6 must be bracketed
                hostPart = span[..colon];
                portPart = span[(colon + 1)..];
                if (portPart.IsEmpty)
                    return false;
            }
            else
            {
                hostPart = span;
            }

            if (hostPart.EndsWith('.'))
                hostPart = hostPart[..^1];
            if (hostPart.IsEmpty)
                return false;

            string candidate = hostPart.ToString();
            if (Uri.CheckHostName(candidate) is not (UriHostNameType.Dns or UriHostNameType.IPv4))
                return false;
            host = candidate.ToLowerInvariant();
        }

        if (!portPart.IsEmpty)
        {
            if (!int.TryParse(portPart, NumberStyles.None, CultureInfo.InvariantCulture, out int parsed) || parsed is < 1 or > 65535)
                return false;
            port = parsed;
        }

        return true;
    }

    private static HostGuardDecision Deny(HostGuardVerdict verdict) => new(verdict, SessionRequirement.None);

    private static int EffectivePort(int? port, string scheme) =>
        port ?? (string.Equals(scheme, "https", StringComparison.OrdinalIgnoreCase) ? 443 : 80);

    private static bool Matches(HostPattern[] patterns, string host, int port)
    {
        foreach (var pattern in patterns)
        {
            if (string.Equals(pattern.Host, host, StringComparison.Ordinal) && (pattern.Port is null || pattern.Port == port))
                return true;
        }

        return false;
    }

    private bool OriginAllowed(HostGuardRequest request, string host, int port, bool requireExplicitOrigin)
    {
        if (string.IsNullOrEmpty(request.Origin))
        {
            if (_requireOrigin || requireExplicitOrigin)
                return false;
            return request.SecFetchSite is null
                || string.Equals(request.SecFetchSite, "same-origin", StringComparison.OrdinalIgnoreCase);
        }

        if (!TryParseOrigin(request.Origin, out var origin))
            return false; // includes the opaque "null" origin

        var self = new OriginParts(request.Scheme.ToLowerInvariant(), host, port);
        return origin == self || _trustedOrigins.Contains(origin);
    }

    private bool HasCsrfHeader(HostGuardRequest request) =>
        !string.IsNullOrWhiteSpace(request.CsrfToken);

    private static bool TryParseOrigin(string? value, out OriginParts origin)
    {
        origin = default;
        if (string.IsNullOrEmpty(value))
            return false;

        int separator = value.IndexOf("://", StringComparison.Ordinal);
        if (separator <= 0)
            return false;

        string scheme = value[..separator].ToLowerInvariant();
        if (scheme is not ("http" or "https"))
            return false;
        if (!TryParseAuthority(value[(separator + 3)..], out var host, out var port))
            return false;

        origin = new OriginParts(scheme, host, EffectivePort(port, scheme));
        return true;
    }

    private static HostPattern ParsePattern(string entry) =>
        TryParseAuthority(entry?.Trim(), out var host, out var port)
            ? new HostPattern(host, port)
            : throw new ArgumentException("Allowed hosts must be host or host:port (IPv6 in brackets).", nameof(entry));

    private static bool IsLoopbackHost(string host) =>
        host == "localhost" || (IPAddress.TryParse(host, out var ip) && IPAddress.IsLoopback(ip));

    /// <summary>Segment-aware, case-sensitive prefix match: <c>/css</c> matches <c>/css</c> and <c>/css/a</c>, not <c>/cssx</c>.</summary>
    private static bool StartsWithAny(string path, string[] prefixes)
    {
        foreach (var prefix in prefixes)
        {
            if (path.StartsWith(prefix, StringComparison.Ordinal)
                && (path.Length == prefix.Length || prefix.EndsWith('/') || path[prefix.Length] == '/'))
            {
                return true;
            }
        }

        return false;
    }

    /// <summary>Exemptions never apply to paths that still contain dot segments, backslashes or encoded separators.</summary>
    private static bool IsCleanPath(string path) =>
        path.StartsWith('/')
        && !path.Contains('\\')
        && !path.Contains("/./", StringComparison.Ordinal)
        && !path.Contains("/../", StringComparison.Ordinal)
        && !path.EndsWith("/.", StringComparison.Ordinal)
        && !path.EndsWith("/..", StringComparison.Ordinal)
        && !path.Contains("%2f", StringComparison.OrdinalIgnoreCase)
        && !path.Contains("%5c", StringComparison.OrdinalIgnoreCase)
        && !path.Contains("//", StringComparison.Ordinal);

    private readonly record struct HostPattern(string Host, int? Port);

    private readonly record struct OriginParts(string Scheme, string Host, int Port);
}
