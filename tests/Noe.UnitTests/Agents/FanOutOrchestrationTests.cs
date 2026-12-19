using System.Collections.Concurrent;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Agents;
using Noe.Agents.BuiltIn;
using Noe.Agents.Checkpoints;
using Noe.Agents.Orchestration;
using Noe.Agents.Presets;
using Noe.Contracts.Agents;
using Noe.Execution.Concurrency;
using Noe.Git.Runner;
using Noe.Git.Worktrees;
using Noe.Primitives;
using Noe.Providers.Profiles;
using Noe.Providers.Routing;
using ContractRole = Noe.Contracts.Agents.SpecialistRole;

namespace Noe.UnitTests.Agents;

public sealed class FanOutOrchestrationTests
{
    // Fixed off-peak UTC timestamp so DeepSeek Flash is NOT peak-overridden to Ember during priming tests.
    // Saturday 2026-12-19 10:00:00 UTC is off-peak for DeepSeek.
    private static readonly DateTimeOffset OffPeakUtc = new(2026, 12, 19, 10, 0, 0, TimeSpan.Zero);

    [Fact]
    public void SpecialistRegistry_LoadsBuiltIns_AndValidatesAgainstModelProfileRegistry()
    {
        var time = new FakeTimeProvider(OffPeakUtc);
        var registry = SpecialistRegistryService.CreateDefault(time);

        var all = registry.ListSpecialists();
        Assert.Equal(4, all.Count);

        var pm = registry.GetSpecialist(BuiltInSpecialists.PmName);
        Assert.NotNull(pm);
        Assert.Equal(ContractRole.Pm, pm.Role);
        Assert.Equal(BuiltInModelProfiles.FlashDefault, pm.ProfileRef);
        Assert.Equal(BuiltInModelProfiles.FrontierPlan, pm.EscalationProfileRef);
        Assert.False(pm.RequiresWorktreeLease);

        var coding = registry.GetSpecialist(BuiltInSpecialists.CodingName);
        Assert.NotNull(coding);
        Assert.Equal(ContractRole.Coding, coding.Role);
        Assert.Equal(BuiltInModelProfiles.FlashCode, coding.ProfileRef);
        Assert.True(coding.RequiresWorktreeLease);

        var qa = registry.GetSpecialist(BuiltInSpecialists.QaName);
        Assert.NotNull(qa);
        Assert.False(qa.RequiresWorktreeLease);

        var review = registry.GetSpecialist(BuiltInSpecialists.ReviewName);
        Assert.NotNull(review);
        Assert.Equal(BuiltInModelProfiles.FrontierReview, review.EscalationProfileRef);
        Assert.False(review.RequiresWorktreeLease);

        var knownProfiles = registry.ModelProfiles.Profiles.Select(p => p.Name).ToHashSet(StringComparer.OrdinalIgnoreCase);
        Assert.True(registry.ValidateReferences(knownProfiles, new HashSet<string>()).IsSuccess);
        Assert.False(registry.ValidateReferences(new HashSet<string> { "nonexistent" }, new HashSet<string>()).IsSuccess);
    }

    [Fact]
    public void SpecialistRegistry_StartupFailsOnUnknownProfile()
    {
        const string badCustom = """
            ---
            displayName: Custom Bad
            role: custom
            description: Uses an undefined profile.
            canEditRepo: false
            ports: [done]
            defaultModelProfile: does-not-exist-profile
            ---
            Complete the task and output the port.
            """;

        var ex = Assert.Throws<SpecialistPresetValidationException>(() =>
            SpecialistRegistryService.CreateDefault(options: new SpecialistRegistryOptions
            {
                CustomSpecialists = [new CustomSpecialistDefinition("custom-bad", badCustom)],
            }));

        Assert.Contains(ex.Errors, e => e.Code == PresetErrorCodes.UnknownModelProfile);
    }

    [Fact]
    public void SpecialistRegistry_RejectsCanEditRepoEscalationWithoutTrustedApproval()
    {
        const string escalateOverride = """
            ---
            canEditRepo: true
            ---
            Allow editing repository files.
            """;

        // Startup rejection
        var ex = Assert.Throws<SpecialistPresetValidationException>(() =>
            SpecialistRegistryService.CreateDefault(options: new SpecialistRegistryOptions
            {
                Overrides = [new SpecialistOverrideLayer(BuiltInSpecialists.ReviewName, escalateOverride, OverrideScope.Project, TrustedApproval: false)],
            }));
        Assert.Contains(ex.Errors, e => e.Code == PresetErrorCodes.CapabilityEscalation);

        // Runtime override rejection
        var registry = SpecialistRegistryService.CreateDefault();
        var denied = registry.ApplyOverride(BuiltInSpecialists.ReviewName, escalateOverride, OverrideScope.Project, trustedApproval: false);
        Assert.False(denied.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, denied.Error.Code);
        Assert.False(registry.GetSpecialist(BuiltInSpecialists.ReviewName)!.RequiresWorktreeLease);

        // Runtime override succeeds when trusted approval is supplied
        var approved = registry.ApplyOverride(BuiltInSpecialists.ReviewName, escalateOverride, OverrideScope.Project, trustedApproval: true);
        Assert.True(approved.IsSuccess);
        Assert.True(approved.Value.RequiresWorktreeLease);
    }

