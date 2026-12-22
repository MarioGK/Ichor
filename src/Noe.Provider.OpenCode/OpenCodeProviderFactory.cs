using System.Net;
using System.Text.Json.Serialization;
using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Provider.OpenCode.Lifecycle;
using Noe.Provider.OpenCode.Probe;
using Noe.Provider.OpenCode.V1;
using Noe.Provider.OpenCode.V2;

namespace Noe.Provider.OpenCode;

/// <summary>
/// Exception thrown when an OpenCode HTTP/SSE endpoint violates the direct HTTP/JSON protocol
/// (for example returning an SPA HTML 200 trap, an unexpected redirect, or a malformed JSON payload).
/// Never echoes credentials or sensitive query parameters.
/// </summary>
public sealed class OpenCodeProtocolException : Exception
{
    public OpenCodeProtocolException(string message, HttpStatusCode? statusCode = null, Exception? innerException = null)
        : base(message, innerException)
    {
        StatusCode = statusCode;
    }

    public HttpStatusCode? StatusCode { get; }
}

/// <summary>
/// Configuration options for creating an OpenCode v1 or v2 direct HTTP/SSE provider adapter instance.
/// </summary>
public sealed class OpenCodeProviderOptions
{
    /// <summary>Stable provider instance identity registered with Noe.</summary>
    public ProviderInstanceId InstanceId { get; set; } = new("opencode-default");

    /// <summary>
    /// Base URL of an existing OpenCode server (for example <c>http://127.0.0.1:4096</c>).
    /// When omitted, <see cref="OpenCodeProviderFactory"/> acquires a managed server via <see cref="OpenCodeServerOwner"/>.
    /// </summary>
    public string? BaseUrl { get; set; }

    /// <summary>Optional Basic auth password sent with UTF-8 username <c>opencode</c>.</summary>
    [JsonIgnore]
    public string? ServerPassword { get; set; }

    /// <summary>Executable name or absolute path to the OpenCode CLI binary (used for managed servers).</summary>
    public string BinaryPath { get; set; } = "opencode";

    /// <summary>Default working directory for managed servers and newly opened sessions.</summary>
    public string WorkingDirectory { get; set; } = Environment.CurrentDirectory;

    /// <summary>Optional root directory isolating per-instance OpenCode config and state.</summary>
    public string? InstanceStateDirectory { get; set; }

    /// <summary>Loopback hostname bound by managed <c>opencode serve</c> instances.</summary>
    public string Hostname { get; set; } = "127.0.0.1";

    /// <summary>Explicit port for managed servers; <c>0</c> allocates an ephemeral loopback port.</summary>
    public int Port { get; set; }

    /// <summary>Explicit caller-supplied environment overrides for managed servers.</summary>
    public IReadOnlyDictionary<string, string>? EnvironmentOverrides { get; set; }

    /// <summary>Startup timeout when launching a managed server.</summary>
    public TimeSpan StartupTimeout { get; set; } = TimeSpan.FromSeconds(30);

    /// <summary>Per-endpoint HTTP version probe timeout.</summary>
    public TimeSpan ProbeTimeout { get; set; } = TimeSpan.FromSeconds(5);

    /// <summary>Per-request timeout for synchronous OpenCode REST calls.</summary>
    public TimeSpan RequestTimeout { get; set; } = TimeSpan.FromSeconds(30);

    /// <summary>Grace period between <c>SIGTERM</c> and <c>SIGKILL</c> when shutting down a managed server.</summary>
    public TimeSpan ShutdownGracePeriod { get; set; } = TimeSpan.FromSeconds(5);

    /// <summary>Optional idle shutdown delay for managed servers after the last lease is released.</summary>
    public TimeSpan IdleShutdownDelay { get; set; } = TimeSpan.Zero;

    /// <summary>Maximum SSE silence before treating the stream as stalled (defaults to 45s).</summary>
    public TimeSpan SseStallTimeout { get; set; } = TimeSpan.FromSeconds(45);

