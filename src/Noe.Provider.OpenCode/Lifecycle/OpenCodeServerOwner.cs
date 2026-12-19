using System.Net;
using System.Net.Sockets;
using Noe.Provider.OpenCode.Probe;

namespace Noe.Provider.OpenCode.Lifecycle;

/// <summary>
/// Exception thrown when an OpenCode server cannot be started, attached, or verified.
/// </summary>
public sealed class OpenCodeServerException : Exception
{
    public OpenCodeServerException(string message, OpenCodeProbeStatus? probeStatus = null, Exception? innerException = null)
        : base(message, innerException)
    {
        ProbeStatus = probeStatus;
    }

    public OpenCodeProbeStatus? ProbeStatus { get; }
}

/// <summary>
/// Configuration for <see cref="OpenCodeServerOwner"/>.
/// </summary>
public sealed record OpenCodeServerOwnerOptions
{
    public required string ProviderInstanceId { get; init; }
    public string BinaryPath { get; init; } = "opencode";
    public string WorkingDirectory { get; init; } = Environment.CurrentDirectory;
    public string? InstanceStateDirectory { get; init; }
    public string? ExternalServerUrl { get; init; }
    public string? ServerPassword { get; init; }
    public string Hostname { get; init; } = "127.0.0.1";
    public int Port { get; init; }
    public IReadOnlyDictionary<string, string>? EnvironmentOverrides { get; init; }
    public TimeSpan StartupTimeout { get; init; } = TimeSpan.FromSeconds(30);
    public TimeSpan ProbeTimeout { get; init; } = TimeSpan.FromSeconds(5);
    public TimeSpan ShutdownGracePeriod { get; init; } = TimeSpan.FromSeconds(5);
    public TimeSpan IdleShutdownDelay { get; init; } = TimeSpan.Zero;
    public bool DisableV2BackgroundCompaction { get; init; }

    public override string ToString()
    {
        var sb = new System.Text.StringBuilder();
        sb.Append("OpenCodeServerOwnerOptions { ");
        sb.Append("ProviderInstanceId = ").Append(ProviderInstanceId);
        sb.Append(", BinaryPath = ").Append(BinaryPath);
        sb.Append(", WorkingDirectory = ").Append(WorkingDirectory);
        sb.Append(", InstanceStateDirectory = ").Append(InstanceStateDirectory ?? "<null>");
        sb.Append(", ExternalServerUrl = ").Append(ExternalServerUrl ?? "<null>");
        sb.Append(", ServerPassword = ").Append(string.IsNullOrEmpty(ServerPassword) ? "<null>" : "<redacted>");
        sb.Append(", Hostname = ").Append(Hostname);
        sb.Append(", Port = ").Append(Port);

        if (EnvironmentOverrides is null || EnvironmentOverrides.Count == 0)
        {
            sb.Append(", EnvironmentOverrides = {}");
        }
        else
        {
            sb.Append(", EnvironmentOverrides = { ");
            var first = true;
            foreach (var key in EnvironmentOverrides.Keys.OrderBy(static k => k, StringComparer.Ordinal))
            {
                if (!first)
                {
                    sb.Append(", ");
                }

                first = false;
                sb.Append(key).Append(" = <redacted>");
            }

            sb.Append(" }");
        }

        sb.Append(", StartupTimeout = ").Append(StartupTimeout);
        sb.Append(", ProbeTimeout = ").Append(ProbeTimeout);
        sb.Append(", ShutdownGracePeriod = ").Append(ShutdownGracePeriod);
        sb.Append(", IdleShutdownDelay = ").Append(IdleShutdownDelay);
        sb.Append(", DisableV2BackgroundCompaction = ").Append(DisableV2BackgroundCompaction);
        sb.Append(" }");
        return sb.ToString();
    }
}

