using Noe.Abstractions.Queues;
using Noe.Contracts.Events;
using Noe.Primitives;

namespace Noe.Abstractions.Events;

public interface IEventBus
{
    ValueTask<EventRoutingResult> PublishAsync(NoeEventEnvelope envelope, CancellationToken ct = default);
    void Publish(IWriteUnit unit, NoeEventEnvelope envelope);
    ValueTask<EventRouting> RouteAsync(NoeEventEnvelope envelope, CancellationToken ct = default);
    ValueTask<CoalesceRule?> GetCoalesceRuleAsync(ProjectId projectId, string eventFamily, CancellationToken ct = default);
}
