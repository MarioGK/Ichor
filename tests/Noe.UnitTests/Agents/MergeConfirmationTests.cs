using System.Text.Json.Nodes;
using Microsoft.Data.Sqlite;
using Noe.Abstractions.Agents;
using Noe.Agents.Stacks;
using Noe.Contracts.Agents;
using Noe.Git.Worktrees;
using Noe.Primitives;
using NSubstitute;

namespace Noe.UnitTests.Agents;

public sealed partial class StackedPrsTests
{
    private string ConnectionString => $"Data Source={Path.Combine(_temp.FullName, "folders.db")};Pooling=False";

    [Theory]
    [InlineData(-1)]
    [InlineData(0)]
    [InlineData(40)]
    [InlineData(64)]
    public async Task StackedPr_UnconfirmedPersistedAncestorBlocksEligibilityAndAdvancement(int length)
    {
        var store = new InMemoryPrStackStore();
        var executor = new StubMergeExecutor();
        var service = new StackedPrService(store, executor);
        var stack = BuildThreeNodeStack(node3State: VerificationState.Verified);
        GitRevision? invalid = length switch
        {
            -1 => null,
            0 => default(GitRevision),
            _ => new GitRevision(new string('0', length))
        };
        stack = stack with
        {
            Nodes = [
                stack.Nodes[0] with { IsMerged = true, MergeCommitSha = invalid },
                stack.Nodes[1] with { IsMerged = true, MergeCommitSha = GitRevision.New() },
                stack.Nodes[2] with { BaseBranchName = stack.RootBaseBranch }
            ]
        };
        await store.SaveAsync(stack, default);

        Assert.Null(service.GetEligibleToMergeNode(stack));
        Assert.False(service.CanMergeNode(stack, 103, out var reason));
        Assert.Contains("101", reason);
        var attempt = await service.ExecuteBottomUpMergeAsync(stack.WorkItemId, 103,
            new StackMergeContext(AuthorityTerm.New(), Sha256Digest.Compute("policy")));
        Assert.False(attempt.IsSuccess);
        Assert.Empty(executor.Requests);
        Assert.False((await service.AdvanceAfterMergeAsync(stack.WorkItemId, 103, GitRevision.New(), default)).IsSuccess);
        Assert.Equal(stack, await store.GetAsync(stack.WorkItemId, default));
    }

    [Theory]
    [InlineData(-1)]
    [InlineData(0)]
    [InlineData(40)]
    [InlineData(64)]
    public async Task Merge_RejectsMissingAndNullObjectIdsInBothServices(int length)
    {
        GitRevision? invalid = length switch
        {
            -1 => null,
            0 => default(GitRevision),
            _ => new GitRevision(new string('0', length))
        };
        var executor = new StubMergeExecutor();
        NoeResult<MergeOutcome> Invalid(MergeRequest r) =>
            NoeResult<MergeOutcome>.Success(MergedOutcome(r, GitRevision.New()).Value with { MergeCommitSha = invalid });
        executor.ConfigurePr(101, Invalid);
        executor.ConfigurePr(1, Invalid);

        var stacks = new StackedPrService(new InMemoryPrStackStore(), executor);
        var initial = (await stacks.RegisterStackAsync(BuildThreeNodeStack(), default)).Value;
        var attempt = await stacks.ExecuteBottomUpMergeAsync(initial.WorkItemId, 101,
            new StackMergeContext(AuthorityTerm.New(), Sha256Digest.Compute("policy")));
        Assert.False(attempt.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, attempt.Error.Code);
        Assert.False((await stacks.AdvanceAfterMergeAsync(initial.WorkItemId, 101, invalid.GetValueOrDefault(), default)).IsSuccess);
        Assert.Throws<ArgumentException>(() => stacks.RecordNodeMergeStatus(initial.WorkItemId, 101, MergeStatus.Merged));
        Assert.Equal(initial, await stacks.GetStackAsync(initial.WorkItemId, default));
        Assert.Null(stacks.GetNodeMergeStatus(initial, 101));
        Assert.Null(stacks.GetLastRestackPlan(initial.WorkItemId));

        var folders = new TaskFolderService(new InMemoryTaskFolderStore(), mergeExecutor: executor);
        var request = await CreateVerifiedPairAsync(folders, StackMergePolicy.AllOrNone);
        var outcome = (await folders.ExecuteMergeAsync(request)).Value;
        Assert.Equal(TaskFolderMergeStatus.ReconciliationRequired, outcome.Status);
        Assert.Empty(outcome.AlreadyMergedPrs);
        Assert.All(outcome.UpdatedFolder.Repositories, r => Assert.False(r.IsMerged));
        Assert.Equal([101, 1], executor.Requests.Select(r => r.PrNumber));
    }

