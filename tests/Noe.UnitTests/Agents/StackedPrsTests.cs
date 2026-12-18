using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Agents;
using Noe.Agents.Stacks;
using Noe.Contracts.Agents;
using Noe.Data;
using Noe.Git.Runner;
using Noe.Git.Worktrees;
using Noe.Primitives;

namespace Noe.UnitTests.Agents;

public sealed partial class StackedPrsTests : IDisposable
{
    private readonly DirectoryInfo _temp = Directory.CreateTempSubdirectory("noe-a04-tests-");
    private readonly GitProcessRunner _runner = new();
    private readonly FakeTimeProvider _time = new(new DateTimeOffset(2026, 12, 18, 18, 0, 0, TimeSpan.Zero));

    public void Dispose()
    {
        try
        {
            if (_temp.Exists)
                _temp.Delete(recursive: true);
        }
        catch (IOException)
        {
            // Best-effort cleanup of temp directory.
        }
    }

    private async Task<string> GitAsync(string repo, params string[] args)
    {
        var result = await _runner.RunAsync(repo, args);
        Assert.True(result.ExitCode == 0, $"git {string.Join(' ', args)}: {result.Stderr}");
        return result.Stdout.TrimEnd('\r', '\n');
    }

    private async Task<string> InitRepoAsync(string name)
    {
        var repo = Path.Combine(_temp.FullName, name);
        Directory.CreateDirectory(repo);
        await GitAsync(repo, "init", "-q", "-b", "main");
        await GitAsync(repo, "config", "user.name", "Noe Tests");
        await GitAsync(repo, "config", "user.email", "noe@example.invalid");
        await GitAsync(repo, "config", "commit.gpgSign", "false");
        File.WriteAllText(Path.Combine(repo, "README.md"), $"# {name}\n");
        await GitAsync(repo, "add", "-A");
        await GitAsync(repo, "commit", "-q", "-m", "initial");
        return repo;
    }

    private static PrStackDescriptor BuildThreeNodeStack(
        WorkItemId? workItemId = null,
        ProjectId? projectId = null,
        VerificationState node1State = VerificationState.Verified,
        VerificationState node2State = VerificationState.Verified,
        VerificationState node3State = VerificationState.Pending)
    {
        var wi = workItemId ?? new WorkItemId("wi-stack-1");
        var proj = projectId ?? new ProjectId("proj-core");
        var policy = Sha256Digest.Compute("policy-v1");
        var mainSha = GitRevision.New();
        var head1 = GitRevision.New();
        var head2 = GitRevision.New();
        var head3 = GitRevision.New();

        var b1 = StackedPrService.FormatStackBranchName(wi, 1);
        var b2 = StackedPrService.FormatStackBranchName(wi, 2);
        var b3 = StackedPrService.FormatStackBranchName(wi, 3);

        var r1 = RoundKey.Create(proj, "MarioGK/Noe", 101, head1, mainSha, policy, 1);
        var r2 = RoundKey.Create(proj, "MarioGK/Noe", 102, head2, head1, policy, 1);
        var r3 = RoundKey.Create(proj, "MarioGK/Noe", 103, head3, head2, policy, 1);

        return new PrStackDescriptor(
            wi,
            proj,
            "MarioGK/Noe",
            "main",
            StackMergePolicy.AllOrNone,
            [
                new PrStackNode(1, 101, b1, "main", head1, mainSha, r1, node1State, IsMerged: false),
                new PrStackNode(2, 102, b2, b1, head2, head1, r2, node2State, IsMerged: false),
                new PrStackNode(3, 103, b3, b2, head3, head2, r3, node3State, IsMerged: false)
            ],
            DateTimeOffset.UtcNow);
    }

    // ---------- 1. Stacked PR Chain Creation, Validation & DAG Acyclicity ----------

    [Fact]
    public async Task StackedPr_CreateThreeNodeStack_ComputesChipLabelsAndEligibleBottomNode()
    {
        var service = new StackedPrService(new InMemoryPrStackStore(), timeProvider: _time);
        var stack = BuildThreeNodeStack(
            node1State: VerificationState.Verified,
            node2State: VerificationState.Verified,
            node3State: VerificationState.Pending);

        var registered = await service.RegisterStackAsync(stack, CancellationToken.None);
        Assert.True(registered.IsSuccess, registered.Error?.Message);

        var fetched = await service.GetStackAsync(stack.WorkItemId, CancellationToken.None);
        Assert.NotNull(fetched);
        Assert.Equal(3, fetched.Nodes.Count);
        Assert.Equal("1/3", StackedPrService.GetStackChipLabel(fetched, 101));
        Assert.Equal("2/3", StackedPrService.GetStackChipLabel(fetched, 102));
        Assert.Equal("3/3", StackedPrService.GetStackChipLabel(fetched, 103));

        // Only bottom node 1/3 is eligible to merge; node 2/3 is blocked even though Verified.
        var eligible = service.GetEligibleToMergeNode(fetched);
        Assert.NotNull(eligible);
        Assert.Equal(101, eligible.PrNumber);

        var eval = service.EvaluateAllNodes(fetched);
        Assert.True(eval[0].IsEligibleToMerge);
        Assert.Equal("1/3", eval[0].StackChipLabel);

        Assert.False(eval[1].IsEligibleToMerge);
        Assert.Equal("2/3", eval[1].StackChipLabel);
        Assert.Equal(MergeStatus.BlockedByPolicy, eval[1].MergeStatus);
        Assert.Contains("1/3", eval[1].BlockReason);

        Assert.False(eval[2].IsEligibleToMerge);
        Assert.Equal("3/3", eval[2].StackChipLabel);
        Assert.Equal(MergeStatus.BlockedByPolicy, eval[2].MergeStatus);
    }

