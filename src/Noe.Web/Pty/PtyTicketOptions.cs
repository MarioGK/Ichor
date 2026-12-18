using System.Globalization;
using System.Net;
using System.Net.Sockets;
using Microsoft.AspNetCore.Http;

namespace Noe.Web.Pty;

/// <summary>
/// Configuration for single-use PTY WebSocket tickets and WebSocket frame limits (plan §19, §22, §25).
/// </summary>
public sealed class PtyTicketOptions
{
    public static readonly TimeSpan DefaultTicketTtl = TimeSpan.FromSeconds(30);
    public const int DefaultMaxActiveTicketsPerUser = 32;
    public const int DefaultMaxTicketLength = 256;
    public const int DefaultMaxInboundMessageBytes = 64 * 1024;

    /// <summary>Lifetime of each single-use PTY attach ticket (default 30 seconds).</summary>
    public TimeSpan TicketTtl { get; set; } = DefaultTicketTtl;

    /// <summary>Maximum unexpired, unredeemed tickets allowed per user (default 32).</summary>
    public int MaxActiveTicketsPerUser { get; set; } = DefaultMaxActiveTicketsPerUser;

    /// <summary>Maximum accepted length of a ticket query string parameter (default 256).</summary>
    public int MaxTicketLength { get; set; } = DefaultMaxTicketLength;

    /// <summary>
    /// Additional explicitly allowed browser origins (<c>scheme://host[:port]</c>).
    /// When empty (default), only exact same-origin <c>Origin</c> headers matching the request's <c>Host</c> and scheme are accepted.
    /// Missing, opaque (<c>null</c>), or cross-origin <c>Origin</c> headers are always rejected with 403.
    /// </summary>
    public ISet<string> AllowedOrigins { get; set; } = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

    /// <summary>Maximum allowed size of a single inbound WebSocket message in bytes (default 64 KiB).</summary>
    public int MaxInboundMessageBytes { get; set; } = DefaultMaxInboundMessageBytes;

    /// <summary>
    /// When true, unauthenticated loopback requests may obtain read-only demo PTY tickets.
    /// Disabled by default (fail closed).
    /// </summary>
    public bool AllowAnonymousLoopbackDemo { get; set; }

    /// <summary>
    /// When true, all issued PTY tickets are forced to <c>ReadOnly = true</c> regardless of caller role or request.
    /// Enabled automatically by <see cref="NoeWebPtyServiceCollectionExtensions.AddNoeDemoWebPty"/>.
    /// </summary>
    public bool ForceReadOnly { get; set; }

    /// <summary>Claim carrying the workspace id on an authenticated <see cref="System.Security.Claims.ClaimsPrincipal"/>.</summary>
    public string WorkspaceClaimType { get; set; } = "noe:workspace";

    /// <summary>Claim carrying the workspace role on an authenticated <see cref="System.Security.Claims.ClaimsPrincipal"/>.</summary>
    public string RoleClaimType { get; set; } = "noe:role";

    /// <summary>Workspace id assigned in explicit anonymous loopback demo mode.</summary>
    public string DemoWorkspaceId { get; set; } = "demo";

    /// <summary>User id assigned in explicit anonymous loopback demo mode.</summary>
    public string DemoUserId { get; set; } = "demo-viewer";

    public void Validate()
    {
        if (TicketTtl <= TimeSpan.Zero || TicketTtl > TimeSpan.FromHours(1))
        {
            throw new ArgumentOutOfRangeException(
                nameof(TicketTtl),
                TicketTtl,
                "TicketTtl must be greater than zero and at most 1 hour.");
        }

        if (MaxActiveTicketsPerUser <= 0)
        {
            throw new ArgumentOutOfRangeException(
                nameof(MaxActiveTicketsPerUser),
                MaxActiveTicketsPerUser,
                "MaxActiveTicketsPerUser must be positive.");
        }

        if (MaxTicketLength < PtyTicketCrypto.CanonicalTicketLength)
        {
            throw new ArgumentOutOfRangeException(
                nameof(MaxTicketLength),
                MaxTicketLength,
                $"MaxTicketLength must be at least {PtyTicketCrypto.CanonicalTicketLength}.");
        }

        if (MaxInboundMessageBytes <= 0)
        {
            throw new ArgumentOutOfRangeException(
                nameof(MaxInboundMessageBytes),
                MaxInboundMessageBytes,
                "MaxInboundMessageBytes must be positive.");
        }

        ArgumentNullException.ThrowIfNull(AllowedOrigins);
        foreach (string origin in AllowedOrigins)
        {
            if (!PtyOriginValidator.TryParseOrigin(origin, out _))
            {
                throw new ArgumentException(
                    "AllowedOrigins entries must be canonical http:// or https:// origins without path, query, or userinfo.",
                    nameof(AllowedOrigins));
            }
        }
    }
}

/// <summary>
/// Strict WebSocket <c>Origin</c> validator preventing cross-site WebSocket hijacking (CSWSH).
/// </summary>
public static class PtyOriginValidator
{
    public readonly record struct NormalizedOrigin(string Scheme, string Host, int EffectivePort);