    [Fact]
    public async Task FanOutDispatcher_RunsEightFlashBranchesConcurrently_PopulatesStats_AndTriggersAdaptivePriming()
    {
        var time = new FakeTimeProvider(OffPeakUtc);
        var registry = SpecialistRegistryService.CreateDefault(time);
        var router = FlashRouter.CreateDefault(time);
        var leaseManager = new WorktreeMutationLeaseManager(timeProvider: time);

        var warmUpCompleted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var siblingsStartedAfterWarmUp = 0;
        var active = 0;
        var peakConcurrent = 0;
        var executionOrder = new ConcurrentQueue<(string Branch, bool IsWarmUp)>();
        var progressSnapshots = new ConcurrentQueue<FanOutBatchSnapshot>();

        var runner = new DelegateBranchRunner(async (ctx, ct) =>
        {
            executionOrder.Enqueue((ctx.Branch.BranchKey, ctx.IsWarmUp));

            if (ctx.IsWarmUp)
            {
                await Task.Delay(25, ct);
                warmUpCompleted.TrySetResult();
                return new BranchRunResult(
                    OutputText: """
                        Warm-up complete.
                        ```json
                        {"port": "pass", "summary": "warm-up ok", "findings": []}
                        ```
                        """,
                    InputTokens: 1000,
                    OutputTokens: 50,
                    CacheHitTokens: 0,
                    CacheMissTokens: 1000,
                    CostUsd: 0.01m);
            }

            // Every non-warm-up sibling must start AFTER the warm-up sibling completed.
            if (warmUpCompleted.Task.IsCompleted)
            {
                Interlocked.Increment(ref siblingsStartedAfterWarmUp);
            }

            var current = Interlocked.Increment(ref active);
            UpdateMax(ref peakConcurrent, current);
            try
            {
                await Task.Delay(40, ct);
                return new BranchRunResult(
                    OutputText: """
                        Branch passed.
                        ```json
                        {"port": "pass", "summary": "ok", "findings": []}
                        ```
                        """,
                    InputTokens: 1000,
                    OutputTokens: 100,
                    CacheHitTokens: 900,
                    CacheMissTokens: 100,
                    CostUsd: 0.02m);
            }
            finally
            {
                Interlocked.Decrement(ref active);
            }
        });

        var dispatcher = new FanOutDispatcher(registry, router, leaseManager, runner, timeProvider: time);
        var branches = Enumerable.Range(1, 8)
            .Select(i => new FanOutBranchSpec(
                $"branch-{i}",
                ContractRole.Review,
                BuiltInModelProfiles.FlashCode, // DeepSeek Flash off-peak => adaptive priming triggers for >= 3 siblings
                $"Review slice {i}",
                FanOutIsolation.Shared,
                null,
                ["src/**"],
                [],
                RunsChecks: false,
                MaxReturns: 2))
            .ToArray();

        var request = new FanOutRequest(
            RequestId.New(),
            WorkItemId.New(),
            ProjectId.New(),
            ThreadId.New(),
            OwnerEpoch.New(),
            FanOutBranchMode.Parallel,
            FanOutCompletionMode.All,
            quorumCount: null,
            maxDepth: 3,
            causationDepth: 1,
            branches,
            time.GetUtcNow());

        var result = await dispatcher.DispatchDetailedAsync(
            request,
            new FanOutExecutionOptions
            {
                FrozenPrefixHash = "prefix-sha256-abc",
                WorkspaceId = "ws-1",
                OwnerUserId = "user-1",
                OnProgress = snap => progressSnapshots.Enqueue(snap),
            });

        Assert.True(result.IsSuccess, result.Error?.Message);
        var snap = result.Value;
        Assert.True(snap.Status.IsComplete);
        Assert.True(snap.Status.Succeeded);
        Assert.Equal(8, snap.Done);
        Assert.Equal(0, snap.Failed);
        Assert.Equal(0, snap.Running);
        Assert.Equal(0, snap.Queued);
        Assert.Equal(8000, snap.InputTokens);
        Assert.Equal(750, snap.OutputTokens);
        Assert.Equal(6300, snap.CacheHitTokens);
        Assert.Equal(1700, snap.CacheMissTokens);
        Assert.Equal(0.15m, snap.CostUsd);
        Assert.True(snap.PrimingTriggered);
        Assert.True(peakConcurrent >= 2, $"Expected parallel execution (peak >= 2), got {peakConcurrent}.");
        Assert.Equal(7, siblingsStartedAfterWarmUp);
        Assert.True(executionOrder.TryPeek(out var first) && first.IsWarmUp);
        Assert.NotEmpty(progressSnapshots);

        // Adaptive prefix primer recorded the observation.
        var stats = router.Primer.GetStats(new PrefixKey(
            router.Route(new RoutingRequest { Role = Noe.Providers.Profiles.SpecialistRole.Review, Profile = BuiltInModelProfiles.FlashCode }).Wire.Endpoint,
            "prefix-sha256-abc"));
        Assert.Equal(1, stats.PrimedSamples);
        Assert.True(stats.NetSavingsMissTokenEquivalents > 0);
    }

    [Fact]
    public async Task FanOutDispatcher_ParentReleasesSemaphoreAndAimdPermitsWhileWaiting_ZeroDeadlock()
    {
        var time = new FakeTimeProvider(OffPeakUtc);
        var registry = SpecialistRegistryService.CreateDefault(time);
        var router = FlashRouter.CreateDefault(time);
        var leaseManager = new WorktreeMutationLeaseManager(timeProvider: time);
        var semaphore = new ForegroundReservedSemaphore(maxPermits: 2, reservedForForeground: 0, timeProvider: time);
        var aimd = new AimdConcurrencyGovernor(new AimdGovernorOptions { DefaultMaxConcurrency = 2 }, time);

        var parentSemLease = await semaphore.AcquireAsync(TurnPriority.Background);
        var parentEndpoint = router.Route(new RoutingRequest
        {
            Role = Noe.Providers.Profiles.SpecialistRole.QA,
            Profile = BuiltInModelProfiles.FlashDefault,
        }).Wire.Endpoint;
        var parentAimdLease = await aimd.AcquireAsync(parentEndpoint);

        var runner = new DelegateBranchRunner(async (ctx, ct) =>
        {
            // While child runs, parent permits must be released.
            Assert.False(parentSemLease.IsHeld);
            Assert.True(parentSemLease.IsWaitingForChildren);
            Assert.False(parentAimdLease.IsHeld);
            Assert.True(parentAimdLease.IsWaitingForChildren);
            await Task.Delay(15, ct);
            return new BranchRunResult("ok", Succeeded: true, OutputPort: "pass");
        });

        var dispatcher = new FanOutDispatcher(
            registry, router, leaseManager, runner,
            turnSemaphore: semaphore,
            aimdGovernor: aimd,
            timeProvider: time);

        var branches = Enumerable.Range(1, 4)
            .Select(i => new FanOutBranchSpec(
                $"child-{i}",
                ContractRole.Qa,
                BuiltInModelProfiles.FlashDefault,
                $"Run QA {i}",
                FanOutIsolation.Shared,
                null,
                ["src/**"],
                [],
                RunsChecks: false,
                MaxReturns: 2))
            .ToArray();

        var request = new FanOutRequest(
            RequestId.New(), WorkItemId.New(), ProjectId.New(), ThreadId.New(), OwnerEpoch.New(),
            FanOutBranchMode.Parallel, FanOutCompletionMode.All, null, maxDepth: 3, causationDepth: 1,
            branches, time.GetUtcNow());

        using var watchdog = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var result = await dispatcher.DispatchDetailedAsync(
            request,
            parentSemaphoreLease: parentSemLease,
            parentPermitLease: parentAimdLease,
            ct: watchdog.Token);

        Assert.True(result.IsSuccess, result.Error?.Message);
        Assert.Equal(4, result.Value.Done);
        // After children finish, parent permits are cleanly re-acquired.
        Assert.True(parentSemLease.IsHeld);
        Assert.True(parentAimdLease.IsHeld);
        parentAimdLease.Dispose();
        parentSemLease.Dispose();
        Assert.Equal(0, semaphore.ActiveTotal);
    }

