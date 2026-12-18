using System.Text.Json;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Ui;
using Noe.Contracts.Queues;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Push;

public sealed record PushBatchResult(
    int Sent,
    int ExpiredRemoved,
    int RetryableFailures,
    int PermanentFailures,
    TimeSpan? MaxRetryAfter = null)
{
    public static PushBatchResult Empty { get; } = new(0, 0, 0, 0, null);
}

public enum PushEscalationOutcome
{
    Sent,
    SkippedAlreadyResolved,
    RetryableFailure,
    PermanentFailure
}

public sealed record PushEscalationProcessResult(
    PushEscalationOutcome Outcome,
    PushBatchResult Batch,
    NackOutcome? NackOutcome = null);

/// <summary>
/// Server-side VAPID Web Push notification service supporting subscription validation,
/// active-tab suppression, durable 3-minute escalation via <see cref="INoeQueue"/>,
/// cancellation on answer, and automatic 404/410 expired subscription cleanup.
/// </summary>
public sealed class WebPushNotificationService : IPushNotificationService
{
    private const int MaxTrackedEscalationKeys = 10_000;

    private readonly IPushSubscriptionStore _store;
    private readonly IWebPushSender _sender;
    private readonly INoeQueue _queue;
    private readonly IActiveViewerChecker _activeViewerChecker;
    private readonly INeedsYouStatusChecker _statusChecker;
    private readonly WebPushOptions _options;
    private readonly TimeProvider _timeProvider;
    private readonly ILogger<WebPushNotificationService>? _logger;
    private readonly object _deliveryLock = new();
    private readonly Dictionary<string, (HashSet<string> Hashes, LinkedListNode<string> Node)> _deliveredByEscalationKey = new(StringComparer.Ordinal);
    private readonly LinkedList<string> _deliveredKeyOrder = new();

    public WebPushNotificationService(
        IPushSubscriptionStore store,
        IWebPushSender sender,
        INoeQueue queue,
        WebPushOptions? options = null,
        IActiveViewerChecker? activeViewerChecker = null,
        INeedsYouStatusChecker? statusChecker = null,
        TimeProvider? timeProvider = null,
        ILogger<WebPushNotificationService>? logger = null)
    {
        ArgumentNullException.ThrowIfNull(store);
        ArgumentNullException.ThrowIfNull(sender);
        ArgumentNullException.ThrowIfNull(queue);

        _options = options ?? new WebPushOptions();
        _options.Validate();

        _store = store;
        _sender = sender;
        _queue = queue;
        _activeViewerChecker = activeViewerChecker ?? NoActiveViewerChecker.Instance;
        _statusChecker = statusChecker ?? AlwaysOpenNeedsYouStatusChecker.Instance;
        _timeProvider = timeProvider ?? TimeProvider.System;
        _logger = logger;
    }

    public async ValueTask SubscribeAsync(PushSubscriptionRecord subscription, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(subscription);

        PushSubscriptionValidationResult validation = PushSubscriptionValidator.Validate(subscription);
        if (!validation.IsValid || validation.NormalizedEndpoint is null)
        {
            throw new ArgumentException(validation.Error ?? "Invalid push subscription.", nameof(subscription));
        }

        DateTimeOffset now = _timeProvider.GetUtcNow();
        DateTimeOffset createdAt = subscription.CreatedAt != default ? subscription.CreatedAt : now;
        string endpointHash = PushSubscriptionValidator.ComputeEndpointHash(validation.NormalizedEndpoint);

        var stored = new StoredPushSubscription
        {
            UserId = subscription.UserId,
            Endpoint = validation.NormalizedEndpoint,
            EndpointHash = endpointHash,
            P256dh = subscription.P256dh.Trim(),
            Auth = subscription.Auth.Trim(),
            DeviceLabel = string.IsNullOrWhiteSpace(subscription.DeviceLabel) ? null : subscription.DeviceLabel.Trim(),
            CreatedAt = createdAt,
            UpdatedAt = now
        };

        await _store.UpsertAsync(stored, ct).ConfigureAwait(false);
        _logger?.LogInformation(
            "Registered push subscription for userId={UserId} endpointHash={EndpointHash}.",
            stored.UserId.Value,
            stored.EndpointHash);
    }

    public async ValueTask<bool> UnsubscribeAsync(UserId userId, string endpoint, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(endpoint))
        {
            return false;
        }

        string endpointHash = PushSubscriptionValidator.ComputeEndpointHash(endpoint);
        bool removed = await _store.RemoveAsync(userId, endpointHash, ct).ConfigureAwait(false);
        if (removed)
        {
            _logger?.LogInformation(
                "Removed push subscription for userId={UserId} endpointHash={EndpointHash}.",
                userId.Value,
                endpointHash);
        }

