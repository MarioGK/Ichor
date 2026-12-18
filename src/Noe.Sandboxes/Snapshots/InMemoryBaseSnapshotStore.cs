using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Sandboxes.Snapshots;

/// <summary>
/// Thread-safe in-memory default implementation of <see cref="IBaseSnapshotStore"/>.
/// </summary>
public sealed class InMemoryBaseSnapshotStore : IBaseSnapshotStore
{
    private readonly Lock _gate = new();
    private readonly Dictionary<SnapshotId, BaseSnapshotRecord> _records = [];
    private readonly Dictionary<DependencyKey, SnapshotDependency> _dependencies = [];

    public ValueTask<BaseSnapshotRecord?> FindActiveByStampAsync(Sha256Digest stampDigest, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            BaseSnapshotRecord? match = null;
            foreach (BaseSnapshotRecord record in _records.Values)
            {
                if (record.IsReusableActive &&
                    record.Outcome.StampDigest == stampDigest)
                {
                    if (match is null || record.Outcome.CreatedAtUtc > match.Outcome.CreatedAtUtc)
                        match = record;
                }
            }

            return ValueTask.FromResult(match);
        }
    }

    public ValueTask<BaseSnapshotRecord?> FindActiveByStampAsync(string poolName, Sha256Digest stampDigest, CancellationToken ct)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(poolName);
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            BaseSnapshotRecord? match = null;
            foreach (BaseSnapshotRecord record in _records.Values)
            {
                if (record.IsReusableActive &&
                    string.Equals(record.PoolName, poolName, StringComparison.Ordinal) &&
                    record.Outcome.StampDigest == stampDigest)
                {
                    if (match is null || record.Outcome.CreatedAtUtc > match.Outcome.CreatedAtUtc)
                        match = record;
                }
            }

            return ValueTask.FromResult(match);
        }
    }

    public ValueTask<BaseSnapshotRecord?> GetByIdAsync(SnapshotId snapshotId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            return ValueTask.FromResult(_records.GetValueOrDefault(snapshotId));
        }
    }

    public ValueTask<IReadOnlyList<BaseSnapshotRecord>> ListAsync(string? poolName, bool includeReaped, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            var results = new List<BaseSnapshotRecord>();
            foreach (BaseSnapshotRecord record in _records.Values)
            {
                if (!includeReaped && record.State == BaseSnapshotState.Reaped)
                    continue;

                if (poolName is not null &&
                    !string.Equals(record.PoolName, poolName, StringComparison.Ordinal))
                {
                    continue;
                }

                results.Add(record);
            }

            results.Sort(static (left, right) =>
            {
                int cmp = right.Outcome.CreatedAtUtc.CompareTo(left.Outcome.CreatedAtUtc);
                return cmp != 0 ? cmp : string.CompareOrdinal(right.Outcome.SnapshotId.Value, left.Outcome.SnapshotId.Value);
            });

            return ValueTask.FromResult<IReadOnlyList<BaseSnapshotRecord>>(results);
        }
    }

    public ValueTask SaveAsync(BaseSnapshotRecord record, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(record);
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            _records[record.Outcome.SnapshotId] = record;
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask PromoteActiveAsync(BaseSnapshotRecord activeRecord, DateTimeOffset nowUtc, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(activeRecord);
        ct.ThrowIfCancellationRequested();

        if (!activeRecord.Outcome.CredentialFreeVerified || !activeRecord.HygienePassed)
        {
            throw new InvalidOperationException(
                $"Cannot promote snapshot '{activeRecord.Outcome.SnapshotId.Value}' to Active without passing two-child hygiene verification (CredentialFreeVerified={activeRecord.Outcome.CredentialFreeVerified}, HygienePassed={activeRecord.HygienePassed}).");
        }

        DateTimeOffset utcNow = nowUtc.ToUniversalTime();
        lock (_gate)
        {
            List<SnapshotId>? toSupersede = null;
            foreach (BaseSnapshotRecord existing in _records.Values)
            {
                if (existing.State == BaseSnapshotState.Active &&
                    string.Equals(existing.PoolName, activeRecord.PoolName, StringComparison.Ordinal) &&
                    existing.Outcome.SnapshotId != activeRecord.Outcome.SnapshotId)
                {
                    toSupersede ??= [];
                    toSupersede.Add(existing.Outcome.SnapshotId);
                }
            }

            if (toSupersede is not null)
            {
                foreach (SnapshotId previousId in toSupersede)
                {
                    BaseSnapshotRecord previous = _records[previousId];
                    _records[previousId] = previous with
                    {
                        State = BaseSnapshotState.Superseded,
                        UpdatedAtUtc = utcNow,
                        RetiredAtUtc = previous.RetiredAtUtc ?? utcNow
                    };
                }
            }

            _records[activeRecord.Outcome.SnapshotId] = activeRecord with
            {
                State = BaseSnapshotState.Active,
                UpdatedAtUtc = utcNow,
                RetiredAtUtc = null
            };
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask UpdateStateAsync(
        SnapshotId snapshotId,
        BaseSnapshotState newState,
        DateTimeOffset nowUtc,
        DateTimeOffset? retiredAtUtc = null,
        SnapshotHygieneReport? hygieneReport = null,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        DateTimeOffset utcNow = nowUtc.ToUniversalTime();

        lock (_gate)
        {
            if (!_records.TryGetValue(snapshotId, out BaseSnapshotRecord? existing))
                return ValueTask.CompletedTask;

            bool hygienePassed = hygieneReport is not null ? hygieneReport.Passed : existing.HygienePassed;
            SnapshotOutcome updatedOutcome = hygieneReport is not null && !hygieneReport.Passed
                ? existing.Outcome with { CredentialFreeVerified = false }
                : existing.Outcome;

            _records[snapshotId] = existing with
            {
                Outcome = updatedOutcome,
                State = newState,
                HygienePassed = hygienePassed,
                UpdatedAtUtc = utcNow,
                RetiredAtUtc = retiredAtUtc ?? existing.RetiredAtUtc,
                LastHygieneReport = hygieneReport ?? existing.LastHygieneReport
            };
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask<bool> RecordHygieneVerificationAsync(
        SnapshotId snapshotId,
        BaseSnapshotState expectedState,
        SnapshotHygieneReport hygieneReport,
        DateTimeOffset nowUtc,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(hygieneReport);
        ct.ThrowIfCancellationRequested();
        DateTimeOffset utcNow = nowUtc.ToUniversalTime();

        lock (_gate)
        {
            if (!_records.TryGetValue(snapshotId, out BaseSnapshotRecord? existing))
                return ValueTask.FromResult(false);

            if (hygieneReport.Passed)
            {
                if (existing.State != expectedState)
                    return ValueTask.FromResult(false);

                _records[snapshotId] = existing with
                {
                    Outcome = existing.Outcome with { CredentialFreeVerified = true },
                    HygienePassed = true,
                    UpdatedAtUtc = utcNow,
                    LastHygieneReport = hygieneReport
                };
                return ValueTask.FromResult(true);
            }

            bool transitionToFailed = existing.State == expectedState &&
                                      existing.State is BaseSnapshotState.Building or BaseSnapshotState.Active;

            _records[snapshotId] = existing with
            {
                Outcome = existing.Outcome with { CredentialFreeVerified = false },
                State = transitionToFailed ? BaseSnapshotState.FailedHygiene : existing.State,
                HygienePassed = false,
                UpdatedAtUtc = utcNow,
                RetiredAtUtc = transitionToFailed ? (existing.RetiredAtUtc ?? utcNow) : existing.RetiredAtUtc,
                LastHygieneReport = hygieneReport
            };
            return ValueTask.FromResult(transitionToFailed);
        }
    }

    public ValueTask AddDependencyAsync(SnapshotDependency dependency, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(dependency);
        ct.ThrowIfCancellationRequested();

        var key = new DependencyKey(dependency.SnapshotId, dependency.DependentKind, dependency.DependentId);
        lock (_gate)
        {
            _dependencies[key] = dependency;
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask<bool> ReleaseDependencyAsync(
        SnapshotId snapshotId,
        string dependentKind,
        string dependentId,
        DateTimeOffset releasedAtUtc,
        CancellationToken ct)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(dependentKind);
        ArgumentException.ThrowIfNullOrWhiteSpace(dependentId);
        ct.ThrowIfCancellationRequested();

        var key = new DependencyKey(snapshotId, dependentKind, dependentId);
        lock (_gate)
        {
            if (!_dependencies.TryGetValue(key, out SnapshotDependency? existing) || !existing.IsActive)
                return ValueTask.FromResult(false);

            _dependencies[key] = existing with { ReleasedAtUtc = releasedAtUtc.ToUniversalTime() };
            return ValueTask.FromResult(true);
        }
    }

    public ValueTask<IReadOnlyList<SnapshotDependency>> GetActiveDependenciesAsync(SnapshotId snapshotId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            var active = new List<SnapshotDependency>();
            foreach (SnapshotDependency dep in _dependencies.Values)
            {
                if (dep.SnapshotId == snapshotId && dep.IsActive)
                    active.Add(dep);
            }

            return ValueTask.FromResult<IReadOnlyList<SnapshotDependency>>(active);
        }
    }

    private readonly record struct DependencyKey(SnapshotId SnapshotId, string DependentKind, string DependentId);
}
