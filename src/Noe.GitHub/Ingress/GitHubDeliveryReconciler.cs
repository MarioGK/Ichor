using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

namespace Noe.GitHub.Ingress;

/// <summary>Why a one-shot reconciliation pass runs (§16.1). There is no periodic trigger by design (Astra L01).</summary>
public enum GitHubReconcileTrigger { Startup, AuthorityChanged, ConnectivityRestored, GapDetected, UncertainEffect, Operator }

/// <summary>One attempt of an App webhook delivery, as listed by <c>GET /app/hook/deliveries</c>.</summary>
/// <param name="Id">Numeric attempt ID used for redelivery and detail reads.</param>
/// <param name="Guid">The <c>X-GitHub-Delivery</c> value shared by all attempts of one delivery.</param>
public sealed record GitHubHookDelivery(
    long Id,
    string Guid,
    DateTimeOffset DeliveredAt,
    bool Redelivery,
    int StatusCode,
    string Status,
    string Event,
    string? Action,
    long? InstallationId = null,
    long? RepositoryId = null)
{
    public bool Succeeded => StatusCode is >= 200 and < 300;
}

public sealed record GitHubHookDeliveryPage(IReadOnlyList<GitHubHookDelivery> Deliveries, string? NextCursor);

/// <summary>A delivery's original request payload, read through the authenticated App API.</summary>
public sealed record GitHubHookDeliveryPayload(long Id, string Guid, string Event, ReadOnlyMemory<byte> PayloadUtf8);

/// <summary>The App webhook delivery API surface reconciliation needs.</summary>
public interface IGitHubHookDeliveryApi
{
    /// <summary><c>GET /app/hook/deliveries?per_page=…&amp;cursor=…</c>, newest first.</summary>
    Task<GitHubHookDeliveryPage> ListHookDeliveriesAsync(string? cursor, int perPage, CancellationToken ct = default);

    /// <summary><c>POST /app/hook/deliveries/{id}/attempts</c>.</summary>
    Task<bool> RedeliverHookDeliveryAsync(long hookDeliveryId, CancellationToken ct = default);

    /// <summary><c>GET /app/hook/deliveries/{id}</c>, returning the request payload.</summary>
    Task<GitHubHookDeliveryPayload?> GetHookDeliveryPayloadAsync(long hookDeliveryId, CancellationToken ct = default);
}

public sealed record GitHubReconciliationReport(
    GitHubReconcileTrigger Trigger,
    int PagesRead,
    int DeliveriesScanned,
    int DistinctDeliveries,
    int AlreadyRecorded,
    int Missing,
    int RedeliveriesRequested,
    int Ingested,
    int Failed,
    int SkippedEvents,
    bool Truncated,
    IReadOnlyList<string> RepairedDeliveryIds);

/// <summary>
/// One-shot gap reconciliation (§16.1, Astra H21). It walks the App's recent deliveries (bounded pages, inside the
/// redelivery window), finds delivery GUIDs with no <c>inbox_receipts</c> row, and repairs each — by redelivery, or
/// by fetching the payload and ingesting it through the same receipt guard. Concurrent triggers share one pass.
/// It never schedules itself: callers trigger it on startup, authority change, reconnect, a detected gap or by hand.
/// </summary>
public sealed partial class GitHubDeliveryReconciler
{
    private readonly IGitHubHookDeliveryApi _api;
    private readonly GitHubInboxStore _inbox;
    private readonly GitHubIngressOptions _options;
    private readonly TimeProvider _time;
    private readonly Func<GitHubWebhookIngress?>? _ingress;
    private readonly ILogger _logger;
    private readonly Lock _gate = new();
    private Task<GitHubReconciliationReport>? _running;

    /// <param name="ingress">Resolves the ingress for <see cref="GitHubReconcileMode.FetchAndIngest"/> (lazily, to avoid a cycle).</param>
    public GitHubDeliveryReconciler(
        IGitHubHookDeliveryApi api,
        GitHubInboxStore inbox,
        GitHubIngressOptions options,
        TimeProvider? timeProvider = null,
        Func<GitHubWebhookIngress?>? ingress = null,
        ILogger<GitHubDeliveryReconciler>? logger = null)
    {
        _api = api ?? throw new ArgumentNullException(nameof(api));
        _inbox = inbox ?? throw new ArgumentNullException(nameof(inbox));
        ArgumentNullException.ThrowIfNull(options);
        _options = options.Validate();
        _time = timeProvider ?? TimeProvider.System;
        _ingress = ingress;
        _logger = logger ?? (ILogger)NullLogger.Instance;
    }

    /// <summary>Runs one pass, or joins the pass already in flight.</summary>
    public Task<GitHubReconciliationReport> ReconcileAsync(GitHubReconcileTrigger trigger, CancellationToken ct = default)
    {
        lock (_gate)
        {
            if (_running is { IsCompleted: false } running)
                return running;
            _running = RunAsync(trigger, ct);
            return _running;
        }
    }

