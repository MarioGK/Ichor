using System.Text.Json;
using Noe.Abstractions.Events;
using Noe.Abstractions.Queues;
using Noe.Contracts.Events;
using Noe.Contracts.Queues;
using Noe.Events.Breakers;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Events.Bus;

/// <summary>
/// Durable reactive event bus implementing <see cref="IEventBus"/> (§16.1–§16.3).
/// Enqueues every published event into <see cref="INoeQueue"/> (<c>queue_name = "events"</c>,
/// <c>ordering_key = "project:{projectId}"</c>, <c>idempotency_key = event.EventId</c>),
/// enforces the zero-user-cron invariant and untrusted <c>custom.*</c> emitter scope guard,
/// mirrors events to <see cref="IEventStream"/> and in-process subscribers, wakes matching one-shot
/// <see cref="WaitForRegistry"/> entries, and delegates 3-way routing to <see cref="EventRouter"/>.
/// </summary>
public sealed class NoeEventBus : IEventBus
{
    private readonly INoeQueue _queue;
    private readonly EventRouter _router;
    private readonly WaitForRegistry _waitForRegistry;
    private readonly IEventStream? _eventStream;
    private readonly TimeProvider _timeProvider;
    private readonly EventBusOptions _options;
    private readonly Lock _subscribersLock = new();
    private readonly List<Func<NoeEventEnvelope, CancellationToken, ValueTask>> _subscribers = [];

    public NoeEventBus(
        INoeQueue queue,
        EventRouter router,
        WaitForRegistry waitForRegistry,
        IEventStream? eventStream = null,
        TimeProvider? timeProvider = null,
        EventBusOptions? options = null)
    {
        _queue = queue ?? throw new ArgumentNullException(nameof(queue));
        _router = router ?? throw new ArgumentNullException(nameof(router));
        _waitForRegistry = waitForRegistry ?? throw new ArgumentNullException(nameof(waitForRegistry));
        _eventStream = eventStream;
        _timeProvider = timeProvider ?? TimeProvider.System;
        _options = options ?? new EventBusOptions();
        _options.Validate();
    }

    public EventRouter Router => _router;

    public WaitForRegistry Waits => _waitForRegistry;

    /// <summary>
    /// Registers an in-process async subscriber notified whenever an event is published through <see cref="PublishAsync"/>.
    /// </summary>
    public IDisposable Subscribe(Func<NoeEventEnvelope, CancellationToken, ValueTask> subscriber)
    {
        ArgumentNullException.ThrowIfNull(subscriber);
        lock (_subscribersLock)
        {
            _subscribers.Add(subscriber);
        }

        return new SubscriberRegistration(this, subscriber);
    }

    /// <summary>
    /// Registers a synchronous in-process subscriber notified whenever an event is published through <see cref="PublishAsync"/>.
    /// </summary>
    public IDisposable Subscribe(Action<NoeEventEnvelope> subscriber)
    {
        ArgumentNullException.ThrowIfNull(subscriber);
        return Subscribe((envelope, _) =>
        {
            subscriber(envelope);
            return ValueTask.CompletedTask;
        });
    }

    public void RegisterSubscription(EventSubscription subscription) =>
        _router.RegisterSubscription(subscription);

    public bool UnregisterSubscription(string subscriptionId) =>
        _router.UnregisterSubscription(subscriptionId);

    public void RegisterCoalesceRule(ProjectId? projectId, CoalesceRule rule) =>
        _router.RegisterCoalesceRule(projectId, rule);

    public void RecordOriginatedEffect(string effectId, int causationDepth = 0, string? deliveryFingerprint = null) =>
        _router.SelfFeedbackSuppressor.RecordOriginatedEffect(effectId, causationDepth, deliveryFingerprint);

    public void RecordHandlerSuccess(HandlerId handlerId) =>
        _router.CircuitBreaker.RecordSuccess(handlerId.Value);

    public HandlerFailureOutcome RecordHandlerFailure(HandlerId handlerId, string? reason = null) =>
        _router.CircuitBreaker.RecordFailure(handlerId.Value, reason);

    /// <inheritdoc />
    public ValueTask<EventRoutingResult> PublishAsync(
        NoeEventEnvelope envelope,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(envelope);
        var emitter = EventTypeGuards.InferEmitterKind(envelope.Source);
        return PublishAsync(envelope, emitter, ct);
    }