    [Fact]
    public async Task FanOutDispatcher_SerializesSameWorktreeWriters_AndAllowsConcurrentReaders()
    {
        var time = new FakeTimeProvider(OffPeakUtc);
        var registry = SpecialistRegistryService.CreateDefault(time);
        var router = FlashRouter.CreateDefault(time);
        var leaseManager = new WorktreeMutationLeaseManager(timeProvider: time, pollInterval: TimeSpan.FromMilliseconds(10));

        var activeWriters = 0;
        var maxWriters = 0;
        var activeReaders = 0;
        var maxReaders = 0;
        var bothReadersEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        var sharedWorktree = Path.Combine(Path.GetTempPath(), $"noe-wt-shared-{Guid.NewGuid():N}");

        var writerRunner = new DelegateBranchRunner(async (ctx, ct) =>
        {
            Assert.NotNull(ctx.Lease);
            Assert.Equal(LeaseMode.Write, ctx.Lease.Mode);
            var current = Interlocked.Increment(ref activeWriters);
            UpdateMax(ref maxWriters, current);
            try
            {
                await Task.Delay(50, ct);
                return new BranchRunResult("done", Succeeded: true, OutputPort: "pr_ready");
            }
            finally
            {
                Interlocked.Decrement(ref activeWriters);
            }
        });

        var writerDispatcher = new FanOutDispatcher(registry, router, leaseManager, writerRunner, timeProvider: time);
        var writeReq = new FanOutRequest(
            RequestId.New(), WorkItemId.New(), ProjectId.New(), ThreadId.New(), OwnerEpoch.New(),
            FanOutBranchMode.Parallel, FanOutCompletionMode.All, null, maxDepth: 3, causationDepth: 1,
            [
                new FanOutBranchSpec("coder-a", ContractRole.Coding, BuiltInModelProfiles.FlashCode, "edit A", FanOutIsolation.Fresh, null, ["**"], ["src/A.cs"], false, 2),
                new FanOutBranchSpec("coder-b", ContractRole.Coding, BuiltInModelProfiles.FlashCode, "edit B", FanOutIsolation.Fresh, null, ["**"], ["src/B.cs"], false, 2),
            ],
            time.GetUtcNow());

        var writeResult = await writerDispatcher.DispatchDetailedAsync(
            writeReq,
            new FanOutExecutionOptions { DefaultWorktreeId = sharedWorktree });

        Assert.True(writeResult.IsSuccess, writeResult.Error?.Message);
        Assert.Equal(2, writeResult.Value.Done);
        Assert.Equal(1, maxWriters);

        // Read-only review branches MUST be allowed to run concurrently on the same worktree.
        var readerRunner = new DelegateBranchRunner(async (ctx, ct) =>
        {
            Assert.NotNull(ctx.Lease);
            Assert.Equal(LeaseMode.Read, ctx.Lease.Mode);
            var current = Interlocked.Increment(ref activeReaders);
            UpdateMax(ref maxReaders, current);
            if (current >= 2)
                bothReadersEntered.TrySetResult();

            try
            {
                await Task.WhenAny(bothReadersEntered.Task, Task.Delay(2000, ct));
                return new BranchRunResult("ok", Succeeded: true, OutputPort: "pass");
            }
            finally
            {
                Interlocked.Decrement(ref activeReaders);
            }
        });

        var readerDispatcher = new FanOutDispatcher(registry, router, leaseManager, readerRunner, timeProvider: time);
        var readReq = new FanOutRequest(
            RequestId.New(), WorkItemId.New(), ProjectId.New(), ThreadId.New(), OwnerEpoch.New(),
            FanOutBranchMode.Parallel, FanOutCompletionMode.All, null, maxDepth: 3, causationDepth: 1,
            [
                new FanOutBranchSpec("rev-1", ContractRole.Review, BuiltInModelProfiles.FlashCode, "review bugs", FanOutIsolation.Shared, null, ["**"], [], false, 2),
                new FanOutBranchSpec("rev-2", ContractRole.Review, BuiltInModelProfiles.FlashCode, "review security", FanOutIsolation.Shared, null, ["**"], [], false, 2),
            ],
            time.GetUtcNow());

        var readResult = await readerDispatcher.DispatchDetailedAsync(
            readReq,
            new FanOutExecutionOptions { DefaultWorktreeId = sharedWorktree });

        Assert.True(readResult.IsSuccess, readResult.Error?.Message);
        Assert.Equal(2, readResult.Value.Done);
        Assert.True(maxReaders >= 2, $"Expected concurrent readers >= 2, got {maxReaders}.");
    }

