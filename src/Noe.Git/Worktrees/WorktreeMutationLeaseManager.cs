using System.Collections.Concurrent;
using Noe.Primitives;

namespace Noe.Git.Worktrees;

/// <summary>
/// Grants per-worktree leases: one writer, or any number of readers while no writer holds the worktree.
/// Leases are keyed by canonical worktree path, expire after their TTL (an expired lease is reclaimed by the
/// next operation) and are fenced by the owner epoch: renew and release must present the epoch the lease was
/// granted under, and a grant for the same thread with a newer epoch revokes the older grant.
/// </summary>
public sealed class WorktreeMutationLeaseManager
{
    private readonly IMutationLeaseStore _store;
    private readonly TimeProvider _time;
    private readonly TimeSpan _pollInterval;
    private readonly ConcurrentDictionary<string, TaskCompletionSource> _signals = new(StringComparer.Ordinal);

    public WorktreeMutationLeaseManager(IMutationLeaseStore? store = null, TimeProvider? timeProvider = null,
        TimeSpan? pollInterval = null)
    {
        _store = store ?? new InMemoryMutationLeaseStore();
        _time = timeProvider ?? TimeProvider.System;
        // Waiters wake on local changes at once; polling covers changes made through a shared store.
        _pollInterval = pollInterval ?? TimeSpan.FromMilliseconds(250);
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(_pollInterval, TimeSpan.Zero, nameof(pollInterval));
    }

    /// <summary>Grants the lease now, or returns null if a conflicting holder has it.</summary>
    /// <exception cref="WorktreeLeaseException">The request carries a stale owner epoch.</exception>
    public async Task<WorktreeMutationLease?> TryAcquireAsync(WorktreeLeaseRequest request,
        CancellationToken cancellationToken = default)
    {
        var (lease, _) = await AttemptAsync(Normalize(request), cancellationToken);
        return lease;
    }

    /// <summary>Waits until the lease can be granted.</summary>
    /// <exception cref="TimeoutException"><paramref name="waitTimeout"/> passed first.</exception>
    public async Task<WorktreeMutationLease> AcquireAsync(WorktreeLeaseRequest request, TimeSpan? waitTimeout = null,
        CancellationToken cancellationToken = default)
    {
        var normalized = Normalize(request);
        return await WithTimeoutAsync(waitTimeout, cancellationToken, token => WaitForAsync(normalized, token));
    }

    /// <summary>
    /// Acquires leases on several worktrees (a multi-repository task folder). Requests are taken in ordinal
    /// order of canonical path, so two callers asking for overlapping sets in any order cannot deadlock.
    /// If any lease cannot be acquired, those already granted are released.
    /// </summary>
    public async Task<WorktreeLeaseGroup> AcquireAllAsync(IEnumerable<WorktreeLeaseRequest> requests,
        TimeSpan? waitTimeout = null, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(requests);
        var ordered = requests.Select(Normalize).OrderBy(r => r.WorktreePath, StringComparer.Ordinal).ToArray();
        if (ordered.Length == 0)
            throw new ArgumentException("At least one lease request is required.", nameof(requests));
        for (var i = 1; i < ordered.Length; i++)
            if (ordered[i].WorktreePath == ordered[i - 1].WorktreePath)
                throw new ArgumentException($"Duplicate lease request for '{ordered[i].WorktreePath}'.", nameof(requests));

        var granted = new List<WorktreeMutationLease>(ordered.Length);
        try
        {
            await WithTimeoutAsync(waitTimeout, cancellationToken, async token =>
            {
                foreach (var request in ordered)
                    granted.Add(await WaitForAsync(request, token));
                // Waiting for later paths can outlive or lose any earlier grant.
                if (granted.Count > 1)
                    for (var i = 0; i < granted.Count; i++)
                        granted[i] = await RenewAsync(granted[i], granted[i].OwnerEpoch, cancellationToken: token);
                var now = _time.GetUtcNow();
                foreach (var lease in granted)
                    if (lease.IsExpiredAt(now))
                        throw Failure(WorktreeLeaseFailure.Expired, lease.LeaseId, lease.WorktreePath);
                return true;
            });
        }
        catch
        {
            for (var i = granted.Count - 1; i >= 0; i--)
                await ReleaseAsync(granted[i].LeaseId, granted[i].WorktreePath, granted[i].OwnerEpoch, CancellationToken.None);
            throw;
        }
        return new WorktreeLeaseGroup(this, granted);
    }

