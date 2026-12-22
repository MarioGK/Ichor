using System.Globalization;
using Noe.Abstractions.Agents;
using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.Agents.Stacks;

/// <summary>
/// Coordinates multi-repository task folder merges (<see cref="StackMergePolicy.AllOrNone"/> and
/// <see cref="StackMergePolicy.Independent"/>) with fenced ordered claims, merge queue reconciliation,
/// and non-atomic partial-failure revert-PR generation.
/// </summary>
internal sealed class TaskFolderMergeCoordinator(
    ITaskFolderStore store,
    TimeProvider timeProvider)
{
    public async Task<NoeResult<TaskFolderMergeOutcome>> ExecuteMergeAsync(
        TaskFolderMergeRequest request,
        IMergeExecutor mergeExecutor,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        ArgumentNullException.ThrowIfNull(request);
        ArgumentNullException.ThrowIfNull(mergeExecutor);

        if (string.IsNullOrEmpty(request.WorkItemId.Value))
            return NoeResult<TaskFolderMergeOutcome>.Failure(NoeErrorCode.ValidationFailed, "WorkItemId is required.");
        if (string.IsNullOrEmpty(request.PolicyDigest.Value))
            return NoeResult<TaskFolderMergeOutcome>.Failure(NoeErrorCode.ValidationFailed, "PolicyDigest is required.");

        var claimId = Guid.NewGuid();
        var batch = await store.UpdateRecordAsync(request.WorkItemId, record =>
        {
            var prepared = PrepareBatch(record, request);
            if (prepared.OrderedBatch is not { } reservation || prepared.HasUnconfirmedMerges)
                return prepared;

            // Claim before dispatch, but never hold the store transaction across external I/O.
            var now = timeProvider.GetUtcNow();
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
                await store.UpdateRecordAsync(request.WorkItemId, current =>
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
        if (remaining.Length == 0 || (ordered && remaining.Any(r => !TaskFolderValidator.IsReadyForMerge(r, out _))))
            return record;

        // Reserve every member before the first external call. Completed batches have no
        // unfinished members, so their merge commits cannot leak into a later batch's reverts.
        var progress = record.Progress;
        var batchId = record.ActiveBatchId ?? Guid.NewGuid();
        foreach (var repo in remaining)
        {
            if (string.IsNullOrEmpty(progress.GetValueOrDefault(repo.ProjectId)?.BaseBranch) && TaskFolderValidator.IsReadyForMerge(repo, out _))
                progress = progress.SetItem(repo.ProjectId, new TaskRepoMergeProgress(
                    batchId, TaskFolderValidator.ResolveBaseBranch(request, repo.ProjectId)));
        }

        return progress == record.Progress ? record : record with
        {
            Progress = progress,
            OrderedBatch = ordered
                ? new OrderedMergeBatch(batchId, [.. TaskFolderValidator.OrderByMergeOrder(record.Folder.Repositories)])
                : null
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
                folder, summary, timeProvider.GetUtcNow()));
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
            reservation.HeldBy(claimId, timeProvider.GetUtcNow()) &&
            reservation.BatchId == activeBatch && !reservation.OriginalMembers.IsDefaultOrEmpty &&
            reservation.OriginalMembers.SequenceEqual(batch.OrderedBatch!.OriginalMembers);

        async Task<NoeResult<TaskFolderMergeOutcome>?> TryStopOrderedAsync(FailedTaskRepoPr failed, int index)
        {
            // A late enrollment can arrive even after a previous worker's claim expired.
            // Compare the entire decision snapshot and consume our claim in the same write.
            var expected = current;
            var repo = remaining[index];
            NoeResult<TaskFolderMergeOutcome>? decision = null;
            var saved = await store.UpdateRecordAsync(folder.WorkItemId, live =>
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
            var orderedRepos = TaskFolderValidator.OrderByMergeOrder(folder.Repositories);
            for (var rIdx = 0; rIdx < orderedRepos.Count; rIdx++)
            {
                var repo = orderedRepos[rIdx];
                if (repo.IsMerged && batch.Progress[repo.ProjectId].BatchId == batchId)
                    merged.Add(ConfirmedPr(repo, batch.Progress[repo.ProjectId].Outcome!));
            }
        }

        if (!invalidBatch && batch.OrderedBatch?.Claim is { } claim && claim.Id != claimId)
            return Finish(TaskFolderMergeStatus.PendingMergeQueue, "Another worker is processing this ordered batch.");

        if (ordered && !batch.ReconciliationRequired && merged.Count == 0 && !batch.Progress.Values.Any(IsQueued) &&
            remaining.Any(r => !TaskFolderValidator.IsReadyForMerge(r, out _)))
        {
            foreach (var repo in remaining)
            {
                TaskFolderValidator.IsReadyForMerge(repo, out var reason);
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
                (!TaskFolderValidator.IsReadyForMerge(repo, out _) || (ordered && remaining.Any(r => !TaskFolderValidator.IsReadyForMerge(r, out _)))))
            {
                pending = true;
                skipped.Add(Skip(repo, "Waiting for a read-only merge queue observation."));
                if (ordered)
                    break;
                continue;
            }
            if (!queued && !ordered && !TaskFolderValidator.IsReadyForMerge(repo, out var reason))
            {
                skipped.Add(Skip(repo, reason!));
                continue;
            }

            if (ordered && !invalidBatch)
            {
                // Recheck every submission, including the first one after a restart.
                var latest = await store.GetRecordAsync(folder.WorkItemId, ct).ConfigureAwait(false);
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
                var marked = await store.UpdateRecordAsync(folder.WorkItemId, live =>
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
                    await store.UpdateRecordAsync(folder.WorkItemId, live => live.Version == observedVersion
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

        var members = TaskFolderValidator.OrderByMergeOrder(record.Folder.Repositories);
        var unfinished = false;
        for (var i = 0; i < batch.OriginalMembers.Length; i++)
        {
            var original = batch.OriginalMembers[i];
            var live = members[i];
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
        var liveRepos = current.Folder.Repositories;
        if (current.Folder.MergePolicy != expected.Folder.MergePolicy)
            return Invalidated(next, "Ordered batch policy changed.");

        for (var i = 0; i < reservation.OriginalMembers.Length; i++)
        {
            var repo = reservation.OriginalMembers[i];
            var completed = repo.IsMerged || repo.MergeOrder < next.MergeOrder;

            // Repositories are normally stored in MergeOrder, matching OriginalMembers index-for-index.
            TaskFolderRepoEntry? live = i < liveRepos.Count && liveRepos[i].ProjectId == repo.ProjectId
                ? liveRepos[i]
                : FindByProjectId(liveRepos, repo.ProjectId);

            if (live is null || live.IsMerged != completed ||
                !StoredTaskFolder.SamePr(repo, live) || live.MergeOrder != repo.MergeOrder)
                return Invalidated(repo, "Ordered batch member changed before submission.");
            if (completed)
                continue;
            if (current.Progress.GetValueOrDefault(repo.ProjectId) != expected.Progress[repo.ProjectId])
                return Invalidated(repo, "Ordered batch reservation changed before submission.");
            if (!TaskFolderValidator.IsReadyForMerge(live, out var reason))
                return Invalidated(repo, reason!);
        }

        if (liveRepos.Count != reservation.OriginalMembers.Length)
            return Invalidated(next, "Ordered batch membership changed.");

        return null;
    }

    private static TaskFolderRepoEntry? FindByProjectId(IReadOnlyList<TaskFolderRepoEntry> repos, ProjectId projectId)
    {
        for (var i = 0; i < repos.Count; i++)
        {
            if (repos[i].ProjectId == projectId)
                return repos[i];
        }

        return null;
    }

    private async Task<(StoredTaskFolder? Record, bool Applied)> RecordOutcomeAsync(
        WorkItemId workItemId, TaskFolderRepoEntry expected, TaskRepoMergeProgress progress, MergeOutcome outcome,
        Guid? requiredClaim, Guid observedVersion, bool submitting)
    {
        var applied = false;
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var updated = await store.UpdateRecordAsync(workItemId, current =>
        {
            if (requiredClaim is { } id
                ? current.OrderedBatch?.HeldBy(id, timeProvider.GetUtcNow()) != true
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
                    UpdatedAtUtc = timeProvider.GetUtcNow()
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
            timeProvider.GetUtcNow());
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

    private static bool IsMergeSucceeded(MergeOutcome outcome) =>
        outcome.Status == MergeStatus.Merged && MergeConfirmation.IsCommit(outcome.MergeCommitSha);
}
