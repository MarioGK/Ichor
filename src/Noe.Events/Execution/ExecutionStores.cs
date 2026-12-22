using Noe.Contracts.Events;
using Noe.Primitives;

namespace Noe.Events.Execution;

/// <summary>
/// Handler versions and each handler's active version (plan §16.8). Versions are immutable: a run pins its
/// <see cref="HandlerVersionId"/> and digests at start, so publishing or activating a new version never changes an
/// in-flight or suspended run.
/// </summary>
public interface IHandlerRegistryStore
{
    /// <summary>Insert a version; re-registering the same id with the same digests is a no-op.</summary>
    /// <exception cref="HandlerVersionImmutableException">The id exists with a different script or manifest.</exception>
    ValueTask RegisterVersionAsync(HandlerVersionRecord record, CancellationToken ct = default);

    ValueTask<HandlerVersionRecord?> GetVersionAsync(HandlerVersionId versionId, CancellationToken ct = default);

    /// <summary>The version new events of <paramref name="handlerId"/> run on.</summary>
    ValueTask<HandlerVersionRecord?> GetActiveVersionAsync(HandlerId handlerId, CancellationToken ct = default);

    /// <summary>Approve a version and make it the handler's active version (an AUTH command upstream).</summary>
    ValueTask ActivateAsync(HandlerVersionId versionId, CancellationToken ct = default);

    /// <summary>Change a version's approval status (disable, auto-disable, require approval).</summary>
    ValueTask SetStatusAsync(HandlerVersionId versionId, EventHandlerStatus status, CancellationToken ct = default);

    ValueTask<IReadOnlyList<HandlerVersionRecord>> ListVersionsAsync(ProjectId projectId, CancellationToken ct = default);

    /// <summary>The active version of every handler in <paramref name="projectId"/> that has one.</summary>
    async ValueTask<IReadOnlyDictionary<HandlerId, HandlerVersionRecord>> ListActiveVersionsAsync(ProjectId projectId, CancellationToken ct = default)
    {
        var versions = await ListVersionsAsync(projectId, ct).ConfigureAwait(false);
        var active = new Dictionary<HandlerId, HandlerVersionRecord>();
        var seen = new HashSet<HandlerId>();
        foreach (var version in versions)
        {
            if (seen.Add(version.HandlerId) && await GetActiveVersionAsync(version.HandlerId, ct).ConfigureAwait(false) is { } current)
            {
                active[version.HandlerId] = current;
            }
        }

        return active;
    }
}

/// <summary>Durable <c>handler_runs</c> rows.</summary>
public interface IHandlerRunStore
{
    /// <summary>Insert a run; returns <c>false</c> when the id already exists.</summary>
    ValueTask<bool> CreateAsync(HandlerRunState run, CancellationToken ct = default);

    ValueTask<HandlerRunState?> GetAsync(HandlerRunId runId, CancellationToken ct = default);

    ValueTask UpdateAsync(HandlerRunState run, CancellationToken ct = default);

    ValueTask<IReadOnlyList<HandlerRunState>> ListByStatusAsync(EventHandlerRunStatus status, CancellationToken ct = default);

    /// <summary>The most recent run of <paramref name="eventId"/> (optionally on one version).</summary>
    ValueTask<HandlerRunState?> FindByEventAsync(EventId eventId, HandlerVersionId? versionId = null, CancellationToken ct = default);
}

/// <summary>Durable <c>wait_subscriptions</c> rows.</summary>
public interface IWaitSubscriptionStore
{
    /// <summary>Insert a subscription; when its <see cref="WaitSubscription.WaitKey"/> exists, return the existing row.</summary>
    ValueTask<WaitSubscription> AddAsync(WaitSubscription subscription, CancellationToken ct = default);

    ValueTask<WaitSubscription?> GetAsync(string waitId, CancellationToken ct = default);

    ValueTask<WaitSubscription?> GetByKeyAsync(string waitKey, CancellationToken ct = default);

    ValueTask<IReadOnlyList<WaitSubscription>> ListWaitingAsync(string eventType, CancellationToken ct = default);

    ValueTask<IReadOnlyList<WaitSubscription>> ListByStateAsync(WaitSubscriptionState state, CancellationToken ct = default);

    ValueTask<IReadOnlyList<WaitSubscription>> ListByRunAsync(HandlerRunId runId, CancellationToken ct = default);

    /// <summary>
    /// Resolve a <see cref="WaitSubscriptionState.Waiting"/> subscription (compare-and-set): only one of the matching
    /// event and the timeout wins.
    /// </summary>
    ValueTask<bool> TryResolveAsync(string waitId, WaitSubscriptionState state, string resultJson, string? matchedEventId, long resolvedAtMs, CancellationToken ct = default);
}

/// <summary>Reads D07's <c>handler_calls</c> rows for the replay debugger.</summary>
public interface ILedgerCallReader
{
    ValueTask<IReadOnlyList<RecordedCall>> ListByRunAsync(HandlerRunId runId, CancellationToken ct = default);
}

