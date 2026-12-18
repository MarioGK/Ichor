using System.Collections.Immutable;
using System.Globalization;
using System.Net;
using System.Net.Sockets;

namespace Noe.Policy.Engine;

/// <summary>
/// Injectable DNS resolver for deterministic SSRF validation and unit testing.
/// </summary>
public interface IDnsResolver
{
    Task<IPAddress[]> ResolveAsync(string host, CancellationToken cancellationToken = default);
}

/// <summary>
/// Default system DNS resolver backed by <see cref="Dns.GetHostAddressesAsync(string, CancellationToken)"/>.
/// </summary>
public sealed class SystemDnsResolver : IDnsResolver
{
    public static SystemDnsResolver Instance { get; } = new();

    public Task<IPAddress[]> ResolveAsync(string host, CancellationToken cancellationToken = default) =>
        Dns.GetHostAddressesAsync(host, cancellationToken);
}

/// <summary>
/// Exact-match outbound destination allowlist entry (wildcards are forbidden).
/// </summary>
public sealed record SsrfAllowlistEntry
{
    public string Hostname { get; }
    public int? Port { get; }
    public bool RequireHttps { get; }
    public bool AllowRawIp { get; }
    public bool AllowCgnat { get; }

    public SsrfAllowlistEntry(
        string hostname,
        int? port = null,
        bool requireHttps = false,
        bool allowRawIp = false,
        bool allowCgnat = false)
    {
        if (string.IsNullOrWhiteSpace(hostname))
        {
            throw new ArgumentException("Hostname must not be empty.", nameof(hostname));
        }

        if (hostname.Contains('*', StringComparison.Ordinal))
        {
            throw new ArgumentException(
                $"Wildcard hostnames are forbidden in SSRF allowlists: '{hostname}'.",
                nameof(hostname));
        }

        if (port is <= 0 or > 65535)
        {
            throw new ArgumentOutOfRangeException(nameof(port), port, "Port must be between 1 and 65535.");
        }

        Hostname = SsrfOutboundGuard.NormalizeHost(hostname);
        Port = port;
        RequireHttps = requireHttps;
        AllowRawIp = allowRawIp;
        AllowCgnat = allowCgnat;
    }
}

public enum SsrfRejectionReason
{
    None,
    InvalidUri,
    DisallowedScheme,
    UserInfoForbidden,
    HostNotAllowlisted,
    PortNotAllowlisted,
    RawIpForbidden,
    DnsResolutionFailed,
    EmptyDnsResult,
    LoopbackAddress,
    PrivateRfc1918Address,
    LinkLocalMetadataAddress,
    CgnatAddress,
    UnspecifiedOrReservedAddress,
    Ipv6UniqueLocalAddress,
    Ipv6LinkLocalAddress,
    Ipv4MappedBlockedAddress,
    TooManyRedirects,
}

public sealed record SsrfCheckResult(
    bool IsAllowed,
    SsrfRejectionReason Reason,
    string? Detail,
    ImmutableArray<IPAddress> ResolvedAddresses,
    bool StripSecretHeaders = false)
{
    public static SsrfCheckResult Allow(ImmutableArray<IPAddress> resolvedAddresses, bool stripSecretHeaders = false) =>
        new(true, SsrfRejectionReason.None, null, resolvedAddresses, stripSecretHeaders);

    public static SsrfCheckResult Deny(SsrfRejectionReason reason, string detail, ImmutableArray<IPAddress> resolvedAddresses = default) =>
        new(false, reason, detail, resolvedAddresses.IsDefault ? [] : resolvedAddresses, StripSecretHeaders: true);
}

/// <summary>
/// Outbound SSRF guard for <c>@noe/events</c> <c>http.fetch</c>, enforced per redirect hop (Astra B07).
/// </summary>
public sealed class SsrfOutboundGuard
{
    public const int DefaultMaxRedirects = 3;

    private readonly ImmutableDictionary<string, ImmutableArray<SsrfAllowlistEntry>> _allowlist;
    private readonly IDnsResolver _dnsResolver;
    private readonly bool _allowCgnat;
    private readonly int _maxRedirects;

    public SsrfOutboundGuard(
        IEnumerable<string> allowedHostnames,
        IDnsResolver? dnsResolver = null,
        bool allowCgnat = false,
        int maxRedirects = DefaultMaxRedirects)
        : this(
            (allowedHostnames ?? throw new ArgumentNullException(nameof(allowedHostnames)))
                .Select(h => new SsrfAllowlistEntry(h, allowCgnat: allowCgnat)),
            dnsResolver,
            allowCgnat,
            maxRedirects)
    {
    }

