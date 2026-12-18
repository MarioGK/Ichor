using System.Collections.Immutable;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Data.Sqlite;
using Noe.Contracts.Agents;
using Noe.Git.Worktrees;
using Noe.Primitives;

namespace Noe.Agents.Stacks;

/// <summary>Per-PR progress. An unfinished member identifies the active ordered batch.</summary>
public sealed record TaskRepoMergeProgress(Guid BatchId, string BaseBranch, MergeOutcome? Outcome = null)
{
    // Older receipts are nested in the member's JSON and contain only PR, head and round.
    public ProjectId? ProjectId { get; init; }
    public string? RepositoryId { get; init; }
    public GitRevision? BaseSha { get; init; }

    internal bool Matches(TaskFolderRepoEntry member) =>
        ((ProjectId is null && RepositoryId is null && BaseSha is null) ||
         (ProjectId == member.ProjectId && RepositoryId == member.RepositoryId && BaseSha == member.BaseSha)) &&
        Outcome is { } outcome && MergeConfirmation.Matches(outcome, member.PrNumber, member.HeadSha, member.ActiveRoundKey);
}

internal sealed record OrderedMergeClaim(Guid Id, DateTimeOffset ExpiresAtUtc)
{
    // Older workers could dispatch without persisting a submission marker.
    public bool PendingSubmissionRecorded { get; init; }
}

internal sealed record OrderedSubmission(Guid ClaimId, ProjectId ProjectId);

internal sealed record OrderedMergeBatch(Guid BatchId, ImmutableArray<TaskFolderRepoEntry> OriginalMembers)
{
    public OrderedMergeClaim? Claim { get; init; }
    public OrderedSubmission? PendingSubmission { get; init; }

    public bool HeldBy(Guid id, DateTimeOffset now) =>
        Claim is { } claim && claim.Id == id && claim.ExpiresAtUtc > now;
}

/// <summary>
/// Persisted alongside the public descriptor. Provisioned is null while ownership is unconfirmed or after
/// another holder superseded a grant, false for descriptor-only registrations (or worktrees disowned after
/// reconciliation) and true after lease handoff.
/// </summary>
public sealed record StoredTaskFolder(TaskFolderDescriptor Folder, bool? Provisioned)
{
    public ImmutableDictionary<ProjectId, TaskRepoMergeProgress> Progress { get; init; } =
        ImmutableDictionary<ProjectId, TaskRepoMergeProgress>.Empty;
    // Changes on every write, including claim updates within the same clock tick.
    public Guid Version { get; internal init; } = Guid.NewGuid();
    /// <summary>The release in progress. An operator names it to recover a claim left by a crashed release.</summary>
    public Guid? ReleaseId { get; internal init; }
    /// <summary>When another release may reclaim the claim. Null on older claims, which only explicit recovery clears.</summary>
    public DateTimeOffset? ReleaseExpiresAtUtc { get; internal init; }
    /// <summary>
    /// The folder's current worktree grants by canonical path. A release, even after a restart, restores these
    /// instead of cleaning up by path, and treats any later grant or removal on a path as a lost worktree.
    /// </summary>
    internal ImmutableDictionary<string, WorktreeMutationLease> Grants { get; init; } = NoGrants;
    public bool ReconciliationRequired { get; init; }
    internal OrderedMergeBatch? OrderedBatch { get; init; }
    internal bool InvalidProgress { get; init; }

    // Store callbacks and callers can retain the supplied IReadOnlyList and mutate
    // its backing list. Freeze it before validation and share only immutable snapshots.
    internal static TaskFolderDescriptor Snapshot(TaskFolderDescriptor folder) =>
        folder.Repositories is ImmutableArray<TaskFolderRepoEntry>
            ? folder
            : folder with { Repositories = folder.Repositories.ToImmutableArray() };

    public Guid? ActiveBatchId => Folder.Repositories
        .Where(r => !r.IsMerged)
        .Select(r => Progress.GetValueOrDefault(r.ProjectId)?.BatchId)
        .FirstOrDefault(id => id.HasValue);

    internal static bool SamePr(TaskFolderRepoEntry expected, TaskFolderRepoEntry actual) =>
        expected.ProjectId == actual.ProjectId && expected.RepositoryId == actual.RepositoryId &&
        expected.PrNumber == actual.PrNumber && expected.HeadSha == actual.HeadSha &&
        expected.BaseSha == actual.BaseSha && expected.ActiveRoundKey == actual.ActiveRoundKey;

    private bool Confirmed(TaskFolderRepoEntry member) =>
        Progress.TryGetValue(member.ProjectId, out var saved) && saved.Matches(member) &&
        saved.Outcome is { Status: MergeStatus.Merged } merged && MergeConfirmation.IsCommit(merged.MergeCommitSha);

    internal bool HasUnconfirmedMerges => InvalidProgress || Folder.Repositories.Any(r => r.IsMerged && !Confirmed(r));

    internal static NoeError UnconfirmedMerge => new(NoeErrorCode.ValidationFailed,
        "A matching confirmed merge outcome is required to mark a PR merged.");

    internal static readonly ImmutableDictionary<string, WorktreeMutationLease> NoGrants =
        ImmutableDictionary.Create<string, WorktreeMutationLease>(StringComparer.Ordinal);

    // Grants carry the canonical path their manager keyed them by.
    internal static ImmutableDictionary<string, WorktreeMutationLease> ToGrants(IEnumerable<WorktreeMutationLease> leases) =>
        NoGrants.SetItems(leases.Select(l => KeyValuePair.Create(l.WorktreePath, l)));

