using System.Collections.Concurrent;
using System.Globalization;
using Noe.Abstractions.Agents;
using Noe.Contracts.Agents;
using Noe.Git.Worktrees;
using Noe.Primitives;

namespace Noe.Agents.Stacks;

/// <summary>
/// Manages optional multi-repository task folders (<c>&lt;root&gt;/tasks/&lt;taskId&gt;/&lt;repoSlug&gt;/</c>, §20.9):
/// wraps <see cref="MultiRepoTaskFolders"/> and <see cref="WorktreeMutationLeaseManager"/> for coordinated worktree
/// creation and sorted-order deadlock-free combined leases, renders cross-linked PR body footers, and coordinates
/// <see cref="StackMergePolicy.AllOrNone"/> vs <see cref="StackMergePolicy.Independent"/> merges with explicit
/// non-atomic partial-failure <c>Needs you</c> escalation and revert-PR actions.
/// </summary>
public sealed class TaskFolderService : ITaskFolderService
{
    private readonly ITaskFolderStore _store;
    private readonly MultiRepoTaskFolders? _gitFolders;
    private readonly WorktreeMutationLeaseManager? _leaseManager;
    private readonly IMergeExecutor? _mergeExecutor;
    private readonly TimeProvider _timeProvider;
    private readonly TaskFolderServiceOptions _options;

    private readonly ConcurrentDictionary<WorkItemId, WorktreeLeaseGroup> _activeLeases = new();

    public TaskFolderService(
        ITaskFolderStore store,
        MultiRepoTaskFolders? gitFolders = null,
        WorktreeMutationLeaseManager? leaseManager = null,
        IMergeExecutor? mergeExecutor = null,
        TimeProvider? timeProvider = null,
        TaskFolderServiceOptions? options = null)
    {
        _store = store ?? throw new ArgumentNullException(nameof(store));
        _gitFolders = gitFolders;
        _leaseManager = leaseManager;
        _mergeExecutor = mergeExecutor;
        _timeProvider = timeProvider ?? TimeProvider.System;
        _options = options ?? new TaskFolderServiceOptions();
    }

    public Task<TaskFolderDescriptor?> GetFolderAsync(WorkItemId workItemId, CancellationToken ct) =>
        _store.GetAsync(workItemId, ct);

    public Task<IReadOnlyList<TaskFolderDescriptor>> ListFoldersByWorkspaceAsync(WorkspaceId workspaceId, CancellationToken ct) =>
        _store.ListByWorkspaceAsync(workspaceId, ct);

    public WorktreeLeaseGroup? GetActiveLeaseGroup(WorkItemId workItemId) =>
        _activeLeases.GetValueOrDefault(workItemId);