    private async Task<GitHubReconciliationReport> RunAsync(GitHubReconcileTrigger trigger, CancellationToken ct)
    {
        await Task.Yield();
        var horizon = _time.GetUtcNow() - _options.ReconcileWindow;
        var latest = new Dictionary<string, GitHubHookDelivery>(StringComparer.Ordinal);
        int pages = 0, scanned = 0, skipped = 0;
        string? cursor = null;
        bool reachedHorizon = false;
        while (pages < _options.ReconcileMaxPages)
        {
            var page = await _api.ListHookDeliveriesAsync(cursor, 100, ct).ConfigureAwait(false);
            pages++;
            foreach (var delivery in page.Deliveries)
            {
                scanned++;
                if (delivery.DeliveredAt < horizon)
                {
                    reachedHorizon = true;
                    continue;
                }

                if (!_options.AllowedEventSet.Contains(delivery.Event)
                    || !GitHubWebhookHeaders.IsValidDeliveryId(delivery.Guid, _options.MaxDeliveryIdLength))
                {
                    skipped++;
                    continue;
                }

                if (!latest.TryGetValue(delivery.Guid, out var known) || delivery.DeliveredAt > known.DeliveredAt)
                    latest[delivery.Guid] = delivery;
            }

            cursor = page.NextCursor;
            if (reachedHorizon || cursor is null)
                break;
        }

        bool truncated = !reachedHorizon && cursor is not null;
        var recorded = await _inbox.FindRecordedAsync(latest.Keys, ct).ConfigureAwait(false);
        int missing = 0, redelivered = 0, ingested = 0, failed = 0, actions = 0;
        var repaired = new List<string>();
        // Oldest first, so repairs reach the queue in delivery order where possible.
        foreach (var delivery in latest.Values.OrderBy(static d => d.DeliveredAt))
        {
            if (recorded.Contains(delivery.Guid))
                continue;
            missing++;
            if (actions >= _options.ReconcileMaxActions)
            {
                truncated = true;
                continue;
            }

            actions++;
            try
            {
                if (_options.ReconcileMode == GitHubReconcileMode.Redeliver)
                {
                    if (await _api.RedeliverHookDeliveryAsync(delivery.Id, ct).ConfigureAwait(false))
                    {
                        redelivered++;
                        repaired.Add(delivery.Guid);
                    }
                    else
                    {
                        failed++;
                    }

                    continue;
                }

                var ingress = _ingress?.Invoke() ?? throw new InvalidOperationException("FetchAndIngest needs the webhook ingress.");
                var payload = await _api.GetHookDeliveryPayloadAsync(delivery.Id, ct).ConfigureAwait(false);
                if (payload is null)
                {
                    failed++;
                    continue;
                }

                var result = await ingress.IngestReconciledAsync(delivery.Guid, delivery.Event, payload.PayloadUtf8, ct).ConfigureAwait(false);
                if (result.StatusCode is 200 or 202)
                {
                    ingested += result.Accepted ? 1 : 0;
                    repaired.Add(delivery.Guid);
                }
                else
                {
                    failed++;
                }
            }
            catch (GitHubApiException error)
            {
                failed++;
                LogRepairFailed(_logger, delivery.Guid, error.StatusCode is { } code ? (int)code : 0);
            }
        }

        var report = new GitHubReconciliationReport(trigger, pages, scanned, latest.Count, latest.Count - missing, missing,
            redelivered, ingested, failed, skipped, truncated, repaired);
        LogReport(_logger, trigger, pages, latest.Count, missing, redelivered, ingested, failed, truncated);
        return report;
    }

    [LoggerMessage(EventId = 4111, Level = LogLevel.Information,
        Message = "GitHub reconciliation ({Trigger}): {Pages} pages, {Distinct} deliveries, {Missing} missing, {Redelivered} redelivered, {Ingested} ingested, {Failed} failed, truncated={Truncated}.")]
    private static partial void LogReport(ILogger logger, GitHubReconcileTrigger trigger, int pages, int distinct, int missing,
        int redelivered, int ingested, int failed, bool truncated);

    [LoggerMessage(EventId = 4112, Level = LogLevel.Warning, Message = "GitHub reconciliation could not repair delivery {DeliveryId} (HTTP {Status}).")]
    private static partial void LogRepairFailed(ILogger logger, string deliveryId, int status);
}

/// <summary>Runs one reconciliation pass after host start, in the background. Never repeats.</summary>
public sealed partial class GitHubStartupReconciliation(
    GitHubDeliveryReconciler reconciler,
    GitHubIngressOptions options,
    ILogger<GitHubStartupReconciliation>? logger = null) : IHostedService, IDisposable
{
    private readonly Lock _lifecycleGate = new();
    private readonly CancellationTokenSource _stopping = new();
    private Task? _pass;
    private bool _disposed;

    public Task StartAsync(CancellationToken cancellationToken)
    {
        lock (_lifecycleGate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (options.ReconcileOnStartup)
                _pass = RunOnceAsync(_stopping.Token);
        }

        return Task.CompletedTask;
    }

    public async Task StopAsync(CancellationToken cancellationToken)
    {
        Task? pass;
        bool shouldCancel;
        lock (_lifecycleGate)
        {
            pass = _pass;
            shouldCancel = !_disposed;
        }

        if (shouldCancel)
        {
            try
            {
                await _stopping.CancelAsync().ConfigureAwait(false);
            }
            catch (ObjectDisposedException)
            {
            }
        }

        if (pass is not null)
            await pass.WaitAsync(cancellationToken).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
    }

    public void Dispose()
    {
        lock (_lifecycleGate)
        {
            if (_disposed)
                return;
            _disposed = true;
            try
            {
                _stopping.Cancel();
            }
            catch (ObjectDisposedException)
            {
            }
            finally
            {
                _stopping.Dispose();
            }
        }
    }

    private async Task RunOnceAsync(CancellationToken ct)
    {
        try
        {
            await reconciler.ReconcileAsync(GitHubReconcileTrigger.Startup, ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
        }
        catch (Exception error) when (error is GitHubApiException or HttpRequestException or InvalidOperationException or IOException)
        {
            LogStartupFailed(logger ?? (ILogger)NullLogger.Instance, error.GetType().Name);
        }
    }

    [LoggerMessage(EventId = 4113, Level = LogLevel.Warning, Message = "Startup GitHub reconciliation failed ({ErrorType}); it runs again on the next trigger.")]
    private static partial void LogStartupFailed(ILogger logger, string errorType);
}
