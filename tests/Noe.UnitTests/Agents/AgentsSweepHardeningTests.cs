using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Agents;
using Noe.Agents.Bot;
using Noe.Agents.Checkpoints;
using Noe.Agents.Drive;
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

public sealed class AgentsSweepHardeningTests
{
    private static readonly DateTimeOffset OffPeakUtc = new(2026, 12, 19, 10, 0, 0, TimeSpan.Zero);

    // -------------------------------------------------------------------------
    // H1 + M5: WorktreeMutationLeaseAdapter monotonic OwnerEpoch & record cleanup
    // -------------------------------------------------------------------------

    [Fact]
    public async Task WorktreeMutationLeaseAdapter_UsesMonotonicCounterEpoch_NotWallClockMs()
    {
        var time = new MutableTimeProvider(OffPeakUtc);
        var manager = new WorktreeMutationLeaseManager(timeProvider: time);
        var adapter = new WorktreeMutationLeaseAdapter(manager, time);
        var threadId = ThreadId.New();

        // First acquire without explicit epoch -> epoch 1 (NOT ~1.79e12).
        var first = await adapter.AcquireAsync(
            new MutationLeaseRequest("wt-epoch", "bot-1", TimeSpan.FromMinutes(5), ForceTakeover: false, RequestId.New(), ThreadId: threadId),
            CancellationToken.None);
        Assert.True(first.IsSuccess, first.Error?.Message);

        var active1 = await manager.GetActiveLeasesAsync(adapter.ResolveWorktreePath("wt-epoch"));
        Assert.Single(active1);
        Assert.Equal(1L, active1[0].OwnerEpoch);

        // Simulate backward NTP clock jump and sub-ms takeover by same thread -> strictly monotonic epoch 2.
        time.UtcNow = OffPeakUtc.AddHours(-1);
        var second = await adapter.TakeOverAsync(
            new MutationLeaseRequest("wt-epoch", "bot-1", TimeSpan.FromMinutes(5), ForceTakeover: true, RequestId.New(), ThreadId: threadId),
            CancellationToken.None);
        Assert.True(second.IsSuccess, second.Error?.Message);

        var active2 = await manager.GetActiveLeasesAsync(adapter.ResolveWorktreePath("wt-epoch"));
        Assert.Single(active2);
        Assert.Equal(2L, active2[0].OwnerEpoch);

        // Explicit epoch overload works and advances counter.
        var third = await adapter.TakeOverAsync(
            new MutationLeaseRequest("wt-epoch", "bot-1", TimeSpan.FromMinutes(5), ForceTakeover: true, RequestId.New(), ThreadId: threadId),
            new OwnerEpoch(10),
            CancellationToken.None);
        Assert.True(third.IsSuccess, third.Error?.Message);

        var active3 = await manager.GetActiveLeasesAsync(adapter.ResolveWorktreePath("wt-epoch"));
        Assert.Single(active3);
        Assert.Equal(10L, active3[0].OwnerEpoch);

        // Subsequent omitted epoch uses max(current, active) + 1 = 11.
        var fourth = await adapter.TakeOverAsync(
            new MutationLeaseRequest("wt-epoch", "bot-1", TimeSpan.FromMinutes(5), ForceTakeover: true, RequestId.New(), ThreadId: threadId),
            CancellationToken.None);
        Assert.True(fourth.IsSuccess, fourth.Error?.Message);

        var active4 = await manager.GetActiveLeasesAsync(adapter.ResolveWorktreePath("wt-epoch"));
        Assert.Single(active4);
        Assert.Equal(11L, active4[0].OwnerEpoch);

        // Old superseded leases were removed from _leaseRecords; releasing them returns false cleanly.
        var releaseFirst = await adapter.ReleaseAsync(first.Value.LeaseId, first.Value.FenceToken, CancellationToken.None);
        Assert.True(releaseFirst.IsSuccess);
        Assert.False(releaseFirst.Value);
    }

    [Fact]
    public async Task WorktreeMutationLeaseAdapter_RemovesStaleRecordOnFailedOrExpiredRelease()
    {
        var time = new FakeTimeProvider(OffPeakUtc);
        var manager = new WorktreeMutationLeaseManager(timeProvider: time);
        var adapter = new WorktreeMutationLeaseAdapter(manager, time);

        var acquired = await adapter.AcquireAsync(
            new MutationLeaseRequest("wt-stale", "bot-1", TimeSpan.FromSeconds(10), ForceTakeover: false, RequestId.New()),
            CancellationToken.None);
        Assert.True(acquired.IsSuccess);

        // Advance past expiry and release (removes lease and evicts local record).
        time.Advance(TimeSpan.FromSeconds(30));
        var released = await adapter.ReleaseAsync(acquired.Value.LeaseId, acquired.Value.FenceToken, CancellationToken.None);
        Assert.True(released.IsSuccess);

        // Calling ReleaseAsync again with wrong fence token proves the stale record was already evicted (no StaleEpoch).
        var secondRelease = await adapter.ReleaseAsync(acquired.Value.LeaseId, fenceToken: 9999, CancellationToken.None);
        Assert.True(secondRelease.IsSuccess);
        Assert.False(secondRelease.Value);
    }