    [Fact]
    public async Task FanOutDispatcher_EnforcesMaxDepth_MaxBranches_MaxCost_FailFast_AndQuorum()
    {
        var time = new FakeTimeProvider(OffPeakUtc);
        var registry = SpecialistRegistryService.CreateDefault(time);
        var router = FlashRouter.CreateDefault(time);
        var leaseManager = new WorktreeMutationLeaseManager(timeProvider: time);
        var noopRunner = new DelegateBranchRunner((_, _) => Task.FromResult(new BranchRunResult("ok", OutputPort: "pass")));

        var dispatcher = new FanOutDispatcher(
            registry, router, leaseManager, noopRunner,
            new FanOutDispatcherOptions { MaxDepth = 2, MaxBranchesPerFanOut = 3, MaxTotalCostUsd = 0.05m },
            timeProvider: time);

        // 1. maxDepth breaker
        var depthReq = new FanOutRequest(
            RequestId.New(), WorkItemId.New(), ProjectId.New(), ThreadId.New(), OwnerEpoch.New(),
            FanOutBranchMode.Parallel, FanOutCompletionMode.All, null, maxDepth: 2, causationDepth: 1,
            [new FanOutBranchSpec("b1", ContractRole.Qa, BuiltInModelProfiles.FlashDefault, "p", FanOutIsolation.Shared, null, [], [], false, 1)],
            time.GetUtcNow());
        var depthRes = await dispatcher.DispatchDetailedAsync(depthReq, new FanOutExecutionOptions { CurrentDepth = 2 });
        Assert.False(depthRes.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, depthRes.Error.Code);

        // 2. maxBranchesPerFanOut breaker
        var tooManyReq = new FanOutRequest(
            RequestId.New(), WorkItemId.New(), ProjectId.New(), ThreadId.New(), OwnerEpoch.New(),
            FanOutBranchMode.Parallel, FanOutCompletionMode.All, null, maxDepth: 2, causationDepth: 1,
            Enumerable.Range(1, 4).Select(i => new FanOutBranchSpec($"b{i}", ContractRole.Qa, BuiltInModelProfiles.FlashDefault, "p", FanOutIsolation.Shared, null, [], [], false, 1)).ToArray(),
            time.GetUtcNow());
        var tooManyRes = await dispatcher.DispatchDetailedAsync(tooManyReq);
        Assert.False(tooManyRes.IsSuccess);
        Assert.Equal(NoeErrorCode.BudgetExceeded, tooManyRes.Error.Code);

        // 3. maxTotalCostUsd breaker
        var expensiveRunner = new DelegateBranchRunner(async (ctx, ct) =>
        {
            if (ctx.Branch.BranchKey == "b1")
                return new BranchRunResult("ok", OutputPort: "pass", CostUsd: 0.08m);

            await Task.Delay(5000, ct);
            return new BranchRunResult("late", OutputPort: "pass", CostUsd: 0.05m);
        });
        var budgetDispatcher = new FanOutDispatcher(
            registry, router, leaseManager, expensiveRunner,
            new FanOutDispatcherOptions { MaxDepth = 3, MaxBranchesPerFanOut = 8, MaxTotalCostUsd = 0.05m },
            timeProvider: time);
        var budgetReq = new FanOutRequest(
            RequestId.New(), WorkItemId.New(), ProjectId.New(), ThreadId.New(), OwnerEpoch.New(),
            FanOutBranchMode.Parallel, FanOutCompletionMode.All, null, maxDepth: 3, causationDepth: 1,
            [
                new FanOutBranchSpec("b1", ContractRole.Qa, BuiltInModelProfiles.FlashDefault, "p1", FanOutIsolation.Shared, null, [], [], false, 1),
                new FanOutBranchSpec("b2", ContractRole.Qa, BuiltInModelProfiles.FlashDefault, "p2", FanOutIsolation.Shared, null, [], [], false, 1),
            ],
            time.GetUtcNow());
        var budgetRes = await budgetDispatcher.DispatchDetailedAsync(budgetReq);
        Assert.False(budgetRes.IsSuccess);
        Assert.Equal(NoeErrorCode.BudgetExceeded, budgetRes.Error.Code);

        // 4. FailFast cancellation
        var slowStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var siblingCancelled = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var failFastRunner = new DelegateBranchRunner(async (ctx, ct) =>
        {
            if (ctx.Branch.BranchKey == "fail")
            {
                await slowStarted.Task.WaitAsync(ct);
                return new BranchRunResult("boom", Succeeded: false, FaultKind: FaultKind.Work, ErrorMessage: "failed fast");
            }

            try
            {
                slowStarted.TrySetResult();
                await Task.Delay(5000, ct);
                return new BranchRunResult("never", OutputPort: "pass");
            }
            catch (OperationCanceledException)
            {
                siblingCancelled.TrySetResult(true);
                throw;
            }
        });
        var failFastDispatcher = new FanOutDispatcher(registry, router, leaseManager, failFastRunner, timeProvider: time);
        var ffReq = new FanOutRequest(
            RequestId.New(), WorkItemId.New(), ProjectId.New(), ThreadId.New(), OwnerEpoch.New(),
            FanOutBranchMode.Parallel, FanOutCompletionMode.All, null, maxDepth: 3, causationDepth: 1,
            [
                new FanOutBranchSpec("fail", ContractRole.Qa, BuiltInModelProfiles.FlashDefault, "p1", FanOutIsolation.Shared, null, [], [], false, 1),
                new FanOutBranchSpec("slow", ContractRole.Qa, BuiltInModelProfiles.FlashDefault, "p2", FanOutIsolation.Shared, null, [], [], false, 1),
            ],
            time.GetUtcNow());
        var ffRes = await failFastDispatcher.DispatchDetailedAsync(ffReq, new FanOutExecutionOptions { FailFast = true });
        Assert.True(ffRes.IsSuccess);
        Assert.False(ffRes.Value.Status.Succeeded);
        Assert.Equal(1, ffRes.Value.Failed);
        Assert.Equal(1, ffRes.Value.Cancelled);
        Assert.True(await siblingCancelled.Task.WaitAsync(TimeSpan.FromSeconds(5)));

        // 5. Quorum(2) succeeds when 2 of 3 pass and 1 fails.
        var quorumRunner = new DelegateBranchRunner((ctx, _) =>
            Task.FromResult(ctx.Branch.BranchKey == "q3"
                ? new BranchRunResult("err", Succeeded: false, ErrorMessage: "flake")
                : new BranchRunResult("ok", Succeeded: true, OutputPort: "pass")));
        var quorumDispatcher = new FanOutDispatcher(registry, router, leaseManager, quorumRunner, timeProvider: time);
        var qReq = new FanOutRequest(
            RequestId.New(), WorkItemId.New(), ProjectId.New(), ThreadId.New(), OwnerEpoch.New(),
            FanOutBranchMode.Parallel, FanOutCompletionMode.Quorum, quorumCount: 2, maxDepth: 3, causationDepth: 1,
            [
                new FanOutBranchSpec("q1", ContractRole.Qa, BuiltInModelProfiles.FlashDefault, "p1", FanOutIsolation.Shared, null, [], [], false, 1),
                new FanOutBranchSpec("q2", ContractRole.Qa, BuiltInModelProfiles.FlashDefault, "p2", FanOutIsolation.Shared, null, [], [], false, 1),
                new FanOutBranchSpec("q3", ContractRole.Qa, BuiltInModelProfiles.FlashDefault, "p3", FanOutIsolation.Shared, null, [], [], false, 1),
            ],
            time.GetUtcNow());
        var qRes = await quorumDispatcher.DispatchDetailedAsync(qReq);
        Assert.True(qRes.IsSuccess);
        Assert.True(qRes.Value.Status.Succeeded);
        Assert.Equal(2, qRes.Value.Done);
        Assert.Equal(1, qRes.Value.Failed);
    }

    [Theory]
    [InlineData(ContractRole.Qa, "failed")]
    [InlineData(ContractRole.Review, "cancelled")]
    [InlineData(ContractRole.Qa, "missing")]
    [InlineData(ContractRole.Review, "malformed")]
    [InlineData(ContractRole.Qa, "unknown")]
    [InlineData(ContractRole.Review, "null")]
    [InlineData(ContractRole.Qa, "error")]
    [InlineData(ContractRole.Review, "fault")]
    [InlineData(ContractRole.Review, "pass")]
    public async Task WorkItemOrchestrator_RequiresTwoCleanPasses(ContractRole role, string result)
    {
        var time = new FakeTimeProvider(OffPeakUtc);
        var registry = SpecialistRegistryService.CreateDefault(time);
        var runner = new DelegateBranchRunner((ctx, _) => Task.FromResult(ctx.Branch.Role switch
        {
            ContractRole.Pm => new BranchRunResult("", OutputPort: "ready"),
            ContractRole.Coding => new BranchRunResult("", OutputPort: "pr_ready"),
            var other when other != role => new BranchRunResult("", OutputPort: "pass"),
            _ => result switch
            {
                "failed" => new BranchRunResult("", Succeeded: false, OutputPort: "pass"),
                "cancelled" => throw new OperationCanceledException(),
                "missing" => new BranchRunResult(""),
                "malformed" => new BranchRunResult("```json\n{invalid}\n```"),
                "unknown" => new BranchRunResult("", OutputPort: "unknown"),
                "null" => null!,
                "error" => new BranchRunResult("", OutputPort: "pass", ErrorMessage: "failed to run"),
                "fault" => new BranchRunResult("", OutputPort: "pass", FaultKind: FaultKind.Environment),
                _ => new BranchRunResult("", OutputPort: "pass")
            }
        }));
        var dispatcher = new FanOutDispatcher(registry, FlashRouter.CreateDefault(time),
            new WorktreeMutationLeaseManager(timeProvider: time), runner, timeProvider: time);
        var item = new WorkItemDescriptor(
            WorkItemId.New(), WorkspaceId.New(), ProjectId.New(), [], ThreadId.New(),
            "Fix bug", "Fix null ref", WorkItemState.Open, null, null, null, null,
            OwnerEpoch.New(), time.GetUtcNow(), time.GetUtcNow());

        var run = await new WorkItemOrchestrator(registry, dispatcher, timeProvider: time).RunAsync(item, "Fix bug");
        Assert.Equal(result == "pass" ? WorkItemState.ReadyToMerge : WorkItemState.NeedsYou, run.FinalState);
        Assert.Equal(result == "pass" ? WorkItemOutcomeKind.Completed : WorkItemOutcomeKind.EscalatedToNeedsYou, run.Outcome);
    }