    /// <summary>Timeout for establishing an SSE HTTP subscription.</summary>
    public TimeSpan SseConnectTimeout { get; set; } = TimeSpan.FromSeconds(10);

    /// <summary>Initial reconnect backoff delay on SSE disconnect or stall.</summary>
    public TimeSpan SseReconnectDelay { get; set; } = TimeSpan.FromMilliseconds(250);

    /// <summary>Upper bound on SSE reconnect delay.</summary>
    public TimeSpan SseMaxReconnectDelay { get; set; } = TimeSpan.FromSeconds(10);

    /// <summary>Maximum SSE reconnect attempts per turn before failing closed.</summary>
    public int SseMaxReconnectAttempts { get; set; } = 3;

    /// <summary>
    /// Explicitly disables OpenCode v2 native background compaction (even when version &gt;= 2.3.1).
    /// </summary>
    public bool DisableV2BackgroundCompaction { get; set; }

    /// <summary>Optional fallback provider ID for OpenCode v1 <c>session.summarize</c>.</summary>
    public string? DefaultProviderId { get; set; }

    /// <summary>Optional fallback model ID for OpenCode v1 <c>session.summarize</c>.</summary>
    public string? DefaultModelId { get; set; }

    public override string ToString()
    {
        var passwordDisplay = string.IsNullOrEmpty(ServerPassword) ? "<null>" : "<redacted>";
        return $"OpenCodeProviderOptions {{ InstanceId = {InstanceId}, BaseUrl = {BaseUrl ?? "<null>"}, ServerPassword = {passwordDisplay}, BinaryPath = {BinaryPath}, WorkingDirectory = {WorkingDirectory}, Hostname = {Hostname}, Port = {Port} }}";
    }
}

/// <summary>
/// Probes an OpenCode HTTP server (or launches a managed <c>opencode serve</c> via <see cref="OpenCodeServerOwner"/>)
/// and instantiates either <see cref="OpenCodeV1Adapter"/> (<see cref="HarnessParity.OpenCodeV1"/>) or
/// <see cref="OpenCodeV2Adapter"/> (<see cref="HarnessParity.OpenCodeV2"/>). Fails closed on unknown generation or HTML 200 traps.
/// </summary>
public sealed class OpenCodeProviderFactory
{
    private readonly Func<HttpMessageHandler>? _handlerFactory;
    private readonly IOpenCodeProcessLauncher? _processLauncher;
    private readonly OpenCodeServerLedger? _serverLedger;
    private readonly IProcessInspector? _processInspector;
    private readonly Func<int>? _portAllocator;
    private readonly TimeProvider _timeProvider;