    /// <summary>
    /// Publishes an event with an explicit <see cref="EventEmitterKind"/> trust boundary.
    /// Rejects recurring cron/schedule event types and rejects untrusted emitters attempting to publish non-<c>custom.*</c> events.
    /// </summary>
    public async ValueTask<EventRoutingResult> PublishAsync(
        NoeEventEnvelope envelope,
        EventEmitterKind emitter,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(envelope);
        EventTypeGuards.ValidateEmitterScope(envelope.EventType, emitter);

        var payloadJson = JsonSerializer.Serialize(envelope, NoeJsonConventions.Options);
        var request = BuildEventEnqueueRequest(envelope, payloadJson);

        var enqueueResult = await _queue.EnqueueAsync(EventBusQueues.Events, request, ct).ConfigureAwait(false);
        if (enqueueResult.Status == EnqueueStatus.IdempotencyConflict)
        {
            throw new InvalidOperationException(
                $"Event '{envelope.EventId.Value}' conflicted with a previously enqueued payload under the same idempotency key.");
        }

        if (enqueueResult.Status == EnqueueStatus.Deduplicated)
        {
            return new EventRoutingResult(
                envelope.EventId,
                EventRouting.Ignore,
                Array.Empty<HandlerVersionId>(),
                SuppressionReason: "deduplicated");
        }

        if (_options.PublishToEventStream && _eventStream is not null)
        {
            var createdAt = envelope.OccurredAt != default
                ? envelope.OccurredAt
                : _timeProvider.GetUtcNow();

            await _eventStream.AppendAsync(
                new StreamAppend(
                    Topic: new TopicKey($"project:{envelope.ProjectId.Value}"),
                    WorkspaceId: envelope.WorkspaceId,
                    Kind: $"event.{envelope.EventType}",
                    PayloadJson: payloadJson,
                    CreatedAt: createdAt,
                    ProjectId: envelope.ProjectId),
                ct).ConfigureAwait(false);
        }

        await NotifyInProcessSubscribersAsync(envelope, ct).ConfigureAwait(false);
        using var filterDoc = EventFilterAdapter.BuildEnvelopeFilterDocument(envelope);
        await _waitForRegistry.TryResolveMatchingWaitsAsync(envelope, filterDoc.RootElement, payloadJson, ct).ConfigureAwait(false);
        return await _router.RouteAsync(envelope, filterDoc.RootElement, ct).ConfigureAwait(false);
    }

    /// <inheritdoc />
    public void Publish(IWriteUnit unit, NoeEventEnvelope envelope)
    {
        ArgumentNullException.ThrowIfNull(envelope);
        var emitter = EventTypeGuards.InferEmitterKind(envelope.Source);
        Publish(unit, envelope, emitter);
    }

    /// <summary>
    /// Enqueues an event atomically inside an open <see cref="IWriteUnit"/> transaction with explicit emitter scope validation.
    /// </summary>
    public void Publish(IWriteUnit unit, NoeEventEnvelope envelope, EventEmitterKind emitter)
    {
        ArgumentNullException.ThrowIfNull(unit);
        ArgumentNullException.ThrowIfNull(envelope);
        EventTypeGuards.ValidateEmitterScope(envelope.EventType, emitter);

        var payloadJson = JsonSerializer.Serialize(envelope, NoeJsonConventions.Options);
        var request = BuildEventEnqueueRequest(envelope, payloadJson);

        _queue.Enqueue(unit, EventBusQueues.Events, request);
        unit.RegisterPostCommitTopic(new TopicKey($"events:project:{envelope.ProjectId.Value}"));
    }

    /// <inheritdoc />
    public ValueTask<EventRouting> RouteAsync(NoeEventEnvelope envelope, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult(_router.EvaluateRouting(envelope));
    }

    /// <inheritdoc />
    public ValueTask<CoalesceRule?> GetCoalesceRuleAsync(
        ProjectId projectId,
        string eventFamily,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult(_router.GetCoalesceRule(projectId, eventFamily));
    }

    private static EnqueueRequest BuildEventEnqueueRequest(NoeEventEnvelope envelope, string payloadJson) =>
        new()
        {
            PayloadJson = payloadJson,
            Lane = QueueLane.Default,
            OrderingKey = $"project:{envelope.ProjectId.Value}",
            IdempotencyKey = envelope.EventId.Value,
            CorrelationId = envelope.CorrelationId,
            NotifyTopic = new TopicKey($"events:project:{envelope.ProjectId.Value}"),
        };

    private async ValueTask NotifyInProcessSubscribersAsync(NoeEventEnvelope envelope, CancellationToken ct)
    {
        Func<NoeEventEnvelope, CancellationToken, ValueTask>[] snapshot;
        lock (_subscribersLock)
        {
            if (_subscribers.Count == 0)
            {
                return;
            }

            snapshot = [.. _subscribers];
        }

        foreach (var subscriber in snapshot)
        {
            await subscriber(envelope, ct).ConfigureAwait(false);
        }
    }

    private void Unsubscribe(Func<NoeEventEnvelope, CancellationToken, ValueTask> subscriber)
    {
        lock (_subscribersLock)
        {
            _subscribers.Remove(subscriber);
        }
    }

    private sealed class SubscriberRegistration(
        NoeEventBus owner,
        Func<NoeEventEnvelope, CancellationToken, ValueTask> subscriber) : IDisposable
    {
        private int _disposed;

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _disposed, 1) == 0)
            {
                owner.Unsubscribe(subscriber);
            }
        }
    }
}