/// <summary>
/// Thread-safe in-memory <see cref="IHandlerRegistryStore"/> (the default). Like the SQLite store's <c>handlers</c> row
/// (<c>ux_handlers_project_name</c>), a handler claims its project-unique name with its first version: another handler
/// registering a version under that name is a <see cref="HandlerNameConflictException"/>.
/// </summary>
public sealed class InMemoryHandlerRegistryStore(TimeProvider? timeProvider = null) : IHandlerRegistryStore
{
    private readonly TimeProvider _time = timeProvider ?? TimeProvider.System;
    private readonly Lock _gate = new();
    private readonly Dictionary<HandlerVersionId, HandlerVersionRecord> _versions = [];
    private readonly Dictionary<HandlerId, HandlerVersionId> _active = [];
    private readonly Dictionary<HandlerId, (ProjectId Project, string Name)> _handlerNames = [];
    private readonly Dictionary<(ProjectId Project, string Name), HandlerId> _nameOwners = [];

    public ValueTask RegisterVersionAsync(HandlerVersionRecord record, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(record);
        lock (_gate)
        {
            if (_versions.TryGetValue(record.VersionId, out var existing))
            {
                if (existing.ScriptDigest != record.ScriptDigest || existing.ManifestDigest != record.ManifestDigest
                    || existing.HandlerId != record.HandlerId || !string.Equals(existing.ScriptSource, record.ScriptSource, StringComparison.Ordinal))
                {
                    throw new HandlerVersionImmutableException(record.VersionId);
                }

                return ValueTask.CompletedTask;
            }

            // The handler's first version claims (project, name), exactly once, as the SQLite handlers row does: the same
            // handler registering again keeps its claim; another handler holding the name is a conflict, never a second
            // handler under one name.
            if (!_handlerNames.ContainsKey(record.HandlerId))
            {
                var key = (record.ProjectId, record.Name);
                if (_nameOwners.TryGetValue(key, out var owner) && owner != record.HandlerId)
                {
                    throw new HandlerNameConflictException(record.ProjectId, record.Name, record.HandlerId, owner);
                }

                _nameOwners[key] = record.HandlerId;
                _handlerNames[record.HandlerId] = key;
            }

            _versions.Add(record.VersionId, record);
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask<HandlerVersionRecord?> GetVersionAsync(HandlerVersionId versionId, CancellationToken ct = default)
    {
        lock (_gate)
        {
            return ValueTask.FromResult(_versions.GetValueOrDefault(versionId));
        }
    }

    public ValueTask<HandlerVersionRecord?> GetActiveVersionAsync(HandlerId handlerId, CancellationToken ct = default)
    {
        lock (_gate)
        {
            return ValueTask.FromResult(_active.TryGetValue(handlerId, out var id) ? _versions.GetValueOrDefault(id) : null);
        }
    }

    public ValueTask ActivateAsync(HandlerVersionId versionId, CancellationToken ct = default)
    {
        lock (_gate)
        {
            var record = _versions.GetValueOrDefault(versionId) ?? throw new KeyNotFoundException($"Unknown handler version '{versionId.Value}'.");
            _versions[versionId] = record with { Status = EventHandlerStatus.Active, UpdatedAt = _time.GetUtcNow() };
            _active[record.HandlerId] = versionId;
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask SetStatusAsync(HandlerVersionId versionId, EventHandlerStatus status, CancellationToken ct = default)
    {
        lock (_gate)
        {
            var record = _versions.GetValueOrDefault(versionId) ?? throw new KeyNotFoundException($"Unknown handler version '{versionId.Value}'.");
            _versions[versionId] = record with { Status = status, UpdatedAt = _time.GetUtcNow() };
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask<IReadOnlyList<HandlerVersionRecord>> ListVersionsAsync(ProjectId projectId, CancellationToken ct = default)
    {
        lock (_gate)
        {
            IReadOnlyList<HandlerVersionRecord> list = [.. _versions.Values.Where(v => v.ProjectId == projectId).OrderBy(static v => v.HandlerId).ThenBy(static v => v.Version)];
            return ValueTask.FromResult(list);
        }
    }

    public ValueTask<IReadOnlyDictionary<HandlerId, HandlerVersionRecord>> ListActiveVersionsAsync(ProjectId projectId, CancellationToken ct = default)
    {
        lock (_gate)
        {
            var active = new Dictionary<HandlerId, HandlerVersionRecord>();
            foreach (var (handlerId, versionId) in _active)
            {
                if (_versions.TryGetValue(versionId, out var record) && record.ProjectId == projectId)
                {
                    active[handlerId] = record;
                }
            }

            return ValueTask.FromResult<IReadOnlyDictionary<HandlerId, HandlerVersionRecord>>(active);
        }
    }
}

/// <summary>Thread-safe in-memory <see cref="IHandlerRunStore"/>.</summary>
public sealed class InMemoryHandlerRunStore : IHandlerRunStore
{
    private readonly Lock _gate = new();
    private readonly Dictionary<HandlerRunId, HandlerRunState> _runs = [];

    public ValueTask<bool> CreateAsync(HandlerRunState run, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(run);
        lock (_gate)
        {
            return ValueTask.FromResult(_runs.TryAdd(run.RunId, run));
        }
    }

    public ValueTask<HandlerRunState?> GetAsync(HandlerRunId runId, CancellationToken ct = default)
    {
        lock (_gate)
        {
            return ValueTask.FromResult(_runs.GetValueOrDefault(runId));
        }
    }

    public ValueTask UpdateAsync(HandlerRunState run, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(run);
        lock (_gate)
        {
            if (!_runs.ContainsKey(run.RunId))
            {
                throw new KeyNotFoundException($"Unknown handler run '{run.RunId.Value}'.");
            }

            _runs[run.RunId] = run;
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask<IReadOnlyList<HandlerRunState>> ListByStatusAsync(EventHandlerRunStatus status, CancellationToken ct = default)
    {
        lock (_gate)
        {
            IReadOnlyList<HandlerRunState> list = [.. _runs.Values.Where(r => r.Status == status).OrderBy(static r => r.StartedAtMs)];
            return ValueTask.FromResult(list);
        }
    }

    public ValueTask<HandlerRunState?> FindByEventAsync(EventId eventId, HandlerVersionId? versionId = null, CancellationToken ct = default)
    {
        lock (_gate)
        {
            return ValueTask.FromResult(_runs.Values
                .Where(r => r.EventId == eventId && (versionId is null || r.VersionId == versionId))
                .OrderByDescending(static r => r.StartedAtMs)
                .FirstOrDefault());
        }
    }
}

/// <summary>Thread-safe in-memory <see cref="IWaitSubscriptionStore"/>.</summary>
public sealed class InMemoryWaitSubscriptionStore : IWaitSubscriptionStore
{
    private readonly Lock _gate = new();
    private readonly Dictionary<string, WaitSubscription> _byId = new(StringComparer.Ordinal);
    private readonly Dictionary<string, string> _byKey = new(StringComparer.Ordinal);

    public ValueTask<WaitSubscription> AddAsync(WaitSubscription subscription, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(subscription);
        lock (_gate)
        {
            if (_byKey.TryGetValue(subscription.WaitKey, out var existing))
            {
                return ValueTask.FromResult(_byId[existing]);
            }

            _byId.Add(subscription.WaitId, subscription);
            _byKey.Add(subscription.WaitKey, subscription.WaitId);
            return ValueTask.FromResult(subscription);
        }
    }

    public ValueTask<WaitSubscription?> GetAsync(string waitId, CancellationToken ct = default)
    {
        lock (_gate)
        {
            return ValueTask.FromResult(_byId.GetValueOrDefault(waitId));
        }
    }

    public ValueTask<WaitSubscription?> GetByKeyAsync(string waitKey, CancellationToken ct = default)
    {
        lock (_gate)
        {
            return ValueTask.FromResult(_byKey.TryGetValue(waitKey, out var id) ? _byId[id] : null);
        }
    }

    public ValueTask<IReadOnlyList<WaitSubscription>> ListWaitingAsync(string eventType, CancellationToken ct = default) =>
        List(s => s.State == WaitSubscriptionState.Waiting && string.Equals(s.EventType, eventType, StringComparison.Ordinal));

    public ValueTask<IReadOnlyList<WaitSubscription>> ListByStateAsync(WaitSubscriptionState state, CancellationToken ct = default) =>
        List(s => s.State == state);

    public ValueTask<IReadOnlyList<WaitSubscription>> ListByRunAsync(HandlerRunId runId, CancellationToken ct = default) =>
        List(s => s.HandlerRunId == runId);

    public ValueTask<bool> TryResolveAsync(string waitId, WaitSubscriptionState state, string resultJson, string? matchedEventId, long resolvedAtMs, CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrEmpty(resultJson);
        lock (_gate)
        {
            if (!_byId.TryGetValue(waitId, out var subscription) || subscription.State != WaitSubscriptionState.Waiting)
            {
                return ValueTask.FromResult(false);
            }

            _byId[waitId] = subscription with { State = state, ResultJson = resultJson, MatchedEventId = matchedEventId, ResolvedAtMs = resolvedAtMs };
            return ValueTask.FromResult(true);
        }
    }

    private ValueTask<IReadOnlyList<WaitSubscription>> List(Func<WaitSubscription, bool> predicate)
    {
        lock (_gate)
        {
            IReadOnlyList<WaitSubscription> list = [.. _byId.Values.Where(predicate).OrderBy(static s => s.CreatedAtMs).ThenBy(static s => s.WaitId, StringComparer.Ordinal)];
            return ValueTask.FromResult(list);
        }
    }
}
