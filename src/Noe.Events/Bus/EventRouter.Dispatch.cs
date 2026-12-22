using System.Globalization;
using System.Text.Json;
using Noe.Contracts.Events;
using Noe.Contracts.Queues;
using Noe.Events.Breakers;
using Noe.Events.Coalescing;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Events.Bus;

public sealed partial class EventRouter
{
    private ValueTask<EnqueueResult> DispatchHandlerRunAsync(
        string subscriptionId,
        HandlerId handlerId,
        HandlerVersionId versionId,
        ProjectId projectId,
        IReadOnlyList<NoeEventEnvelope> events,
        string? coalesceBucketKey,
        CoalescingFlushReason? flushReason,
        DateTimeOffset dispatchedAt,
        CancellationToken ct)
    {
        var eventIds = new EventId[events.Count];
        for (var i = 0; i < events.Count; i++)
        {
            eventIds[i] = events[i].EventId;
        }

        var primaryEvent = events[0];
        var subject = coalesceBucketKey ?? primaryEvent.EventId.Value;
        var idempotencyKey = coalesceBucketKey is not null
            ? string.Create(
                CultureInfo.InvariantCulture,
                $"run:{subscriptionId}:{coalesceBucketKey}:{eventIds[0].Value}:{eventIds[^1].Value}:{eventIds.Length}")
            : $"run:{subscriptionId}:{primaryEvent.EventId.Value}";

        var payload = new HandlerDispatchPayload(
            Lane: "run",
            SubscriptionId: subscriptionId,
            HandlerId: handlerId,
            VersionId: versionId,
            ProjectId: projectId,
            EventIds: eventIds,
            Events: events,
            CoalesceBucketKey: coalesceBucketKey,
            FlushReason: flushReason,
            DispatchedAt: dispatchedAt);

        return _queue.EnqueueAsync(
            EventBusQueues.HandlerRuns,
            new EnqueueRequest
            {
                PayloadJson = JsonSerializer.Serialize(payload, NoeJsonConventions.Options),
                Lane = QueueLane.Default,
                OrderingKey = $"handler:{handlerId.Value}:{subject}",
                IdempotencyKey = idempotencyKey,
                CorrelationId = primaryEvent.CorrelationId,
            },
            ct);
    }

    private async ValueTask DeliverContextAsync(
        NoeEventEnvelope envelope,
        EventSubscription sub,
        DateTimeOffset now,
        CancellationToken ct)
    {
        var item = new BotContextItem(
            envelope.EventId,
            envelope.EventType,
            envelope.ProjectId,
            envelope.WorkspaceId,
            sub.HandlerId,
            sub.VersionId,
            envelope.PayloadJson,
            envelope.OccurredAt,
            now);

        await _contextBuffer.AppendAsync(item, ct).ConfigureAwait(false);

        if (_options.EnqueueContextToQueue)
        {
            await _queue.EnqueueAsync(
                EventBusQueues.ContextBuffer,
                new EnqueueRequest
                {
                    PayloadJson = JsonSerializer.Serialize(item, NoeJsonConventions.Options),
                    Lane = QueueLane.Housekeeping,
                    OrderingKey = $"bot-context:{envelope.ProjectId.Value}",
                    IdempotencyKey = $"context:{sub.SubscriptionId}:{envelope.EventId.Value}",
                    CorrelationId = envelope.CorrelationId,
                },
                ct).ConfigureAwait(false);
        }
    }

    private ValueTask RecordDecisionAsync(
        NoeEventEnvelope envelope,
        string? handlerId,
        HandlerVersionId? handlerVersionId,
        EventRouting routing,
        SkipReason skipReason,
        string? skipDetail,
        string? coalescedBucketKey,
        bool coalesced,
        bool raisesNeedsYou,
        int effectiveCausationDepth,
        EffectId? originEffectId,
        DateTimeOffset decidedAt,
        CancellationToken ct)
    {
        var record = new RoutingDecisionRecord(
            DecisionId: Guid.CreateVersion7().ToString("D"),
            EventId: envelope.EventId,
            EventType: envelope.EventType,
            ProjectId: envelope.ProjectId,
            HandlerId: handlerId,
            HandlerVersionId: handlerVersionId,
            Routing: routing,
            SkippedReason: skipReason,
            SkippedDetail: skipDetail,
            CoalescedBucketKey: coalescedBucketKey,
            Coalesced: coalesced,
            RaisesNeedsYou: raisesNeedsYou,
            CausationDepth: effectiveCausationDepth,
            OriginEffectId: originEffectId,
            DecidedAt: decidedAt);

        return _decisionStore.RecordAsync(record, ct);
    }

    private static EffectId? TryParseEffectId(string? value) =>
        EffectId.TryParse(value, out var parsed) ? parsed : null;
}