    /// <summary>
    /// Why the record must outlive a release. Deleting it would erase the only evidence of a merge that may
    /// still land: an unconfirmed receipt, a pending or claimed submission, an unfinished batch or a queued PR.
    /// </summary>
    internal NoeError? ReleaseBlocker(DateTimeOffset now)
    {
        string? reason = null;
        if (HasUnconfirmedMerges)
            reason = "A merged repository has no matching confirmed merge receipt.";
        else if (ReconciliationRequired)
            reason = "The merge results need reconciliation.";
        else if (OrderedBatch is { } batch && (batch.PendingSubmission is not null || (batch.Claim is { } claim &&
            (claim.ExpiresAtUtc > now || !claim.PendingSubmissionRecorded))))
            reason = "An ordered merge submission is in flight or unconfirmed.";
        else if (ActiveBatchId is not null || (OrderedBatch is { } open && (open.OriginalMembers.IsDefault ||
            open.OriginalMembers.Any(m => !m.IsMerged && !Folder.Repositories.Any(r => r.IsMerged && SamePr(m, r))))))
            reason = "A merge batch is unfinished.";
        else if (Progress.Values.Any(p => p.Outcome?.Status == MergeStatus.EnqueuedInMergeQueue))
            reason = "A PR is waiting in the merge queue.";
        return reason is null ? null :
            new(NoeErrorCode.Conflict, $"{reason} Finish or reconcile the merge before releasing the task folder.");
    }

    internal NoeError? ValidateUpdate(StoredTaskFolder next)
    {
        if (ReferenceEquals(next, this))
            return null;
        // During a release, only the claimant's bookkeeping may change: the grants that replaced the
        // folder's readers for removal, or the claim cleared together with the resulting ownership.
        if (ReleaseId is not null && next != (this with { Grants = next.Grants }) &&
            next != (this with { ReleaseId = null, ReleaseExpiresAtUtc = null, Provisioned = next.Provisioned }))
            return new(NoeErrorCode.Conflict, "Task folder release is in progress.");
        if (next.Folder.WorkItemId != Folder.WorkItemId)
            return new(NoeErrorCode.ValidationFailed, "TaskFolder update cannot alter WorkItemId.");
        if (ReconciliationRequired && !next.ReconciliationRequired)
            return new(NoeErrorCode.Conflict, "Only explicit reconciliation can clear a reconciliation requirement.");
        if (OrderedBatch?.PendingSubmission is not null && next.Version != Version)
            return new(NoeErrorCode.Conflict, "Cannot overwrite a pending submission with a different record version.");
        if (next.HasUnconfirmedMerges)
            return UnconfirmedMerge;
        if ((next.ReconciliationRequired || next.OrderedBatch?.PendingSubmission is not null) && next.Folder.Repositories.Count == 0)
            return new(NoeErrorCode.Conflict, "Reconcile the ordered batch before removing its last member.");

        var active = ActiveBatchId;
        var hasConfirmedMember = false;
        foreach (var member in Folder.Repositories)
        {
            if (!Progress.TryGetValue(member.ProjectId, out var saved))
                continue;
            var queued = saved.Outcome?.Status == MergeStatus.EnqueuedInMergeQueue;
            var completed = member.IsMerged && saved.BatchId == active;
            if (!queued && !completed)
                continue;

            hasConfirmedMember |= completed;
            var replacement = next.Folder.Repositories.FirstOrDefault(r => r.ProjectId == member.ProjectId);
            if (replacement is null || !SamePr(member, replacement) || member.MergeOrder != replacement.MergeOrder ||
                !next.Progress.TryGetValue(member.ProjectId, out var progress) || saved.BatchId != progress.BatchId ||
                saved.BaseBranch != progress.BaseBranch ||
                (member.IsMerged && (!replacement.IsMerged || saved != progress)) ||
                (queued && !progress.Matches(replacement)))
                return new(NoeErrorCode.Conflict, $"Cannot replace or remove {member.RepositoryId} during an active merge batch.");
        }
        // The last unfinished reservation anchors the batch across restarts. It must
        // complete with a receipt, even when other members have already landed.
        if (hasConfirmedMember && next.ActiveBatchId != active &&
            Folder.Repositories.Any(r => !r.IsMerged && Progress.GetValueOrDefault(r.ProjectId)?.BatchId == active &&
                !next.Folder.Repositories.Any(n => n.IsMerged && SamePr(r, n))))
            return new(NoeErrorCode.Conflict, "Cannot discard the unfinished merge batch.");
        return null;
    }

    internal StoredTaskFolder ApplyUpdate(Func<StoredTaskFolder, StoredTaskFolder> mutate)
    {
        var next = mutate(this);
        if (ReferenceEquals(next, this))
            return this;
        next = next with { Folder = Snapshot(next.Folder) };
        if (ValidateUpdate(next) is { } error)
            throw new InvalidOperationException(error.Message);
        return next with { Version = Guid.NewGuid() };
    }

    internal StoredTaskFolder ClearReconciliation(Guid expectedVersion)
    {
        if (!ReconciliationRequired || Version != expectedVersion || ReleaseId is not null ||
            HasUnconfirmedMerges || OrderedBatch?.Claim is not null)
            return this;
        return this with
        {
            Version = Guid.NewGuid(),
            ReconciliationRequired = false,
            OrderedBatch = OrderedBatch is null || ActiveBatchId is null ? null : OrderedBatch with { PendingSubmission = null }
        };
    }