    [Fact]
    public async Task StackedPr_RejectsCyclesDuplicatesAndBrokenLinkage()
    {
        var service = new StackedPrService(new InMemoryPrStackStore(), timeProvider: _time);
        var proj = ProjectId.New();
        var sha = GitRevision.New();

        // 2-node branch cycle: b1 -> b2 -> b1
        var twoNodeCycle = new PrStackDescriptor(
            WorkItemId.New(), proj, "org/repo", "main", StackMergePolicy.AllOrNone,
            [
                new PrStackNode(1, 10, "feat/a", "feat/b", sha, sha, null, VerificationState.Pending, false),
                new PrStackNode(2, 11, "feat/b", "feat/a", sha, sha, null, VerificationState.Pending, false)
            ],
            _time.GetUtcNow());
        var cycleRes = await service.RegisterStackAsync(twoNodeCycle, CancellationToken.None);
        Assert.False(cycleRes.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, cycleRes.Error.Code);
        Assert.Contains("Cycle", cycleRes.Error.Message, StringComparison.OrdinalIgnoreCase);

        // 3-node cycle in tail: b1 -> main, b2 -> b3, b3 -> b2
        var tailCycle = new PrStackDescriptor(
            WorkItemId.New(), proj, "org/repo", "main", StackMergePolicy.AllOrNone,
            [
                new PrStackNode(1, 10, "feat/1", "main", sha, sha, null, VerificationState.Pending, false),
                new PrStackNode(2, 11, "feat/2", "feat/3", sha, sha, null, VerificationState.Pending, false),
                new PrStackNode(3, 12, "feat/3", "feat/2", sha, sha, null, VerificationState.Pending, false)
            ],
            _time.GetUtcNow());
        var tailCycleRes = await service.RegisterStackAsync(tailCycle, CancellationToken.None);
        Assert.False(tailCycleRes.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, tailCycleRes.Error.Code);
        Assert.Contains("Cycle", tailCycleRes.Error.Message, StringComparison.OrdinalIgnoreCase);

        // Self-cycle: branch == baseBranch
        var selfCycle = new PrStackDescriptor(
            WorkItemId.New(), proj, "org/repo", "main", StackMergePolicy.AllOrNone,
            [new PrStackNode(1, 10, "feat/self", "feat/self", sha, sha, null, VerificationState.Pending, false)],
            _time.GetUtcNow());
        var selfCycleRes = await service.RegisterStackAsync(selfCycle, CancellationToken.None);
        Assert.False(selfCycleRes.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, selfCycleRes.Error.Code);

        // Duplicate PR number
        var dupPr = new PrStackDescriptor(
            WorkItemId.New(), proj, "org/repo", "main", StackMergePolicy.AllOrNone,
            [
                new PrStackNode(1, 50, "feat/1", "main", sha, sha, null, VerificationState.Pending, false),
                new PrStackNode(2, 50, "feat/2", "feat/1", sha, sha, null, VerificationState.Pending, false)
            ],
            _time.GetUtcNow());
        var dupPrRes = await service.RegisterStackAsync(dupPr, CancellationToken.None);
        Assert.False(dupPrRes.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, dupPrRes.Error.Code);
        Assert.Contains("Duplicate PR", dupPrRes.Error.Message, StringComparison.OrdinalIgnoreCase);

        // Duplicate branch name
        var dupBranch = new PrStackDescriptor(
            WorkItemId.New(), proj, "org/repo", "main", StackMergePolicy.AllOrNone,
            [
                new PrStackNode(1, 51, "feat/same", "main", sha, sha, null, VerificationState.Pending, false),
                new PrStackNode(2, 52, "feat/same", "feat/same", sha, sha, null, VerificationState.Pending, false)
            ],
            _time.GetUtcNow());
        var dupBranchRes = await service.RegisterStackAsync(dupBranch, CancellationToken.None);
        Assert.False(dupBranchRes.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, dupBranchRes.Error.Code);

        // Broken parent-child baseBranch linkage (node 2 targets main while node 1 is unmerged)
        var brokenLink = new PrStackDescriptor(
            WorkItemId.New(), proj, "org/repo", "main", StackMergePolicy.AllOrNone,
            [
                new PrStackNode(1, 61, "feat/1", "main", sha, sha, null, VerificationState.Pending, false),
                new PrStackNode(2, 62, "feat/2", "main", sha, sha, null, VerificationState.Pending, false)
            ],
            _time.GetUtcNow());
        var brokenLinkRes = await service.RegisterStackAsync(brokenLink, CancellationToken.None);
        Assert.False(brokenLinkRes.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, brokenLinkRes.Error.Code);
        Assert.Contains("linkage", brokenLinkRes.Error.Message, StringComparison.OrdinalIgnoreCase);
    }

    // ---------- 2. Bottom-Up Merge Invariant & Cascade Retarget/Restack Plan ----------

    [Fact]
    public async Task StackedPr_Node2CannotMergeBeforeNode1_AndMergingNode1ProducesRestackPlanForNodes2And3()
    {
        var executor = new StubMergeExecutor();
        var service = new StackedPrService(new InMemoryPrStackStore(), executor, _time);
        var stack = BuildThreeNodeStack(
            node1State: VerificationState.Verified,
            node2State: VerificationState.Verified,
            node3State: VerificationState.Verified);

        var reg = await service.RegisterStackAsync(stack, CancellationToken.None);
        Assert.True(reg.IsSuccess);
        var initial = reg.Value;

        var staleRound2 = initial.Nodes[1].ActiveRoundKey!.Value;
        var staleRound3 = initial.Nodes[2].ActiveRoundKey!.Value;

        // Node 2 CANNOT merge while node 1 is unmerged (checked via CanMergeNode, AdvanceAfterMergeAsync, and ExecuteBottomUpMergeAsync).
        Assert.False(service.CanMergeNode(initial, 102, out var blockReason));
        Assert.Contains("101", blockReason);

        var prematureAdvance = await service.AdvanceAfterMergeAsync(stack.WorkItemId, 102, GitRevision.New(), CancellationToken.None);
        Assert.False(prematureAdvance.IsSuccess);
        Assert.Equal(NoeErrorCode.Conflict, prematureAdvance.Error.Code);

        var mergeCtx = new StackMergeContext(AuthorityTerm.New(), Sha256Digest.Compute("policy-v1"));
        var prematureExec = await service.ExecuteBottomUpMergeAsync(stack.WorkItemId, 102, mergeCtx, CancellationToken.None);
        Assert.False(prematureExec.IsSuccess);
        Assert.Equal(NoeErrorCode.Conflict, prematureExec.Error.Code);
        Assert.Empty(executor.Requests);

        // Merge node 1 bottom-up -> retargets node 2 to main, produces ordered restack plan for 2 & 3, invalidates stale rounds!
        var mergeSha1 = GitRevision.New();
        executor.ConfigurePr(101, req => NoeResult<MergeOutcome>.Success(new MergeOutcome(
            MergeStatus.Merged, req.RoundKey, req.PrNumber, req.ExpectedHeadSha, mergeSha1, 0, null, null, _time.GetUtcNow())));

        var exec1 = await service.ExecuteBottomUpMergeAsync(stack.WorkItemId, 101, mergeCtx, CancellationToken.None);
        Assert.True(exec1.IsSuccess, exec1.Error?.Message);
        Assert.Single(executor.Requests);
        Assert.Equal(101, executor.Requests[0].PrNumber);

        var plan = exec1.Value.RestackPlan;
        Assert.NotNull(plan);
        Assert.Equal(RestackTriggerKind.ParentMerged, plan.Trigger);
        Assert.Equal(101, plan.TriggerPrNumber);
        Assert.Equal(mergeSha1, plan.TriggerNewSha);
        Assert.Equal(2, plan.Steps.Count);
        Assert.Equal(new[] { staleRound2, staleRound3 }, plan.InvalidatedRoundKeys);

        // Step 1: PR #102 retargets from noe/<wi>/1 -> main, newBaseSha = mergeSha1, invalidates round2.
        var step1 = plan.Steps[0];
        Assert.Equal(1, step1.StepOrder);
        Assert.Equal(2, step1.Position);
        Assert.Equal(102, step1.PrNumber);
        Assert.Equal(initial.Nodes[0].BranchName, step1.PreviousBaseBranch);
        Assert.Equal("main", step1.TargetBaseBranch);
        Assert.True(step1.RetargetBaseBranch);
        Assert.Equal(mergeSha1, step1.NewBaseSha);
        Assert.True(step1.InvalidateVerificationRound);
        Assert.Equal(staleRound2, step1.InvalidatedRoundKey);
        Assert.True(step1.StartNewVerificationRound);

        // Step 2: PR #103 rebases onto PR #102, invalidates round3.
        var step2 = plan.Steps[1];
        Assert.Equal(2, step2.StepOrder);
        Assert.Equal(3, step2.Position);
        Assert.Equal(103, step2.PrNumber);
        Assert.Equal(initial.Nodes[1].BranchName, step2.TargetBaseBranch);
        Assert.False(step2.RetargetBaseBranch);
        Assert.Null(step2.NewBaseSha);
        Assert.True(step2.InvalidateVerificationRound);
        Assert.Equal(staleRound3, step2.InvalidatedRoundKey);

        // Updated stack state: node 1 merged, node 2 retargeted to main & invalidated, node 3 invalidated.
        var updated = exec1.Value.UpdatedStack;
        Assert.True(updated.Nodes[0].IsMerged);
        Assert.Equal(mergeSha1, updated.Nodes[0].MergeCommitSha);
        Assert.Equal("main", updated.Nodes[1].BaseBranchName);
        Assert.Equal(mergeSha1, updated.Nodes[1].BaseSha);
        Assert.Equal(VerificationState.Invalidated, updated.Nodes[1].VerificationState);
        Assert.Null(updated.Nodes[1].ActiveRoundKey);
        Assert.Equal(VerificationState.Invalidated, updated.Nodes[2].VerificationState);
        Assert.Null(updated.Nodes[2].ActiveRoundKey);

        // Node 2 is NOT eligible until re-verified on its new base.
        Assert.Null(service.GetEligibleToMergeNode(updated));

        // Once node 2 finishes restack and passes new verification round, it becomes the eligible bottom node.
        var newHead2 = GitRevision.New();
        var newRound2 = RoundKey.Create(updated.ProjectId, updated.RepositoryId, 102, newHead2, mergeSha1, mergeCtx.PolicyDigest, 2);
        var reverified2 = await service.UpdateNodeVerificationAsync(
            updated.WorkItemId, 102, VerificationState.Verified, newRound2, newHead2, mergeSha1, CancellationToken.None);
        Assert.True(reverified2.IsSuccess);
        Assert.Equal(102, service.GetEligibleToMergeNode(reverified2.Value)?.PrNumber);
    }

