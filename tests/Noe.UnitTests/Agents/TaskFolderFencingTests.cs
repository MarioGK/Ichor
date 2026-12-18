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
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task TaskFolder_OnlyExplicitReconciliationOfCurrentVersionCanClearFlag(bool sqlite)
    {
        using var first = sqlite ? new SqliteTaskFolderStore(ConnectionString) : null;
        using var second = sqlite ? new SqliteTaskFolderStore(ConnectionString) : null;
        var memory = sqlite ? null : new InMemoryTaskFolderStore();
        ITaskFolderStore store = first is null ? memory! : first;
        ITaskFolderStore other = second is null ? memory!.OpenSession() : second;
        var request = await CreateVerifiedPairAsync(new TaskFolderService(store), StackMergePolicy.AllOrNone);
        var id = request.WorkItemId;
        var flagged = (await store.UpdateRecordAsync(id, r => r with { ReconciliationRequired = true }, default))!;

        await Assert.ThrowsAsync<InvalidOperationException>(() => other.UpdateRecordAsync(id,
            r => new StoredTaskFolder(r.Folder, r.Provisioned) { Progress = r.Progress }, default));
        await Assert.ThrowsAsync<InvalidOperationException>(() => other.UpdateRecordAsync(id,
            r => r with { ReconciliationRequired = false }, default));
        Assert.True((await other.GetRecordAsync(id, default))!.ReconciliationRequired);

        // A second update in the same clock tick invalidates the reviewed version.
        var changed = (await other.UpdateRecordAsync(id, r => r with { Provisioned = null }, default))!;
        Assert.False(await store.TryClearReconciliationRequiredAsync(id, flagged.Version, default));
        Assert.True((await store.GetRecordAsync(id, default))!.ReconciliationRequired);
        Assert.True(await store.TryClearReconciliationRequiredAsync(id, changed.Version, default));
        Assert.False((await other.GetRecordAsync(id, default))!.ReconciliationRequired);
        Assert.False(await other.TryClearReconciliationRequiredAsync(id, changed.Version, default));
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(true, true)]
    public async Task TaskFolder_FinalReceiptCannotOverrideChangedOrderOrPersistedReconciliation(bool observe, bool restoreOrder)
    {
        using var first = new SqliteTaskFolderStore(ConnectionString);
        using var second = new SqliteTaskFolderStore(ConnectionString);
        var service = new TaskFolderService(first, timeProvider: _time);
        var other = new TaskFolderService(second, timeProvider: _time);
        var request = await CreateVerifiedPairAsync(service, StackMergePolicy.AllOrNone);
        await InterruptAfterFirstMergeAsync(service, request);
        var id = request.WorkItemId;
        var member = (await second.GetAsync(id, default))!.Repositories[1];
        var commit = GitRevision.New();
        var executor = new StubMergeExecutor();
        executor.ConfigurePr(2, r => MergedOutcome(r, commit));
        executor.BeforeResult = async () =>
        {
            var changed = member with { MergeOrder = 3 };
            Assert.True((await other.UpdateRepositoryStateAsync(id, member.ProjectId, changed, default)).IsSuccess);
            if (observe)
            {
                var observer = new StubMergeExecutor();
                var observed = (await other.ExecuteMergeAsync(request, observer)).Value;
                Assert.Equal(TaskFolderMergeStatus.ReconciliationRequired, observed.Status);
                Assert.Empty(observer.Requests);
                var live = (await second.GetRecordAsync(id, default))!;
                Assert.True(live.ReconciliationRequired);
                Assert.False(await second.TryClearReconciliationRequiredAsync(id, live.Version, default));
            }
            if (restoreOrder)
                Assert.True((await other.UpdateRepositoryStateAsync(id, member.ProjectId, member, default)).IsSuccess);
        };

        var result = (await service.ExecuteMergeAsync(request, executor)).Value;
        Assert.Equal(TaskFolderMergeStatus.ReconciliationRequired, result.Status);
        Assert.Empty(result.RevertActions);
        Assert.Equal(2, Assert.Single(executor.Requests).PrNumber);
        var saved = (await second.GetRecordAsync(id, default))!;
        Assert.Equal(commit, saved.Progress[member.ProjectId].Outcome!.MergeCommitSha);
        Assert.True(saved.ReconciliationRequired);
        Assert.Equal(TaskFolderMergeStatus.ReconciliationRequired, (await other.ExecuteMergeAsync(request, executor)).Value.Status);
        Assert.Single(executor.Requests);
    }

    [Fact]
    public async Task TaskFolder_LostSubmissionResponseStillRequiresReconciliationAfterClaimRelease()
    {
        using var store = new SqliteTaskFolderStore(ConnectionString);
        var service = new TaskFolderService(store, timeProvider: _time);
        var request = await CreateVerifiedPairAsync(service, StackMergePolicy.AllOrNone);
        await InterruptAfterFirstMergeAsync(service, request);
        var submit = new StubMergeExecutor();
        submit.ConfigurePr(2, _ => throw new IOException("Lost response after enrollment"));
        await Assert.ThrowsAsync<IOException>(() => service.ExecuteMergeAsync(request, submit));
        Assert.Equal(2, Assert.Single(submit.Requests).PrNumber);

        using var reopened = new SqliteTaskFolderStore(ConnectionString);
        Assert.True((await reopened.GetRecordAsync(request.WorkItemId, default))!.ReconciliationRequired);
        var retry = new StubMergeExecutor();
        var result = (await new TaskFolderService(reopened, timeProvider: _time).ExecuteMergeAsync(request, retry)).Value;
        Assert.Equal(TaskFolderMergeStatus.ReconciliationRequired, result.Status);
        Assert.Empty(result.RevertActions);
        Assert.Empty(retry.Requests);
    }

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
        Assert.True(await reopened.TryClearReconciliationRequiredAsync(request.WorkItemId, record.Version, default));
        Assert.Equal(TaskFolderMergeStatus.AllMerged, (await restarted.ExecuteMergeAsync(request, observer)).Value.Status);
        await observer.DidNotReceive().ExecuteMergeAsync(Arg.Any<MergeRequest>(), Arg.Any<CancellationToken>());
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(false, true)]
    [InlineData(true, true)]
    public async Task TaskFolder_ExpiredEnrollmentCannotAuthorizeRevertsBeforeOrAfterLateReceipt(bool sqlite, bool stopFirst)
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
        var beforeDispatch = (await other.GetRecordAsync(id, default))!;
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
        await Assert.ThrowsAsync<InvalidOperationException>(() => other.UpdateRecordAsync(id, _ => beforeDispatch, default));
        _time.Advance(TimeSpan.FromMinutes(6));

        var blocked = false;
        var retry = new StubMergeExecutor();
        retry.ConfigurePr(2, r =>
        {
            blocked = true;
            return NoeResult<MergeOutcome>.Success(MergedOutcome(r, GitRevision.New()).Value with
                { Status = MergeStatus.BlockedByChecks, MergeCommitSha = null });
        });

        // Deliver the original enrollment on either side of the blocked worker's stop transaction.
        var paused = Substitute.For<ITaskFolderStore>();
        paused.GetRecordAsync(id, Arg.Any<CancellationToken>()).Returns(_ => other.GetRecordAsync(id, default));
        paused.UpdateRecordAsync(id, Arg.Any<Func<StoredTaskFolder, StoredTaskFolder>>(), Arg.Any<CancellationToken>())
            .Returns(async call =>
            {
                if (blocked && !stopFirst && !deliver.Task.IsCompleted)
                {
                    deliver.SetResult();
                    Assert.Equal(TaskFolderMergeStatus.ReconciliationRequired, (await running).Value.Status);
                }
                return await other.UpdateRecordAsync(id, call.Arg<Func<StoredTaskFolder, StoredTaskFolder>>(),
                    call.Arg<CancellationToken>());
            });

        var result = (await new TaskFolderService(paused, timeProvider: _time).ExecuteMergeAsync(request, retry)).Value;
        Assert.True(blocked);
        Assert.Equal(!stopFirst, deliver.Task.IsCompletedSuccessfully);
        Assert.Equal(2, Assert.Single(retry.Requests).PrNumber);
        Assert.Equal(TaskFolderMergeStatus.ReconciliationRequired, result.Status);
        Assert.Empty(result.RevertActions);
        Assert.Null(result.FailedPr);
        Assert.Null(Assert.Single(result.AlreadyMergedPrs).RevertAction);
        var saved = (await other.GetRecordAsync(id, default))!;
        Assert.True(saved.ReconciliationRequired);
        Assert.Null(saved.Progress[saved.Folder.Repositories[1].ProjectId].Outcome);
        if (stopFirst)
            deliver.SetResult();
        var stale = (await running).Value;
        Assert.Equal(TaskFolderMergeStatus.ReconciliationRequired, stale.Status);
        Assert.Empty(stale.RevertActions);
        var after = (await other.GetRecordAsync(id, default))!;
        Assert.Equal(saved.Version, after.Version);
        Assert.True(after.ReconciliationRequired);
        Assert.Null(after.Progress[after.Folder.Repositories[1].ProjectId].Outcome);
        var restarted = new TaskFolderService(other, timeProvider: _time);
        Assert.Equal(TaskFolderMergeStatus.ReconciliationRequired, (await restarted.ExecuteMergeAsync(request, retry)).Value.Status);
        Assert.Single(retry.Requests);
        Assert.True(await other.TryClearReconciliationRequiredAsync(id, after.Version, default));
        Assert.Equal(TaskFolderMergeStatus.PartialFailureNeedsYou, (await restarted.ExecuteMergeAsync(request, retry)).Value.Status);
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
    [InlineData(LeaseMode.Write, false)]
    [InlineData(LeaseMode.Read, false)]
    [InlineData(LeaseMode.Write, true)]
    [InlineData(LeaseMode.Read, true)]
    public async Task TaskFolder_PreservesCleanReplacementAfterTakeoverAndRelease(LeaseMode mode, bool persisted)
    {
        var repo = await InitRepoAsync("takeover");
        var shared = new InMemoryMutationLeaseStore();
        var leases = new WorktreeMutationLeaseManager(shared);
        var other = new WorktreeMutationLeaseManager(shared);
        var manager = new GitWorktreeManager(_runner, leases: leases);
        var folders = new MultiRepoTaskFolders(manager, Path.Combine(_temp.FullName, "root"));
        using var durable = new SqliteTaskFolderStore(ConnectionString);
        var store = Substitute.For<ITaskFolderStore>();
        var service = new TaskFolderService(store, folders, leases);
        var work = WorkItemId.New();
        var path = folders.GetRepoPath(work.Value, "api");

        store.TryCreateProvisioningAsync(Arg.Any<TaskFolderDescriptor>(), Arg.Any<CancellationToken>())
            .Returns(async call =>
            {
                var descriptor = call.Arg<TaskFolderDescriptor>();
                if (persisted)
                {
                    Assert.True((await durable.TryCreateProvisioningAsync(descriptor, default)).IsSuccess);
                    Assert.Null((await durable.GetRecordAsync(work, default))!.Provisioned);
                }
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
                return persisted ? NoeResult<TaskFolderDescriptor>.Success(descriptor)
                    : NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.Conflict, "Persistence failed");
            });

        var result = await service.ProvisionFolderAsync(new TaskFolderProvisionRequest(
            work, WorkspaceId.New(), SandboxId.New(), ThreadId.New(), OwnerEpoch.New(),
            [new TaskFolderRepoProvisionSpec(ProjectId.New(), "org/api", "api", repo, "HEAD", 1)], LeaseMode: mode));

        Assert.False(result.IsSuccess);
        if (persisted)
        {
            Assert.Contains("could not be transferred", result.Error.Message, StringComparison.Ordinal);
            using var reopened = new SqliteTaskFolderStore(ConnectionString);
            var restarted = new TaskFolderService(reopened, folders, other);
            Assert.Null((await reopened.GetRecordAsync(work, default))!.Provisioned);
            var release = await restarted.ReleaseFolderAsync(work, cleanupWorktrees: true, forceCleanup: true);
            Assert.False(release.IsSuccess);
            Assert.Contains("Cleanup incomplete", release.Error.Message, StringComparison.Ordinal);
            Assert.False(await reopened.DeleteAsync(work, default));
            Assert.NotNull(await reopened.GetAsync(work, default));
        }
        else
            Assert.Contains("Rollback incomplete", result.Error.Message, StringComparison.Ordinal);
        Assert.Contains(path, result.Error.Message, StringComparison.Ordinal);
        Assert.Null(service.GetActiveLeaseGroup(work));
        Assert.True(File.Exists(Path.Combine(path, "README.md")));
        Assert.Equal("refs/heads/replacement", Assert.Single(await manager.ListAsync(repo), wt => wt.Path == path).Branch);
        Assert.Empty(await leases.GetActiveLeasesAsync(path));
    }
}
