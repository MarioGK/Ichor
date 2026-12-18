using System.Globalization;
using System.Net;

namespace Noe.Vpn;

/// <summary>
/// Helper for configuring gVisor userspace netstack mode (<c>NB_USE_NETSTACK_MODE=true</c>)
/// and loopback SOCKS5 proxying (<c>127.0.0.1:1080</c>) per spike F03.
/// </summary>
public static class NetBirdSocketsProxyHelper
{
    public const string NetstackModeEnvVar = "NB_USE_NETSTACK_MODE";
    public const string Socks5AddressEnvVar = "NB_SOCKS5_LISTENER_ADDRESS";
    public const string Socks5PortEnvVar = "NB_SOCKS5_LISTENER_PORT";

    public static void ValidateOptions(NetBirdClientOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        ArgumentException.ThrowIfNullOrWhiteSpace(options.Socks5ListenerAddress);

        if (options.Socks5ListenerPort is < 1 or > 65535)
            throw new ArgumentOutOfRangeException(nameof(options), "SOCKS5 listener port must be in 1..65535.");

        bool isLoopback = string.Equals(options.Socks5ListenerAddress, "localhost", StringComparison.OrdinalIgnoreCase)
            || (IPAddress.TryParse(options.Socks5ListenerAddress, out var ip) && IPAddress.IsLoopback(ip));
        if (!isLoopback)
        {
            throw new ArgumentException(
                "NetBird netstack SOCKS5 listener must bind strictly to a loopback address.",
                nameof(options));
        }
    }

    public static Uri GetSocks5ProxyUri(NetBirdClientOptions options)
    {
        ValidateOptions(options);
        string host = IPAddress.TryParse(options.Socks5ListenerAddress, out var ip)
            && ip.AddressFamily == System.Net.Sockets.AddressFamily.InterNetworkV6
            ? $"[{ip}]"
            : options.Socks5ListenerAddress;
        return new Uri($"socks5://{host}:{options.Socks5ListenerPort}");
    }

    public static IWebProxy CreateSocks5Proxy(NetBirdClientOptions options) =>
        new WebProxy(GetSocks5ProxyUri(options));

    public static SocketsHttpHandler CreateSocketsHttpHandler(NetBirdClientOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        var handler = new SocketsHttpHandler
        {
            AllowAutoRedirect = false,
            UseCookies = false
        };

        if (options.UseNetstackMode)
        {
            handler.UseProxy = true;
            handler.Proxy = CreateSocks5Proxy(options);
        }

        return handler;
    }

    public static IReadOnlyDictionary<string, string?> BuildNetstackEnvironment(NetBirdClientOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        if (!options.UseNetstackMode)
            return new Dictionary<string, string?>(StringComparer.Ordinal);

        ValidateOptions(options);
        return new Dictionary<string, string?>(StringComparer.Ordinal)
        {
            [NetstackModeEnvVar] = "true",
            [Socks5AddressEnvVar] = options.Socks5ListenerAddress,
            [Socks5PortEnvVar] = options.Socks5ListenerPort.ToString(CultureInfo.InvariantCulture)
        };
    }

    public static IReadOnlyList<string> BuildUpArguments(
        NetBirdClientOptions options,
        string? setupKeyFilePath = null,
        string? hostname = null)
    {
        ArgumentNullException.ThrowIfNull(options);
        var args = new List<string> { "up" };

        string configPath = options.ResolvedConfigFilePath;
        NetBirdArgGuard.RejectLeadingDash(configPath, nameof(options.ConfigFilePath));
        args.Add("--config");
        args.Add(configPath);

        if (options.ManagementUrl is not null)
        {
            string managementUrl = options.ManagementUrl.ToString();
            NetBirdArgGuard.RejectLeadingDash(managementUrl, nameof(options.ManagementUrl));
            args.Add("--management-url");
            args.Add(managementUrl);
        }

        if (!string.IsNullOrWhiteSpace(hostname))
        {
            NetBirdArgGuard.RejectLeadingDash(hostname, nameof(hostname));
            args.Add("--hostname");
            args.Add(hostname);
        }

        if (!string.IsNullOrWhiteSpace(setupKeyFilePath))
        {
            NetBirdArgGuard.RejectLeadingDash(setupKeyFilePath, nameof(setupKeyFilePath));
            args.Add("--setup-key-file");
            args.Add(setupKeyFilePath);
        }

        return args;
    }
}