    [Fact]
    public async Task StackedPr_ParentHeadChange_ProducesRebaseRestackPlanAndInvalidatesDescendants()
    {
        var service = new StackedPrService(new InMemoryPrStackStore(), timeProvider: _time);
        var stack = BuildThreeNodeStack(
            node1State: VerificationState.Verified,
            node2State: VerificationState.Verified,
            node3State: VerificationState.Verified);
        var reg = await service.RegisterStackAsync(stack, CancellationToken.None);
        Assert.True(reg.IsSuccess);

        var newHead1 = GitRevision.New();
        var updated = await service.UpdateParentHeadAsync(
            stack.WorkItemId, 101, newHead1, RestackStrategy.LocalRebaseForceWithLease, CancellationToken.None);
        Assert.True(updated.IsSuccess);

        var plan = updated.Value.RestackPlan;
        Assert.Equal(RestackTriggerKind.ParentHeadChanged, plan.Trigger);
        Assert.Equal(2, plan.Steps.Count);
        Assert.Equal(reg.Value.Nodes[0].BranchName, plan.Steps[0].TargetBaseBranch);
        Assert.False(plan.Steps[0].RetargetBaseBranch);
        Assert.Equal(newHead1, plan.Steps[0].NewBaseSha);
        Assert.Equal(RestackStrategy.LocalRebaseForceWithLease, plan.Steps[0].Strategy);
        Assert.Equal(VerificationState.Invalidated, updated.Value.Stack.Nodes[1].VerificationState);
        Assert.Equal(VerificationState.Invalidated, updated.Value.Stack.Nodes[2].VerificationState);
    }

    // ---------- 3. Cross-Link PR Body Footer Idempotent Replace ----------

    [Fact]
    public async Task PrBodyFooter_StackAndTaskFooters_RenderStatusMarkersAndIdempotentlyReplace()
    {
        var service = new StackedPrService(new InMemoryPrStackStore(), timeProvider: _time);
        var stack = BuildThreeNodeStack(
            node1State: VerificationState.Verified,
            node2State: VerificationState.Pending,
            node3State: VerificationState.Pending);
        var reg = await service.RegisterStackAsync(stack, CancellationToken.None);
        Assert.True(reg.IsSuccess);

        var originalBody = "Implements core stack support.\n\n## Notes\n- Tested locally.";
        var withFooter1 = service.UpsertPrBodyFooter(originalBody, reg.Value, currentPrNumber: 102);

        Assert.Contains($"<!-- noe:stack:{stack.WorkItemId.Value} -->", withFooter1);
        Assert.Contains($"<!-- /noe:stack:{stack.WorkItemId.Value} -->", withFooter1);
        Assert.Contains("| `1/3` | #101 | `noe/wi-stack-1/1` | `main` | Verified |", withFooter1);
        Assert.Contains("| `2/3` | #102 ← this PR | `noe/wi-stack-1/2` | `noe/wi-stack-1/1` | Pending |", withFooter1);
        Assert.Contains("| `3/3` | #103 | `noe/wi-stack-1/3` | `noe/wi-stack-1/2` | Pending |", withFooter1);
        Assert.Contains("Implements core stack support.", withFooter1);

        // Idempotent second call with identical state must produce byte-for-byte identical output.
        var withFooter2 = service.UpsertPrBodyFooter(withFooter1, reg.Value, currentPrNumber: 102);
        Assert.Equal(withFooter1, withFooter2);

        // Advance node 1 to merged and preserve trailing user text after footer.
        var bodyWithTrailing = withFooter2 + "\n\nFooter user note.";
        var afterMerge = await service.AdvanceAfterMergeAsync(stack.WorkItemId, 101, GitRevision.New(), CancellationToken.None);
        Assert.True(afterMerge.IsSuccess);

        var updatedBody = service.UpsertPrBodyFooter(bodyWithTrailing, afterMerge.Value, currentPrNumber: 102);
        Assert.Equal(1, CountOccurrences(updatedBody, $"<!-- noe:stack:{stack.WorkItemId.Value} -->"));
        Assert.Contains("| `1/3` | #101 | `noe/wi-stack-1/1` | `main` | Merged |", updatedBody);
        Assert.Contains("| `2/3` | #102 ← this PR | `noe/wi-stack-1/2` | `main` | Invalidated (BaseMoved) |", updatedBody);
        Assert.EndsWith("\n\nFooter user note.", updatedBody, StringComparison.Ordinal);

        // Multi-repo task folder footer: <!-- noe:task:{taskId} --> idempotent replace.
        var taskWorkItem = new WorkItemId("task-multi-1");
        var projApi = new ProjectId("proj-api");
        var projWeb = new ProjectId("proj-web");
        var folder = new TaskFolderDescriptor(
            taskWorkItem, WorkspaceId.New(), SandboxId.New(), "/home/node/tasks/task-multi-1",
            StackMergePolicy.AllOrNone, LeaseId.New(),
            [
                new TaskFolderRepoEntry(projApi, "org/api", "api", "/home/node/tasks/task-multi-1/api", LeaseId.New(), 11, GitRevision.New(), GitRevision.New(), null, VerificationState.Verified, 1, false),
                new TaskFolderRepoEntry(projWeb, "org/web", "web", "/home/node/tasks/task-multi-1/web", LeaseId.New(), 22, GitRevision.New(), GitRevision.New(), null, VerificationState.Pending, 2, false)
            ],
            _time.GetUtcNow(), _time.GetUtcNow());

        var taskBody1 = PrBodyFooterGenerator.UpsertTaskFolderFooter("Cross-repo feature.", folder, projApi);
        Assert.Contains("<!-- noe:task:task-multi-1 -->", taskBody1);
        Assert.Contains("| 1 | `org/api` | #11 ← this PR | Verified |", taskBody1);
        Assert.Contains("| 2 | `org/web` | #22 | Pending |", taskBody1);
        var taskBody2 = PrBodyFooterGenerator.UpsertTaskFolderFooter(taskBody1, folder, projApi);
        Assert.Equal(taskBody1, taskBody2);
    }

    // ---------- 4. Real-Git Multi-Repo Task Folder Creation, Rollback & Sorted Combined Leases ----------

