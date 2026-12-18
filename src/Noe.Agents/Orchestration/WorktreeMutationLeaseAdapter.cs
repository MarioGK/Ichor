using System.Collections.Concurrent;
using Noe.Abstractions.Agents;
using Noe.Contracts.Agents;
using Noe.Git.Worktrees;
using Noe.Primitives;

namespace Noe.Agents.Orchestration;

/// <summary>
/// Adapter implementing <see cref="IWorktreeMutationLeaseService"/> over D12's
/// <see cref="WorktreeMutationLeaseManager"/>. Maps logical <c>worktreeId</c> values to canonical
/// paths and enforces fence-token validation and takeover revocation.
/// </summary>
public sealed class WorktreeMutationLeaseAdapter : IWorktreeMutationLeaseService
{
    private const int MaxRetainedEpochCounters = 4096;

    private readonly WorktreeMutationLeaseManager _manager;
    private readonly TimeProvider _time;
    private readonly IMutationLeaseStore? _leaseStore;
    private readonly ConcurrentDictionary<string, string> _worktreePaths = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<LeaseId, LeaseRecord> _leaseRecords = new();
    private readonly Lock _epochGate = new();
    private readonly Dictionary<ThreadId, long> _threadEpochCounters = new();
    private long _evictedEpochFloor;

    public WorktreeMutationLeaseAdapter(
        WorktreeMutationLeaseManager manager,
        TimeProvider? timeProvider = null,
        IMutationLeaseStore? leaseStore = null)
    {
        ArgumentNullException.ThrowIfNull(manager);
        _manager = manager;
        _time = timeProvider ?? TimeProvider.System;
        _leaseStore = leaseStore;
    }

    public WorktreeMutationLeaseManager Manager => _manager;