    /// <summary>Clears a claim of the reviewed version that has expired, or that the operator names.</summary>
    internal StoredTaskFolder RecoverReleaseClaim(Guid expectedVersion, Guid? expectedReleaseId, DateTimeOffset now) =>
        ReleaseId is { } claim && Version == expectedVersion &&
        (expectedReleaseId is { } named ? named == claim : ReleaseExpiresAtUtc <= now)
            ? this with { Version = Guid.NewGuid(), ReleaseId = null, ReleaseExpiresAtUtc = null }
            : this;

    /// <summary>
    /// Only after the worktrees were reconciled externally: the folder stops owning them, so a release deletes
    /// the descriptor alone. Never while a release or any merge evidence is outstanding.
    /// </summary>
    internal StoredTaskFolder Disown(Guid expectedVersion, DateTimeOffset now) =>
        Provisioned is null && Version == expectedVersion && ReleaseId is null && ReleaseBlocker(now) is null
            ? this with { Version = Guid.NewGuid(), Provisioned = false, Grants = NoGrants }
            : this;

    internal StoredTaskFolder WithFolder(TaskFolderDescriptor updated)
    {
        updated = Snapshot(updated);
        var progress = Progress;
        foreach (var previous in Folder.Repositories)
        {
            if (!progress.TryGetValue(previous.ProjectId, out var saved))
                continue;
            var next = updated.Repositories.FirstOrDefault(r => r.ProjectId == previous.ProjectId);
            if (next is null || !SamePr(previous, next))
            {
                // A replacement may still occupy an unfinished batch slot, but never inherits a result.
                progress = previous.IsMerged || next is null
                    ? progress.Remove(previous.ProjectId)
                    : progress.SetItem(previous.ProjectId, new TaskRepoMergeProgress(saved.BatchId, string.Empty));
            }
        }
        return this with { Folder = updated, Progress = progress };
    }
}

/// <summary>
/// Persistence seam for <see cref="TaskFolderService"/> (in-memory default; SQLite <c>task_folders</c> implementation plugs in here).
/// </summary>
public interface ITaskFolderStore
{
    Task<StoredTaskFolder?> GetRecordAsync(WorkItemId workItemId, CancellationToken ct);
    Task<StoredTaskFolder?> UpdateRecordAsync(WorkItemId workItemId, Func<StoredTaskFolder, StoredTaskFolder> mutate, CancellationToken ct);
    /// <summary>Only after explicitly reconciling the external results for the reviewed record version.</summary>
    Task<bool> TryClearReconciliationRequiredAsync(WorkItemId workItemId, Guid expectedVersion, CancellationToken ct) =>
        Task.FromResult(false);
    /// <summary>
    /// Clears the release claim of the reviewed record version when it has expired at <paramref name="now"/>, or when
    /// <paramref name="expectedReleaseId"/> names it. Claims persisted without an expiry need the explicit name.
    /// </summary>
    Task<bool> TryRecoverReleaseClaimAsync(WorkItemId workItemId, Guid expectedVersion, Guid? expectedReleaseId,
        DateTimeOffset now, CancellationToken ct) => Task.FromResult(false);
    /// <summary>
    /// Only after reconciling unconfirmed worktree ownership externally: marks the reviewed record as owning no
    /// worktrees. Refused during a release and while any merge evidence is outstanding.
    /// </summary>
    Task<bool> TryDisownWorktreesAsync(WorkItemId workItemId, Guid expectedVersion, DateTimeOffset now, CancellationToken ct) =>
        Task.FromResult(false);
    Task<TaskFolderDescriptor?> GetAsync(WorkItemId workItemId, CancellationToken ct);
    Task<IReadOnlyList<TaskFolderDescriptor>> ListByWorkspaceAsync(WorkspaceId workspaceId, CancellationToken ct);
    Task<NoeResult<TaskFolderDescriptor>> TryCreateAsync(TaskFolderDescriptor descriptor, CancellationToken ct, bool provisioned = false);
    /// <summary>Persist with unknown ownership until the provisioning grants have been exchanged.</summary>
    Task<NoeResult<TaskFolderDescriptor>> TryCreateProvisioningAsync(TaskFolderDescriptor descriptor, CancellationToken ct) =>
        Task.FromResult(NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.CapabilityNotSupported,
            "The task folder store cannot persist unconfirmed worktree ownership."));
    Task<TaskFolderDescriptor?> UpdateAsync(WorkItemId workItemId, Func<TaskFolderDescriptor, TaskFolderDescriptor> mutate, CancellationToken ct);
    Task<bool> DeleteAsync(WorkItemId workItemId, CancellationToken ct);
    /// <summary>Delete only the descriptor claimed for this release.</summary>
    Task<bool> TryFinishReleaseAsync(WorkItemId workItemId, Guid releaseId, CancellationToken ct) =>
        Task.FromResult(false);
}

/// <summary>
/// Thread-safe in-memory <see cref="ITaskFolderStore"/> enforcing unique <c>WorkItemId</c> and
/// unique <c>(SandboxId, FolderPath)</c> constraints.
/// </summary>
public sealed class InMemoryTaskFolderStore : ITaskFolderStore
{
    private readonly Lock _gate;
    private readonly Dictionary<WorkItemId, StoredTaskFolder> _byWorkItem;

    public InMemoryTaskFolderStore() : this(new Lock(), []) { }