    [Fact]
    public async Task TaskFolder_RealGitCreation_SortedCombinedLeases_AndRollbackOnFailure()
    {
        var repoApi = await InitRepoAsync("api");
        var repoWeb = await InitRepoAsync("web");
        var repoSdk = await InitRepoAsync("sdk");
        var root = Path.Combine(_temp.FullName, "sandbox-root");

        var leaseManager = new WorktreeMutationLeaseManager(timeProvider: _time);
        var worktreeManager = new GitWorktreeManager(_runner, leases: leaseManager);
        var multiRepoFolders = new MultiRepoTaskFolders(worktreeManager, root);
        var service = new TaskFolderService(
            new InMemoryTaskFolderStore(),
            multiRepoFolders,
            leaseManager,
            timeProvider: _time);

        var workspaceId = new WorkspaceId("ws-multi");
        var sandboxId = new SandboxId("sb-1");
        var ownerThread = new ThreadId("thread-bot-1");

        // Provision in reverse slug order (web, sdk, api) with custom MergeOrder (web=1, api=2, sdk=3).
        var workItem = new WorkItemId("task-real-git-1");
        var provision = await service.ProvisionFolderAsync(new TaskFolderProvisionRequest(
            workItem,
            workspaceId,
            sandboxId,
            ownerThread,
            OwnerEpoch.New(),
            [
                new TaskFolderRepoProvisionSpec(new ProjectId("p-web"), "org/web", "web", repoWeb, "HEAD", MergeOrder: 1, BranchName: "noe/task-1"),
                new TaskFolderRepoProvisionSpec(new ProjectId("p-sdk"), "org/sdk", "sdk", repoSdk, "HEAD", MergeOrder: 3, BranchName: "noe/task-1"),
                new TaskFolderRepoProvisionSpec(new ProjectId("p-api"), "org/api", "api", repoApi, "HEAD", MergeOrder: 2, BranchName: "noe/task-1")
            ],
            StackMergePolicy.AllOrNone), CancellationToken.None);

        Assert.True(provision.IsSuccess, provision.Error?.Message);
        var descriptor = provision.Value;
        Assert.Equal(Path.Combine(multiRepoFolders.Root, "tasks", workItem.Value), descriptor.FolderPath);
        Assert.Equal(new[] { "web", "api", "sdk" }, descriptor.Repositories.Select(r => r.RelativePath)); // Declared MergeOrder 1,2,3
        Assert.All(descriptor.Repositories, r => Assert.True(Directory.Exists(r.WorktreeId)));

        // Verify combined mutation leases were acquired in STRICT sorted ordinal canonical-path order (api < sdk < web).
        var leaseGroup = service.GetActiveLeaseGroup(workItem);
        Assert.NotNull(leaseGroup);
        Assert.Equal(3, leaseGroup.Leases.Count);
        var acquiredPaths = leaseGroup.Leases.Select(l => l.WorktreePath).ToArray();
        var expectedSorted = acquiredPaths.Order(StringComparer.Ordinal).ToArray();
        Assert.Equal(expectedSorted, acquiredPaths);
        Assert.EndsWith(Path.DirectorySeparatorChar + "api", acquiredPaths[0], StringComparison.Ordinal);
        Assert.EndsWith(Path.DirectorySeparatorChar + "sdk", acquiredPaths[1], StringComparison.Ordinal);
        Assert.EndsWith(Path.DirectorySeparatorChar + "web", acquiredPaths[2], StringComparison.Ordinal);

        // Conflicting writer lease on any worktree is blocked while the task folder holds its combined lease.
        var conflict = await leaseManager.TryAcquireAsync(
            new WorktreeLeaseRequest(acquiredPaths[0], new ThreadId("other-thread"), 1, "conflict"));
        Assert.Null(conflict);

        // Rollback-on-failure: when a later repo fails (unknown revision), earlier created worktrees are rolled back cleanly.
        var badWorkItem = new WorkItemId("task-rollback-1");
        var failedProvision = await service.ProvisionFolderAsync(new TaskFolderProvisionRequest(
            badWorkItem,
            workspaceId,
            sandboxId,
            ownerThread,
            OwnerEpoch.New(),
            [
                new TaskFolderRepoProvisionSpec(new ProjectId("p-api-2"), "org/api", "api", repoApi, "HEAD", MergeOrder: 1),
                new TaskFolderRepoProvisionSpec(new ProjectId("p-web-2"), "org/web", "web", repoWeb, "no-such-revision", MergeOrder: 2)
            ]), CancellationToken.None);

        Assert.False(failedProvision.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, failedProvision.Error.Code);
        Assert.False(Directory.Exists(multiRepoFolders.GetTaskPath(badWorkItem.Value)));
        Assert.Null(await service.GetFolderAsync(badWorkItem, CancellationToken.None));
        // Only main + task-real-git-1 remain on repoApi (rollback removed task-rollback-1's api worktree).
        Assert.Equal(2, (await worktreeManager.ListAsync(repoApi)).Count);

        // Release folder: releases all combined leases and removes all 3 worktrees cleanly.
        var released = await service.ReleaseFolderAsync(workItem, CancellationToken.None);
        Assert.True(released.IsSuccess);
        Assert.True(released.Value);
        Assert.False(Directory.Exists(descriptor.FolderPath));
        Assert.Null(await service.GetFolderAsync(workItem, CancellationToken.None));
        Assert.Single(await worktreeManager.ListAsync(repoApi));
        Assert.Single(await worktreeManager.ListAsync(repoWeb));
        Assert.Single(await worktreeManager.ListAsync(repoSdk));

        // After release, another holder can immediately acquire a lease on the path.
        var afterReleaseLease = await leaseManager.TryAcquireAsync(
            new WorktreeLeaseRequest(acquiredPaths[0], new ThreadId("other-thread"), 1, "now-free"));
        Assert.NotNull(afterReleaseLease);
    }

    // ---------- 5. AllOrNone Merge Policy & Explicit Non-Atomic Partial Failure (§20.9) ----------

    [Fact]
    public async Task TaskFolder_AllOrNone_HoldsUntilAllVerified_ThenMergesInDeclaredOrder()
    {
        var executor = new StubMergeExecutor();
        var service = new TaskFolderService(new InMemoryTaskFolderStore(), mergeExecutor: executor, timeProvider: _time);
        var policy = Sha256Digest.Compute("policy-all-or-none");

        var workItem = new WorkItemId("task-all-or-none-ok");
        var p1 = new ProjectId("proj-db");
        var p2 = new ProjectId("proj-api");
        var p3 = new ProjectId("proj-web");

        var entry1 = MakeRepoEntry(p1, "org/db", "db", prNumber: 11, mergeOrder: 1, VerificationState.Verified, policy);
        var entry2 = MakeRepoEntry(p2, "org/api", "api", prNumber: 22, mergeOrder: 2, VerificationState.Verified, policy);
        var entry3 = MakeRepoEntry(p3, "org/web", "web", prNumber: 33, mergeOrder: 3, VerificationState.Pending, policy);

        // Register out of order (3, 1, 2) to prove declared MergeOrder governs execution order.
        var created = await service.CreateFolderAsync(new TaskFolderDescriptor(
            workItem, WorkspaceId.New(), SandboxId.New(), "/home/node/tasks/task-all-or-none-ok",
            StackMergePolicy.AllOrNone, LeaseId.New(),
            [entry3, entry1, entry2],
            _time.GetUtcNow(), _time.GetUtcNow()), CancellationToken.None);
        Assert.True(created.IsSuccess);

        var mergeRequest = new TaskFolderMergeRequest(workItem, AuthorityTerm.New(), policy);

        // Only 2 of 3 verified -> MUST hold EVERY merge (0 executor calls).
        var held = await service.ExecuteMergeAsync(mergeRequest, CancellationToken.None);
        Assert.True(held.IsSuccess);
        Assert.Equal(TaskFolderMergeStatus.HeldWaitingForVerification, held.Value.Status);
        Assert.False(held.Value.RaisesNeedsYou);
        Assert.Empty(held.Value.AlreadyMergedPrs);
        Assert.Equal(3, held.Value.SkippedPrs.Count);
        Assert.Empty(executor.Requests);

        // Verify PR #33 -> now all 3 are verified, so ExecuteMergeAsync merges in exact order 11 -> 22 -> 33!
        var updatedEntry3 = entry3 with { VerificationState = VerificationState.Verified };
        var upd = await service.UpdateRepositoryStateAsync(workItem, p3, updatedEntry3, CancellationToken.None);
        Assert.True(upd.IsSuccess);

        var sha1 = GitRevision.New();
        var sha2 = GitRevision.New();
        var sha3 = GitRevision.New();
        executor.ConfigurePr(11, r => MergedOutcome(r, sha1));
        executor.ConfigurePr(22, r => MergedOutcome(r, sha2));
        executor.ConfigurePr(33, r => MergedOutcome(r, sha3));

        var merged = await service.ExecuteMergeAsync(mergeRequest, CancellationToken.None);
        Assert.True(merged.IsSuccess);
        Assert.Equal(TaskFolderMergeStatus.AllMerged, merged.Value.Status);
        Assert.False(merged.Value.RaisesNeedsYou);
        Assert.Null(merged.Value.FailedPr);
        Assert.Empty(merged.Value.SkippedPrs);
        Assert.Empty(merged.Value.RevertActions);
        Assert.Equal(new[] { 11, 22, 33 }, executor.Requests.Select(r => r.PrNumber));
        Assert.Equal(new[] { 11, 22, 33 }, merged.Value.AlreadyMergedPrs.Select(m => m.PrNumber));
        Assert.Equal(new[] { sha1, sha2, sha3 }, merged.Value.AlreadyMergedPrs.Select(m => m.MergeCommitSha));
        Assert.All(merged.Value.UpdatedFolder.Repositories, r => Assert.True(r.IsMerged));
    }