    /// <summary>
    /// Returns <see langword="true"/> only when the request supplies a single valid <c>Origin</c> header that
    /// matches the request's own <c>Scheme</c> + <c>Host</c> (same-origin) or an entry in <see cref="PtyTicketOptions.AllowedOrigins"/>.
    /// Missing, opaque (<c>null</c>), malformed, or cross-origin values return <see langword="false"/>.
    /// </summary>
    public static bool IsAllowed(HttpContext context, PtyTicketOptions options)
    {
        ArgumentNullException.ThrowIfNull(context);
        ArgumentNullException.ThrowIfNull(options);

        var originHeader = context.Request.Headers.Origin;
        if (originHeader.Count != 1)
        {
            return false;
        }

        string? rawOrigin = originHeader[0];
        if (!TryParseOrigin(rawOrigin, out NormalizedOrigin origin))
        {
            return false;
        }

        if (!TryGetRequestOrigin(context.Request, out NormalizedOrigin self))
        {
            return false;
        }

        if (origin == self)
        {
            return true;
        }

        if (options.AllowedOrigins.Count > 0)
        {
            foreach (string allowedEntry in options.AllowedOrigins)
            {
                if (TryParseOrigin(allowedEntry, out NormalizedOrigin allowed) && origin == allowed)
                {
                    return true;
                }
            }
        }

        return false;
    }

    public static bool TryGetRequestOrigin(HttpRequest request, out NormalizedOrigin origin)
    {
        origin = default;
        string scheme = request.Scheme.ToLowerInvariant();
        if (scheme is not ("http" or "https"))
        {
            return false;
        }

        string hostHeader = request.Headers.Host.ToString();
        if (!TryParseAuthority(hostHeader, out string host, out int? port))
        {
            return false;
        }

        origin = new NormalizedOrigin(scheme, host, EffectivePort(port, scheme));
        return true;
    }

    public static bool TryParseOrigin(string? value, out NormalizedOrigin origin)
    {
        origin = default;
        if (string.IsNullOrEmpty(value) || value.Length > 320)
        {
            return false;
        }

        int separator = value.IndexOf("://", StringComparison.Ordinal);
        if (separator <= 0)
        {
            return false;
        }

        string scheme = value[..separator].ToLowerInvariant();
        if (scheme is not ("http" or "https"))
        {
            return false;
        }

        if (!TryParseAuthority(value[(separator + 3)..], out string host, out int? port))
        {
            return false;
        }

        origin = new NormalizedOrigin(scheme, host, EffectivePort(port, scheme));
        return true;
    }

    public static bool TryParseAuthority(string? value, out string host, out int? port)
    {
        host = string.Empty;
        port = null;
        if (string.IsNullOrEmpty(value) || value.Length > 300)
        {
            return false;
        }

        ReadOnlySpan<char> span = value.AsSpan();
        if (span.ContainsAny(" \t\r\n@/\\?#%,") || span.ContainsAnyInRange('\0', '\u001f'))
        {
            return false;
        }

        ReadOnlySpan<char> hostPart;
        ReadOnlySpan<char> portPart = default;

        if (span[0] == '[')
        {
            int close = span.IndexOf(']');
            if (close < 0)
            {
                return false;
            }

            hostPart = span[1..close];
            ReadOnlySpan<char> rest = span[(close + 1)..];
            if (!rest.IsEmpty)
            {
                if (rest[0] != ':' || rest.Length == 1)
                {
                    return false;
                }

                portPart = rest[1..];
            }

            if (!IPAddress.TryParse(hostPart, out IPAddress? v6) || v6.AddressFamily != AddressFamily.InterNetworkV6)
            {
                return false;
            }

            host = v6.ToString();
        }
        else
        {
            int colon = span.IndexOf(':');
            if (colon >= 0)
            {
                if (span[(colon + 1)..].Contains(':'))
                {
                    return false;
                }

                hostPart = span[..colon];
                portPart = span[(colon + 1)..];
                if (portPart.IsEmpty)
                {
                    return false;
                }
            }
            else
            {
                hostPart = span;
            }

            if (hostPart.EndsWith('.'))
            {
                hostPart = hostPart[..^1];
            }

            if (hostPart.IsEmpty)
            {
                return false;
            }

            string candidate = hostPart.ToString();
            if (Uri.CheckHostName(candidate) is not (UriHostNameType.Dns or UriHostNameType.IPv4))
            {
                return false;
            }

            host = candidate.ToLowerInvariant();
        }

        if (!portPart.IsEmpty)
        {
            if (!int.TryParse(portPart, NumberStyles.None, CultureInfo.InvariantCulture, out int parsed)
                || parsed is < 1 or > 65535)
            {
                return false;
            }

            port = parsed;
        }

        return true;
    }

    public static bool IsLoopbackHost(string? hostHeader)
    {
        if (!TryParseAuthority(hostHeader, out string host, out _))
        {
            return false;
        }

        if (string.Equals(host, "localhost", StringComparison.Ordinal))
        {
            return true;
        }

        if (IPAddress.TryParse(host, out IPAddress? ip))
        {
            IPAddress normalized = ip.IsIPv4MappedToIPv6 ? ip.MapToIPv4() : ip;
            return IPAddress.IsLoopback(normalized);
        }

        return false;
    }

    private static int EffectivePort(int? port, string scheme) =>
        port ?? (string.Equals(scheme, "https", StringComparison.Ordinal) ? 443 : 80);
}
