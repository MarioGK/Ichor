using System.Globalization;
using System.Text;
using Microsoft.Extensions.Diagnostics.HealthChecks;
using Noe.Host.Config;

namespace Noe.Host.Hosting;

/// <summary>Process lifecycle stage reported by <c>/_noe/readyz</c>.</summary>
public enum NoeLifecycleStage
{
    Starting,
    Ready,
    Draining,
    Stopped,
}

/// <summary>Current lifecycle stage. Ready only between "all hosted services started" and "shutdown requested".</summary>
public sealed class NoeReadiness
{
    private int _stage = (int)NoeLifecycleStage.Starting;

    public NoeLifecycleStage Stage => (NoeLifecycleStage)Volatile.Read(ref _stage);

    internal void Set(NoeLifecycleStage stage) => Volatile.Write(ref _stage, (int)stage);
}

/// <summary>
/// Work a module must finish during graceful shutdown (flush journals, release leases, close SSE streams).
/// Hooks run in ascending <see cref="Order"/> as soon as shutdown begins, before hosted services stop.
/// </summary>
public interface INoeShutdownHook
{
    int Order => 0;

    ValueTask OnShutdownAsync(CancellationToken cancellationToken);
}

/// <summary>Readiness check: healthy only in <see cref="NoeLifecycleStage.Ready"/>.</summary>
internal sealed class NoeLifecycleHealthCheck(NoeReadiness readiness) : IHealthCheck
{
    public Task<HealthCheckResult> CheckHealthAsync(HealthCheckContext context, CancellationToken cancellationToken = default)
    {
        var stage = readiness.Stage;
        var description = stage.ToString().ToLowerInvariant();
        return Task.FromResult(stage == NoeLifecycleStage.Ready ? HealthCheckResult.Healthy(description) : HealthCheckResult.Unhealthy(description));
    }
}

/// <summary>
/// Owns process-wide lifecycle: creates the data directories, holds the <c>noe.lock</c> advisory lock
/// (one DB-owning process per data dir), flips readiness, and runs <see cref="INoeShutdownHook"/>s.
/// </summary>
internal sealed partial class NoeLifecycleService(
    NoePaths paths,
    NoeReadiness readiness,
    IEnumerable<INoeShutdownHook> hooks,
    ILogger<NoeLifecycleService> logger) : IHostedLifecycleService, IDisposable
{
    private FileStream? _lock;

    public Task StartingAsync(CancellationToken cancellationToken)
    {
        paths.EnsureCreated();
        try
        {
            _lock = new FileStream(paths.LockFile, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None, bufferSize: 1, FileOptions.None);
        }
        catch (IOException ex)
        {
            throw new InvalidOperationException(
                $"Another noe process already owns '{paths.Root}' (lock '{paths.LockFile}' is held). Stop it, or use a different NOE_HOME.", ex);
        }

        _lock.SetLength(0);
        _lock.Write(Encoding.ASCII.GetBytes(Environment.ProcessId.ToString(CultureInfo.InvariantCulture)));
        _lock.Flush(flushToDisk: true);
        return Task.CompletedTask;
    }

    public Task StartAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    public Task StartedAsync(CancellationToken cancellationToken)
    {
        readiness.Set(NoeLifecycleStage.Ready);
        LogReady(Noe.Web.Endpoints.NoeBuildVersion.Current, paths.Root);
        return Task.CompletedTask;
    }

    public async Task StoppingAsync(CancellationToken cancellationToken)
    {
        readiness.Set(NoeLifecycleStage.Draining);
        LogDraining();
        foreach (var hook in hooks.OrderBy(h => h.Order))
        {
            try
            {
                await hook.OnShutdownAsync(cancellationToken);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                LogHookTimedOut(hook.GetType().Name);
                break;
            }
            catch (Exception ex)
            {
                // One failing hook must not stop the others from flushing.
                LogHookFailed(ex, hook.GetType().Name);
            }
        }
    }

    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    public Task StoppedAsync(CancellationToken cancellationToken)
    {
        readiness.Set(NoeLifecycleStage.Stopped);
        ReleaseLock();
        return Task.CompletedTask;
    }

    public void Dispose() => ReleaseLock();

    private void ReleaseLock()
    {
        _lock?.Dispose();
        _lock = null;
    }

    [LoggerMessage(EventId = 1, Level = LogLevel.Information, Message = "Noe {Version} is ready (home {Root}).")]
    private partial void LogReady(string version, string root);

    [LoggerMessage(EventId = 2, Level = LogLevel.Information, Message = "Noe is draining: readiness is now failing and shutdown hooks are running.")]
    private partial void LogDraining();

    [LoggerMessage(EventId = 3, Level = LogLevel.Warning, Message = "Shutdown timed out while running hook {Hook}; remaining hooks were skipped.")]
    private partial void LogHookTimedOut(string hook);

    [LoggerMessage(EventId = 4, Level = LogLevel.Error, Message = "Shutdown hook {Hook} failed.")]
    private partial void LogHookFailed(Exception exception, string hook);
}
