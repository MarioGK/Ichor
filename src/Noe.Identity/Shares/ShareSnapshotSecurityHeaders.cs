using System.Collections.Frozen;

namespace Noe.Identity.Shares;

/// <summary>
/// Strict read-only HTTP security headers for sandboxed <c>/s/{token}</c> snapshot responses.
/// </summary>
public static class ShareSnapshotSecurityHeaders
{
    public const string ContentSecurityPolicyHeader = "Content-Security-Policy";
    public const string ContentSecurityPolicyValue =
        "default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src 'self' data:; frame-ancestors 'none'; sandbox";

    public const string ContentTypeOptionsHeader = "X-Content-Type-Options";
    public const string ContentTypeOptionsValue = "nosniff";

    public const string ReferrerPolicyHeader = "Referrer-Policy";
    public const string ReferrerPolicyValue = "no-referrer";

    public const string RobotsTagHeader = "X-Robots-Tag";
    public const string RobotsTagValue = "noindex, nofollow";

    public const string CacheControlHeader = "Cache-Control";
    public const string CacheControlValue = "private, no-store";

    private static readonly FrozenDictionary<string, string> Headers =
        new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            [ContentSecurityPolicyHeader] = ContentSecurityPolicyValue,
            [ContentTypeOptionsHeader] = ContentTypeOptionsValue,
            [ReferrerPolicyHeader] = ReferrerPolicyValue,
            [RobotsTagHeader] = RobotsTagValue,
            [CacheControlHeader] = CacheControlValue
        }.ToFrozenDictionary(StringComparer.OrdinalIgnoreCase);

    /// <summary>
    /// Returns the immutable map of required security headers for snapshot responses.
    /// </summary>
    public static IReadOnlyDictionary<string, string> GetHeaders() => Headers;

    /// <summary>
    /// Applies all required snapshot security headers to the target header dictionary.
    /// </summary>
    public static void Apply(IDictionary<string, string> target)
    {
        ArgumentNullException.ThrowIfNull(target);
        foreach (var (name, value) in Headers)
        {
            target[name] = value;
        }
    }
}