    /// <summary>
    /// Exchanges the write grants held for creation and fenced rollback for the folder's
    /// persisted grants. Each exchange is atomic, with no unleased interval or blind takeover.
    /// </summary>
    public Task<WorktreeLeaseGroup> CompleteProvisioningAsync(WorktreeLeaseGroup writes,
        IReadOnlyDictionary<string, LeaseId> folderLeaseIds, LeaseMode mode, CancellationToken cancellationToken = default) =>
        ExchangeAsync(writes, folderLeaseIds, LeaseMode.Write, mode, null, cancellationToken);

    /// <summary>
    /// Holds the exchanged grants across ownership confirmation. Invoke the supplied
    /// validation action inside the persistence callback, immediately before confirming.
    /// </summary>
    public Task<WorktreeLeaseGroup> CompleteProvisioningAsync(WorktreeLeaseGroup writes,
        IReadOnlyDictionary<string, LeaseId> folderLeaseIds, LeaseMode mode,
        Func<Action, Task>? confirmOwnership, CancellationToken cancellationToken) =>
        ExchangeAsync(writes, folderLeaseIds, LeaseMode.Write, mode,
            confirmOwnership is null ? null : (_, validate) => confirmOwnership(validate), cancellationToken);

    /// <summary>
    /// As above, and passes the exchanged grants to the callback so they can be persisted with the
    /// confirmation. A later holder can then prove that no grant superseded them.
    /// </summary>
    public Task<WorktreeLeaseGroup> CompleteProvisioningAsync(WorktreeLeaseGroup writes,
        IReadOnlyDictionary<string, LeaseId> folderLeaseIds, LeaseMode mode,
        Func<IReadOnlyList<WorktreeMutationLease>, Action, Task> confirmOwnership, CancellationToken cancellationToken) =>
        ExchangeAsync(writes, folderLeaseIds, LeaseMode.Write, mode, confirmOwnership, cancellationToken);

    /// <summary>
    /// Exchanges the folder's sole reader on each path for a fenced cleanup writer. Every path is pinned
    /// before the first exchange, so another live holder on any path leaves all of the readers in place.
    /// </summary>
    public async Task<WorktreeLeaseGroup> UpgradeForRemovalAsync(WorktreeLeaseGroup readers, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(readers);
        var pinned = new List<WorktreeMutationLease>(readers.Leases.Count);
        var writers = new List<WorktreeMutationLease>(readers.Leases.Count);
        try
        {
            foreach (var reader in readers.Leases)
            {
                await PinAsync(reader, LeaseMode.Read, exclusive: true, cancellationToken);
                pinned.Add(reader);
            }
            // Nothing else can change a pinned path. Finish every exchange even if the caller cancels.
            foreach (var reader in pinned)
                writers.Add(await ExchangePinnedAsync(reader));
            return new WorktreeLeaseGroup(this, writers);
        }
        catch
        {
            for (var i = writers.Count - 1; i >= 0; i--)
            {
                try { await ReleaseAsync(writers[i], CancellationToken.None); }
                catch (Exception) { /* Best effort. Preserve the upgrade failure. */ }
            }
            foreach (var reader in pinned.Skip(writers.Count))
                await UnpinAsync(reader);
            throw;
        }
    }

    private async Task<WorktreeMutationLease> ExchangePinnedAsync(WorktreeMutationLease reader)
    {
        while (true)
        {
            var state = await _store.GetAsync(reader.WorktreePath, CancellationToken.None);
            var current = state.Leases.FirstOrDefault(l => l.LeaseId == reader.LeaseId);
            // The pin keeps the reader recorded even if its TTL lapses before the exchange.
            if (state.MutationLeaseId != reader.LeaseId || state.RemovalInProgress || current is null ||
                current.FenceToken != reader.FenceToken || current.ThreadId != reader.ThreadId ||
                current.OwnerEpoch != reader.OwnerEpoch)
                throw Failure(WorktreeLeaseFailure.Conflict, reader.LeaseId, reader.WorktreePath);
            var now = _time.GetUtcNow();
            var writer = current with
            {
                LeaseId = LeaseId.New().Value, Mode = LeaseMode.Write, FenceToken = state.LastFenceToken + 1,
                AcquiredAt = now, ExpiresAt = now + current.Ttl
            };
            if (await CommitAsync(state with { MutationLeaseId = null }, writer.FenceToken, [writer], CancellationToken.None))
                return writer;
        }
    }

