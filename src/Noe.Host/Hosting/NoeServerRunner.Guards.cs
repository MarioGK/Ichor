using System.Globalization;
using System.Net;
using Noe.Host.Config;
using Noe.Identity.Sessions;

namespace Noe.Host.Hosting;

public sealed partial class NoeServerRunner
{
    private static readonly string[] LoopbackHosts = ["127.0.0.1", "localhost", "[::1]"];

    /// <summary>
    /// Fills the production Host allow-lists: the configured hostnames plus each listener's own bind host. A wildcard
    /// bind address (<c>*</c>, <c>0.0.0.0</c>, <c>[::]</c>) is never added: it is not a name a legitimate client sends,
    /// and some browsers route <c>0.0.0.0</c> to the local machine, so allowing it would reopen DNS rebinding.
    /// </summary>
    private static void ConfigureProductionGuards(NoeHostGuardOptions guards, NoeConfig config,
        IReadOnlyList<NoeListenerDescriptor>? listeners = null)
    {
        guards.StaticPathPrefixes.Add("/favicon.ico");
        var web = config.Web;
        var privateEndpoint = FindEndpoint(listeners, NoeListenerKind.PrivateUi) ?? NoeListenEndpoint.Parse(web.PrivateListen);
        AddHost(guards.AllowedHosts, web.PrivateHostname);
        if (!privateEndpoint.IsAnyAddress)
        {
            if (IsLoopbackListenHost(privateEndpoint.Host))
            {
                AddLoopbackHosts(guards, privateEndpoint.Port);
            }
            else
            {
                AddHost(guards.AllowedHosts, privateEndpoint.Host, privateEndpoint.Port);
            }
        }

        if (web.LoopbackPort is { } loopbackPort and > 0)
        {
            guards.AddLoopbackHosts(loopbackPort);
        }

        if (!string.IsNullOrEmpty(web.PublicListen))
        {
            AddHost(guards.PublicHosts, web.PublicHostname);
            var publicEndpoint = FindEndpoint(listeners, NoeListenerKind.PublicWebhook) ?? NoeListenEndpoint.Parse(web.PublicListen);
            if (!publicEndpoint.IsAnyAddress)
            {
                AddHost(guards.PublicHosts, publicEndpoint.Host, publicEndpoint.Port);
            }
        }

        if (config.Share.PublicRoute && !guards.PublicPathPrefixes.Contains(NoeListeners.SharePathPrefix))
        {
            guards.PublicPathPrefixes.Add(NoeListeners.SharePathPrefix);
        }
    }

    private static NoeListenEndpoint? FindEndpoint(IReadOnlyList<NoeListenerDescriptor>? listeners, NoeListenerKind kind)
    {
        if (listeners is null) return null;
        for (var i = 0; i < listeners.Count; i++)
        {
            if (listeners[i].Kind == kind) return listeners[i].Endpoint;
        }
        return null;
    }

    private static void AddHost(IList<string> hosts, string? host, int? port = null)
    {
        if (string.IsNullOrWhiteSpace(host))
        {
            return;
        }

        var trimmed = host.Trim();
        var bracketed = IPAddress.TryParse(trimmed.Trim('[', ']'), out var ip) && ip.AddressFamily == System.Net.Sockets.AddressFamily.InterNetworkV6
            ? $"[{ip}]"
            : trimmed;
        var entry = port is { } p and > 0 ? $"{bracketed}:{p.ToString(CultureInfo.InvariantCulture)}" : bracketed;
        if (!hosts.Contains(entry, StringComparer.OrdinalIgnoreCase))
        {
            hosts.Add(entry);
        }
    }

    /// <summary>
    /// Startup warnings for listeners whose Host allow-list is empty: a wildcard bind (<c>*</c>, <c>0.0.0.0</c>,
    /// <c>[::]</c>) contributes no allowed host, so without <c>web.private_hostname</c> / <c>web.public_hostname</c>
    /// every request to that listener (health probes aside) is answered <c>421 Misdirected Request</c>.
    /// </summary>
    public static IReadOnlyList<string> GetHostAllowListWarnings(NoeConfig config) =>
        GetHostAllowListWarnings(config, listeners: null);

    private static IReadOnlyList<string> GetHostAllowListWarnings(NoeConfig config, IReadOnlyList<NoeListenerDescriptor>? listeners)
    {
        ArgumentNullException.ThrowIfNull(config);
        var web = config.Web;
        var warnings = new List<string>(2);

        var privateEndpoint = FindEndpoint(listeners, NoeListenerKind.PrivateUi) ?? NoeListenEndpoint.Parse(web.PrivateListen);
        if (privateEndpoint.IsAnyAddress && string.IsNullOrWhiteSpace(web.PrivateHostname)
            && web.AllowedHosts.Count == 0 && string.IsNullOrWhiteSpace(web.PublicBaseUrl))
        {
            warnings.Add($"web.private_listen = \"{web.PrivateListen}\" binds every interface but web.private_hostname is not set: "
                + "the private listener's Host allow-list is empty, so every UI request to it answers 421 Misdirected Request. "
                + "Set web.private_hostname to the name clients use (a wildcard bind address is never an allowed Host).");
        }

        if (!string.IsNullOrEmpty(web.PublicListen))
        {
            var publicEndpoint = FindEndpoint(listeners, NoeListenerKind.PublicWebhook) ?? NoeListenEndpoint.Parse(web.PublicListen);
            if (publicEndpoint.IsAnyAddress && string.IsNullOrWhiteSpace(web.PublicHostname))
            {
                warnings.Add($"web.public_listen = \"{web.PublicListen}\" binds every interface but web.public_hostname is not set: "
                    + "the public listener's Host allow-list is empty, so every webhook delivery to it answers 421 Misdirected Request. "
                    + "Set web.public_hostname to the name webhook senders use (a wildcard bind address is never an allowed Host).");
            }
        }

        return warnings;
    }

    [LoggerMessage(EventId = 1, Level = LogLevel.Warning, Message = "{Warning}")]
    private static partial void LogHostAllowListWarning(ILogger logger, string warning);

    private static void AddLoopbackHosts(NoeHostGuardOptions guards, int port)
    {
        if (port > 0)
        {
            guards.AddLoopbackHosts(port);
            return;
        }

        // Port 0: the OS picks the port at bind time, so loopback hosts are allowed on any port.
        foreach (var host in LoopbackHosts)
        {
            if (!guards.AllowedHosts.Contains(host))
            {
                guards.AllowedHosts.Add(host);
            }
        }
    }

    private static bool IsLoopbackListenHost(string host) =>
        string.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase)
        || (IPAddress.TryParse(host.Trim('[', ']'), out var ip) && IPAddress.IsLoopback(ip));
}
