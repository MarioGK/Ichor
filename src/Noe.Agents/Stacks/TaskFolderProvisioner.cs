using System.Collections.Concurrent;
using System.Collections.Immutable;
using Noe.Contracts.Agents;
using Noe.Git.Guards;
using Noe.Git.Runner;
using Noe.Git.Worktrees;
using Noe.Primitives;

namespace Noe.Agents.Stacks;

/// <summary>
/// Manages multi-repository task folder worktree provisioning, combined lease acquisition/handoff,
/// rollback, and release cleanup while reusing a single <see cref="GitWorktreeManager"/> instance.
/// </summary>
internal sealed class TaskFolderProvisioner
{
    /// <summary>How long a release claim fences the folder before another release may take it over.</summary>
    private static readonly TimeSpan ReleaseClaimTtl = TimeSpan.FromMinutes(5);

    private readonly ITaskFolderStore _store;
    private readonly MultiRepoTaskFolders? _gitFolders;
    private readonly WorktreeMutationLeaseManager? _leaseManager;
    private readonly TimeProvider _timeProvider;
    private readonly TaskFolderServiceOptions _options;
    private readonly GitWorktreeManager _worktreeManager;
    private readonly ConcurrentDictionary<WorkItemId, ActiveLease> _activeLeases = new();
    private long _leasePersistOrder;

    private sealed record ActiveLease(WorktreeLeaseGroup Group, Guid RecordVersion, long PersistOrder);

    public TaskFolderProvisioner(
        ITaskFolderStore store,
        MultiRepoTaskFolders? gitFolders,
        WorktreeMutationLeaseManager? leaseManager,
        TimeProvider timeProvider,
        TaskFolderServiceOptions options,
        CloneLockRegistry cloneLocks)
    {
        _store = store;
        _gitFolders = gitFolders;
        _leaseManager = leaseManager;
        _timeProvider = timeProvider;
        _options = options;
        _worktreeManager = new GitWorktreeManager(new GitProcessRunner(), cloneLocks, leaseManager);
    }

    public WorktreeLeaseGroup? GetActiveLeaseGroup(WorkItemId workItemId) =>
        _activeLeases.TryGetValue(workItemId, out var active) ? active.Group : null;