    [Fact]
    public async Task TaskFolder_AllOrNone_WhenPr2FailsAfterPr1Merged_StopsBeforePr3AndProducesPartialFailureNeedsYouWithRevertAction()
    {
        var executor = new StubMergeExecutor();
        var service = new TaskFolderService(new InMemoryTaskFolderStore(), mergeExecutor: executor, timeProvider: _time);
        var policy = Sha256Digest.Compute("policy-partial-fail");

        var workItem = new WorkItemId("task-partial-fail");
        var p1 = new ProjectId("proj-1");
        var p2 = new ProjectId("proj-2");
        var p3 = new ProjectId("proj-3");

        var e1 = MakeRepoEntry(p1, "org/core", "core", prNumber: 101, mergeOrder: 1, VerificationState.Verified, policy);
        var e2 = MakeRepoEntry(p2, "org/service", "service", prNumber: 202, mergeOrder: 2, VerificationState.Verified, policy);
        var e3 = MakeRepoEntry(p3, "org/ui", "ui", prNumber: 303, mergeOrder: 3, VerificationState.Verified, policy);

        var created = await service.CreateFolderAsync(new TaskFolderDescriptor(
            workItem, WorkspaceId.New(), SandboxId.New(), "/home/node/tasks/task-partial-fail",
            StackMergePolicy.AllOrNone, LeaseId.New(),
            [e1, e2, e3],
            _time.GetUtcNow(), _time.GetUtcNow()), CancellationToken.None);
        Assert.True(created.IsSuccess);

        var mergeCommit1 = GitRevision.New();
        executor.ConfigurePr(101, r => MergedOutcome(r, mergeCommit1));
        executor.ConfigurePr(202, r => NoeResult<MergeOutcome>.Success(new MergeOutcome(
            MergeStatus.Conflict, r.RoundKey, r.PrNumber, r.ExpectedHeadSha, MergeCommitSha: null,
            UpdateAttempts: 1, NeedsYouKind.Error, "Merge conflict on main.", _time.GetUtcNow())));
        executor.ConfigurePr(303, r => MergedOutcome(r, GitRevision.New()));

        var result = await service.ExecuteMergeAsync(
            new TaskFolderMergeRequest(workItem, AuthorityTerm.New(), policy),
            CancellationToken.None);

        Assert.True(result.IsSuccess);
        var outcome = result.Value;

        // Immediately stopped after PR #202 failed: PR #303 was NEVER sent to IMergeExecutor!
        Assert.Equal(new[] { 101, 202 }, executor.Requests.Select(r => r.PrNumber));

        // Explicit PartialFailureNeedsYou outcome (§20.9)
        Assert.Equal(TaskFolderMergeStatus.PartialFailureNeedsYou, outcome.Status);
        Assert.True(outcome.RaisesNeedsYou);
        Assert.Equal(NeedsYouKind.Error, outcome.NeedsYouKind);

        // AlreadyMergedPrs: PR #101 with exact mergeCommitSha and ready-to-submit revert action
        var alreadyMerged = Assert.Single(outcome.AlreadyMergedPrs);
        Assert.Equal(101, alreadyMerged.PrNumber);
        Assert.Equal("org/core", alreadyMerged.RepositoryId);
        Assert.Equal(mergeCommit1, alreadyMerged.MergeCommitSha);
        Assert.NotNull(alreadyMerged.RevertAction);

        var revert = Assert.Single(outcome.RevertActions);
        Assert.Equal(alreadyMerged.RevertAction, revert);
        Assert.Equal(p1, revert.ProjectId);
        Assert.Equal("org/core", revert.RepositoryId);
        Assert.Equal(101, revert.OriginalPrNumber);
        Assert.Equal(mergeCommit1, revert.MergeCommitSha);
        Assert.Equal("main", revert.BaseBranch);
        Assert.Contains("revert", revert.RevertBranchName, StringComparison.OrdinalIgnoreCase);
        Assert.Contains(mergeCommit1.Value, revert.Body, StringComparison.Ordinal);
        Assert.Contains("202", revert.Body, StringComparison.Ordinal);

        // FailedPr: PR #202
        Assert.NotNull(outcome.FailedPr);
        Assert.Equal(202, outcome.FailedPr.PrNumber);
        Assert.Equal("org/service", outcome.FailedPr.RepositoryId);
        Assert.Equal(MergeStatus.Conflict, outcome.FailedPr.MergeStatus);

        // SkippedPrs: PR #303
        var skipped = Assert.Single(outcome.SkippedPrs);
        Assert.Equal(303, skipped.PrNumber);
        Assert.Equal("org/ui", skipped.RepositoryId);

        // Stored descriptor reflects PR #101 merged, #202 & #303 unmerged.
        Assert.True(outcome.UpdatedFolder.Repositories[0].IsMerged);
        Assert.False(outcome.UpdatedFolder.Repositories[1].IsMerged);
        Assert.False(outcome.UpdatedFolder.Repositories[2].IsMerged);
    }

    // ---------- 6. Independent Merge Policy ----------