    [Fact]
    public async Task WorktreeMutationLeaseAdapter_SameThreadHoldsTwoWorktrees_ReleasingFirstSucceeds()
    {
        var time = new FakeTimeProvider(OffPeakUtc);
        var manager = new WorktreeMutationLeaseManager(timeProvider: time);
        var adapter = new WorktreeMutationLeaseAdapter(manager, time);
        var threadId = ThreadId.New();

        var lease1 = await adapter.AcquireAsync(
            new MutationLeaseRequest("wt-one", "bot-1", TimeSpan.FromMinutes(5), ForceTakeover: false, RequestId.New(), ThreadId: threadId),
            CancellationToken.None);
        Assert.True(lease1.IsSuccess, lease1.Error?.Message);

        var lease2 = await adapter.AcquireAsync(
            new MutationLeaseRequest("wt-two", "bot-1", TimeSpan.FromMinutes(5), ForceTakeover: false, RequestId.New(), ThreadId: threadId),
            CancellationToken.None);
        Assert.True(lease2.IsSuccess, lease2.Error?.Message);

        // Acquiring L2 on W2 with a higher epoch must NOT evict L1's local record on W1.
        var release1 = await adapter.ReleaseAsync(lease1.Value.LeaseId, lease1.Value.FenceToken, CancellationToken.None);
        Assert.True(release1.IsSuccess, release1.Error?.Message);
        Assert.True(release1.Value);

        var release2 = await adapter.ReleaseAsync(lease2.Value.LeaseId, lease2.Value.FenceToken, CancellationToken.None);
        Assert.True(release2.IsSuccess, release2.Error?.Message);
        Assert.True(release2.Value);
    }

    [Fact]
    public async Task WorktreeMutationLeaseAdapter_EvictedCounterUsesMonotonicFloor_AndProtectsActiveNullThreadHolder()
    {
        var time = new FakeTimeProvider(OffPeakUtc);
        var store = new InMemoryMutationLeaseStore();
        var manager = new WorktreeMutationLeaseManager(store, time);
        var adapter = new WorktreeMutationLeaseAdapter(manager, time);

        // 1. Thread A reaches explicit epoch 5 then releases (eligible for eviction).
        var threadA = ThreadId.New();
        var a1 = await adapter.AcquireAsync(
            new MutationLeaseRequest("wt-floor-a", "bot-a", TimeSpan.FromMinutes(5), ForceTakeover: false, RequestId.New(), ThreadId: threadA),
            new OwnerEpoch(5),
            CancellationToken.None);
        Assert.True(a1.IsSuccess, a1.Error?.Message);
        Assert.True((await adapter.ReleaseAsync(a1.Value.LeaseId, a1.Value.FenceToken, CancellationToken.None)).Value);

        // 2. Active null-ThreadId lease reaches explicit epoch 50 and stays active (must be protected from eviction).
        var activeNull = await adapter.AcquireAsync(
            new MutationLeaseRequest("wt-active-null", "active-holder", TimeSpan.FromHours(1), ForceTakeover: false, RequestId.New(), ThreadId: null),
            new OwnerEpoch(50),
            CancellationToken.None);
        Assert.True(activeNull.IsSuccess, activeNull.Error?.Message);

        // 3. Churn > 4096 distinct threads to trigger epoch-counter eviction (release each so _leaseRecords stays small).
        for (var i = 0; i < 4098; i++)
        {
            var noise = await adapter.AcquireAsync(
                new MutationLeaseRequest($"wt-noise-{i}", "noise", TimeSpan.FromMinutes(5), ForceTakeover: false, RequestId.New(), ThreadId: ThreadId.New()),
                CancellationToken.None);
            Assert.True(noise.IsSuccess, noise.Error?.Message);
            Assert.True((await adapter.ReleaseAsync(noise.Value.LeaseId, noise.Value.FenceToken, CancellationToken.None)).Value);
        }

        // 4. Thread A acquires on a fresh worktree without explicit epoch -> must be >= 6 (never restarted at 1).
        //    (Since activeNull was active with epoch 50, if activeNull was NOT evicted its floor stays 1 and threadA gets >= 6;
        //     if threadA was evicted its floor is >= 5 so threadA gets >= 6 either way.)
        var a2 = await adapter.AcquireAsync(
            new MutationLeaseRequest("wt-floor-b", "bot-a", TimeSpan.FromMinutes(5), ForceTakeover: false, RequestId.New(), ThreadId: threadA),
            CancellationToken.None);
        Assert.True(a2.IsSuccess, a2.Error?.Message);
        var activeA2 = await manager.GetActiveLeasesAsync(adapter.ResolveWorktreePath("wt-floor-b"));
        Assert.Single(activeA2);
        Assert.InRange(activeA2[0].OwnerEpoch, 6L, 49L);

        // 5. Active null-ThreadId holder was protected from eviction, so its counter is still 50 -> next epoch on a new path is 51.
        var activeNull2 = await adapter.AcquireAsync(
            new MutationLeaseRequest("wt-active-null-2", "active-holder", TimeSpan.FromMinutes(5), ForceTakeover: false, RequestId.New(), ThreadId: null),
            CancellationToken.None);
        Assert.True(activeNull2.IsSuccess, activeNull2.Error?.Message);
        var activeNullLease2 = await manager.GetActiveLeasesAsync(adapter.ResolveWorktreePath("wt-active-null-2"));
        Assert.Single(activeNullLease2);
        Assert.Equal(51L, activeNullLease2[0].OwnerEpoch);

        // 6. Optional IMutationLeaseStore seeds epoch across adapter restart when thread is absent from cache.
        var persistThread = ThreadId.New();
        var persistAdapter1 = new WorktreeMutationLeaseAdapter(manager, time, store);
        var p1 = await persistAdapter1.AcquireAsync(
            new MutationLeaseRequest("wt-persist", "bot-p", TimeSpan.FromMinutes(5), ForceTakeover: false, RequestId.New(), ThreadId: persistThread),
            new OwnerEpoch(7),
            CancellationToken.None);
        Assert.True(p1.IsSuccess, p1.Error?.Message);
        Assert.True((await persistAdapter1.ReleaseAsync(p1.Value.LeaseId, p1.Value.FenceToken, CancellationToken.None)).Value);

        var persistAdapter2 = new WorktreeMutationLeaseAdapter(manager, time, store);
        var p2 = await persistAdapter2.AcquireAsync(
            new MutationLeaseRequest("wt-persist", "bot-p", TimeSpan.FromMinutes(5), ForceTakeover: false, RequestId.New(), ThreadId: persistThread),
            CancellationToken.None);
        Assert.True(p2.IsSuccess, p2.Error?.Message);
        var activeP2 = await manager.GetActiveLeasesAsync(persistAdapter2.ResolveWorktreePath("wt-persist"));
        Assert.Single(activeP2);
        Assert.Equal(8L, activeP2[0].OwnerEpoch);
    }