    private async Task UnpinAsync(WorktreeMutationLease lease)
    {
        while (true)
        {
            var state = await _store.GetAsync(lease.WorktreePath, CancellationToken.None);
            if (state.MutationLeaseId != lease.LeaseId ||
                await CommitAsync(state with { MutationLeaseId = null }, state.LastFenceToken, state.Leases, CancellationToken.None))
                return;
        }
    }

    /// <summary>
    /// Re-establishes a holder's grants after a lapsed TTL, a restart or an interrupted cleanup. A grant still
    /// recorded on its path is renewed in place. A grant reclaimed after it expired is restored only while no later
    /// grant or removal has been recorded on its path. Grants restored before a failure stay held.
    /// </summary>
    /// <exception cref="WorktreeLeaseException">
    /// <see cref="WorktreeLeaseFailure.Conflict"/> while another holder or a reservation blocks a path, or
    /// <see cref="WorktreeLeaseFailure.NotFound"/> or <see cref="WorktreeLeaseFailure.StaleOwnerEpoch"/> once a
    /// grant was superseded.
    /// </exception>
    public async Task<WorktreeLeaseGroup> RestoreAsync(IEnumerable<WorktreeMutationLease> grants,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(grants);
        var ordered = grants.Select(g => g with { WorktreePath = WorktreePath.Canonicalize(g.WorktreePath) })
            .OrderBy(g => g.WorktreePath, StringComparer.Ordinal).ToArray();
        if (ordered.Length == 0)
            throw new ArgumentException("At least one grant is required.", nameof(grants));
        for (var i = 1; i < ordered.Length; i++)
            if (ordered[i].WorktreePath == ordered[i - 1].WorktreePath)
                throw new ArgumentException($"Duplicate grant for '{ordered[i].WorktreePath}'.", nameof(grants));

        var restored = new List<WorktreeMutationLease>(ordered.Length);
        foreach (var grant in ordered)
        {
            while (true)
            {
                var state = await _store.GetAsync(grant.WorktreePath, cancellationToken);
                var now = _time.GetUtcNow();
                if (CheckRestorable(state, grant, now) is { } failure)
                    throw Failure(failure, grant.LeaseId, grant.WorktreePath);
                var current = state.Leases.FirstOrDefault(l => l.LeaseId == grant.LeaseId) ?? grant;
                var renewed = current with { ExpiresAt = now + current.Ttl };
                var leases = state.Leases.Where(l => l.LeaseId != grant.LeaseId && !l.IsExpiredAt(now)).Append(renewed);
                if (!await CommitAsync(state, state.LastFenceToken, leases, cancellationToken))
                    continue;
                restored.Add(renewed);
                break;
            }
        }
        return new WorktreeLeaseGroup(this, restored);
    }

    /// <summary>
    /// Null while <paramref name="grant"/> is held or <see cref="RestoreAsync"/> can restore it.
    /// <see cref="WorktreeLeaseFailure.Conflict"/> while another holder or a reservation blocks it, and
    /// <see cref="WorktreeLeaseFailure.NotFound"/> or <see cref="WorktreeLeaseFailure.StaleOwnerEpoch"/> once a later
    /// grant or removal on its path superseded it.
    /// </summary>
    public async Task<WorktreeLeaseFailure?> CheckOwnershipAsync(WorktreeMutationLease grant,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(grant);
        var path = WorktreePath.Canonicalize(grant.WorktreePath);
        var state = await _store.GetAsync(path, cancellationToken);
        return CheckRestorable(state, grant with { WorktreePath = path }, _time.GetUtcNow());
    }