    /// <summary>Registers an explicit mapping from a logical <paramref name="worktreeId"/> to a filesystem path.</summary>
    public void RegisterWorktreePath(string worktreeId, string worktreePath)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(worktreeId);
        ArgumentException.ThrowIfNullOrWhiteSpace(worktreePath);
        _worktreePaths[worktreeId] = WorktreePath.Canonicalize(worktreePath);
    }

    /// <summary>Resolves a <paramref name="worktreeId"/> to its canonical path.</summary>
    public string ResolveWorktreePath(string worktreeId)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(worktreeId);
        if (_worktreePaths.TryGetValue(worktreeId, out var mapped))
            return mapped;
        if (Path.IsPathFullyQualified(worktreeId))
            return WorktreePath.Canonicalize(worktreeId);

        // Deterministic synthetic path for opaque logical worktree IDs (e.g. unit tests or virtual worktrees).
        var safeSegment = Convert.ToHexStringLower(System.Text.Encoding.UTF8.GetBytes(worktreeId));
        return WorktreePath.Canonicalize(Path.Combine(Path.GetTempPath(), "noe-worktree-leases", safeSegment));
    }

    public async Task<MutationLease?> GetActiveLeaseAsync(string worktreeId, CancellationToken ct)
    {
        var path = ResolveWorktreePath(worktreeId);
        var active = await _manager.GetActiveLeasesAsync(path, ct).ConfigureAwait(false);
        var write = active.FirstOrDefault(l => l.Mode == LeaseMode.Write);
        var selected = write ?? active.FirstOrDefault();
        if (selected is null)
            return null;

        var leaseId = new LeaseId(selected.LeaseId);
        if (_leaseRecords.TryGetValue(leaseId, out var meta))
            return meta.ToContract(worktreeId, selected);

        return ToContract(worktreeId, selected, selected.ThreadId.Value, isTakeover: false, humanUserId: null);
    }

    public Task<NoeResult<MutationLease>> AcquireAsync(MutationLeaseRequest request, CancellationToken ct) =>
        AcquireInternalAsync(request, explicitOwnerEpoch: null, forceTakeover: request.ForceTakeover, ct);

    /// <summary>Acquires a mutation lease using an optional explicit <paramref name="ownerEpoch"/>.</summary>
    public Task<NoeResult<MutationLease>> AcquireAsync(
        MutationLeaseRequest request,
        OwnerEpoch? ownerEpoch,
        CancellationToken ct) =>
        AcquireInternalAsync(request, explicitOwnerEpoch: ownerEpoch, forceTakeover: request.ForceTakeover, ct);

    public Task<NoeResult<MutationLease>> TakeOverAsync(MutationLeaseRequest request, CancellationToken ct) =>
        AcquireInternalAsync(request, explicitOwnerEpoch: null, forceTakeover: true, ct);

    /// <summary>Forces takeover of a mutation lease using an optional explicit <paramref name="ownerEpoch"/>.</summary>
    public Task<NoeResult<MutationLease>> TakeOverAsync(
        MutationLeaseRequest request,
        OwnerEpoch? ownerEpoch,
        CancellationToken ct) =>
        AcquireInternalAsync(request, explicitOwnerEpoch: ownerEpoch, forceTakeover: true, ct);

    public async Task<NoeResult<bool>> ValidateFenceTokenAsync(string worktreeId, long fenceToken, CancellationToken ct)
    {
        if (fenceToken <= 0)
            return NoeResult<bool>.Failure(NoeErrorCode.ValidationFailed, "FenceToken must be positive.");

        var path = ResolveWorktreePath(worktreeId);
        var active = await _manager.GetActiveLeasesAsync(path, ct).ConfigureAwait(false);
        var match = active.FirstOrDefault(l => l.FenceToken == fenceToken);
        if (match is null)
            return NoeResult<bool>.Success(false);

        var stillValid = await _manager.ValidateLeaseAsync(match.LeaseId, match.OwnerEpoch, path, ct).ConfigureAwait(false);
        return NoeResult<bool>.Success(stillValid);
    }

    public async Task<NoeResult<bool>> ReleaseAsync(LeaseId leaseId, long fenceToken, CancellationToken ct)
    {
        if (!_leaseRecords.TryGetValue(leaseId, out var meta))
        {
            return NoeResult<bool>.Success(false);
        }

        if (meta.FenceToken != fenceToken)
        {
            return NoeResult<bool>.Failure(
                NoeErrorCode.StaleEpoch,
                $"Lease '{leaseId.Value}' fence token {fenceToken} does not match active token {meta.FenceToken}.");
        }

        try
        {
            var released = await _manager.ReleaseAsync(leaseId.Value, meta.CanonicalPath, meta.OwnerEpoch, ct)
                .ConfigureAwait(false);
            _leaseRecords.TryRemove(leaseId, out _);
            PruneLeaseRecords(_time.GetUtcNow());

            return NoeResult<bool>.Success(released);
        }
        catch (WorktreeLeaseException ex)
        {
            _leaseRecords.TryRemove(leaseId, out _);
            PruneLeaseRecords(_time.GetUtcNow());
            return NoeResult<bool>.Failure(MapErrorCode(ex.Failure), ex.Message);
        }
    }

    private async Task<NoeResult<MutationLease>> AcquireInternalAsync(
        MutationLeaseRequest request,
        OwnerEpoch? explicitOwnerEpoch,
        bool forceTakeover,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);
        if (string.IsNullOrWhiteSpace(request.WorktreeId))
            return NoeResult<MutationLease>.Failure(NoeErrorCode.ValidationFailed, "WorktreeId is required.");
        if (string.IsNullOrWhiteSpace(request.HolderId))
            return NoeResult<MutationLease>.Failure(NoeErrorCode.ValidationFailed, "HolderId is required.");
        if (request.Duration <= TimeSpan.Zero)
            return NoeResult<MutationLease>.Failure(NoeErrorCode.ValidationFailed, "Duration must be positive.");
        if (explicitOwnerEpoch is { Value: <= 0 })
            return NoeResult<MutationLease>.Failure(NoeErrorCode.ValidationFailed, "OwnerEpoch must be positive.");

        var now = _time.GetUtcNow();
        PruneLeaseRecords(now);

        var path = ResolveWorktreePath(request.WorktreeId);
        var threadId = request.ThreadId ?? new ThreadId($"holder:{request.HolderId}");

        long epoch;
        if (explicitOwnerEpoch is { } explicitEpoch)
        {
            epoch = explicitEpoch.Value;
            RecordExplicitEpoch(threadId, epoch);
        }
        else
        {
            var active = await _manager.GetActiveLeasesAsync(path, ct).ConfigureAwait(false);
            var activeThreadEpoch = 0L;
            foreach (var lease in active)
            {
                if (lease.ThreadId == threadId && lease.OwnerEpoch > activeThreadEpoch)
                    activeThreadEpoch = lease.OwnerEpoch;
            }

            if (_leaseStore is not null && !HasCachedEpochCounter(threadId))
            {
                var state = await _leaseStore.GetAsync(path, ct).ConfigureAwait(false);
                var storedEpoch = state.HighestEpochs.GetValueOrDefault(threadId);
                if (storedEpoch > activeThreadEpoch)
                    activeThreadEpoch = storedEpoch;
            }

            epoch = NextOwnerEpoch(threadId, activeThreadEpoch);
        }

        var leaseRequest = new WorktreeLeaseRequest(
            WorktreePath: path,
            ThreadId: threadId,
            OwnerEpoch: epoch,
            Reason: forceTakeover ? $"takeover:{request.HolderId}" : $"lease:{request.HolderId}")
        {
            Mode = LeaseMode.Write,
            Ttl = request.Duration,
            TakeOver = forceTakeover,
        };

        try
        {
            var acquired = await _manager.TryAcquireAsync(leaseRequest, ct).ConfigureAwait(false);
            if (acquired is null)
            {
                return NoeResult<MutationLease>.Failure(
                    NoeErrorCode.Conflict,
                    $"Worktree '{request.WorktreeId}' already has an active mutation lease.");
            }

            var leaseId = new LeaseId(acquired.LeaseId);
            var record = new LeaseRecord(
                leaseId,
                request.WorktreeId,
                path,
                request.HolderId,
                acquired.OwnerEpoch,
                acquired.FenceToken,
                acquired.ExpiresAt,
                forceTakeover,
                request.HumanUserId,
                threadId);

            // An exclusive write grant supersedes prior local records on the same path with a lower fence token.
            // Never overwrite a newer fence record on the same path, and never remove leases on other paths.
            lock (_epochGate)
            {
                var supersededByNewer = false;
                foreach (var (existingId, existingRecord) in _leaseRecords)
                {
                    if (existingId != leaseId &&
                        string.Equals(existingRecord.CanonicalPath, path, StringComparison.Ordinal) &&
                        existingRecord.FenceToken >= acquired.FenceToken)
                    {
                        supersededByNewer = true;
                        break;
                    }
                }

                if (!supersededByNewer)
                {
                    foreach (var (existingId, existingRecord) in _leaseRecords)
                    {
                        if (existingId != leaseId &&
                            string.Equals(existingRecord.CanonicalPath, path, StringComparison.Ordinal) &&
                            existingRecord.FenceToken < acquired.FenceToken)
                        {
                            _leaseRecords.TryRemove(existingId, out _);
                        }
                    }

                    _leaseRecords[leaseId] = record;
                }
            }

            return NoeResult<MutationLease>.Success(record.ToContract(request.WorktreeId, acquired));
        }
        catch (WorktreeLeaseException ex)
        {
            return NoeResult<MutationLease>.Failure(MapErrorCode(ex.Failure), ex.Message);
        }
    }

    private bool HasCachedEpochCounter(ThreadId threadId)
    {
        lock (_epochGate)
        {
            return _threadEpochCounters.ContainsKey(threadId);
        }
    }

    private long NextOwnerEpoch(ThreadId threadId, long activeThreadEpoch)
    {
        lock (_epochGate)
        {
            _threadEpochCounters.TryGetValue(threadId, out var current);
            var next = checked(Math.Max(Math.Max(_evictedEpochFloor, current), activeThreadEpoch) + 1);
            _threadEpochCounters[threadId] = next;
            PruneEpochCountersLocked(threadId);
            return next;
        }
    }

    private void RecordExplicitEpoch(ThreadId threadId, long epoch)
    {
        lock (_epochGate)
        {
            if (!_threadEpochCounters.TryGetValue(threadId, out var current) || epoch > current)
            {
                _threadEpochCounters[threadId] = epoch;
            }

            PruneEpochCountersLocked(threadId);
        }
    }

    private void PruneLeaseRecords(DateTimeOffset nowUtc)
    {
        foreach (var (leaseId, record) in _leaseRecords)
        {
            if (record.ExpiresAtUtc <= nowUtc)
            {
                _leaseRecords.TryRemove(leaseId, out _);
            }
        }
    }

    private void PruneEpochCountersLocked(ThreadId protectedThreadId)
    {
        if (_threadEpochCounters.Count <= MaxRetainedEpochCounters)
            return;

        var activeThreads = new HashSet<ThreadId>();
        foreach (var record in _leaseRecords.Values)
        {
            activeThreads.Add(record.ThreadId);
        }

        foreach (var (key, evictedEpoch) in _threadEpochCounters.ToArray())
        {
            if (_threadEpochCounters.Count <= MaxRetainedEpochCounters)
                break;

            if (key != protectedThreadId && !activeThreads.Contains(key))
            {
                _evictedEpochFloor = Math.Max(_evictedEpochFloor, evictedEpoch);
                _threadEpochCounters.Remove(key);
            }
        }
    }

    private static MutationLease ToContract(
        string worktreeId,
        WorktreeMutationLease lease,
        string holderId,
        bool isTakeover,
        UserId? humanUserId) =>
        new(
            leaseId: new LeaseId(lease.LeaseId),
            worktreeId: worktreeId,
            holderId: holderId,
            fenceToken: lease.FenceToken,
            acquiredAtUtc: lease.AcquiredAt,
            expiresAtUtc: lease.ExpiresAt,
            isTakeover: isTakeover,
            humanUserId: humanUserId,
            threadId: lease.ThreadId);

    private static NoeErrorCode MapErrorCode(WorktreeLeaseFailure failure) => failure switch
    {
        WorktreeLeaseFailure.StaleOwnerEpoch => NoeErrorCode.StaleEpoch,
        WorktreeLeaseFailure.NotFound => NoeErrorCode.NotFound,
        WorktreeLeaseFailure.Conflict => NoeErrorCode.Conflict,
        _ => NoeErrorCode.Conflict,
    };

    private sealed record LeaseRecord(
        LeaseId LeaseId,
        string WorktreeId,
        string CanonicalPath,
        string HolderId,
        long OwnerEpoch,
        long FenceToken,
        DateTimeOffset ExpiresAtUtc,
        bool IsTakeover,
        UserId? HumanUserId,
        ThreadId ThreadId)
    {
        public MutationLease ToContract(string worktreeId, WorktreeMutationLease lease) =>
            new(
                leaseId: LeaseId,
                worktreeId: worktreeId,
                holderId: HolderId,
                fenceToken: lease.FenceToken,
                acquiredAtUtc: lease.AcquiredAt,
                expiresAtUtc: lease.ExpiresAt,
                isTakeover: IsTakeover,
                humanUserId: HumanUserId,
                threadId: ThreadId);
    }
}
