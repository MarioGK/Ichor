using System.Collections.Immutable;
using Noe.Primitives;

namespace Noe.Git.Worktrees;

public enum LeaseMode
{
    /// <summary>Observer access. Several readers may share a worktree while no writer holds it.</summary>
    Read,
    /// <summary>Exclusive mutation access.</summary>
    Write
}

public sealed record WorktreeLeaseRequest(string WorktreePath, ThreadId ThreadId, long OwnerEpoch, string Reason)
{
    public LeaseMode Mode { get; init; } = LeaseMode.Write;
    public RunId? RunId { get; init; }
    public TimeSpan Ttl { get; init; } = TimeSpan.FromMinutes(5);

    /// <summary>Revokes every current holder (for example a human taking over from a bot).</summary>
    public bool TakeOver { get; init; }
}

/// <summary>
/// A granted lease. <see cref="OwnerEpoch"/> is the thread ownership epoch the holder presented;
/// <see cref="FenceToken"/> increases with every grant on the worktree, so writes carrying an older
/// token can be rejected after a takeover.
/// </summary>
public sealed record WorktreeMutationLease(
    string LeaseId,
    string WorktreePath,
    LeaseMode Mode,
    ThreadId ThreadId,
    RunId? RunId,
    long OwnerEpoch,
    long FenceToken,
    DateTimeOffset AcquiredAt,
    DateTimeOffset ExpiresAt,
    TimeSpan Ttl,
    string Reason)
{
    public bool IsExpiredAt(DateTimeOffset now) => now >= ExpiresAt;
}

/// <summary>All leases of one worktree. <see cref="Version"/> is the compare-and-swap token for stores.</summary>
public sealed record WorktreeLeaseState(
    string WorktreePath,
    long Version,
    long LastFenceToken,
    ImmutableArray<WorktreeMutationLease> Leases)
{
    // These fences belong to the path, independently of expiring grants.
    public ImmutableDictionary<ThreadId, long> HighestEpochs { get; init; } = ImmutableDictionary<ThreadId, long>.Empty;
    public bool RemovalInProgress { get; init; }
    public string? MutationLeaseId { get; init; }
    internal bool Reserved => RemovalInProgress || MutationLeaseId != null;

    public static WorktreeLeaseState Empty(string worktreePath) => new(worktreePath, 0, 0, []);
}

/// <summary>
/// Persistence for worktree leases. <see cref="TryCommitAsync"/> must be atomic: it succeeds only when the
/// stored version equals <c>next.Version - 1</c> (an absent row has version 0). A SQLite store maps this to
/// <c>UPDATE worktree_leases ... WHERE version = @expected</c>.
/// </summary>
public interface IMutationLeaseStore
{
    ValueTask<WorktreeLeaseState> GetAsync(string worktreePath, CancellationToken cancellationToken = default);
    ValueTask<bool> TryCommitAsync(WorktreeLeaseState next, CancellationToken cancellationToken = default);
}

public sealed class InMemoryMutationLeaseStore : IMutationLeaseStore
{
    private readonly Lock _gate = new();
    // Rows are kept after release so fence tokens never go backwards.
    private readonly Dictionary<string, WorktreeLeaseState> _states = new(StringComparer.Ordinal);

    public ValueTask<WorktreeLeaseState> GetAsync(string worktreePath, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        lock (_gate)
            return ValueTask.FromResult(_states.TryGetValue(worktreePath, out var state)
                ? state : WorktreeLeaseState.Empty(worktreePath));
    }

    public ValueTask<bool> TryCommitAsync(WorktreeLeaseState next, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(next);
        cancellationToken.ThrowIfCancellationRequested();
        lock (_gate)
        {
            var current = _states.TryGetValue(next.WorktreePath, out var state) ? state.Version : 0;
            if (current != next.Version - 1)
                return ValueTask.FromResult(false);
            _states[next.WorktreePath] = next;
            return ValueTask.FromResult(true);
        }
    }
}

public enum WorktreeLeaseFailure
{
    Conflict,
    NotFound,
    Expired,
    StaleOwnerEpoch,
    WrongMode,
    PathMismatch
}

public sealed class WorktreeLeaseException(WorktreeLeaseFailure failure, string message)
    : InvalidOperationException(message)
{
    public WorktreeLeaseFailure Failure { get; } = failure;
}

/// <summary>Leases acquired together. Disposing releases them in reverse acquisition order.</summary>
public sealed class WorktreeLeaseGroup : IAsyncDisposable
{
    private readonly WorktreeMutationLeaseManager _manager;
    private int _released;

    internal WorktreeLeaseGroup(WorktreeMutationLeaseManager manager, IReadOnlyList<WorktreeMutationLease> leases)
    {
        _manager = manager;
        Leases = leases;
    }

    /// <summary>The leases in acquisition order, which is ordinal order of their canonical paths.</summary>
    public IReadOnlyList<WorktreeMutationLease> Leases { get; }

    public WorktreeMutationLease For(string worktreePath)
    {
        var path = WorktreePath.Canonicalize(worktreePath);
        return Leases.Single(lease => lease.WorktreePath == path);
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _released, 1) != 0)
            return;
        for (var i = Leases.Count - 1; i >= 0; i--)
            await _manager.ReleaseAsync(Leases[i].LeaseId, Leases[i].WorktreePath, Leases[i].OwnerEpoch,
                CancellationToken.None);
    }
}
