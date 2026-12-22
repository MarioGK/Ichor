using CodeAlta.Agent;
using Microsoft.Data.Sqlite;
using Noe.Contracts.Mesh;
using Noe.Data.Writers;
using Noe.GitHub.Ingress;
using Noe.Host.Cli.Core;
using Noe.Host.Config;
using Noe.Identity.Sessions;
using Noe.Identity.Shares;
using Noe.Primitives;
using Noe.Sandboxes.Agent37;
using Noe.Web.Endpoints;
using Noe.Web.Streaming;

namespace Noe.Host.Hosting;

/// <summary>Durable identity of this node: its peer id and the incarnation its oplog entries are stamped with.</summary>
/// <param name="PeerId">Stable peer id (authority, admission and mesh).</param>
/// <param name="Incarnation">Oplog incarnation; changes only when a restore installs a new one.</param>
public sealed record NoeNodeIdentity(PeerId PeerId, PeerIncarnationId Incarnation)
{
    public PeerIncarnation ToPeerIncarnation() => new(PeerId, Incarnation);
}

/// <summary>
/// <c>noe up</c>: builds and runs the Noe web host. <c>--demo</c> is a loopback-only, in-memory, seeded node that needs no
/// <c>noe.toml</c> and no credentials; the production node initializes <c>noe.db</c> and <c>noe-stream.db</c> before the
/// host starts and wires the durable SQLite-backed modules.
/// </summary>
public sealed partial class NoeServerRunner : INoeServerRunner
{
    /// <summary>Default <c>--demo</c> port (the desktop loopback port).</summary>
    public const int DefaultDemoPort = NoeWebConfig.DefaultDesktopLoopbackPort;

    /// <summary><c>node.name</c> of a demo node.</summary>
    public const string DemoNodeName = "noe-demo";

    /// <summary>Environment variable that enables the Agent 37 sandbox provider in production.</summary>
    public const string Agent37ApiKeyVariable = "AGENT37_API_KEY";

    /// <summary>Files under the data dir that keep the node identity until the authority store records it.</summary>
    public const string PeerIdFileName = "node-peer-id";

    public const string IncarnationFileName = "node-incarnation";

    private readonly NoeCliContext _context;

    public NoeServerRunner(NoeCliContext context)
    {
        _context = context ?? throw new ArgumentNullException(nameof(context));
    }

    /// <summary>
    /// Maps the Kestrel listener that accepted the request to the guard/share surface. The public webhook listener is
    /// <see cref="NoeRequestSurface.Public"/>, the desktop loopback listener <see cref="NoeRequestSurface.Loopback"/>, the
    /// private UI listener <see cref="NoeRequestSurface.Private"/>; an untagged connection (no Noe listener accepted it)
    /// and anything unknown are treated as public.
    /// </summary>
    public static NoeRequestSurface MapSurface(HttpContext context)
    {
        ArgumentNullException.ThrowIfNull(context);
        return context.TryGetNoeListener() switch
        {
            NoeListenerKind.PublicWebhook => NoeRequestSurface.Public,
            NoeListenerKind.Loopback => NoeRequestSurface.Loopback,
            NoeListenerKind.PrivateUi => NoeRequestSurface.Private,
            _ => NoeRequestSurface.Public,
        };
    }

    public Task<int> RunAsync(NoeUpOptions options, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(options);
        return options.Demo ? RunDemoAsync(options, ct) : RunProductionAsync(options, ct);
    }

    /// <summary>
    /// Initializes both databases, resolves the node identity and builds (does not start) the production host.
    /// </summary>
    /// <param name="config">A validated configuration.</param>
    /// <param name="getEnvironmentVariable">Lookup for host and provider credentials.</param>
    /// <param name="args">Host arguments (e.g. <c>--environment Development</c>).</param>
    /// <param name="ct">Cancels database initialization.</param>
    /// <param name="configureModelProviders">Optional additional CodeAlta providers, including offline executors.</param>
    public static Task<WebApplication> CreateProductionApplicationAsync(NoeConfig config,
        Func<string, string?>? getEnvironmentVariable = null, string[]? args = null, CancellationToken ct = default,
        Action<ModelProviderRegistry>? configureModelProviders = null) =>
        CreateProductionApplicationAsync(config, getEnvironmentVariable, args, ct, configureModelProviders, alreadyValidated: false);