    [Fact]
    public async Task TaskFolder_Independent_MergesVerifiedPrWithoutWaitingForPendingPr()
    {
        var executor = new StubMergeExecutor();
        var service = new TaskFolderService(new InMemoryTaskFolderStore(), mergeExecutor: executor, timeProvider: _time);
        var policy = Sha256Digest.Compute("policy-independent");

        var workItem = new WorkItemId("task-independent-1");
        var p1 = new ProjectId("proj-pending");
        var p2 = new ProjectId("proj-ready");

        var e1 = MakeRepoEntry(p1, "org/pending", "pending", prNumber: 401, mergeOrder: 1, VerificationState.Pending, policy);
        var e2 = MakeRepoEntry(p2, "org/ready", "ready", prNumber: 402, mergeOrder: 2, VerificationState.Verified, policy);

        var created = await service.CreateFolderAsync(new TaskFolderDescriptor(
            workItem, WorkspaceId.New(), SandboxId.New(), "/home/node/tasks/task-independent-1",
            StackMergePolicy.Independent, LeaseId.New(),
            [e1, e2],
            _time.GetUtcNow(), _time.GetUtcNow()), CancellationToken.None);
        Assert.True(created.IsSuccess);

        var sha402 = GitRevision.New();
        executor.ConfigurePr(402, r => MergedOutcome(r, sha402));

        var firstPass = await service.ExecuteMergeAsync(
            new TaskFolderMergeRequest(workItem, AuthorityTerm.New(), policy),
            CancellationToken.None);

        Assert.True(firstPass.IsSuccess);
        Assert.Equal(TaskFolderMergeStatus.PartiallyMergedIndependent, firstPass.Value.Status);
        Assert.False(firstPass.Value.RaisesNeedsYou);
        Assert.Single(executor.Requests);
        Assert.Equal(402, executor.Requests[0].PrNumber);
        Assert.Single(firstPass.Value.AlreadyMergedPrs);
        Assert.Equal(402, firstPass.Value.AlreadyMergedPrs[0].PrNumber);
        Assert.Single(firstPass.Value.SkippedPrs);
        Assert.Equal(401, firstPass.Value.SkippedPrs[0].PrNumber);

        // Now verify PR #401 and run second pass -> merges #401 without re-merging #402!
        await service.UpdateRepositoryStateAsync(workItem, p1, e1 with { VerificationState = VerificationState.Verified }, CancellationToken.None);
        var sha401 = GitRevision.New();
        executor.ConfigurePr(401, r => MergedOutcome(r, sha401));

        var secondPass = await service.ExecuteMergeAsync(
            new TaskFolderMergeRequest(workItem, AuthorityTerm.New(), policy),
            CancellationToken.None);

        Assert.True(secondPass.IsSuccess);
        Assert.Equal(TaskFolderMergeStatus.AllMerged, secondPass.Value.Status);
        Assert.Equal(new[] { 402, 401 }, executor.Requests.Select(r => r.PrNumber));
        Assert.All(secondPass.Value.UpdatedFolder.Repositories, r => Assert.True(r.IsMerged));
    }

    [Theory]
    [InlineData(StackMergePolicy.AllOrNone)]
    [InlineData(StackMergePolicy.Independent)]
    public async Task TaskFolder_QueueWaitsForConfirmedCommit_AndOrderedMergesSuspend(StackMergePolicy policy)
    {
        var store = new InMemoryTaskFolderStore();
        var executor = new StubMergeExecutor();
        var service = new TaskFolderService(store, mergeExecutor: executor);
        var request = await CreateVerifiedPairAsync(service, policy);
        executor.ConfigurePr(1, r => NoeResult<MergeOutcome>.Success(
            MergedOutcome(r, GitRevision.New()).Value with { Status = MergeStatus.EnqueuedInMergeQueue }));
        executor.ConfigurePr(2, r => MergedOutcome(r, GitRevision.New()));

        var pending = (await service.ExecuteMergeAsync(request)).Value;
        Assert.Equal(TaskFolderMergeStatus.PendingMergeQueue, pending.Status);
        Assert.False(pending.UpdatedFolder.Repositories[0].IsMerged);
        Assert.DoesNotContain(pending.AlreadyMergedPrs, m => m.PrNumber == 1);
        Assert.Equal(policy == StackMergePolicy.Independent, pending.UpdatedFolder.Repositories[1].IsMerged);
        Assert.Equal(policy == StackMergePolicy.Independent ? 2 : 1, executor.Requests.Count);
        var stored = await store.GetRecordAsync(request.WorkItemId, default);
        var queued = stored!.Progress[pending.UpdatedFolder.Repositories[0].ProjectId].Outcome;
        Assert.Equal(MergeStatus.EnqueuedInMergeQueue, queued!.Status);
        Assert.Null(queued.MergeCommitSha);

        var sha = GitRevision.New();
        executor.ConfigurePr(1, r => MergedOutcome(r, sha));
        var resumed = (await new TaskFolderService(store).ExecuteMergeAsync(request, executor)).Value;
        Assert.Equal(TaskFolderMergeStatus.AllMerged, resumed.Status);
        Assert.Equal(sha, resumed.AlreadyMergedPrs.Single(m => m.PrNumber == 1).MergeCommitSha);
        Assert.Single(executor.Requests, r => r.PrNumber == 2);
    }

    [Theory]
    [InlineData(StackMergePolicy.AllOrNone, false)]
    [InlineData(StackMergePolicy.Independent, true)]
    public async Task TaskFolder_MissingCommitNeverFallsBackToHead(StackMergePolicy policy, bool empty)
    {
        var service = new TaskFolderService(new InMemoryTaskFolderStore());
        var request = await CreateVerifiedPairAsync(service, policy);
        var executor = new StubMergeExecutor();
        executor.ConfigurePr(1, r => NoeResult<MergeOutcome>.Success(
            MergedOutcome(r, GitRevision.New()).Value with { MergeCommitSha = empty ? default(GitRevision) : null }));

        var outcome = (await service.ExecuteMergeAsync(request, executor)).Value;
        Assert.Equal(TaskFolderMergeStatus.ReconciliationRequired, outcome.Status);
        Assert.True(outcome.RaisesNeedsYou);
        Assert.Empty(outcome.AlreadyMergedPrs);
        Assert.Single(executor.Requests);
        Assert.All(outcome.UpdatedFolder.Repositories, r => Assert.False(r.IsMerged));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task TaskFolder_InterruptedBatchResumesWithPersistedRevertTarget(bool sqlite)
    {
        var connection = $"Data Source={Path.Combine(_temp.FullName, "batch.db")};Pooling=False";
        using var original = sqlite ? new SqliteTaskFolderStore(connection) : null;
        ITaskFolderStore store = original is null ? new InMemoryTaskFolderStore() : original;
        var service = new TaskFolderService(store);
        var request = await CreateVerifiedPairAsync(service, StackMergePolicy.AllOrNone);
        var executor = new StubMergeExecutor();
        using var stop = new CancellationTokenSource();
        var sha = GitRevision.New();
        executor.ConfigurePr(1, r =>
        {
            stop.Cancel();
            return MergedOutcome(r, sha);
        });
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            service.ExecuteMergeAsync(request with { DefaultBaseBranch = "release" }, executor, stop.Token));
        var first = await store.GetRecordAsync(request.WorkItemId, default);
        Assert.Single(first!.Progress.Values.Select(p => p.BatchId).Distinct());
        Assert.True(first.Folder.Repositories[0].IsMerged);

        var originalMember = first.Folder.Repositories[0];
        var replacement = originalMember with { IsMerged = false, HeadSha = GitRevision.New(), ActiveRoundKey = RoundKey.New() };
        var update = await service.UpdateRepositoryStateAsync(request.WorkItemId, originalMember.ProjectId, replacement, default);
        Assert.False(update.IsSuccess);
        Assert.Equal(NoeErrorCode.Conflict, update.Error.Code);
        await Assert.ThrowsAsync<InvalidOperationException>(() => store.UpdateAsync(request.WorkItemId,
            f => f with { Repositories = [f.Repositories[1]] }, default));

        using var reopened = sqlite ? new SqliteTaskFolderStore(connection) : null;
        var restarted = new TaskFolderService(reopened ?? store);
        executor.ConfigurePr(2, _ => NoeResult<MergeOutcome>.Failure(NoeErrorCode.Conflict, "conflict"));
        var failure = (await restarted.ExecuteMergeAsync(request, executor)).Value;
        Assert.Equal(TaskFolderMergeStatus.PartialFailureNeedsYou, failure.Status);
        Assert.Equal([1, 2], executor.Requests.Select(r => r.PrNumber));
        Assert.Equal(sha, Assert.Single(failure.AlreadyMergedPrs).MergeCommitSha);
        var revert = Assert.Single(failure.RevertActions);
        Assert.Equal(sha, revert.MergeCommitSha);
        Assert.Equal("release", revert.BaseBranch);
        Assert.Contains(sha.Value, revert.Body, StringComparison.Ordinal);
        Assert.Equal(2, failure.FailedPr!.PrNumber);

        // A completed batch must not contribute reverts to an unrelated replacement.
        executor.ConfigurePr(2, r => MergedOutcome(r, GitRevision.New()));
        var done = (await restarted.ExecuteMergeAsync(request, executor)).Value;
        var next = done.UpdatedFolder.Repositories[1] with { PrNumber = 3, IsMerged = false, ActiveRoundKey = RoundKey.New() };
        Assert.True((await restarted.UpdateRepositoryStateAsync(request.WorkItemId, next.ProjectId, next, default)).IsSuccess);
        var newFailure = (await restarted.ExecuteMergeAsync(request, executor)).Value;
        Assert.Equal(TaskFolderMergeStatus.FailedBeforeAnyMerge, newFailure.Status);
        Assert.Empty(newFailure.RevertActions);
    }

