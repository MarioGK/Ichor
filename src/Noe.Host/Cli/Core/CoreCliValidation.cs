using System.Diagnostics.CodeAnalysis;
using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Text.RegularExpressions;
using Noe.Host.Config;
using Noe.Primitives;

namespace Noe.Host.Cli.Core;

/// <summary>Validation and parsing helpers shared by the core CLI commands.</summary>
public static partial class CoreCliValidation
{
    public const string DefaultDemoBind = "127.0.0.1";
    public const int DefaultPrivatePort = 8420;
    public const int DefaultPublicPort = 8421;

    /// <summary>
    /// Returns <see langword="true"/> only for loopback bind targets (<c>127.0.0.1</c>, <c>127.x.x.x</c>,
    /// <c>::1</c>, <c>[::1]</c>, or <c>localhost</c>). Rejects <c>0.0.0.0</c>, <c>::</c>, <c>*</c>, and any non-loopback IP/host.
    /// </summary>
    public static bool IsLoopbackBind(string? bind)
    {
        if (string.IsNullOrWhiteSpace(bind))
        {
            return false;
        }

        var trimmed = bind.Trim();
        if (string.Equals(trimmed, "localhost", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        var bare = trimmed.StartsWith('[') && trimmed.EndsWith(']') ? trimmed[1..^1] : trimmed;
        return IPAddress.TryParse(bare, out var address) && IPAddress.IsLoopback(address);
    }

    /// <summary>Validates and normalizes a bind host for listener URL construction (IPv6 gets wrapped in brackets).</summary>
    public static bool TryNormalizeBindHost(string? bind, [NotNullWhen(true)] out string? normalizedHost, [NotNullWhen(false)] out string? error)
    {
        normalizedHost = null;
        if (string.IsNullOrWhiteSpace(bind))
        {
            error = "Bind address must not be empty.";
            return false;
        }

        var trimmed = bind.Trim();
        if (trimmed is "*")
        {
            normalizedHost = "*";
            error = null;
            return true;
        }

        if (string.Equals(trimmed, "localhost", StringComparison.OrdinalIgnoreCase))
        {
            normalizedHost = "localhost";
            error = null;
            return true;
        }

        var bare = trimmed.StartsWith('[') && trimmed.EndsWith(']') ? trimmed[1..^1] : trimmed;
        if (!IPAddress.TryParse(bare, out var address))
        {
            error = $"Invalid bind address '{bind}'. Expected an IP address (e.g. 127.0.0.1, ::1, 0.0.0.0), 'localhost', or '*'.";
            return false;
        }

        normalizedHost = address.AddressFamily == AddressFamily.InterNetworkV6
            ? $"[{address}]"
            : address.ToString();
        error = null;
        return true;
    }

    public static bool TryValidatePort(int port, string optionName, [NotNullWhen(false)] out string? error)
    {
        if (port is < 1 or > 65535)
        {
            error = $"{optionName} must be between 1 and 65535 (got {port.ToString(CultureInfo.InvariantCulture)}).";
            return false;
        }

        error = null;
        return true;
    }

    public static bool TryParseInitRole(string? text, out NoeNodeRole role, [NotNullWhen(false)] out string? error)
    {
        role = NoeNodeRole.Anchor;
        if (string.IsNullOrWhiteSpace(text))
        {
            error = null;
            return true;
        }

        var normalized = text.Trim().ToLowerInvariant();
        switch (normalized)
        {
            case "anchor":
                role = NoeNodeRole.Anchor;
                error = null;
                return true;
            case "desktop":
                role = NoeNodeRole.Desktop;
                error = null;
                return true;
            case "worker":
                role = NoeNodeRole.Worker;
                error = null;
                return true;
            case "sandbox":
                role = NoeNodeRole.Sandbox;
                error = null;
                return true;
            default:
                error = $"Invalid role '{text}'. Expected one of: anchor, desktop, worker, sandbox.";
                return false;
        }
    }

    public static bool TryParseJoinRole(string? text, out NoeNodeRole role, [NotNullWhen(false)] out string? error)
    {
        role = NoeNodeRole.Desktop;
        if (string.IsNullOrWhiteSpace(text))
        {
            error = null;
            return true;
        }

        var normalized = text.Trim().ToLowerInvariant();
        switch (normalized)
        {
            case "desktop":
                role = NoeNodeRole.Desktop;
                error = null;
                return true;
            case "worker":
                role = NoeNodeRole.Worker;
                error = null;
                return true;
            case "sandbox":
                role = NoeNodeRole.Sandbox;
                error = null;
                return true;
            default:
                error = $"Invalid join role '{text}'. Expected one of: desktop, worker, sandbox.";
                return false;
        }
    }

    public static bool TryParseAnyNodeRole(string? text, out NoeNodeRole role, [NotNullWhen(false)] out string? error)
    {
        role = default;
        if (string.IsNullOrWhiteSpace(text))
        {
            error = "Role must not be empty.";
            return false;
        }

        var normalized = text.Trim().ToLowerInvariant();
        if (NoeTomlNames.NodeRole.TryParse(normalized, out role))
        {
            error = null;
            return true;
        }

        error = $"Invalid role '{text}'. Expected one of: {NoeTomlNames.NodeRole.Allowed}.";
        return false;
    }

    public static bool TryParseAuthorityMode(string? text, out NoeAuthorityMode mode, [NotNullWhen(false)] out string? error)
    {
        mode = NoeAuthorityMode.Anchor;
        if (string.IsNullOrWhiteSpace(text))
        {
            error = null;
            return true;
        }

        var normalized = text.Trim().ToLowerInvariant();
        switch (normalized)
        {
            case "a":
            case "anchor":
                mode = NoeAuthorityMode.Anchor;
                error = null;
                return true;
            case "b":
            case "quorum":
                mode = NoeAuthorityMode.Quorum;
                error = null;
                return true;
            default:
                error = $"Invalid authority mode '{text}'. Expected 'a' (anchor) or 'b' (quorum).";
                return false;
        }
    }

    public static bool TryParseMeshDeployment(string? text, out NoeMeshDeployment deployment, [NotNullWhen(false)] out string? error)
    {
        deployment = NoeMeshDeployment.CloudByop;
        if (string.IsNullOrWhiteSpace(text))
        {
            error = null;
            return true;
        }

        var normalized = text.Trim().ToLowerInvariant();
        if (NoeTomlNames.MeshDeployment.TryParse(normalized, out deployment))
        {
            error = null;
            return true;
        }

        error = $"Invalid mesh deployment '{text}'. Expected one of: {NoeTomlNames.MeshDeployment.Allowed}.";
        return false;
    }

    public static bool TryParseTrustTier(string? text, out PeerTrustLevel tier, [NotNullWhen(false)] out string? error)
    {
        tier = default;
        if (string.IsNullOrWhiteSpace(text))
        {
            error = "Trust tier is required. Expected one of: trusted-admin, worker, sandbox.";
            return false;
        }

        switch (text.Trim().ToLowerInvariant())
        {
            case "trusted-admin":
                tier = PeerTrustLevel.TrustedAdmin;
                error = null;
                return true;
            case "worker":
                tier = PeerTrustLevel.Worker;
                error = null;
                return true;
            case "sandbox":
                tier = PeerTrustLevel.Sandbox;
                error = null;
                return true;
            default:
                error = $"Invalid trust tier '{text}'. Expected one of: trusted-admin, worker, sandbox.";
                return false;
        }
    }

    public static string FormatTrustTier(PeerTrustLevel tier) => tier switch
    {
        PeerTrustLevel.TrustedAdmin => "trusted-admin",
        PeerTrustLevel.Worker => "worker",
        PeerTrustLevel.Sandbox => "sandbox",
        _ => tier.ToString().ToLowerInvariant(),
    };

    public static string FormatAuthorityMode(AuthorityMode mode) => mode switch
    {
        AuthorityMode.AnchorAuthoritative => "anchor",
        AuthorityMode.Quorum => "quorum",
        _ => mode.ToString().ToLowerInvariant(),
    };

    public static string FormatNodeRole(NodeRole role) => role switch
    {
        NodeRole.Anchor => "anchor",
        NodeRole.Desktop => "desktop",
        NodeRole.Worker => "worker",
        NodeRole.Sandbox => "sandbox",
        _ => role.ToString().ToLowerInvariant(),
    };

    public static bool IsValidDnsLabel(string? name) =>
        !string.IsNullOrWhiteSpace(name) && DnsLabelRegex().IsMatch(name);

    public static bool IsValidHttpUrl(string? url) =>
        !string.IsNullOrWhiteSpace(url)
        && Uri.TryCreate(url, UriKind.Absolute, out var uri)
        && (uri.Scheme == Uri.UriSchemeHttps || uri.Scheme == Uri.UriSchemeHttp);

    [GeneratedRegex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", RegexOptions.CultureInvariant)]
    private static partial Regex DnsLabelRegex();
}