    public async Task<NoeResult<TaskFolderDescriptor>> CreateFolderAsync(TaskFolderDescriptor descriptor, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var validation = ValidateAndNormalizeDescriptor(descriptor);
        if (!validation.IsSuccess)
            return validation;

        var now = _timeProvider.GetUtcNow();
        var normalized = validation.Value with
        {
            CreatedAtUtc = descriptor.CreatedAtUtc == default ? now : descriptor.CreatedAtUtc.ToUniversalTime(),
            UpdatedAtUtc = now
        };

        return await _store.TryCreateAsync(normalized, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Provisions a real-Git multi-repository task folder at <c>&lt;root&gt;/tasks/&lt;taskId&gt;/&lt;repoSlug&gt;/</c>
    /// using <see cref="MultiRepoTaskFolders"/> and acquires a combined <see cref="WorktreeLeaseGroup"/> in sorted
    /// ordinal canonical-path order via <see cref="WorktreeMutationLeaseManager"/> to prevent deadlocks.
    /// Rolls back all created worktrees and releases leases if any step fails.
    /// </summary>
    public async Task<NoeResult<TaskFolderDescriptor>> ProvisionFolderAsync(
        TaskFolderProvisionRequest request,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        var validationError = ValidateProvisionRequest(request);
        if (validationError is not null)
            return NoeResult<TaskFolderDescriptor>.Failure(validationError);

        if (_gitFolders is null)
        {
            return NoeResult<TaskFolderDescriptor>.Failure(
                NoeErrorCode.CapabilityNotSupported,
                "MultiRepoTaskFolders is not configured for real-Git task folder provisioning.");
        }

        if (_leaseManager is null)
        {
            return NoeResult<TaskFolderDescriptor>.Failure(
                NoeErrorCode.CapabilityNotSupported,
                "WorktreeMutationLeaseManager is not configured for combined task folder leasing.");
        }

        var existing = await _store.GetAsync(request.WorkItemId, ct).ConfigureAwait(false);
        if (existing is not null)
        {
            return NoeResult<TaskFolderDescriptor>.Failure(
                NoeErrorCode.Conflict,
                $"Task folder for work item '{request.WorkItemId.Value}' already exists.");
        }

        var taskId = request.WorkItemId.Value;
        var specs = request.Repositories
            .Select(r => new TaskRepoSpec(r.RepoSlug, r.LocalRepositoryPath, r.Revision, r.BranchName))
            .ToArray();

        TaskFolder gitFolder;
        try
        {
            // MultiRepoTaskFolders.CreateAsync creates worktrees in ordinal slug order and automatically rolls back
            // previously created worktrees if any repository fails.
            gitFolder = await _gitFolders.CreateAsync(taskId, specs, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is ArgumentException or IOException or InvalidOperationException)
        {
            return NoeResult<TaskFolderDescriptor>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Failed to provision task folder '{taskId}': {ex.Message}");
        }

        WorktreeLeaseGroup? leaseGroup = null;
        try
        {
            leaseGroup = await _gitFolders.AcquireCombinedLeaseAsync(
                _leaseManager,
                gitFolder,
                request.OwnerThreadId,
                request.OwnerEpoch.Value,
                request.LeaseReason,
                request.LeaseMode,
                request.RunId,
                request.LeaseTtl ?? _options.DefaultLeaseTtl,
                request.LeaseWaitTimeout ?? _options.DefaultLeaseWaitTimeout,
                ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is WorktreeLeaseException or TimeoutException or OperationCanceledException or ArgumentException)
        {
            var rollback = await RollbackProvisionAsync(gitFolder, null).ConfigureAwait(false);
            if (ex is OperationCanceledException && ct.IsCancellationRequested)
            {
                if (rollback is not null)
                    ex.Data["TaskFolderRollback"] = rollback;
                throw;
            }

            var code = ex is WorktreeLeaseException { Failure: WorktreeLeaseFailure.StaleOwnerEpoch }
                ? NoeErrorCode.StaleEpoch
                : NoeErrorCode.Conflict;
            return NoeResult<TaskFolderDescriptor>.Failure(
                code,
                $"Failed to acquire combined worktree leases for task folder '{taskId}': {ex.Message}{rollback}");
        }

        var worktreeBySlug = gitFolder.Repositories.ToDictionary(r => r.RepoSlug, StringComparer.Ordinal);
        var entries = new List<TaskFolderRepoEntry>(request.Repositories.Count);
        foreach (var spec in request.Repositories.OrderBy(r => r.MergeOrder).ThenBy(r => r.RepoSlug, StringComparer.Ordinal))
        {
            var wt = worktreeBySlug[spec.RepoSlug];
            var lease = leaseGroup.For(wt.WorktreePath);
            GitRevision? headSha = !string.IsNullOrWhiteSpace(wt.Worktree.HeadSha)
                ? new GitRevision(wt.Worktree.HeadSha)
                : null;

            entries.Add(new TaskFolderRepoEntry(
                spec.ProjectId,
                spec.RepositoryId.Trim(),
                spec.RepoSlug,
                wt.WorktreePath,
                new LeaseId(lease.LeaseId),
                PrNumber: null,
                HeadSha: headSha,
                BaseSha: headSha,
                ActiveRoundKey: null,
                VerificationState: VerificationState.Pending,
                MergeOrder: spec.MergeOrder,
                IsMerged: false));
        }

        var now = _timeProvider.GetUtcNow();
        var descriptor = new TaskFolderDescriptor(
            request.WorkItemId,
            request.WorkspaceId,
            request.SandboxId,
            gitFolder.Path,
            request.MergePolicy,
            LeaseId.New(),
            Array.AsReadOnly(entries.ToArray()),
            now,
            now);

        NoeResult<TaskFolderDescriptor> saved;
        try
        {
            saved = await _store.TryCreateAsync(descriptor, ct, provisioned: true).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            // Includes cancellation during persistence. Preserve the original exception and
            // attach the exact cleanup targets if either rollback step failed.
            var rollback = await RollbackProvisionAsync(gitFolder, leaseGroup).ConfigureAwait(false);
            if (rollback is not null)
                ex.Data["TaskFolderRollback"] = rollback;
            throw;
        }
        if (!saved.IsSuccess)
        {
            var rollback = await RollbackProvisionAsync(gitFolder, leaseGroup).ConfigureAwait(false);
            return rollback is null ? saved : NoeResult<TaskFolderDescriptor>.Failure(
                saved.Error.Code, saved.Error.Message + rollback);
        }

        _activeLeases[request.WorkItemId] = leaseGroup;
        return saved;
    }

    /// <summary>
    /// Acquires a combined multi-repo lease over every repository worktree in an existing task folder using
    /// <see cref="WorktreeMutationLeaseManager.AcquireAllAsync"/> (sorted ordinal canonical path order).
    /// </summary>
    public async Task<NoeResult<WorktreeLeaseGroup>> AcquireCombinedLeaseAsync(
        WorkItemId workItemId,
        ThreadId threadId,
        OwnerEpoch ownerEpoch,
        string reason,
        LeaseMode mode = LeaseMode.Write,
        RunId? runId = null,
        TimeSpan? ttl = null,
        TimeSpan? waitTimeout = null,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (_leaseManager is null)
        {
            return NoeResult<WorktreeLeaseGroup>.Failure(
                NoeErrorCode.CapabilityNotSupported,
                "WorktreeMutationLeaseManager is not configured.");
        }

        var folder = await _store.GetAsync(workItemId, ct).ConfigureAwait(false);
        if (folder is null)
            return NoeResult<WorktreeLeaseGroup>.Failure(NoeErrorCode.NotFound, $"Task folder '{workItemId.Value}' was not found.");

        var effectiveTtl = ttl ?? _options.DefaultLeaseTtl;
        var requests = folder.Repositories
            .Select(r => new WorktreeLeaseRequest(ResolveWorktreePath(folder, r), threadId, ownerEpoch.Value, reason)
            {
                Mode = mode,
                RunId = runId,
                Ttl = effectiveTtl
            })
            .ToArray();

        try
        {
            var group = await _leaseManager.AcquireAllAsync(requests, waitTimeout ?? _options.DefaultLeaseWaitTimeout, ct)
                .ConfigureAwait(false);

            if (_activeLeases.TryGetValue(workItemId, out var previous))
                await previous.DisposeAsync().ConfigureAwait(false);
            _activeLeases[workItemId] = group;

            return NoeResult<WorktreeLeaseGroup>.Success(group);
        }
        catch (Exception ex) when (ex is WorktreeLeaseException or TimeoutException or ArgumentException)
        {
            var code = ex is WorktreeLeaseException { Failure: WorktreeLeaseFailure.StaleOwnerEpoch }
                ? NoeErrorCode.StaleEpoch
                : NoeErrorCode.Conflict;
            return NoeResult<WorktreeLeaseGroup>.Failure(code, ex.Message);
        }
    }

    public async Task<NoeResult<TaskFolderDescriptor>> UpdateRepositoryStateAsync(
        WorkItemId workItemId,
        ProjectId projectId,
        TaskFolderRepoEntry entry,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (entry is null)
            return NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.ValidationFailed, "Repository entry is required.");
        if (entry.ProjectId != projectId)
            return NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.ValidationFailed, "Entry ProjectId does not match the target projectId.");

        var entryError = ValidateRepoEntry(entry);
        if (entryError is not null)
            return NoeResult<TaskFolderDescriptor>.Failure(entryError);

        entry = entry with
        {
            RepositoryId = entry.RepositoryId.Trim(),
            RelativePath = entry.RelativePath.Trim(),
            WorktreeId = entry.WorktreeId.Trim()
        };

        NoeError? updateError = null;
        var updated = await _store.UpdateRecordAsync(workItemId, existing =>
        {
            var list = existing.Folder.Repositories.ToArray();
            var idx = Array.FindIndex(list, r => r.ProjectId == projectId);
            if (idx < 0)
            {
                updateError = new NoeError(NoeErrorCode.NotFound, $"Project '{projectId.Value}' is not part of task folder '{workItemId.Value}'.");
                return existing;
            }

            for (var i = 0; i < list.Length; i++)
            {
                if (i == idx)
                    continue;
                if (string.Equals(list[i].RelativePath, entry.RelativePath, StringComparison.Ordinal))
                {
                    updateError = new NoeError(NoeErrorCode.ValidationFailed, $"Duplicate repository slug '{entry.RelativePath}' in task folder.");
                    return existing;
                }
                if (list[i].MergeOrder == entry.MergeOrder)
                {
                    updateError = new NoeError(NoeErrorCode.ValidationFailed, $"Duplicate MergeOrder {entry.MergeOrder} in task folder.");
                    return existing;
                }
            }

            var samePr = StoredTaskFolder.SamePr(list[idx], entry);
            if (entry.IsMerged && (!samePr || !list[idx].IsMerged))
            {
                updateError = StoredTaskFolder.UnconfirmedMerge;
                return existing;
            }

            list[idx] = entry with { IsMerged = samePr && list[idx].IsMerged };

            var next = existing.WithFolder(existing.Folder with
            {
                Repositories = Array.AsReadOnly(list.OrderBy(r => r.MergeOrder).ThenBy(r => r.RelativePath, StringComparer.Ordinal).ToArray()),
                UpdatedAtUtc = _timeProvider.GetUtcNow()
            });
            updateError = existing.ValidateUpdate(next);
            return updateError is null ? next : existing;
        }, ct).ConfigureAwait(false);

        if (updated is null)
            return NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.NotFound, $"Task folder '{workItemId.Value}' was not found.");

        if (updateError is not null)
            return NoeResult<TaskFolderDescriptor>.Failure(updateError);

        return NoeResult<TaskFolderDescriptor>.Success(updated.Folder);
    }

    public Task<NoeResult<bool>> ReleaseFolderAsync(WorkItemId workItemId, CancellationToken ct) =>
        ReleaseFolderAsync(workItemId, cleanupWorktrees: true, forceCleanup: false, ct);

    public async Task<NoeResult<bool>> ReleaseFolderAsync(
        WorkItemId workItemId,
        bool cleanupWorktrees,
        bool forceCleanup = false,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        var existing = await _store.GetRecordAsync(workItemId, ct).ConfigureAwait(false);
        if (existing is null)
            return NoeResult<bool>.Failure(NoeErrorCode.NotFound, $"Task folder '{workItemId.Value}' was not found.");
        if (existing.Provisioned is null)
            return NoeResult<bool>.Failure(NoeErrorCode.Conflict,
                "Task folder ownership is unknown. Reconcile worktree ownership before releasing this folder.");

        // Git refuses removal while leased. The durable cleanup target survives lease release,
        // failed cleanup, and a process restart. Never clean up a descriptor-only registration.
        if (_activeLeases.TryRemove(workItemId, out var leases))
            await leases.DisposeAsync().ConfigureAwait(false);

        if (cleanupWorktrees && existing.Provisioned.Value)
        {
            if (_gitFolders is null || _gitFolders.GetTaskPath(workItemId.Value) != existing.Folder.FolderPath)
                return NoeResult<bool>.Failure(NoeErrorCode.Conflict, "The configured Git root does not match the provisioned task folder.");
            try
            {
                await _gitFolders.CleanupAsync(workItemId.Value, forceCleanup, ct).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is WorktreeDirtyException or IOException or InvalidOperationException)
            {
                return NoeResult<bool>.Failure(NoeErrorCode.Conflict, $"Failed to clean up task folder worktrees: {ex.Message}");
            }
        }

        var deleted = await _store.DeleteAsync(workItemId, ct).ConfigureAwait(false);
        return NoeResult<bool>.Success(deleted);
    }

    /// <summary>
    /// Coordinates merging PRs across all repositories in the task folder according to its <see cref="StackMergePolicy"/>:
    /// <list type="bullet">
    ///   <item><see cref="StackMergePolicy.Independent"/>: merges each verified repo PR independently.</item>
    ///   <item><see cref="StackMergePolicy.AllOrNone"/>: holds EVERY merge until ALL repos are <see cref="VerificationState.Verified"/>,
    ///   then merges strictly in declared <c>MergeOrder</c>. If repo <c>i &gt; 0</c> fails after earlier repos already merged,
    ///   immediately stops before remaining repos and returns <see cref="TaskFolderMergeStatus.PartialFailureNeedsYou"/> with
    ///   exact <c>AlreadyMergedPrs</c> (including <c>MergeCommitSha</c> and ready-to-submit revert-PR actions), <c>FailedPr</c>,
    ///   and <c>SkippedPrs</c>.</item>
    /// </list>
    /// </summary>
    public Task<NoeResult<TaskFolderMergeOutcome>> ExecuteMergeAsync(
        TaskFolderMergeRequest request,
        CancellationToken ct = default)
    {
        if (_mergeExecutor is null)
        {
            return Task.FromResult(NoeResult<TaskFolderMergeOutcome>.Failure(
                NoeErrorCode.CapabilityNotSupported,
                "No IMergeExecutor is configured for TaskFolderService."));
        }

        return ExecuteMergeAsync(request, _mergeExecutor, ct);
    }

    public async Task<NoeResult<TaskFolderMergeOutcome>> ExecuteMergeAsync(
        TaskFolderMergeRequest request,
        IMergeExecutor mergeExecutor,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        ArgumentNullException.ThrowIfNull(request);
        ArgumentNullException.ThrowIfNull(mergeExecutor);

        if (string.IsNullOrEmpty(request.WorkItemId.Value))
            return NoeResult<TaskFolderMergeOutcome>.Failure(NoeErrorCode.ValidationFailed, "WorkItemId is required.");
        if (string.IsNullOrEmpty(request.PolicyDigest.Value))
            return NoeResult<TaskFolderMergeOutcome>.Failure(NoeErrorCode.ValidationFailed, "PolicyDigest is required.");

        var batch = await _store.UpdateRecordAsync(request.WorkItemId, record => PrepareBatch(record, request), ct)
            .ConfigureAwait(false);
        if (batch is null)
            return NoeResult<TaskFolderMergeOutcome>.Failure(NoeErrorCode.NotFound, $"Task folder '{request.WorkItemId.Value}' was not found.");

        return await ExecuteBatchAsync(batch, request, mergeExecutor, ct).ConfigureAwait(false);
    }

    public string GeneratePrBodyFooter(TaskFolderDescriptor folder, ProjectId? currentProjectId = null, string? taskIdOverride = null) =>
        PrBodyFooterGenerator.GenerateTaskFolderFooter(folder, currentProjectId, taskIdOverride);

    public string UpsertPrBodyFooter(
        string? existingBody,
        TaskFolderDescriptor folder,
        ProjectId? currentProjectId = null,
        string? taskIdOverride = null) =>
        PrBodyFooterGenerator.UpsertTaskFolderFooter(existingBody, folder, currentProjectId, taskIdOverride);

    private static StoredTaskFolder PrepareBatch(StoredTaskFolder record, TaskFolderMergeRequest request)
    {
        var remaining = record.Folder.Repositories.Where(r => !r.IsMerged).ToArray();
        if (record.HasUnconfirmedMerges || remaining.Length == 0 || (record.Folder.MergePolicy == StackMergePolicy.AllOrNone &&
            remaining.Any(r => !IsReadyForMerge(r, out _))))
            return record;

        // Reserve every member before the first external call. Completed batches have no
        // unfinished members, so their merge commits cannot leak into a later batch's reverts.
        var progress = record.Progress;
        var batchId = record.ActiveBatchId ?? Guid.NewGuid();
        foreach (var repo in remaining)
        {
            if (string.IsNullOrEmpty(progress.GetValueOrDefault(repo.ProjectId)?.BaseBranch) && IsReadyForMerge(repo, out _))
                progress = progress.SetItem(repo.ProjectId, new TaskRepoMergeProgress(
                    batchId, ResolveBaseBranch(request, repo.ProjectId)));
        }

        return progress == record.Progress ? record : record with { Progress = progress };
    }

    private async Task<NoeResult<TaskFolderMergeOutcome>> ExecuteBatchAsync(
        StoredTaskFolder batch, TaskFolderMergeRequest request, IMergeExecutor mergeExecutor, CancellationToken ct)
    {
        var current = batch;
        var folder = batch.Folder;
        var ordered = folder.MergePolicy == StackMergePolicy.AllOrNone;
        var remaining = folder.Repositories.Where(r => !r.IsMerged).OrderBy(r => r.MergeOrder).ToArray();
        var merged = new List<MergedTaskRepoPr>();
        var skipped = new List<SkippedTaskRepoPr>();
        var reverts = new List<RevertPrAction>();
        FailedTaskRepoPr? failure = null;
        var pending = false;

        NoeResult<TaskFolderMergeOutcome> Finish(TaskFolderMergeStatus status, string summary)
        {
            var needsYou = status is TaskFolderMergeStatus.PartialFailureNeedsYou or TaskFolderMergeStatus.ReconciliationRequired
                ? NeedsYouKind.Error : failure?.Outcome?.NeedsYouKind;
            return NoeResult<TaskFolderMergeOutcome>.Success(new TaskFolderMergeOutcome(
                folder.WorkItemId, folder.MergePolicy, status, needsYou is not null, needsYou,
                merged.AsReadOnly(), failure, skipped.AsReadOnly(), reverts.AsReadOnly(),
                folder, summary, _timeProvider.GetUtcNow()));
        }

        NoeResult<TaskFolderMergeOutcome> StopOrdered(FailedTaskRepoPr failed, int index)
        {
            failure = failed;
            skipped.AddRange(remaining.Skip(index).Where(r => r.ProjectId != failed.ProjectId)
                .Select(r => Skip(r, $"Stopped after {failed.RepositoryId} failed.")));
            if (merged.Count == 0)
                return Finish(TaskFolderMergeStatus.FailedBeforeAnyMerge, failed.Reason);

            // Revert dependencies in reverse merge order, using the original target branches.
            for (var j = merged.Count - 1; j >= 0; j--)
            {
                var item = merged[j];
                var revert = BuildRevertPrAction(folder.WorkItemId, item, failed, batch.Progress[item.ProjectId].BaseBranch);
                merged[j] = item with { RevertAction = revert };
                reverts.Add(revert);
            }
            return Finish(TaskFolderMergeStatus.PartialFailureNeedsYou,
                $"{merged.Count} PR(s) merged before {failed.RepositoryId}#{failed.PrNumber} failed ({failed.Reason}). Revert actions prepared.");
        }

        if (batch.HasUnconfirmedMerges)
            return Finish(TaskFolderMergeStatus.ReconciliationRequired, "A merged member has no matching confirmed merge receipt.");

        if (ordered && batch.ActiveBatchId is { } batchId)
        {
            foreach (var repo in folder.Repositories.Where(r => r.IsMerged).OrderBy(r => r.MergeOrder))
            {
                if (batch.Progress[repo.ProjectId].BatchId == batchId)
                    merged.Add(ConfirmedPr(repo, batch.Progress[repo.ProjectId].Outcome!));
            }
            if (remaining.Skip(1).Any(r => IsQueued(batch.Progress.GetValueOrDefault(r.ProjectId))))
                return Finish(TaskFolderMergeStatus.ReconciliationRequired, "A later member is already queued.");
        }

        if (ordered && remaining.FirstOrDefault(r => !IsReadyForMerge(r, out _)) is { } unready)
        {
            if (batch.Progress.Values.Any(IsQueued))
                return Finish(TaskFolderMergeStatus.PendingMergeQueue, "Waiting for merge queue confirmation.");
            if (merged.Count > 0 && unready.PrNumber is > 0 && unready.HeadSha.HasValue)
                return StopOrdered(Invalidated(unready, "Verification lost during the ordered batch."), 0);
            foreach (var repo in remaining)
            {
                IsReadyForMerge(repo, out var reason);
                skipped.Add(Skip(repo, reason ?? "Held until all repositories are verified."));
            }
            return Finish(TaskFolderMergeStatus.HeldWaitingForVerification, "Waiting for all repositories to be verified.");
        }

        for (var i = 0; i < remaining.Length; i++)
        {
            ct.ThrowIfCancellationRequested();
            var repo = remaining[i];
            if (!IsReadyForMerge(repo, out var reason))
            {
                pending |= IsQueued(batch.Progress.GetValueOrDefault(repo.ProjectId));
                skipped.Add(Skip(repo, reason!));
                continue;
            }

            if (ordered && i > 0)
            {
                // Compare against the original reservation, not the snapshot returned by
                // the last completion. Any later member can change while a PR is landing.
                var latest = await _store.GetRecordAsync(folder.WorkItemId, ct).ConfigureAwait(false);
                if (latest is null)
                    return Finish(TaskFolderMergeStatus.ReconciliationRequired, "Task folder disappeared during merge.");
                current = latest;
                folder = latest.Folder;
                if (latest.HasUnconfirmedMerges || latest.Progress.Values.Any(IsQueued))
                    return Finish(TaskFolderMergeStatus.ReconciliationRequired, "Another merge needs reconciliation.");
                if (CheckRemainingBatch(batch, latest, repo) is { } invalid)
                    return StopOrdered(invalid, i);
            }

            if (!folder.Repositories.Contains(repo))
                return Finish(TaskFolderMergeStatus.ReconciliationRequired, $"PR changed before merging {repo.RepositoryId}.");

            var progress = batch.Progress[repo.ProjectId];
            var queued = IsQueued(progress);
            if (queued && !progress.Matches(repo))
                return Finish(TaskFolderMergeStatus.ReconciliationRequired, "Queued PR identity changed.");

            var mergeRequest = BuildMergeRequest(request, repo, progress.BaseBranch);
            var (result, removed) = await ExecuteOrReconcileAsync(mergeExecutor, mergeRequest, queued, ct).ConfigureAwait(false);
            var outcome = result.IsSuccess ? result.Value : null;
            if (outcome is not null && (!MergeConfirmation.Matches(outcome, repo.PrNumber, repo.HeadSha, repo.ActiveRoundKey) ||
                (outcome.Status == MergeStatus.Merged && !IsMergeSucceeded(outcome)) ||
                (removed && outcome.Status is MergeStatus.Merged or MergeStatus.EnqueuedInMergeQueue)))
            {
                return Finish(TaskFolderMergeStatus.ReconciliationRequired,
                    $"Missing merge commit or mismatched PR identity for {repo.RepositoryId}#{repo.PrNumber}.");
            }

            if (outcome is not null && (outcome.Status is MergeStatus.Merged or MergeStatus.EnqueuedInMergeQueue || removed))
            {
                // Once the external side effect is confirmed, finish this write even if the caller cancels.
                var (updated, applied) = await RecordOutcomeAsync(folder.WorkItemId, repo, progress, outcome)
                    .ConfigureAwait(false);
                current = updated ?? current;
                folder = current.Folder;
                if (outcome.Status == MergeStatus.Merged)
                    merged.Add(ConfirmedPr(repo, outcome));
                if (!applied)
                    return Finish(TaskFolderMergeStatus.ReconciliationRequired,
                        $"PR changed during merge of {repo.RepositoryId}#{repo.PrNumber}. Reconcile the original result.");
                if (outcome.Status == MergeStatus.Merged)
                    continue;
            }

            if (outcome?.Status == MergeStatus.EnqueuedInMergeQueue || (queued && !removed))
            {
                pending = true;
                skipped.Add(Skip(repo, "Queued, awaiting confirmation of the merge commit."));
                if (ordered)
                {
                    skipped.AddRange(remaining.Skip(i + 1).Select(r => Skip(r, "Waiting for the preceding queued PR.")));
                    break;
                }
                continue;
            }

            failure ??= new FailedTaskRepoPr(
                repo.ProjectId, repo.RepositoryId, repo.MergeOrder, repo.PrNumber!.Value, repo.HeadSha!.Value,
                outcome?.Status, result.Error,
                outcome is null ? $"{result.Error?.Code}: {result.Error?.Message}" : $"{outcome.Status}: {outcome.Reason}",
                outcome);
            if (ordered)
                return StopOrdered(failure, i);
        }

        if (pending)
            return Finish(TaskFolderMergeStatus.PendingMergeQueue, "Waiting for merge queue confirmation.");
        if (current.HasUnconfirmedMerges)
            return Finish(TaskFolderMergeStatus.ReconciliationRequired, "A merged member has no matching confirmed merge receipt.");
        if (folder.Repositories.All(r => r.IsMerged))
            return Finish(TaskFolderMergeStatus.AllMerged, "All repositories in the task folder are merged.");
        if (!ordered && merged.Count > 0)
            return Finish(TaskFolderMergeStatus.PartiallyMergedIndependent, $"Merged {merged.Count} verified PR(s) independently.");
        if (failure is not null)
            return Finish(TaskFolderMergeStatus.FailedBeforeAnyMerge,
                $"Merge failed for {failure.RepositoryId}#{failure.PrNumber} ({failure.Reason}).");
        return Finish(TaskFolderMergeStatus.HeldWaitingForVerification, "Waiting for verification.");
    }

    private static bool IsQueued(TaskRepoMergeProgress? progress) =>
        progress?.Outcome?.Status == MergeStatus.EnqueuedInMergeQueue;

    private static async Task<(NoeResult<MergeOutcome> Result, bool Removed)> ExecuteOrReconcileAsync(
        IMergeExecutor executor, MergeRequest request, bool queued, CancellationToken ct)
    {
        if (queued && executor is IQueuedMergeReconciler reconciler)
        {
            var observation = await reconciler.ReconcileQueuedMergeAsync(request, ct).ConfigureAwait(false);
            return (NoeResult<MergeOutcome>.Success(observation.Outcome), observation.RemovedWithoutMerge);
        }

        // The executor can observe a landed PR on replay of the original round.
        // Superseded checks or a dispatch error do not prove that it left the queue.
        return (await executor.ExecuteMergeAsync(request, ct).ConfigureAwait(false), false);
    }

    private static FailedTaskRepoPr Invalidated(TaskFolderRepoEntry repo, string reason) =>
        new(repo.ProjectId, repo.RepositoryId, repo.MergeOrder, repo.PrNumber!.Value, repo.HeadSha!.Value,
            null, new NoeError(NoeErrorCode.Conflict, reason), reason);

    private static FailedTaskRepoPr? CheckRemainingBatch(
        StoredTaskFolder expected, StoredTaskFolder current, TaskFolderRepoEntry next)
    {
        var members = current.Folder.Repositories.ToDictionary(r => r.ProjectId);
        foreach (var repo in expected.Folder.Repositories)
        {
            var completed = repo.IsMerged || repo.MergeOrder < next.MergeOrder;
            if (!members.TryGetValue(repo.ProjectId, out var live) || live.IsMerged != completed ||
                !StoredTaskFolder.SamePr(repo, live) || live.MergeOrder != repo.MergeOrder)
                return Invalidated(repo, "Ordered batch member changed before submission.");
            if (completed)
                continue;
            if (current.Progress.GetValueOrDefault(repo.ProjectId) != expected.Progress[repo.ProjectId])
                return Invalidated(repo, "Ordered batch reservation changed before submission.");
            if (!IsReadyForMerge(live, out var reason))
                return Invalidated(repo, reason!);
        }
        if (current.Folder.MergePolicy != expected.Folder.MergePolicy || members.Count != expected.Folder.Repositories.Count)
            return Invalidated(next, "Ordered batch membership or policy changed.");
        return null;
    }

    private async Task<(StoredTaskFolder? Record, bool Applied)> RecordOutcomeAsync(
        WorkItemId workItemId, TaskFolderRepoEntry expected, TaskRepoMergeProgress progress, MergeOutcome outcome)
    {
        var applied = false;
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var updated = await _store.UpdateRecordAsync(workItemId, current =>
        {
            var repos = current.Folder.Repositories.ToArray();
            var index = Array.FindIndex(repos, r => r.ProjectId == expected.ProjectId);
            if (index < 0 || !StoredTaskFolder.SamePr(expected, repos[index]) || repos[index].IsMerged || current.HasUnconfirmedMerges ||
                current.Progress.GetValueOrDefault(expected.ProjectId) != progress)
                return current;

            var confirmed = IsMergeSucceeded(outcome);
            repos[index] = repos[index] with { IsMerged = confirmed };
            applied = true;
            return current with
            {
                Folder = current.Folder with
                {
                    Repositories = Array.AsReadOnly(repos),
                    UpdatedAtUtc = _timeProvider.GetUtcNow()
                },
                Progress = current.Progress.SetItem(expected.ProjectId, progress with
                {
                    ProjectId = expected.ProjectId,
                    RepositoryId = expected.RepositoryId,
                    BaseSha = expected.BaseSha,
                    Outcome = confirmed ? outcome : outcome with { MergeCommitSha = null }
                })
            };
        }, timeout.Token).ConfigureAwait(false);
        return (updated, applied);
    }

    private static SkippedTaskRepoPr Skip(TaskFolderRepoEntry repo, string reason) =>
        new(repo.ProjectId, repo.RepositoryId, repo.MergeOrder, repo.PrNumber, repo.VerificationState, reason);

    private static MergedTaskRepoPr ConfirmedPr(TaskFolderRepoEntry repo, MergeOutcome outcome) =>
        new(repo.ProjectId, repo.RepositoryId, repo.MergeOrder, outcome.PrNumber, outcome.ExpectedHeadSha,
            outcome.MergeCommitSha!.Value, outcome);

    private MergeRequest BuildMergeRequest(
        TaskFolderMergeRequest request,
        TaskFolderRepoEntry repo,
        string baseBranch)
    {
        var policyDigest = request.PolicyDigestsByProject is not null &&
            request.PolicyDigestsByProject.TryGetValue(repo.ProjectId, out var overrideDigest)
            ? overrideDigest
            : request.PolicyDigest;

        return new MergeRequest(
            RequestId.New(),
            repo.ProjectId,
            repo.RepositoryId,
            repo.PrNumber!.Value,
            baseBranch,
            repo.ActiveRoundKey!.Value,
            repo.HeadSha!.Value,
            repo.BaseSha!.Value,
            policyDigest,
            request.AuthorityTerm,
            request.IsMergeGroup,
            request.RequestedByUserId,
            _timeProvider.GetUtcNow());
    }

    private static RevertPrAction BuildRevertPrAction(
        WorkItemId workItemId,
        MergedTaskRepoPr mergedPr,
        FailedTaskRepoPr failedPr,
        string baseBranch)
    {
        var revertBranch = string.Create(
            CultureInfo.InvariantCulture,
            $"noe/revert/{workItemId.Value}/pr-{mergedPr.PrNumber}");
        var title = string.Create(
            CultureInfo.InvariantCulture,
            $"Revert \"{mergedPr.RepositoryId}#{mergedPr.PrNumber}\" (partial multi-repo merge failure)");
        var body = string.Create(
            CultureInfo.InvariantCulture,
            $"""
            Reverts commit `{mergedPr.MergeCommitSha.Value}` from PR #{mergedPr.PrNumber} in `{mergedPr.RepositoryId}`.

            - Work Item: `{workItemId.Value}`
            - Failed Downstream PR: `{failedPr.RepositoryId}` #{failedPr.PrNumber}
            - Failure Reason: {failedPr.Reason}
            - Policy: `all-or-none` (cross-repository merges are non-atomic; revert generated for human confirmation)
            """);

        return new RevertPrAction(
            mergedPr.ProjectId,
            mergedPr.RepositoryId,
            mergedPr.PrNumber,
            mergedPr.MergeCommitSha,
            baseBranch,
            revertBranch,
            title,
            body);
    }

    private static string ResolveBaseBranch(TaskFolderMergeRequest request, ProjectId projectId)
    {
        if (request.BaseBranchesByProject is not null &&
            request.BaseBranchesByProject.TryGetValue(projectId, out var branch) &&
            !string.IsNullOrWhiteSpace(branch))
        {
            return branch.Trim();
        }

        return string.IsNullOrWhiteSpace(request.DefaultBaseBranch) ? "main" : request.DefaultBaseBranch.Trim();
    }

    private static bool IsReadyForMerge(TaskFolderRepoEntry repo, out string? reason)
    {
        if (repo.VerificationState != VerificationState.Verified)
        {
            reason = $"Verification state is '{repo.VerificationState}' (must be Verified).";
            return false;
        }
        if (repo.PrNumber is not > 0)
        {
            reason = "No open PR number is recorded for this repository.";
            return false;
        }
        if (repo.HeadSha is null || string.IsNullOrEmpty(repo.HeadSha.Value.Value))
        {
            reason = "HeadSha is missing for this repository PR.";
            return false;
        }
        if (repo.BaseSha is null || string.IsNullOrEmpty(repo.BaseSha.Value.Value))
        {
            reason = "BaseSha is missing for this repository PR.";
            return false;
        }
        if (repo.ActiveRoundKey is null || string.IsNullOrEmpty(repo.ActiveRoundKey.Value.Value))
        {
            reason = "ActiveRoundKey is missing for this repository PR.";
            return false;
        }

        reason = null;
        return true;
    }

    private static bool IsMergeSucceeded(MergeOutcome outcome) =>
        outcome.Status == MergeStatus.Merged && MergeConfirmation.IsCommit(outcome.MergeCommitSha);

    private static string ResolveWorktreePath(TaskFolderDescriptor folder, TaskFolderRepoEntry repo)
    {
        if (Path.IsPathFullyQualified(repo.WorktreeId))
            return WorktreePath.Canonicalize(repo.WorktreeId);

        return WorktreePath.Canonicalize(Path.Combine(folder.FolderPath, repo.RelativePath));
    }

    private async Task<string?> RollbackProvisionAsync(TaskFolder folder, WorktreeLeaseGroup? leases)
    {
        // Cleanup must outlive the caller's cancellation, but cannot wait indefinitely.
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var errors = new List<string>();
        if (leases is not null)
        {
            try
            {
                await leases.DisposeAsync().AsTask().WaitAsync(timeout.Token).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                errors.Add($"lease release failed ({string.Join(", ", leases.Leases.Select(l => l.LeaseId))}): {ex.Message}");
            }
        }
        try
        {
            await _gitFolders!.CleanupAsync(folder.TaskId, force: true, timeout.Token).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            errors.Add($"worktree cleanup failed: {ex.Message}");
        }
        return errors.Count == 0 ? null :
            $" Rollback incomplete for {string.Join(", ", folder.Repositories.Select(r => r.WorktreePath))}. {string.Join(". ", errors)}";
    }

    private static NoeError? ValidateProvisionRequest(TaskFolderProvisionRequest request)
    {
        if (request is null)
            return new NoeError(NoeErrorCode.ValidationFailed, "Provision request is required.");
        if (string.IsNullOrEmpty(request.WorkItemId.Value))
            return new NoeError(NoeErrorCode.ValidationFailed, "WorkItemId is required.");
        if (string.IsNullOrEmpty(request.WorkspaceId.Value))
            return new NoeError(NoeErrorCode.ValidationFailed, "WorkspaceId is required.");
        if (string.IsNullOrEmpty(request.SandboxId.Value))
            return new NoeError(NoeErrorCode.ValidationFailed, "SandboxId is required.");
        if (string.IsNullOrEmpty(request.OwnerThreadId.Value))
            return new NoeError(NoeErrorCode.ValidationFailed, "OwnerThreadId is required.");
        if (request.Repositories is null || request.Repositories.Count == 0)
            return new NoeError(NoeErrorCode.ValidationFailed, "At least one repository is required.");

        try
        {
            WorktreePath.RequireSegment(request.WorkItemId.Value, nameof(request.WorkItemId));
        }
        catch (ArgumentException ex)
        {
            return new NoeError(NoeErrorCode.ValidationFailed, ex.Message);
        }

        var seenProjects = new HashSet<ProjectId>();
        var seenSlugs = new HashSet<string>(StringComparer.Ordinal);
        var seenOrders = new HashSet<int>();

        foreach (var repo in request.Repositories)
        {
            if (repo is null)
                return new NoeError(NoeErrorCode.ValidationFailed, "Repository specification cannot be null.");
            if (string.IsNullOrEmpty(repo.ProjectId.Value))
                return new NoeError(NoeErrorCode.ValidationFailed, "ProjectId is required.");
            if (!seenProjects.Add(repo.ProjectId))
                return new NoeError(NoeErrorCode.ValidationFailed, $"Duplicate ProjectId '{repo.ProjectId.Value}' in task folder.");
            if (string.IsNullOrWhiteSpace(repo.RepositoryId))
                return new NoeError(NoeErrorCode.ValidationFailed, "RepositoryId is required.");
            if (string.IsNullOrWhiteSpace(repo.LocalRepositoryPath))
                return new NoeError(NoeErrorCode.ValidationFailed, "LocalRepositoryPath is required.");
            if (string.IsNullOrWhiteSpace(repo.Revision))
                return new NoeError(NoeErrorCode.ValidationFailed, "Revision is required.");
            if (repo.MergeOrder <= 0)
                return new NoeError(NoeErrorCode.ValidationFailed, $"MergeOrder for '{repo.RepoSlug}' must be positive.");
            if (!seenOrders.Add(repo.MergeOrder))
                return new NoeError(NoeErrorCode.ValidationFailed, $"Duplicate MergeOrder {repo.MergeOrder} in task folder.");

            try
            {
                var slug = WorktreePath.RequireSegment(repo.RepoSlug, nameof(repo.RepoSlug));
                if (!seenSlugs.Add(slug))
                    return new NoeError(NoeErrorCode.ValidationFailed, $"Duplicate repository slug '{slug}'.");
            }
            catch (ArgumentException ex)
            {
                return new NoeError(NoeErrorCode.ValidationFailed, ex.Message);
            }
        }

        return null;
    }

    private static NoeResult<TaskFolderDescriptor> ValidateAndNormalizeDescriptor(TaskFolderDescriptor descriptor)
    {
        if (descriptor is null)
            return NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.ValidationFailed, "TaskFolderDescriptor is required.");
        if (string.IsNullOrEmpty(descriptor.WorkItemId.Value))
            return NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.ValidationFailed, "WorkItemId is required.");
        if (string.IsNullOrEmpty(descriptor.WorkspaceId.Value))
            return NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.ValidationFailed, "WorkspaceId is required.");
        if (string.IsNullOrEmpty(descriptor.SandboxId.Value))
            return NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.ValidationFailed, "SandboxId is required.");
        if (string.IsNullOrWhiteSpace(descriptor.FolderPath))
            return NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.ValidationFailed, "FolderPath is required.");
        if (string.IsNullOrEmpty(descriptor.CombinedLeaseId.Value))
            return NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.ValidationFailed, "CombinedLeaseId is required.");
        if (descriptor.Repositories is null || descriptor.Repositories.Count == 0)
            return NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.ValidationFailed, "Task folder must contain at least one repository.");

        var seenProjects = new HashSet<ProjectId>();
        var seenSlugs = new HashSet<string>(StringComparer.Ordinal);
        var seenOrders = new HashSet<int>();
        var normalizedEntries = new List<TaskFolderRepoEntry>(descriptor.Repositories.Count);

        foreach (var entry in descriptor.Repositories)
        {
            var err = ValidateRepoEntry(entry);
            if (err is not null)
                return NoeResult<TaskFolderDescriptor>.Failure(err);
            if (entry.IsMerged)
                return NoeResult<TaskFolderDescriptor>.Failure(StoredTaskFolder.UnconfirmedMerge);

            if (!seenProjects.Add(entry.ProjectId))
                return NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"Duplicate ProjectId '{entry.ProjectId.Value}' in task folder.");

            var slug = entry.RelativePath.Trim();
            if (!seenSlugs.Add(slug))
                return NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"Duplicate repository slug '{slug}' in task folder.");
            if (!seenOrders.Add(entry.MergeOrder))
                return NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"Duplicate MergeOrder {entry.MergeOrder} in task folder.");

            normalizedEntries.Add(entry with
            {
                RepositoryId = entry.RepositoryId.Trim(),
                RelativePath = slug,
                WorktreeId = entry.WorktreeId.Trim()
            });
        }

        var orderedEntries = normalizedEntries
            .OrderBy(r => r.MergeOrder)
            .ThenBy(r => r.RelativePath, StringComparer.Ordinal)
            .ToArray();

        return NoeResult<TaskFolderDescriptor>.Success(descriptor with
        {
            FolderPath = descriptor.FolderPath.Trim(),
            Repositories = Array.AsReadOnly(orderedEntries)
        });
    }

    private static NoeError? ValidateRepoEntry(TaskFolderRepoEntry entry)
    {
        if (entry is null)
            return new NoeError(NoeErrorCode.ValidationFailed, "Repository entry cannot be null.");
        if (string.IsNullOrEmpty(entry.ProjectId.Value))
            return new NoeError(NoeErrorCode.ValidationFailed, "ProjectId is required.");
        if (string.IsNullOrWhiteSpace(entry.RepositoryId))
            return new NoeError(NoeErrorCode.ValidationFailed, "RepositoryId is required.");
        if (string.IsNullOrWhiteSpace(entry.WorktreeId))
            return new NoeError(NoeErrorCode.ValidationFailed, "WorktreeId is required.");
        if (entry.MergeOrder <= 0)
            return new NoeError(NoeErrorCode.ValidationFailed, $"MergeOrder must be positive (got {entry.MergeOrder}).");
        if (entry.PrNumber is <= 0)
            return new NoeError(NoeErrorCode.ValidationFailed, $"PrNumber must be positive when specified (got {entry.PrNumber}).");

        try
        {
            WorktreePath.RequireSegment(entry.RelativePath, nameof(entry.RelativePath));
        }
        catch (ArgumentException ex)
        {
            return new NoeError(NoeErrorCode.ValidationFailed, ex.Message);
        }

        return null;
    }
}
