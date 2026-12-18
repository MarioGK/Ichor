using Noe.Abstractions.Agents;
using Noe.Agents.Stacks;
using Noe.Contracts.Agents;
using Noe.Data;
using Noe.Git.Worktrees;
using Noe.Primitives;
using NSubstitute;

namespace Noe.UnitTests.Agents;

public sealed partial class StackedPrsTests
{
    [Fact]
    public async Task TaskFolder_LegacyShortenedBatchStaysBlockedAfterLastQueueConfirmation()
    {
        await new NoeDbInitializer(timeProvider: _time).InitializeAsync(
            Path.Combine(_temp.FullName, "folders.db"), Path.Combine(_temp.FullName, "backups"), default);
        TaskFolderMergeRequest request;
        using (var store = new SqliteTaskFolderStore(ConnectionString))
        {
            var service = new TaskFolderService(store);
            request = await CreateVerifiedPairAsync(service, StackMergePolicy.AllOrNone);
            var third = MakeRepoEntry(ProjectId.New(), "org/third", "third", 3, 3, VerificationState.Verified, request.PolicyDigest);
            await store.UpdateAsync(request.WorkItemId, f => f with { Repositories = [.. f.Repositories, third] }, default);
            var submit = new StubMergeExecutor();
            submit.ConfigurePr(1, r => MergedOutcome(r, GitRevision.New()));
            submit.ConfigurePr(2, r => NoeResult<MergeOutcome>.Success(MergedOutcome(r, GitRevision.New()).Value with
                { Status = MergeStatus.EnqueuedInMergeQueue, MergeCommitSha = null }));
            Assert.Equal(TaskFolderMergeStatus.PendingMergeQueue, (await service.ExecuteMergeAsync(request, submit)).Value.Status);
        }

        await EditStoredMembersAsync(members =>
        {
            members.RemoveAt(2);
            Assert.True(members[0]!.AsObject().Remove("orderedBatch"));
        });
        var observer = Substitute.For<IMergeExecutor, IQueuedMergeReconciler>();
        var commit = GitRevision.New();
        ((IQueuedMergeReconciler)observer).ReconcileQueuedMergeAsync(Arg.Any<MergeRequest>(), Arg.Any<CancellationToken>())
            .Returns(call => new QueuedMergeObservation(MergedOutcome(call.Arg<MergeRequest>(), commit).Value));
        using (var store = new SqliteTaskFolderStore(ConnectionString))
        {
            var observed = (await new TaskFolderService(store).ExecuteMergeAsync(request, observer)).Value;
            Assert.Equal(TaskFolderMergeStatus.ReconciliationRequired, observed.Status);
            Assert.Equal(commit, observed.AlreadyMergedPrs.Single(p => p.PrNumber == 2).MergeCommitSha);
            Assert.All(observed.UpdatedFolder.Repositories, repo => Assert.True(repo.IsMerged));
        }

        using var reopened = new SqliteTaskFolderStore(ConnectionString);
        var restarted = new TaskFolderService(reopened);
        var record = (await reopened.GetRecordAsync(request.WorkItemId, default))!;
        Assert.Null(record.ActiveBatchId);
        Assert.True(record.ReconciliationRequired);
        Assert.Equal(TaskFolderMergeStatus.ReconciliationRequired, (await restarted.ExecuteMergeAsync(request, observer)).Value.Status);
        await reopened.UpdateRecordAsync(request.WorkItemId, r => r with { ReconciliationRequired = false }, default);
        Assert.Equal(TaskFolderMergeStatus.AllMerged, (await restarted.ExecuteMergeAsync(request, observer)).Value.Status);
        await observer.DidNotReceive().ExecuteMergeAsync(Arg.Any<MergeRequest>(), Arg.Any<CancellationToken>());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task TaskFolder_EnrollmentCommittedBetweenBlockedReadAndStopPreventsReverts(bool sqlite)
    {
        using var first = sqlite ? new SqliteTaskFolderStore(ConnectionString) : null;
        using var second = sqlite ? new SqliteTaskFolderStore(ConnectionString) : null;
        var memory = sqlite ? null : new InMemoryTaskFolderStore();
        ITaskFolderStore store = first is null ? memory! : first;
        ITaskFolderStore other = second is null ? memory!.OpenSession() : second;
        var service = new TaskFolderService(store, timeProvider: _time);
        var request = await CreateVerifiedPairAsync(service, StackMergePolicy.AllOrNone);
        await InterruptAfterFirstMergeAsync(service, request);
        var id = request.WorkItemId;

        // The queue accepted B, but the first worker hasn't received the response yet.
        var enrolled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var deliver = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var submit = Substitute.For<IMergeExecutor>();
        submit.ExecuteMergeAsync(Arg.Any<MergeRequest>(), Arg.Any<CancellationToken>()).Returns(async call =>
        {
            var receipt = MergedOutcome(call.Arg<MergeRequest>(), GitRevision.New()).Value with
                { Status = MergeStatus.EnqueuedInMergeQueue, MergeCommitSha = null };
            enrolled.SetResult();
            await deliver.Task.WaitAsync(TimeSpan.FromSeconds(10));
            return NoeResult<MergeOutcome>.Success(receipt);
        });
        var running = service.ExecuteMergeAsync(request, submit);
        await enrolled.Task.WaitAsync(TimeSpan.FromSeconds(5));
        _time.Advance(TimeSpan.FromMinutes(6));

        var blocked = false;
        var retry = new StubMergeExecutor();
        retry.ConfigurePr(2, r =>
        {
            blocked = true;
            return NoeResult<MergeOutcome>.Success(MergedOutcome(r, GitRevision.New()).Value with
                { Status = MergeStatus.BlockedByChecks, MergeCommitSha = null });
        });

        // Pause immediately before the failure transaction. A plain read here would
        // return the stale reservation even though the enrollment has since committed.
        async Task<StoredTaskFolder?> ReadBeforeCommitAsync()
        {
            var snapshot = await other.GetRecordAsync(id, default);
            if (blocked && !deliver.Task.IsCompleted)
            {
                Assert.Null(snapshot!.Progress[snapshot.Folder.Repositories[1].ProjectId].Outcome);
                deliver.SetResult();
                Assert.Equal(TaskFolderMergeStatus.PendingMergeQueue, (await running).Value.Status);
            }
            return snapshot;
        }
        var paused = Substitute.For<ITaskFolderStore>();
        paused.GetRecordAsync(id, Arg.Any<CancellationToken>()).Returns(_ => ReadBeforeCommitAsync());
        paused.UpdateRecordAsync(id, Arg.Any<Func<StoredTaskFolder, StoredTaskFolder>>(), Arg.Any<CancellationToken>())
            .Returns(async call =>
            {
                if (blocked && !deliver.Task.IsCompleted)
                    await ReadBeforeCommitAsync();
                return await other.UpdateRecordAsync(id, call.Arg<Func<StoredTaskFolder, StoredTaskFolder>>(),
                    call.Arg<CancellationToken>());
            });

        var result = (await new TaskFolderService(paused, timeProvider: _time).ExecuteMergeAsync(request, retry)).Value;
        Assert.True(deliver.Task.IsCompletedSuccessfully);
        Assert.Equal(2, Assert.Single(retry.Requests).PrNumber);
        Assert.Equal(TaskFolderMergeStatus.PendingMergeQueue, result.Status);
        Assert.Empty(result.RevertActions);
        Assert.Null(result.FailedPr);
        Assert.Null(Assert.Single(result.AlreadyMergedPrs).RevertAction);
        var saved = (await other.GetRecordAsync(id, default))!;
        Assert.Equal(MergeStatus.EnqueuedInMergeQueue, saved.Progress[saved.Folder.Repositories[1].ProjectId].Outcome!.Status);
    }

    [Fact]
    public async Task TaskFolder_ExpiredQueueRemovalCannotClearAnIdenticalNewerEnrollment()
    {
        using var first = new SqliteTaskFolderStore(ConnectionString);
        using var second = new SqliteTaskFolderStore(ConnectionString);
        var service = new TaskFolderService(first, timeProvider: _time);
        var request = await CreateVerifiedPairAsync(service, StackMergePolicy.AllOrNone);
        var submit = new StubMergeExecutor();
        submit.ConfigurePr(1, r => MergedOutcome(r, GitRevision.New()));
        submit.ConfigurePr(2, r => NoeResult<MergeOutcome>.Success(MergedOutcome(r, GitRevision.New()).Value with
            { Status = MergeStatus.EnqueuedInMergeQueue, MergeCommitSha = null }));
        var pending = (await service.ExecuteMergeAsync(request, submit)).Value;
        var project = pending.UpdatedFolder.Repositories[1].ProjectId;
        var receipt = (await first.GetRecordAsync(request.WorkItemId, default))!.Progress[project].Outcome!;
        submit.ConfigurePr(2, _ => NoeResult<MergeOutcome>.Success(receipt));

        var stale = Substitute.For<IMergeExecutor, IQueuedMergeReconciler>();
        ((IQueuedMergeReconciler)stale).ReconcileQueuedMergeAsync(Arg.Any<MergeRequest>(), Arg.Any<CancellationToken>())
            .Returns(async _ =>
            {
                _time.Advance(TimeSpan.FromMinutes(6));
                var newer = new TaskFolderService(second, timeProvider: _time);
                Assert.Equal(TaskFolderMergeStatus.PendingMergeQueue, (await newer.ExecuteMergeAsync(request, submit)).Value.Status);
                return new QueuedMergeObservation(receipt with { Status = MergeStatus.Conflict }, RemovedWithoutMerge: true);
            });

        var result = (await service.ExecuteMergeAsync(request, stale)).Value;
        Assert.Equal(TaskFolderMergeStatus.ReconciliationRequired, result.Status);
        Assert.Empty(result.RevertActions);
        Assert.Equal(receipt, (await first.GetRecordAsync(request.WorkItemId, default))!.Progress[project].Outcome);
    }

    [Theory]
    [InlineData(LeaseMode.Write)]
    [InlineData(LeaseMode.Read)]
    public async Task TaskFolder_RollbackPreservesCleanReplacementAfterTakeoverAndRelease(LeaseMode mode)
    {
        var repo = await InitRepoAsync("takeover");
        var shared = new InMemoryMutationLeaseStore();
        var leases = new WorktreeMutationLeaseManager(shared);
        var other = new WorktreeMutationLeaseManager(shared);
        var manager = new GitWorktreeManager(_runner, leases: leases);
        var folders = new MultiRepoTaskFolders(manager, Path.Combine(_temp.FullName, "root"));
        var store = Substitute.For<ITaskFolderStore>();
        var service = new TaskFolderService(store, folders, leases);
        var work = WorkItemId.New();
        var path = folders.GetRepoPath(work.Value, "api");

        store.TryCreateAsync(Arg.Any<TaskFolderDescriptor>(), Arg.Any<CancellationToken>(), true)
            .Returns(async _ =>
            {
                var original = Assert.Single(await leases.GetActiveLeasesAsync(path));
                Assert.Equal(LeaseMode.Write, original.Mode);
                var takeover = await other.AcquireAsync(new WorktreeLeaseRequest(path, ThreadId.New(), 1, "replace")
                    { TakeOver = true });
                Assert.True(takeover.FenceToken > original.FenceToken);
                // Perform both Git operations under the new grant, then explicitly release it.
                await GitAsync(repo, "worktree", "remove", "--", path);
                await manager.AddAsync(repo, path, "HEAD", "replacement");
                Assert.False((await manager.GetDirtyStateAsync(path)).IsDirty);
                Assert.True(await other.ReleaseAsync(takeover));
                Assert.Empty(await leases.GetActiveLeasesAsync(path));
                return NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.Conflict, "Persistence failed");
            });

        var result = await service.ProvisionFolderAsync(new TaskFolderProvisionRequest(
            work, WorkspaceId.New(), SandboxId.New(), ThreadId.New(), OwnerEpoch.New(),
            [new TaskFolderRepoProvisionSpec(ProjectId.New(), "org/api", "api", repo, "HEAD", 1)], LeaseMode: mode));

        Assert.False(result.IsSuccess);
        Assert.Contains("Rollback incomplete", result.Error.Message, StringComparison.Ordinal);
        Assert.Contains(path, result.Error.Message, StringComparison.Ordinal);
        Assert.Null(service.GetActiveLeaseGroup(work));
        Assert.True(File.Exists(Path.Combine(path, "README.md")));
        Assert.Equal("refs/heads/replacement", Assert.Single(await manager.ListAsync(repo), wt => wt.Path == path).Branch);
        Assert.Empty(await leases.GetActiveLeasesAsync(path));
    }
}