    private InMemoryTaskFolderStore(Lock gate, Dictionary<WorkItemId, StoredTaskFolder> records)
    {
        _gate = gate;
        _byWorkItem = records;
    }

    /// <summary>Opens another store instance over the same records and atomic update lock.</summary>
    public InMemoryTaskFolderStore OpenSession() => new(_gate, _byWorkItem);

    public async Task<TaskFolderDescriptor?> GetAsync(WorkItemId workItemId, CancellationToken ct) =>
        (await GetRecordAsync(workItemId, ct).ConfigureAwait(false))?.Folder;

    public Task<StoredTaskFolder?> GetRecordAsync(WorkItemId workItemId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            return Task.FromResult(_byWorkItem.GetValueOrDefault(workItemId));
        }
    }

    public Task<IReadOnlyList<TaskFolderDescriptor>> ListByWorkspaceAsync(WorkspaceId workspaceId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            IReadOnlyList<TaskFolderDescriptor> items = _byWorkItem.Values.Select(r => r.Folder)
                .Where(f => f.WorkspaceId == workspaceId)
                .OrderBy(f => f.WorkItemId.Value, StringComparer.Ordinal)
                .ToArray();
            return Task.FromResult(items);
        }
    }

    public Task<NoeResult<TaskFolderDescriptor>> TryCreateAsync(TaskFolderDescriptor descriptor, CancellationToken ct, bool provisioned = false) =>
        TryCreateCoreAsync(descriptor, ct, provisioned);

    public Task<NoeResult<TaskFolderDescriptor>> TryCreateProvisioningAsync(TaskFolderDescriptor descriptor, CancellationToken ct) =>
        TryCreateCoreAsync(descriptor, ct, null);

    private Task<NoeResult<TaskFolderDescriptor>> TryCreateCoreAsync(TaskFolderDescriptor descriptor, CancellationToken ct, bool? provisioned)
    {
        ct.ThrowIfCancellationRequested();
        ArgumentNullException.ThrowIfNull(descriptor);
        descriptor = StoredTaskFolder.Snapshot(descriptor);
        if (descriptor.Repositories.Any(r => r.IsMerged))
            return Task.FromResult(NoeResult<TaskFolderDescriptor>.Failure(StoredTaskFolder.UnconfirmedMerge));
        lock (_gate)
        {
            if (_byWorkItem.ContainsKey(descriptor.WorkItemId))
            {
                return Task.FromResult(NoeResult<TaskFolderDescriptor>.Failure(
                    NoeErrorCode.Conflict,
                    $"Task folder for work item '{descriptor.WorkItemId.Value}' already exists."));
            }

            if (_byWorkItem.Values.Any(f =>
                f.Folder.SandboxId == descriptor.SandboxId &&
                string.Equals(f.Folder.FolderPath, descriptor.FolderPath, StringComparison.Ordinal)))
            {
                return Task.FromResult(NoeResult<TaskFolderDescriptor>.Failure(
                    NoeErrorCode.Conflict,
                    $"Task folder path '{descriptor.FolderPath}' is already bound on sandbox '{descriptor.SandboxId.Value}'."));
            }

            _byWorkItem[descriptor.WorkItemId] = new StoredTaskFolder(descriptor, provisioned);
            return Task.FromResult(NoeResult<TaskFolderDescriptor>.Success(descriptor));
        }
    }

    public async Task<TaskFolderDescriptor?> UpdateAsync(
        WorkItemId workItemId, Func<TaskFolderDescriptor, TaskFolderDescriptor> mutate, CancellationToken ct) =>
        (await UpdateRecordAsync(workItemId, current => current.WithFolder(mutate(current.Folder)), ct)
            .ConfigureAwait(false))?.Folder;

    public Task<StoredTaskFolder?> UpdateRecordAsync(
        WorkItemId workItemId,
        Func<StoredTaskFolder, StoredTaskFolder> mutate,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        ArgumentNullException.ThrowIfNull(mutate);
        if (_gate.IsHeldByCurrentThread)
            throw new InvalidOperationException("A task folder mutation cannot start another mutation.");
        lock (_gate)
        {
            if (!_byWorkItem.TryGetValue(workItemId, out var existing))
                return Task.FromResult<StoredTaskFolder?>(null);

            var updated = existing.ApplyUpdate(mutate);
            if (!_byWorkItem.TryGetValue(workItemId, out var live) || live.Version != existing.Version ||
                (live.ReconciliationRequired && !updated.ReconciliationRequired))
                throw new InvalidOperationException("Task folder changed during mutation.");
            _byWorkItem[workItemId] = updated;
            return Task.FromResult<StoredTaskFolder?>(updated);
        }
    }

    public Task<bool> TryClearReconciliationRequiredAsync(WorkItemId workItemId, Guid expectedVersion, CancellationToken ct) =>
        ReplaceAsync(workItemId, record => record.ClearReconciliation(expectedVersion), ct);

    public Task<bool> TryRecoverReleaseClaimAsync(WorkItemId workItemId, Guid expectedVersion, Guid? expectedReleaseId,
        DateTimeOffset now, CancellationToken ct) =>
        ReplaceAsync(workItemId, record => record.RecoverReleaseClaim(expectedVersion, expectedReleaseId, now), ct);

    public Task<bool> TryDisownWorktreesAsync(WorkItemId workItemId, Guid expectedVersion, DateTimeOffset now, CancellationToken ct) =>
        ReplaceAsync(workItemId, record => record.Disown(expectedVersion, now), ct);

    private Task<bool> ReplaceAsync(WorkItemId workItemId, Func<StoredTaskFolder, StoredTaskFolder> change, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            if (!_byWorkItem.TryGetValue(workItemId, out var existing))
                return Task.FromResult(false);
            var updated = change(existing);
            _byWorkItem[workItemId] = updated;
            return Task.FromResult(!ReferenceEquals(existing, updated));
        }
    }

    public Task<bool> DeleteAsync(WorkItemId workItemId, CancellationToken ct) =>
        DeleteCoreAsync(workItemId, null, ct);

    public Task<bool> TryFinishReleaseAsync(WorkItemId workItemId, Guid releaseId, CancellationToken ct) =>
        DeleteCoreAsync(workItemId, releaseId, ct);

    private Task<bool> DeleteCoreAsync(WorkItemId workItemId, Guid? releaseId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            // A claimed release was checked for merge evidence, and nothing can add any while it holds the claim.
            return Task.FromResult(_byWorkItem.TryGetValue(workItemId, out var record) &&
                record.Provisioned is not null && record.ReleaseId == releaseId &&
                (releaseId is not null || record.ReleaseBlocker(DateTimeOffset.MinValue) is null) &&
                _byWorkItem.Remove(workItemId));
        }
    }
}