    public SsrfOutboundGuard(
        IEnumerable<SsrfAllowlistEntry> allowlist,
        IDnsResolver? dnsResolver = null,
        bool allowCgnat = false,
        int maxRedirects = DefaultMaxRedirects)
    {
        ArgumentNullException.ThrowIfNull(allowlist);

        if (maxRedirects < 0)
        {
            throw new ArgumentOutOfRangeException(nameof(maxRedirects), "Max redirects cannot be negative.");
        }

        _allowlist = allowlist
            .GroupBy(e => e.Hostname, StringComparer.OrdinalIgnoreCase)
            .ToImmutableDictionary(
                g => g.Key,
                g => g.ToImmutableArray(),
                StringComparer.OrdinalIgnoreCase);

        _dnsResolver = dnsResolver ?? SystemDnsResolver.Instance;
        _allowCgnat = allowCgnat;
        _maxRedirects = maxRedirects;
    }

    /// <summary>
    /// Validates an outbound HTTP(S) URI before dispatch.
    /// </summary>
    public async Task<SsrfCheckResult> ValidateAsync(Uri? uri, CancellationToken cancellationToken = default)
    {
        if (uri is null || !uri.IsAbsoluteUri)
        {
            return SsrfCheckResult.Deny(SsrfRejectionReason.InvalidUri, "URI must be absolute.");
        }

        if (!string.Equals(uri.Scheme, Uri.UriSchemeHttp, StringComparison.OrdinalIgnoreCase) &&
            !string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
        {
            return SsrfCheckResult.Deny(
                SsrfRejectionReason.DisallowedScheme,
                $"Scheme '{uri.Scheme}' is not allowed; only http and https are permitted.");
        }

        if (!string.IsNullOrEmpty(uri.UserInfo))
        {
            return SsrfCheckResult.Deny(
                SsrfRejectionReason.UserInfoForbidden,
                "URI userinfo components are forbidden.");
        }

        var normalizedHost = NormalizeHost(uri.Host);
        if (string.IsNullOrEmpty(normalizedHost))
        {
            return SsrfCheckResult.Deny(SsrfRejectionReason.InvalidUri, "URI host is empty.");
        }

        if (!_allowlist.TryGetValue(normalizedHost, out var entries))
        {
            return SsrfCheckResult.Deny(
                SsrfRejectionReason.HostNotAllowlisted,
                $"Host '{normalizedHost}' is not on the exact-match allowlist.");
        }

        var isHttps = string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase);
        var matchingEntry = entries.FirstOrDefault(e =>
            (!e.RequireHttps || isHttps) &&
            (e.Port is null || e.Port == uri.Port));

        if (matchingEntry is null)
        {
            return SsrfCheckResult.Deny(
                SsrfRejectionReason.PortNotAllowlisted,
                $"Scheme/port '{uri.Scheme}://{normalizedHost}:{uri.Port}' does not match any allowlist entry.");
        }

        var effectiveAllowCgnat = _allowCgnat || matchingEntry.AllowCgnat;

        // Check if host is a literal IP (standard IPv4/IPv6 or obfuscated decimal/hex/octal IPv4).
        if (TryParseLiteralOrObfuscatedIp(normalizedHost, out var literalIp))
        {
            if (!matchingEntry.AllowRawIp)
            {
                return SsrfCheckResult.Deny(
                    SsrfRejectionReason.RawIpForbidden,
                    $"Raw IP address '{normalizedHost}' is forbidden unless explicitly allowlisted.",
                    [literalIp]);
            }

            if (IsBlockedAddress(literalIp, effectiveAllowCgnat, out var literalReason))
            {
                return SsrfCheckResult.Deny(
                    literalReason,
                    $"IP address '{literalIp}' is in a blocked range ({literalReason}).",
                    [literalIp]);
            }

            return SsrfCheckResult.Allow([literalIp]);
        }

        // Resolve DNS and inspect EVERY returned address (fail closed if any address is blocked).
        IPAddress[] addresses;
        try
        {
            addresses = await _dnsResolver.ResolveAsync(normalizedHost, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            return SsrfCheckResult.Deny(
                SsrfRejectionReason.DnsResolutionFailed,
                $"DNS resolution failed for '{normalizedHost}': {ex.Message}");
        }

        if (addresses is null || addresses.Length == 0)
        {
            return SsrfCheckResult.Deny(
                SsrfRejectionReason.EmptyDnsResult,
                $"DNS resolution returned no addresses for '{normalizedHost}'.");
        }

        var resolvedArray = addresses.ToImmutableArray();
        foreach (var address in resolvedArray)
        {
            if (IsBlockedAddress(address, effectiveAllowCgnat, out var reason))
            {
                return SsrfCheckResult.Deny(
                    reason,
                    $"Host '{normalizedHost}' resolved to blocked address '{address}' ({reason}).",
                    resolvedArray);
            }
        }

        return SsrfCheckResult.Allow(resolvedArray);
    }

    /// <summary>
    /// Validates a redirect hop against redirect limits, SSRF rules, and cross-origin secret header policy.
    /// </summary>
    public async Task<SsrfCheckResult> ValidateRedirectAsync(
        Uri previousUri,
        Uri nextUri,
        int redirectHop,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(previousUri);
        ArgumentNullException.ThrowIfNull(nextUri);

        if (redirectHop > _maxRedirects)
        {
            return SsrfCheckResult.Deny(
                SsrfRejectionReason.TooManyRedirects,
                $"Redirect hop {redirectHop} exceeds maximum allowed ({_maxRedirects}).");
        }

        var resolvedNext = nextUri.IsAbsoluteUri ? nextUri : new Uri(previousUri, nextUri);
        var result = await ValidateAsync(resolvedNext, cancellationToken).ConfigureAwait(false);
        if (!result.IsAllowed)
        {
            return result;
        }

        var isCrossOrigin = !IsSameOrigin(previousUri, resolvedNext);
        return result with { StripSecretHeaders = isCrossOrigin };
    }

    /// <summary>
    /// Checks whether an IP address falls into any blocked SSRF range.
    /// Unwraps IPv4-mapped IPv6 (<c>::ffff:0:0/96</c>) addresses before checking IPv4 rules.
    /// </summary>
    public static bool IsBlockedAddress(IPAddress address, bool allowCgnat, out SsrfRejectionReason reason)
    {
        ArgumentNullException.ThrowIfNull(address);

        if (address.AddressFamily == AddressFamily.InterNetworkV6)
        {
            if (address.IsIPv4MappedToIPv6)
            {
                var mapped = address.MapToIPv4();
                if (IsBlockedIPv4(mapped, allowCgnat, out var innerReason))
                {
                    reason = SsrfRejectionReason.Ipv4MappedBlockedAddress;
                    return innerReason != SsrfRejectionReason.None;
                }

                reason = SsrfRejectionReason.None;
                return false;
            }

            if (IPAddress.IPv6Loopback.Equals(address))
            {
                reason = SsrfRejectionReason.LoopbackAddress;
                return true;
            }

            if (IPAddress.IPv6None.Equals(address) || IPAddress.IPv6Any.Equals(address))
            {
                reason = SsrfRejectionReason.UnspecifiedOrReservedAddress;
                return true;
            }

            Span<byte> bytes = stackalloc byte[16];
            address.TryWriteBytes(bytes, out _);

            // Unique Local Address: fc00::/7
            if ((bytes[0] & 0xFE) == 0xFC)
            {
                reason = SsrfRejectionReason.Ipv6UniqueLocalAddress;
                return true;
            }

            // Link-local unicast: fe80::/10
            if (bytes[0] == 0xFE && (bytes[1] & 0xC0) == 0x80)
            {
                reason = SsrfRejectionReason.Ipv6LinkLocalAddress;
                return true;
            }

            // Multicast: ff00::/8
            if (bytes[0] == 0xFF)
            {
                reason = SsrfRejectionReason.UnspecifiedOrReservedAddress;
                return true;
            }

            // Deprecated site-local: fec0::/10 (RFC 3879). Still routed internally by some networks.
            if (bytes[0] == 0xFE && (bytes[1] & 0xC0) == 0xC0)
            {
                reason = SsrfRejectionReason.UnspecifiedOrReservedAddress;
                return true;
            }

            // Discard-only: 100::/64 (RFC 6666).
            if (bytes[0] == 0x01 && bytes[1..8].IndexOfAnyExcept((byte)0) < 0)
            {
                reason = SsrfRejectionReason.UnspecifiedOrReservedAddress;
                return true;
            }

            // Teredo: 2001::/32 (RFC 4380). The obfuscated client IPv4 can reach internal hosts through the relay.
            if (bytes[0] == 0x20 && bytes[1] == 0x01 && bytes[2] == 0x00 && bytes[3] == 0x00)
            {
                reason = SsrfRejectionReason.UnspecifiedOrReservedAddress;
                return true;
            }

            // Translation and tunnelling prefixes carry an IPv4 destination (T15-L4).
            foreach (var embedded in EmbeddedIPv4Candidates(bytes))
            {
                if (IsBlockedIPv4(embedded, allowCgnat, out _))
                {
                    reason = SsrfRejectionReason.Ipv4MappedBlockedAddress;
                    return true;
                }
            }

            // Deprecated IPv4-compatible IPv6: ::0.0.0.0/96
            var allZeroPrefix = true;
            for (var i = 0; i < 12; i++)
            {
                if (bytes[i] != 0)
                {
                    allZeroPrefix = false;
                    break;
                }
            }

            if (allZeroPrefix)
            {
                var embedded = new IPAddress(bytes[12..16]);
                if (IsBlockedIPv4(embedded, allowCgnat, out _))
                {
                    reason = SsrfRejectionReason.Ipv4MappedBlockedAddress;
                    return true;
                }
            }

            reason = SsrfRejectionReason.None;
            return false;
        }

        if (address.AddressFamily == AddressFamily.InterNetwork)
        {
            return IsBlockedIPv4(address, allowCgnat, out reason);
        }

        reason = SsrfRejectionReason.UnspecifiedOrReservedAddress;
        return true;
    }

    internal static string NormalizeHost(string host)
    {
        var trimmed = host.Trim();
        if (trimmed.StartsWith('[') && trimmed.EndsWith(']'))
        {
            trimmed = trimmed[1..^1];
        }

        var zoneIndex = trimmed.IndexOf('%', StringComparison.Ordinal);
        if (zoneIndex >= 0)
        {
            trimmed = trimmed[..zoneIndex];
        }

        return trimmed.TrimEnd('.').ToLowerInvariant();
    }

    /// <summary>
    /// IPv4 destinations embedded by NAT64 (<c>64:ff9b::/96</c>, RFC 6052; local-use <c>64:ff9b:1::/48</c>, RFC 8215)
    /// and 6to4 (<c>2002::/16</c>, RFC 3056). A local-use prefix may be any RFC 6052 length from /48 to /96, so every
    /// layout it permits is checked.
    /// </summary>
    private static List<IPAddress> EmbeddedIPv4Candidates(ReadOnlySpan<byte> bytes)
    {
        var candidates = new List<IPAddress>(4);

        // Well-known NAT64 prefix 64:ff9b::/96.
        ReadOnlySpan<byte> wellKnown = [0x00, 0x64, 0xFF, 0x9B, 0, 0, 0, 0, 0, 0, 0, 0];
        if (bytes[..12].SequenceEqual(wellKnown))
        {
            candidates.Add(new IPAddress(bytes[12..16]));
        }

        // Local-use NAT64 prefix 64:ff9b:1::/48. Bits 64-71 (byte 8) are the reserved "u" octet.
        ReadOnlySpan<byte> localUse = [0x00, 0x64, 0xFF, 0x9B, 0x00, 0x01];
        if (bytes[..6].SequenceEqual(localUse))
        {
            candidates.Add(new IPAddress([bytes[6], bytes[7], bytes[9], bytes[10]]));   // /48
            candidates.Add(new IPAddress([bytes[7], bytes[9], bytes[10], bytes[11]]));  // /56
            candidates.Add(new IPAddress(bytes[9..13]));                                 // /64
            candidates.Add(new IPAddress(bytes[12..16]));                                // /96
        }

        // 6to4 2002:V4ADDR::/48.
        if (bytes[0] == 0x20 && bytes[1] == 0x02)
        {
            candidates.Add(new IPAddress(bytes[2..6]));
        }

        return candidates;
    }

    private static bool IsBlockedIPv4(IPAddress address, bool allowCgnat, out SsrfRejectionReason reason)
    {
        Span<byte> bytes = stackalloc byte[4];
        address.TryWriteBytes(bytes, out _);

        var b0 = bytes[0];
        var b1 = bytes[1];

        // 0.0.0.0/8 (unspecified / "this network")
        if (b0 == 0)
        {
            reason = SsrfRejectionReason.UnspecifiedOrReservedAddress;
            return true;
        }

        // 127.0.0.0/8 (loopback)
        if (b0 == 127)
        {
            reason = SsrfRejectionReason.LoopbackAddress;
            return true;
        }

        // 10.0.0.0/8 (RFC1918)
        if (b0 == 10)
        {
            reason = SsrfRejectionReason.PrivateRfc1918Address;
            return true;
        }

        // 172.16.0.0/12 (RFC1918)
        if (b0 == 172 && b1 is >= 16 and <= 31)
        {
            reason = SsrfRejectionReason.PrivateRfc1918Address;
            return true;
        }

        // 192.168.0.0/16 (RFC1918)
        if (b0 == 192 && b1 == 168)
        {
            reason = SsrfRejectionReason.PrivateRfc1918Address;
            return true;
        }

        // 169.254.0.0/16 (link-local & cloud metadata)
        if (b0 == 169 && b1 == 254)
        {
            reason = SsrfRejectionReason.LinkLocalMetadataAddress;
            return true;
        }

        // 100.64.0.0/10 (CGNAT / NetBird / Tailscale mesh)
        if (b0 == 100 && b1 is >= 64 and <= 127)
        {
            if (!allowCgnat)
            {
                reason = SsrfRejectionReason.CgnatAddress;
                return true;
            }

            reason = SsrfRejectionReason.None;
            return false;
        }

        // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved / broadcast)
        if (b0 >= 224)
        {
            reason = SsrfRejectionReason.UnspecifiedOrReservedAddress;
            return true;
        }

        reason = SsrfRejectionReason.None;
        return false;
    }

    private static bool TryParseLiteralOrObfuscatedIp(string host, out IPAddress address)
    {
        if (IPAddress.TryParse(host, out var parsed) && parsed is not null)
        {
            address = parsed;
            return true;
        }

        // Handle integer, hex, or octal IPv4 notations (e.g. 2130706433, 0x7f000001, 0177.0.0.1).
        if (uint.TryParse(host, NumberStyles.None, CultureInfo.InvariantCulture, out var decimalIp))
        {
            address = IPv4FromUint(decimalIp);
            return true;
        }

        if (host.StartsWith("0x", StringComparison.OrdinalIgnoreCase) &&
            uint.TryParse(host[2..], NumberStyles.HexNumber, CultureInfo.InvariantCulture, out var hexIp))
        {
            address = IPv4FromUint(hexIp);
            return true;
        }

        var parts = host.Split('.');
        if (parts.Length is >= 2 and <= 4 && parts.All(IsNumericPart))
        {
            if (TryParseDottedIpv4Parts(parts, out var dottedIp))
            {
                address = dottedIp;
                return true;
            }
        }

        address = IPAddress.None;
        return false;
    }

    private static IPAddress IPv4FromUint(uint value) =>
        new([(byte)(value >> 24), (byte)(value >> 16), (byte)(value >> 8), (byte)value]);

    private static bool IsNumericPart(string part)
    {
        if (part.Length == 0)
        {
            return false;
        }

        if (part.StartsWith("0x", StringComparison.OrdinalIgnoreCase))
        {
            return part.Length > 2 && part[2..].All(Uri.IsHexDigit);
        }

        return part.All(char.IsAsciiDigit);
    }

    private static bool TryParseDottedIpv4Parts(string[] parts, out IPAddress address)
    {
        Span<uint> values = stackalloc uint[parts.Length];
        for (var i = 0; i < parts.Length; i++)
        {
            var part = parts[i];
            if (part.StartsWith("0x", StringComparison.OrdinalIgnoreCase))
            {
                if (!uint.TryParse(part[2..], NumberStyles.HexNumber, CultureInfo.InvariantCulture, out values[i]))
                {
                    address = IPAddress.None;
                    return false;
                }
            }
            else if (part.Length > 1 && part[0] == '0')
            {
                try
                {
                    values[i] = Convert.ToUInt32(part, 8);
                }
                catch
                {
                    address = IPAddress.None;
                    return false;
                }
            }
            else if (!uint.TryParse(part, NumberStyles.None, CultureInfo.InvariantCulture, out values[i]))
            {
                address = IPAddress.None;
                return false;
            }
        }

        uint combined = parts.Length switch
        {
            2 => (values[0] << 24) | values[1],
            3 => (values[0] << 24) | (values[1] << 16) | values[2],
            4 => (values[0] << 24) | (values[1] << 16) | (values[2] << 8) | values[3],
            _ => 0,
        };

        address = IPv4FromUint(combined);
        return true;
    }

    private static bool IsSameOrigin(Uri a, Uri b) =>
        string.Equals(a.Scheme, b.Scheme, StringComparison.OrdinalIgnoreCase) &&
        string.Equals(NormalizeHost(a.Host), NormalizeHost(b.Host), StringComparison.OrdinalIgnoreCase) &&
        a.Port == b.Port;
}
