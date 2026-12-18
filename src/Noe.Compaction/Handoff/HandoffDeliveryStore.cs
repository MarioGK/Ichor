namespace Noe.Compaction.Handoff;

public enum HandoffDeliveryState { Pending, Injected, Inline, ConfirmedUnsent }

public sealed record HandoffDelivery(string NativeThreadId, string HandoffId, Guid AttemptId, HandoffDeliveryState State);

public sealed class ContextHandoffDeliveryUncertainException()
    : Exception("Historical context delivery is uncertain. Replace the native thread before retrying.");

public interface IHandoffDeliveryStore
{
    Task<HandoffDelivery?> ReadAsync(string nativeThreadId, string handoffId, CancellationToken cancellationToken = default);

    /// <summary>Atomically persist the whole batch as Pending only if every key is absent or ConfirmedUnsent.</summary>
    Task<bool> TryBeginAsync(string nativeThreadId, IReadOnlyList<string> handoffIds, Guid attemptId,
        CancellationToken cancellationToken);

    /// <summary>Complete only the matching attempt. Proof of non-consumption can correct an inline receipt.</summary>
    Task CompleteAsync(string nativeThreadId, IReadOnlyList<string> handoffIds, Guid attemptId,
        HandoffDeliveryState state, CancellationToken cancellationToken);
}

public sealed class InMemoryHandoffDeliveryStore : IHandoffDeliveryStore
{
    private readonly Lock _gate = new();
    private readonly Dictionary<(string NativeThreadId, string HandoffId), HandoffDelivery> _records = [];

    public Task<HandoffDelivery?> ReadAsync(string nativeThreadId, string handoffId, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        lock (_gate) return Task.FromResult(_records.GetValueOrDefault((nativeThreadId, handoffId)));
    }

    public Task<bool> TryBeginAsync(string nativeThreadId, IReadOnlyList<string> handoffIds, Guid attemptId,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        lock (_gate)
        {
            if (handoffIds.Any(id => _records.TryGetValue((nativeThreadId, id), out var record)
                && record.State != HandoffDeliveryState.ConfirmedUnsent)) return Task.FromResult(false);
            foreach (var id in handoffIds)
                _records[(nativeThreadId, id)] = new(nativeThreadId, id, attemptId, HandoffDeliveryState.Pending);
            return Task.FromResult(true);
        }
    }

    public Task CompleteAsync(string nativeThreadId, IReadOnlyList<string> handoffIds, Guid attemptId,
        HandoffDeliveryState state, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (state == HandoffDeliveryState.Pending) throw new ArgumentOutOfRangeException(nameof(state));
        lock (_gate)
        {
            foreach (var id in handoffIds)
            {
                if (!_records.TryGetValue((nativeThreadId, id), out var current) || current.AttemptId != attemptId)
                    throw new InvalidOperationException("Stale handoff receipt.");
                var correction = current.State == HandoffDeliveryState.Inline && state == HandoffDeliveryState.ConfirmedUnsent;
                if (current.State != HandoffDeliveryState.Pending && current.State != state && !correction)
                    throw new InvalidOperationException("Stale or conflicting handoff receipt.");
            }
            foreach (var id in handoffIds)
                _records[(nativeThreadId, id)] = new(nativeThreadId, id, attemptId, state);
            return Task.CompletedTask;
        }
    }
}
