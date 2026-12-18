using NeoAstra;

namespace Noe.Desktop;

/// <summary>Pure navigation-guard outcome mapped to NeoAstra decisions.</summary>
public enum DesktopNavigationAction
{
    Allow,
    NavigateCurrent,
    OpenExternal,
    Cancel,
}

/// <summary>
/// Pure navigation and new-window security boundary for <c>Noe.Desktop</c>.
/// Keeps the WebView strictly pinned to the configured origin while handing only
/// user-initiated, credential-free <c>http</c>/<c>https</c> external links to the OS browser.
/// </summary>
public static class DesktopNavigationPolicy
{
    /// <summary>
    /// Evaluates a <c>NavigationRequested</c> event against <paramref name="allowedOrigin"/>.
    /// </summary>
    public static DesktopNavigationAction EvaluateNavigation(
        Uri allowedOrigin,
        Uri? requestUri,
        bool isUserInitiated)
    {
        ArgumentNullException.ThrowIfNull(allowedOrigin);

        if (requestUri is null)
        {
            return DesktopNavigationAction.Cancel;
        }

        if (IsSameOrigin(allowedOrigin, requestUri))
        {
            return DesktopNavigationAction.Allow;
        }

        if (isUserInitiated && IsSafeExternalWebUri(requestUri))
        {
            return DesktopNavigationAction.OpenExternal;
        }

        return DesktopNavigationAction.Cancel;
    }

    /// <summary>
    /// Evaluates a <c>NewWindowRequested</c> event against <paramref name="allowedOrigin"/>.
    /// Same-origin user-initiated popups navigate the current view; external user-initiated
    /// web links open in the OS default browser; everything else is canceled.
    /// </summary>
    public static DesktopNavigationAction EvaluateNewWindow(
        Uri allowedOrigin,
        Uri? targetUri,
        bool isUserInitiated)
    {
        ArgumentNullException.ThrowIfNull(allowedOrigin);

        if (targetUri is null || !isUserInitiated)
        {
            return DesktopNavigationAction.Cancel;
        }

        if (IsSameOrigin(allowedOrigin, targetUri))
        {
            return DesktopNavigationAction.NavigateCurrent;
        }

        if (IsSafeExternalWebUri(targetUri))
        {
            return DesktopNavigationAction.OpenExternal;
        }

        return DesktopNavigationAction.Cancel;
    }

    /// <summary>Maps <see cref="DesktopNavigationAction"/> to <see cref="NeoNavigationDecision"/>.</summary>
    public static NeoNavigationDecision ToNeoNavigationDecision(DesktopNavigationAction action) => action switch
    {
        DesktopNavigationAction.Allow => NeoNavigationDecision.Allow,
        DesktopNavigationAction.OpenExternal => NeoNavigationDecision.OpenExternal,
        _ => NeoNavigationDecision.Cancel,
    };

    /// <summary>Maps <see cref="DesktopNavigationAction"/> to <see cref="NeoNewWindowDecision"/>.</summary>
    public static NeoNewWindowDecision ToNeoNewWindowDecision(DesktopNavigationAction action) => action switch
    {
        DesktopNavigationAction.NavigateCurrent => NeoNewWindowDecision.NavigateCurrent,
        DesktopNavigationAction.OpenExternal => NeoNewWindowDecision.OpenExternal,
        _ => NeoNewWindowDecision.Cancel,
    };

    /// <summary>
    /// True only when <paramref name="candidate"/> is an absolute <c>http</c>/<c>https</c> URI
    /// matching <paramref name="allowedOrigin"/> in scheme, IDN host, and effective port,
    /// with no userinfo credentials and no control/whitespace characters.
    /// </summary>
    public static bool IsSameOrigin(Uri allowedOrigin, Uri candidate)
    {
        ArgumentNullException.ThrowIfNull(allowedOrigin);
        ArgumentNullException.ThrowIfNull(candidate);

        if (!allowedOrigin.IsAbsoluteUri || !candidate.IsAbsoluteUri)
        {
            return false;
        }

        if (candidate.Scheme is not ("http" or "https"))
        {
            return false;
        }

        if (string.IsNullOrEmpty(candidate.Host) || !string.IsNullOrEmpty(candidate.UserInfo))
        {
            return false;
        }

        if (ContainsControlOrWhitespace(candidate.OriginalString))
        {
            return false;
        }

        return string.Equals(allowedOrigin.Scheme, candidate.Scheme, StringComparison.OrdinalIgnoreCase)
            && string.Equals(allowedOrigin.IdnHost, candidate.IdnHost, StringComparison.OrdinalIgnoreCase)
            && allowedOrigin.Port == candidate.Port;
    }

    /// <summary>
    /// True only for <c>127.0.0.1</c>, <c>[::1]</c>, and <c>localhost</c> (case-insensitive).
    /// </summary>
    public static bool IsLoopbackHost(Uri uri)
    {
        ArgumentNullException.ThrowIfNull(uri);
        if (!uri.IsAbsoluteUri || string.IsNullOrEmpty(uri.Host))
        {
            return false;
        }

        return uri.Host.Equals("127.0.0.1", StringComparison.Ordinal)
            || uri.Host.Equals("[::1]", StringComparison.Ordinal)
            || uri.Host.Equals("::1", StringComparison.Ordinal)
            || uri.Host.Equals("localhost", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>
    /// True only for absolute <c>http</c> or <c>https</c> URIs with a non-empty host,
    /// no userinfo credentials, no control/whitespace characters, and bounded length.
    /// Explicitly excludes <c>file:</c>, <c>javascript:</c>, <c>data:</c>, <c>app:</c>, <c>mailto:</c>, etc.
    /// </summary>
    public static bool IsSafeExternalWebUri(Uri? uri)
    {
        if (uri is null || !uri.IsAbsoluteUri)
        {
            return false;
        }

        if (uri.Scheme is not ("http" or "https"))
        {
            return false;
        }

        if (string.IsNullOrEmpty(uri.Host) || !string.IsNullOrEmpty(uri.UserInfo))
        {
            return false;
        }

        var raw = uri.OriginalString;
        if (raw.Length > BootstrapTarget.MaxUriLength || ContainsControlOrWhitespace(raw))
        {
            return false;
        }

        return true;
    }

    /// <summary>Detects ASCII/Unicode control characters and whitespace anywhere in a string.</summary>
    public static bool ContainsControlOrWhitespace(string value)
    {
        foreach (var ch in value)
        {
            if (char.IsControl(ch) || char.IsWhiteSpace(ch))
            {
                return true;
            }
        }

        return false;
    }
}
