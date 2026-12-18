using System.Collections.Concurrent;
using Noe.Abstractions.Agents;
using Noe.Contracts.Agents;
using Noe.Git.Worktrees;
using Noe.Primitives;
using ContractGap = Noe.Contracts.Agents.CheckpointGap;
using ContractGapKind = Noe.Contracts.Agents.CheckpointGapKind;
using GitGap = Noe.Git.Evidence.CheckpointGap;
using GitGapKind = Noe.Git.Evidence.CheckpointGapKind;

namespace Noe.Agents.Checkpoints;

/// <summary>Event emitted when a checkpoint is created or a rollback succeeds/is refused.</summary>
public sealed record CheckpointAuditEvent(
    string Kind,
    ThreadId ThreadId,
    string WorktreeId,
    int Ordinal,
    string? RefName,
    string? EffectKey,
    int? PreRollbackOrdinal,
    RollbackStatus? RollbackStatus,
    UserId? ActorUserId,
    string? Reason,
    DateTimeOffset OccurredAtUtc);

/// <summary>Options for <see cref="CheckpointRollbackService"/>.</summary>
public sealed class CheckpointRollbackOptions
{
    public const int DefaultMaxCachedThreads = 512;
    public const int DefaultMaxMetadataEntries = 2048;

    public TimeSpan RollbackLeaseTtl { get; set; } = TimeSpan.FromMinutes(2);
    public bool AllowUnregisteredAbsolutePaths { get; set; }
    public int MaxCachedThreads { get; set; } = DefaultMaxCachedThreads;
    public int MaxMetadataEntries { get; set; } = DefaultMaxMetadataEntries;
    public Action<CheckpointAuditEvent>? OnAuditEvent { get; set; }
    public Func<CheckpointAuditEvent, CancellationToken, ValueTask>? OnAuditEventAsync { get; set; }
}

/// <summary>
/// Checkpoint rollback and undo service (packet A05, plan §20.5).
/// Wraps D12's <see cref="GitCheckpointManager"/> and <see cref="WorktreeMutationLeaseManager"/> behind
/// <see cref="ICheckpointService"/>:
/// <list type="bullet">
///   <item>Creates immutable checkpoints under <c>refs/noe/checkpoints/...</c> without touching <c>HEAD</c> or the live index.</item>
///   <item>Refuses rollback while an active un-interrupted turn runs, another holder owns the mutation lease, owner epoch is stale, or non-restorable gaps are unacknowledged.</item>
///   <item>Captures a safety (pre-rollback) checkpoint <b>before</b> restoring target files so the rollback itself can be undone by rolling back to the safety checkpoint ordinal.</item>
///   <item>Preserves ignored files and checkpoint gaps via <see cref="GitCheckpointManager"/>.</item>
///   <item>Emits stream/audit events with the ledger effect key <c>rollback:{thread}:{ordinal}</c>.</item>
/// </list>
/// </summary>
public sealed class CheckpointRollbackService : ICheckpointService
{
    private readonly GitCheckpointManager _checkpoints;
    private readonly WorktreeMutationLeaseManager _leases;
    private readonly CheckpointRollbackOptions _options;
    private readonly TimeProvider _time;

    private readonly Lock _turnGate = new();
    private readonly Lock _evictionGate = new();
    private readonly ConcurrentDictionary<string, string> _worktreePaths = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<ThreadId, string> _threadWorktrees = new();
    private readonly ConcurrentDictionary<ThreadId, long> _threadEpochs = new();
    private readonly Dictionary<ThreadId, int> _activeTurns = new();
    private readonly ConcurrentDictionary<(ThreadId Thread, int Ordinal), CheckpointMeta> _metadata = new();
    private readonly LinkedList<ThreadId> _threadOrder = new();
    private readonly Dictionary<ThreadId, LinkedListNode<ThreadId>> _threadNodes = new();
    private readonly LinkedList<(ThreadId Thread, int Ordinal)> _metadataOrder = new();
    private readonly Dictionary<(ThreadId Thread, int Ordinal), LinkedListNode<(ThreadId Thread, int Ordinal)>> _metadataNodes = new();

