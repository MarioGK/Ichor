using Noe.Contracts.Events;
using Noe.Primitives;

namespace Noe.Abstractions.Events;

public interface IEventHandlerRuntime
{
    ValueTask<EventHandlerRunRecord> RunAsync(HandlerVersionId versionId, NoeEventEnvelope envelope, CancellationToken ct = default);
    ValueTask<EventHandlerRunRecord> ResumeWaitAsync(HandlerRunId runId, string waitKey, NoeEventEnvelope? matchedEvent, bool timedOut, CancellationToken ct = default);
    ValueTask<EventDryRunResult> DryRunAsync(EventDryRunRequest request, CancellationToken ct = default);
    ValueTask<EventHandlerRunRecord> ReplayAsync(EventReplayRequest request, CancellationToken ct = default);
    ValueTask<EventHandlerDescriptor?> GetHandlerAsync(HandlerVersionId versionId, CancellationToken ct = default);
    ValueTask<IReadOnlyList<EventHandlerDescriptor>> ListHandlersAsync(ProjectId projectId, CancellationToken ct = default);
    ValueTask RegisterWaitAsync(HandlerRunId runId, WaitForSpec waitSpec, CancellationToken ct = default);
}