    private static async Task<WebApplication> CreateProductionApplicationAsync(NoeConfig config,
        Func<string, string?>? getEnvironmentVariable, string[]? args, CancellationToken ct,
        Action<ModelProviderRegistry>? configureModelProviders, bool alreadyValidated)
    {
        ArgumentNullException.ThrowIfNull(config);
        if (!alreadyValidated)
        {
            var errors = NoeConfigValidator.Validate(config);
            if (errors.Count > 0)
            {
                throw new NoeConfigException(errors);
            }
        }

        if (config.Authority.Mode == NoeAuthorityMode.Quorum)
        {
            throw new NotSupportedException(
                "authority.mode = \"quorum\" needs voter endpoints, which [authority].voters does not carry yet; run this node in anchor mode.");
        }

        var paths = NoePaths.FromConfig(config);
        await InitializeDatabasesAsync(paths, config, ct).ConfigureAwait(false);
        var identity = ResolveNodeIdentity(paths);
        return BuildProductionApplication(config, identity, getEnvironmentVariable, args, configureModelProviders, alreadyValidated: true);
    }

    /// <summary>
    /// Builds (does not start) the production host. Call <see cref="InitializeDatabasesAsync"/> first;
    /// <see cref="CreateProductionApplicationAsync"/> does both in order.
    /// </summary>
    public static WebApplication BuildProductionApplication(NoeConfig config, NoeNodeIdentity identity,
        Func<string, string?>? getEnvironmentVariable = null, string[]? args = null,
        Action<ModelProviderRegistry>? configureModelProviders = null) =>
        BuildProductionApplication(config, identity, getEnvironmentVariable, args, configureModelProviders, alreadyValidated: false);

    private static WebApplication BuildProductionApplication(NoeConfig config, NoeNodeIdentity identity,
        Func<string, string?>? getEnvironmentVariable, string[]? args,
        Action<ModelProviderRegistry>? configureModelProviders, bool alreadyValidated)
    {
        ArgumentNullException.ThrowIfNull(config);
        ArgumentNullException.ThrowIfNull(identity);
        if (config.Authority.Mode == NoeAuthorityMode.Quorum)
        {
            throw new NotSupportedException(
                "authority.mode = \"quorum\" needs voter endpoints, which [authority].voters does not carry yet; run this node in anchor mode.");
        }

        if (!alreadyValidated)
        {
            var errors = NoeConfigValidator.Validate(config);
            if (errors.Count > 0)
            {
                throw new NoeConfigException(errors);
            }
        }

        getEnvironmentVariable ??= Environment.GetEnvironmentVariable;
        var paths = NoePaths.FromConfig(config);
        var listeners = NoeListeners.Describe(config);
        var webhookSecret = getEnvironmentVariable("NOE_GITHUB_WEBHOOK_SECRET");
        var agent37ApiKey = getEnvironmentVariable(Agent37ApiKeyVariable);

        var app = NoeHostBuilder.CreateWebApplication(args ?? [], config, services =>
            AddProductionServices(services, config, paths, identity, listeners, agent37ApiKey, webhookSecret,
                getEnvironmentVariable, configureModelProviders),
            alreadyValidated: true,
            listeners: listeners);

        if (string.IsNullOrWhiteSpace(agent37ApiKey) && app.Services.GetService<Agent37ClientOptions>() is { } agent37)
            agent37.ApiKeyProvider = app.Services.GetRequiredService<VaultIntegrationSecrets>().GetAgent37Key;

        app.Services.GetRequiredService<NoeFileLog>().Redact = text =>
            app.Services.GetRequiredService<ISecretRedactor>() is { IsConfigured: true } vault
                ? vault.RedactAsync(text, CancellationToken.None).AsTask().GetAwaiter().GetResult() : text;

        foreach (var warning in GetHostAllowListWarnings(config, listeners))
        {
            LogHostAllowListWarning(app.Logger, warning);
        }

        MapPipeline(app, mapGitHubWebhook: app.Services.GetService<GitHubIngressOptions>() is not null);
        return app;
    }

    /// <summary>GitHub ingress, verification and merge are wired when an App id or a webhook secret is configured.</summary>
    public static bool IsGitHubEnabled(NoeConfig config)
    {
        ArgumentNullException.ThrowIfNull(config);
        return config.GitHub.AppId is not null || !string.IsNullOrWhiteSpace(config.GitHub.WebhookSecret);
    }

