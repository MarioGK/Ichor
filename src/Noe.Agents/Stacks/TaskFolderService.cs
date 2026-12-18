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

    private readonly ConcurrentDictionary<WorkItemId, ActiveTaskFolderRuntime> _activeRuntimes = new();
    private readonly ConcurrentDictionary<(WorkItemId WorkItemId, ProjectId ProjectId), GitRevision> _recordedMergeCommits = new();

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
        _activeRuntimes.TryGetValue(workItemId, out var runtime) ? runtime.LeaseGroup : null;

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
            await SafeCleanupWorktreesAsync(taskId).ConfigureAwait(false);
            if (ex is OperationCanceledException && ct.IsCancellationRequested)
                throw;

            var code = ex is WorktreeLeaseException { Failure: WorktreeLeaseFailure.StaleOwnerEpoch }
                ? NoeErrorCode.StaleEpoch
                : NoeErrorCode.Conflict;
            return NoeResult<TaskFolderDescriptor>.Failure(
                code,
                $"Failed to acquire combined worktree leases for task folder '{taskId}': {ex.Message}");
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

        var saved = await _store.TryCreateAsync(descriptor, ct).ConfigureAwait(false);
        if (!saved.IsSuccess)
        {
            await leaseGroup.DisposeAsync().ConfigureAwait(false);
            await SafeCleanupWorktreesAsync(taskId).ConfigureAwait(false);
            return saved;
        }

        _activeRuntimes[request.WorkItemId] = new ActiveTaskFolderRuntime(gitFolder, leaseGroup);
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

            if (_activeRuntimes.TryGetValue(workItemId, out var existingRuntime))
            {
                await existingRuntime.LeaseGroup.DisposeAsync().ConfigureAwait(false);
                _activeRuntimes[workItemId] = existingRuntime with { LeaseGroup = group };
            }
            else
            {
                _activeRuntimes[workItemId] = new ActiveTaskFolderRuntime(GitFolder: null, LeaseGroup: group);
            }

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

        NoeError? updateError = null;
        var updated = await _store.UpdateAsync(workItemId, existing =>
        {
            var list = existing.Repositories.ToArray();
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
                if (string.Equals(list[i].RelativePath, entry.RelativePath.Trim(), StringComparison.Ordinal))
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

            list[idx] = entry with
            {
                RepositoryId = entry.RepositoryId.Trim(),
                RelativePath = entry.RelativePath.Trim(),
                WorktreeId = entry.WorktreeId.Trim()
            };

            return existing with
            {
                Repositories = Array.AsReadOnly(list.OrderBy(r => r.MergeOrder).ThenBy(r => r.RelativePath, StringComparer.Ordinal).ToArray()),
                UpdatedAtUtc = _timeProvider.GetUtcNow()
            };
        }, ct).ConfigureAwait(false);

        if (updated is null)
            return NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.NotFound, $"Task folder '{workItemId.Value}' was not found.");

        if (updateError is not null)
            return NoeResult<TaskFolderDescriptor>.Failure(updateError);

        return NoeResult<TaskFolderDescriptor>.Success(updated);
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
        var existing = await _store.GetAsync(workItemId, ct).ConfigureAwait(false);
        if (existing is null)
            return NoeResult<bool>.Failure(NoeErrorCode.NotFound, $"Task folder '{workItemId.Value}' was not found.");

        if (_activeRuntimes.TryRemove(workItemId, out var runtime))
        {
            await runtime.LeaseGroup.DisposeAsync().ConfigureAwait(false);

            if (cleanupWorktrees && runtime.GitFolder is not null && _gitFolders is not null)
            {
                try
                {
                    await _gitFolders.CleanupAsync(runtime.GitFolder.TaskId, forceCleanup, ct).ConfigureAwait(false);
                }
                catch (Exception ex) when (ex is WorktreeDirtyException or IOException or InvalidOperationException)
                {
                    return NoeResult<bool>.Failure(NoeErrorCode.Conflict, $"Failed to clean up task folder worktrees: {ex.Message}");
                }
            }
        }

        var deleted = await _store.DeleteAsync(workItemId, ct).ConfigureAwait(false);
        foreach (var repo in existing.Repositories)
            _recordedMergeCommits.TryRemove((workItemId, repo.ProjectId), out _);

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

        var folder = await _store.GetAsync(request.WorkItemId, ct).ConfigureAwait(false);
        if (folder is null)
            return NoeResult<TaskFolderMergeOutcome>.Failure(NoeErrorCode.NotFound, $"Task folder '{request.WorkItemId.Value}' was not found.");

        var ordered = folder.Repositories
            .OrderBy(r => r.MergeOrder)
            .ThenBy(r => r.RelativePath, StringComparer.Ordinal)
            .ToArray();

        var unmerged = ordered.Where(r => !r.IsMerged).ToArray();
        if (unmerged.Length == 0)
        {
            return NoeResult<TaskFolderMergeOutcome>.Success(new TaskFolderMergeOutcome(
                folder.WorkItemId,
                folder.MergePolicy,
                TaskFolderMergeStatus.AllMerged,
                RaisesNeedsYou: false,
                NeedsYouKind: null,
                AlreadyMergedPrs: [],
                FailedPr: null,
                SkippedPrs: [],
                RevertActions: [],
                UpdatedFolder: folder,
                Summary: "All repositories in the task folder are already merged.",
                CompletedAtUtc: _timeProvider.GetUtcNow()));
        }

        return folder.MergePolicy == StackMergePolicy.AllOrNone
            ? await ExecuteAllOrNoneMergeAsync(folder, unmerged, request, mergeExecutor, ct).ConfigureAwait(false)
            : await ExecuteIndependentMergeAsync(folder, ordered, unmerged, request, mergeExecutor, ct).ConfigureAwait(false);
    }

    public string GeneratePrBodyFooter(TaskFolderDescriptor folder, ProjectId? currentProjectId = null, string? taskIdOverride = null) =>
        PrBodyFooterGenerator.GenerateTaskFolderFooter(folder, currentProjectId, taskIdOverride);

    public string UpsertPrBodyFooter(
        string? existingBody,
        TaskFolderDescriptor folder,
        ProjectId? currentProjectId = null,
        string? taskIdOverride = null) =>
        PrBodyFooterGenerator.UpsertTaskFolderFooter(existingBody, folder, currentProjectId, taskIdOverride);

    private async Task<NoeResult<TaskFolderMergeOutcome>> ExecuteAllOrNoneMergeAsync(
        TaskFolderDescriptor folder,
        TaskFolderRepoEntry[] unmerged,
        TaskFolderMergeRequest request,
        IMergeExecutor mergeExecutor,
        CancellationToken ct)
    {
        // AllOrNone gate: hold EVERY merge until ALL unmerged repos have Verified rounds and complete PR metadata.
        var notReady = unmerged.Where(r => !IsReadyForMerge(r, out _)).ToArray();
        if (notReady.Length > 0)
        {
            var skipped = unmerged.Select(r =>
            {
                var reason = IsReadyForMerge(r, out var notReadyReason)
                    ? $"Held by all-or-none policy waiting for {notReady.Length} unverified repository(ies)."
                    : notReadyReason!;
                return new SkippedTaskRepoPr(r.ProjectId, r.RepositoryId, r.MergeOrder, r.PrNumber, r.VerificationState, reason);
            }).ToArray();

            return NoeResult<TaskFolderMergeOutcome>.Success(new TaskFolderMergeOutcome(
                folder.WorkItemId,
                folder.MergePolicy,
                TaskFolderMergeStatus.HeldWaitingForVerification,
                RaisesNeedsYou: false,
                NeedsYouKind: null,
                AlreadyMergedPrs: [],
                FailedPr: null,
                SkippedPrs: Array.AsReadOnly(skipped),
                RevertActions: [],
                UpdatedFolder: folder,
                Summary: $"Held all {unmerged.Length} repository merge(s) under all-or-none policy; {notReady.Length} repository(ies) not yet verified.",
                CompletedAtUtc: _timeProvider.GetUtcNow()));
        }

        var currentFolder = folder;
        var merged = new List<MergedTaskRepoPr>(unmerged.Length);

        for (var i = 0; i < unmerged.Length; i++)
        {
            ct.ThrowIfCancellationRequested();
            var repo = unmerged[i];
            var baseBranch = ResolveBaseBranch(request, repo.ProjectId);
            var mergeRequest = BuildMergeRequest(request, repo, baseBranch);

            var mergeResult = await mergeExecutor.ExecuteMergeAsync(mergeRequest, ct).ConfigureAwait(false);
            if (IsMergeSucceeded(mergeResult, out var outcome, out var failureReason))
            {
                var mergeCommitSha = outcome!.MergeCommitSha ?? repo.HeadSha!.Value;
                _recordedMergeCommits[(folder.WorkItemId, repo.ProjectId)] = mergeCommitSha;
                currentFolder = await MarkRepoMergedAsync(currentFolder.WorkItemId, repo.ProjectId, ct).ConfigureAwait(false)
                    ?? currentFolder;

                merged.Add(new MergedTaskRepoPr(
                    repo.ProjectId,
                    repo.RepositoryId,
                    repo.MergeOrder,
                    repo.PrNumber!.Value,
                    repo.HeadSha!.Value,
                    mergeCommitSha,
                    outcome));
                continue;
            }

            // Failure at index i: IMMEDIATELY STOP — never attempt repos i+1..n-1.
            var failedPr = new FailedTaskRepoPr(
                repo.ProjectId,
                repo.RepositoryId,
                repo.MergeOrder,
                repo.PrNumber!.Value,
                repo.HeadSha!.Value,
                mergeResult.IsSuccess ? mergeResult.Value.Status : null,
                mergeResult.IsSuccess ? null : mergeResult.Error,
                failureReason!,
                mergeResult.IsSuccess ? mergeResult.Value : null);

            var skippedRemaining = unmerged
                .Skip(i + 1)
                .Select(r => new SkippedTaskRepoPr(
                    r.ProjectId,
                    r.RepositoryId,
                    r.MergeOrder,
                    r.PrNumber,
                    r.VerificationState,
                    $"Stopped after earlier repository '{repo.RepositoryId}' (PR #{repo.PrNumber}) failed to merge."))
                .ToArray();

            if (merged.Count > 0)
            {
                // Non-atomic cross-repo partial failure (§20.9): raise Needs you with ready-to-submit revert-PR actions!
                var mergedWithRevert = new List<MergedTaskRepoPr>(merged.Count);
                var revertActions = new List<RevertPrAction>(merged.Count);

                foreach (var item in merged)
                {
                    var itemBaseBranch = ResolveBaseBranch(request, item.ProjectId);
                    var revert = BuildRevertPrAction(folder.WorkItemId, item, failedPr, itemBaseBranch);
                    mergedWithRevert.Add(item with { RevertAction = revert });
                    revertActions.Add(revert);
                }

                // Present revert actions in reverse merge order so rolling back undoes dependencies cleanly.
                revertActions.Reverse();

                return NoeResult<TaskFolderMergeOutcome>.Success(new TaskFolderMergeOutcome(
                    folder.WorkItemId,
                    folder.MergePolicy,
                    TaskFolderMergeStatus.PartialFailureNeedsYou,
                    RaisesNeedsYou: true,
                    NeedsYouKind: NeedsYouKind.Error,
                    AlreadyMergedPrs: Array.AsReadOnly(mergedWithRevert.ToArray()),
                    FailedPr: failedPr,
                    SkippedPrs: Array.AsReadOnly(skippedRemaining),
                    RevertActions: Array.AsReadOnly(revertActions.ToArray()),
                    UpdatedFolder: currentFolder,
                    Summary: $"Partial cross-repo merge failure: {mergedWithRevert.Count} PR(s) already merged before '{failedPr.RepositoryId}' PR #{failedPr.PrNumber} failed ({failedPr.Reason}); {skippedRemaining.Length} remaining PR(s) stopped. Human action required (revert-PR actions prepared).",
                    CompletedAtUtc: _timeProvider.GetUtcNow()));
            }

            var needsYouKind = mergeResult.IsSuccess ? mergeResult.Value.NeedsYouKind : null;
            return NoeResult<TaskFolderMergeOutcome>.Success(new TaskFolderMergeOutcome(
                folder.WorkItemId,
                folder.MergePolicy,
                TaskFolderMergeStatus.FailedBeforeAnyMerge,
                RaisesNeedsYou: needsYouKind is not null,
                NeedsYouKind: needsYouKind,
                AlreadyMergedPrs: [],
                FailedPr: failedPr,
                SkippedPrs: Array.AsReadOnly(skippedRemaining),
                RevertActions: [],
                UpdatedFolder: currentFolder,
                Summary: $"Merge failed on first repository '{failedPr.RepositoryId}' PR #{failedPr.PrNumber} before any repository merged ({failedPr.Reason}).",
                CompletedAtUtc: _timeProvider.GetUtcNow()));
        }

        return NoeResult<TaskFolderMergeOutcome>.Success(new TaskFolderMergeOutcome(
            folder.WorkItemId,
            folder.MergePolicy,
            TaskFolderMergeStatus.AllMerged,
            RaisesNeedsYou: false,
            NeedsYouKind: null,
            AlreadyMergedPrs: Array.AsReadOnly(merged.ToArray()),
            FailedPr: null,
            SkippedPrs: [],
            RevertActions: [],
            UpdatedFolder: currentFolder,
            Summary: $"Merged all {merged.Count} repository PR(s) in declared order.",
            CompletedAtUtc: _timeProvider.GetUtcNow()));
    }

    private async Task<NoeResult<TaskFolderMergeOutcome>> ExecuteIndependentMergeAsync(
        TaskFolderDescriptor folder,
        TaskFolderRepoEntry[] allOrdered,
        TaskFolderRepoEntry[] unmerged,
        TaskFolderMergeRequest request,
        IMergeExecutor mergeExecutor,
        CancellationToken ct)
    {
        var currentFolder = folder;
        var merged = new List<MergedTaskRepoPr>();
        var skipped = new List<SkippedTaskRepoPr>();
        FailedTaskRepoPr? firstFailure = null;

        foreach (var repo in unmerged)
        {
            ct.ThrowIfCancellationRequested();
            if (!IsReadyForMerge(repo, out var reason))
            {
                skipped.Add(new SkippedTaskRepoPr(
                    repo.ProjectId,
                    repo.RepositoryId,
                    repo.MergeOrder,
                    repo.PrNumber,
                    repo.VerificationState,
                    reason!));
                continue;
            }

            var baseBranch = ResolveBaseBranch(request, repo.ProjectId);
            var mergeRequest = BuildMergeRequest(request, repo, baseBranch);
            var mergeResult = await mergeExecutor.ExecuteMergeAsync(mergeRequest, ct).ConfigureAwait(false);

            if (IsMergeSucceeded(mergeResult, out var outcome, out var failureReason))
            {
                var mergeCommitSha = outcome!.MergeCommitSha ?? repo.HeadSha!.Value;
                _recordedMergeCommits[(folder.WorkItemId, repo.ProjectId)] = mergeCommitSha;
                currentFolder = await MarkRepoMergedAsync(currentFolder.WorkItemId, repo.ProjectId, ct).ConfigureAwait(false)
                    ?? currentFolder;

                merged.Add(new MergedTaskRepoPr(
                    repo.ProjectId,
                    repo.RepositoryId,
                    repo.MergeOrder,
                    repo.PrNumber!.Value,
                    repo.HeadSha!.Value,
                    mergeCommitSha,
                    outcome));
            }
            else
            {
                firstFailure ??= new FailedTaskRepoPr(
                    repo.ProjectId,
                    repo.RepositoryId,
                    repo.MergeOrder,
                    repo.PrNumber!.Value,
                    repo.HeadSha!.Value,
                    mergeResult.IsSuccess ? mergeResult.Value.Status : null,
                    mergeResult.IsSuccess ? null : mergeResult.Error,
                    failureReason!,
                    mergeResult.IsSuccess ? mergeResult.Value : null);
            }
        }

        var allNowMerged = currentFolder.Repositories.All(r => r.IsMerged);
        TaskFolderMergeStatus status;
        string summary;
        if (allNowMerged)
        {
            status = TaskFolderMergeStatus.AllMerged;
            summary = $"All {allOrdered.Length} repository PR(s) in the task folder are merged.";
        }
        else if (merged.Count > 0)
        {
            status = TaskFolderMergeStatus.PartiallyMergedIndependent;
            summary = $"Merged {merged.Count} verified repository PR(s) independently; {skipped.Count} pending/skipped{(firstFailure is not null ? ", 1 failed" : string.Empty)}.";
        }
        else if (firstFailure is not null)
        {
            status = TaskFolderMergeStatus.FailedBeforeAnyMerge;
            summary = $"Verified repository PR '{firstFailure.RepositoryId}' #{firstFailure.PrNumber} failed to merge ({firstFailure.Reason}).";
        }
        else
        {
            status = TaskFolderMergeStatus.HeldWaitingForVerification;
            summary = $"No repositories are currently verified; {skipped.Count} waiting for verification.";
        }

        var needsYouKind = firstFailure?.Outcome?.NeedsYouKind;
        return NoeResult<TaskFolderMergeOutcome>.Success(new TaskFolderMergeOutcome(
            folder.WorkItemId,
            folder.MergePolicy,
            status,
            RaisesNeedsYou: needsYouKind is not null,
            NeedsYouKind: needsYouKind,
            AlreadyMergedPrs: Array.AsReadOnly(merged.ToArray()),
            FailedPr: firstFailure,
            SkippedPrs: Array.AsReadOnly(skipped.ToArray()),
            RevertActions: [],
            UpdatedFolder: currentFolder,
            Summary: summary,
            CompletedAtUtc: _timeProvider.GetUtcNow()));
    }

    private async Task<TaskFolderDescriptor?> MarkRepoMergedAsync(
        WorkItemId workItemId,
        ProjectId projectId,
        CancellationToken ct)
    {
        return await _store.UpdateAsync(workItemId, existing =>
        {
            var updatedRepos = existing.Repositories
                .Select(r => r.ProjectId == projectId ? r with { IsMerged = true } : r)
                .ToArray();

            return existing with
            {
                Repositories = Array.AsReadOnly(updatedRepos),
                UpdatedAtUtc = _timeProvider.GetUtcNow()
            };
        }, ct).ConfigureAwait(false);
    }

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

    private static bool IsMergeSucceeded(
        NoeResult<MergeOutcome> result,
        out MergeOutcome? outcome,
        out string? failureReason)
    {
        if (!result.IsSuccess)
        {
            outcome = null;
            failureReason = $"{result.Error.Code}: {result.Error.Message}";
            return false;
        }

        outcome = result.Value;
        if (outcome.Status is MergeStatus.Merged or MergeStatus.EnqueuedInMergeQueue)
        {
            failureReason = null;
            return true;
        }

        failureReason = string.IsNullOrWhiteSpace(outcome.Reason)
            ? $"Merge executor returned status '{outcome.Status}'."
            : $"{outcome.Status}: {outcome.Reason}";
        return false;
    }

    private static string ResolveWorktreePath(TaskFolderDescriptor folder, TaskFolderRepoEntry repo)
    {
        if (Path.IsPathFullyQualified(repo.WorktreeId))
            return WorktreePath.Canonicalize(repo.WorktreeId);

        return WorktreePath.Canonicalize(Path.Combine(folder.FolderPath, repo.RelativePath));
    }

    private async Task SafeCleanupWorktreesAsync(string taskId)
    {
        if (_gitFolders is null)
            return;
        try
        {
            await _gitFolders.CleanupAsync(taskId, force: true, CancellationToken.None).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is IOException or InvalidOperationException)
        {
            // Best-effort rollback of created worktrees.
        }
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

    private sealed record ActiveTaskFolderRuntime(TaskFolder? GitFolder, WorktreeLeaseGroup LeaseGroup);
}
