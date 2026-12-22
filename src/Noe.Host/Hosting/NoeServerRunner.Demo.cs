using System.Globalization;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Ui;
using Noe.Git.Worktrees;
using Noe.Host.Cli.Core;
using Noe.Host.Cli.Diagnostics;
using Noe.Host.Config;
using Noe.Identity.Multiplayer;
using Noe.Identity.Sessions;
using Noe.Identity.Shares;
using Noe.Policy.Service;
using Noe.Secrets.Service;
using Noe.Web.Projections;
using Noe.Web.Pty;
using Noe.Web.Push;
using Noe.Web.Streaming;

namespace Noe.Host.Hosting;

public sealed partial class NoeServerRunner
{
    /// <summary>
    /// Normalizes a <c>--demo</c> bind address. Only <c>127.0.0.1</c>, <c>localhost</c> (both bind <c>127.0.0.1</c>),
    /// <c>::1</c> and <c>[::1]</c> (bind <c>[::1]</c>) are accepted; <see langword="null"/> means <c>127.0.0.1</c>.
    /// </summary>
    public static bool TryResolveDemoBindHost(string? bind, out string host)
    {
        var trimmed = bind?.Trim();
        if (string.IsNullOrEmpty(trimmed) || trimmed == "127.0.0.1" || string.Equals(trimmed, "localhost", StringComparison.OrdinalIgnoreCase))
        {
            host = "127.0.0.1";
            return true;
        }

        if (trimmed is "::1" or "[::1]")
        {
            host = "[::1]";
            return true;
        }

        host = string.Empty;
        return false;
    }

    /// <summary>
    /// The demo configuration: one plain-http private listener on loopback, no public or extra loopback listener,
    /// telemetry export off.
    /// </summary>
    /// <param name="bindHost">A host from <see cref="TryResolveDemoBindHost"/>.</param>
    /// <param name="port">Listener port; 0 picks a free port.</param>
    /// <param name="dataDir">Data directory for <c>noe.lock</c>.</param>
    public static NoeConfig CreateDemoConfig(string bindHost, int port, string dataDir)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(bindHost);
        ArgumentException.ThrowIfNullOrWhiteSpace(dataDir);
        ArgumentOutOfRangeException.ThrowIfNegative(port);
        ArgumentOutOfRangeException.ThrowIfGreaterThan(port, 65535);
        if (!TryResolveDemoBindHost(bindHost, out var host))
        {
            throw new ArgumentException("Demo mode binds loopback only (127.0.0.1, localhost, ::1).", nameof(bindHost));
        }

