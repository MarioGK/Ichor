using System.Net;
using System.Net.Sockets;

namespace Noe.Web.Blazor.State;

/// <summary>Outcome of checking a preview URL: the normalized absolute URL, or a user-facing reason it was refused.</summary>
public readonly record struct NoePreviewUrlCheck(bool Allowed, string? Url, string? Reason)
{
    public static NoePreviewUrlCheck Accept(Uri uri) => new(true, uri.AbsoluteUri, null);

    public static NoePreviewUrlCheck Refuse(string reason) => new(false, null, reason);
}

/// <summary>
/// Restricts what the project preview pane will frame. The server never fetches a preview: the viewer's browser loads
/// it in a sandboxed iframe, and only after an explicit click. Only absolute <c>https</c> URLs without credentials are
/// allowed; Noe's own origin is refused (a same-origin frame would escape the iframe sandbox), as are loopback,
/// link-local (cloud metadata), private, and unspecified IP literals and <c>localhost</c> names.
/// </summary>
public static class NoePreviewUrlPolicy
{
    public const int MaxLength = 2048;

    /// <summary>Iframe sandbox tokens: scripts and forms run, but no top navigation, popups escaping the sandbox, or downloads.</summary>
    public const string IframeSandbox = "allow-scripts allow-forms allow-same-origin";

    public static NoePreviewUrlCheck Check(string? input, string? appBaseUri = null)
    {
        string text = (input ?? string.Empty).Trim();
        if (text.Length == 0)
            return NoePreviewUrlCheck.Refuse("Enter an https:// URL.");
        if (text.Length > MaxLength)
            return NoePreviewUrlCheck.Refuse($"URL is longer than {MaxLength} characters.");
        if (text.Any(static c => char.IsControl(c) || char.IsWhiteSpace(c)))
            return NoePreviewUrlCheck.Refuse("URL contains spaces or control characters.");
        if (!Uri.TryCreate(text, UriKind.Absolute, out var uri))
            return NoePreviewUrlCheck.Refuse("Not an absolute URL.");
        if (!string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
            return NoePreviewUrlCheck.Refuse("Only https:// previews are allowed.");
        if (!string.IsNullOrEmpty(uri.UserInfo))
            return NoePreviewUrlCheck.Refuse("URLs with embedded credentials are not allowed.");
        if (string.IsNullOrEmpty(uri.IdnHost))
            return NoePreviewUrlCheck.Refuse("URL has no host.");

        string host = uri.IdnHost.TrimEnd('.');
        if (host.Equals("localhost", StringComparison.OrdinalIgnoreCase)
            || host.EndsWith(".localhost", StringComparison.OrdinalIgnoreCase))
            return NoePreviewUrlCheck.Refuse("Local addresses cannot be previewed.");

        if (IPAddress.TryParse(host.Trim('[', ']'), out var ip) && IsRestricted(ip))
            return NoePreviewUrlCheck.Refuse("Loopback, private, and link-local addresses cannot be previewed.");

        if (appBaseUri is not null
            && Uri.TryCreate(appBaseUri, UriKind.Absolute, out var app)
            && Uri.Compare(uri, app, UriComponents.SchemeAndServer, UriFormat.Unescaped, StringComparison.OrdinalIgnoreCase) == 0)
            return NoePreviewUrlCheck.Refuse("Noe's own pages cannot be framed as a preview.");

        return NoePreviewUrlCheck.Accept(uri);
    }

    private static bool IsRestricted(IPAddress ip)
    {
        if (ip.IsIPv4MappedToIPv6)
            ip = ip.MapToIPv4();

        if (IPAddress.IsLoopback(ip) || ip.Equals(IPAddress.Any) || ip.Equals(IPAddress.IPv6Any) || ip.Equals(IPAddress.IPv6None))
            return true;

        if (ip.AddressFamily == AddressFamily.InterNetworkV6)
            return ip.IsIPv6LinkLocal || ip.IsIPv6SiteLocal || ip.IsIPv6UniqueLocal || ip.IsIPv6Multicast;

        byte[] b = ip.GetAddressBytes();
        return b[0] switch
        {
            0 or 10 or 127 => true,
            100 => b[1] is >= 64 and <= 127,      // carrier-grade NAT
            169 => b[1] == 254,                     // link-local / cloud metadata
            172 => b[1] is >= 16 and <= 31,
            192 => b[1] == 168,
            >= 224 => true,                         // multicast / reserved
            _ => false
        };
    }
}