    /// <summary>The lease recorded under <paramref name="leaseId"/>, including one that expired but was not yet reclaimed.</summary>
    public async Task<WorktreeMutationLease?> FindLeaseAsync(string worktreePath, string leaseId,
        CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(leaseId);
        var state = await _store.GetAsync(WorktreePath.Canonicalize(worktreePath), cancellationToken);
        return state.Leases.FirstOrDefault(l => l.LeaseId == leaseId);
    }

    private static WorktreeLeaseFailure? CheckRestorable(WorktreeLeaseState state, WorktreeMutationLease grant,
        DateTimeOffset now)
    {
        if (state.HighestEpochs.GetValueOrDefault(grant.ThreadId) > grant.OwnerEpoch)
            return WorktreeLeaseFailure.StaleOwnerEpoch;
        // Every grant and removal advances the path's fence token. Without a later fence, a reclaimed grant
        // had no successor. With one, it cannot be told apart from a takeover that has since left.
        var current = state.Leases.FirstOrDefault(l => l.LeaseId == grant.LeaseId);
        if (current is null
                ? state.LastFenceToken != grant.FenceToken
                : current.FenceToken != grant.FenceToken || current.ThreadId != grant.ThreadId ||
                  current.OwnerEpoch != grant.OwnerEpoch || current.Mode != grant.Mode)
            return WorktreeLeaseFailure.NotFound;
        if (state.Reserved || state.Leases.Any(l => l.LeaseId != grant.LeaseId && !l.IsExpiredAt(now) &&
            (grant.Mode == LeaseMode.Write || l.Mode == LeaseMode.Write)))
            return WorktreeLeaseFailure.Conflict;
        return null;
    }

    private async Task<WorktreeLeaseGroup> ExchangeAsync(WorktreeLeaseGroup originals,
        IReadOnlyDictionary<string, LeaseId> folderLeaseIds, LeaseMode required, LeaseMode mode,
        Func<IReadOnlyList<WorktreeMutationLease>, Action, Task>? confirmOwnership, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(originals);
        ArgumentNullException.ThrowIfNull(folderLeaseIds);
        if (mode is not (LeaseMode.Read or LeaseMode.Write))
            throw new ArgumentOutOfRangeException(nameof(mode));

        var granted = new List<WorktreeMutationLease>(originals.Leases.Count);
        try
        {
            foreach (var original in originals.Leases)
            {
                var path = original.WorktreePath;
                var id = folderLeaseIds[path].Value;
                if (string.IsNullOrEmpty(id) || id == original.LeaseId)
                    throw new ArgumentException("A new folder lease ID is required.", nameof(folderLeaseIds));
                while (true)
                {
                    var state = await _store.GetAsync(path, cancellationToken);
                    var now = _time.GetUtcNow();
                    if (state.Reserved || state.Leases.Any(l => l.LeaseId != original.LeaseId && !l.IsExpiredAt(now)))
                        throw Failure(WorktreeLeaseFailure.Conflict, original.LeaseId, path);
                    var grant = RequireGrant(state, original, required, now);
                    var next = grant with
                    {
                        LeaseId = id, Mode = mode, FenceToken = state.LastFenceToken + 1,
                        AcquiredAt = now, ExpiresAt = now + grant.Ttl
                    };
                    if (!await CommitAsync(state, next.FenceToken, [next], cancellationToken))
                        continue;
                    granted.Add(next);
                    break;
                }
            }
            await ConfirmGrantsAsync(granted, mode, confirmOwnership, cancellationToken);
            return new WorktreeLeaseGroup(this, granted);
        }
        catch
        {
            // A failed release on one path must not strand the other grants.
            for (var i = granted.Count - 1; i >= 0; i--)
            {
                try { await ReleaseAsync(granted[i], CancellationToken.None); }
                catch (Exception) { /* Best effort. Preserve the handoff failure. */ }
            }
            throw;
        }
    }

