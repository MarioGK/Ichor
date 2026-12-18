using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Sandboxes.Snapshots;

/// <summary>
/// Persistence abstraction for <c>base_snapshots</c> and <c>snapshot_dependencies</c> (§10.8, S05).
/// </summary>
public interface IBaseSnapshotStore
{
    /// <summary>
    /// Returns the verified active <see cref="BaseSnapshotRecord"/> matching <paramref name="stampDigest"/>,
    /// or <c>null</c> if none exists or if matching records are unverified, superseded, deprecated, quarantined, or reaped.
    /// </summary>
    ValueTask<BaseSnapshotRecord?> FindActiveByStampAsync(Sha256Digest stampDigest, CancellationToken ct);

    /// <summary>
    /// Returns the verified active <see cref="BaseSnapshotRecord"/> matching <paramref name="poolName"/> and
    /// <paramref name="stampDigest"/>, or <c>null</c> if none exists (R-REVPN M16, H6).
    /// </summary>
    ValueTask<BaseSnapshotRecord?> FindActiveByStampAsync(string poolName, Sha256Digest stampDigest, CancellationToken ct);

    /// <summary>
    /// Returns a snapshot record by <see cref="SnapshotId"/> regardless of state, or <c>null</c> if unknown.
    /// </summary>
    ValueTask<BaseSnapshotRecord?> GetByIdAsync(SnapshotId snapshotId, CancellationToken ct);

    /// <summary>
    /// Lists tracked base snapshots optionally filtered by <paramref name="poolName"/>.
    /// </summary>
    ValueTask<IReadOnlyList<BaseSnapshotRecord>> ListAsync(string? poolName, bool includeReaped, CancellationToken ct);

    /// <summary>
    /// Saves or updates a snapshot record without altering other active snapshots in the pool.
    /// </summary>
    ValueTask SaveAsync(BaseSnapshotRecord record, CancellationToken ct);

    /// <summary>
    /// Atomically promotes <paramref name="activeRecord"/> to <see cref="BaseSnapshotState.Active"/>
    /// and transitions any previously active snapshot in the same pool to <see cref="BaseSnapshotState.Superseded"/>.
    /// </summary>
    ValueTask PromoteActiveAsync(BaseSnapshotRecord activeRecord, DateTimeOffset nowUtc, CancellationToken ct);

    /// <summary>
    /// Transitions a snapshot record's lifecycle state (e.g., <see cref="BaseSnapshotState.Quarantined"/>,
    /// <see cref="BaseSnapshotState.FailedHygiene"/>, <see cref="BaseSnapshotState.Deprecated"/>, or <see cref="BaseSnapshotState.Reaped"/>).
    /// </summary>
    ValueTask UpdateStateAsync(
        SnapshotId snapshotId,
        BaseSnapshotState newState,
        DateTimeOffset nowUtc,
        DateTimeOffset? retiredAtUtc = null,
        SnapshotHygieneReport? hygieneReport = null,
        CancellationToken ct = default);

    /// <summary>
    /// Conditionally records two-child hygiene verification results keyed on <paramref name="expectedState"/>
    /// without resurrecting a snapshot that was concurrently superseded, deprecated, quarantined, or reaped (R-REVPN M17).
    /// </summary>
    ValueTask<bool> RecordHygieneVerificationAsync(
        SnapshotId snapshotId,
        BaseSnapshotState expectedState,
        SnapshotHygieneReport hygieneReport,
        DateTimeOffset nowUtc,
        CancellationToken ct = default);

    /// <summary>
    /// Registers an active <c>snapshot_dependencies</c> link preventing orphan reaping of <paramref name="dependency"/>'s snapshot.
    /// </summary>
    ValueTask AddDependencyAsync(SnapshotDependency dependency, CancellationToken ct);

    /// <summary>
    /// Marks a previously registered dependency as released so the snapshot can become eligible for orphan reaping.
    /// </summary>
    ValueTask<bool> ReleaseDependencyAsync(
        SnapshotId snapshotId,
        string dependentKind,
        string dependentId,
        DateTimeOffset releasedAtUtc,
        CancellationToken ct);

    /// <summary>
    /// Lists all active (unreleased) dependencies referencing <paramref name="snapshotId"/>.
    /// </summary>
    ValueTask<IReadOnlyList<SnapshotDependency>> GetActiveDependenciesAsync(SnapshotId snapshotId, CancellationToken ct);
}
