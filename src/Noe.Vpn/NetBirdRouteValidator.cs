using Noe.Contracts.Mesh;

namespace Noe.Vpn;

/// <summary>
/// Enforces strict separation between private NetBird-Only UI routes (<c>/</c> on the private listener)
/// and public webhook routes (<c>/hooks/</c> on the public listener).
/// </summary>
public static class NetBirdRouteValidator
{
    public const string PrivateUiPath = "/";
    public const string PublicWebhookPath = "/hooks/";

    public static string NormalizeHost(string host)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(host);
        return host.Trim().TrimEnd('.').ToLowerInvariant();
    }

    public static void ValidateConfiguredHostnames(NetBirdOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        if (!string.IsNullOrWhiteSpace(options.PrivateHostname) && !string.IsNullOrWhiteSpace(options.PublicHostname))
        {
            if (string.Equals(
                NormalizeHost(options.PrivateHostname),
                NormalizeHost(options.PublicHostname),
                StringComparison.Ordinal))
            {
                throw new InvalidOperationException(
                    $"Private UI hostname '{options.PrivateHostname}' and public webhook hostname '{options.PublicHostname}' must be distinct.");
            }
        }
    }

    public static void ValidateRoute(RouteSpec route, NetBirdOptions options)
    {
        ArgumentNullException.ThrowIfNull(route);
        ArgumentNullException.ThrowIfNull(options);
        ValidateConfiguredHostnames(options);

        string normalizedHost = NormalizeHost(route.Host);

        switch (route.Kind)
        {
            case RouteKind.PrivateUi:
                if (!string.Equals(route.PathPrefix, PrivateUiPath, StringComparison.Ordinal))
                {
                    throw new InvalidOperationException(
                        $"Private UI route must target '{PrivateUiPath}', got '{route.PathPrefix}'.");
                }

                if (!string.IsNullOrWhiteSpace(options.PublicHostname)
                    && string.Equals(normalizedHost, NormalizeHost(options.PublicHostname), StringComparison.Ordinal))
                {
                    throw new InvalidOperationException(
                        $"Private UI route cannot share hostname '{route.Host}' with the public webhook listener.");
                }
                break;

            case RouteKind.PublicWebhook:
                if (!string.Equals(route.PathPrefix, PublicWebhookPath, StringComparison.Ordinal))
                {
                    throw new InvalidOperationException(
                        $"Public webhook route must target '{PublicWebhookPath}', got '{route.PathPrefix}'.");
                }

                if (!string.IsNullOrWhiteSpace(options.PrivateHostname)
                    && string.Equals(normalizedHost, NormalizeHost(options.PrivateHostname), StringComparison.Ordinal))
                {
                    throw new InvalidOperationException(
                        $"Public webhook route cannot share hostname '{route.Host}' with the private UI listener.");
                }
                break;

            default:
                throw new ArgumentOutOfRangeException(nameof(route), route.Kind, "Unsupported route kind.");
        }
    }

    internal static void ValidateDomainSupportsRoute(
        RouteSpec route,
        IReadOnlyList<NetBirdReverseProxyDomain> domains)
    {
        if (domains.Count == 0)
            return;

        string normalizedHost = NormalizeHost(route.Host);
        var matching = FindBestMatchingDomain(normalizedHost, domains);
        if (matching is null)
            return;

        if (route.Kind == RouteKind.PrivateUi && !matching.SupportsPrivate)
        {
            throw new InvalidOperationException(
                $"Cannot place private UI route '{route.Host}' on non-private NetBird domain '{matching.Domain}' (supports_private=false).");
        }

        if (route.Kind == RouteKind.PrivateUi && !matching.Validated)
        {
            throw new InvalidOperationException(
                $"Cannot place private UI route '{route.Host}' on unvalidated NetBird domain '{matching.Domain}'.");
        }
    }

    internal static bool MatchesExistingService(
        RouteSpec route,
        NetBirdProxyService existing,
        int expectedTargetPort)
    {
        bool expectPrivate = route.Kind == RouteKind.PrivateUi;
        if (existing.Private != expectPrivate)
        {
            throw new InvalidOperationException(
                expectPrivate
                    ? $"Hostname '{route.Host}' is already bound to a public (private=false) NetBird service '{existing.Name}'."
                    : $"Hostname '{route.Host}' is already bound to a private (private=true) NetBird service '{existing.Name}'.");
        }

        var targets = existing.Targets ?? [];
        if (targets.Count == 0)
            return false;

        foreach (var target in targets)
        {
            if (!string.Equals(target.Path, route.PathPrefix, StringComparison.Ordinal))
            {
                throw new InvalidOperationException(
                    $"Hostname '{route.Host}' already has a conflicting path '{target.Path}' on service '{existing.Name}' (expected '{route.PathPrefix}').");
            }

            if (target.Port != expectedTargetPort)
            {
                throw new InvalidOperationException(
                    $"Hostname '{route.Host}' already routes to port {target.Port} on service '{existing.Name}' (expected {expectedTargetPort}).");
            }
        }

        return existing.Enabled;
    }

    internal static NetBirdReverseProxyDomain? FindBestMatchingDomain(
        string normalizedHost,
        IReadOnlyList<NetBirdReverseProxyDomain> domains)
    {
        NetBirdReverseProxyDomain? best = null;
        foreach (var domain in domains)
        {
            string normalizedDomain = NormalizeHost(domain.Domain);
            bool matches = string.Equals(normalizedHost, normalizedDomain, StringComparison.Ordinal)
                || normalizedHost.EndsWith("." + normalizedDomain, StringComparison.Ordinal);
            if (!matches)
                continue;

            if (best is null || normalizedDomain.Length > NormalizeHost(best.Domain).Length)
                best = domain;
        }

        return best;
    }
}
