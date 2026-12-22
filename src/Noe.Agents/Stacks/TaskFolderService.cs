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
    private readonly IMergeExecutor? _mergeExecutor;
    private readonly TimeProvider _timeProvider;
    private readonly TaskFolderProvisioner _provisioner;
    private readonly TaskFolderMergeCoordinator _mergeCoordinator;

    public TaskFolderService(
        ITaskFolderStore store,
        MultiRepoTaskFolders? gitFolders = null,
        WorktreeMutationLeaseManager? leaseManager = null,
        IMergeExecutor? mergeExecutor = null,
        TimeProvider? timeProvider = null,
        TaskFolderServiceOptions? options = null,
        CloneLockRegistry? cloneLocks = null)
    {
        _store = store ?? throw new ArgumentNullException(nameof(store));
        _mergeExecutor = mergeExecutor;
        _timeProvider = timeProvider ?? TimeProvider.System;
        var resolvedOptions = options ?? new TaskFolderServiceOptions();
        // Share the host's clone/worktree locks so cleanup never races a concurrent git operation on the same clone.
        var resolvedCloneLocks = cloneLocks ?? new CloneLockRegistry();
        _provisioner = new TaskFolderProvisioner(
            _store,
            gitFolders,
            leaseManager,
            _timeProvider,
            resolvedOptions,
            resolvedCloneLocks);
        _mergeCoordinator = new TaskFolderMergeCoordinator(_store, _timeProvider);
    }

    public Task<TaskFolderDescriptor?> GetFolderAsync(WorkItemId workItemId, CancellationToken ct) =>
        _store.GetAsync(workItemId, ct);

    public Task<IReadOnlyList<TaskFolderDescriptor>> ListFoldersByWorkspaceAsync(WorkspaceId workspaceId, CancellationToken ct) =>
        _store.ListByWorkspaceAsync(workspaceId, ct);

    public WorktreeLeaseGroup? GetActiveLeaseGroup(WorkItemId workItemId) =>
        _provisioner.GetActiveLeaseGroup(workItemId);

    public async Task<NoeResult<TaskFolderDescriptor>> CreateFolderAsync(TaskFolderDescriptor descriptor, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var validation = TaskFolderValidator.ValidateAndNormalizeDescriptor(descriptor);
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
    /// If creation or persistence fails, rolls back only worktrees whose write grants are still live.
    /// </summary>
    public Task<NoeResult<TaskFolderDescriptor>> ProvisionFolderAsync(
        TaskFolderProvisionRequest request,
        CancellationToken ct = default) =>
        _provisioner.ProvisionFolderAsync(request, ct);

    /// <summary>
    /// Acquires a combined multi-repo lease over every repository worktree in an existing task folder using
    /// <see cref="WorktreeMutationLeaseManager.AcquireAllAsync"/> (sorted ordinal canonical path order).
    /// </summary>
    public Task<NoeResult<WorktreeLeaseGroup>> AcquireCombinedLeaseAsync(
        WorkItemId workItemId,
        ThreadId threadId,
        OwnerEpoch ownerEpoch,
        string reason,
        LeaseMode mode = LeaseMode.Write,
        RunId? runId = null,
        TimeSpan? ttl = null,
        TimeSpan? waitTimeout = null,
        CancellationToken ct = default) =>
        _provisioner.AcquireCombinedLeaseAsync(workItemId, threadId, ownerEpoch, reason, mode, runId, ttl, waitTimeout, ct);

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

        var entryError = TaskFolderValidator.ValidateRepoEntry(entry);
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

    public Task<NoeResult<bool>> ReleaseFolderAsync(
        WorkItemId workItemId,
        bool cleanupWorktrees,
        bool forceCleanup = false,
        CancellationToken ct = default) =>
        _provisioner.ReleaseFolderAsync(workItemId, cleanupWorktrees, forceCleanup, ct);

    /// <summary>
    /// Clears a release claim that an interrupted release left behind, so the folder can be released again with
    /// every ownership check. Only a claim of the reviewed record version is cleared, and only once it has expired
    /// or when <paramref name="expectedReleaseId"/> names it. Claims persisted without an expiry must be named.
    /// </summary>
    public Task<NoeResult<bool>> RecoverReleaseClaimAsync(
        WorkItemId workItemId,
        Guid expectedVersion,
        Guid? expectedReleaseId = null,
        CancellationToken ct = default) =>
        _provisioner.RecoverReleaseClaimAsync(workItemId, expectedVersion, expectedReleaseId, ct);

    /// <summary>
    /// For a folder whose worktree ownership is unconfirmed or was lost to another holder. After the worktrees were
    /// reconciled externally, the folder stops owning them: a later release deletes only the descriptor and never
    /// touches a worktree on disk. Refused unless <paramref name="expectedVersion"/> is the live record version, and
    /// while a release claim or any merge evidence is outstanding.
    /// </summary>
    public Task<NoeResult<bool>> DisownWorktreesAsync(WorkItemId workItemId, Guid expectedVersion, CancellationToken ct = default) =>
        _provisioner.DisownWorktreesAsync(workItemId, expectedVersion, ct);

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

    public Task<NoeResult<TaskFolderMergeOutcome>> ExecuteMergeAsync(
        TaskFolderMergeRequest request,
        IMergeExecutor mergeExecutor,
        CancellationToken ct = default) =>
        _mergeCoordinator.ExecuteMergeAsync(request, mergeExecutor, ct);

    public string GeneratePrBodyFooter(TaskFolderDescriptor folder, ProjectId? currentProjectId = null, string? taskIdOverride = null) =>
        PrBodyFooterGenerator.GenerateTaskFolderFooter(folder, currentProjectId, taskIdOverride);

    public string UpsertPrBodyFooter(
        string? existingBody,
        TaskFolderDescriptor folder,
        ProjectId? currentProjectId = null,
        string? taskIdOverride = null) =>
        PrBodyFooterGenerator.UpsertTaskFolderFooter(existingBody, folder, currentProjectId, taskIdOverride);
}