    private static FanOutRequest SingleWriter(TimeProvider time) => new(
        RequestId.New(), WorkItemId.New(), ProjectId.New(), ThreadId.New(), OwnerEpoch.New(),
        FanOutBranchMode.Parallel, FanOutCompletionMode.All, null, 3, 1,
        [new FanOutBranchSpec("writer", ContractRole.Coding, BuiltInModelProfiles.FlashCode, "edit",
            FanOutIsolation.Fresh, null, ["**"], ["**"], false, 1)], time.GetUtcNow());

    [Fact]
    public async Task FanOutDispatcher_CancellationDiscardsCompletionButCountsReturnedUsage()
    {
        var time = new FakeTimeProvider(OffPeakUtc);
        using var stop = new CancellationTokenSource();
        var runner = new DelegateBranchRunner((_, _) =>
        {
            stop.Cancel();
            return Task.FromResult(new BranchRunResult("late", OutputPort: "pr_ready",
                InputTokens: 120, OutputTokens: 35, CacheHitTokens: 80, CacheMissTokens: 40, CostUsd: 0.031m));
        });
        var dispatcher = new FanOutDispatcher(SpecialistRegistryService.CreateDefault(time), FlashRouter.CreateDefault(time),
            new WorktreeMutationLeaseManager(timeProvider: time), runner, timeProvider: time);

        var cancelled = (await dispatcher.DispatchDetailedAsync(SingleWriter(time), ct: stop.Token)).Value;
        Assert.False(cancelled.Status.Succeeded);
        Assert.Equal(1, cancelled.Cancelled);
        Assert.Equal(0, cancelled.Done);
        Assert.Equal(120, cancelled.InputTokens);
        Assert.Equal(35, cancelled.OutputTokens);
        Assert.Equal(80, cancelled.CacheHitTokens);
        Assert.Equal(40, cancelled.CacheMissTokens);
        Assert.Equal(0.031m, cancelled.CostUsd);
    }

    [Fact]
    public async Task FanOutDispatcher_CancelledAttemptOverCostCapTripsBudget()
    {
        var time = new FakeTimeProvider(OffPeakUtc);
        using var stop = new CancellationTokenSource();
        var runner = new DelegateBranchRunner((_, _) =>
        {
            stop.Cancel();
            return Task.FromResult(new BranchRunResult("late", OutputPort: "pr_ready", CostUsd: 0.08m));
        });
        var dispatcher = new FanOutDispatcher(SpecialistRegistryService.CreateDefault(time), FlashRouter.CreateDefault(time),
            new WorktreeMutationLeaseManager(timeProvider: time), runner,
            new FanOutDispatcherOptions { MaxTotalCostUsd = 0.05m }, timeProvider: time);
        var request = SingleWriter(time);

        var result = await dispatcher.DispatchDetailedAsync(request, ct: stop.Token);
        var snapshot = dispatcher.GetBatchSnapshot(request.RequestId)!;
        Assert.True(snapshot.BudgetExceeded);
        Assert.Equal(0.08m, snapshot.CostUsd);
        Assert.Equal(1, snapshot.Cancelled);
        Assert.Equal(0, snapshot.Done);
        Assert.False(result.IsSuccess);
        Assert.Equal(NoeErrorCode.BudgetExceeded, result.Error.Code);
    }

    [Fact]
    public async Task FanOutDispatcher_RenewsWriterAcrossTtl_AndCancelsOnRevocation()
    {
        var time = new FakeTimeProvider(OffPeakUtc);
        var leases = new WorktreeMutationLeaseManager(timeProvider: time);
        var entered = new TaskCompletionSource<BranchRunContext>(TaskCreationOptions.RunContinuationsAsynchronously);
        var runner = new DelegateBranchRunner(async (ctx, ct) =>
        {
            entered.SetResult(ctx);
            await Task.Delay(Timeout.InfiniteTimeSpan, ct);
            return new BranchRunResult("", OutputPort: "pr_ready");
        });
        var dispatcher = new FanOutDispatcher(SpecialistRegistryService.CreateDefault(time), FlashRouter.CreateDefault(time),
            leases, runner, new FanOutDispatcherOptions { DefaultLeaseTtl = TimeSpan.FromSeconds(3) }, timeProvider: time);

        using var watchdog = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var running = dispatcher.DispatchDetailedAsync(SingleWriter(time), ct: watchdog.Token);
        var context = await entered.Task.WaitAsync(watchdog.Token);
        var lease = context.Lease!;
        var competitor = new WorktreeLeaseRequest(lease.WorktreePath, ThreadId.New(), 1, "competing writer");
        var targetTime = lease.ExpiresAt.AddSeconds(1);
        while (time.GetUtcNow() <= targetTime)
        {
            time.Advance(TimeSpan.FromMilliseconds(250));
            await Task.Delay(5, watchdog.Token);
            _ = await context.RequireMutationLeaseAsync(watchdog.Token);
        }
        Assert.True(time.GetUtcNow() > lease.ExpiresAt);
        Assert.Null(await leases.TryAcquireAsync(competitor));

        var takeover = await leases.AcquireAsync(competitor with { TakeOver = true });
        await Assert.ThrowsAsync<WorktreeLeaseException>(() => context.RequireMutationLeaseAsync(watchdog.Token));
        while (!running.IsCompleted)
        {
            time.Advance(TimeSpan.FromMilliseconds(250));
            await Task.Delay(5, watchdog.Token);
        }
        var stopped = await running.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.False(stopped.Value.Status.Succeeded);
        Assert.Equal(1, stopped.Value.Cancelled);
        Assert.Equal(takeover, Assert.Single(await leases.GetActiveLeasesAsync(lease.WorktreePath)));
        await leases.ReleaseAsync(takeover);
    }

    [Fact]
    public async Task FanOutDispatcher_LostLeasePreventsMalformedOutputRetry()
    {
        var time = new FakeTimeProvider(OffPeakUtc);
        var leases = new WorktreeMutationLeaseManager(timeProvider: time);
        var attempts = 0;
        var runner = new DelegateBranchRunner(async (ctx, ct) =>
        {
            attempts++;
            await leases.ReleaseAsync(ctx.Lease!, ct);
            return new BranchRunResult("```json\n{invalid}\n```");
        });
        var dispatcher = new FanOutDispatcher(SpecialistRegistryService.CreateDefault(time), FlashRouter.CreateDefault(time),
            leases, runner, timeProvider: time);

        var result = await dispatcher.DispatchDetailedAsync(SingleWriter(time));
        Assert.Equal(1, attempts);
        Assert.Equal(1, result.Value.Failed);
        Assert.False(result.Value.Status.Succeeded);
    }