    private async Task ConfirmGrantsAsync(List<WorktreeMutationLease> granted, LeaseMode mode,
        Func<IReadOnlyList<WorktreeMutationLease>, Action, Task>? confirmOwnership, CancellationToken token)
    {
        // Pin each validated snapshot by CAS in acquisition order. No other manager
        // can renew, revoke or reclaim an earlier grant while we check later paths.
        var pinned = new List<WorktreeLeaseState>(granted.Count);
        try
        {
            foreach (var lease in granted)
                pinned.Add(await PinAsync(lease, mode, exclusive: false, token));

            void Validate()
            {
                var now = _time.GetUtcNow();
                for (var i = 0; i < granted.Count; i++)
                    RequireGrant(pinned[i], granted[i], mode, now);
            }

            Validate();
            if (confirmOwnership is not null)
                await confirmOwnership(granted.AsReadOnly(), Validate);
        }
        finally
        {
            await Task.WhenAll(pinned.Select(state => ClearReservationAsync(state.WorktreePath, removed: false)));
        }
    }

    // Readers can join or leave a shared path between our read and the pin. That is no conflict
    // while the grant still holds, so retry a bounded number of times before giving up.
    private const int PinAttempts = 16;

    private async Task<WorktreeLeaseState> PinAsync(WorktreeMutationLease lease, LeaseMode mode, bool exclusive,
        CancellationToken token)
    {
        for (var attempt = 1; ; attempt++)
        {
            var state = await _store.GetAsync(lease.WorktreePath, token);
            var now = _time.GetUtcNow();
            RequireGrant(state, lease, mode, now);
            if (state.Reserved || (exclusive && state.Leases.Any(l => l.LeaseId != lease.LeaseId && !l.IsExpiredAt(now))))
                throw Failure(WorktreeLeaseFailure.Conflict, lease.LeaseId, lease.WorktreePath);
            if (await CommitAsync(state with { MutationLeaseId = lease.LeaseId }, state.LastFenceToken, state.Leases, token))
                return state;
            if (attempt == PinAttempts)
                throw Failure(WorktreeLeaseFailure.Conflict, lease.LeaseId, lease.WorktreePath);
        }
    }

    /// <summary>Extends a live lease. The caller must present the owner epoch the lease was granted under.</summary>
    public async Task<WorktreeMutationLease> RenewAsync(WorktreeMutationLease lease, long ownerEpoch,
        TimeSpan? ttl = null, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(lease);
        if (ttl is { } value)
            ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(value, TimeSpan.Zero, nameof(ttl));
        var path = WorktreePath.Canonicalize(lease.WorktreePath);
        while (true)
        {
            var state = await _store.GetAsync(path, cancellationToken);
            var now = _time.GetUtcNow();
            if (state.Reserved)
                throw Failure(WorktreeLeaseFailure.Conflict, lease.LeaseId, path);
            var current = Find(state, lease.LeaseId, ownerEpoch, now, lease.ThreadId, out var failure);
            if (current == null)
                throw Failure(failure!.Value, lease.LeaseId, path);

            var length = ttl ?? current.Ttl;
            var renewed = current with { ExpiresAt = now + length, Ttl = length };
            var leases = state.Leases.Where(l => !l.IsExpiredAt(now) && l.LeaseId != current.LeaseId).Append(renewed);
            if (await CommitAsync(state, state.LastFenceToken, leases, cancellationToken))
                return renewed;
        }
    }

    /// <summary>Releases a lease. Returns false if it was already released, revoked or reclaimed.</summary>
    /// <exception cref="WorktreeLeaseException">The owner epoch does not match the lease.</exception>
    public Task<bool> ReleaseAsync(string leaseId, string worktreePath, long ownerEpoch,
        CancellationToken cancellationToken = default) =>
        ReleaseCoreAsync(leaseId, worktreePath, ownerEpoch, null, cancellationToken);