    public OpenCodeProviderFactory(
        Func<HttpMessageHandler>? handlerFactory = null,
        IOpenCodeProcessLauncher? processLauncher = null,
        OpenCodeServerLedger? serverLedger = null,
        IProcessInspector? processInspector = null,
        Func<int>? portAllocator = null,
        TimeProvider? timeProvider = null)
    {
        _handlerFactory = handlerFactory;
        _processLauncher = processLauncher;
        _serverLedger = serverLedger;
        _processInspector = processInspector;
        _portAllocator = portAllocator;
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    /// <summary>
    /// Probes an OpenCode server URL and returns a Noe <see cref="ProbeResult"/> without creating an adapter.
    /// </summary>
    public async Task<ProbeResult> ProbeInstanceAsync(
        ProviderInstanceId instanceId,
        string baseUrl,
        string? serverPassword = null,
        TimeSpan? probeTimeout = null,
        bool disableV2BackgroundCompaction = false,
        CancellationToken ct = default)
    {
        OpenCodeHttpHelpers.ParseAndValidateBaseUri(baseUrl);
        using var probe = CreateProbe();
        var raw = await probe.ProbeServerAsync(
            baseUrl,
            new OpenCodeProbeOptions
            {
                ServerPassword = serverPassword,
                RequestTimeout = probeTimeout ?? TimeSpan.FromSeconds(5),
            },
            ct).ConfigureAwait(false);

        return OpenCodeHttpHelpers.MapProbeResult(
            instanceId,
            raw,
            expectedGeneration: null,
            disableV2BackgroundCompaction: disableV2BackgroundCompaction,
            probedAt: _timeProvider.GetUtcNow());
    }

    /// <summary>
    /// Probes the configured OpenCode instance first and returns either <see cref="OpenCodeV1Adapter"/> or
    /// <see cref="OpenCodeV2Adapter"/>. Fails closed with <see cref="OpenCodeServerException"/> on unknown generation,
    /// HTML 200 trap, authentication failure, or unreachable server.
    /// </summary>
    public Task<INoeProviderAdapter> CreateForInstanceAsync(
        ProviderInstanceId instanceId,
        string baseUrl,
        string? serverPassword = null,
        CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(baseUrl);
        return CreateForInstanceAsync(
            new OpenCodeProviderOptions
            {
                InstanceId = instanceId,
                BaseUrl = baseUrl,
                ServerPassword = serverPassword,
            },
            ct);
    }

    /// <summary>
    /// Probes the configured OpenCode instance (external URL or managed <see cref="OpenCodeServerOwner"/>) and selects
    /// the exact generation adapter (<see cref="OpenCodeV1Adapter"/> or <see cref="OpenCodeV2Adapter"/>).
    /// </summary>
    public async Task<INoeProviderAdapter> CreateForInstanceAsync(
        OpenCodeProviderOptions options,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(options);

        if (!string.IsNullOrWhiteSpace(options.BaseUrl))
        {
            OpenCodeHttpHelpers.ParseAndValidateBaseUri(options.BaseUrl);
            var probe = CreateProbe();
            try
            {
                var probeResult = await probe.ProbeWhenReadyAsync(
                    options.BaseUrl,
                    new OpenCodeProbeOptions
                    {
                        ServerPassword = options.ServerPassword,
                        RequestTimeout = options.ProbeTimeout,
                    },
                    ct).ConfigureAwait(false);

                if (!probeResult.IsSuccess || probeResult.Version is not { } version)
                {
                    throw new OpenCodeServerException(
                        probeResult.ErrorDetail ?? "Server failed OpenCode generation probe (fail-closed).",
                        probeResult.Status);
                }

                var adapter = CreateAdapterForGeneration(
                    options,
                    baseUrl: options.BaseUrl.Trim().TrimEnd('/'),
                    serverPassword: options.ServerPassword,
                    generation: probeResult.Generation,
                    version: version,
                    supportsV2NativeBackgroundCompaction: probeResult.SupportsV2NativeBackgroundCompaction && !options.DisableV2BackgroundCompaction,
                    probe: probe,
                    ownedServerOwner: null,
                    ownedServerLease: null);

                probe = null; // ownership transferred to adapter
                return adapter;
            }
            finally
            {
                probe?.Dispose();
            }
        }

        // Managed server lifecycle via OpenCodeServerOwner (E05a).
        var managedProbe = CreateProbe();
        var serverOwner = new OpenCodeServerOwner(
            new OpenCodeServerOwnerOptions
            {
                ProviderInstanceId = options.InstanceId.Value,
                BinaryPath = options.BinaryPath,
                WorkingDirectory = options.WorkingDirectory,
                InstanceStateDirectory = options.InstanceStateDirectory,
                ServerPassword = options.ServerPassword,
                Hostname = options.Hostname,
                Port = options.Port,
                EnvironmentOverrides = options.EnvironmentOverrides,
                StartupTimeout = options.StartupTimeout,
                ProbeTimeout = options.ProbeTimeout,
                ShutdownGracePeriod = options.ShutdownGracePeriod,
                IdleShutdownDelay = options.IdleShutdownDelay,
                DisableV2BackgroundCompaction = options.DisableV2BackgroundCompaction,
            },
            managedProbe,
            _processLauncher,
            _serverLedger,
            _processInspector,
            _portAllocator,
            hostEnvironment: null,
            timeProvider: _timeProvider);

        OpenCodeServerLease? lease = null;
        try
        {
            lease = await serverOwner.AcquireAsync(ct).ConfigureAwait(false);
            var adapter = CreateAdapterForGeneration(
                options,
                baseUrl: lease.BaseUrl,
                serverPassword: lease.ServerPassword,
                generation: lease.Generation,
                version: lease.Version,
                supportsV2NativeBackgroundCompaction: lease.SupportsV2NativeBackgroundCompaction && !options.DisableV2BackgroundCompaction,
                probe: managedProbe,
                ownedServerOwner: serverOwner,
                ownedServerLease: lease);

            managedProbe = null;
            serverOwner = null;
            lease = null;
            return adapter;
        }
        finally
        {
            if (lease is not null)
            {
                await lease.DisposeAsync().ConfigureAwait(false);
            }

            if (serverOwner is not null)
            {
                await serverOwner.DisposeAsync().ConfigureAwait(false);
            }

            managedProbe?.Dispose();
        }
    }

    private INoeProviderAdapter CreateAdapterForGeneration(
        OpenCodeProviderOptions options,
        string baseUrl,
        string? serverPassword,
        OpenCodeGeneration generation,
        OpenCodeSemanticVersion version,
        bool supportsV2NativeBackgroundCompaction,
        OpenCodeVersionProbe probe,
        OpenCodeServerOwner? ownedServerOwner,
        OpenCodeServerLease? ownedServerLease)
    {
        OpenCodeSseReader? sseReader = null;
        HttpClient? httpClient = null;
        try
        {
            // Keep caller-injected handlers independent for replay and custom transports.
            // Otherwise the probe owns one client for the entire adapter lifetime.
            if (_handlerFactory is null)
            {
                httpClient = probe.HttpClient;
                sseReader = new OpenCodeSseReader(httpClient, _timeProvider);
            }
            else
            {
                httpClient = new HttpClient(_handlerFactory(), disposeHandler: false)
                {
                    Timeout = Timeout.InfiniteTimeSpan,
                };
                sseReader = new OpenCodeSseReader(_handlerFactory(), disposeHandler: false, _timeProvider);
            }

            return generation switch
            {
                OpenCodeGeneration.V1 => new OpenCodeV1Adapter(
                    options: options,
                    baseUrl: baseUrl,
                    serverPassword: serverPassword,
                    version: version,
                    httpClient: httpClient,
                    ownsHttpClient: _handlerFactory is not null,
                    probe: probe,
                    ownsProbe: true,
                    sseReader: sseReader,
                    ownsSseReader: true,
                    ownedServerOwner: ownedServerOwner,
                    ownedServerLease: ownedServerLease,
                    timeProvider: _timeProvider),

                OpenCodeGeneration.V2 => new OpenCodeV2Adapter(
                    options: options,
                    baseUrl: baseUrl,
                    serverPassword: serverPassword,
                    version: version,
                    supportsV2NativeBackgroundCompaction: supportsV2NativeBackgroundCompaction,
                    httpClient: httpClient,
                    ownsHttpClient: _handlerFactory is not null,
                    probe: probe,
                    ownsProbe: true,
                    sseReader: sseReader,
                    ownsSseReader: true,
                    ownedServerOwner: ownedServerOwner,
                    ownedServerLease: ownedServerLease,
                    timeProvider: _timeProvider),

                _ => throw new OpenCodeServerException(
                    "Unknown OpenCode server generation (fail-closed).",
                    OpenCodeProbeStatus.NotOpenCode),
            };
        }
        catch
        {
            if (_handlerFactory is not null)
            {
                httpClient?.Dispose();
            }

            sseReader?.Dispose();
            throw;
        }
    }

    private OpenCodeVersionProbe CreateProbe()
    {
        var handler = _handlerFactory?.Invoke();
        return handler is not null
            ? new OpenCodeVersionProbe(handler, disposeHandler: false, _timeProvider)
            : new OpenCodeVersionProbe(_timeProvider);
    }
}