        return new NoeConfig
        {
            Node = new NoeNodeConfig
            {
                Name = DemoNodeName,
                Role = NoeNodeRole.Desktop,
                DataDir = Path.GetFullPath(dataDir),
            },
            Web = new NoeWebConfig
            {
                PrivateListen = $"http://{host}:{port.ToString(CultureInfo.InvariantCulture)}",
                PublicListen = null,
                LoopbackPort = null,
                Protocols = NoeHttpProtocols.Http1AndHttp2,
            },
            Telemetry = new NoeTelemetryConfig { Enabled = false },
        };
    }

    /// <summary>
    /// Builds (does not start) the demo host: seeded in-memory projections and event stream, anonymous loopback viewing
    /// and local admin, demo bot replies and the demo PTY. No GitHub, Agent 37, provider registry or SQLite writer.
    /// </summary>
    public static WebApplication BuildDemoApplication(NoeConfig config, string[]? args = null)
    {
        ArgumentNullException.ThrowIfNull(config);
        var errors = NoeConfigValidator.Validate(config);
        if (errors.Count > 0)
        {
            throw new NoeConfigException(errors);
        }

        var listeners = NoeListeners.Describe(config);
        var privateEndpoint = listeners[0].Endpoint;
        if (!string.IsNullOrEmpty(config.Web.PublicListen) || config.Web.LoopbackPort is > 0
            || !IsLoopbackListenHost(privateEndpoint.Host))
        {
            throw new ArgumentException("A demo host has exactly one loopback listener.", nameof(config));
        }

        var app = NoeHostBuilder.CreateWebApplication(args ?? [], config, services =>
        {
            services.AddSingleton(TimeProvider.System);
            services.TryAddSingleton<CloneLockRegistry>();
            services.AddNoePolicy();
            services.AddNoeVaultService();
            services.TryAddSingleton<ISecretRedactor, VaultServiceSecretRedactor>();
            services.AddNoeShareSnapshots();
            services.AddNoeIdentitySessions(configureGuards: guards =>
            {
                guards.AllowAnonymousLoopbackDemo = true;
                guards.StaticPathPrefixes.Add("/favicon.ico");
                AddLoopbackHosts(guards, privateEndpoint.Port);
            });
            services.AddNoeMultiplayer();
            services.AddNoeDiagnostics(o => o.AllowAnonymousLocalAdmin = true);
            services.AddNoeSeededProjections();
            services.AddSingleton<INoeRichProjectionReader>(sp => sp.GetRequiredService<SeededNoeProjectionReader>());
            services.AddNoeInMemoryEventStream();
            services.AddSingleton<INoeStreamPosition>(sp => sp.GetRequiredService<InMemoryNoeEventStream>());
            AddInteractiveWeb(services, NoePaths.FromConfig(config).Root, isDemo: true);
            services.TryAddSingleton<INoeQueue, DemoUnavailableNoeQueue>();
            services.AddNoeWebPush();
            services.AddNoeDemoWebPty();
        },
        alreadyValidated: true,
        listeners: listeners);

        MapPipeline(app, mapGitHubWebhook: false);
        return app;
    }

    private async Task<int> RunDemoAsync(NoeUpOptions options, CancellationToken ct)
    {
        var error = _context.Error;
        if (options.PublicPort is not null)
        {
            error.WriteLine("Security error: --demo never opens a public listener; remove --public-port.");
            return NoeCliExitCodes.UsageOrValidation;
        }

        if (!TryResolveDemoBindHost(options.Bind, out var host))
        {
            error.WriteLine($"Security error: --demo binds loopback only; '{options.Bind}' is not 127.0.0.1, localhost or ::1.");
            return NoeCliExitCodes.UsageOrValidation;
        }

        var port = options.Port ?? DefaultDemoPort;
        if (port is < 0 or > 65535)
        {
            error.WriteLine($"--port must be between 1 and 65535 (got {port.ToString(CultureInfo.InvariantCulture)}).");
            return NoeCliExitCodes.UsageOrValidation;
        }

        // `noe up` always passes the resolved data dir; only an explicit, non-default one is kept. Otherwise the demo
        // runs in a fresh private temp dir so it never touches (or locks) a real node's data.
        string? tempDir = null;
        string dataDir;
        if (IsExplicitDataDir(options.DataDir))
        {
            dataDir = Path.GetFullPath(options.DataDir!);
        }
        else
        {
            tempDir = CreatePrivateTempDirectory();
            dataDir = tempDir;
        }

        try
        {
            var config = CreateDemoConfig(host, port, dataDir);
            await using var app = BuildDemoApplication(config);
            return await RunUntilShutdownAsync(app, "Noe demo", options.OpenBrowser, pidPaths: null, ct).ConfigureAwait(false);
        }
        finally
        {
            if (tempDir is not null)
            {
                TryDeleteDirectory(tempDir);
            }
        }
    }

    private bool IsExplicitDataDir(string? dataDir)
    {
        if (string.IsNullOrWhiteSpace(dataDir))
        {
            return false;
        }

        var comparison = OperatingSystem.IsWindows() || OperatingSystem.IsMacOS() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
        var requested = Path.TrimEndingDirectorySeparator(Path.GetFullPath(dataDir));
        var defaultDir = Path.TrimEndingDirectorySeparator(_context.ResolveDataDir());
        return !string.Equals(requested, defaultDir, comparison);
    }

    /// <summary>Creates a fresh directory under the temp path that only the current user can open (0700 on Unix).</summary>
    public static string CreatePrivateTempDirectory()
    {
        if (OperatingSystem.IsWindows())
        {
            var path = Path.Combine(Path.GetTempPath(), "noe-demo-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(path);
            return path;
        }

        return Directory.CreateTempSubdirectory("noe-demo-").FullName;
    }

    private static void TryDeleteDirectory(string path)
    {
        try
        {
            if (Directory.Exists(path))
            {
                Directory.Delete(path, recursive: true);
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Best effort: the OS temp cleaner removes a leftover demo dir.
        }
    }
}
