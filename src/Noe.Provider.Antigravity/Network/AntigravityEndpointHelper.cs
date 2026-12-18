using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Text.RegularExpressions;

namespace Noe.Provider.Antigravity.Network;

/// <summary>
/// Builds and validates local Connect-RPC endpoints for the agy language server. IPv6 literals are bracketed
/// (<c>http://[::1]:43210/</c>), plain HTTP is accepted only for loopback addresses unless the caller explicitly marks a
/// non-loopback address as allowed, host names are never trusted (no DNS rebinding), and redirects are never followed.
/// </summary>
public static partial class AntigravityEndpointHelper
{
    /// <summary>Connect-RPC path of the language server's MCP state query.</summary>
    public const string GetMcpServerStatesPath = "/exa.language_server_pb.LanguageServerService/GetMcpServerStates";

    /// <summary>Builds <c>http://host:port/</c> for an IP literal, bracketing IPv6.</summary>
    public static Uri BuildHttpBaseUri(IPAddress address, int port, bool allowNonLoopbackHttp = false)
    {
        ArgumentNullException.ThrowIfNull(address);
        if (port is < 1 or > 65_535)
            throw new ArgumentOutOfRangeException(nameof(port), port, "Port must be between 1 and 65535.");

        var normalized = address.IsIPv4MappedToIPv6 ? address.MapToIPv4() : address;
        if (normalized.AddressFamily == AddressFamily.InterNetworkV6 && normalized.ScopeId != 0)
            throw new ArgumentException("Scoped (link-local zone) IPv6 addresses are not accepted for local Connect-RPC.", nameof(address));
        if (!IPAddress.IsLoopback(normalized) && !allowNonLoopbackHttp)
            throw new ArgumentException(
                $"Refusing plain HTTP to non-loopback address '{normalized}'; mark it explicitly as allowed.", nameof(address));

        return new Uri(string.Create(CultureInfo.InvariantCulture, $"http://{FormatHost(normalized)}:{port}/"), UriKind.Absolute);
    }

    /// <summary>Parses a host string (optionally bracketed IPv6) and builds the base URI. Host names are rejected.</summary>
    public static Uri BuildHttpBaseUri(string host, int port, bool allowNonLoopbackHttp = false)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(host);
        var literal = host.Trim();
        if (literal.StartsWith('[') && literal.EndsWith(']'))
            literal = literal[1..^1];
        if (!IPAddress.TryParse(literal, out var address))
            throw new ArgumentException($"Host '{host}' is not an IP literal; DNS names are not accepted for local Connect-RPC.", nameof(host));
        return BuildHttpBaseUri(address, port, allowNonLoopbackHttp);
    }

    /// <summary>Validates an existing base URI with the same rules as <see cref="BuildHttpBaseUri(IPAddress,int,bool)"/>.</summary>
    public static Uri ValidateBaseUri(Uri baseUri, bool allowNonLoopbackHttp = false)
    {
        ArgumentNullException.ThrowIfNull(baseUri);
        if (!baseUri.IsAbsoluteUri)
            throw new ArgumentException("Connect-RPC base URI must be absolute.", nameof(baseUri));
        if (!string.IsNullOrEmpty(baseUri.UserInfo))
            throw new ArgumentException("Connect-RPC base URI must not carry user info.", nameof(baseUri));

        if (baseUri.Scheme == Uri.UriSchemeHttps)
            return baseUri;
        if (baseUri.Scheme != Uri.UriSchemeHttp)
            throw new ArgumentException($"Unsupported Connect-RPC scheme '{baseUri.Scheme}'.", nameof(baseUri));

        var host = baseUri.HostNameType == UriHostNameType.IPv6 ? baseUri.Host.Trim('[', ']') : baseUri.Host;
        if (!IPAddress.TryParse(host, out var address))
            throw new ArgumentException($"Plain HTTP requires an IP literal host, not '{baseUri.Host}'.", nameof(baseUri));
        _ = BuildHttpBaseUri(address, baseUri.Port, allowNonLoopbackHttp);
        return baseUri;
    }

    /// <summary>Combines a validated base URI with the GetMcpServerStates path.</summary>
    public static Uri GetMcpServerStatesUri(Uri baseUri) =>
        new(baseUri, GetMcpServerStatesPath.TrimStart('/'));

    /// <summary><c>127.0.0.1</c>, or <c>::1</c> when IPv6 is preferred and the OS supports it.</summary>
    public static IPAddress ResolveLoopback(bool preferIPv6, bool? osSupportsIPv6 = null) =>
        preferIPv6 && (osSupportsIPv6 ?? Socket.OSSupportsIPv6) ? IPAddress.IPv6Loopback : IPAddress.Loopback;

    /// <summary>True for 3xx responses, which local Connect-RPC never follows.</summary>
    public static bool IsRedirect(HttpStatusCode status) => (int)status is >= 300 and <= 399;

    /// <summary>Finds the language-server HTTP port in an agy log (<c>... listening on random port at N for HTTP</c>).</summary>
    public static bool TryParseLanguageServerPort(string? logText, out int port)
    {
        port = 0;
        if (string.IsNullOrEmpty(logText))
            return false;
        var match = LanguageServerPortPattern().Match(logText);
        return match.Success
            && int.TryParse(match.Groups["port"].ValueSpan, NumberStyles.None, CultureInfo.InvariantCulture, out port)
            && port is >= 1 and <= 65_535;
    }

    private static string FormatHost(IPAddress address) =>
        address.AddressFamily == AddressFamily.InterNetworkV6
            ? string.Concat("[", address.ToString(), "]")
            : address.ToString();

    [GeneratedRegex(@"^I.* server\.go:\d+\] Language server listening on random port at (?<port>\d{1,5}) for HTTP\r?$", RegexOptions.Multiline | RegexOptions.CultureInvariant)]
    private static partial Regex LanguageServerPortPattern();
}
