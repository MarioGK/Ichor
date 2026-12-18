using Noe.Git.Evidence;
using Noe.Primitives;

namespace Noe.Git.Worktrees;

/// <summary>An immutable checkpoint commit under <c>refs/noe/checkpoints/&lt;thread&gt;/&lt;seq&gt;</c>.</summary>
/// <param name="RepositoryKey">The canonical shared Git directory the ref lives in.</param>
/// <param name="Gaps">Paths left out of the checkpoint, which a rollback cannot restore.</param>
public sealed record GitCheckpoint(
    string RepositoryKey,
    string RefName,
    string CommitSha,
    string TreeSha,
    ThreadId ThreadId,
    long Sequence,
    RunId? RunId,
    string Reason,
    DateTimeOffset CreatedAt,
    string? HeadSha,
    string? PreviousCheckpointSha,
    IReadOnlyList<CheckpointGap> Gaps);

public sealed record CheckpointRequest(string WorktreePath, ThreadId ThreadId, string Reason)
{
    public RunId? RunId { get; init; }

    /// <summary>Also parent the commit on the thread's latest checkpoint, after <c>HEAD</c>.</summary>
    public bool ParentOnPreviousCheckpoint { get; init; } = true;
}

public sealed record CheckpointRollbackRequest(string WorktreePath, GitCheckpoint Checkpoint, WorktreeMutationLease Lease)
{
    /// <summary>Capture the current state first, so the rollback can itself be undone.</summary>
    public bool CreateSafetyCheckpoint { get; init; } = true;

    /// <summary>Worktree-relative paths (files or directories) that the rollback must not delete.</summary>
    public IReadOnlyList<string> PreservePaths { get; init; } = [];

    public RunId? RunId { get; init; }
}

/// <param name="TreeMatches">True when the worktree (less gaps and preserved paths) now equals the checkpoint tree.</param>
/// <param name="NotRestorable">The checkpoint's gaps: content it never held.</param>
public sealed record CheckpointRollbackResult(
    GitCheckpoint RestoredTo,
    GitCheckpoint? SafetyCheckpoint,
    string ResultTreeSha,
    bool TreeMatches,
    IReadOnlyList<CheckpointGap> NotRestorable);

/// <summary>
/// An index of checkpoints kept alongside the Git refs, which stay authoritative. A SQLite store fills the
/// <c>checkpoints</c> and <c>checkpoint_gaps</c> tables from these calls.
/// </summary>
public interface ICheckpointStore
{
    ValueTask RecordAsync(GitCheckpoint checkpoint, CancellationToken cancellationToken = default);
    ValueTask RemoveAsync(string repositoryKey, string refName, CancellationToken cancellationToken = default);
    ValueTask<IReadOnlyList<GitCheckpoint>> ListAsync(string repositoryKey, ThreadId threadId,
        CancellationToken cancellationToken = default);
}

public sealed class InMemoryCheckpointStore : ICheckpointStore
{
    private readonly Lock _gate = new();
    private readonly Dictionary<(string Repository, string Ref), GitCheckpoint> _checkpoints = [];

    public ValueTask RecordAsync(GitCheckpoint checkpoint, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(checkpoint);
        lock (_gate)
            _checkpoints[(checkpoint.RepositoryKey, checkpoint.RefName)] = checkpoint;
        return ValueTask.CompletedTask;
    }

    public ValueTask RemoveAsync(string repositoryKey, string refName, CancellationToken cancellationToken = default)
    {
        lock (_gate)
            _checkpoints.Remove((repositoryKey, refName));
        return ValueTask.CompletedTask;
    }

    public ValueTask<IReadOnlyList<GitCheckpoint>> ListAsync(string repositoryKey, ThreadId threadId,
        CancellationToken cancellationToken = default)
    {
        lock (_gate)
            return ValueTask.FromResult<IReadOnlyList<GitCheckpoint>>(_checkpoints.Values
                .Where(c => c.RepositoryKey == repositoryKey && c.ThreadId == threadId)
                .OrderBy(c => c.Sequence).ToArray());
    }
}
