using System.Collections.Concurrent;
using System.Collections.Immutable;
using System.Globalization;
using Noe.Abstractions.Agents;
using Noe.Contracts.Agents;
using Noe.Git.Guards;
using Noe.Git.Runner;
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
    private readonly CloneLockRegistry _cloneLocks;

    private readonly ConcurrentDictionary<WorkItemId, WorktreeLeaseGroup> _activeLeases = new();

    /// <summary>How long a release claim fences the folder before another release may take it over.</summary>
    private static readonly TimeSpan ReleaseClaimTtl = TimeSpan.FromMinutes(5);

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
        _gitFolders = gitFolders;
        _leaseManager = leaseManager;
        _mergeExecutor = mergeExecutor;
        _timeProvider = timeProvider ?? TimeProvider.System;
        _options = options ?? new TaskFolderServiceOptions();
        // Share the host's clone/worktree locks so cleanup never races a concurrent git operation on the same clone.
        _cloneLocks = cloneLocks ?? new CloneLockRegistry();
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
    /// If creation or persistence fails, rolls back only worktrees whose write grants are still live.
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
        var taskPath = _gitFolders.GetTaskPath(taskId);
        var specs = request.Repositories.OrderBy(r => r.RepoSlug, StringComparer.Ordinal).ToArray();
        // Even a read-only folder needs exclusive creation and rollback rights. Acquire
        // these before Git can create anything, so there is never a path-only rollback.
        var requests = specs.Select(r => new WorktreeLeaseRequest(_gitFolders.GetRepoPath(taskId, r.RepoSlug),
            request.OwnerThreadId, request.OwnerEpoch.Value, request.LeaseReason)
        {
            RunId = request.RunId,
            Ttl = request.LeaseTtl ?? _options.DefaultLeaseTtl
        });
        WorktreeLeaseGroup writes;
        try
        {
            writes = await _leaseManager.AcquireAllAsync(requests,
                request.LeaseWaitTimeout ?? _options.DefaultLeaseWaitTimeout, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is WorktreeLeaseException or TimeoutException or ArgumentException)
        {
            var code = ex is WorktreeLeaseException { Failure: WorktreeLeaseFailure.StaleOwnerEpoch }
                ? NoeErrorCode.StaleEpoch
                : NoeErrorCode.Conflict;
            return NoeResult<TaskFolderDescriptor>.Failure(
                code, $"Failed to acquire combined worktree leases for task folder '{taskId}': {ex.Message}");
        }

        var taskDirectoryExisted = Directory.Exists(taskPath);
        var created = new List<(TaskRepoWorktree Worktree, WorktreeMutationLease Write)>(specs.Length);
        var folderLeaseIds = new Dictionary<string, LeaseId>(StringComparer.Ordinal);
        NoeResult<TaskFolderDescriptor> saved;
        var persisting = false;
        try
        {
            var entries = new List<TaskFolderRepoEntry>(specs.Length);
            foreach (var spec in specs)
            {
                // Keep partial creation rollback here too. MultiRepoTaskFolders' multi-add
                // cleanup has no access to the original write grants.
                var path = _gitFolders.GetRepoPath(taskId, spec.RepoSlug);
                var write = writes.For(path);
                await _leaseManager.RequireValidLeaseAsync(write, path, cancellationToken: ct).ConfigureAwait(false);
                var repo = new TaskRepoSpec(spec.RepoSlug, spec.LocalRepositoryPath, spec.Revision, spec.BranchName);
                var added = await _gitFolders.CreateAsync(taskId, [repo], ct).ConfigureAwait(false);
                var wt = added.Repositories.Single();
                created.Add((wt, write));
                var leaseId = LeaseId.New();
                folderLeaseIds.Add(write.WorktreePath, leaseId);
                GitRevision? headSha = !string.IsNullOrWhiteSpace(wt.Worktree.HeadSha)
                    ? new GitRevision(wt.Worktree.HeadSha)
                    : null;
                entries.Add(new TaskFolderRepoEntry(
                    spec.ProjectId, spec.RepositoryId.Trim(), spec.RepoSlug, wt.WorktreePath, leaseId,
                    PrNumber: null, HeadSha: headSha, BaseSha: headSha, ActiveRoundKey: null,
                    VerificationState: VerificationState.Pending, MergeOrder: spec.MergeOrder, IsMerged: false));
            }

            // An earlier path may have been taken over while a later checkout was running.
            foreach (var (worktree, write) in created)
                await _leaseManager.RequireValidLeaseAsync(write, worktree.WorktreePath, cancellationToken: ct).ConfigureAwait(false);

            var now = _timeProvider.GetUtcNow();
            var descriptor = new TaskFolderDescriptor(
                request.WorkItemId, request.WorkspaceId, request.SandboxId, taskPath, request.MergePolicy,
                LeaseId.New(), Array.AsReadOnly(entries.OrderBy(e => e.MergeOrder).ToArray()), now, now);

            persisting = true;
            // Neither a crash nor a failed handoff may leave a path-based cleanup target.
            saved = await _store.TryCreateProvisioningAsync(descriptor, ct).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            var rollback = await RollbackProvisionAsync(taskPath, taskDirectoryExisted, created, writes).ConfigureAwait(false);
            if (!persisting && ex is ArgumentException or IOException or InvalidOperationException)
                return NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.ValidationFailed,
                    $"Failed to provision task folder '{taskId}': {ex.Message}{rollback}");
            if (rollback is not null)
                ex.Data["TaskFolderRollback"] = rollback;
            throw;
        }
        if (!saved.IsSuccess)
        {
            var rollback = await RollbackProvisionAsync(taskPath, taskDirectoryExisted, created, writes).ConfigureAwait(false);
            return rollback is null ? saved : NoeResult<TaskFolderDescriptor>.Failure(
                saved.Error.Code, saved.Error.Message + rollback);
        }

        // Persistence committed. Replace the rollback grants with the requested folder
        // leases without surrendering any path between the two owners.
        try
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
            async Task ConfirmOwnershipAsync(IReadOnlyList<WorktreeMutationLease> grants, Action validateGrants)
            {
                var validated = false;
                var confirmed = await _store.UpdateRecordAsync(request.WorkItemId, current =>
                {
                    if (current.Provisioned is not null || current.Folder.CombinedLeaseId != saved.Value.CombinedLeaseId ||
                        current.Folder.FolderPath != saved.Value.FolderPath ||
                        !current.Folder.Repositories.SequenceEqual(saved.Value.Repositories))
                        return current;
                    validateGrants();
                    validated = true;
                    // Persist the exact grants. After a restart, their fence tokens tell a lapsed
                    // grant apart from one that a takeover superseded, even after it has left.
                    return current with { Provisioned = true, Grants = StoredTaskFolder.ToGrants(grants) };
                }, timeout.Token).ConfigureAwait(false);
                if (!validated || confirmed?.Provisioned != true || confirmed.Folder.CombinedLeaseId != saved.Value.CombinedLeaseId)
                    throw new WorktreeLeaseException(WorktreeLeaseFailure.Conflict,
                        $"Task folder '{taskId}' changed during lease handoff. Reconcile worktree ownership.");
            }

            _activeLeases[request.WorkItemId] = await _leaseManager.CompleteProvisioningAsync(
                writes, folderLeaseIds, request.LeaseMode, ConfirmOwnershipAsync, timeout.Token).ConfigureAwait(false);
            return saved;
        }
        catch (Exception ex) when (ex is WorktreeLeaseException or OperationCanceledException)
        {
            return NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.Conflict,
                $"Task folder '{taskId}' was saved but its leases could not be transferred: {ex.Message}");
        }
        finally
        {
            await writes.DisposeAsync().ConfigureAwait(false);
        }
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

            // A release restores the recorded grants, so record these before they replace the previous ones.
            var grants = StoredTaskFolder.ToGrants(group.Leases);
            var bound = false;
            string? unbound = null;
            try
            {
                var saved = await _store.UpdateRecordAsync(workItemId, current =>
                    current.ReleaseId is null && current.Folder.CombinedLeaseId == folder.CombinedLeaseId
                        ? current with { Grants = grants } : current, ct).ConfigureAwait(false);
                bound = ReferenceEquals(saved?.Grants, grants);
            }
            catch (InvalidOperationException ex) when (ex is not WorktreeLeaseException)
            {
                unbound = ex.Message;
            }
            finally
            {
                if (!bound)
                    await group.DisposeAsync().ConfigureAwait(false);
            }
            if (!bound)
                return NoeResult<WorktreeLeaseGroup>.Failure(NoeErrorCode.Conflict,
                    unbound ?? $"Task folder '{workItemId.Value}' changed or is being released.");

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
        if (existing.ReleaseId is not null && existing.ReleaseExpiresAtUtc <= _timeProvider.GetUtcNow())
        {
            // An interrupted release left an expired claim. Take it over with every ownership check below.
            if (!await _store.TryRecoverReleaseClaimAsync(workItemId, existing.Version, null, _timeProvider.GetUtcNow(), ct)
                    .ConfigureAwait(false))
                return NoeResult<bool>.Failure(NoeErrorCode.Conflict, "Task folder changed or is already being released.");
            existing = await _store.GetRecordAsync(workItemId, ct).ConfigureAwait(false);
            if (existing is null)
                return NoeResult<bool>.Failure(NoeErrorCode.NotFound, $"Task folder '{workItemId.Value}' was not found.");
        }
        if (existing.Provisioned is null)
            return NoeResult<bool>.Failure(NoeErrorCode.Conflict,
                "Cleanup incomplete. Task folder ownership is unconfirmed. Reconcile worktree ownership before release.");
        if (existing.ReleaseBlocker(_timeProvider.GetUtcNow()) is { } blocked)
            return NoeResult<bool>.Failure(blocked);

        var cleanup = cleanupWorktrees && existing.Provisioned.Value;
        if (cleanup && (_gitFolders is null || _gitFolders.GetTaskPath(workItemId.Value) != existing.Folder.FolderPath))
            return NoeResult<bool>.Failure(NoeErrorCode.Conflict, "The configured Git root does not match the provisioned task folder.");
        if (cleanup && _leaseManager is null)
            return NoeResult<bool>.Failure(NoeErrorCode.CapabilityNotSupported,
                "WorktreeMutationLeaseManager is required to verify worktree ownership before cleanup.");

        // Keep the path bound until Git finishes. A delayed release must never
        // dispose the replacement's grants or delete its descriptor.
        var releaseId = Guid.NewGuid();
        NoeError? refused = null;
        var claimed = await _store.UpdateRecordAsync(workItemId, current =>
        {
            if (current.ReleaseId is not null || current.Version != existing.Version || current.Provisioned != existing.Provisioned ||
                current.Folder.CombinedLeaseId != existing.Folder.CombinedLeaseId)
                return current;
            // Check the merge evidence in the same write that claims the release.
            var now = _timeProvider.GetUtcNow();
            refused = current.ReleaseBlocker(now);
            return refused is null ? current with { ReleaseId = releaseId, ReleaseExpiresAtUtc = now + ReleaseClaimTtl } : current;
        }, ct).ConfigureAwait(false);
        if (refused is not null)
            return NoeResult<bool>.Failure(refused);
        if (claimed?.ReleaseId != releaseId)
            return NoeResult<bool>.Failure(NoeErrorCode.Conflict, "Task folder changed or is already being released.");

        var deleted = false;
        var ownership = claimed.Provisioned;
        var grants = new RecordedGrants(claimed.Grants);
        try
        {
            if (cleanup)
            {
                await RemoveOwnedWorktreesAsync(claimed, releaseId, forceCleanup, grants, ct).ConfigureAwait(false);
                ownership = false;
            }
            deleted = await _store.TryFinishReleaseAsync(workItemId, releaseId, ct).ConfigureAwait(false);
            if (!deleted)
                return NoeResult<bool>.Failure(NoeErrorCode.Conflict, "Task folder release claim changed.");
            await ReleaseRemainingLeasesAsync(workItemId, claimed.Provisioned == true ? grants.Value.Values : [])
                .ConfigureAwait(false);
            return NoeResult<bool>.Success(true);
        }
        catch (Exception ex) when (ex is IOException or InvalidOperationException or UnauthorizedAccessException)
        {
            // Keep ownership through a lapsed TTL, another reader or a failed Git command, so a retry
            // restores the same grants. Only a grant that a later holder superseded loses the folder.
            if (ex is WorktreeLeaseException && cleanup && await OwnershipLostAsync(claimed.Folder, grants.Value).ConfigureAwait(false))
            {
                ownership = null;
                _activeLeases.TryRemove(workItemId, out _);
            }
            return NoeResult<bool>.Failure(NoeErrorCode.Conflict, $"Failed to clean up task folder worktrees: {ex.Message}");
        }
        finally
        {
            if (!deleted)
                await _store.UpdateRecordAsync(workItemId, live => live.ReleaseId == releaseId
                    ? live with { ReleaseId = null, ReleaseExpiresAtUtc = null, Provisioned = ownership } : live,
                    CancellationToken.None).ConfigureAwait(false);
        }
    }

    /// <summary>
    /// Clears a release claim that an interrupted release left behind, so the folder can be released again with
    /// every ownership check. Only a claim of the reviewed record version is cleared, and only once it has expired
    /// or when <paramref name="expectedReleaseId"/> names it. Claims persisted without an expiry must be named.
    /// </summary>
    public async Task<NoeResult<bool>> RecoverReleaseClaimAsync(
        WorkItemId workItemId,
        Guid expectedVersion,
        Guid? expectedReleaseId = null,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (await _store.TryRecoverReleaseClaimAsync(workItemId, expectedVersion, expectedReleaseId, _timeProvider.GetUtcNow(), ct)
                .ConfigureAwait(false))
            return NoeResult<bool>.Success(true);
        return await _store.GetRecordAsync(workItemId, ct).ConfigureAwait(false) is null
            ? NoeResult<bool>.Failure(NoeErrorCode.NotFound, $"Task folder '{workItemId.Value}' was not found.")
            : NoeResult<bool>.Failure(NoeErrorCode.Conflict,
                "The release claim is still live, was already cleared, or the folder changed since it was reviewed.");
    }

    /// <summary>
    /// For a folder whose worktree ownership is unconfirmed or was lost to another holder. After the worktrees were
    /// reconciled externally, the folder stops owning them: a later release deletes only the descriptor and never
    /// touches a worktree on disk. Refused unless <paramref name="expectedVersion"/> is the live record version, and
    /// while a release claim or any merge evidence is outstanding.
    /// </summary>
    public async Task<NoeResult<bool>> DisownWorktreesAsync(WorkItemId workItemId, Guid expectedVersion, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (await _store.TryDisownWorktreesAsync(workItemId, expectedVersion, _timeProvider.GetUtcNow(), ct).ConfigureAwait(false))
        {
            _activeLeases.TryRemove(workItemId, out _);
            return NoeResult<bool>.Success(true);
        }
        var record = await _store.GetRecordAsync(workItemId, ct).ConfigureAwait(false);
        if (record is null)
            return NoeResult<bool>.Failure(NoeErrorCode.NotFound, $"Task folder '{workItemId.Value}' was not found.");
        return NoeResult<bool>.Failure(record.ReleaseBlocker(_timeProvider.GetUtcNow()) ?? new NoeError(NoeErrorCode.Conflict,
            "Only an unconfirmed folder of the reviewed version, with no release in progress, can disown its worktrees."));
    }

    private async Task RemoveOwnedWorktreesAsync(StoredTaskFolder record, Guid releaseId, bool force,
        RecordedGrants grants, CancellationToken ct)
    {
        var folder = record.Folder;
        var manager = new GitWorktreeManager(new GitProcessRunner(), _cloneLocks, _leaseManager);
        var targets = new List<(string Path, WorktreeMutationLease Grant)>();
        foreach (var repo in folder.Repositories)
        {
            var location = _gitFolders!.GetRepoPath(folder.WorkItemId.Value, repo.RelativePath);
            SymlinkGuard.EnsureNoEscapingSymlinks(_gitFolders.Root, location);
            var path = WorktreePath.Canonicalize(location);
            // An earlier attempt already removed this worktree. Nothing is left on disk to protect.
            if (!Directory.Exists(path))
                continue;
            targets.Add((path, await RecordedGrantAsync(grants.Value, repo, path, ct).ConfigureAwait(false)));
        }

        if (targets.Count > 0)
        {
            // Never clean up by path alone. A lapsed TTL or a restart does not forfeit the folder's grants,
            // but any later grant or removal recorded on a path does.
            var held = await _leaseManager!.RestoreAsync(targets.Select(t => t.Grant), ct).ConfigureAwait(false);
            var repositories = new List<string>(targets.Count);
            foreach (var (path, _) in targets)
            {
                if (!force && await manager.GetDirtyStateAsync(path, ct).ConfigureAwait(false) is { IsDirty: true } dirty)
                    throw new WorktreeDirtyException(path, dirty);
                repositories.Add(await manager.GetRepositoryRootAsync(path, ct).ConfigureAwait(false));
            }
            // Finish every read-only check before a reader becomes a writer.
            if (Directory.EnumerateFileSystemEntries(folder.FolderPath).Except(targets.Select(t => t.Path)).Any())
                throw new IOException("The task folder contains entries outside the claimed worktrees.");

            var writes = held;
            if (held.Leases.Any(l => l.Mode == LeaseMode.Read))
            {
                writes = await _leaseManager.UpgradeForRemovalAsync(held, ct).ConfigureAwait(false);
                // Record the writers before using them, so a retry here or after a restart restores them.
                var upgraded = grants.Value.SetItems(writes.Leases.Select(l => KeyValuePair.Create(l.WorktreePath, l)));
                var saved = await _store.UpdateRecordAsync(folder.WorkItemId, live => live.ReleaseId == releaseId
                    ? live with { Grants = upgraded } : live, CancellationToken.None).ConfigureAwait(false);
                if (saved?.ReleaseId != releaseId)
                {
                    await writes.DisposeAsync().ConfigureAwait(false);
                    throw new InvalidOperationException("Task folder release claim changed during cleanup.");
                }
                grants.Value = upgraded;
                _activeLeases[folder.WorkItemId] = writes;
            }
            for (var i = 0; i < targets.Count; i++)
                await manager.RemoveAsync(repositories[i], targets[i].Path, force, writes.For(targets[i].Path), ct)
                    .ConfigureAwait(false);
        }
        if (Directory.Exists(folder.FolderPath))
            Directory.Delete(folder.FolderPath, recursive: false);
    }

    /// <summary>The folder's grants as recorded so far during one release.</summary>
    private sealed class RecordedGrants(ImmutableDictionary<string, WorktreeMutationLease> value)
    {
        public ImmutableDictionary<string, WorktreeMutationLease> Value { get; set; } = value;
    }

    private async Task<WorktreeMutationLease> RecordedGrantAsync(ImmutableDictionary<string, WorktreeMutationLease> grants,
        TaskFolderRepoEntry repo, string path, CancellationToken ct)
    {
        if (grants.TryGetValue(path, out var grant))
            return grant;
        // Older records hold only the lease ID. Without its fence token, a reclaimed grant cannot be
        // told apart from a takeover that has left, so adopt the grant only while it is still recorded.
        if (repo.LeaseId is { } id && !string.IsNullOrEmpty(id.Value) &&
            await _leaseManager!.FindLeaseAsync(path, id.Value, ct).ConfigureAwait(false) is { } recorded)
            return recorded;
        throw new WorktreeLeaseException(WorktreeLeaseFailure.Conflict,
            $"No recorded grant proves that the task folder still owns '{path}'. Reconcile worktree ownership.");
    }

    // True only when a later grant or removal superseded a grant on a worktree that still exists.
    // A probe that cannot decide keeps ownership: every retry restores the grants again first.
    private async Task<bool> OwnershipLostAsync(TaskFolderDescriptor folder, ImmutableDictionary<string, WorktreeMutationLease> grants)
    {
        try
        {
            foreach (var repo in folder.Repositories)
            {
                var path = WorktreePath.Canonicalize(_gitFolders!.GetRepoPath(folder.WorkItemId.Value, repo.RelativePath));
                if (Directory.Exists(path) && grants.TryGetValue(path, out var grant) &&
                    await _leaseManager!.CheckOwnershipAsync(grant, CancellationToken.None).ConfigureAwait(false)
                        is WorktreeLeaseFailure.NotFound or WorktreeLeaseFailure.StaleOwnerEpoch)
                    return true;
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException or InvalidOperationException)
        {
        }
        return false;
    }

    private async Task ReleaseRemainingLeasesAsync(WorkItemId workItemId, IEnumerable<WorktreeMutationLease> grants)
    {
        // The descriptor is gone. Free its grants for others, but only the exact grants it held.
        if (_leaseManager is not null)
        {
            foreach (var grant in grants)
            {
                try { await _leaseManager.ReleaseAsync(grant, CancellationToken.None).ConfigureAwait(false); }
                catch (WorktreeLeaseException) { /* Best effort. The grant expires with its TTL. */ }
            }
        }
        if (_activeLeases.TryRemove(workItemId, out var active))
        {
            try { await active.DisposeAsync().ConfigureAwait(false); }
            catch (WorktreeLeaseException) { /* Best effort. The grant expires with its TTL. */ }
        }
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

        var claimId = Guid.NewGuid();
        var batch = await _store.UpdateRecordAsync(request.WorkItemId, record =>
        {
            var prepared = PrepareBatch(record, request);
            if (prepared.OrderedBatch is not { } reservation || prepared.HasUnconfirmedMerges)
                return prepared;

            // Claim before dispatch, but never hold the store transaction across external I/O.
            var now = _timeProvider.GetUtcNow();
            if (reservation.Claim?.ExpiresAtUtc > now)
                return prepared;
            if (prepared.ReconciliationRequired ||
                (reservation.Claim is { PendingSubmissionRecorded: false } && reservation.PendingSubmission is null))
                return reservation.Claim is null ? prepared : prepared with
                {
                    ReconciliationRequired = true,
                    OrderedBatch = reservation with { Claim = null }
                };

            // A takeover can replay the same PR, but a negative response cannot disprove
            // the previous worker's submission. Persist that uncertainty before replay.
            var claim = new OrderedMergeClaim(claimId, now.AddMinutes(5)) { PendingSubmissionRecorded = true };
            return prepared with
            {
                ReconciliationRequired = reservation.PendingSubmission is not null,
                OrderedBatch = reservation with { Claim = claim }
            };
        }, ct).ConfigureAwait(false);
        if (batch is null)
            return NoeResult<TaskFolderMergeOutcome>.Failure(NoeErrorCode.NotFound, $"Task folder '{request.WorkItemId.Value}' was not found.");

        try
        {
            return await ExecuteBatchAsync(batch, request, mergeExecutor, claimId, ct).ConfigureAwait(false);
        }
        finally
        {
            if (batch.OrderedBatch?.Claim?.Id == claimId)
            {
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
                await _store.UpdateRecordAsync(request.WorkItemId, current =>
                    current.OrderedBatch is { } held && held.Claim?.Id == claimId && !current.HasUnconfirmedMerges
                        ? current with
                        {
                            ReconciliationRequired = current.ReconciliationRequired || held.PendingSubmission is not null,
                            OrderedBatch = held with { Claim = null }
                        }
                        : current, timeout.Token).ConfigureAwait(false);
            }
        }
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
        if (record.HasUnconfirmedMerges || record.ReconciliationRequired)
            return record;

        var ordered = record.Folder.MergePolicy == StackMergePolicy.AllOrNone;
        // Persist missing membership before even a read-only observation can consume
        // the last unfinished reservation. Never infer membership from an edited folder.
        if (record.OrderedBatch is not null || (ordered && record.ActiveBatchId is not null))
            return MatchesOrderedBatch(record) ? record : record with { ReconciliationRequired = true };

        var remaining = record.Folder.Repositories.Where(r => !r.IsMerged).ToArray();
        if (remaining.Length == 0 || (ordered && remaining.Any(r => !IsReadyForMerge(r, out _))))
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

        return progress == record.Progress ? record : record with
        {
            Progress = progress,
            OrderedBatch = ordered ? new OrderedMergeBatch(batchId, [.. record.Folder.Repositories.OrderBy(r => r.MergeOrder)]) : null
        };
    }

    private async Task<NoeResult<TaskFolderMergeOutcome>> ExecuteBatchAsync(
        StoredTaskFolder batch, TaskFolderMergeRequest request, IMergeExecutor mergeExecutor, Guid claimId, CancellationToken ct)
    {
        var current = batch;
        var folder = batch.Folder;
        var ordered = folder.MergePolicy == StackMergePolicy.AllOrNone;
        var activeBatch = batch.ActiveBatchId;
        // Only the worker which just took over an expired submission can retry it.
        // A subsequent pass with the sticky flag can only make read-only observations.
        var replay = batch.OrderedBatch?.Claim?.Id == claimId ? batch.OrderedBatch.PendingSubmission : null;
        var invalidBatch = batch.ReconciliationRequired && replay is null;
        // Observe outstanding external work before testing readiness for any new submission.
        var remaining = folder.Repositories.Where(r => !r.IsMerged)
            .OrderByDescending(r => IsQueued(batch.Progress.GetValueOrDefault(r.ProjectId)))
            .ThenBy(r => r.MergeOrder).ToArray();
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

        bool OwnsReservation(StoredTaskFolder record) =>
            record.OrderedBatch is { } reservation &&
            (!record.ReconciliationRequired || (replay is not null && reservation.PendingSubmission == replay)) &&
            reservation.HeldBy(claimId, _timeProvider.GetUtcNow()) &&
            reservation.BatchId == activeBatch && !reservation.OriginalMembers.IsDefaultOrEmpty &&
            reservation.OriginalMembers.SequenceEqual(batch.OrderedBatch!.OriginalMembers);

        async Task<NoeResult<TaskFolderMergeOutcome>?> TryStopOrderedAsync(FailedTaskRepoPr failed, int index)
        {
            // A late enrollment can arrive even after a previous worker's claim expired.
            // Compare the entire decision snapshot and consume our claim in the same write.
            var expected = current;
            var repo = remaining[index];
            NoeResult<TaskFolderMergeOutcome>? decision = null;
            var saved = await _store.UpdateRecordAsync(folder.WorkItemId, live =>
            {
                current = live;
                folder = live.Folder;
                if (live.HasUnconfirmedMerges || live.ReconciliationRequired)
                    decision = Finish(TaskFolderMergeStatus.ReconciliationRequired, "Another merge needs reconciliation.");
                else if (ConcurrentLanding(live, repo, batch.Progress.GetValueOrDefault(repo.ProjectId)) is { } landed)
                    merged.Add(landed);
                else if (live.Progress.Values.Any(IsQueued))
                    decision = Finish(TaskFolderMergeStatus.PendingMergeQueue, "Waiting for merge queue confirmation.");
                else if (!OwnsReservation(live) || live.Version != expected.Version ||
                    (live.OrderedBatch?.PendingSubmission is { } pendingSubmission &&
                     pendingSubmission != new OrderedSubmission(claimId, repo.ProjectId)))
                    decision = Finish(TaskFolderMergeStatus.ReconciliationRequired, "Ordered merge reservation changed before stopping.");
                else
                {
                    decision = StopOrdered(failed, index);
                    return live with { OrderedBatch = live.OrderedBatch! with { Claim = null, PendingSubmission = null } };
                }
                return live;
            }, ct).ConfigureAwait(false);
            return saved is null
                ? Finish(TaskFolderMergeStatus.ReconciliationRequired, "Task folder disappeared during merge.")
                : decision; // A confirmed concurrent landing continues the batch.
        }

        if (batch.HasUnconfirmedMerges)
            return Finish(TaskFolderMergeStatus.ReconciliationRequired, "A merged member has no matching confirmed merge receipt.");

        if (ordered && activeBatch is { } batchId)
        {
            foreach (var repo in folder.Repositories.Where(r => r.IsMerged).OrderBy(r => r.MergeOrder))
            {
                if (batch.Progress[repo.ProjectId].BatchId == batchId)
                    merged.Add(ConfirmedPr(repo, batch.Progress[repo.ProjectId].Outcome!));
            }
        }

        if (!invalidBatch && batch.OrderedBatch?.Claim is { } claim && claim.Id != claimId)
            return Finish(TaskFolderMergeStatus.PendingMergeQueue, "Another worker is processing this ordered batch.");

        if (ordered && !batch.ReconciliationRequired && merged.Count == 0 && !batch.Progress.Values.Any(IsQueued) &&
            remaining.Any(r => !IsReadyForMerge(r, out _)))
        {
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
            var progress = batch.Progress.GetValueOrDefault(repo.ProjectId);
            var queued = IsQueued(progress);
            if (replay is not null && replay.ProjectId != repo.ProjectId)
                return Finish(TaskFolderMergeStatus.ReconciliationRequired, "The outstanding submission needs reconciliation.");
            // A read-only observation is safe even when the batch can no longer submit.
            // Replaying through a plain executor is still a submission.
            if (invalidBatch && !(queued && mergeExecutor is IQueuedMergeReconciler))
                break;
            if (queued && mergeExecutor is not IQueuedMergeReconciler &&
                (!IsReadyForMerge(repo, out _) || (ordered && remaining.Any(r => !IsReadyForMerge(r, out _)))))
            {
                pending = true;
                skipped.Add(Skip(repo, "Waiting for a read-only merge queue observation."));
                if (ordered)
                    break;
                continue;
            }
            if (!queued && !ordered && !IsReadyForMerge(repo, out var reason))
            {
                skipped.Add(Skip(repo, reason!));
                continue;
            }

            if (ordered && !invalidBatch)
            {
                // Recheck every submission, including the first one after a restart.
                var latest = await _store.GetRecordAsync(folder.WorkItemId, ct).ConfigureAwait(false);
                if (latest is null)
                    return Finish(TaskFolderMergeStatus.ReconciliationRequired, "Task folder disappeared during merge.");
                current = latest;
                folder = latest.Folder;
                if (latest.HasUnconfirmedMerges)
                    return Finish(TaskFolderMergeStatus.ReconciliationRequired, "Another merge needs reconciliation.");
                if (ConcurrentLanding(latest, repo, progress) is { } landed)
                {
                    merged.Add(landed);
                    continue;
                }
                if (!queued && latest.Progress.Values.Any(IsQueued))
                    return Finish(TaskFolderMergeStatus.PendingMergeQueue, "Waiting for merge queue confirmation.");
                if (!OwnsReservation(latest) || (queued && latest.Progress.GetValueOrDefault(repo.ProjectId) != progress))
                    return Finish(TaskFolderMergeStatus.ReconciliationRequired, "Original ordered batch reservation changed.");
                if (!queued && CheckRemainingBatch(latest.OrderedBatch!, batch, latest, repo) is { } invalid)
                {
                    if (await TryStopOrderedAsync(invalid, i).ConfigureAwait(false) is { } stopped)
                        return stopped;
                    continue;
                }
            }

            if (progress is null || !folder.Repositories.Contains(repo))
                return Finish(TaskFolderMergeStatus.ReconciliationRequired, $"PR changed before merging {repo.RepositoryId}.");

            if (queued && (!progress.Matches(repo) || repo.BaseSha is null))
                return Finish(TaskFolderMergeStatus.ReconciliationRequired, "Queued PR identity changed.");

            var mergeRequest = BuildMergeRequest(request, repo, progress.BaseBranch);
            var submitting = ordered && !(queued && mergeExecutor is IQueuedMergeReconciler);
            if (submitting)
            {
                // Bind dispatch to the exact snapshot checked above. A lost response must
                // leave durable evidence even if this process never runs its finally block.
                var submission = new OrderedSubmission(claimId, repo.ProjectId);
                var marked = await _store.UpdateRecordAsync(folder.WorkItemId, live =>
                    live.Version == current.Version && OwnsReservation(live) && live.OrderedBatch!.PendingSubmission == replay
                        ? live with { OrderedBatch = live.OrderedBatch with { PendingSubmission = submission } }
                        : live, ct).ConfigureAwait(false);
                if (marked?.OrderedBatch?.PendingSubmission != submission)
                    return Finish(TaskFolderMergeStatus.ReconciliationRequired, "Ordered merge reservation changed before submission.");
                current = marked;
            }
            var observedVersion = current.Version;
            var (result, removed) = await ExecuteOrReconcileAsync(mergeExecutor, mergeRequest, queued, ct).ConfigureAwait(false);
            var outcome = result.IsSuccess ? result.Value : null;
            if (outcome is not null && (!MergeConfirmation.Matches(outcome, repo.PrNumber, repo.HeadSha, repo.ActiveRoundKey) ||
                (outcome.Status == MergeStatus.Merged && !IsMergeSucceeded(outcome)) ||
                (removed && outcome.Status is MergeStatus.Merged or MergeStatus.EnqueuedInMergeQueue)))
            {
                return Finish(TaskFolderMergeStatus.ReconciliationRequired,
                    $"Missing merge commit or mismatched PR identity for {repo.RepositoryId}#{repo.PrNumber}.");
            }

            // A lost response (including NeedsYou) cannot prove that the PR did not land.
            // Claim release preserves the dispatch marker. Observers keep the queue receipt.
            var uncertain = outcome is null
                ? result.Error?.Code is not (NoeErrorCode.Conflict or NoeErrorCode.PolicyDenied)
                : outcome.Status is not (MergeStatus.Merged or MergeStatus.EnqueuedInMergeQueue or
                    MergeStatus.BaseMoved or MergeStatus.BlockedByProtectedPath or MergeStatus.BlockedByChecks or
                    MergeStatus.BlockedByPolicy or MergeStatus.Conflict);
            if (uncertain)
            {
                if (!submitting && !current.ReconciliationRequired)
                    await _store.UpdateRecordAsync(folder.WorkItemId, live => live.Version == observedVersion
                        ? live with { ReconciliationRequired = true } : live, CancellationToken.None).ConfigureAwait(false);
                return Finish(TaskFolderMergeStatus.ReconciliationRequired,
                    $"Reconcile the merge outcome for {repo.RepositoryId}#{repo.PrNumber}.");
            }

            // A blocked replay does not undo an existing queue receipt.
            if (submitting && queued && outcome?.Status is not (MergeStatus.Merged or MergeStatus.EnqueuedInMergeQueue))
                outcome = progress.Outcome;
            if (outcome is not null && (outcome.Status is MergeStatus.Merged or MergeStatus.EnqueuedInMergeQueue || removed))
            {
                // Once the external side effect is confirmed, finish this write even if the caller cancels.
                // Only the live submitting claim can settle its marker.
                var (updated, applied) = await RecordOutcomeAsync(folder.WorkItemId, repo, progress, outcome,
                    requiredClaim: ordered && !invalidBatch ? claimId : null, observedVersion, submitting).ConfigureAwait(false);
                current = updated ?? current;
                folder = current.Folder;
                if (!applied)
                    return Finish(TaskFolderMergeStatus.ReconciliationRequired,
                        $"PR or claim changed during merge of {repo.RepositoryId}#{repo.PrNumber}. Reconcile the original result.");
                if (outcome.Status == MergeStatus.Merged)
                    merged.Add(ConfirmedPr(repo, outcome));
                if (current.ReconciliationRequired && !invalidBatch)
                    return Finish(TaskFolderMergeStatus.ReconciliationRequired, "Reconcile the original ordered batch before continuing.");
                if (outcome.Status == MergeStatus.Merged)
                    continue;
            }

            if (invalidBatch)
                continue; // Finish observing any other enrollments before reporting the inconsistency.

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

            var failed = new FailedTaskRepoPr(
                repo.ProjectId, repo.RepositoryId, repo.MergeOrder, repo.PrNumber!.Value, repo.HeadSha!.Value,
                outcome?.Status, result.Error,
                outcome is null ? $"{result.Error?.Code}: {result.Error?.Message}" : $"{outcome.Status}: {outcome.Reason}",
                outcome);
            if (ordered)
            {
                if (await TryStopOrderedAsync(failed, i).ConfigureAwait(false) is { } stopped)
                    return stopped;
            }
            else
                failure ??= failed;
        }

        if (invalidBatch || current.ReconciliationRequired)
            return Finish(TaskFolderMergeStatus.ReconciliationRequired, "The original ordered batch needs reconciliation.");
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

    private static MergedTaskRepoPr? ConcurrentLanding(
        StoredTaskFolder current, TaskFolderRepoEntry repo, TaskRepoMergeProgress? expected)
    {
        if (current.Progress.TryGetValue(repo.ProjectId, out var saved) && saved.BatchId == expected?.BatchId &&
            saved.Outcome is { Status: MergeStatus.Merged } landed && saved.Matches(repo) &&
            current.Folder.Repositories.Any(r => r.IsMerged && r.MergeOrder == repo.MergeOrder && StoredTaskFolder.SamePr(r, repo)))
            return ConfirmedPr(repo, landed);
        return null;
    }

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

    private static bool MatchesOrderedBatch(StoredTaskFolder record)
    {
        if (record.Folder.MergePolicy != StackMergePolicy.AllOrNone || record.OrderedBatch is not { } batch ||
            batch.OriginalMembers.IsDefaultOrEmpty || batch.OriginalMembers.Length != record.Folder.Repositories.Count)
            return false;

        var members = record.Folder.Repositories.OrderBy(r => r.MergeOrder);
        var unfinished = false;
        foreach (var (original, live) in batch.OriginalMembers.Zip(members))
        {
            if (original is null || !StoredTaskFolder.SamePr(original, live) || original.MergeOrder != live.MergeOrder ||
                !record.Progress.TryGetValue(live.ProjectId, out var saved) || string.IsNullOrEmpty(saved.BaseBranch) ||
                (original.IsMerged ? !live.IsMerged : saved.BatchId != batch.BatchId))
                return false;
            // Only the first unfinished member may be enrolled. Later members
            // cannot have landed unless they predate this batch.
            if (unfinished && !original.IsMerged && (live.IsMerged || IsQueued(saved)))
                return false;
            unfinished |= !live.IsMerged;
        }
        return true;
    }

    private static FailedTaskRepoPr? CheckRemainingBatch(
        OrderedMergeBatch reservation, StoredTaskFolder expected, StoredTaskFolder current, TaskFolderRepoEntry next)
    {
        var members = current.Folder.Repositories.ToDictionary(r => r.ProjectId);
        foreach (var repo in reservation.OriginalMembers)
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
        if (current.Folder.MergePolicy != expected.Folder.MergePolicy || members.Count != reservation.OriginalMembers.Length)
            return Invalidated(next, "Ordered batch membership or policy changed.");
        return null;
    }

    private async Task<(StoredTaskFolder? Record, bool Applied)> RecordOutcomeAsync(
        WorkItemId workItemId, TaskFolderRepoEntry expected, TaskRepoMergeProgress progress, MergeOutcome outcome,
        Guid? requiredClaim, Guid observedVersion, bool submitting)
    {
        var applied = false;
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var updated = await _store.UpdateRecordAsync(workItemId, current =>
        {
            if (requiredClaim is { } id
                ? current.OrderedBatch?.HeldBy(id, _timeProvider.GetUtcNow()) != true
                : current.Version != observedVersion)
                return current;
            if (submitting && (requiredClaim is null ||
                current.OrderedBatch?.PendingSubmission != new OrderedSubmission(requiredClaim.Value, expected.ProjectId)))
                return current;
            var repos = current.Folder.Repositories.ToArray();
            var index = Array.FindIndex(repos, r => r.ProjectId == expected.ProjectId);
            if (index < 0 || !StoredTaskFolder.SamePr(expected, repos[index]) || repos[index].IsMerged || current.HasUnconfirmedMerges ||
                current.Progress.GetValueOrDefault(expected.ProjectId) != progress)
                return current;

            var confirmed = IsMergeSucceeded(outcome);
            repos[index] = repos[index] with { IsMerged = confirmed };
            var reservation = current.OrderedBatch;
            if (submitting)
                reservation = reservation! with { PendingSubmission = null };
            // Preserve matching evidence even if another caller edited the merge order.
            // Only an intact reservation can close the ordered batch.
            var complete = repos.All(r => r.IsMerged);
            var reconcile = current.ReconciliationRequired || (reservation is not null &&
                (repos[index].MergeOrder != expected.MergeOrder || (complete && !MatchesOrderedBatch(current))));
            applied = true;
            return current with
            {
                ReconciliationRequired = reconcile,
                OrderedBatch = complete && !reconcile ? null : reservation,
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

    private async Task<string?> RollbackProvisionAsync(string taskPath, bool taskDirectoryExisted,
        IReadOnlyList<(TaskRepoWorktree Worktree, WorktreeMutationLease Write)> created, WorktreeLeaseGroup leases)
    {
        // Cleanup must outlive the caller's cancellation, but cannot wait indefinitely.
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var errors = new List<string>();
        // CreateAsync returned the exact worktrees this attempt added. Never enumerate
        // the task root for removal targets, as it may contain unrelated work.
        var worktrees = new GitWorktreeManager(new GitProcessRunner(), _cloneLocks, _leaseManager);
        foreach (var (worktree, write) in created.Reverse())
        {
            try
            {
                // RemoveAsync checks the original live grant and its fence token in the
                // same CAS that reserves removal, even after a later holder has left.
                await worktrees.RemoveAsync(worktree.Repository, worktree.WorktreePath,
                    lease: write, cancellationToken: timeout.Token).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                errors.Add($"worktree cleanup failed ({worktree.WorktreePath}): {ex.Message}");
            }
        }
        try
        {
            await leases.DisposeAsync().AsTask().WaitAsync(timeout.Token).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            errors.Add($"lease release failed ({string.Join(", ", leases.Leases.Select(l => l.LeaseId))}): {ex.Message}");
        }
        try
        {
            if (!taskDirectoryExisted && Directory.Exists(taskPath) && !Directory.EnumerateFileSystemEntries(taskPath).Any())
                Directory.Delete(taskPath, recursive: false);
        }
        catch (Exception ex)
        {
            errors.Add($"task directory cleanup failed ({taskPath}): {ex.Message}");
        }
        return errors.Count == 0 ? null :
            $" Rollback incomplete for {taskPath}. {string.Join(". ", errors)}";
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
        if (request.LeaseMode is not (LeaseMode.Read or LeaseMode.Write))
            return new NoeError(NoeErrorCode.ValidationFailed, "Unknown lease mode.");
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
