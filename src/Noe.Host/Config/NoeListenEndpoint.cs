using System.Diagnostics.CodeAnalysis;
using System.Globalization;
using System.Net;

namespace Noe.Host.Config;

/// <summary>How a listen host binds.</summary>
public enum NoeListenHostKind
{
    /// <summary>A specific IP address (<c>0.0.0.0</c> and <c>[::]</c> included).</summary>
    Address,

    /// <summary><c>localhost</c>: both loopback addresses.</summary>
    Localhost,

    /// <summary><c>*</c>: every IPv4 and IPv6 interface.</summary>
    AnyIp,
}

/// <summary>A parsed listener URL such as <c>https://0.0.0.0:8443</c>.</summary>
public sealed record NoeListenEndpoint(string Scheme, string Host, int Port)
{
    public bool IsHttps => Scheme == "https";

    public NoeListenHostKind HostKind => Host switch
    {
        "*" => NoeListenHostKind.AnyIp,
        "localhost" => NoeListenHostKind.Localhost,
        _ => NoeListenHostKind.Address,
    };

    /// <summary>The bind address when <see cref="HostKind"/> is <see cref="NoeListenHostKind.Address"/>.</summary>
    public IPAddress? Address => HostKind == NoeListenHostKind.Address ? IPAddress.Parse(Host.Trim('[', ']')) : null;

    /// <summary>
    /// The endpoint binds every interface: <c>*</c>, <c>0.0.0.0</c> or <c>[::]</c> (an IPv4-mapped <c>[::ffff:0.0.0.0]</c>
    /// included). Such a host is a bind address, never a name a client sends in <c>Host</c>, so it never belongs in a
    /// Host allow-list.
    /// </summary>
    public bool IsAnyAddress
    {
        get
        {
            if (HostKind == NoeListenHostKind.AnyIp)
            {
                return true;
            }

            if (HostKind != NoeListenHostKind.Address || !IPAddress.TryParse(Host.Trim('[', ']'), out var address))
            {
                return false;
            }

            if (address.IsIPv4MappedToIPv6)
            {
                address = address.MapToIPv4();
            }

            return address.Equals(IPAddress.Any) || address.Equals(IPAddress.IPv6Any);
        }
    }

    public NoeListenEndpoint WithPort(int port) => this with { Port = port };

    public override string ToString() => $"{Scheme}://{Host}:{Port.ToString(CultureInfo.InvariantCulture)}";

    /// <summary>
    /// Parses <c>scheme://host:port</c>. Scheme is <c>http</c> or <c>https</c>; host is an IP literal
    /// (IPv6 in brackets), <c>localhost</c> or <c>*</c>; the port is explicit (0 = ephemeral, except on localhost).
    /// </summary>
    public static bool TryParse(string? text, [NotNullWhen(true)] out NoeListenEndpoint? endpoint, [NotNullWhen(false)] out string? error)
    {
        endpoint = null;
        if (string.IsNullOrWhiteSpace(text))
        {
            error = "is empty; expected scheme://host:port.";
            return false;
        }

        var separator = text.IndexOf("://", StringComparison.Ordinal);
        if (separator <= 0)
        {
            error = $"'{text}' is not a listen URL; expected scheme://host:port, e.g. https://0.0.0.0:8443.";
            return false;
        }

        var scheme = text[..separator];
        if (scheme is not ("http" or "https"))
        {
            error = $"'{text}' has scheme '{scheme}'; expected http or https.";
            return false;
        }

        var hostPort = text[(separator + 3)..].TrimEnd('/');
        if (hostPort.Contains('/', StringComparison.Ordinal) || hostPort.Contains('?', StringComparison.Ordinal))
        {
            error = $"'{text}' must not have a path or query.";
            return false;
        }

        var colon = hostPort.LastIndexOf(':');
        if (colon <= 0 || colon == hostPort.Length - 1 || (hostPort.StartsWith('[') && hostPort[colon - 1] != ']'))
        {
            error = $"'{text}' needs an explicit port, e.g. {scheme}://0.0.0.0:8443.";
            return false;
        }

        var host = hostPort[..colon];
        var portText = hostPort[(colon + 1)..];
        if (!int.TryParse(portText, NumberStyles.None, CultureInfo.InvariantCulture, out var port) || port > 65535)
        {
            error = $"'{text}' has invalid port '{portText}'; expected 0-65535.";
            return false;
        }

        if (host is not ("*" or "localhost"))
        {
            var bare = host.StartsWith('[') && host.EndsWith(']') ? host[1..^1] : host;
            if (!IPAddress.TryParse(bare, out var address) || (address.AddressFamily == System.Net.Sockets.AddressFamily.InterNetworkV6) != host.StartsWith('['))
            {
                error = $"'{text}' has host '{host}'; expected an IP address (IPv6 in brackets), 'localhost' or '*'.";
                return false;
            }
        }

        if (host == "localhost" && port == 0)
        {
            error = $"'{text}': an ephemeral port (0) cannot bind localhost; use 127.0.0.1:0.";
            return false;
        }

        endpoint = new NoeListenEndpoint(scheme, host, port);
        error = null;
        return true;
    }

    public static NoeListenEndpoint Parse(string text) =>
        TryParse(text, out var endpoint, out var error) ? endpoint : throw new FormatException($"Listen URL {error}");
}