    [Theory]
    [InlineData(StackMergePolicy.AllOrNone, "round")]
    [InlineData(StackMergePolicy.AllOrNone, "number")]
    [InlineData(StackMergePolicy.Independent, "head")]
    [InlineData(StackMergePolicy.Independent, "repository")]
    public async Task TaskFolder_InflightMergeDoesNotOverwriteReplacement(StackMergePolicy policy, string change)
    {
        var service = new TaskFolderService(new InMemoryTaskFolderStore());
        var request = await CreateVerifiedPairAsync(service, policy);
        var original = (await service.GetFolderAsync(request.WorkItemId, default))!.Repositories[0];
        var replacement = change switch
        {
            "round" => original with { ActiveRoundKey = RoundKey.New() },
            "number" => original with { PrNumber = 101 },
            "head" => original with { HeadSha = GitRevision.New() },
            _ => original with { RepositoryId = "org/other" }
        };
        var executor = new StubMergeExecutor();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var resume = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        executor.BeforeResult = async () =>
        {
            started.TrySetResult();
            await resume.Task;
        };
        executor.ConfigurePr(1, r => MergedOutcome(r, GitRevision.New()));
        var running = service.ExecuteMergeAsync(request, executor);
        await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var update = await service.UpdateRepositoryStateAsync(request.WorkItemId, original.ProjectId, replacement, default);
        resume.SetResult();
        Assert.True(update.IsSuccess);

        var stale = (await running).Value;
        Assert.Equal(TaskFolderMergeStatus.ReconciliationRequired, stale.Status);
        Assert.Equal(replacement, stale.UpdatedFolder.Repositories[0]);
        Assert.Equal(replacement, (await service.GetFolderAsync(request.WorkItemId, default))!.Repositories[0]);
        Assert.Single(executor.Requests);
    }

    [Fact]
    public async Task TaskFolder_FailedCleanupKeepsTargetAcrossRestart()
    {
        var repo = await InitRepoAsync("dirty");
        var leases = new WorktreeMutationLeaseManager();
        var manager = new GitWorktreeManager(_runner, leases: leases);
        var folders = new MultiRepoTaskFolders(manager, Path.Combine(_temp.FullName, "root"));
        var connection = $"Data Source={Path.Combine(_temp.FullName, "cleanup.db")};Pooling=False";
        var work = WorkItemId.New();
        using var store = new SqliteTaskFolderStore(connection);
        var service = new TaskFolderService(store, folders, leases);
        var result = await service.ProvisionFolderAsync(new TaskFolderProvisionRequest(
            work, WorkspaceId.New(), SandboxId.New(), ThreadId.New(), OwnerEpoch.New(),
            [new TaskFolderRepoProvisionSpec(ProjectId.New(), "org/api", "api", repo, "HEAD", 1)]));
        var path = result.Value.Repositories[0].WorktreeId;
        await File.WriteAllTextAsync(Path.Combine(path, "untracked.txt"), "keep");
        Assert.False((await service.ReleaseFolderAsync(work, CancellationToken.None)).IsSuccess);
        Assert.NotNull(await store.GetAsync(work, default));

        using var reopened = new SqliteTaskFolderStore(connection);
        var restarted = new TaskFolderService(reopened, folders, leases);
        Assert.False((await restarted.ReleaseFolderAsync(work, CancellationToken.None)).IsSuccess);
        Assert.True(Directory.Exists(path));
        Assert.True((await restarted.ReleaseFolderAsync(work, cleanupWorktrees: true, forceCleanup: true)).Value);
        Assert.Null(await reopened.GetAsync(work, default));
        Assert.False(Directory.Exists(path));
        Assert.Single(await manager.ListAsync(repo));
    }

    private async Task<TaskFolderMergeRequest> CreateVerifiedPairAsync(TaskFolderService service, StackMergePolicy policy)
    {
        var digest = Sha256Digest.Compute("policy");
        var work = WorkItemId.New();
        var result = await service.CreateFolderAsync(new TaskFolderDescriptor(
            work, WorkspaceId.New(), SandboxId.New(), _temp.FullName, policy, LeaseId.New(),
            [
                MakeRepoEntry(ProjectId.New(), "org/core", "core", 1, 1, VerificationState.Verified, digest),
                MakeRepoEntry(ProjectId.New(), "org/web", "web", 2, 2, VerificationState.Verified, digest)
            ], _time.GetUtcNow(), _time.GetUtcNow()), default);
        Assert.True(result.IsSuccess);
        return new TaskFolderMergeRequest(work, AuthorityTerm.New(), digest);
    }

    [Fact]
    public async Task SqlitePrStackStore_UsesInitialCreateChainColumnsAndImportsLegacyOnlyOnce()
    {
        var path = Path.Combine(_temp.FullName, "noe.db");
        await new NoeDbInitializer(timeProvider: _time).InitializeAsync(path, Path.Combine(_temp.FullName, "backups"), default);
        var connection = $"Data Source={path};Pooling=False";
        await using var db = new SqliteConnection(connection);
        await db.OpenAsync();
        var legacy = BuildThreeNodeStack();
        await using var cmd = db.CreateCommand();
        cmd.CommandText = """
            CREATE TABLE pr_stacks (work_item_id TEXT PRIMARY KEY, project_id TEXT NOT NULL,
                repository_id TEXT NOT NULL, descriptor_json TEXT NOT NULL, updated_at_ms INTEGER NOT NULL);
            INSERT INTO pr_stacks VALUES ($work, $project, $repo, $descriptor, 0);
            """;
        cmd.Parameters.AddWithValue("$work", legacy.WorkItemId.Value);
        cmd.Parameters.AddWithValue("$project", legacy.ProjectId.Value);
        cmd.Parameters.AddWithValue("$repo", legacy.RepositoryId);
        cmd.Parameters.AddWithValue("$descriptor", JsonSerializer.Serialize(legacy, JsonSerializerOptions.Web));
        await cmd.ExecuteNonQueryAsync();

        using var store = new SqlitePrStackStore(connection);
        var imported = await store.GetAsync(legacy.WorkItemId, default);
        Assert.Equal(legacy.Nodes, imported!.Nodes);
        Assert.True(await store.DeleteAsync(legacy.WorkItemId, default));
        var stack = BuildThreeNodeStack(WorkItemId.New());
        await store.SaveAsync(stack, default);

        cmd.Parameters.Clear();
        cmd.CommandText = """
            SELECT chain_id, root_base_branch, merge_policy, nodes_json, state, authority_term, created_at_ms, updated_at_ms
            FROM stacked_pr_chains;
            """;
        await using (var reader = await cmd.ExecuteReaderAsync())
        {
            Assert.True(await reader.ReadAsync());
            Assert.Equal(stack.WorkItemId.Value, reader.GetString(0));
            Assert.Equal(stack.RootBaseBranch, reader.GetString(1));
            Assert.Equal("all_or_none", reader.GetString(2));
            Assert.Equal(stack.Nodes, JsonSerializer.Deserialize<PrStackNode[]>(reader.GetString(3), JsonSerializerOptions.Web));
            Assert.Equal("open", reader.GetString(4));
            Assert.Equal(0, reader.GetInt64(5));
            Assert.Equal(stack.UpdatedAtUtc.ToUnixTimeMilliseconds(), reader.GetInt64(6));
            Assert.Equal(reader.GetInt64(6), reader.GetInt64(7));
            Assert.False(await reader.ReadAsync());
        }

        cmd.CommandText = "UPDATE stacked_pr_chains SET chain_id='existing', authority_term=9, created_at_ms=42;";
        await cmd.ExecuteNonQueryAsync();
        using var reopened = new SqlitePrStackStore(connection);
        Assert.Null(await reopened.GetAsync(legacy.WorkItemId, default));
        await reopened.UpdateAsync(stack.WorkItemId, s => s with { RootBaseBranch = "release" }, default);
        Assert.Equal("release", Assert.Single(await reopened.ListByProjectAsync(stack.ProjectId, default)).RootBaseBranch);
        cmd.CommandText = "SELECT COUNT(*) FROM stacked_pr_chains WHERE chain_id='existing' AND authority_term=9 AND created_at_ms=42;";
        Assert.Equal(1L, await cmd.ExecuteScalarAsync());
    }