/// <summary>
/// Ref-counted lease on an active OpenCode server (managed or attached external).
/// Disposing the last lease triggers managed server shutdown (immediately or after configured idle delay).
/// </summary>
public sealed class OpenCodeServerLease : IAsyncDisposable
{
    private readonly Func<ValueTask> _releaseAsync;
    private int _disposed;

    internal OpenCodeServerLease(
        string providerInstanceId,
        string baseUrl,
        int port,
        OpenCodeGeneration generation,
        OpenCodeSemanticVersion version,
        bool supportsV2NativeBackgroundCompaction,
        string? serverPassword,
        bool isExternal,
        int? pid,
        Func<ValueTask> releaseAsync)
    {
        ProviderInstanceId = providerInstanceId;
        BaseUrl = baseUrl;
        Port = port;
        Generation = generation;
        Version = version;
        SupportsV2NativeBackgroundCompaction = supportsV2NativeBackgroundCompaction;
        ServerPassword = serverPassword;
        IsExternal = isExternal;
        Pid = pid;
        _releaseAsync = releaseAsync;
    }

    public string ProviderInstanceId { get; }
    public string BaseUrl { get; }
    public int Port { get; }
    public OpenCodeGeneration Generation { get; }
    public OpenCodeSemanticVersion Version { get; }
    public bool SupportsV2NativeBackgroundCompaction { get; }
    public string? ServerPassword { get; }
    public bool IsExternal { get; }
    public int? Pid { get; }

    public ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
        {
            return ValueTask.CompletedTask;
        }

        return _releaseAsync();
    }
}

/// <summary>
/// Idempotently acquires, starts, and ref-counts a managed <c>opencode serve --hostname 127.0.0.1 --port &lt;port&gt;</c>
/// process (or attaches to an existing configured external server URL) with isolated per-instance environments
/// and graceful <c>SIGTERM</c> → <c>SIGKILL</c> shutdown.
/// </summary>
public sealed class OpenCodeServerOwner : IAsyncDisposable
{
    private sealed record ActiveServerState(
        string BaseUrl,
        int Port,
        OpenCodeGeneration Generation,
        OpenCodeSemanticVersion Version,
        bool SupportsV2NativeBackgroundCompaction,
        string? ServerPassword,
        bool IsExternal,
        IOpenCodeManagedProcess? Process);

    private readonly OpenCodeServerOwnerOptions _options;
    private readonly OpenCodeVersionProbe _probe;
    private readonly IOpenCodeProcessLauncher _launcher;
    private readonly OpenCodeServerLedger? _ledger;
    private readonly IProcessInspector _processInspector;
    private readonly Func<int> _portAllocator;
    private readonly IReadOnlyDictionary<string, string>? _hostEnvironment;
    private readonly TimeProvider _timeProvider;
    private readonly SemaphoreSlim _gate = new(1, 1);

    private ActiveServerState? _active;
    private int _activeLeaseCount;
    private CancellationTokenSource? _idleShutdownCts;
    private Task? _idleShutdownTask;
    private bool _disposed;

    public OpenCodeServerOwner(
        OpenCodeServerOwnerOptions options,
        OpenCodeVersionProbe probe,
        IOpenCodeProcessLauncher? launcher = null,
        OpenCodeServerLedger? ledger = null,
        IProcessInspector? processInspector = null,
        Func<int>? portAllocator = null,
        IReadOnlyDictionary<string, string>? hostEnvironment = null,
        TimeProvider? timeProvider = null)
    {
        ArgumentNullException.ThrowIfNull(options);
        ArgumentException.ThrowIfNullOrWhiteSpace(options.ProviderInstanceId);
        ArgumentNullException.ThrowIfNull(probe);

        _options = options;
        _probe = probe;
        _processInspector = processInspector ?? SystemProcessInspector.Shared;
        _timeProvider = timeProvider ?? TimeProvider.System;
        _launcher = launcher ?? new SystemOpenCodeProcessLauncher(_processInspector, _timeProvider);
        _ledger = ledger;
        _portAllocator = portAllocator ?? AllocateLoopbackPort;
        _hostEnvironment = hostEnvironment;
    }