    public async Task<NoeResult<TaskFolderDescriptor>> ProvisionFolderAsync(
        TaskFolderProvisionRequest request,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var validationError = TaskFolderValidator.ValidateProvisionRequest(request);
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
            Guid confirmedVersion = Guid.Empty;
            long confirmedOrder = 0;
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
            async Task ConfirmOwnershipAsync(IReadOnlyList<WorktreeMutationLease> grants, Action validateGrants)
            {
                var validated = false;
                long order = 0;
                var confirmed = await _store.UpdateRecordAsync(request.WorkItemId, current =>
                {
                    if (current.Provisioned is not null || current.Folder.CombinedLeaseId != saved.Value.CombinedLeaseId ||
                        current.Folder.FolderPath != saved.Value.FolderPath ||
                        !current.Folder.Repositories.SequenceEqual(saved.Value.Repositories))
                        return current;
                    validateGrants();
                    validated = true;
                    order = Interlocked.Increment(ref _leasePersistOrder);
                    // Persist the exact grants. After a restart, their fence tokens tell a lapsed
                    // grant apart from one that a takeover superseded, even after it has left.
                    return current with { Provisioned = true, Grants = StoredTaskFolder.ToGrants(grants) };
                }, timeout.Token).ConfigureAwait(false);
                if (!validated || confirmed is null || confirmed.Provisioned != true || confirmed.Folder.CombinedLeaseId != saved.Value.CombinedLeaseId)
                    throw new WorktreeLeaseException(WorktreeLeaseFailure.Conflict,
                        $"Task folder '{taskId}' changed during lease handoff. Reconcile worktree ownership.");
                confirmedVersion = confirmed.Version;
                confirmedOrder = order;
            }

            var group = await _leaseManager.CompleteProvisioningAsync(
                writes, folderLeaseIds, request.LeaseMode, ConfirmOwnershipAsync, timeout.Token).ConfigureAwait(false);
            await ReplaceActiveLeaseAsync(request.WorkItemId, group, confirmedVersion, confirmedOrder, disposeDisplaced: false).ConfigureAwait(false);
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

    public async Task<NoeResult<WorktreeLeaseGroup>> AcquireCombinedLeaseAsync(
        WorkItemId workItemId,
        ThreadId threadId,
        OwnerEpoch ownerEpoch,
        string reason,
        LeaseMode mode,
        RunId? runId,
        TimeSpan? ttl,
        TimeSpan? waitTimeout,
        CancellationToken ct)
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
            .Select(r => new WorktreeLeaseRequest(TaskFolderValidator.ResolveWorktreePath(folder, r), threadId, ownerEpoch.Value, reason)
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
            StoredTaskFolder? saved = null;
            long persistOrder = 0;
            var bound = false;
            string? unbound = null;
            try
            {
                saved = await _store.UpdateRecordAsync(workItemId, current =>
                {
                    if (current.ReleaseId is null && current.Folder.CombinedLeaseId == folder.CombinedLeaseId)
                    {
                        persistOrder = Interlocked.Increment(ref _leasePersistOrder);
                        return current with { Grants = grants };
                    }

                    return current;
                }, ct).ConfigureAwait(false);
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
            if (!bound || saved is null)
                return NoeResult<WorktreeLeaseGroup>.Failure(NoeErrorCode.Conflict,
                    unbound ?? $"Task folder '{workItemId.Value}' changed or is being released.");

            await ReplaceActiveLeaseAsync(workItemId, group, saved.Version, persistOrder, disposeDisplaced: true).ConfigureAwait(false);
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

    public async Task<NoeResult<bool>> ReleaseFolderAsync(
        WorkItemId workItemId,
        bool cleanupWorktrees,
        bool forceCleanup,
        CancellationToken ct)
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

    public async Task<NoeResult<bool>> RecoverReleaseClaimAsync(
        WorkItemId workItemId,
        Guid expectedVersion,
        Guid? expectedReleaseId,
        CancellationToken ct)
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

    public async Task<NoeResult<bool>> DisownWorktreesAsync(
        WorkItemId workItemId,
        Guid expectedVersion,
        CancellationToken ct)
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

    private async ValueTask ReplaceActiveLeaseAsync(
        WorkItemId workItemId,
        WorktreeLeaseGroup replacement,
        Guid recordVersion,
        long persistOrder,
        bool disposeDisplaced)
    {
        var candidate = new ActiveLease(replacement, recordVersion, persistOrder);
        WorktreeLeaseGroup? displaced = null;
        while (true)
        {
            if (_activeLeases.TryGetValue(workItemId, out var existing))
            {
                if (existing.PersistOrder > candidate.PersistOrder
                    || (existing.PersistOrder == candidate.PersistOrder && existing.RecordVersion == candidate.RecordVersion))
                {
                    if (disposeDisplaced && !ReferenceEquals(existing.Group, replacement))
                    {
                        await DisposeLeaseBestEffortAsync(replacement).ConfigureAwait(false);
                    }

                    return;
                }

                if (_activeLeases.TryUpdate(workItemId, candidate, existing))
                {
                    displaced = existing.Group;
                    break;
                }
            }
            else if (_activeLeases.TryAdd(workItemId, candidate))
            {
                break;
            }
        }

        if (disposeDisplaced && displaced is not null && !ReferenceEquals(displaced, replacement))
        {
            await DisposeLeaseBestEffortAsync(displaced).ConfigureAwait(false);
        }
    }

    private static async ValueTask DisposeLeaseBestEffortAsync(WorktreeLeaseGroup leaseGroup)
    {
        try
        {
            await leaseGroup.DisposeAsync().ConfigureAwait(false);
        }
        catch (WorktreeLeaseException)
        {
            // Best effort. The displaced lease was already superseded or expires with its TTL.
        }
    }

    private async Task RemoveOwnedWorktreesAsync(StoredTaskFolder record, Guid releaseId, bool force,
        RecordedGrants grants, CancellationToken ct)
    {
        var folder = record.Folder;
        var targets = new List<(string Path, WorktreeMutationLease Grant)>(folder.Repositories.Count);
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
                if (!force && await _worktreeManager.GetDirtyStateAsync(path, ct).ConfigureAwait(false) is { IsDirty: true } dirty)
                    throw new WorktreeDirtyException(path, dirty);
                repositories.Add(await _worktreeManager.GetRepositoryRootAsync(path, ct).ConfigureAwait(false));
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
                long persistOrder = 0;
                var saved = await _store.UpdateRecordAsync(folder.WorkItemId, live =>
                {
                    if (live.ReleaseId == releaseId)
                    {
                        persistOrder = Interlocked.Increment(ref _leasePersistOrder);
                        return live with { Grants = upgraded };
                    }

                    return live;
                }, CancellationToken.None).ConfigureAwait(false);
                if (saved is null || saved.ReleaseId != releaseId)
                {
                    await writes.DisposeAsync().ConfigureAwait(false);
                    throw new InvalidOperationException("Task folder release claim changed during cleanup.");
                }
                grants.Value = upgraded;
                await ReplaceActiveLeaseAsync(folder.WorkItemId, writes, saved.Version, persistOrder, disposeDisplaced: false).ConfigureAwait(false);
            }
            for (var i = 0; i < targets.Count; i++)
                await _worktreeManager.RemoveAsync(repositories[i], targets[i].Path, force, writes.For(targets[i].Path), ct)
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
            await DisposeLeaseBestEffortAsync(active.Group).ConfigureAwait(false);
        }
    }

    private async Task<string?> RollbackProvisionAsync(string taskPath, bool taskDirectoryExisted,
        IReadOnlyList<(TaskRepoWorktree Worktree, WorktreeMutationLease Write)> created, WorktreeLeaseGroup leases)
    {
        // Cleanup must outlive the caller's cancellation, but cannot wait indefinitely.
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var errors = new List<string>();
        // CreateAsync returned the exact worktrees this attempt added. Never enumerate
        // the task root for removal targets, as it may contain unrelated work.
        for (var i = created.Count - 1; i >= 0; i--)
        {
            var (worktree, write) = created[i];
            try
            {
                // RemoveAsync checks the original live grant and its fence token in the
                // same CAS that reserves removal, even after a later holder has left.
                await _worktreeManager.RemoveAsync(worktree.Repository, worktree.WorktreePath,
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
}