    // ---------- 7. SQLite Hooks & DI Registration ----------

    [Fact]
    public async Task SqliteStoresAndServiceCollectionExtensions_RoundTripCleanly()
    {
        var dbPath = Path.Combine(_temp.FullName, "stacks-test.db");
        var connStr = $"Data Source={dbPath};Pooling=False";

        using var stackStore = new SqlitePrStackStore(connStr);
        var stackService = new StackedPrService(stackStore, timeProvider: _time);
        var stack = BuildThreeNodeStack();
        var reg = await stackService.RegisterStackAsync(stack, CancellationToken.None);
        Assert.True(reg.IsSuccess);

        var loadedStack = await stackService.GetStackAsync(stack.WorkItemId, CancellationToken.None);
        Assert.NotNull(loadedStack);
        Assert.Equal(3, loadedStack.Nodes.Count);

        var advanced = await stackService.AdvanceAfterMergeAsync(stack.WorkItemId, 101, GitRevision.New(), CancellationToken.None);
        Assert.True(advanced.IsSuccess);
        var reloadedStack = await stackService.GetStackAsync(stack.WorkItemId, CancellationToken.None);
        Assert.NotNull(reloadedStack);
        Assert.True(reloadedStack.Nodes[0].IsMerged);
        Assert.Equal("main", reloadedStack.Nodes[1].BaseBranchName);

        using var folderStore = new SqliteTaskFolderStore(connStr);
        var folderService = new TaskFolderService(folderStore, timeProvider: _time);
        var policy = Sha256Digest.Compute("sqlite-policy");
        var wi = new WorkItemId("wi-sqlite-folder");
        var folder = new TaskFolderDescriptor(
            wi, WorkspaceId.New(), SandboxId.New(), "/home/node/tasks/wi-sqlite-folder",
            StackMergePolicy.AllOrNone, LeaseId.New(),
            [MakeRepoEntry(ProjectId.New(), "org/sqlite", "sqlite", 77, 1, VerificationState.Verified, policy)],
            _time.GetUtcNow(), _time.GetUtcNow());

        var created = await folderService.CreateFolderAsync(folder, CancellationToken.None);
        Assert.True(created.IsSuccess);
        var loadedFolder = await folderService.GetFolderAsync(wi, CancellationToken.None);
        Assert.NotNull(loadedFolder);
        Assert.Equal("/home/node/tasks/wi-sqlite-folder", loadedFolder.FolderPath);

        // DI registration helper
        var services = new ServiceCollection();
        services.AddNoeStackedPrsAndTaskFolders(opts =>
        {
            opts.WorktreeRoot = Path.Combine(_temp.FullName, "di-root");
            opts.DefaultLeaseTtl = TimeSpan.FromMinutes(3);
        });
        await using var sp = services.BuildServiceProvider();
        Assert.IsType<StackedPrService>(sp.GetRequiredService<IStackedPrService>());
        Assert.IsType<TaskFolderService>(sp.GetRequiredService<ITaskFolderService>());
        Assert.NotNull(sp.GetRequiredService<MultiRepoTaskFolders>());
        Assert.NotNull(sp.GetRequiredService<WorktreeMutationLeaseManager>());
    }

    // ---------- Helpers ----------

    private static TaskFolderRepoEntry MakeRepoEntry(
        ProjectId projectId,
        string repositoryId,
        string slug,
        int prNumber,
        int mergeOrder,
        VerificationState state,
        Sha256Digest policyDigest)
    {
        var head = GitRevision.New();
        var baseSha = GitRevision.New();
        var roundKey = RoundKey.Create(projectId, repositoryId, prNumber, head, baseSha, policyDigest, 1);
        return new TaskFolderRepoEntry(
            projectId,
            repositoryId,
            slug,
            $"/home/node/tasks/test/{slug}",
            LeaseId.New(),
            prNumber,
            head,
            baseSha,
            roundKey,
            state,
            mergeOrder,
            IsMerged: false);
    }

    private NoeResult<MergeOutcome> MergedOutcome(MergeRequest request, GitRevision mergeCommitSha) =>
        NoeResult<MergeOutcome>.Success(new MergeOutcome(
            MergeStatus.Merged,
            request.RoundKey,
            request.PrNumber,
            request.ExpectedHeadSha,
            mergeCommitSha,
            UpdateAttempts: 0,
            NeedsYouKind: null,
            Reason: null,
            _time.GetUtcNow()));

    private static int CountOccurrences(string text, string value)
    {
        var count = 0;
        var index = 0;
        while ((index = text.IndexOf(value, index, StringComparison.Ordinal)) >= 0)
        {
            count++;
            index += value.Length;
        }

        return count;
    }

    private sealed class StubMergeExecutor : IMergeExecutor
    {
        private readonly Dictionary<int, Func<MergeRequest, NoeResult<MergeOutcome>>> _handlers = [];

        public List<MergeRequest> Requests { get; } = [];

        public void ConfigurePr(int prNumber, Func<MergeRequest, NoeResult<MergeOutcome>> handler) =>
            _handlers[prNumber] = handler;

        public Func<Task>? BeforeResult { get; set; }

        public async Task<NoeResult<MergeOutcome>> ExecuteMergeAsync(MergeRequest request, CancellationToken ct)
        {
            ct.ThrowIfCancellationRequested();
            Requests.Add(request);
            if (BeforeResult is not null)
                await BeforeResult();
            if (_handlers.TryGetValue(request.PrNumber, out var handler))
                return handler(request);

            return NoeResult<MergeOutcome>.Failure(
                NoeErrorCode.Conflict,
                $"No stub merge handler configured for PR #{request.PrNumber}.");
        }

        public Task<NoeResult<CleanupOutcome>> CleanupAfterMergeAsync(
            ProjectId projectId,
            string repositoryId,
            int prNumber,
            GitRevision verifiedTipSha,
            string baseBranch,
            CancellationToken ct) =>
            Task.FromResult(NoeResult<CleanupOutcome>.Success(new CleanupOutcome(
                projectId, repositoryId, prNumber, verifiedTipSha, verifiedTipSha,
                RemoteBranchDeleted: true, LocalRefDeleted: true, MergeTreeEqualToBase: true,
                [], null, DateTimeOffset.UtcNow)));
    }
}