        return removed;
    }

    public async ValueTask SendAsync(UserId userId, PushNotificationMessage message, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(message);

        if (_options.SuppressImmediatePushWhenActive
            && !message.Urgent
            && _activeViewerChecker.HasActiveVisibleTab(userId))
        {
            _logger?.LogDebug(
                "Suppressing immediate non-urgent push for active viewer userId={UserId}.",
                userId.Value);
            return;
        }

        PushPayload payload = PushPayload.FromMessage(message);
        int ttl = message.Urgent ? _options.UrgentTtlSeconds : _options.NormalTtlSeconds;
        await SendToUsersAsync([userId], payload, ttl, ct).ConfigureAwait(false);
    }

    public ValueTask<PushBatchResult> SendToUsersAsync(
        IReadOnlyCollection<UserId> targetUserIds,
        PushPayload payload,
        int? ttlSeconds = null,
        CancellationToken ct = default) =>
        SendToUsersCoreAsync(targetUserIds, payload, ttlSeconds, skipEndpointHashes: null, newlySentEndpointHashes: null, ct);

    private async ValueTask<PushBatchResult> SendToUsersCoreAsync(
        IReadOnlyCollection<UserId> targetUserIds,
        PushPayload payload,
        int? ttlSeconds,
        IReadOnlySet<string>? skipEndpointHashes,
        List<string>? newlySentEndpointHashes,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(targetUserIds);
        ArgumentNullException.ThrowIfNull(payload);

        if (targetUserIds.Count == 0)
        {
            return PushBatchResult.Empty;
        }

        IReadOnlyList<StoredPushSubscription> subscriptions = await _store
            .ListByUsersAsync(targetUserIds, ct)
            .ConfigureAwait(false);

        if (subscriptions.Count == 0)
        {
            return PushBatchResult.Empty;
        }

        PushPayload sanitized = payload.Sanitize();
        string payloadJson = sanitized.ToJson();
        int effectiveTtl = ttlSeconds ?? (sanitized.Urgent ? _options.UrgentTtlSeconds : _options.NormalTtlSeconds);

        int sent = 0;
        int expiredRemoved = 0;
        int retryable = 0;
        int permanent = 0;
        TimeSpan? maxRetryAfter = null;

        foreach (StoredPushSubscription subscription in subscriptions)
        {
            if (skipEndpointHashes is not null && skipEndpointHashes.Contains(subscription.EndpointHash))
            {
                continue;
            }

            var sendRequest = new PushSendRequest(
                subscription,
                payloadJson,
                effectiveTtl,
                sanitized.Urgent,
                sanitized.Tag);

            PushDeliveryResult result = await _sender.SendAsync(sendRequest, ct).ConfigureAwait(false);
            switch (result.Status)
            {
                case PushDeliveryStatus.Sent:
                    sent++;
                    newlySentEndpointHashes?.Add(subscription.EndpointHash);
                    break;

                case PushDeliveryStatus.Expired:
                    bool deleted = await _store.RemoveAsync(subscription.UserId, subscription.EndpointHash, ct).ConfigureAwait(false);
                    if (deleted)
                    {
                        expiredRemoved++;
                    }
                    _logger?.LogInformation(
                        "Removed expired push subscription ({StatusCode}) for userId={UserId} endpointHash={EndpointHash}.",
                        result.StatusCode.HasValue ? (int)result.StatusCode.Value : 0,
                        subscription.UserId.Value,
                        subscription.EndpointHash);
                    break;

                case PushDeliveryStatus.RetryableFailure:
                    retryable++;
                    if (result.RetryAfter is { } retryAfter && (maxRetryAfter is null || retryAfter > maxRetryAfter.Value))
                    {
                        maxRetryAfter = retryAfter;
                    }
                    break;

                case PushDeliveryStatus.PermanentFailure:
                    permanent++;
                    break;
            }
        }

        return new PushBatchResult(sent, expiredRemoved, retryable, permanent, maxRetryAfter);
    }

    public async ValueTask ScheduleEscalationAsync(
        UserId userId,
        PushNotificationMessage message,
        string idempotencyKey,
        TimeSpan delay,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(message);
        ArgumentException.ThrowIfNullOrWhiteSpace(idempotencyKey);
        if (delay < TimeSpan.Zero)
        {
            throw new ArgumentOutOfRangeException(nameof(delay), "Escalation delay cannot be negative.");
        }

        PushPayload payload = PushPayload.FromMessage(message, urgentOverride: true);
        DateTimeOffset now = _timeProvider.GetUtcNow();

        var item = new PushEscalationItem
        {
            RequestId = message.RequestId?.Value,
            TargetUserIds = [userId.Value],
            Payload = payload,
            ScheduledAt = now
        };

        var request = new EnqueueRequest
        {
            PayloadJson = JsonSerializer.Serialize(item, WebPushJsonContext.Default.PushEscalationItem),
            IdempotencyKey = idempotencyKey,
            OrderingKey = $"user:{userId.Value}",
            Lane = _options.EscalationLane,
            NotBefore = now + delay,
            MaxAttempts = _options.MaxAttempts
        };

        await _queue.EnqueueAsync(_options.QueueName, request, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Suppresses immediate push for users with an active visible SSE tab, sends immediate push
    /// to offline users, and always schedules a one-shot delayed escalation on <c>INoeQueue</c>
    /// (<c>queue_name = "notifications"</c>, <c>idempotency_key = "push-escalate:{requestId}"</c>).
    /// </summary>
    public async ValueTask<EnqueueResult?> ScheduleNeedsYouEscalationAsync(
        RequestId requestId,
        IReadOnlyCollection<UserId> targetUserIds,
        PushPayload payload,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(targetUserIds);
        ArgumentNullException.ThrowIfNull(payload);

        UserId[] distinctUsers = targetUserIds.Distinct().ToArray();
        if (distinctUsers.Length == 0)
        {
            return null;
        }

        string tag = string.IsNullOrWhiteSpace(payload.Tag)
            ? $"needs-you:{requestId.Value}"
            : payload.Tag;
        PushPayload sanitized = payload.Sanitize() with { Tag = tag };

        // Send immediate notification only to users without an active visible SSE tab.
        List<UserId>? offlineUsers = null;
        foreach (UserId userId in distinctUsers)
        {
            if (!_options.SuppressImmediatePushWhenActive || !_activeViewerChecker.HasActiveVisibleTab(userId))
            {
                (offlineUsers ??= new List<UserId>()).Add(userId);
            }
        }

        if (offlineUsers is { Count: > 0 })
        {
            await SendToUsersAsync(offlineUsers, sanitized, _options.NormalTtlSeconds, ct).ConfigureAwait(false);
        }

        DateTimeOffset now = _timeProvider.GetUtcNow();
        TimeSpan delay = TimeSpan.FromSeconds(_options.EscalationDelaySeconds);
        string idempotencyKey = WebPushOptions.EscalationIdempotencyKey(requestId);
        string orderingKey = distinctUsers.Length == 1
            ? $"user:{distinctUsers[0].Value}"
            : $"needs_you:{requestId.Value}";

        var item = new PushEscalationItem
        {
            RequestId = requestId.Value,
            TargetUserIds = distinctUsers.Select(u => u.Value).ToArray(),
            Payload = sanitized with { Urgent = true },
            ScheduledAt = now
        };

        var enqueueRequest = new EnqueueRequest
        {
            PayloadJson = JsonSerializer.Serialize(item, WebPushJsonContext.Default.PushEscalationItem),
            IdempotencyKey = idempotencyKey,
            OrderingKey = orderingKey,
            Lane = _options.EscalationLane,
            NotBefore = now + delay,
            MaxAttempts = _options.MaxAttempts
        };

        return await _queue.EnqueueAsync(_options.QueueName, enqueueRequest, ct).ConfigureAwait(false);
    }

    public ValueTask<bool> CancelEscalationAsync(string idempotencyKey, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(idempotencyKey))
        {
            return ValueTask.FromResult(false);
        }

        return _queue.CancelByKeyAsync(_options.QueueName, idempotencyKey, ct);
    }

    public ValueTask<bool> CancelNeedsYouEscalationAsync(RequestId requestId, CancellationToken ct = default) =>
        CancelEscalationAsync(WebPushOptions.EscalationIdempotencyKey(requestId), ct);

    /// <summary>
    /// Processes a leased delayed escalation item from <c>INoeQueue</c>.
    /// Skips sending and acks immediately if the <c>Needs you</c> request is no longer open.
    /// Sends an urgent push (TTL 3600s) when still open, removing 404/410 expired subscriptions
    /// and nacking retryably on 429/5xx transport failures.
    /// </summary>
    public async ValueTask<PushEscalationProcessResult> ProcessEscalationAsync(QueueLease lease, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(lease);

        PushEscalationItem? item;
        try
        {
            item = JsonSerializer.Deserialize(lease.PayloadJson, WebPushJsonContext.Default.PushEscalationItem);
        }
        catch (JsonException)
        {
            item = null;
        }

        if (item is null || item.Payload is null || item.TargetUserIds is null)
        {
            NackOutcome nack = await _queue.NackAsync(
                lease,
                new QueueFailure("Malformed push escalation payload.", Code: "invalid_payload", Permanent: true),
                ct).ConfigureAwait(false);
            return new PushEscalationProcessResult(PushEscalationOutcome.PermanentFailure, PushBatchResult.Empty, nack);
        }

        if (!string.IsNullOrWhiteSpace(item.RequestId) && RequestId.TryParse(item.RequestId, out RequestId requestId))
        {
            bool stillOpen = await _statusChecker.IsStillOpenAsync(requestId, ct).ConfigureAwait(false);
            if (!stillOpen)
            {
                await _queue.AckAsync(lease, ct).ConfigureAwait(false);
                _logger?.LogDebug(
                    "Skipping push escalation for already-resolved requestId={RequestId}.",
                    requestId.Value);
                return new PushEscalationProcessResult(PushEscalationOutcome.SkippedAlreadyResolved, PushBatchResult.Empty);
            }
        }

        var targetUsers = new List<UserId>(item.TargetUserIds.Count);
        foreach (string rawId in item.TargetUserIds)
        {
            if (UserId.TryParse(rawId, out UserId userId))
            {
                targetUsers.Add(userId);
            }
        }

        string trackingKey = BuildEscalationTrackingKey(item, lease);
        HashSet<string>? alreadyDelivered = SnapshotDeliveredHashes(trackingKey);
        var newlySent = new List<string>();

        PushPayload urgentPayload = item.Payload.Sanitize(urgentOverride: true);
        PushBatchResult batch = await SendToUsersCoreAsync(
            targetUsers,
            urgentPayload,
            _options.UrgentTtlSeconds,
            alreadyDelivered,
            newlySent,
            ct).ConfigureAwait(false);

        if (batch.RetryableFailures > 0)
        {
            if (newlySent.Count > 0)
            {
                RecordDeliveredHashes(trackingKey, newlySent);
            }

            NackOutcome nack = await _queue.NackAsync(
                lease,
                new QueueFailure(
                    Reason: "Transient Web Push delivery failure.",
                    Code: "push_retryable",
                    Detail: $"{batch.RetryableFailures} subscription(s) returned retryable errors.",
                    RetryAfter: batch.MaxRetryAfter,
                    Permanent: false),
                ct).ConfigureAwait(false);
            return new PushEscalationProcessResult(PushEscalationOutcome.RetryableFailure, batch, nack);
        }

        ClearDeliveredHashes(trackingKey);

        int totalSent = batch.Sent + (alreadyDelivered?.Count ?? 0);
        if (totalSent == 0 && batch.PermanentFailures > 0 && batch.RetryableFailures == 0)
        {
            NackOutcome nack = await _queue.NackAsync(
                lease,
                new QueueFailure(
                    Reason: "Permanent Web Push delivery failure.",
                    Code: "push_permanent",
                    Detail: $"{batch.PermanentFailures} subscription(s) returned permanent errors.",
                    Permanent: true),
                ct).ConfigureAwait(false);
            return new PushEscalationProcessResult(PushEscalationOutcome.PermanentFailure, batch, nack);
        }

        await _queue.AckAsync(lease, ct).ConfigureAwait(false);
        return new PushEscalationProcessResult(PushEscalationOutcome.Sent, batch);
    }

    private static string BuildEscalationTrackingKey(PushEscalationItem item, QueueLease lease)
    {
        if (!string.IsNullOrWhiteSpace(item.RequestId))
        {
            return $"req:{item.RequestId.Trim()}";
        }

        if (!string.IsNullOrWhiteSpace(lease.IdempotencyKey))
        {
            return $"key:{lease.IdempotencyKey.Trim()}";
        }

        return $"lease:{lease.Id}";
    }

    private HashSet<string>? SnapshotDeliveredHashes(string trackingKey)
    {
        lock (_deliveryLock)
        {
            return _deliveredByEscalationKey.TryGetValue(trackingKey, out var entry) && entry.Hashes.Count > 0
                ? new HashSet<string>(entry.Hashes, StringComparer.Ordinal)
                : null;
        }
    }

    private void RecordDeliveredHashes(string trackingKey, List<string> newlySent)
    {
        lock (_deliveryLock)
        {
            if (!_deliveredByEscalationKey.TryGetValue(trackingKey, out var entry))
            {
                if (_deliveredByEscalationKey.Count >= MaxTrackedEscalationKeys && _deliveredKeyOrder.First is { } oldest)
                {
                    _deliveredByEscalationKey.Remove(oldest.Value);
                    _deliveredKeyOrder.RemoveFirst();
                }

                LinkedListNode<string> node = _deliveredKeyOrder.AddLast(trackingKey);
                entry = (new HashSet<string>(StringComparer.Ordinal), node);
                _deliveredByEscalationKey[trackingKey] = entry;
            }

            foreach (string hash in newlySent)
            {
                entry.Hashes.Add(hash);
            }
        }
    }

    private void ClearDeliveredHashes(string trackingKey)
    {
        lock (_deliveryLock)
        {
            if (_deliveredByEscalationKey.Remove(trackingKey, out var entry))
            {
                _deliveredKeyOrder.Remove(entry.Node);
            }
        }
    }
}