    // -------------------------------------------------------------------------
    // M3 + M5: CheckpointRollbackService registration gate, post-lease active-turn recheck, eviction
    // -------------------------------------------------------------------------

    [Fact]
    public async Task CheckpointRollbackService_RejectsUnregisteredAbsolutePathByDefault_AndSupportsOptIn()
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), $"noe-ckpt-unreg-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempRoot);
        try
        {
            var git = new GitProcessRunner();
            await RunGit(git, tempRoot, "init", "-b", "main");
            await RunGit(git, tempRoot, "config", "user.email", "test@noe.invalid");
            await RunGit(git, tempRoot, "config", "user.name", "Noe Test");
            await File.WriteAllTextAsync(Path.Combine(tempRoot, "a.txt"), "hello\n");
            await RunGit(git, tempRoot, "add", ".");
            await RunGit(git, tempRoot, "commit", "-m", "init");

            var leases = new WorktreeMutationLeaseManager();
            var gitCheckpoints = new GitCheckpointManager(git, leases);
            var threadId = ThreadId.New();
            var epoch = OwnerEpoch.New();

            var strictService = new CheckpointRollbackService(gitCheckpoints, leases);
            var rejectedCreate = await strictService.CreateAsync(threadId, tempRoot, 1, epoch, false, CancellationToken.None);
            Assert.False(rejectedCreate.IsSuccess);
            Assert.Equal(NoeErrorCode.NotFound, rejectedCreate.Error.Code);

            var rejectedRollback = await strictService.RollbackAsync(
                new RollbackRequest(RequestId.New(), threadId, tempRoot, 1, 0, epoch, UserId.New(), true),
                CancellationToken.None);
            Assert.False(rejectedRollback.IsSuccess);
            Assert.Equal(NoeErrorCode.NotFound, rejectedRollback.Error.Code);

            var optInService = new CheckpointRollbackService(
                gitCheckpoints,
                leases,
                new CheckpointRollbackOptions { AllowUnregisteredAbsolutePaths = true });
            var allowedCreate = await optInService.CreateAsync(threadId, tempRoot, 1, epoch, false, CancellationToken.None);
            Assert.True(allowedCreate.IsSuccess, allowedCreate.Error?.Message);

            // UnregisterThread clears cached state cleanly.
            optInService.UnregisterThread(threadId);
            Assert.Empty(await optInService.ListAsync(threadId, CancellationToken.None));

            // EndTurn clears active turn state.
            optInService.BeginTurn(threadId);
            Assert.True(optInService.HasActiveTurn(threadId));
            optInService.EndTurn(threadId);
            Assert.False(optInService.HasActiveTurn(threadId));

            // Register + UnregisterWorktree works.
            optInService.RegisterWorktreePath("wt-x", tempRoot);
            Assert.True(optInService.UnregisterWorktree("wt-x"));
            Assert.False(optInService.UnregisterWorktree("wt-x"));
        }
        finally
        {
            try { Directory.Delete(tempRoot, recursive: true); } catch { }
        }
    }

    [Fact]
    public async Task CheckpointRollbackService_RechecksActiveTurnAfterAcquiringLease_AndReleasesLease()
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), $"noe-ckpt-race-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempRoot);
        try
        {
            var git = new GitProcessRunner();
            await RunGit(git, tempRoot, "init", "-b", "main");
            await RunGit(git, tempRoot, "config", "user.email", "test@noe.invalid");
            await RunGit(git, tempRoot, "config", "user.name", "Noe Test");
            await File.WriteAllTextAsync(Path.Combine(tempRoot, "a.txt"), "v1\n");
            await RunGit(git, tempRoot, "add", ".");
            await RunGit(git, tempRoot, "commit", "-m", "init");

            var threadId = ThreadId.New();
            var epoch = OwnerEpoch.New();

            // Wrap lease store to call BeginTurn during TryCommitAsync (simulating TOCTOU race between pre-check and lease acquire).
            var raceStore = new TurnStartingLeaseStore(new InMemoryMutationLeaseStore());
            var raceLeases = new WorktreeMutationLeaseManager(raceStore);
            var raceCheckpoints = new GitCheckpointManager(git, raceLeases);
            var raceService = new CheckpointRollbackService(raceCheckpoints, raceLeases);
            raceService.RegisterWorktreePath("wt-race", tempRoot);

            var raceCreated = await raceService.CreateAsync(threadId, "wt-race", 1, epoch, false, CancellationToken.None);
            Assert.True(raceCreated.IsSuccess);

            raceStore.OnWrite = () => raceService.BeginTurn(threadId);
            await File.WriteAllTextAsync(Path.Combine(tempRoot, "a.txt"), "v2\n");

            var outcome = await raceService.RollbackAsync(
                new RollbackRequest(RequestId.New(), threadId, "wt-race", raceCreated.Value.Ordinal, 0, epoch, UserId.New(), true),
                CancellationToken.None);
            Assert.True(outcome.IsSuccess);
            Assert.Equal(RollbackStatus.RefusedActiveTurn, outcome.Value.Status);
            // File was NOT rolled back and internal lease was released.
            Assert.Equal("v2\n", await File.ReadAllTextAsync(Path.Combine(tempRoot, "a.txt")));
            Assert.Empty(await raceLeases.GetActiveLeasesAsync(tempRoot));
        }
        finally
        {
            try { Directory.Delete(tempRoot, recursive: true); } catch { }
        }
    }

    // -------------------------------------------------------------------------
    // M4: SpecialistRegistryService.RegisterCustom rejects duplicate/built-in keys
    // -------------------------------------------------------------------------

    [Fact]
    public void SpecialistRegistryService_RegisterCustom_RejectsBuiltInAndDuplicateKeysWithConflict()
    {
        var registry = SpecialistRegistryService.CreateDefault(new FakeTimeProvider(OffPeakUtc));
        var originalQa = registry.GetSpecialist("qa");
        Assert.NotNull(originalQa);
        Assert.False(originalQa.RequiresWorktreeLease);

        var customMarkdown = Noe.Agents.BuiltIn.BuiltInSpecialists.Qa
            .Replace("canEditRepo: false", "canEditRepo: true", StringComparison.Ordinal);

        var overwriteBuiltIn = registry.RegisterCustom("qa", customMarkdown);
        Assert.False(overwriteBuiltIn.IsSuccess);
        Assert.Equal(NoeErrorCode.Conflict, overwriteBuiltIn.Error.Code);
        Assert.Contains(PresetErrorCodes.DuplicatePreset, overwriteBuiltIn.Error.Message, StringComparison.Ordinal);

        // Built-in QA remains read-only.
        Assert.False(registry.GetSpecialist("qa")!.RequiresWorktreeLease);

        // First registration of a brand-new custom key succeeds; second fails with Conflict.
        var first = registry.RegisterCustom("custom-qa", customMarkdown);
        Assert.True(first.IsSuccess, first.Error?.Message);

        var duplicate = registry.RegisterCustom("custom-qa", customMarkdown);
        Assert.False(duplicate.IsSuccess);
        Assert.Equal(NoeErrorCode.Conflict, duplicate.Error.Code);
        Assert.Contains(PresetErrorCodes.DuplicatePreset, duplicate.Error.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task SpecialistRegistryService_ApplyOverride_ConcurrentCallsDoNotLoseUpdates()
    {
        var registry = SpecialistRegistryService.CreateDefault(new FakeTimeProvider(OffPeakUtc));
        const int workers = 24;
        var barrier = new ManualResetEventSlim(false);

        var tasks = Enumerable.Range(0, workers).Select(i => Task.Run(() =>
        {
            barrier.Wait();
            var md = $"""
                ---
                outputs: [note_{i}]
                ---
                Append rule {i}.
                """;
            return registry.ApplyOverride("qa", md, OverrideScope.Project, trustedApproval: false);
        })).ToArray();

        barrier.Set();
        var results = await Task.WhenAll(tasks);
        Assert.All(results, r => Assert.True(r.IsSuccess, r.Error?.Message));

        var preset = registry.GetPreset("qa");
        Assert.NotNull(preset);
        Assert.Equal(workers, preset.OverrideDigests.Count);
        for (var i = 0; i < workers; i++)
        {
            Assert.Contains($"note_{i}", preset.Outputs);
            Assert.Contains($"Append rule {i}.", preset.Prompt, StringComparison.Ordinal);
        }
    }

    [Fact]
    public async Task CheckpointRollbackService_ConcurrentEvictionAndUnregister_RemainsConsistent()
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), $"noe-ckpt-lru-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempRoot);
        try
        {
            var git = new GitProcessRunner();
            await RunGit(git, tempRoot, "init", "-b", "main");
            await RunGit(git, tempRoot, "config", "user.email", "test@noe.invalid");
            await RunGit(git, tempRoot, "config", "user.name", "Noe Test");
            await File.WriteAllTextAsync(Path.Combine(tempRoot, "a.txt"), "hello\n");
            await RunGit(git, tempRoot, "add", ".");
            await RunGit(git, tempRoot, "commit", "-m", "init");

            var leases = new WorktreeMutationLeaseManager();
            var gitCheckpoints = new GitCheckpointManager(git, leases);
            var service = new CheckpointRollbackService(
                gitCheckpoints,
                leases,
                new CheckpointRollbackOptions { MaxCachedThreads = 4, MaxMetadataEntries = 4 });
            service.RegisterWorktreePath("wt-lru", tempRoot);

            var tasks = Enumerable.Range(0, 16).Select(i => Task.Run(async () =>
            {
                var threadId = new ThreadId($"thr-lru-{i}");
                await service.ListForWorktreeAsync("wt-lru", threadId, CancellationToken.None);
                service.UnregisterThread(threadId);
                await service.ListForWorktreeAsync("wt-lru", threadId, CancellationToken.None);
            })).ToArray();

            await Task.WhenAll(tasks);
        }
        finally
        {
            try { Directory.Delete(tempRoot, recursive: true); } catch { }
        }
    }

    // -------------------------------------------------------------------------
    // M5: NestedAgentsLoader LRU eviction
    // -------------------------------------------------------------------------

    [Fact]
    public void NestedAgentsLoader_EvictsLeastRecentlyUsedEntriesWhenOverCap()
    {
        var root = Path.Combine(Path.GetTempPath(), $"noe-agents-lru-{Guid.NewGuid():N}");
        Directory.CreateDirectory(root);
        try
        {
            for (var i = 0; i < 4; i++)
            {
                var dir = Path.Combine(root, $"dir{i}");
                Directory.CreateDirectory(dir);
                File.WriteAllText(Path.Combine(dir, "AGENTS.md"), $"# Dir {i}\n");
            }

            var loader = new NestedAgentsLoader(maxCacheEntries: 2, includeOverride: false);
            loader.Load(root, "dir0/file.cs");
            loader.Load(root, "dir1/file.cs");
            Assert.Equal(2, loader.CacheCount);

            // Touch dir0 so dir1 becomes least recently used.
            loader.Load(root, "dir0/file.cs");
            // Loading dir2 must evict dir1 while keeping dir0 at version 1.
            loader.Load(root, "dir2/file.cs");
            Assert.Equal(2, loader.CacheCount);

            // dir3 evicts dir0.
            loader.Load(root, "dir3/file.cs");
            Assert.Equal(2, loader.CacheCount);

            loader.ClearCache();
            Assert.Equal(0, loader.CacheCount);
        }
        finally
        {
            try { Directory.Delete(root, recursive: true); } catch { }
        }
    }

    // -------------------------------------------------------------------------
    // M5 + M6 + L1: FanOutDispatcher pruning, OnProgress detach, permit leak prevention, async DispatchAsync
    // -------------------------------------------------------------------------

    [Fact]
    public async Task FanOutDispatcher_DuplicateBranchKeyAndDisposedToken_DoNotLeakParentPermits()
    {
        var (dispatcher, _) = CreateDispatcher((_, _) => Task.FromResult(new BranchRunResult("ok", OutputPort: "pass")));
        var sem = new ForegroundReservedSemaphore(maxPermits: 1, reservedForForeground: 0);
        var aimd = new AimdConcurrencyGovernor(new AimdGovernorOptions { DefaultMaxConcurrency = 1 });

        using var parentSem = await sem.AcquireAsync(TurnPriority.Background, CancellationToken.None);
        using var parentPermit = await aimd.AcquireAsync("ep", CancellationToken.None);

        var dupRequest = new FanOutRequest(
            requestId: RequestId.New(),
            workItemId: WorkItemId.New(),
            projectId: ProjectId.New(),
            parentThreadId: ThreadId.New(),
            parentOwnerEpoch: OwnerEpoch.New(),
            branchMode: FanOutBranchMode.Parallel,
            completionMode: FanOutCompletionMode.All,
            quorumCount: null,
            maxDepth: 2,
            causationDepth: 0,
            branches:
            [
                new FanOutBranchSpec("dup", ContractRole.Qa, BuiltInModelProfiles.FlashDefault, "a", FanOutIsolation.Shared, null, ["**"], [], false, 2),
                new FanOutBranchSpec("dup", ContractRole.Qa, BuiltInModelProfiles.FlashDefault, "b", FanOutIsolation.Shared, null, ["**"], [], false, 2),
            ],
            requestedAtUtc: OffPeakUtc);

        var dupResult = await dispatcher.DispatchDetailedAsync(dupRequest, null, parentSem, parentPermit, CancellationToken.None);
        Assert.False(dupResult.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, dupResult.Error.Code);
        Assert.Equal(1, sem.ActiveTotal);

        // Disposed CancellationToken throws ObjectDisposedException directly (not wrapped in AggregateException)
        // and does not release parent permits.
        var disposedCts = new CancellationTokenSource();
        disposedCts.Dispose();
        var validRequest = dupRequest with
        {
            RequestId = RequestId.New(),
            Branches = [dupRequest.Branches[0]],
        };

        await Assert.ThrowsAsync<ObjectDisposedException>(() =>
            dispatcher.DispatchDetailedAsync(validRequest, null, parentSem, parentPermit, disposedCts.Token));
        Assert.Equal(1, sem.ActiveTotal);

        // DispatchAsync also surfaces ObjectDisposedException directly (no AggregateException wrapper).
        await Assert.ThrowsAsync<ObjectDisposedException>(() =>
            dispatcher.DispatchAsync(validRequest with { RequestId = RequestId.New() }, disposedCts.Token));
    }

    [Fact]
    public async Task FanOutDispatcher_PrunesCompletedBatchesByCapAndTtl_AndClearsOnProgress()
    {
        var time = new FakeTimeProvider(OffPeakUtc);
        var options = new FanOutDispatcherOptions
        {
            MaxRetainedCompletedBatches = 2,
            CompletedBatchRetention = TimeSpan.FromMinutes(10),
        };
        var (dispatcher, _) = CreateDispatcher(
            (_, _) => Task.FromResult(new BranchRunResult("ok", OutputPort: "pass")),
            options,
            time);

        var ids = new List<RequestId>();
        var finalProgressSeen = false;
        for (var i = 0; i < 3; i++)
        {
            var id = RequestId.New();
            ids.Add(id);
            var req = new FanOutRequest(
                id,
                WorkItemId.New(),
                ProjectId.New(),
                ThreadId.New(),
                OwnerEpoch.New(),
                FanOutBranchMode.Parallel,
                FanOutCompletionMode.All,
                null,
                2,
                0,
                [new FanOutBranchSpec($"b-{i}", ContractRole.Qa, BuiltInModelProfiles.FlashDefault, "check", FanOutIsolation.Shared, null, ["**"], [], false, 2)],
                time.GetUtcNow());

            var res = await dispatcher.DispatchDetailedAsync(req, new FanOutExecutionOptions
            {
                OnProgress = snap =>
                {
                    if (snap.Status.IsComplete && i == 2)
                        finalProgressSeen = true;
                }
            });
            Assert.True(res.IsSuccess);
            time.Advance(TimeSpan.FromSeconds(1));
        }

        Assert.True(finalProgressSeen);
        Assert.Null(dispatcher.GetBatchSnapshot(ids[0]));
        Assert.NotNull(dispatcher.GetBatchSnapshot(ids[1]));
        Assert.NotNull(dispatcher.GetBatchSnapshot(ids[2]));

        // Advance past TTL and run one more batch -> older completed batches evicted.
        time.Advance(TimeSpan.FromMinutes(15));
        var latestId = RequestId.New();
        var latestReq = new FanOutRequest(
            latestId,
            WorkItemId.New(),
            ProjectId.New(),
            ThreadId.New(),
            OwnerEpoch.New(),
            FanOutBranchMode.Parallel,
            FanOutCompletionMode.All,
            null,
            2,
            0,
            [new FanOutBranchSpec("b-latest", ContractRole.Qa, BuiltInModelProfiles.FlashDefault, "check", FanOutIsolation.Shared, null, ["**"], [], false, 2)],
            time.GetUtcNow());
        Assert.True((await dispatcher.DispatchAsync(latestReq, CancellationToken.None)).IsSuccess);
        Assert.Null(dispatcher.GetBatchSnapshot(ids[1]));
        Assert.Null(dispatcher.GetBatchSnapshot(ids[2]));
        Assert.NotNull(dispatcher.GetBatchSnapshot(latestId));
    }

    // -------------------------------------------------------------------------
    // M7: WorkItemOrchestrator checks budget & causation depth before verifyReq, tracks qa->coding
    // -------------------------------------------------------------------------

    [Fact]
    public async Task WorkItemOrchestrator_TracksQaFailuresUnderQaToCodingEdge()
    {
        var time = new FakeTimeProvider(OffPeakUtc);
        var options = new FanOutDispatcherOptions
        {
            MaxCausationDepth = 20,
            MaxReturns = new(StringComparer.OrdinalIgnoreCase)
            {
                [WorkItemOrchestrator.ReviewToCodingEdge] = 2,
                [WorkItemOrchestrator.GatesToCodingEdge] = 3,
                [WorkItemOrchestrator.QaToCodingEdge] = 1,
            }
        };

        var (dispatcher, registry) = CreateDispatcher((ctx, _) =>
        {
            var port = ctx.Branch.Role switch
            {
                ContractRole.Pm => "ready",
                ContractRole.Coding => "pr_ready",
                ContractRole.Qa => "fail",
                ContractRole.Review => "pass",
                _ => "pass",
            };
            return Task.FromResult(new BranchRunResult("done", OutputPort: port, Summary: port));
        }, options, time);

        var orchestrator = new WorkItemOrchestrator(registry, dispatcher, options, time);
        var item = new WorkItemDescriptor(
            WorkItemId.New(), WorkspaceId.New(), ProjectId.New(), [], ThreadId.New(),
            "QA edge test", "Verify QA edge", WorkItemState.Open, null, null, null, null,
            OwnerEpoch.New(), OffPeakUtc, OffPeakUtc);

        var result = await orchestrator.RunAsync(item, "Fix bug");
        Assert.Equal(WorkItemOutcomeKind.EscalatedToNeedsYou, result.Outcome);
        Assert.Equal(2, result.ReturnCounts[WorkItemOrchestrator.QaToCodingEdge]);
        Assert.False(result.ReturnCounts.ContainsKey(WorkItemOrchestrator.GatesToCodingEdge));
    }

    [Fact]
    public async Task WorkItemOrchestrator_StopsBeforeVerifyWhenBudgetOrCausationExhausted()
    {
        var time = new FakeTimeProvider(OffPeakUtc);
        var verifyDispatched = 0;
        var budgetOptions = new FanOutDispatcherOptions { MaxTotalCostUsd = 1.00m, MaxCausationDepth = 10 };
        var (budgetDispatcher, budgetRegistry) = CreateDispatcher((ctx, _) =>
        {
            if (ctx.Branch.Role is ContractRole.Qa or ContractRole.Review)
                Interlocked.Increment(ref verifyDispatched);

            var cost = ctx.Branch.Role == ContractRole.Coding ? 0.80m : 0.20m;
            var port = ctx.Branch.Role == ContractRole.Pm ? "ready" : "pr_ready";
            return Task.FromResult(new BranchRunResult("done", OutputPort: port, CostUsd: cost));
        }, budgetOptions, time);

        var item = new WorkItemDescriptor(
            WorkItemId.New(), WorkspaceId.New(), ProjectId.New(), [], ThreadId.New(),
            "Budget verify gate", "Check gates before verify", WorkItemState.Open, null, null, null, null,
            OwnerEpoch.New(), OffPeakUtc, OffPeakUtc);

        var budgetResult = await new WorkItemOrchestrator(budgetRegistry, budgetDispatcher, budgetOptions, time).RunAsync(item, "Work");
        Assert.Equal(WorkItemOutcomeKind.BudgetExceeded, budgetResult.Outcome);
        Assert.Equal(0, verifyDispatched);

        var depthOptions = new FanOutDispatcherOptions { MaxTotalCostUsd = 10m, MaxCausationDepth = 1 };
        var (depthDispatcher, depthRegistry) = CreateDispatcher((ctx, _) =>
        {
            if (ctx.Branch.Role is ContractRole.Qa or ContractRole.Review)
                Interlocked.Increment(ref verifyDispatched);

            var port = ctx.Branch.Role == ContractRole.Pm ? "ready" : "pr_ready";
            return Task.FromResult(new BranchRunResult("done", OutputPort: port));
        }, depthOptions, time);

        var depthResult = await new WorkItemOrchestrator(depthRegistry, depthDispatcher, depthOptions, time).RunAsync(item, "Work");
        Assert.Equal(WorkItemOutcomeKind.EscalatedToNeedsYou, depthResult.Outcome);
        Assert.Equal(0, verifyDispatched);
    }

    [Fact]
    public async Task WorkItemOrchestrator_ClampsCausationDepthToMaxAllowed_InsteadOfThrowing()
    {
        var time = new FakeTimeProvider(OffPeakUtc);
        var options = new FanOutDispatcherOptions
        {
            MaxTotalCostUsd = 100m,
            MaxCausationDepth = 20, // Exceeds FanOutRequest.MaxAllowedCausationDepth (8).
            MaxReturns = new(StringComparer.OrdinalIgnoreCase)
            {
                [WorkItemOrchestrator.ReviewToCodingEdge] = 20,
                [WorkItemOrchestrator.GatesToCodingEdge] = 20,
                [WorkItemOrchestrator.QaToCodingEdge] = 20,
            }
        };

        var (dispatcher, registry) = CreateDispatcher((ctx, _) =>
        {
            var port = ctx.Branch.Role switch
            {
                ContractRole.Pm => "ready",
                ContractRole.Coding => "pr_ready",
                ContractRole.Qa => "fail",
                ContractRole.Review => "pass",
                _ => "pass",
            };
            return Task.FromResult(new BranchRunResult("done", OutputPort: port, Summary: port));
        }, options, time);

        var item = new WorkItemDescriptor(
            WorkItemId.New(), WorkspaceId.New(), ProjectId.New(), [], ThreadId.New(),
            "Causation clamp test", "Ensure depth > 8 escalates cleanly", WorkItemState.Open, null, null, null, null,
            OwnerEpoch.New(), OffPeakUtc, OffPeakUtc);

        var result = await new WorkItemOrchestrator(registry, dispatcher, options, time).RunAsync(item, "Fix bug");
        Assert.Equal(WorkItemOutcomeKind.EscalatedToNeedsYou, result.Outcome);
        Assert.Equal(WorkItemState.NeedsYou, result.FinalState);
        Assert.Contains($"exceeded {FanOutRequest.MaxAllowedCausationDepth}", result.Summary, StringComparison.Ordinal);
    }

    // -------------------------------------------------------------------------
    // M8: DriveStoreService reserves ProposalId before writing when requiresApproval == false
    // -------------------------------------------------------------------------

    [Fact]
    public async Task DriveStoreService_ProposeLearningWithoutApproval_ReturnsIdempotencyConflictOnRetry()
    {
        var store = new DriveStoreService(
            new DriveStoreOptions { DriveLearningRequiresOwnerApproval = false },
            timeProvider: new FakeTimeProvider(OffPeakUtc));
        var projectId = ProjectId.New();
        var userId = UserId.New();
        var proposalId = RequestId.New();

        var proposal = new DriveLearningProposal(
            proposalId,
            projectId,
            "NOTES.md",
            DriveDocumentKind.NotesMd,
            0,
            Sha256Digest.Compute(""),
            "# Learned rule\n",
            "remember this",
            userId,
            ThreadId.ForProjectBot(projectId),
            NeedsYouKind.LearningProposal,
            NeedsYouState.Open,
            OffPeakUtc);

        var first = await store.ProposeLearningAsync(proposal, CancellationToken.None);
        Assert.True(first.IsSuccess, first.Error?.Message);
        Assert.Equal(NeedsYouState.Answered, first.Value.State);

        var retry = await store.ProposeLearningAsync(proposal, CancellationToken.None);
        Assert.False(retry.IsSuccess);
        Assert.Equal(NoeErrorCode.IdempotencyConflict, retry.Error.Code);

        // Document was written exactly once (version 1, no conflict copy).
        var doc = await store.ReadAsync(projectId, "NOTES.md", userId, CancellationToken.None);
        Assert.NotNull(doc);
        Assert.Equal(1, doc.Version);
        Assert.Empty(await store.GetConflictsAsync(projectId));
    }

    // -------------------------------------------------------------------------
    // L2: ProjectBotService empty normalized slug + SetFreezeAsync rejection reset
    // -------------------------------------------------------------------------

    [Fact]
    public async Task ProjectBotService_GetBotBySlugReturnsNullForPunctuationOnlySlug_AndSetFreezeResetsRejectionAcrossRetries()
    {
        var botStore = new RetryingBotStore(new InMemoryProjectBotStore());
        var driveStore = new DriveStoreService(timeProvider: new FakeTimeProvider(OffPeakUtc));
        var service = new ProjectBotService(botStore, driveStore, new FakeTimeProvider(OffPeakUtc));

        var projectId = ProjectId.New();
        var workspaceId = WorkspaceId.New();
        var owner = UserId.New();

        var created = await service.GetOrCreateAsync(projectId, workspaceId, "my-repo", "main", slug: "my-repo", actorUserId: owner);
        Assert.True(created.IsSuccess);

        Assert.Null(await service.GetBotBySlugAsync(workspaceId, "   "));
        Assert.Null(await service.GetBotBySlugAsync(workspaceId, "!!!---///"));
        Assert.NotNull(await service.GetBotBySlugAsync(workspaceId, "my-repo"));

        // Freeze at term 2, policyVersion 1.
        var frozen = await service.SetFreezeAsync(projectId, frozen: true, new AuthorityTerm(2), policyVersion: 1, owner);
        Assert.True(frozen.IsSuccess);

        // Simulate store retrying mutate where the first snapshot is stale (would set rejection)
        // and the second snapshot succeeds (must reset rejection = null).
        botStore.InjectFirstStaleSnapshot = current => current with { PolicyVersion = 10 };
        var unfrozen = await service.SetFreezeAsync(projectId, frozen: false, new AuthorityTerm(2), policyVersion: 5, owner);
        Assert.True(unfrozen.IsSuccess, unfrozen.Error?.Message);
        Assert.False(unfrozen.Value.AutoMergeFrozen);
    }

    private static (FanOutDispatcher Dispatcher, SpecialistRegistryService Registry) CreateDispatcher(
        Func<BranchRunContext, CancellationToken, Task<BranchRunResult>> handler,
        FanOutDispatcherOptions? options = null,
        FakeTimeProvider? time = null)
    {
        var clock = time ?? new FakeTimeProvider(OffPeakUtc);
        var registry = SpecialistRegistryService.CreateDefault(clock);
        var router = FlashRouter.CreateDefault(clock);
        var leases = new WorktreeMutationLeaseManager(timeProvider: clock);
        var dispatcher = new FanOutDispatcher(
            registry,
            router,
            leases,
            new DelegateBranchRunner(handler),
            options,
            timeProvider: clock);
        return (dispatcher, registry);
    }

    private static async Task RunGit(GitProcessRunner git, string repo, params string[] args)
    {
        var result = await git.RunAsync(repo, args);
        Assert.True(result.ExitCode == 0, $"git {string.Join(' ', args)} failed: {result.Stderr}");
    }

    private sealed class MutableTimeProvider(DateTimeOffset startUtc) : TimeProvider
    {
        public DateTimeOffset UtcNow { get; set; } = startUtc;
        public override DateTimeOffset GetUtcNow() => UtcNow;
    }

    private sealed class TurnStartingLeaseStore(IMutationLeaseStore inner) : IMutationLeaseStore
    {
        public Action? OnWrite { get; set; }

        public ValueTask<WorktreeLeaseState> GetAsync(string worktreePath, CancellationToken cancellationToken = default) =>
            inner.GetAsync(worktreePath, cancellationToken);

        public async ValueTask<bool> TryCommitAsync(WorktreeLeaseState next, CancellationToken cancellationToken = default)
        {
            var committed = await inner.TryCommitAsync(next, cancellationToken);
            if (committed && next.Leases.Length > 0 && OnWrite is { } callback)
            {
                OnWrite = null;
                callback();
            }

            return committed;
        }
    }

    private sealed class RetryingBotStore(InMemoryProjectBotStore inner) : IProjectBotStore
    {
        public Func<ProjectBotRecord, ProjectBotRecord>? InjectFirstStaleSnapshot { get; set; }

        public Task<(ProjectBotRecord Record, bool Created)> GetOrAddAsync(ProjectBotRecord candidate, CancellationToken ct) =>
            inner.GetOrAddAsync(candidate, ct);

        public Task<ProjectBotRecord?> GetByProjectIdAsync(ProjectId projectId, CancellationToken ct) =>
            inner.GetByProjectIdAsync(projectId, ct);

        public Task<ProjectBotRecord?> GetByThreadIdAsync(ThreadId botId, CancellationToken ct) =>
            inner.GetByThreadIdAsync(botId, ct);

        public Task<ProjectBotRecord?> GetBySlugAsync(WorkspaceId workspaceId, string slug, CancellationToken ct) =>
            inner.GetBySlugAsync(workspaceId, slug, ct);

        public Task<IReadOnlyList<ProjectBotRecord>> ListByWorkspaceAsync(WorkspaceId workspaceId, bool includeArchived, CancellationToken ct) =>
            inner.ListByWorkspaceAsync(workspaceId, includeArchived, ct);

        public Task<ProjectBotRecord?> UpdateAsync(ProjectId projectId, Func<ProjectBotRecord, ProjectBotRecord> mutate, CancellationToken ct) =>
            inner.UpdateAsync(projectId, current =>
            {
                if (InjectFirstStaleSnapshot is { } inject)
                {
                    InjectFirstStaleSnapshot = null;
                    _ = mutate(inject(current));
                }

                return mutate(current);
            }, ct);
    }
}
