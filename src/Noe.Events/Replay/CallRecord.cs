namespace Noe.Events.Replay;

/// <summary>The state of a durable call.</summary>
public enum CallState
{
    /// <summary>Written before the host operation runs; a crash leaves the call here.</summary>
    Started,

    /// <summary>The operation completed and its result is recorded.</summary>
    Done,

    /// <summary>The operation failed; replays reproduce the same failure.</summary>
    Failed,

    /// <summary>An <c>events.waitFor</c> subscription is persisted; no engine is held while waiting.</summary>
    Waiting,
}

/// <summary>One row of the <c>calls</c> table.</summary>
public sealed record CallRecord
{
    public required CallIdentity Identity { get; init; }

    public required string HandlerRunId { get; init; }

    public required string StepKey { get; init; }

    public string? ItemKey { get; init; }

    public required StoredValidation Validation { get; init; }

    public required CallState State { get; init; }

    public required bool Resumable { get; init; }

    /// <summary>The attempt (1-based execution of the handler run) that first began the call.</summary>
    public required int Attempt { get; init; }

    public string? ResultJson { get; init; }

    public string? Error { get; init; }

    public WaitSubscriptionSpec? Wait { get; init; }

    public long StartedAtMs { get; init; }

    public long? CompletedAtMs { get; init; }
}

/// <summary>Durable storage of call records. The EF Core/SQLite store plugs in once D03/D07 land.</summary>
public interface ICallStore
{
    ValueTask<CallRecord?> GetAsync(CallIdentity identity, CancellationToken cancellationToken = default);

    /// <summary>Insert a record; returns <c>false</c> without writing when the identity already exists.</summary>
    ValueTask<bool> TryInsertAsync(CallRecord record, CancellationToken cancellationToken = default);

    /// <summary>Replace an existing record (same identity).</summary>
    ValueTask UpdateAsync(CallRecord record, CancellationToken cancellationToken = default);

    ValueTask<IReadOnlyList<CallRecord>> ListByRunAsync(string handlerRunId, CancellationToken cancellationToken = default);
}

/// <summary>A thread-safe in-memory <see cref="ICallStore"/> for tests and single-process use.</summary>
public sealed class InMemoryCallStore : ICallStore
{
    private readonly Lock _gate = new();
    private readonly Dictionary<CallIdentity, CallRecord> _records = [];
    private readonly List<CallIdentity> _order = [];

    public ValueTask<CallRecord?> GetAsync(CallIdentity identity, CancellationToken cancellationToken = default)
    {
        lock (_gate)
        {
            return ValueTask.FromResult(_records.GetValueOrDefault(identity));
        }
    }

    public ValueTask<bool> TryInsertAsync(CallRecord record, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(record);
        lock (_gate)
        {
            if (!_records.TryAdd(record.Identity, record))
            {
                return ValueTask.FromResult(false);
            }

            _order.Add(record.Identity);
            return ValueTask.FromResult(true);
        }
    }

    public ValueTask UpdateAsync(CallRecord record, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(record);
        lock (_gate)
        {
            if (!_records.ContainsKey(record.Identity))
            {
                throw new InvalidOperationException($"Call {record.Identity} does not exist.");
            }

            _records[record.Identity] = record;
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask<IReadOnlyList<CallRecord>> ListByRunAsync(string handlerRunId, CancellationToken cancellationToken = default)
    {
        lock (_gate)
        {
            IReadOnlyList<CallRecord> list = [.. _order.Select(id => _records[id]).Where(r => string.Equals(r.HandlerRunId, handlerRunId, StringComparison.Ordinal))];
            return ValueTask.FromResult(list);
        }
    }
}