    private async Task<bool> ReleaseCoreAsync(string leaseId, string worktreePath, long ownerEpoch,
        long? expectedFence, CancellationToken cancellationToken)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(leaseId);
        var path = WorktreePath.Canonicalize(worktreePath);
        while (true)
        {
            var state = await _store.GetAsync(path, cancellationToken);
            var current = state.Leases.FirstOrDefault(l => l.LeaseId == leaseId);
            if (current == null || (expectedFence is not null && current.FenceToken != expectedFence))
                return false;
            if (current.OwnerEpoch != ownerEpoch)
                throw Failure(WorktreeLeaseFailure.StaleOwnerEpoch, leaseId, path);
            if (state.Reserved)
                throw Failure(WorktreeLeaseFailure.Conflict, leaseId, path);
            var now = _time.GetUtcNow();
            var leases = state.Leases.Where(l => l.LeaseId != leaseId && !l.IsExpiredAt(now));
            if (await CommitAsync(state, state.LastFenceToken, leases, cancellationToken))
                return true;
        }
    }

    public Task<bool> ReleaseAsync(WorktreeMutationLease lease, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(lease);
        return ReleaseCoreAsync(lease.LeaseId, lease.WorktreePath, lease.OwnerEpoch, lease.FenceToken, cancellationToken);
    }

    /// <summary>The fencing check: true while the lease is live on this worktree under this owner epoch.</summary>
    public async Task<bool> ValidateLeaseAsync(string leaseId, long ownerEpoch, string worktreePath,
        CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(leaseId);
        var path = WorktreePath.Canonicalize(worktreePath);
        var state = await _store.GetAsync(path, cancellationToken);
        return Find(state, leaseId, ownerEpoch, _time.GetUtcNow(), null, out _) != null;
    }

    /// <summary>Throws unless <paramref name="lease"/> is live on <paramref name="worktreePath"/> with at least <paramref name="required"/> access.</summary>
    public async Task<WorktreeMutationLease> RequireValidLeaseAsync(WorktreeMutationLease lease, string worktreePath,
        LeaseMode required = LeaseMode.Write, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(lease);
        var path = WorktreePath.Canonicalize(worktreePath);
        if (WorktreePath.Canonicalize(lease.WorktreePath) != path)
            throw Failure(WorktreeLeaseFailure.PathMismatch, lease.LeaseId, path);
        var state = await _store.GetAsync(path, cancellationToken);
        return RequireGrant(state, lease, required, _time.GetUtcNow());
    }

    private static WorktreeMutationLease RequireGrant(WorktreeLeaseState state, WorktreeMutationLease lease,
        LeaseMode required, DateTimeOffset now)
    {
        var path = state.WorktreePath;
        var current = Find(state, lease.LeaseId, lease.OwnerEpoch, now, lease.ThreadId, out var failure);
        if (current == null)
            throw Failure(failure!.Value, lease.LeaseId, path);
        if (current.FenceToken != lease.FenceToken || current.ThreadId != lease.ThreadId)
            throw Failure(WorktreeLeaseFailure.Conflict, lease.LeaseId, path);
        if (required == LeaseMode.Write && current.Mode != LeaseMode.Write)
            throw Failure(WorktreeLeaseFailure.WrongMode, lease.LeaseId, path);
        return current;
    }

    internal Task WithRemovalLeaseAsync(string path, WorktreeMutationLease? holder, Func<Task> remove,
        CancellationToken token) => WithReservationAsync(path, holder, remove, removal: true, token);

    internal Task WithMutationLeaseAsync(string path, WorktreeMutationLease holder, Func<Task> mutate,
        CancellationToken token) => WithReservationAsync(path, holder, mutate, removal: false, token);

    // Check the grant and reserve the path in one CAS. Neither TTL nor takeover can
    // interrupt a sequence of destructive Git commands, even through a second manager.
    private async Task WithReservationAsync(string path, WorktreeMutationLease? holder, Func<Task> mutate, bool removal,
        CancellationToken token)
    {
        if (holder != null && WorktreePath.Canonicalize(holder.WorktreePath) != path)
            throw Failure(WorktreeLeaseFailure.PathMismatch, holder.LeaseId, path);
        while (true)
        {
            var state = await _store.GetAsync(path, token);
            var now = _time.GetUtcNow();
            if (state.Reserved || state.Leases.Any(l => !l.IsExpiredAt(now) && l.LeaseId != holder?.LeaseId))
                throw Failure(WorktreeLeaseFailure.Conflict, holder?.LeaseId ?? "(remove)", path);
            if (holder != null)
                RequireGrant(state, holder, LeaseMode.Write, now);
            var reserved = removal ? state with { RemovalInProgress = true } : state with { MutationLeaseId = holder!.LeaseId };
            if (await CommitAsync(reserved, removal ? state.LastFenceToken + 1 : state.LastFenceToken, state.Leases, token))
                break;
        }

        var removed = false;
        try
        {
            await mutate();
            removed = removal;
        }
        finally
        {
            await ClearReservationAsync(path, removed);
        }
    }

    private async Task ClearReservationAsync(string path, bool removed)
    {
        while (true)
        {
            var state = await _store.GetAsync(path, CancellationToken.None);
            if (await CommitAsync(state with { RemovalInProgress = false, MutationLeaseId = null }, state.LastFenceToken,
                removed ? [] : state.Leases, CancellationToken.None)) break;
        }
    }

    /// <summary>Live leases on a worktree.</summary>
    public async Task<IReadOnlyList<WorktreeMutationLease>> GetActiveLeasesAsync(string worktreePath,
        CancellationToken cancellationToken = default)
    {
        var path = WorktreePath.Canonicalize(worktreePath);
        var state = await _store.GetAsync(path, cancellationToken);
        var now = _time.GetUtcNow();
        return state.Leases.Where(l => !l.IsExpiredAt(now)).ToArray();
    }

    /// <summary>Removes expired leases from the store and returns them.</summary>
    public async Task<IReadOnlyList<WorktreeMutationLease>> ReclaimExpiredAsync(string worktreePath,
        CancellationToken cancellationToken = default)
    {
        var path = WorktreePath.Canonicalize(worktreePath);
        while (true)
        {
            var state = await _store.GetAsync(path, cancellationToken);
            var now = _time.GetUtcNow();
            var expired = state.Leases.Where(l => l.IsExpiredAt(now)).ToArray();
            if (state.Reserved || expired.Length == 0)
                return [];
            if (await CommitAsync(state, state.LastFenceToken, state.Leases.Except(expired), cancellationToken))
                return expired;
        }
    }

    private async Task<WorktreeMutationLease> WaitForAsync(WorktreeLeaseRequest request, CancellationToken token)
    {
        while (true)
        {
            // Take the signal before reading so a release between the read and the wait is not missed.
            var signal = _signals.GetOrAdd(request.WorktreePath,
                _ => new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)).Task;
            var (lease, retryAt) = await AttemptAsync(request, token);
            if (lease != null)
                return lease;

            var delay = _pollInterval;
            if (retryAt is { } at && at - _time.GetUtcNow() is var untilExpiry && untilExpiry < delay)
                delay = untilExpiry > TimeSpan.Zero ? untilExpiry : TimeSpan.FromMilliseconds(1);
            using var wake = CancellationTokenSource.CreateLinkedTokenSource(token);
            var timer = Task.Delay(delay, _time, wake.Token);
            await Task.WhenAny(signal, timer);
            await wake.CancelAsync();
            token.ThrowIfCancellationRequested();
        }
    }

    private async Task<(WorktreeMutationLease? Lease, DateTimeOffset? RetryAt)> AttemptAsync(
        WorktreeLeaseRequest request, CancellationToken token)
    {
        while (true)
        {
            var state = await _store.GetAsync(request.WorktreePath, token);
            var now = _time.GetUtcNow();
            // Expired leases are reclaimed by whoever commits next.
            var live = state.Leases.Where(l => !l.IsExpiredAt(now)).ToList();
            if (state.HighestEpochs.GetValueOrDefault(request.ThreadId) > request.OwnerEpoch)
                throw Failure(WorktreeLeaseFailure.StaleOwnerEpoch, "(new)", request.WorktreePath);
            if (state.Reserved) return (null, null);
            // A newer owner epoch for the same thread revokes grants made under the older one.
            live.RemoveAll(l => l.ThreadId == request.ThreadId && l.OwnerEpoch < request.OwnerEpoch);
            if (request.TakeOver)
                live.Clear();

            var blockers = live.Where(l => request.Mode == LeaseMode.Write || l.Mode == LeaseMode.Write).ToArray();
            if (blockers.Length > 0)
                return (null, blockers.Min(l => l.ExpiresAt));

            var fence = state.LastFenceToken + 1;
            var lease = new WorktreeMutationLease(Guid.CreateVersion7().ToString("N"), request.WorktreePath,
                request.Mode, request.ThreadId, request.RunId, request.OwnerEpoch, fence, now, now + request.Ttl,
                request.Ttl, request.Reason);
            live.Add(lease);
            var epochs = state.HighestEpochs.SetItem(request.ThreadId, request.OwnerEpoch);
            if (await CommitAsync(state with { HighestEpochs = epochs }, fence, live, token))
                return (lease, null);
        }
    }

    private async Task<bool> CommitAsync(WorktreeLeaseState state, long fence,
        IEnumerable<WorktreeMutationLease> leases, CancellationToken token)
    {
        var next = state with { Version = state.Version + 1, LastFenceToken = fence, Leases = [.. leases] };
        if (!await _store.TryCommitAsync(next, token))
            return false;
        if (_signals.TryRemove(state.WorktreePath, out var signal))
            signal.TrySetResult();
        return true;
    }

    private static WorktreeMutationLease? Find(WorktreeLeaseState state, string leaseId, long ownerEpoch,
        DateTimeOffset now, ThreadId? threadId, out WorktreeLeaseFailure? failure)
    {
        var current = state.Leases.FirstOrDefault(l => l.LeaseId == leaseId);
        failure = current switch
        {
            _ when state.RemovalInProgress => WorktreeLeaseFailure.Conflict,
            null when threadId is { } thread && state.HighestEpochs.GetValueOrDefault(thread) > ownerEpoch
                => WorktreeLeaseFailure.StaleOwnerEpoch,
            null => WorktreeLeaseFailure.NotFound,
            _ when current.OwnerEpoch != ownerEpoch => WorktreeLeaseFailure.StaleOwnerEpoch,
            _ when current.IsExpiredAt(now) => WorktreeLeaseFailure.Expired,
            _ => null
        };
        return failure == null ? current : null;
    }

    private async Task<T> WithTimeoutAsync<T>(TimeSpan? waitTimeout, CancellationToken cancellationToken,
        Func<CancellationToken, Task<T>> action)
    {
        if (waitTimeout is not { } timeout)
            return await action(cancellationToken);
        ArgumentOutOfRangeException.ThrowIfLessThan(timeout, TimeSpan.Zero, nameof(waitTimeout));
        using var deadline = new CancellationTokenSource(timeout, _time);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, deadline.Token);
        try
        {
            return await action(linked.Token);
        }
        catch (OperationCanceledException) when (deadline.IsCancellationRequested && !cancellationToken.IsCancellationRequested)
        {
            throw new TimeoutException($"Timed out after {timeout} waiting for a worktree lease.");
        }
    }

    private static WorktreeLeaseRequest Normalize(WorktreeLeaseRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);
        ArgumentOutOfRangeException.ThrowIfNegative(request.OwnerEpoch, nameof(request));
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(request.Ttl, TimeSpan.Zero, nameof(request));
        ArgumentException.ThrowIfNullOrWhiteSpace(request.Reason, nameof(request));
        if (request.Mode is not (LeaseMode.Read or LeaseMode.Write))
            throw new ArgumentOutOfRangeException(nameof(request), "Unknown lease mode.");
        return request with { WorktreePath = WorktreePath.Canonicalize(request.WorktreePath), Reason = request.Reason.Trim() };
    }

    private static WorktreeLeaseException Failure(WorktreeLeaseFailure failure, string leaseId, string path) =>
        new(failure, failure switch
        {
            WorktreeLeaseFailure.StaleOwnerEpoch => $"Lease {leaseId} on '{path}' was presented with a stale owner epoch.",
            WorktreeLeaseFailure.Expired => $"Lease {leaseId} on '{path}' has expired.",
            WorktreeLeaseFailure.NotFound => $"Lease {leaseId} is not held on '{path}'.",
            WorktreeLeaseFailure.WrongMode => $"Lease {leaseId} on '{path}' does not allow mutation.",
            WorktreeLeaseFailure.PathMismatch => $"Lease {leaseId} is for a different worktree than '{path}'.",
            _ => $"Lease {leaseId} on '{path}' conflicts with another holder."
        });
}