    [Fact]
    public async Task FanOutDispatcher_ChildReleasesTurnOnProviderCancellation()
    {
        var time = new FakeTimeProvider(OffPeakUtc);
        var semaphore = new ForegroundReservedSemaphore(1, 0, time);
        var governor = new AimdConcurrencyGovernor(new AimdGovernorOptions { DefaultMaxConcurrency = 1 }, time);
        var router = FlashRouter.CreateDefault(time);
        var endpoint = router.Route(new RoutingRequest
        {
            Role = Noe.Providers.Profiles.SpecialistRole.Coding,
            Profile = BuiltInModelProfiles.FlashCode,
            FanOutSiblings = 1
        }).Wire.Endpoint;
        using var blocker = await governor.AcquireAsync(endpoint);
        var runner = new DelegateBranchRunner((_, _) => throw new InvalidOperationException("Unexpected branch start."));
        var dispatcher = new FanOutDispatcher(SpecialistRegistryService.CreateDefault(time), router,
            new WorktreeMutationLeaseManager(timeProvider: time), runner,
            turnSemaphore: semaphore, aimdGovernor: governor, timeProvider: time);
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var running = dispatcher.DispatchDetailedAsync(SingleWriter(time), ct: stop.Token);
        Assert.Equal(1, semaphore.ActiveTotal);
        stop.Cancel();
        var cancelled = await running.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.Equal(1, cancelled.Value.Cancelled);
        Assert.Equal(0, semaphore.ActiveTotal);
    }