/// <summary>
/// SQLite-backed <see cref="ITaskFolderStore"/> aligned with the <c>task_folders</c> table schema.
/// </summary>
public sealed class SqliteTaskFolderStore : ITaskFolderStore, IDisposable
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    private readonly string _connectionString;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private volatile bool _initialized;

    public SqliteTaskFolderStore(string connectionString)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(connectionString);
        _connectionString = connectionString;
    }

    public async Task<TaskFolderDescriptor?> GetAsync(WorkItemId workItemId, CancellationToken ct) =>
        (await GetRecordAsync(workItemId, ct).ConfigureAwait(false))?.Folder;

    public async Task<StoredTaskFolder?> GetRecordAsync(WorkItemId workItemId, CancellationToken ct)
    {
        await EnsureSchemaAsync(ct).ConfigureAwait(false);
        await using var conn = await OpenAsync(ct).ConfigureAwait(false);
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT work_item_id, workspace_id, sandbox_id, folder_path, merge_policy,
                   combined_lease_id, repositories_json, created_at_ms, updated_at_ms
            FROM task_folders
            WHERE work_item_id = $id;
            """;
        cmd.Parameters.AddWithValue("$id", workItemId.Value);
        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        return await reader.ReadAsync(ct).ConfigureAwait(false) ? ReadRecord(reader) : null;
    }

    public async Task<IReadOnlyList<TaskFolderDescriptor>> ListByWorkspaceAsync(WorkspaceId workspaceId, CancellationToken ct)
    {
        await EnsureSchemaAsync(ct).ConfigureAwait(false);
        await using var conn = await OpenAsync(ct).ConfigureAwait(false);
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT work_item_id, workspace_id, sandbox_id, folder_path, merge_policy,
                   combined_lease_id, repositories_json, created_at_ms, updated_at_ms
            FROM task_folders
            WHERE workspace_id = $workspaceId
            ORDER BY work_item_id ASC;
            """;
        cmd.Parameters.AddWithValue("$workspaceId", workspaceId.Value);

        var items = new List<TaskFolderDescriptor>();
        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        while (await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            items.Add(ReadRecord(reader).Folder);
        }

        return items;
    }

    public Task<NoeResult<TaskFolderDescriptor>> TryCreateAsync(TaskFolderDescriptor descriptor, CancellationToken ct, bool provisioned = false) =>
        TryCreateCoreAsync(descriptor, ct, provisioned);

    public Task<NoeResult<TaskFolderDescriptor>> TryCreateProvisioningAsync(TaskFolderDescriptor descriptor, CancellationToken ct) =>
        TryCreateCoreAsync(descriptor, ct, null);

    private async Task<NoeResult<TaskFolderDescriptor>> TryCreateCoreAsync(TaskFolderDescriptor descriptor, CancellationToken ct, bool? provisioned)
    {
        ArgumentNullException.ThrowIfNull(descriptor);
        descriptor = StoredTaskFolder.Snapshot(descriptor);
        if (descriptor.Repositories.Any(r => r.IsMerged))
            return NoeResult<TaskFolderDescriptor>.Failure(StoredTaskFolder.UnconfirmedMerge);
        await EnsureSchemaAsync(ct).ConfigureAwait(false);
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            await using var conn = await OpenAsync(ct).ConfigureAwait(false);
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = """
                INSERT INTO task_folders (
                    work_item_id, workspace_id, sandbox_id, folder_path, merge_policy,
                    combined_lease_id, repositories_json, created_at_ms, updated_at_ms)
                VALUES (
                    $workItemId, $workspaceId, $sandboxId, $folderPath, $mergePolicy,
                    $combinedLeaseId, $reposJson, $createdAtMs, $updatedAtMs);
                """;
            BindParameters(cmd, new StoredTaskFolder(descriptor, provisioned));
            try
            {
                await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
                return NoeResult<TaskFolderDescriptor>.Success(descriptor);
            }
            catch (SqliteException ex) when (ex.SqliteErrorCode == 19) // SQLITE_CONSTRAINT
            {
                return NoeResult<TaskFolderDescriptor>.Failure(
                    NoeErrorCode.Conflict,
                    $"Task folder conflict for work item '{descriptor.WorkItemId.Value}' or path '{descriptor.FolderPath}': {ex.Message}");
            }
        }
        finally
        {
            _gate.Release();
        }
    }

    public async Task<TaskFolderDescriptor?> UpdateAsync(
        WorkItemId workItemId, Func<TaskFolderDescriptor, TaskFolderDescriptor> mutate, CancellationToken ct) =>
        (await UpdateRecordAsync(workItemId, current => current.WithFolder(mutate(current.Folder)), ct)
            .ConfigureAwait(false))?.Folder;

    public Task<StoredTaskFolder?> UpdateRecordAsync(
        WorkItemId workItemId,
        Func<StoredTaskFolder, StoredTaskFolder> mutate,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(mutate);
        return UpdateRecordCoreAsync(workItemId, record => record.ApplyUpdate(mutate), ct);
    }

    public Task<bool> TryClearReconciliationRequiredAsync(WorkItemId workItemId, Guid expectedVersion, CancellationToken ct) =>
        ReplaceAsync(workItemId, record => record.ClearReconciliation(expectedVersion), ct);

    public Task<bool> TryRecoverReleaseClaimAsync(WorkItemId workItemId, Guid expectedVersion, Guid? expectedReleaseId,
        DateTimeOffset now, CancellationToken ct) =>
        ReplaceAsync(workItemId, record => record.RecoverReleaseClaim(expectedVersion, expectedReleaseId, now), ct);

    public Task<bool> TryDisownWorktreesAsync(WorkItemId workItemId, Guid expectedVersion, DateTimeOffset now, CancellationToken ct) =>
        ReplaceAsync(workItemId, record => record.Disown(expectedVersion, now), ct);

    private async Task<bool> ReplaceAsync(WorkItemId workItemId, Func<StoredTaskFolder, StoredTaskFolder> change, CancellationToken ct)
    {
        var changed = false;
        await UpdateRecordCoreAsync(workItemId, record =>
        {
            var updated = change(record);
            changed = !ReferenceEquals(updated, record);
            return updated;
        }, ct).ConfigureAwait(false);
        return changed;
    }

    private async Task<StoredTaskFolder?> UpdateRecordCoreAsync(
        WorkItemId workItemId, Func<StoredTaskFolder, StoredTaskFolder> updateRecord, CancellationToken ct)
    {
        await EnsureSchemaAsync(ct).ConfigureAwait(false);
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            await using var conn = await OpenAsync(ct).ConfigureAwait(false);
            // BEGIN IMMEDIATE serializes the read/compare/write across store instances.
            await using var tx = conn.BeginTransaction(deferred: false);

            StoredTaskFolder? existing = null;
            await using (var select = conn.CreateCommand())
            {
                select.Transaction = tx;
                select.CommandText = """
                    SELECT work_item_id, workspace_id, sandbox_id, folder_path, merge_policy,
                           combined_lease_id, repositories_json, created_at_ms, updated_at_ms
                    FROM task_folders
                    WHERE work_item_id = $id;
                    """;
                select.Parameters.AddWithValue("$id", workItemId.Value);
                await using var reader = await select.ExecuteReaderAsync(ct).ConfigureAwait(false);
                if (await reader.ReadAsync(ct).ConfigureAwait(false))
                    existing = ReadRecord(reader);
            }

            if (existing is null)
            {
                await tx.RollbackAsync(ct).ConfigureAwait(false);
                return null;
            }

            var updated = updateRecord(existing);

            if (ReferenceEquals(updated, existing))
            {
                await tx.RollbackAsync(ct).ConfigureAwait(false);
                return existing;
            }

            await using (var update = conn.CreateCommand())
            {
                update.Transaction = tx;
                update.CommandText = """
                    UPDATE task_folders
                    SET workspace_id = $workspaceId,
                        sandbox_id = $sandboxId,
                        folder_path = $folderPath,
                        merge_policy = $mergePolicy,
                        combined_lease_id = $combinedLeaseId,
                        repositories_json = $reposJson,
                        created_at_ms = $createdAtMs,
                        updated_at_ms = $updatedAtMs
                    WHERE work_item_id = $workItemId;
                    """;
                BindParameters(update, updated);
                await update.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
            }

            await tx.CommitAsync(ct).ConfigureAwait(false);
            return updated;
        }
        finally
        {
            _gate.Release();
        }
    }

    public Task<bool> DeleteAsync(WorkItemId workItemId, CancellationToken ct) =>
        DeleteCoreAsync(workItemId, null, ct);

    public Task<bool> TryFinishReleaseAsync(WorkItemId workItemId, Guid releaseId, CancellationToken ct) =>
        DeleteCoreAsync(workItemId, releaseId, ct);

    private async Task<bool> DeleteCoreAsync(WorkItemId workItemId, Guid? releaseId, CancellationToken ct)
    {
        await EnsureSchemaAsync(ct).ConfigureAwait(false);
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            await using var conn = await OpenAsync(ct).ConfigureAwait(false);
            await using var tx = conn.BeginTransaction(deferred: false);
            if (releaseId is null)
            {
                // A direct delete has no claim that checked for merge evidence. Check it here.
                await using var select = conn.CreateCommand();
                select.Transaction = tx;
                select.CommandText = """
                    SELECT work_item_id, workspace_id, sandbox_id, folder_path, merge_policy,
                           combined_lease_id, repositories_json, created_at_ms, updated_at_ms
                    FROM task_folders
                    WHERE work_item_id = $id;
                    """;
                select.Parameters.AddWithValue("$id", workItemId.Value);
                await using var reader = await select.ExecuteReaderAsync(ct).ConfigureAwait(false);
                if (await reader.ReadAsync(ct).ConfigureAwait(false) && ReadRecord(reader).ReleaseBlocker(DateTimeOffset.MinValue) is not null)
                    return false;
            }
            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            // Check ownership in the delete itself, including direct store calls.
            cmd.CommandText = """
                DELETE FROM task_folders WHERE work_item_id = $id
                AND json_extract(repositories_json, '$[0].releaseId') IS $releaseId
                AND json_type(repositories_json, '$[0].provisioned') IN ('true', 'false')
                AND NOT EXISTS (
                    SELECT 1 FROM json_each(repositories_json) AS repo
                    WHERE json_type(repo.value, '$.provisioned') IS NOT json_type(repositories_json, '$[0].provisioned')
                );
                """;
            cmd.Parameters.AddWithValue("$id", workItemId.Value);
            cmd.Parameters.AddWithValue("$releaseId", (object?)releaseId?.ToString() ?? DBNull.Value);
            var deleted = await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false) > 0;
            await tx.CommitAsync(ct).ConfigureAwait(false);
            return deleted;
        }
        finally
        {
            _gate.Release();
        }
    }

    public void Dispose() => _gate.Dispose();

    private async Task EnsureSchemaAsync(CancellationToken ct)
    {
        if (_initialized)
            return;

        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_initialized)
                return;

            await using var conn = await OpenAsync(ct).ConfigureAwait(false);
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = """
                CREATE TABLE IF NOT EXISTS task_folders (
                    work_item_id TEXT PRIMARY KEY,
                    workspace_id TEXT NOT NULL,
                    sandbox_id TEXT NOT NULL,
                    folder_path TEXT NOT NULL,
                    merge_policy TEXT NOT NULL,
                    combined_lease_id TEXT NOT NULL,
                    repositories_json TEXT NOT NULL,
                    created_at_ms INTEGER NOT NULL,
                    updated_at_ms INTEGER NOT NULL
                );
                CREATE UNIQUE INDEX IF NOT EXISTS ux_task_folders_sandbox_path
                    ON task_folders(sandbox_id, folder_path);
                """;
            await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
            _initialized = true;
        }
        finally
        {
            _gate.Release();
        }
    }

    private async Task<SqliteConnection> OpenAsync(CancellationToken ct)
    {
        var conn = new SqliteConnection(_connectionString);
        await conn.OpenAsync(ct).ConfigureAwait(false);
        return conn;
    }

    private static void BindParameters(SqliteCommand cmd, StoredTaskFolder record)
    {
        var descriptor = record.Folder;
        // Preserve the original repositories_json array shape for older descriptor readers.
        var repositories = new JsonArray();
        foreach (var repo in descriptor.Repositories)
        {
            var node = JsonSerializer.SerializeToNode(repo, JsonOptions)!;
            node["provisioned"] = record.Provisioned;
            if (record.Progress.TryGetValue(repo.ProjectId, out var progress))
                node["mergeProgress"] = JsonSerializer.SerializeToNode(progress, JsonOptions);
            // One folder-wide snapshot, independent of which per-PR reservations survive edits.
            if (repositories.Count == 0)
                node["recordVersion"] = record.Version;
            if (repositories.Count == 0 && record.ReleaseId is { } releaseId)
                node["releaseId"] = releaseId;
            if (repositories.Count == 0 && record.ReleaseExpiresAtUtc is { } releaseExpiresAt)
                node["releaseExpiresAtUtc"] = releaseExpiresAt;
            if (repositories.Count == 0 && !record.Grants.IsEmpty)
                node["leaseGrants"] = JsonSerializer.SerializeToNode(
                    record.Grants.OrderBy(g => g.Key, StringComparer.Ordinal).Select(g => g.Value).ToArray(), JsonOptions);
            if (repositories.Count == 0 && record.OrderedBatch is { } batch)
                node["orderedBatch"] = JsonSerializer.SerializeToNode(batch, JsonOptions);
            if (repositories.Count == 0 && record.ReconciliationRequired)
                node["reconciliationRequired"] = true;
            repositories.Add(node);
        }

        cmd.Parameters.AddWithValue("$workItemId", descriptor.WorkItemId.Value);
        cmd.Parameters.AddWithValue("$workspaceId", descriptor.WorkspaceId.Value);
        cmd.Parameters.AddWithValue("$sandboxId", descriptor.SandboxId.Value);
        cmd.Parameters.AddWithValue("$folderPath", descriptor.FolderPath);
        cmd.Parameters.AddWithValue("$mergePolicy", descriptor.MergePolicy.ToString());
        cmd.Parameters.AddWithValue("$combinedLeaseId", descriptor.CombinedLeaseId.Value);
        cmd.Parameters.AddWithValue("$reposJson", repositories.ToJsonString(JsonOptions));
        cmd.Parameters.AddWithValue("$createdAtMs", descriptor.CreatedAtUtc.ToUnixTimeMilliseconds());
        cmd.Parameters.AddWithValue("$updatedAtMs", descriptor.UpdatedAtUtc.ToUnixTimeMilliseconds());
    }

    private static StoredTaskFolder ReadRecord(SqliteDataReader reader)
    {
        using var json = JsonDocument.Parse(reader.GetString(6));
        var repos = new List<TaskFolderRepoEntry>();
        var progress = ImmutableDictionary.CreateBuilder<ProjectId, TaskRepoMergeProgress>();
        OrderedMergeBatch? orderedBatch = null;
        var version = Guid.Empty;
        Guid? releaseId = null;
        DateTimeOffset? releaseExpiresAt = null;
        var grants = StoredTaskFolder.NoGrants;
        var reconciliationRequired = false;
        var invalidProgress = false;
        bool? provisioned = null;
        foreach (var node in json.RootElement.EnumerateArray())
        {
            var repo = node.Deserialize<TaskFolderRepoEntry>(JsonOptions)
                ?? throw new InvalidDataException("Invalid stored task folder repository.");
            repos.Add(repo);
            bool? owned = node.TryGetProperty("provisioned", out var managed) &&
                managed.ValueKind is JsonValueKind.True or JsonValueKind.False ? managed.GetBoolean() : null;
            if (repos.Count == 1)
                provisioned = owned;
            else if (provisioned != owned)
                provisioned = null;
            try
            {
                if (repos.Count == 1 && node.TryGetProperty("recordVersion", out var storedVersion) &&
                    (storedVersion.ValueKind != JsonValueKind.String || !storedVersion.TryGetGuid(out version)))
                    invalidProgress = true;
                if (repos.Count == 1 && node.TryGetProperty("releaseId", out var release))
                {
                    if (release.ValueKind == JsonValueKind.String && release.TryGetGuid(out var id))
                        releaseId = id;
                    else
                        invalidProgress = true;
                }
                // A malformed expiry leaves the claim to explicit recovery.
                if (repos.Count == 1 && node.TryGetProperty("releaseExpiresAtUtc", out var expires) &&
                    expires.ValueKind == JsonValueKind.String && expires.TryGetDateTimeOffset(out var expiresAt))
                    releaseExpiresAt = expiresAt;
                if (repos.Count == 1 && node.TryGetProperty("leaseGrants", out var leases))
                    grants = ReadGrants(leases);
                if (node.TryGetProperty("reconciliationRequired", out var required))
                    reconciliationRequired |= required.ValueKind != JsonValueKind.False;
                if (node.TryGetProperty("orderedBatch", out var batch))
                    orderedBatch = batch.Deserialize<OrderedMergeBatch>(JsonOptions);
                if (node.TryGetProperty("mergeProgress", out var merge))
                    progress.Add(repo.ProjectId, ReadProgress(merge));
            }
            catch (JsonException)
            {
                // Keep the original row intact. An unreadable receipt must never
                // become a confirmed merge or a fresh, unqueued reservation.
                invalidProgress = true;
            }
        }

        var folder = new TaskFolderDescriptor(
            new WorkItemId(reader.GetString(0)),
            new WorkspaceId(reader.GetString(1)),
            new SandboxId(reader.GetString(2)),
            reader.GetString(3),
            Enum.Parse<StackMergePolicy>(reader.GetString(4), ignoreCase: true),
            new LeaseId(reader.GetString(5)),
            repos.ToImmutableArray(),
            DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(7)),
            DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(8)));
        return new StoredTaskFolder(folder, provisioned)
        {
            Version = version,
            ReleaseId = releaseId,
            ReleaseExpiresAtUtc = releaseExpiresAt,
            Grants = grants,
            Progress = progress.ToImmutable(),
            OrderedBatch = orderedBatch,
            ReconciliationRequired = reconciliationRequired,
            InvalidProgress = invalidProgress
        };
    }

    // An unreadable grant proves nothing, so the folder falls back to the live record of each entry's lease ID.
    private static ImmutableDictionary<string, WorktreeMutationLease> ReadGrants(JsonElement leases)
    {
        try
        {
            var grants = leases.Deserialize<WorktreeMutationLease[]>(JsonOptions);
            return grants is null || grants.Any(g => g is null || string.IsNullOrWhiteSpace(g.LeaseId) ||
                    string.IsNullOrWhiteSpace(g.WorktreePath) || !Path.IsPathFullyQualified(g.WorktreePath) ||
                    string.IsNullOrEmpty(g.ThreadId.Value) || g.Ttl <= TimeSpan.Zero)
                ? StoredTaskFolder.NoGrants
                : StoredTaskFolder.ToGrants(grants);
        }
        catch (Exception ex) when (ex is JsonException or ArgumentException or FormatException)
        {
            return StoredTaskFolder.NoGrants;
        }
    }

    private static TaskRepoMergeProgress ReadProgress(JsonElement merge)
    {
        var saved = merge.Deserialize<TaskRepoMergeProgress>(JsonOptions)
            ?? throw new JsonException("Missing merge progress.");
        // An unsubmitted reservation has no outcome. A receipt must explicitly
        // name its status because the CLR default for MergeStatus is Merged.
        if (saved.Outcome is not { } outcome)
            return saved;
        if (!merge.TryGetProperty("outcome", out var receipt) || receipt.ValueKind != JsonValueKind.Object ||
            !receipt.TryGetProperty("status", out var status) || status.ValueKind != JsonValueKind.Number ||
            !status.TryGetInt32(out var value) || value != (int)outcome.Status || !Enum.IsDefined(outcome.Status))
            throw new JsonException("Missing or invalid merge status.");
        if (outcome.Status == MergeStatus.Merged &&
            (!receipt.TryGetProperty("mergeCommitSha", out _) || !MergeConfirmation.IsCommit(outcome.MergeCommitSha)))
            throw new JsonException("Missing or invalid merge commit.");
        return saved;
    }
}
