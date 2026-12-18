using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Identity.Multiplayer;

/// <summary>
/// Hosted queue consumer for <c>needs-you-claim-expiry</c> deadlines.
/// Resolves queue and multiplayer services lazily inside <see cref="ExecuteAsync"/> so host
/// construction never eagerly instantiates <see cref="INoeQueue"/> or <see cref="ISqliteWriteExecutor"/>
/// before database initialization completes.
/// </summary>
public sealed class NeedsYouClaimExpiryWorker : BackgroundService
{
    private const int MaxBatchSize = 1;
    private static readonly TimeSpan VisibilityTimeout = TimeSpan.FromSeconds(30);
    private static readonly TimeSpan TransientRetryDelay = TimeSpan.FromSeconds(5);

    private static readonly JsonSerializerOptions PayloadJsonOptions = new(NoeJsonConventions.Options)
    {
        RespectRequiredConstructorParameters = true
    };

    private static readonly ConsumeOptions DefaultConsumeOptions = new()
    {
        MaxBatch = MaxBatchSize,
        VisibilityTimeout = VisibilityTimeout
    };

    private readonly IServiceProvider _serviceProvider;
    private readonly ILogger<NeedsYouClaimExpiryWorker>? _logger;

    public NeedsYouClaimExpiryWorker(
        IServiceProvider serviceProvider,
        ILogger<NeedsYouClaimExpiryWorker>? logger = null)
    {
        _serviceProvider = serviceProvider ?? throw new ArgumentNullException(nameof(serviceProvider));
        _logger = logger;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        ILogger<NeedsYouClaimExpiryWorker> logger = _logger
            ?? _serviceProvider.GetService<ILogger<NeedsYouClaimExpiryWorker>>()
            ?? NullLogger<NeedsYouClaimExpiryWorker>.Instance;

        INoeQueue? queue = _serviceProvider.GetService<INoeQueue>();
        if (queue is null)
        {
            logger.LogInformation("NeedsYouClaimExpiryWorker exiting because INoeQueue is not registered.");
            return;
        }

        MultiplayerService? multiplayer = _serviceProvider.GetService<MultiplayerService>();
        if (multiplayer is null)
        {
            logger.LogInformation("NeedsYouClaimExpiryWorker exiting because MultiplayerService is not registered.");
            return;
        }

        TimeProvider timeProvider = _serviceProvider.GetService<TimeProvider>() ?? TimeProvider.System;

        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await foreach (QueueLease lease in queue.ConsumeAsync(
                    NeedsYouClaimDeadline.Queue,
                    QueueLane.Default,
                    DefaultConsumeOptions,
                    stoppingToken).ConfigureAwait(false))
                {
                    await ProcessLeaseAsync(queue, multiplayer, logger, lease, stoppingToken).ConfigureAwait(false);
                }

                // ConsumeAsync ended normally; exit cleanly without spinning.
                return;
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                // Clean shutdown.
                return;
            }
            catch (Exception ex) when (ex is not OperationCanceledException || !stoppingToken.IsCancellationRequested)
            {
                logger.LogWarning(
                    "Transient failure in needs-you-claim-expiry consume loop ({ExceptionType}); retrying after {RetryDelay}.",
                    ex.GetType().Name,
                    TransientRetryDelay);

                try
                {
                    await Task.Delay(TransientRetryDelay, timeProvider, stoppingToken).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
                {
                    // Clean shutdown during retry backoff.
                    return;
                }
            }
        }
    }

    private static async ValueTask ProcessLeaseAsync(
        INoeQueue queue,
        MultiplayerService multiplayer,
        ILogger<NeedsYouClaimExpiryWorker> logger,
        QueueLease lease,
        CancellationToken stoppingToken)
    {
        if (!TryParseDeadline(lease.PayloadJson, out NeedsYouClaimDeadline? deadline, out string? errorReason)
            || deadline is null)
        {
            logger.LogWarning(
                "Dead-lettering malformed needs-you-claim-expiry lease {LeaseId}: {Reason}",
                lease.Id,
                errorReason);
            await TryNackAsync(
                queue,
                logger,
                lease,
                new QueueFailure(
                    Reason: errorReason ?? "Malformed needs-you-claim-expiry payload.",
                    Code: "invalid_payload",
                    Permanent: true),
                stoppingToken).ConfigureAwait(false);
            return;
        }

        try
        {
            bool reopened = await multiplayer.TryReopenExpiredClaimAsync(
                deadline.RequestId,
                deadline.ExpectedVersion,
                deadline.ExpectedExpiresAtUtc,
                stoppingToken).ConfigureAwait(false);

            await queue.AckAsync(lease, stoppingToken).ConfigureAwait(false);

            if (reopened)
            {
                logger.LogDebug(
                    "Reopened expired NeedsYou claim for request {RequestId} (version {ExpectedVersion}, lease {LeaseId}).",
                    deadline.RequestId.Value,
                    deadline.ExpectedVersion,
                    lease.Id);
            }
            else
            {
                logger.LogDebug(
                    "Acknowledged stale or resolved NeedsYou claim expiry for request {RequestId} (version {ExpectedVersion}, lease {LeaseId}).",
                    deadline.RequestId.Value,
                    deadline.ExpectedVersion,
                    lease.Id);
            }
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            logger.LogWarning(
                "Transient failure processing needs-you-claim-expiry lease {LeaseId} ({ExceptionType}); scheduling retry.",
                lease.Id,
                ex.GetType().Name);
            await TryNackAsync(
                queue,
                logger,
                lease,
                new QueueFailure(
                    Reason: ex.GetType().Name,
                    Code: "claim_expiry_transient_failure",
                    RetryAfter: TransientRetryDelay,
                    Permanent: false),
                stoppingToken).ConfigureAwait(false);
        }
    }

    private static bool TryParseDeadline(
        string? payloadJson,
        out NeedsYouClaimDeadline? deadline,
        out string? errorReason)
    {
        deadline = null;
        if (string.IsNullOrWhiteSpace(payloadJson))
        {
            errorReason = "Payload is empty.";
            return false;
        }

        try
        {
            deadline = JsonSerializer.Deserialize<NeedsYouClaimDeadline>(payloadJson, PayloadJsonOptions);
        }
        catch (Exception ex) when (ex is JsonException or FormatException or ArgumentException or NotSupportedException)
        {
            errorReason = $"Payload deserialization failed ({ex.GetType().Name}).";
            return false;
        }

        if (deadline is null)
        {
            errorReason = "Payload deserialized to null.";
            return false;
        }

        if (deadline.RequestId == default || string.IsNullOrWhiteSpace(deadline.RequestId.Value))
        {
            deadline = null;
            errorReason = "Payload is missing a valid RequestId.";
            return false;
        }

        if (deadline.ExpectedVersion <= 0)
        {
            deadline = null;
            errorReason = "Payload ExpectedVersion must be positive.";
            return false;
        }

        if (deadline.ExpectedExpiresAtUtc == default)
        {
            deadline = null;
            errorReason = "Payload ExpectedExpiresAtUtc is required.";
            return false;
        }

        errorReason = null;
        return true;
    }

    private static async ValueTask TryNackAsync(
        INoeQueue queue,
        ILogger<NeedsYouClaimExpiryWorker> logger,
        QueueLease lease,
        QueueFailure failure,
        CancellationToken stoppingToken)
    {
        try
        {
            await queue.NackAsync(lease, failure, stoppingToken).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            logger.LogWarning(
                "Failed to nack needs-you-claim-expiry lease {LeaseId} ({ExceptionType}).",
                lease.Id,
                ex.GetType().Name);
        }
    }
}