    [Fact]
    public async Task FanOutDispatcher_ParentReacquiresTurnFirst_AndReleasesItOnProviderCancellation()
    {
        var time = new FakeTimeProvider(OffPeakUtc);
        var semaphore = new ForegroundReservedSemaphore(1, 0, time);
        var governor = new AimdConcurrencyGovernor(new AimdGovernorOptions { DefaultMaxConcurrency = 1 }, time);
        using var parentTurn = await semaphore.AcquireAsync(TurnPriority.Background);
        using var parentProvider = await governor.AcquireAsync("parent-provider");
        var blocked = new TaskCompletionSource<PermitLease>(TaskCreationOptions.RunContinuationsAsynchronously);
        var runner = new DelegateBranchRunner(async (_, ct) =>
        {
            blocked.SetResult(await governor.AcquireAsync("parent-provider", ct));
            return new BranchRunResult("", OutputPort: "pr_ready");
        });
        var dispatcher = new FanOutDispatcher(SpecialistRegistryService.CreateDefault(time), FlashRouter.CreateDefault(time),
            new WorktreeMutationLeaseManager(timeProvider: time), runner,
            turnSemaphore: semaphore, aimdGovernor: governor, timeProvider: time);

        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var running = dispatcher.DispatchDetailedAsync(SingleWriter(time),
            parentSemaphoreLease: parentTurn, parentPermitLease: parentProvider, ct: stop.Token);
        using var blocker = await blocked.Task.WaitAsync(stop.Token);
        while (!parentTurn.IsHeld)
            await Task.Delay(1, stop.Token);
        Assert.False(parentProvider.IsHeld);
        stop.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => running.WaitAsync(TimeSpan.FromSeconds(2)));
        Assert.False(parentTurn.IsHeld);
        Assert.Equal(0, semaphore.ActiveTotal);
    }

    [Fact]
    public async Task WorkItemOrchestrator_MaxReturnsReviewToCoding_ThirdReworkEscalatesToNeedsYou()
    {
        var time = new FakeTimeProvider(OffPeakUtc);
        var registry = SpecialistRegistryService.CreateDefault(time);
        var router = FlashRouter.CreateDefault(time);
        var leaseManager = new WorktreeMutationLeaseManager(timeProvider: time);

        var codingAttempts = 0;
        var reviewAttempts = 0;
        var runner = new DelegateBranchRunner((ctx, _) =>
        {
            return Task.FromResult(ctx.Branch.Role switch
            {
                ContractRole.Pm => new BranchRunResult(
                    """
                    Plan ready.
                    ```json
                    {"port": "ready", "summary": "Implement feature", "plan": ["step 1"]}
                    ```
                    """),
                ContractRole.Coding => RunCoding(),
                ContractRole.Qa => new BranchRunResult(
                    """
                    QA passed.
                    ```json
                    {"port": "pass", "summary": "checks ok", "findings": [], "proposedTests": []}
                    ```
                    """),
                ContractRole.Review => RunReview(),
                _ => new BranchRunResult("ok", OutputPort: "pass"),
            });

            BranchRunResult RunCoding()
            {
                var attempt = Interlocked.Increment(ref codingAttempts);
                var port = attempt == 1 ? "pr_ready" : "rework_done";
                return new BranchRunResult(
                    $$"""
                    Coding attempt {{attempt}}.
                    ```json
                    {"port": "{{port}}", "summary": "attempt {{attempt}}", "changedFiles": ["a.cs"], "testsRun": []}
                    ```
                    """);
            }

            BranchRunResult RunReview()
            {
                var attempt = Interlocked.Increment(ref reviewAttempts);
                return new BranchRunResult(
                    $$"""
                    Review found an issue again.
                    ```json
                    {"port": "rework", "summary": "issue #{{attempt}}", "problem": "Missing null check #{{attempt}}.", "findings": ["a.cs"]}
                    ```
                    """);
            }
        });

        var options = new FanOutDispatcherOptions();
        var dispatcher = new FanOutDispatcher(registry, router, leaseManager, runner, options, timeProvider: time);
        var orchestrator = new WorkItemOrchestrator(registry, dispatcher, options, time);

        var item = new WorkItemDescriptor(
            WorkItemId.New(), WorkspaceId.New(), ProjectId.New(), [], ThreadId.New(),
            "Fix bug", "Fix null ref", WorkItemState.Open, null, null, null, null,
            OwnerEpoch.New(), time.GetUtcNow(), time.GetUtcNow());

        var result = await orchestrator.RunAsync(item, "Fix the null check in Foo.cs");

        Assert.Equal(WorkItemOutcomeKind.EscalatedToNeedsYou, result.Outcome);
        Assert.Equal(WorkItemState.NeedsYou, result.FinalState);
        // Initial coding + 2 allowed rework loops = 3 coding runs; 3rd review rework escalates.
        Assert.Equal(3, codingAttempts);
        Assert.Equal(3, reviewAttempts);
        Assert.Equal(3, result.ReturnCounts[WorkItemOrchestrator.ReviewToCodingEdge]);
        Assert.NotEmpty(result.EscalationReasons);
    }

    [Fact]
    public async Task FanOutDispatcher_RetriesMalformedPortWithHint_AndScopesContext()
    {
        var time = new FakeTimeProvider(OffPeakUtc);
        var registry = SpecialistRegistryService.CreateDefault(time);
        var router = FlashRouter.CreateDefault(time);
        var leaseManager = new WorktreeMutationLeaseManager(timeProvider: time);

        string? capturedHint = null;
        ScopedContext? capturedContext = null;

        var runner = new DelegateBranchRunner((ctx, _) =>
        {
            capturedContext = ctx.ScopedContext;
            if (ctx.Attempt == 1)
            {
                return Task.FromResult(new BranchRunResult(
                    """
                    Here is an invalid port block.
                    ```json
                    {"port": "not_a_real_port"}
                    ```
                    """));
            }

            capturedHint = ctx.RetryHint;
            return Task.FromResult(new BranchRunResult(
                """
                Fixed format.
                ```json
                {"port": "pass", "summary": "ok", "findings": []}
                ```
                """));
        });

        var dispatcher = new FanOutDispatcher(registry, router, leaseManager, runner, timeProvider: time);
        var req = new FanOutRequest(
            RequestId.New(), WorkItemId.New(), ProjectId.New(), ThreadId.New(), OwnerEpoch.New(),
            FanOutBranchMode.Parallel, FanOutCompletionMode.All, null, maxDepth: 3, causationDepth: 1,
            [new FanOutBranchSpec("r1", ContractRole.Review, BuiltInModelProfiles.FlashCode, "review", FanOutIsolation.Shared, null, ["**"], [], false, 2)],
            time.GetUtcNow());

        var bigOld = new string('x', 18 * 1024);
        var bigNew = new string('y', 18 * 1024);

        var res = await dispatcher.DispatchDetailedAsync(
            req,
            new FanOutExecutionOptions
            {
                ContextReads = [new ContextRead("old-log", bigOld), new ContextRead("new-log", bigNew)],
            });

        Assert.True(res.IsSuccess);
        Assert.Equal("pass", res.Value.Status.Branches[0].OutputPort);
        Assert.NotNull(capturedHint);
        Assert.Contains("not_a_real_port", capturedHint, StringComparison.Ordinal);
        Assert.NotNull(capturedContext);
        Assert.True(capturedContext.TotalBytes <= ContextScopingBudget.DefaultTotalLimitBytes);
        Assert.Contains("old-log", capturedContext.Truncated);
    }

    [Fact]
    public async Task CheckpointRollbackService_RealGit_CreateRollbackCreatesSafetyCheckpoint_AndUndoRestoresMutatedState()
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), $"noe-ckpt-test-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempRoot);
        try
        {
            var git = new GitProcessRunner();
            await RunGit(git, tempRoot, "init", "-b", "main");
            await RunGit(git, tempRoot, "config", "user.email", "test@noe.invalid");
            await RunGit(git, tempRoot, "config", "user.name", "Noe Test");

            var trackedFile = Path.Combine(tempRoot, "app.txt");
            var gitignoreFile = Path.Combine(tempRoot, ".gitignore");
            var ignoredFile = Path.Combine(tempRoot, "local.ignored");
            var tempAddedFile = Path.Combine(tempRoot, "extra.txt");

            await File.WriteAllTextAsync(gitignoreFile, "*.ignored\n");
            await File.WriteAllTextAsync(trackedFile, "v1-original\n");
            await RunGit(git, tempRoot, "add", ".");
            await RunGit(git, tempRoot, "commit", "-m", "initial");

            var time = new FakeTimeProvider(OffPeakUtc);
            var leases = new WorktreeMutationLeaseManager(timeProvider: time);
            var gitCheckpoints = new GitCheckpointManager(git, leases, timeProvider: time);
            var auditEvents = new ConcurrentQueue<CheckpointAuditEvent>();
            var service = new CheckpointRollbackService(
                gitCheckpoints,
                leases,
                new CheckpointRollbackOptions { OnAuditEvent = e => auditEvents.Enqueue(e) },
                time);

            const string wtId = "wt-main";
            service.RegisterWorktreePath(wtId, tempRoot);
            var threadId = ThreadId.New();
            var epoch = OwnerEpoch.New();
            var userId = UserId.New();

            // 1. Create initial checkpoint (refs/noe/checkpoints/...).
            var created = await service.CreateAsync(threadId, wtId, ordinal: 1, epoch, isPreRollback: false, CancellationToken.None);
            Assert.True(created.IsSuccess, created.Error?.Message);
            Assert.StartsWith(GitCheckpointManager.RefRoot, created.Value.RefName, StringComparison.Ordinal);

            // Verify git ref actually exists.
            var refCheck = await git.RunAsync(tempRoot, ["show-ref", "--verify", created.Value.RefName]);
            Assert.Equal(0, refCheck.ExitCode);

            // 2. Mutate tracked file, add untracked file, write ignored file.
            await File.WriteAllTextAsync(trackedFile, "v2-mutated\n");
            await File.WriteAllTextAsync(tempAddedFile, "created-after-checkpoint\n");
            await File.WriteAllTextAsync(ignoredFile, "keep-me\n");

            // 3. Rollback is refused while an active turn is running.
            service.BeginTurn(threadId);
            var activeTurnRefusal = await service.RollbackAsync(
                new RollbackRequest(RequestId.New(), threadId, wtId, created.Value.Ordinal, 0, epoch, userId, AcknowledgeGaps: true),
                CancellationToken.None);
            Assert.True(activeTurnRefusal.IsSuccess);
            Assert.Equal(RollbackStatus.RefusedActiveTurn, activeTurnRefusal.Value.Status);
            service.EndTurn(threadId);

            // 4. Rollback is refused when another holder owns the mutation lease.
            var otherLease = await leases.AcquireAsync(
                new WorktreeLeaseRequest(tempRoot, ThreadId.New(), 1, "other-holder") { Mode = LeaseMode.Write });
            var heldRefusal = await service.RollbackAsync(
                new RollbackRequest(RequestId.New(), threadId, wtId, created.Value.Ordinal, otherLease.FenceToken, epoch, userId, AcknowledgeGaps: true),
                CancellationToken.None);
            Assert.True(heldRefusal.IsSuccess);
            Assert.Equal(RollbackStatus.RefusedLeaseHeld, heldRefusal.Value.Status);
            await leases.ReleaseAsync(otherLease);

            // 5. Rollback restores v1, deletes extra.txt, preserves local.ignored, and creates safety checkpoint.
            var rollback = await service.RollbackAsync(
                new RollbackRequest(RequestId.New(), threadId, wtId, created.Value.Ordinal, 0, epoch, userId, AcknowledgeGaps: true),
                CancellationToken.None);
            Assert.True(rollback.IsSuccess, rollback.Error?.Message);
            Assert.Equal(RollbackStatus.RolledBack, rollback.Value.Status);
            Assert.NotNull(rollback.Value.PreRollbackCheckpoint);
            Assert.True(rollback.Value.PreRollbackCheckpoint.IsPreRollback);
            Assert.Equal($"rollback:{threadId.Value}:{created.Value.Ordinal}", rollback.Value.EffectKey);

            Assert.Equal("v1-original\n", await File.ReadAllTextAsync(trackedFile));
            Assert.False(File.Exists(tempAddedFile));
            Assert.Equal("keep-me\n", await File.ReadAllTextAsync(ignoredFile));

            // 6. Undo the rollback by rolling back to the safety checkpoint.
            var undo = await service.RollbackAsync(
                new RollbackRequest(RequestId.New(), threadId, wtId, rollback.Value.PreRollbackCheckpoint.Ordinal, 0, epoch, userId, AcknowledgeGaps: true),
                CancellationToken.None);
            Assert.True(undo.IsSuccess, undo.Error?.Message);
            Assert.Equal(RollbackStatus.RolledBack, undo.Value.Status);
            Assert.Equal("v2-mutated\n", await File.ReadAllTextAsync(trackedFile));
            Assert.True(File.Exists(tempAddedFile));
            Assert.Equal("keep-me\n", await File.ReadAllTextAsync(ignoredFile));

            // Check list & audit events.
            var list = await service.ListAsync(threadId, CancellationToken.None);
            Assert.Equal(3, list.Count);
            Assert.Contains(auditEvents, e => e.Kind == "checkpoint.rollback.completed" && e.EffectKey == rollback.Value.EffectKey);
        }
        finally
        {
            try { Directory.Delete(tempRoot, recursive: true); } catch { }
        }
    }

    [Fact]
    public async Task CheckpointRollbackService_MismatchedTreeRetainsSafetyRefWithoutSuccessAudit()
    {
        var root = Directory.CreateTempSubdirectory("noe-rollback-mismatch-");
        try
        {
            var repo = root.FullName;
            var git = new GitProcessRunner();
            await RunGit(git, repo, "init", "-b", "main");
            await RunGit(git, repo, "config", "user.email", "test@noe.invalid");
            await RunGit(git, repo, "config", "user.name", "Noe Test");
            await File.WriteAllTextAsync(Path.Combine(repo, "app.txt"), "tracked");
            await RunGit(git, repo, "add", ".");
            await RunGit(git, repo, "commit", "-m", "initial");
            var leases = new WorktreeMutationLeaseManager();
            var audit = new List<CheckpointAuditEvent>();
            var service = new CheckpointRollbackService(new GitCheckpointManager(git, leases), leases,
                new CheckpointRollbackOptions { OnAuditEvent = audit.Add });
            service.RegisterWorktreePath(repo, repo);
            var thread = ThreadId.New();
            var epoch = OwnerEpoch.New();
            var target = (await service.CreateAsync(thread, repo, 1, epoch, false, default)).Value;

            // Rollback leaves the live index intact. An ignored, untracked file cannot be
            // re-added to the verification tree even though checkout restores its contents.
            await RunGit(git, repo, "rm", "--cached", "app.txt");
            await File.AppendAllTextAsync(Path.Combine(repo, ".git", "info", "exclude"), "\napp.txt\n");
            var result = await service.RollbackAsync(new RollbackRequest(
                RequestId.New(), thread, repo, target.Ordinal, 0, epoch, UserId.New(), true), default);

            Assert.False(result.IsSuccess);
            Assert.Equal(NoeErrorCode.Conflict, result.Error.Code);
            Assert.Contains("tree mismatch", result.Error.Message, StringComparison.Ordinal);
            var safety = Assert.Single(await service.ListAsync(thread, default), c => c.IsPreRollback);
            Assert.Contains(safety.RefName, result.Error.Message, StringComparison.Ordinal);
            var failure = Assert.Single(audit, e => e.Kind == "checkpoint.rollback.failed");
            Assert.Equal(safety.RefName, failure.RefName);
            Assert.DoesNotContain(audit, e => e.Kind == "checkpoint.rollback.completed");
            Assert.Empty(await leases.GetActiveLeasesAsync(repo));
        }
        finally
        {
            root.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task DependencyInjection_AndLeaseAdapter_WorkEndToEnd()
    {
        var services = new ServiceCollection();
        services.AddSingleton<IBranchRunner>(new DelegateBranchRunner((_, _) => Task.FromResult(new BranchRunResult("ok", OutputPort: "pass"))));
        services.AddNoeAgentOrchestration();

        await using var provider = services.BuildServiceProvider();
        Assert.NotNull(provider.GetRequiredService<ISpecialistRegistry>());
        Assert.NotNull(provider.GetRequiredService<IFanOutDispatcher>());
        Assert.NotNull(provider.GetRequiredService<WorkItemOrchestrator>());
        Assert.NotNull(provider.GetRequiredService<ICheckpointService>());

        var leaseService = provider.GetRequiredService<IWorktreeMutationLeaseService>();
        var acquired = await leaseService.AcquireAsync(
            new MutationLeaseRequest("wt-di", "bot-1", TimeSpan.FromMinutes(2), ForceTakeover: false, RequestId.New()),
            CancellationToken.None);
        Assert.True(acquired.IsSuccess);
        Assert.True((await leaseService.ValidateFenceTokenAsync("wt-di", acquired.Value.FenceToken, CancellationToken.None)).Value);

        // Second writer without takeover fails with Conflict.
        var conflict = await leaseService.AcquireAsync(
            new MutationLeaseRequest("wt-di", "bot-2", TimeSpan.FromMinutes(2), ForceTakeover: false, RequestId.New()),
            CancellationToken.None);
        Assert.False(conflict.IsSuccess);
        Assert.Equal(NoeErrorCode.Conflict, conflict.Error.Code);

        // Human takeover revokes old fence token.
        var takeover = await leaseService.TakeOverAsync(
            new MutationLeaseRequest("wt-di", "human-1", TimeSpan.FromMinutes(2), ForceTakeover: true, RequestId.New(), UserId.New()),
            CancellationToken.None);
        Assert.True(takeover.IsSuccess);
        Assert.True(takeover.Value.FenceToken > acquired.Value.FenceToken);
        Assert.False((await leaseService.ValidateFenceTokenAsync("wt-di", acquired.Value.FenceToken, CancellationToken.None)).Value);
        Assert.True((await leaseService.ValidateFenceTokenAsync("wt-di", takeover.Value.FenceToken, CancellationToken.None)).Value);
    }

    private static void UpdateMax(ref int target, int candidate)
    {
        int snapshot;
        while (candidate > (snapshot = Volatile.Read(ref target)))
        {
            if (Interlocked.CompareExchange(ref target, candidate, snapshot) == snapshot)
                return;
        }
    }

    private static async Task RunGit(GitProcessRunner git, string repo, params string[] args)
    {
        var result = await git.RunAsync(repo, args);
        Assert.True(result.ExitCode == 0, $"git {string.Join(' ', args)} failed: {result.Stderr}");
    }
}