    public CheckpointRollbackService(
        GitCheckpointManager checkpoints,
        WorktreeMutationLeaseManager leases,
        CheckpointRollbackOptions? options = null,
        TimeProvider? timeProvider = null)
    {
        ArgumentNullException.ThrowIfNull(checkpoints);
        ArgumentNullException.ThrowIfNull(leases);

        _checkpoints = checkpoints;
        _leases = leases;
        _options = options ?? new CheckpointRollbackOptions();
        _time = timeProvider ?? TimeProvider.System;
    }

    /// <summary>Registers a mapping from a logical <paramref name="worktreeId"/> to a canonical filesystem path.</summary>
    public void RegisterWorktreePath(string worktreeId, string worktreePath)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(worktreeId);
        ArgumentException.ThrowIfNullOrWhiteSpace(worktreePath);
        _worktreePaths[worktreeId] = WorktreePath.Canonicalize(worktreePath);
    }

    /// <summary>Removes a previously registered worktree mapping.</summary>
    public bool UnregisterWorktree(string worktreeId)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(worktreeId);
        return _worktreePaths.TryRemove(worktreeId, out _);
    }

    /// <summary>Removes cached state and metadata for <paramref name="threadId"/>.</summary>
    public void UnregisterThread(ThreadId threadId)
    {
        _threadWorktrees.TryRemove(threadId, out _);
        _threadEpochs.TryRemove(threadId, out _);
        lock (_turnGate)
        {
            _activeTurns.Remove(threadId);
        }

        lock (_evictionGate)
        {
            if (_threadNodes.Remove(threadId, out var threadNode))
                _threadOrder.Remove(threadNode);

            foreach (var key in _metadata.Keys)
            {
                if (key.Thread == threadId)
                {
                    _metadata.TryRemove(key, out _);
                    if (_metadataNodes.Remove(key, out var metaNode))
                        _metadataOrder.Remove(metaNode);
                }
            }
        }
    }

    /// <summary>Marks a turn as active for <paramref name="threadId"/> so rollback is refused until it ends.</summary>
    public void BeginTurn(ThreadId threadId)
    {
        lock (_turnGate)
        {
            _activeTurns.TryGetValue(threadId, out var count);
            _activeTurns[threadId] = count + 1;
        }
    }

    /// <summary>Marks an active turn as finished for <paramref name="threadId"/>.</summary>
    public void EndTurn(ThreadId threadId)
    {
        lock (_turnGate)
        {
            if (!_activeTurns.TryGetValue(threadId, out var count))
                return;

            if (count <= 1)
                _activeTurns.Remove(threadId);
            else
                _activeTurns[threadId] = count - 1;
        }
    }

    /// <summary>Checks whether <paramref name="threadId"/> currently has an active un-interrupted turn.</summary>
    public bool HasActiveTurn(ThreadId threadId)
    {
        lock (_turnGate)
        {
            return _activeTurns.TryGetValue(threadId, out var count) && count > 0;
        }
    }

    public async Task<NoeResult<CheckpointRecord>> CreateAsync(
        ThreadId threadId,
        string worktreeId,
        int ordinal,
        OwnerEpoch ownerEpoch,
        bool isPreRollback,
        CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(worktreeId))
            return NoeResult<CheckpointRecord>.Failure(NoeErrorCode.ValidationFailed, "WorktreeId is required.");

        if (ordinal < 0)
            return NoeResult<CheckpointRecord>.Failure(NoeErrorCode.ValidationFailed, "Ordinal cannot be negative.");

        if (!TryResolveWorktreePath(worktreeId, out var worktreePath))
            return NoeResult<CheckpointRecord>.Failure(NoeErrorCode.NotFound, $"Worktree '{worktreeId}' is not registered.");

        var reason = isPreRollback
            ? $"pre-rollback ordinal {ordinal}"
            : $"checkpoint ordinal {ordinal}";

        try
        {
            var created = await _checkpoints.CreateAsync(
                new CheckpointRequest(worktreePath, threadId, reason),
                ct).ConfigureAwait(false);

            RecordThreadState(threadId, worktreePath, ownerEpoch.Value);

            var effectiveOrdinal = checked((int)created.Sequence);
            RecordMetadata((threadId, effectiveOrdinal), new CheckpointMeta(ownerEpoch, isPreRollback, worktreeId));

            var record = ToRecord(created, ownerEpoch, isPreRollback);
            await EmitAuditAsync(
                new CheckpointAuditEvent(
                    Kind: isPreRollback ? "checkpoint.pre_rollback.created" : "checkpoint.created",
                    ThreadId: threadId,
                    WorktreeId: worktreeId,
                    Ordinal: record.Ordinal,
                    RefName: record.RefName,
                    EffectKey: null,
                    PreRollbackOrdinal: isPreRollback ? record.Ordinal : null,
                    RollbackStatus: null,
                    ActorUserId: null,
                    Reason: reason,
                    OccurredAtUtc: record.CreatedAtUtc),
                ct).ConfigureAwait(false);

            return NoeResult<CheckpointRecord>.Success(record);
        }
        catch (Exception ex) when (ex is ArgumentException or InvalidOperationException or IOException)
        {
            return NoeResult<CheckpointRecord>.Failure(NoeErrorCode.ValidationFailed, ex.Message);
        }
    }

    public async Task<IReadOnlyList<CheckpointRecord>> ListAsync(ThreadId threadId, CancellationToken ct)
    {
        if (!_threadWorktrees.TryGetValue(threadId, out var worktreePath))
            return [];

        var list = await _checkpoints.ListAsync(worktreePath, threadId, ct).ConfigureAwait(false);
        return list.Select(MapWithMeta).ToArray();
    }

    /// <summary>Lists checkpoints for a thread directly from a specific worktree path/ID.</summary>
    public async Task<IReadOnlyList<CheckpointRecord>> ListForWorktreeAsync(
        string worktreeId,
        ThreadId threadId,
        CancellationToken ct)
    {
        if (!TryResolveWorktreePath(worktreeId, out var worktreePath))
            return [];

        RecordThreadState(threadId, worktreePath, epochValue: null);
        var list = await _checkpoints.ListAsync(worktreePath, threadId, ct).ConfigureAwait(false);
        return list.Select(MapWithMeta).ToArray();
    }

    public async Task<CheckpointRecord?> GetAsync(ThreadId threadId, int ordinal, CancellationToken ct)
    {
        var list = await ListAsync(threadId, ct).ConfigureAwait(false);
        return list.FirstOrDefault(c => c.Ordinal == ordinal);
    }

    public async Task<NoeResult<RollbackOutcome>> RollbackAsync(RollbackRequest request, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);

        if (!TryResolveWorktreePath(request.WorktreeId, out var worktreePath))
        {
            return NoeResult<RollbackOutcome>.Failure(
                NoeErrorCode.NotFound,
                $"Worktree '{request.WorktreeId}' is not registered.");
        }

        // 1. Refuse if an active un-interrupted turn is running for this thread.
        if (HasActiveTurn(request.ThreadId))
        {
            var refused = new RollbackOutcome(
                RollbackStatus.RefusedActiveTurn,
                request.ThreadId,
                request.TargetOrdinal,
                PreRollbackCheckpoint: null,
                NonRestorableGaps: [],
                EffectKey: null,
                Reason: "Cannot roll back while a turn is active for this thread.");
            await EmitRollbackAuditAsync("checkpoint.rollback.refused", request, refused, ct).ConfigureAwait(false);
            return NoeResult<RollbackOutcome>.Success(refused);
        }

        // 2. Check owner epoch staleness.
        if (_threadEpochs.TryGetValue(request.ThreadId, out var knownEpoch) &&
            request.ExpectedOwnerEpoch.Value < knownEpoch)
        {
            var refused = new RollbackOutcome(
                RollbackStatus.RefusedStaleEpoch,
                request.ThreadId,
                request.TargetOrdinal,
                PreRollbackCheckpoint: null,
                NonRestorableGaps: [],
                EffectKey: null,
                Reason: $"Expected owner epoch {request.ExpectedOwnerEpoch.Value} is older than current epoch {knownEpoch}.");
            await EmitRollbackAuditAsync("checkpoint.rollback.refused", request, refused, ct).ConfigureAwait(false);
            return NoeResult<RollbackOutcome>.Success(refused);
        }

        // 3. Locate the target checkpoint.
        var gitCheckpoints = await _checkpoints.ListAsync(worktreePath, request.ThreadId, ct).ConfigureAwait(false);
        var target = gitCheckpoints.FirstOrDefault(c => c.Sequence == request.TargetOrdinal);
        if (target is null)
        {
            var refused = new RollbackOutcome(
                RollbackStatus.RefusedNotFound,
                request.ThreadId,
                request.TargetOrdinal,
                PreRollbackCheckpoint: null,
                NonRestorableGaps: [],
                EffectKey: null,
                Reason: $"Checkpoint ordinal {request.TargetOrdinal} was not found for thread '{request.ThreadId.Value}'.");
            await EmitRollbackAuditAsync("checkpoint.rollback.refused", request, refused, ct).ConfigureAwait(false);
            return NoeResult<RollbackOutcome>.Success(refused);
        }

        // 4. Refuse if non-restorable checkpoint gaps are unacknowledged.
        var contractGaps = target.Gaps.Select(MapGap).ToArray();
        if (contractGaps.Length > 0 && !request.AcknowledgeGaps)
        {
            var refused = new RollbackOutcome(
                RollbackStatus.RefusedGapsUnacknowledged,
                request.ThreadId,
                request.TargetOrdinal,
                PreRollbackCheckpoint: null,
                NonRestorableGaps: contractGaps,
                EffectKey: null,
                Reason: $"Checkpoint ordinal {request.TargetOrdinal} has {contractGaps.Length} non-restorable gap(s) that must be acknowledged.");
            await EmitRollbackAuditAsync("checkpoint.rollback.refused", request, refused, ct).ConfigureAwait(false);
            return NoeResult<RollbackOutcome>.Success(refused);
        }

        // 5. Verify/acquire exclusive write lease with matching OwnerEpoch and fence token.
        var activeLeases = await _leases.GetActiveLeasesAsync(worktreePath, ct).ConfigureAwait(false);
        WorktreeMutationLease? writeLease = null;
        var acquiredInternally = false;

        if (activeLeases.Count > 0)
        {
            var matching = activeLeases.FirstOrDefault(l =>
                l.Mode == LeaseMode.Write &&
                l.FenceToken == request.ExpectedFenceToken &&
                l.OwnerEpoch == request.ExpectedOwnerEpoch.Value &&
                l.ThreadId == request.ThreadId);

            if (matching is null)
            {
                var refused = new RollbackOutcome(
                    RollbackStatus.RefusedLeaseHeld,
                    request.ThreadId,
                    request.TargetOrdinal,
                    PreRollbackCheckpoint: null,
                    NonRestorableGaps: contractGaps,
                    EffectKey: null,
                    Reason: "Worktree mutation lease is held by another holder or fence token does not match.");
                await EmitRollbackAuditAsync("checkpoint.rollback.refused", request, refused, ct).ConfigureAwait(false);
                return NoeResult<RollbackOutcome>.Success(refused);
            }

            writeLease = matching;
        }
        else
        {
            try
            {
                writeLease = await _leases.TryAcquireAsync(
                    new WorktreeLeaseRequest(
                        WorktreePath: worktreePath,
                        ThreadId: request.ThreadId,
                        OwnerEpoch: request.ExpectedOwnerEpoch.Value,
                        Reason: $"rollback:{request.ThreadId.Value}:{request.TargetOrdinal}")
                    {
                        Mode = LeaseMode.Write,
                        Ttl = _options.RollbackLeaseTtl,
                    },
                    ct).ConfigureAwait(false);

                if (writeLease is null)
                {
                    var refused = new RollbackOutcome(
                        RollbackStatus.RefusedLeaseHeld,
                        request.ThreadId,
                        request.TargetOrdinal,
                        PreRollbackCheckpoint: null,
                        NonRestorableGaps: contractGaps,
                        EffectKey: null,
                        Reason: "Could not acquire exclusive worktree write lease for rollback.");
                    await EmitRollbackAuditAsync("checkpoint.rollback.refused", request, refused, ct).ConfigureAwait(false);
                    return NoeResult<RollbackOutcome>.Success(refused);
                }

                acquiredInternally = true;
            }
            catch (WorktreeLeaseException ex) when (ex.Failure == WorktreeLeaseFailure.StaleOwnerEpoch)
            {
                var refused = new RollbackOutcome(
                    RollbackStatus.RefusedStaleEpoch,
                    request.ThreadId,
                    request.TargetOrdinal,
                    PreRollbackCheckpoint: null,
                    NonRestorableGaps: contractGaps,
                    EffectKey: null,
                    Reason: ex.Message);
                await EmitRollbackAuditAsync("checkpoint.rollback.refused", request, refused, ct).ConfigureAwait(false);
                return NoeResult<RollbackOutcome>.Success(refused);
            }
        }

        try
        {
            // Re-check active turns AFTER acquiring/verifying the write lease to close the TOCTOU window.
            if (HasActiveTurn(request.ThreadId))
            {
                var refused = new RollbackOutcome(
                    RollbackStatus.RefusedActiveTurn,
                    request.ThreadId,
                    request.TargetOrdinal,
                    PreRollbackCheckpoint: null,
                    NonRestorableGaps: contractGaps,
                    EffectKey: null,
                    Reason: "Cannot roll back while a turn is active for this thread.");
                await EmitRollbackAuditAsync("checkpoint.rollback.refused", request, refused, ct).ConfigureAwait(false);
                return NoeResult<RollbackOutcome>.Success(refused);
            }

            // 6. Execute rollback with CreateSafetyCheckpoint = true so this rollback itself can be undone.
            var result = await _checkpoints.RollbackAsync(
                new CheckpointRollbackRequest(worktreePath, target, writeLease)
                {
                    CreateSafetyCheckpoint = true,
                },
                ct).ConfigureAwait(false);

            CheckpointRecord? safetyRecord = null;
            if (result.SafetyCheckpoint is { } safety)
            {
                var safetyOrdinal = checked((int)safety.Sequence);
                RecordMetadata(
                    (request.ThreadId, safetyOrdinal),
                    new CheckpointMeta(
                        request.ExpectedOwnerEpoch,
                        IsPreRollback: true,
                        request.WorktreeId));
                safetyRecord = ToRecord(safety, request.ExpectedOwnerEpoch, isPreRollback: true);
            }

            RecordThreadState(request.ThreadId, worktreePath, request.ExpectedOwnerEpoch.Value);

            if (!result.TreeMatches)
            {
                var reason = $"Rollback tree mismatch: expected {result.RestoredTo.TreeSha}, got {result.ResultTreeSha}. "
                    + $"Safety checkpoint: {safetyRecord?.RefName ?? "unavailable"}.";
                await EmitAuditAsync(new CheckpointAuditEvent(
                    "checkpoint.rollback.failed", request.ThreadId, request.WorktreeId, request.TargetOrdinal,
                    safetyRecord?.RefName, null, safetyRecord?.Ordinal, null, request.ActorUserId, reason,
                    _time.GetUtcNow()), ct).ConfigureAwait(false);
                return NoeResult<RollbackOutcome>.Failure(NoeErrorCode.Conflict, reason);
            }

            var effectKey = $"rollback:{request.ThreadId.Value}:{request.TargetOrdinal}";
            var outcome = new RollbackOutcome(
                Status: RollbackStatus.RolledBack,
                ThreadId: request.ThreadId,
                TargetOrdinal: request.TargetOrdinal,
                PreRollbackCheckpoint: safetyRecord,
                NonRestorableGaps: result.NotRestorable.Select(MapGap).ToArray(),
                EffectKey: effectKey,
                Reason: safetyRecord is not null
                    ? $"Rolled back to ordinal {request.TargetOrdinal}; safety checkpoint created at ordinal {safetyRecord.Ordinal}."
                    : $"Rolled back to ordinal {request.TargetOrdinal}.");

            await EmitRollbackAuditAsync("checkpoint.rollback.completed", request, outcome, ct).ConfigureAwait(false);
            return NoeResult<RollbackOutcome>.Success(outcome);
        }
        catch (WorktreeLeaseException ex)
        {
            var status = ex.Failure == WorktreeLeaseFailure.StaleOwnerEpoch
                ? RollbackStatus.RefusedStaleEpoch
                : RollbackStatus.RefusedLeaseHeld;
            var refused = new RollbackOutcome(
                status,
                request.ThreadId,
                request.TargetOrdinal,
                PreRollbackCheckpoint: null,
                NonRestorableGaps: contractGaps,
                EffectKey: null,
                Reason: ex.Message);
            await EmitRollbackAuditAsync("checkpoint.rollback.refused", request, refused, ct).ConfigureAwait(false);
            return NoeResult<RollbackOutcome>.Success(refused);
        }
        finally
        {
            if (acquiredInternally)
            {
                await _leases.ReleaseAsync(writeLease, CancellationToken.None).ConfigureAwait(false);
            }
        }
    }

    private void RecordThreadState(ThreadId threadId, string worktreePath, long? epochValue)
    {
        var isNew = _threadWorktrees.TryAdd(threadId, worktreePath);
        if (!isNew)
            _threadWorktrees[threadId] = worktreePath;

        if (epochValue is { } epoch)
            _threadEpochs.AddOrUpdate(threadId, epoch, (_, prev) => Math.Max(prev, epoch));

        var maxThreads = Math.Max(1, _options.MaxCachedThreads);
        lock (_evictionGate)
        {
            if (_threadNodes.TryGetValue(threadId, out var existingNode))
            {
                if (existingNode != _threadOrder.Last)
                {
                    _threadOrder.Remove(existingNode);
                    _threadOrder.AddLast(existingNode);
                }
            }
            else
            {
                _threadNodes[threadId] = _threadOrder.AddLast(threadId);
            }

            var node = _threadOrder.First;
            while (_threadWorktrees.Count > maxThreads && node is not null)
            {
                var next = node.Next;
                var candidate = node.Value;
                if (candidate != threadId && !HasActiveTurn(candidate))
                {
                    _threadOrder.Remove(node);
                    _threadNodes.Remove(candidate);
                    _threadWorktrees.TryRemove(candidate, out _);
                    _threadEpochs.TryRemove(candidate, out _);
                }

                node = next;
            }
        }
    }

    private void RecordMetadata((ThreadId Thread, int Ordinal) key, CheckpointMeta meta)
    {
        var isNew = _metadata.TryAdd(key, meta);
        if (!isNew)
            _metadata[key] = meta;

        var maxEntries = Math.Max(1, _options.MaxMetadataEntries);
        lock (_evictionGate)
        {
            if (_metadataNodes.TryGetValue(key, out var existingNode))
            {
                if (existingNode != _metadataOrder.Last)
                {
                    _metadataOrder.Remove(existingNode);
                    _metadataOrder.AddLast(existingNode);
                }
            }
            else
            {
                _metadataNodes[key] = _metadataOrder.AddLast(key);
            }

            var node = _metadataOrder.First;
            while (_metadata.Count > maxEntries && node is not null)
            {
                var next = node.Next;
                var oldest = node.Value;
                if (oldest != key)
                {
                    _metadataOrder.Remove(node);
                    _metadataNodes.Remove(oldest);
                    _metadata.TryRemove(oldest, out _);
                }

                node = next;
            }
        }
    }

    private bool TryResolveWorktreePath(string worktreeId, out string canonicalPath)
    {
        if (_worktreePaths.TryGetValue(worktreeId, out var mapped))
        {
            canonicalPath = mapped;
            return true;
        }

        if (_options.AllowUnregisteredAbsolutePaths && Path.IsPathFullyQualified(worktreeId))
        {
            canonicalPath = WorktreePath.Canonicalize(worktreeId);
            return true;
        }

        canonicalPath = "";
        return false;
    }

    private CheckpointRecord MapWithMeta(GitCheckpoint checkpoint)
    {
        var ordinal = checked((int)checkpoint.Sequence);
        if (_metadata.TryGetValue((checkpoint.ThreadId, ordinal), out var meta))
            return ToRecord(checkpoint, meta.OwnerEpoch, meta.IsPreRollback);

        var inferredPreRollback = checkpoint.Reason.StartsWith("pre-rollback", StringComparison.OrdinalIgnoreCase);
        var epoch = _threadEpochs.TryGetValue(checkpoint.ThreadId, out var value)
            ? new OwnerEpoch(value)
            : OwnerEpoch.New();
        return ToRecord(checkpoint, epoch, inferredPreRollback);
    }

    private static CheckpointRecord ToRecord(GitCheckpoint checkpoint, OwnerEpoch ownerEpoch, bool isPreRollback) =>
        new(
            ThreadId: checkpoint.ThreadId,
            Ordinal: checked((int)checkpoint.Sequence),
            RefName: checkpoint.RefName,
            Revision: new GitRevision(checkpoint.CommitSha),
            TreeDigest: Sha256Digest.Compute(checkpoint.TreeSha),
            OwnerEpoch: ownerEpoch,
            IsPreRollback: isPreRollback,
            Gaps: checkpoint.Gaps.Select(MapGap).ToArray(),
            CreatedAtUtc: checkpoint.CreatedAt);

    private static ContractGap MapGap(GitGap gap) =>
        new(
            Path: gap.Path,
            Kind: gap.Kind switch
            {
                GitGapKind.LfsPointer => ContractGapKind.LfsObject,
                GitGapKind.Oversized => ContractGapKind.OversizedFile,
                GitGapKind.NestedRepository => ContractGapKind.NestedRepository,
                GitGapKind.SymbolicLink => ContractGapKind.Symlink,
                _ => ContractGapKind.Other,
            },
            SizeBytes: null,
            Reason: $"Not restorable ({gap.Kind}).");

    private Task EmitRollbackAuditAsync(
        string kind,
        RollbackRequest request,
        RollbackOutcome outcome,
        CancellationToken ct) =>
        EmitAuditAsync(
            new CheckpointAuditEvent(
                Kind: kind,
                ThreadId: request.ThreadId,
                WorktreeId: request.WorktreeId,
                Ordinal: request.TargetOrdinal,
                RefName: null,
                EffectKey: outcome.EffectKey,
                PreRollbackOrdinal: outcome.PreRollbackCheckpoint?.Ordinal,
                RollbackStatus: outcome.Status,
                ActorUserId: request.ActorUserId,
                Reason: outcome.Reason,
                OccurredAtUtc: _time.GetUtcNow()),
            ct);

    private async Task EmitAuditAsync(CheckpointAuditEvent evt, CancellationToken ct)
    {
        _options.OnAuditEvent?.Invoke(evt);
        if (_options.OnAuditEventAsync is { } asyncHandler)
        {
            await asyncHandler(evt, ct).ConfigureAwait(false);
        }
    }

    private sealed record CheckpointMeta(OwnerEpoch OwnerEpoch, bool IsPreRollback, string WorktreeId);
}