    public int ActiveLeaseCount => Volatile.Read(ref _activeLeaseCount);

    public bool IsRunning
    {
        get
        {
            var active = Volatile.Read(ref _active);
            if (active is null)
            {
                return false;
            }

            return active.IsExternal || (active.Process is not null && !active.Process.HasExited);
        }
    }

    /// <summary>
    /// Idempotently acquires a ref-counted lease to the OpenCode server, starting the managed process
    /// or attaching to the configured external URL on demand.
    /// </summary>
    public async Task<OpenCodeServerLease> AcquireAsync(CancellationToken cancellationToken = default)
    {
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            _ = CancelIdleShutdownUnlocked();

            if (_active is not null)
            {
                if (_active.IsExternal || (_active.Process is not null && !_active.Process.HasExited))
                {
                    return CreateLeaseUnlocked(_active);
                }

                // Cached managed process exited unexpectedly; clean up before restarting.
                await TeardownActiveUnlockedAsync(cancellationToken).ConfigureAwait(false);
            }

            _active = !string.IsNullOrWhiteSpace(_options.ExternalServerUrl)
                ? await AttachExternalUnlockedAsync(cancellationToken).ConfigureAwait(false)
                : await StartManagedUnlockedAsync(cancellationToken).ConfigureAwait(false);

            return CreateLeaseUnlocked(_active);
        }
        finally
        {
            _gate.Release();
        }
    }

    /// <summary>
    /// Immediately stops a managed server that currently has no active leases (does nothing for external servers).
    /// </summary>
    public async Task StopIdleAsync(CancellationToken cancellationToken = default)
    {
        await _gate.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (_activeLeaseCount > 0 || _active is null || _active.IsExternal)
            {
                return;
            }

            _ = CancelIdleShutdownUnlocked();
            await TeardownActiveUnlockedAsync(cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _gate.Release();
        }
    }

    public async ValueTask DisposeAsync()
    {
        Task? pendingIdleTask = null;

        await _gate.WaitAsync().ConfigureAwait(false);
        try
        {
            if (_disposed)
            {
                return;
            }

            _disposed = true;
            pendingIdleTask = CancelIdleShutdownUnlocked();
            _activeLeaseCount = 0;

            if (_active is not null && !_active.IsExternal)
            {
                await TeardownActiveUnlockedAsync(CancellationToken.None).ConfigureAwait(false);
            }
            else
            {
                _active = null;
            }
        }
        finally
        {
            _gate.Release();
        }

        if (pendingIdleTask is not null)
        {
            try
            {
                await pendingIdleTask.ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
            }
        }

        _gate.Dispose();
    }

    private OpenCodeServerLease CreateLeaseUnlocked(ActiveServerState state)
    {
        Interlocked.Increment(ref _activeLeaseCount);
        return new OpenCodeServerLease(
            providerInstanceId: _options.ProviderInstanceId,
            baseUrl: state.BaseUrl,
            port: state.Port,
            generation: state.Generation,
            version: state.Version,
            supportsV2NativeBackgroundCompaction: state.SupportsV2NativeBackgroundCompaction,
            serverPassword: state.ServerPassword,
            isExternal: state.IsExternal,
            pid: state.Process?.Pid,
            releaseAsync: () => ReleaseLeaseAsync(state));
    }

    private async ValueTask ReleaseLeaseAsync(ActiveServerState leasedState)
    {
        await _gate.WaitAsync().ConfigureAwait(false);
        try
        {
            if (_disposed || !ReferenceEquals(_active, leasedState))
            {
                return;
            }

            var remaining = Interlocked.Decrement(ref _activeLeaseCount);
            if (remaining > 0)
            {
                return;
            }

            if (remaining < 0)
            {
                Interlocked.Exchange(ref _activeLeaseCount, 0);
            }

            if (leasedState.IsExternal)
            {
                return;
            }

            if (_options.IdleShutdownDelay <= TimeSpan.Zero)
            {
                await TeardownActiveUnlockedAsync(CancellationToken.None).ConfigureAwait(false);
                return;
            }

            ScheduleIdleShutdownUnlocked(leasedState);
        }
        finally
        {
            _gate.Release();
        }
    }

    private void ScheduleIdleShutdownUnlocked(ActiveServerState expectedState)
    {
        _ = CancelIdleShutdownUnlocked();
        var cts = new CancellationTokenSource();
        _idleShutdownCts = cts;
        _idleShutdownTask = RunIdleShutdownAsync(expectedState, _options.IdleShutdownDelay, cts.Token);
    }

    private async Task RunIdleShutdownAsync(
        ActiveServerState expectedState,
        TimeSpan delay,
        CancellationToken cancellationToken)
    {
        try
        {
            await Task.Delay(delay, _timeProvider, cancellationToken).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            return;
        }

        await _gate.WaitAsync().ConfigureAwait(false);
        try
        {
            if (_disposed || !ReferenceEquals(_active, expectedState) || _activeLeaseCount > 0)
            {
                return;
            }

            await TeardownActiveUnlockedAsync(CancellationToken.None).ConfigureAwait(false);
        }
        finally
        {
            _gate.Release();
        }
    }

    private Task? CancelIdleShutdownUnlocked()
    {
        var cts = _idleShutdownCts;
        var task = _idleShutdownTask;
        _idleShutdownCts = null;
        _idleShutdownTask = null;

        if (cts is not null)
        {
            cts.Cancel();
            cts.Dispose();
        }

        return task;
    }

    private async Task<ActiveServerState> AttachExternalUnlockedAsync(CancellationToken cancellationToken)
    {
        var externalUrl = _options.ExternalServerUrl!.Trim();
        var probeResult = await _probe.ProbeWhenReadyAsync(
            externalUrl,
            new OpenCodeProbeOptions
            {
                ServerPassword = _options.ServerPassword,
                RequestTimeout = _options.ProbeTimeout,
            },
            cancellationToken).ConfigureAwait(false);

        if (!probeResult.IsSuccess || probeResult.Version is not { } version)
        {
            throw new OpenCodeServerException(
                probeResult.ErrorDetail ?? "Failed to verify external OpenCode server.",
                probeResult.Status);
        }

        var parsedUri = new Uri(externalUrl, UriKind.Absolute);
        return new ActiveServerState(
            BaseUrl: externalUrl.TrimEnd('/'),
            Port: parsedUri.Port,
            Generation: probeResult.Generation,
            Version: version,
            SupportsV2NativeBackgroundCompaction: probeResult.SupportsV2NativeBackgroundCompaction,
            ServerPassword: _options.ServerPassword,
            IsExternal: true,
            Process: null);
    }

    private async Task<ActiveServerState> StartManagedUnlockedAsync(CancellationToken cancellationToken)
    {
        var port = _options.Port > 0 ? _options.Port : _portAllocator();
        var hostname = string.IsNullOrWhiteSpace(_options.Hostname) ? "127.0.0.1" : _options.Hostname.Trim();
        var serverPassword = !string.IsNullOrEmpty(_options.ServerPassword)
            ? _options.ServerPassword
            : OpenCodeEnvironmentBuilder.GenerateServerPassword();

        var isolatedEnv = OpenCodeEnvironmentBuilder.BuildIsolatedEnvironment(
            providerInstanceId: _options.ProviderInstanceId,
            instanceStateDirectory: _options.InstanceStateDirectory,
            serverPassword: serverPassword,
            disableV2BackgroundCompaction: _options.DisableV2BackgroundCompaction,
            explicitOverrides: _options.EnvironmentOverrides,
            hostEnvironment: _hostEnvironment);

        var spec = new OpenCodeProcessLaunchSpec(
            BinaryPath: _options.BinaryPath,
            Arguments: ["serve", "--hostname", hostname, "--port", port.ToString()],
            WorkingDirectory: _options.WorkingDirectory,
            Environment: isolatedEnv,
            ProviderInstanceId: _options.ProviderInstanceId);

        var process = await _launcher.StartAsync(spec, cancellationToken).ConfigureAwait(false);

        try
        {
            var listeningUrl = await process
                .WaitForListeningUrlAsync(_options.StartupTimeout, cancellationToken)
                .ConfigureAwait(false);

            var normalizedUrl = listeningUrl.Trim().TrimEnd('/');
            var probeResult = await _probe.ProbeWhenReadyAsync(
                normalizedUrl,
                new OpenCodeProbeOptions
                {
                    ServerPassword = serverPassword,
                    RequestTimeout = _options.ProbeTimeout,
                },
                cancellationToken).ConfigureAwait(false);

            if (!probeResult.IsSuccess || probeResult.Version is not { } version)
            {
                throw new OpenCodeServerException(
                    probeResult.ErrorDetail ?? "Started OpenCode process failed HTTP generation probe.",
                    probeResult.Status);
            }

            var resolvedPort = Uri.TryCreate(normalizedUrl, UriKind.Absolute, out var resolvedUri) && resolvedUri.Port > 0
                ? resolvedUri.Port
                : port;

            if (_ledger is not null)
            {
                var ownerInfo = _processInspector.Inspect(Environment.ProcessId);
                await _ledger.RecordAsync(
                    new OpenCodeServerLedgerEntry(
                        InstanceKey: _options.ProviderInstanceId,
                        Pid: process.Pid,
                        PidStartTimeUtc: process.StartTimeUtc,
                        BaseUrl: normalizedUrl,
                        Port: resolvedPort,
                        Generation: probeResult.Generation,
                        Version: version.Raw,
                        StartedAt: _timeProvider.GetUtcNow(),
                        WorkingDirectory: _options.WorkingDirectory,
                        OwnerPid: Environment.ProcessId,
                        OwnerPidStartTimeUtc: ownerInfo?.StartTimeUtc),
                    cancellationToken).ConfigureAwait(false);
            }

            return new ActiveServerState(
                BaseUrl: normalizedUrl,
                Port: resolvedPort,
                Generation: probeResult.Generation,
                Version: version,
                SupportsV2NativeBackgroundCompaction: probeResult.SupportsV2NativeBackgroundCompaction,
                ServerPassword: serverPassword,
                IsExternal: false,
                Process: process);
        }
        catch
        {
            await SafeStopAndDisposeProcessAsync(process).ConfigureAwait(false);
            throw;
        }
    }

    private async Task TeardownActiveUnlockedAsync(CancellationToken cancellationToken)
    {
        var current = _active;
        _active = null;

        if (current?.Process is not null)
        {
            await SafeStopAndDisposeProcessAsync(current.Process).ConfigureAwait(false);
        }

        if (_ledger is not null && current is { IsExternal: false })
        {
            try
            {
                await _ledger.RemoveAsync(_options.ProviderInstanceId, cancellationToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                throw;
            }
            catch
            {
                // Best-effort ledger cleanup during teardown.
            }
        }
    }

    private async Task SafeStopAndDisposeProcessAsync(IOpenCodeManagedProcess process)
    {
        try
        {
            await process.StopGracefullyAsync(_options.ShutdownGracePeriod, CancellationToken.None)
                .ConfigureAwait(false);
        }
        catch
        {
            // Best-effort shutdown.
        }

        try
        {
            await process.DisposeAsync().ConfigureAwait(false);
        }
        catch
        {
            // Best-effort dispose.
        }
    }

    private static int AllocateLoopbackPort()
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        listener.Stop();
        return port;
    }
}
