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

/// <summary>
/// The run-level version header pinned when a handler run begins (RMERGE-H9). Validated atomically before any host
/// call is accepted or dispatched on replay so a script, handler version, manifest or policy change cannot execute a
/// newly introduced first step.
/// </summary>
public sealed record PinnedRunVersion(
    string HandlerRunId,
    string ScriptDigest,
    string? HandlerVersion = null,
    string? ManifestDigest = null,
    string? PolicyDigest = null)
{
    /// <summary>The names of the fields that differ between this pinned header and <paramref name="current"/>.</summary>
    public IReadOnlyList<string> Differences(PinnedRunVersion current)
    {
        ArgumentNullException.ThrowIfNull(current);
        var fields = new List<string>(4);
        if (!string.Equals(ScriptDigest, current.ScriptDigest, StringComparison.Ordinal))
        {
            fields.Add(nameof(ScriptDigest));
        }

        if ((HandlerVersion is not null || current.HandlerVersion is not null)
            && !string.Equals(HandlerVersion, current.HandlerVersion, StringComparison.Ordinal))
        {
            fields.Add(nameof(HandlerVersion));
        }

        if ((ManifestDigest is not null || current.ManifestDigest is not null)
            && !string.Equals(ManifestDigest, current.ManifestDigest, StringComparison.Ordinal))
        {
            fields.Add(nameof(ManifestDigest));
        }

        if ((PolicyDigest is not null || current.PolicyDigest is not null)
            && !string.Equals(PolicyDigest, current.PolicyDigest, StringComparison.Ordinal))
        {
            fields.Add(nameof(PolicyDigest));
        }

        return fields;
    }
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

    /// <summary>
    /// Atomically pins <paramref name="header"/> for <see cref="PinnedRunVersion.HandlerRunId"/> when no header exists
    /// yet, or returns the already-pinned header for validation before any call is dispatched.
    /// </summary>
    async ValueTask<PinnedRunVersion> GetOrPinRunAsync(PinnedRunVersion header, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(header);
        var existing = await ListByRunAsync(header.HandlerRunId, cancellationToken).ConfigureAwait(false);
        return existing.Count > 0
            ? new PinnedRunVersion(
                header.HandlerRunId,
                existing[0].Validation.ScriptDigest,
                header.HandlerVersion,
                header.ManifestDigest,
                header.PolicyDigest)
            : header;
    }

    /// <summary>
    /// Atomically transitions a call record from <see cref="CallState.Waiting"/> to <see cref="CallState.Done"/>.
    /// Returns <c>true</c> exclusively for the winning transition; returns <c>false</c> without overwriting when the
    /// record is absent or no longer in <see cref="CallState.Waiting"/>.
    /// </summary>
    async ValueTask<bool> TryCompleteWaitingAsync(
        CallIdentity identity,
        string? resultJson,
        long completedAtMs,
        CancellationToken cancellationToken = default)
    {
        var record = await GetAsync(identity, cancellationToken).ConfigureAwait(false);
        if (record is not { State: CallState.Waiting })
        {
            return false;
        }

        await UpdateAsync(
            record with { State = CallState.Done, ResultJson = resultJson, CompletedAtMs = completedAtMs },
            cancellationToken).ConfigureAwait(false);
        return true;
    }
}

/// <summary>A thread-safe in-memory <see cref="ICallStore"/> for tests and single-process use.</summary>
public sealed class InMemoryCallStore : ICallStore
{
    private readonly Lock _gate = new();
    private readonly Dictionary<CallIdentity, CallRecord> _records = [];
    private readonly List<CallIdentity> _order = [];
    private readonly Dictionary<string, PinnedRunVersion> _runHeaders = new(StringComparer.Ordinal);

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
            _runHeaders.TryAdd(record.HandlerRunId, new PinnedRunVersion(record.HandlerRunId, record.Validation.ScriptDigest));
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

    public ValueTask<PinnedRunVersion> GetOrPinRunAsync(PinnedRunVersion header, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(header);
        lock (_gate)
        {
            if (_runHeaders.TryGetValue(header.HandlerRunId, out var existing))
            {
                return ValueTask.FromResult(existing);
            }

            foreach (var id in _order)
            {
                var record = _records[id];
                if (string.Equals(record.HandlerRunId, header.HandlerRunId, StringComparison.Ordinal))
                {
                    var inferred = new PinnedRunVersion(
                        header.HandlerRunId,
                        record.Validation.ScriptDigest,
                        header.HandlerVersion,
                        header.ManifestDigest,
                        header.PolicyDigest);
                    _runHeaders[header.HandlerRunId] = inferred;
                    return ValueTask.FromResult(inferred);
                }
            }

            _runHeaders[header.HandlerRunId] = header;
            return ValueTask.FromResult(header);
        }
    }

    public ValueTask<bool> TryCompleteWaitingAsync(
        CallIdentity identity,
        string? resultJson,
        long completedAtMs,
        CancellationToken cancellationToken = default)
    {
        lock (_gate)
        {
            if (!_records.TryGetValue(identity, out var existing) || existing.State != CallState.Waiting)
            {
                return ValueTask.FromResult(false);
            }

            _records[identity] = existing with
            {
                State = CallState.Done,
                ResultJson = resultJson,
                CompletedAtMs = completedAtMs,
            };
            return ValueTask.FromResult(true);
        }
    }
}