    /// <summary>Maps <c>[storage]</c> onto writer options, clamped into the ranges the writer accepts.</summary>
    public static SqliteWriterOptions CreateWriterOptions(NoeStorageConfig storage)
    {
        ArgumentNullException.ThrowIfNull(storage);
        var delay = storage.WriterMaxBatchDelayMs <= 0
            ? TimeSpan.Zero
            : TimeSpan.FromMilliseconds(Math.Clamp(storage.WriterMaxBatchDelayMs, 1, 2));
        return new SqliteWriterOptions
        {
            MaxBatchSize = Math.Clamp(storage.WriterMaxBatch, 1, 256),
            MaxBatchBytes = Math.Clamp(storage.WriterMaxBatchBytes, 1, 1 << 20),
            MaxBatchDelay = delay,
            CacheSizeMb = Math.Max(1, storage.CacheSizeMb),
            MmapSizeMb = Math.Max(0, storage.MmapSizeMb),
            JournalSizeLimitMb = Math.Max(0, storage.JournalSizeLimitMb),
        };
    }

    private async Task<int> RunProductionAsync(NoeUpOptions options, CancellationToken ct)
    {
        var error = _context.Error;
        var loader = _context.CreateConfigLoader();
        var load = loader.Load(string.IsNullOrWhiteSpace(options.ConfigPath) ? null : options.ConfigPath);
        if (!load.IsValid)
        {
            foreach (var configError in load.Errors)
            {
                error.WriteLine(configError.ToString());
            }

            return NoeCliExitCodes.UsageOrValidation;
        }

        var config = load.Config;
        if (!TryApplyOverrides(config, options, out var overrideError))
        {
            error.WriteLine(overrideError);
            return NoeCliExitCodes.UsageOrValidation;
        }

        var errors = NoeConfigValidator.Validate(config, load.SourcePath ?? NoePaths.ConfigFileName);
        if (errors.Count > 0)
        {
            foreach (var configError in errors)
            {
                error.WriteLine(configError.ToString());
            }

            return NoeCliExitCodes.UsageOrValidation;
        }

        if (config.Authority.Mode == NoeAuthorityMode.Quorum)
        {
            error.WriteLine("authority.mode = \"quorum\" needs voter endpoints, which [authority].voters does not carry yet; run this node in anchor mode.");
            return NoeCliExitCodes.UsageOrValidation;
        }

        var paths = NoePaths.FromConfig(config);
        WebApplication app;
        try
        {
            app = await CreateProductionApplicationAsync(
                config, _context.GetEnvironmentVariable, args: null, ct, configureModelProviders: null, alreadyValidated: true)
                .ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return NoeCliExitCodes.Error;
        }
        catch (Exception ex) when (ex is IOException or InvalidOperationException or InvalidDataException or SqliteException
                                       or UnauthorizedAccessException or ArgumentException or NotSupportedException)
        {
            error.WriteLine($"noe up failed before start: {ex.Message}");
            using (var log = new NoeFileLog(paths.Logs))
                log.CreateLogger(typeof(NoeServerRunner).FullName!).LogCritical(ex, "Noe {Version} failed before start", NoeBuildVersion.Current);
            return NoeCliExitCodes.Error;
        }

        await using (app.ConfigureAwait(false))
        {
            return await RunUntilShutdownAsync(app, "Noe", options.OpenBrowser, options.NoPidFile ? null : paths, ct).ConfigureAwait(false);
        }
    }

    private static bool TryApplyOverrides(NoeConfig config, NoeUpOptions options, out string error)
    {
        if (!string.IsNullOrWhiteSpace(options.DataDir))
        {
            config.Node.DataDir = Path.GetFullPath(options.DataDir);
        }

        if (options.Role is { } roleText)
        {
            if (!CoreCliValidation.TryParseAnyNodeRole(roleText, out var role, out var roleError))
            {
                error = roleError;
                return false;
            }

            config.Node.Role = role;
        }

        if (options.Bind is not null || options.Port is not null)
        {
            var current = NoeListenEndpoint.Parse(config.Web.PrivateListen);
            config.Web.PrivateListen = new NoeListenEndpoint(current.Scheme, options.Bind ?? current.Host, options.Port ?? current.Port).ToString();
        }

        if (options.PublicPort is { } publicPort)
        {
            var current = NoeListenEndpoint.Parse(string.IsNullOrEmpty(config.Web.PublicListen)
                ? NoeWebConfig.DefaultPublicListen
                : config.Web.PublicListen);
            config.Web.PublicListen = new NoeListenEndpoint(current.Scheme, options.Bind ?? current.Host, publicPort).ToString();
        }

        error = string.Empty;
        return true;
    }
}