    [Theory]
    [InlineData("round", MergeStatus.Merged)]
    [InlineData("head", MergeStatus.Merged)]
    [InlineData("base", MergeStatus.Merged)]
    [InlineData("repository", MergeStatus.Merged)]
    [InlineData("round", MergeStatus.EnqueuedInMergeQueue)]
    [InlineData("head", MergeStatus.Conflict)]
    public async Task StackedPr_StaleExecutorResultCannotChangeNewRevisionOrCachedStatus(string change, MergeStatus status)
    {
        using var first = new SqlitePrStackStore(ConnectionString);
        using var second = new SqlitePrStackStore(ConnectionString);
        var executor = new StubMergeExecutor();
        var service = new StackedPrService(first, executor, _time);
        var stack = (await service.RegisterStackAsync(BuildThreeNodeStack(), default)).Value;
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var resume = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        executor.BeforeResult = () =>
        {
            entered.SetResult();
            return resume.Task;
        };
        executor.ConfigurePr(101, r => NoeResult<MergeOutcome>.Success(
            MergedOutcome(r, GitRevision.New()).Value with { Status = status }));
        var running = service.ExecuteBottomUpMergeAsync(stack.WorkItemId, 101,
            new StackMergeContext(AuthorityTerm.New(), Sha256Digest.Compute("policy")));
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));

        // Same PR and persisted timestamp, different revision written by another process.
        var node = stack.Nodes[0];
        var changed = change switch
        {
            "round" => node with { ActiveRoundKey = RoundKey.New() },
            "head" => node with { HeadSha = GitRevision.New() },
            "base" => node with { BaseSha = GitRevision.New() },
            _ => node
        };
        var replacement = stack with
        {
            Nodes = [changed, .. stack.Nodes.Skip(1)],
            RepositoryId = change == "repository" ? "org/other" : stack.RepositoryId
        };
        await second.SaveAsync(replacement, default);
        resume.SetResult();

        var stale = await running;
        Assert.False(stale.IsSuccess);
        Assert.Equal(NoeErrorCode.Conflict, stale.Error.Code);
        var saved = await first.GetAsync(stack.WorkItemId, default);
        Assert.Equal(replacement.RepositoryId, saved!.RepositoryId);
        Assert.Equal(replacement.Nodes, saved.Nodes);
        Assert.Null(service.GetNodeMergeStatus(saved, 101));
        Assert.Null(service.GetLastRestackPlan(stack.WorkItemId));
    }

    [Theory]
    [InlineData("head")]
    [InlineData("round")]
    [InlineData("number")]
    public async Task StackedPr_RejectsMismatchedExecutorReceipt(string mismatch)
    {
        var executor = new StubMergeExecutor();
        var service = new StackedPrService(new InMemoryPrStackStore(), executor);
        var stack = (await service.RegisterStackAsync(BuildThreeNodeStack(), default)).Value;
        executor.ConfigurePr(101, r =>
        {
            var receipt = MergedOutcome(r, GitRevision.New()).Value;
            return NoeResult<MergeOutcome>.Success(mismatch switch
            {
                "head" => receipt with { ExpectedHeadSha = GitRevision.New() },
                "round" => receipt with { RoundKey = RoundKey.New() },
                _ => receipt with { PrNumber = 102 }
            });
        });
        var result = await service.ExecuteBottomUpMergeAsync(stack.WorkItemId, 101,
            new StackMergeContext(AuthorityTerm.New(), Sha256Digest.Compute("policy")));
        Assert.False(result.IsSuccess);
        Assert.Equal(NoeErrorCode.Conflict, result.Error.Code);
        Assert.Equal(stack, await service.GetStackAsync(stack.WorkItemId, default));
        Assert.Null(service.GetNodeMergeStatus(stack, 101));
    }

    [Fact]
    public async Task TaskFolder_NoRawMergedFlagsOnCreateReplacementOrAddition()
    {
        var store = new InMemoryTaskFolderStore();
        var service = new TaskFolderService(store);
        var request = await CreateVerifiedPairAsync(service, StackMergePolicy.AllOrNone);
        var folder = (await store.GetAsync(request.WorkItemId, default))!;
        var forged = folder.Repositories[0] with { IsMerged = true };
        var other = folder with { WorkItemId = WorkItemId.New(), FolderPath = "other", Repositories = [forged] };
        Assert.False((await service.CreateFolderAsync(other, default)).IsSuccess);
        Assert.False((await store.TryCreateAsync(other, default)).IsSuccess);
        Assert.False((await service.UpdateRepositoryStateAsync(folder.WorkItemId, forged.ProjectId, forged, default)).IsSuccess);
        await Assert.ThrowsAsync<InvalidOperationException>(() => store.UpdateAsync(folder.WorkItemId, f =>
            f with { Repositories = [.. f.Repositories, forged with { ProjectId = ProjectId.New(), MergeOrder = 3 }] }, default));
        Assert.Equal(folder, await store.GetAsync(request.WorkItemId, default));
    }

    private async Task EditStoredMembersAsync(Action<JsonArray> edit)
    {
        await using var connection = new SqliteConnection(ConnectionString);
        await connection.OpenAsync();
        await using var command = connection.CreateCommand();
        command.CommandText = "SELECT repositories_json FROM task_folders";
        var members = JsonNode.Parse((string)(await command.ExecuteScalarAsync())!)!.AsArray();
        edit(members);
        command.CommandText = "UPDATE task_folders SET repositories_json = $members";
        command.Parameters.AddWithValue("$members", members.ToJsonString());
        Assert.Equal(1, await command.ExecuteNonQueryAsync());
    }

    [Theory]
    [InlineData("absent")]
    [InlineData("null")]
    [InlineData("undefined")]
    [InlineData("missing-commit")]
    [InlineData("missing-outcome")]
    public async Task TaskFolder_LegacyReceiptRequiresExplicitMergeStatus(string status)
    {
        using var store = new SqliteTaskFolderStore(ConnectionString);
        var service = new TaskFolderService(store);
        var request = await CreateVerifiedPairAsync(service, StackMergePolicy.AllOrNone);
        await InterruptAfterFirstMergeAsync(service, request);
        await EditStoredMembersAsync(members =>
        {
            var progress = members[0]!["mergeProgress"]!.AsObject();
            var outcome = progress["outcome"]!.AsObject();
            switch (status)
            {
                case "absent": Assert.True(outcome.Remove("status")); break;
                case "null": outcome["status"] = null; break;
                case "undefined": outcome["status"] = 999; break;
                case "missing-commit": Assert.True(outcome.Remove("mergeCommitSha")); break;
                case "missing-outcome": Assert.True(progress.Remove("outcome")); break;
            }
        });

        using var reopened = new SqliteTaskFolderStore(ConnectionString);
        var executor = new StubMergeExecutor();
        var retry = (await new TaskFolderService(reopened).ExecuteMergeAsync(request, executor)).Value;
        Assert.Equal(TaskFolderMergeStatus.ReconciliationRequired, retry.Status);
        Assert.Empty(executor.Requests);
        Assert.Empty(retry.RevertActions);
    }

    [Theory]
    [InlineData("missing")]
    [InlineData("queued")]
    [InlineData("head")]
    [InlineData("round")]
    [InlineData("repository")]
    [InlineData("project")]
    [InlineData("base")]
    [InlineData("zero")]
    [InlineData("malformed")]
    public async Task TaskFolder_LegacyMergedFlagsRequireMatchingReceipts(string problem)
    {
        using var store = new SqliteTaskFolderStore(ConnectionString);
        var service = new TaskFolderService(store);
        var executor = new StubMergeExecutor();
        var request = await CreateVerifiedPairAsync(service, StackMergePolicy.AllOrNone);
        executor.ConfigurePr(1, r => MergedOutcome(r, GitRevision.New()));
        executor.ConfigurePr(2, r => MergedOutcome(r, GitRevision.New()));
        Assert.Equal(TaskFolderMergeStatus.AllMerged, (await service.ExecuteMergeAsync(request, executor)).Value.Status);
        await EditStoredMembersAsync(members =>
        {
            var member = members[0]!.AsObject();
            var receipt = member["mergeProgress"]!["outcome"]!;
            switch (problem)
            {
                case "missing":
                    member.Remove("mergeProgress");
                    members[1]!["isMerged"] = false;
                    members[1]!.AsObject().Remove("mergeProgress");
                    break;
                case "queued": receipt["status"] = (int)MergeStatus.EnqueuedInMergeQueue; break;
                case "head": member["headSha"] = GitRevision.New().Value; break;
                case "round": member["activeRoundKey"] = RoundKey.New().Value; break;
                case "repository": member["repositoryId"] = "org/replaced"; break;
                case "project": member["projectId"] = ProjectId.New().Value; break;
                case "base": member["baseSha"] = GitRevision.New().Value; break;
                case "zero": receipt["mergeCommitSha"] = new string('0', 40); break;
                case "malformed": receipt["mergeCommitSha"] = "bad-oid"; break;
            }
        });

        using var reopened = new SqliteTaskFolderStore(ConnectionString);
        var retry = new StubMergeExecutor();
        var outcome = (await new TaskFolderService(reopened).ExecuteMergeAsync(request, retry)).Value;
        Assert.Equal(TaskFolderMergeStatus.ReconciliationRequired, outcome.Status);
        Assert.Empty(retry.Requests);
        Assert.Empty(outcome.RevertActions);
    }

    [Theory]
    [InlineData("verification")]
    [InlineData("revision")]
    [InlineData("addition")]
    [InlineData("removal")]
    public async Task TaskFolder_RechecksEntireOrderedBatchBeforeSecondSubmission(string change)
    {
        var store = new InMemoryTaskFolderStore();
        var service = new TaskFolderService(store);
        var request = await CreateVerifiedPairAsync(service, StackMergePolicy.AllOrNone);
        var third = MakeRepoEntry(ProjectId.New(), "org/third", "third", 3, 3, VerificationState.Verified, request.PolicyDigest);
        await store.UpdateAsync(request.WorkItemId, f => f with { Repositories = [.. f.Repositories, third] }, default);
        var executor = new StubMergeExecutor();
        var firstCommit = GitRevision.New();
        executor.ConfigurePr(1, r => MergedOutcome(r, firstCommit));
        executor.BeforeResult = async () =>
        {
            executor.BeforeResult = null;
            if (change == "addition")
            {
                var extra = MakeRepoEntry(ProjectId.New(), "org/fourth", "fourth", 4, 4, VerificationState.Verified, request.PolicyDigest);
                await store.UpdateAsync(request.WorkItemId, f => f with { Repositories = [.. f.Repositories, extra] }, default);
            }
            else if (change == "removal")
            {
                await store.UpdateAsync(request.WorkItemId, f => f with { Repositories = f.Repositories.Take(2).ToArray() }, default);
            }
            else
            {
                var changed = change == "verification"
                    ? third with { VerificationState = VerificationState.Invalidated }
                    : third with { ActiveRoundKey = RoundKey.New() };
                Assert.True((await service.UpdateRepositoryStateAsync(request.WorkItemId, third.ProjectId, changed, default)).IsSuccess);
            }
        };

        var stopped = (await service.ExecuteMergeAsync(request, executor)).Value;
        Assert.Equal(1, Assert.Single(executor.Requests).PrNumber);
        Assert.Equal(TaskFolderMergeStatus.PartialFailureNeedsYou, stopped.Status);
        Assert.Equal(firstCommit, Assert.Single(stopped.RevertActions).MergeCommitSha);
        if (change != "addition")
        {
            Assert.Equal(3, stopped.FailedPr!.PrNumber);
            Assert.Equal(2, Assert.Single(stopped.SkippedPrs).PrNumber);
        }
    }

    [Fact]
    public async Task TaskFolder_RestartRetainsEveryActiveMergeAndRevertsInReverseOrder()
    {
        using var store = new SqliteTaskFolderStore(ConnectionString);
        var service = new TaskFolderService(store);
        var request = await CreateVerifiedPairAsync(service, StackMergePolicy.AllOrNone);
        var third = MakeRepoEntry(ProjectId.New(), "org/third", "third", 3, 3, VerificationState.Verified, request.PolicyDigest);
        await store.UpdateAsync(request.WorkItemId, f => f with { Repositories = [.. f.Repositories, third] }, default);
        var executor = new StubMergeExecutor();
        var first = GitRevision.New();
        var second = GitRevision.New();
        using var stop = new CancellationTokenSource();
        executor.ConfigurePr(1, r => MergedOutcome(r, first));
        executor.ConfigurePr(2, r =>
        {
            stop.Cancel();
            return MergedOutcome(r, second);
        });
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => service.ExecuteMergeAsync(request, executor, stop.Token));
        await Assert.ThrowsAsync<InvalidOperationException>(() => store.UpdateAsync(request.WorkItemId,
            f => f with { Repositories = [f.Repositories[0], f.Repositories[1]] }, default));

        // The previous format bound the progress to a project by nesting it under that member.
        await EditStoredMembersAsync(members =>
        {
            var original = members[0]!["mergeProgress"]!.AsObject();
            original.Remove("projectId");
            original.Remove("repositoryId");
            original.Remove("baseSha");
        });
        using var reopened = new SqliteTaskFolderStore(ConnectionString);
        var failure = (await new TaskFolderService(reopened).ExecuteMergeAsync(request, executor)).Value;
        Assert.Equal(TaskFolderMergeStatus.PartialFailureNeedsYou, failure.Status);
        Assert.Equal([1, 2, 3], executor.Requests.Select(r => r.PrNumber));
        Assert.Equal([first, second], failure.AlreadyMergedPrs.Select(m => m.MergeCommitSha));
        Assert.Equal([second, first], failure.RevertActions.Select(a => a.MergeCommitSha));
    }

    private async Task<GitRevision> InterruptAfterFirstMergeAsync(TaskFolderService service, TaskFolderMergeRequest request)
    {
        using var stop = new CancellationTokenSource();
        var executor = new StubMergeExecutor();
        var commit = GitRevision.New();
        executor.ConfigurePr(1, r =>
        {
            stop.Cancel();
            return MergedOutcome(r, commit);
        });
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => service.ExecuteMergeAsync(request, executor, stop.Token));
        Assert.Equal(1, Assert.Single(executor.Requests).PrNumber);
        return commit;
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(true, true)]
    public async Task TaskFolder_NeedsYouPreservesUncertaintyWithoutRevertingFirstMerge(bool queued, bool removed)
    {
        using var store = new SqliteTaskFolderStore(ConnectionString);
        var service = new TaskFolderService(store, timeProvider: _time);
        var request = await CreateVerifiedPairAsync(service, StackMergePolicy.AllOrNone);
        var commit = await InterruptAfterFirstMergeAsync(service, request);
        var submit = new StubMergeExecutor();
        submit.ConfigurePr(2, r => NoeResult<MergeOutcome>.Success(MergedOutcome(r, GitRevision.New()).Value with
        {
            Status = queued ? MergeStatus.EnqueuedInMergeQueue : MergeStatus.NeedsYou, MergeCommitSha = null
        }));
        var result = (await service.ExecuteMergeAsync(request, submit)).Value;
        if (queued)
        {
            Assert.Equal(TaskFolderMergeStatus.PendingMergeQueue, result.Status);
            var observer = Substitute.For<IMergeExecutor, IQueuedMergeReconciler>();
            ((IQueuedMergeReconciler)observer).ReconcileQueuedMergeAsync(Arg.Any<MergeRequest>(), Arg.Any<CancellationToken>())
                .Returns(call => new QueuedMergeObservation(MergedOutcome(call.Arg<MergeRequest>(), GitRevision.New()).Value with
                    { Status = MergeStatus.NeedsYou, MergeCommitSha = null }, RemovedWithoutMerge: removed));
            result = (await service.ExecuteMergeAsync(request, observer)).Value;
        }

        Assert.Equal(TaskFolderMergeStatus.ReconciliationRequired, result.Status);
        Assert.True(result.RaisesNeedsYou);
        Assert.Empty(result.RevertActions);
        var landed = Assert.Single(result.AlreadyMergedPrs);
        Assert.Equal(commit, landed.MergeCommitSha);
        Assert.Null(landed.RevertAction);
        using var reopened = new SqliteTaskFolderStore(ConnectionString);
        var saved = (await reopened.GetRecordAsync(request.WorkItemId, default))!;
        Assert.True(saved.ReconciliationRequired);
        if (queued)
            Assert.Equal(MergeStatus.EnqueuedInMergeQueue, saved.Progress[saved.Folder.Repositories[1].ProjectId].Outcome!.Status);
        else
            await EditStoredMembersAsync(members => Assert.NotNull(members[0]!["orderedBatch"]!["pendingSubmission"]));
        var blocked = new StubMergeExecutor();
        var retry = (await new TaskFolderService(reopened).ExecuteMergeAsync(request, blocked)).Value;
        Assert.Equal(TaskFolderMergeStatus.ReconciliationRequired, retry.Status);
        Assert.Empty(retry.RevertActions);
        Assert.Empty(blocked.Requests);
    }

    [Theory]
    [InlineData("absent")]
    [InlineData("null")]
    [InlineData("recorded")]
    public async Task TaskFolder_ExpiredLegacyClaimRequiresReconciliationBeforeReverts(string marker)
    {
        using var store = new SqliteTaskFolderStore(ConnectionString);
        var service = new TaskFolderService(store, timeProvider: _time);
        var request = await CreateVerifiedPairAsync(service, StackMergePolicy.AllOrNone);
        await InterruptAfterFirstMergeAsync(service, request);
        await EditStoredMembersAsync(members =>
        {
            var batch = members[0]!["orderedBatch"]!.AsObject();
            var claim = new JsonObject { ["id"] = Guid.NewGuid(), ["expiresAtUtc"] = _time.GetUtcNow().AddMinutes(-1) };
            batch["claim"] = claim;
            if (marker == "absent")
                batch.Remove("pendingSubmission");
            if (marker == "recorded")
                claim["pendingSubmissionRecorded"] = true;
        });

        using var reopened = new SqliteTaskFolderStore(ConnectionString);
        var restarted = new TaskFolderService(reopened, timeProvider: _time);
        var blocked = new StubMergeExecutor();
        if (marker != "recorded")
        {
            var uncertain = (await restarted.ExecuteMergeAsync(request, blocked)).Value;
            Assert.Equal(TaskFolderMergeStatus.ReconciliationRequired, uncertain.Status);
            Assert.Empty(uncertain.RevertActions);
            Assert.Empty(blocked.Requests);
            var saved = (await reopened.GetRecordAsync(request.WorkItemId, default))!;
            Assert.True(saved.ReconciliationRequired);
            Assert.True(await reopened.TryClearReconciliationRequiredAsync(request.WorkItemId, saved.Version, default));
        }
        var failed = (await restarted.ExecuteMergeAsync(request, blocked)).Value;
        Assert.Equal(TaskFolderMergeStatus.PartialFailureNeedsYou, failed.Status);
        Assert.Equal(1, Assert.Single(failed.RevertActions).OriginalPrNumber);
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(true, true)]
    public async Task TaskFolder_RestartCannotSubmitShortenedOrderedBatch(bool sqlite, bool legacy)
    {
        using var original = sqlite ? new SqliteTaskFolderStore(ConnectionString) : null;
        ITaskFolderStore store = original is null ? new InMemoryTaskFolderStore() : original;
        var service = new TaskFolderService(store);
        var request = await CreateVerifiedPairAsync(service, StackMergePolicy.AllOrNone);
        var third = MakeRepoEntry(ProjectId.New(), "org/third", "third", 3, 3, VerificationState.Verified, request.PolicyDigest);
        await store.UpdateAsync(request.WorkItemId, f => f with { Repositories = [.. f.Repositories, third] }, default);
        var first = await InterruptAfterFirstMergeAsync(service, request);
        await store.UpdateAsync(request.WorkItemId, f => f with { Repositories = f.Repositories.Take(2).ToArray() }, default);
        if (legacy)
            await EditStoredMembersAsync(members => Assert.True(members[0]!.AsObject().Remove("orderedBatch")));

        using var reopened = sqlite ? new SqliteTaskFolderStore(ConnectionString) : null;
        var executor = new StubMergeExecutor();
        executor.ConfigurePr(2, r => MergedOutcome(r, GitRevision.New()));
        var retry = (await new TaskFolderService(reopened ?? store).ExecuteMergeAsync(request, executor)).Value;
        Assert.Empty(executor.Requests);
        Assert.Equal(TaskFolderMergeStatus.ReconciliationRequired, retry.Status);
        Assert.Equal(first, Assert.Single(retry.AlreadyMergedPrs).MergeCommitSha);
        Assert.False(retry.UpdatedFolder.Repositories[1].IsMerged);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task TaskFolder_CallerOwnedListsCannotEraseConfirmedHistory(bool updateRecord)
    {
        var store = new InMemoryTaskFolderStore();
        var service = new TaskFolderService(store);
        var request = await CreateVerifiedPairAsync(service, StackMergePolicy.AllOrNone);
        var first = await InterruptAfterFirstMergeAsync(service, request);
        var members = (await store.GetAsync(request.WorkItemId, default))!.Repositories.ToList();
        var saved = updateRecord
            ? (await store.UpdateRecordAsync(request.WorkItemId,
                r => r with { Folder = r.Folder with { Repositories = members } }, default))!.Folder
            : await store.UpdateAsync(request.WorkItemId, f => f with { Repositories = members }, default);
        members.RemoveAt(0);

        Assert.Equal(2, saved!.Repositories.Count);
        await Assert.ThrowsAsync<InvalidOperationException>(() => store.UpdateAsync(request.WorkItemId,
            f => f with { Repositories = members }, default));
        var failed = (await service.ExecuteMergeAsync(request, new StubMergeExecutor())).Value;
        Assert.Equal(TaskFolderMergeStatus.PartialFailureNeedsYou, failed.Status);
        Assert.Equal(first, Assert.Single(failed.RevertActions).MergeCommitSha);
    }

    [Theory]
    [InlineData(1, false)]
    [InlineData(2, false)]
    [InlineData(2, true)]
    public async Task TaskFolder_ObservesQueueBeforeCheckingVerification(int invalidated, bool removed)
    {
        var store = new InMemoryTaskFolderStore();
        var service = new TaskFolderService(store);
        var request = await CreateVerifiedPairAsync(service, StackMergePolicy.AllOrNone);
        var executor = new StubMergeExecutor();
        executor.ConfigurePr(1, r => NoeResult<MergeOutcome>.Success(
            MergedOutcome(r, GitRevision.New()).Value with { Status = MergeStatus.EnqueuedInMergeQueue }));
        var pending = (await service.ExecuteMergeAsync(request, executor)).Value;
        var changed = pending.UpdatedFolder.Repositories[invalidated - 1] with { VerificationState = VerificationState.Invalidated };
        Assert.True((await service.UpdateRepositoryStateAsync(request.WorkItemId, changed.ProjectId, changed, default)).IsSuccess);

        // Without a read-only lookup the executor must not resubmit an unverified batch.
        Assert.Equal(TaskFolderMergeStatus.PendingMergeQueue, (await service.ExecuteMergeAsync(request, executor)).Value.Status);
        Assert.Single(executor.Requests);

        var observer = Substitute.For<IMergeExecutor, IQueuedMergeReconciler>();
        var commit = GitRevision.New();
        var status = removed ? MergeStatus.Conflict : MergeStatus.Merged;
        observer.ExecuteMergeAsync(Arg.Is<MergeRequest>(r => r.PrNumber == 2), Arg.Any<CancellationToken>())
            .Returns(call => MergedOutcome(call.Arg<MergeRequest>(), GitRevision.New()));
        ((IQueuedMergeReconciler)observer).ReconcileQueuedMergeAsync(Arg.Any<MergeRequest>(), Arg.Any<CancellationToken>())
            .Returns(call => new QueuedMergeObservation(MergedOutcome(call.Arg<MergeRequest>(), commit).Value with
                { Status = status }, RemovedWithoutMerge: removed));
        var result = (await service.ExecuteMergeAsync(request, observer)).Value;
        var saved = (await store.GetRecordAsync(request.WorkItemId, default))!;
        var queued = saved.Folder.Repositories[0];
        Assert.Equal(status, saved.Progress[queued.ProjectId].Outcome!.Status);
        Assert.Equal(removed ? null : commit, saved.Progress[queued.ProjectId].Outcome!.MergeCommitSha);
        Assert.Equal(!removed, queued.IsMerged);
        Assert.Equal(removed ? TaskFolderMergeStatus.FailedBeforeAnyMerge :
            invalidated == 2 ? TaskFolderMergeStatus.PartialFailureNeedsYou : TaskFolderMergeStatus.AllMerged, result.Status);
        if (invalidated == 2)
            await observer.DidNotReceive().ExecuteMergeAsync(Arg.Any<MergeRequest>(), Arg.Any<CancellationToken>());
    }

    [Theory]
    [InlineData(MergeStatus.EnqueuedInMergeQueue)]
    [InlineData(MergeStatus.Merged)]
    public async Task TaskFolder_ConcurrentBlockedRetryDoesNotRevertConfirmedOrQueuedProgress(MergeStatus winner)
    {
        using var store = new SqliteTaskFolderStore(ConnectionString);
        using var second = new SqliteTaskFolderStore(ConnectionString);
        var service = new TaskFolderService(store, timeProvider: _time);
        var request = await CreateVerifiedPairAsync(service, StackMergePolicy.AllOrNone);
        await InterruptAfterFirstMergeAsync(service, request);
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var resume = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var slow = new StubMergeExecutor();
        slow.BeforeResult = () =>
        {
            entered.SetResult();
            return resume.Task.WaitAsync(TimeSpan.FromSeconds(10));
        };
        slow.ConfigurePr(2, r => NoeResult<MergeOutcome>.Success(
            MergedOutcome(r, GitRevision.New()).Value with { Status = MergeStatus.BlockedByChecks, MergeCommitSha = null }));
        var running = service.ExecuteMergeAsync(request, slow);
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var fast = new StubMergeExecutor();
        fast.ConfigurePr(2, r => NoeResult<MergeOutcome>.Success(
            MergedOutcome(r, GitRevision.New()).Value with { Status = winner }));
        var retryService = new TaskFolderService(second, timeProvider: _time);
        var busy = (await retryService.ExecuteMergeAsync(request, fast)).Value;
        Assert.Equal(TaskFolderMergeStatus.PendingMergeQueue, busy.Status);
        Assert.Empty(busy.RevertActions);
        Assert.Empty(fast.Requests);
        // Preserve the new receipt, but the expired submission still needs reconciliation.
        _time.Advance(TimeSpan.FromMinutes(6));
        var won = (await retryService.ExecuteMergeAsync(request, fast)).Value;
        resume.SetResult();
        Assert.Equal(TaskFolderMergeStatus.ReconciliationRequired, won.Status);
        Assert.Equal(2, Assert.Single(fast.Requests).PrNumber);
        var record = (await second.GetRecordAsync(request.WorkItemId, default))!;
        Assert.True(record.ReconciliationRequired);
        Assert.Equal(winner, record.Progress[record.Folder.Repositories[1].ProjectId].Outcome!.Status);
        var retry = (await running).Value;
        Assert.Empty(retry.RevertActions);
        Assert.Null(retry.FailedPr);
        Assert.Equal(TaskFolderMergeStatus.ReconciliationRequired, retry.Status);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task TaskFolder_QueuedRoundBlockedByChecksWaitsForLandingOrExplicitRemoval(bool removed)
    {
        using var store = new SqliteTaskFolderStore(ConnectionString);
        var service = new TaskFolderService(store);
        var request = await CreateVerifiedPairAsync(service, StackMergePolicy.AllOrNone);
        var executor = new StubMergeExecutor();
        var firstCommit = GitRevision.New();
        executor.ConfigurePr(1, r => MergedOutcome(r, firstCommit));
        executor.ConfigurePr(2, r => NoeResult<MergeOutcome>.Success(
            MergedOutcome(r, GitRevision.New()).Value with { Status = MergeStatus.EnqueuedInMergeQueue }));
        var pending = (await service.ExecuteMergeAsync(request, executor)).Value;
        Assert.Equal(TaskFolderMergeStatus.PendingMergeQueue, pending.Status);

        using var reopened = new SqliteTaskFolderStore(ConnectionString);
        var restarted = new TaskFolderService(reopened);
        executor.ConfigurePr(2, r => NoeResult<MergeOutcome>.Success(new MergeOutcome(MergeStatus.BlockedByChecks,
            r.RoundKey, r.PrNumber, r.ExpectedHeadSha, null, 0, null, "Superseded by merge group", _time.GetUtcNow())));
        var waiting = (await restarted.ExecuteMergeAsync(request, executor)).Value;
        Assert.Equal(TaskFolderMergeStatus.PendingMergeQueue, waiting.Status);
        Assert.Null(waiting.FailedPr);
        Assert.Empty(waiting.RevertActions);
        Assert.Equal(firstCommit, Assert.Single(waiting.AlreadyMergedPrs).MergeCommitSha);
        var queued = waiting.UpdatedFolder.Repositories[1];
        var record = await reopened.GetRecordAsync(request.WorkItemId, default);
        Assert.Equal(MergeStatus.EnqueuedInMergeQueue, record!.Progress[queued.ProjectId].Outcome!.Status);

        if (removed)
        {
            var observer = Substitute.For<IMergeExecutor, IQueuedMergeReconciler>();
            ((IQueuedMergeReconciler)observer).ReconcileQueuedMergeAsync(Arg.Any<MergeRequest>(), Arg.Any<CancellationToken>())
                .Returns(new QueuedMergeObservation(new MergeOutcome(MergeStatus.Conflict, queued.ActiveRoundKey!.Value,
                    2, queued.HeadSha!.Value, null, 0, null, "Queue rejected PR", _time.GetUtcNow()), RemovedWithoutMerge: true));
            var failure = (await restarted.ExecuteMergeAsync(request, observer)).Value;
            Assert.Equal(TaskFolderMergeStatus.PartialFailureNeedsYou, failure.Status);
            Assert.Equal(firstCommit, Assert.Single(failure.RevertActions).MergeCommitSha);
            await observer.DidNotReceive().ExecuteMergeAsync(Arg.Any<MergeRequest>(), Arg.Any<CancellationToken>());
        }
        else
        {
            var landed = new GitRevision(new string('a', 40));
            executor.ConfigurePr(2, r => MergedOutcome(r, landed));
            var done = (await restarted.ExecuteMergeAsync(request, executor)).Value;
            Assert.Equal(TaskFolderMergeStatus.AllMerged, done.Status);
            Assert.Equal([firstCommit, landed], done.AlreadyMergedPrs.Select(m => m.MergeCommitSha));
            Assert.Empty(done.RevertActions);
        }
        Assert.Single(executor.Requests, r => r.PrNumber == 1);
    }

    [Fact]
    public async Task TaskFolder_LegacyOwnershipMustBeReconciledBeforeDeletion()
    {
        using var store = new SqliteTaskFolderStore(ConnectionString);
        var service = new TaskFolderService(store);
        var request = await CreateVerifiedPairAsync(service, StackMergePolicy.AllOrNone);
        var id = request.WorkItemId;
        Assert.False((await store.GetRecordAsync(id, default))!.Provisioned);
        await EditStoredMembersAsync(members =>
        {
            foreach (var member in members)
                member!.AsObject().Remove("provisioned");
        });

        using var reopened = new SqliteTaskFolderStore(ConnectionString);
        var restarted = new TaskFolderService(reopened);
        Assert.Null((await reopened.GetRecordAsync(id, default))!.Provisioned);
        Assert.False((await restarted.ReleaseFolderAsync(id, default(CancellationToken))).IsSuccess);
        Assert.False((await restarted.ReleaseFolderAsync(id, cleanupWorktrees: false)).IsSuccess);
        Assert.False(await reopened.DeleteAsync(id, default));
        Assert.NotNull(await reopened.GetAsync(id, default));

        await reopened.UpdateRecordAsync(id, r => r with { Provisioned = false }, default);
        Assert.True((await restarted.ReleaseFolderAsync(id, default(CancellationToken))).Value);
        Assert.Null(await reopened.GetAsync(id, default));
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(true, true)]
    public async Task TaskFolder_PersistenceExceptionReleasesLeasesAndRollsBackOrReportsTarget(bool cancel, bool blockCleanup)
    {
        var repo = await InitRepoAsync("persist");
        var leases = new WorktreeMutationLeaseManager();
        var manager = new GitWorktreeManager(_runner, leases: leases);
        var folders = new MultiRepoTaskFolders(manager, Path.Combine(_temp.FullName, "tasks-root"));
        var store = Substitute.For<ITaskFolderStore>();
        var service = new TaskFolderService(store, folders, leases);
        var work = WorkItemId.New();
        var path = folders.GetRepoPath(work.Value, "api");
        using var stop = new CancellationTokenSource();
        Exception error = cancel ? new OperationCanceledException(stop.Token) : new IOException("Persistence failed");
        WorktreeMutationLease? other = null;
        store.TryCreateProvisioningAsync(Arg.Any<TaskFolderDescriptor>(), Arg.Any<CancellationToken>())
            .Returns(_ => FailPersistenceAsync());

        async Task<NoeResult<TaskFolderDescriptor>> FailPersistenceAsync()
        {
            Assert.True(Directory.Exists(path));
            Assert.Single(await leases.GetActiveLeasesAsync(path));
            if (blockCleanup)
                other = await leases.AcquireAsync(new WorktreeLeaseRequest(path, ThreadId.New(), 1, "takeover") { TakeOver = true });
            if (cancel)
                stop.Cancel();
            throw error;
        }

        var thrown = await Record.ExceptionAsync(() => service.ProvisionFolderAsync(new TaskFolderProvisionRequest(
            work, WorkspaceId.New(), SandboxId.New(), ThreadId.New(), OwnerEpoch.New(),
            [new TaskFolderRepoProvisionSpec(ProjectId.New(), "org/api", "api", repo, "HEAD", 1)]), stop.Token));
        Assert.Same(error, thrown);
        Assert.Null(service.GetActiveLeaseGroup(work));
        if (blockCleanup)
        {
            Assert.Contains(path, Assert.IsType<string>(error.Data["TaskFolderRollback"]), StringComparison.Ordinal);
            Assert.True(Directory.Exists(path));
            Assert.Equal(other, Assert.Single(await leases.GetActiveLeasesAsync(path)));
            await leases.ReleaseAsync(other!);
            await folders.CleanupAsync(work.Value);
        }
        Assert.Empty(await leases.GetActiveLeasesAsync(path));
        Assert.False(Directory.Exists(folders.GetTaskPath(work.Value)));
        Assert.Single(await manager.ListAsync(repo));
    }

    [Fact]
    public async Task TaskFolder_PersistenceFailurePreservesUnrelatedTaskDirectoryContents()
    {
        var repo = await InitRepoAsync("persist");
        var leases = new WorktreeMutationLeaseManager();
        var manager = new GitWorktreeManager(_runner, leases: leases);
        var folders = new MultiRepoTaskFolders(manager, Path.Combine(_temp.FullName, "root"));
        var store = Substitute.For<ITaskFolderStore>();
        var service = new TaskFolderService(store, folders, leases);
        var work = WorkItemId.New();
        var root = Directory.CreateDirectory(folders.GetTaskPath(work.Value));
        var unrelated = Path.Combine(root.FullName, "notes.txt");
        await File.WriteAllTextAsync(unrelated, "keep");
        store.TryCreateProvisioningAsync(Arg.Any<TaskFolderDescriptor>(), Arg.Any<CancellationToken>())
            .Returns(NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.Conflict, "Persistence failed"));

        var result = await service.ProvisionFolderAsync(new TaskFolderProvisionRequest(
            work, WorkspaceId.New(), SandboxId.New(), ThreadId.New(), OwnerEpoch.New(),
            [new TaskFolderRepoProvisionSpec(ProjectId.New(), "org/api", "api", repo, "HEAD", 1)]));
        Assert.False(result.IsSuccess);
        Assert.Equal("Persistence failed", result.Error.Message);
        Assert.Equal("keep", await File.ReadAllTextAsync(unrelated));
        var path = folders.GetRepoPath(work.Value, "api");
        Assert.False(Directory.Exists(path));
        Assert.Empty(await leases.GetActiveLeasesAsync(path));
        Assert.Single(await manager.ListAsync(repo));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task TaskFolder_ReleaseKeepsRecordWhileAnyMergeEvidenceIsOutstanding(bool sqlite)
    {
        using var durable = sqlite ? new SqliteTaskFolderStore(ConnectionString) : null;
        ITaskFolderStore store = durable is null ? new InMemoryTaskFolderStore() : durable;
        var service = new TaskFolderService(store, timeProvider: _time);
        var request = await CreateVerifiedPairAsync(service, StackMergePolicy.AllOrNone);
        var id = request.WorkItemId;

        async Task<StoredTaskFolder> AssertReleaseRefusedAsync(string evidence)
        {
            var before = (await store.GetRecordAsync(id, default))!;
            var refused = await service.ReleaseFolderAsync(id, CancellationToken.None);
            Assert.False(refused.IsSuccess, evidence);
            Assert.Equal(NoeErrorCode.Conflict, refused.Error.Code);
            Assert.False((await service.ReleaseFolderAsync(id, cleanupWorktrees: false)).IsSuccess, evidence);
            Assert.False(await store.DeleteAsync(id, default), evidence);
            // Neither a claim nor any other write touched the receipts and markers.
            var after = (await store.GetRecordAsync(id, default))!;
            Assert.Equal(before.Version, after.Version);
            Assert.Null(after.ReleaseId);
            Assert.Equal(before.Progress.OrderBy(p => p.Key.Value), after.Progress.OrderBy(p => p.Key.Value));
            return after;
        }

        var first = await InterruptAfterFirstMergeAsync(service, request);
        var member = (await store.GetAsync(id, default))!.Repositories[1];
        var record = await AssertReleaseRefusedAsync("unfinished batch");
        Assert.NotNull(record.ActiveBatchId);

        // A lost submission response leaves only uncertainty: the PR may still land.
        var submit = new StubMergeExecutor();
        submit.ConfigurePr(2, _ => throw new IOException("Lost response after enrollment"));
        await Assert.ThrowsAsync<IOException>(() => service.ExecuteMergeAsync(request, submit));
        record = await AssertReleaseRefusedAsync("reconciliation");
        Assert.True(record.ReconciliationRequired);
        Assert.True(await store.TryClearReconciliationRequiredAsync(id, record.Version, default));
        await AssertReleaseRefusedAsync("unfinished batch after reconciliation");

        // NeedsYou after a definite failure keeps the batch, its receipts and its reservation.
        submit.ConfigurePr(2, r => NoeResult<MergeOutcome>.Success(MergedOutcome(r, GitRevision.New()).Value with
            { Status = MergeStatus.BlockedByChecks, MergeCommitSha = null }));
        Assert.Equal(TaskFolderMergeStatus.PartialFailureNeedsYou, (await service.ExecuteMergeAsync(request, submit)).Value.Status);
        await AssertReleaseRefusedAsync("needs you");

        // A submission in flight holds a live claim and a pending marker. A queue receipt follows it.
        var dispatched = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var respond = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        submit.BeforeResult = async () =>
        {
            dispatched.SetResult();
            await respond.Task.WaitAsync(TimeSpan.FromSeconds(10));
        };
        submit.ConfigurePr(2, r => NoeResult<MergeOutcome>.Success(MergedOutcome(r, GitRevision.New()).Value with
            { Status = MergeStatus.EnqueuedInMergeQueue, MergeCommitSha = null }));
        var running = service.ExecuteMergeAsync(request, submit);
        await dispatched.Task.WaitAsync(TimeSpan.FromSeconds(10));
        await AssertReleaseRefusedAsync("submission in flight");
        respond.SetResult();
        Assert.Equal(TaskFolderMergeStatus.PendingMergeQueue, (await running).Value.Status);
        record = await AssertReleaseRefusedAsync("queued");
        Assert.Equal(MergeStatus.EnqueuedInMergeQueue, record.Progress[member.ProjectId].Outcome!.Status);

        // Once the queue lands the PR, the batch is complete and the folder can go.
        submit.BeforeResult = null;
        var landed = GitRevision.New();
        submit.ConfigurePr(2, r => MergedOutcome(r, landed));
        var done = (await service.ExecuteMergeAsync(request, submit)).Value;
        Assert.Equal(TaskFolderMergeStatus.AllMerged, done.Status);
        Assert.Equal([first, landed], done.AlreadyMergedPrs.Select(m => m.MergeCommitSha));
        Assert.True((await service.ReleaseFolderAsync(id, CancellationToken.None)).Value);
        Assert.Null(await store.GetRecordAsync(id, default));
    }
}

