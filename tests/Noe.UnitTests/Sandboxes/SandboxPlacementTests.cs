using System.Collections.Concurrent;
using System.Data.Common;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Queues;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;
using Noe.Sandboxes.Placement;
using NSubstitute;

namespace Noe.UnitTests.Sandboxes;

public sealed class SandboxPlacementTests
{
    private static readonly DateTimeOffset FixedNow = new(2026, 12, 18, 18, 0, 0, TimeSpan.Zero);

    private static SandboxInfo CreateSandboxInfo(
        string id,
        string poolName = "default",
        SandboxPoolType runtimeType = SandboxPoolType.Default,
        SandboxShape? shape = null,
        int diskGb = SandboxDefaults.DefaultDiskGb,
        SandboxState state = SandboxState.Running,
        IReadOnlyList<TrustGroup>? trustGroups = null,
        long generation = 1,
        DateTimeOffset? lastActivityAtUtc = null,
        IReadOnlyDictionary<string, string>? metadata = null) =>
        new(
            SandboxId: new SandboxId(id),
            ExternalId: new SandboxExternalId($"ext{id.Replace("-", string.Empty, StringComparison.Ordinal).ToLowerInvariant()}"),
            PoolName: poolName,
            RuntimeType: runtimeType,
            Region: runtimeType == SandboxPoolType.Vm ? "eu" : "us",
            Shape: shape ?? (runtimeType == SandboxPoolType.Vm ? SandboxShape.Medium4x32 : SandboxShape.Small4x16),
            DiskGb: diskGb,
            State: state,
            StateVersion: 1,
            Generation: new JournalGeneration(generation),
            OwnerEpoch: new OwnerEpoch(1),
            AutoSleep: true,
            IdleTimeoutSeconds: SandboxDefaults.NativeIdleTimeoutSeconds,
            AutoWake: false,
            AutoDeleteSeconds: null,
            GuestPort: SandboxDefaults.DefaultGuestPort,
            CreatedAtUtc: FixedNow.AddHours(-2),
            UpdatedAtUtc: lastActivityAtUtc ?? FixedNow.AddMinutes(-5),
            LastActivityAtUtc: lastActivityAtUtc ?? FixedNow.AddMinutes(-5),
            MeshPeerId: new PeerId($"peer-{id}"),
            TrustGroups: trustGroups,
            Metadata: metadata);

    private static SandboxHostMetrics CreateMetrics(
        int vcpus = 4,
        int activeTurns = 0,
        int reservedTurns = 0,
        double memPct = 20.0,
        double freeDiskGiB = 30.0) =>
        new(vcpus, activeTurns, reservedTurns, memPct, freeDiskGiB, FixedNow);

    private static ReservationRequest CreateRequest(
        string projectId = "proj-1",
        string? threadId = null,
        TrustGroup trustGroup = TrustGroup.Private,
        string preferredPool = "default",
        int turnSlots = 1,
        long ramMb = 1024,
        double diskGrowthGiB = 0.5,
        decimal budgetUsd = 0.50m,
        TimeSpan? ttl = null,
        long authorityTerm = 1,
        string? repositoryId = null,
        SandboxId? preferredSandboxId = null,
        bool requiresVmRuntime = false) =>
        new(
            ProjectId: new ProjectId(projectId),
            ThreadId: new ThreadId(threadId ?? $"thr-{Guid.NewGuid():N}"),
            TrustGroup: trustGroup,
            PreferredPoolName: preferredPool,
            TurnSlots: turnSlots,
            EstimatedRamMb: ramMb,
            EstimatedDiskGrowthGiB: diskGrowthGiB,
            EstimatedBudgetUsd: budgetUsd,
            Ttl: ttl ?? TimeSpan.FromMinutes(15),
            AuthorityTerm: new AuthorityTerm(authorityTerm),
            RepositoryId: repositoryId,
            PreferredSandboxId: preferredSandboxId,
            RequiresVmRuntime: requiresVmRuntime);

    private static (SandboxPlacementService Service, InMemoryPlacementInventory Inventory, InMemoryPlacementStore Store, FakeTimeProvider Time) CreateHarness(
        SandboxPlacementOptions? options = null,
        ISandboxBudgetService? budgetService = null,
        INoeQueue? queue = null)
    {
        var time = new FakeTimeProvider(FixedNow);
        var inventory = new InMemoryPlacementInventory();
        var store = new InMemoryPlacementStore();
        var service = new SandboxPlacementService(
            options ?? new SandboxPlacementOptions(),
            inventory,
            store,
            budgetService,
            queue,
            time);
        return (service, inventory, store, time);
    }

    [Fact]
    public async Task TrustGroupIsolation_PublicRequestNeverCoLocatedOnPrivateOrSensitiveSandbox_ScalesUpPublicPool()
    {
        var (service, inventory, _, _) = CreateHarness();

        inventory.UpsertSandbox(new SandboxPlacementCandidate(
            CreateSandboxInfo("sbx-priv", poolName: "default", trustGroups: [TrustGroup.Private, TrustGroup.Sensitive]),
            CreateMetrics(),
            SupportsUnixUidIsolation: false,
            HostedProjects: [new HostedProjectOccupancy(new ProjectId("proj-secret"), TrustGroup.Sensitive)]));

        var publicReq = CreateRequest(
            projectId: "proj-oss-pr",
            trustGroup: TrustGroup.Public,
            preferredPool: "default");

        var result = await service.PlaceAndReserveAsync(publicReq, CancellationToken.None);

        Assert.True(result.IsSuccess);
        Assert.True(result.Value.IsPlaced);
        Assert.Equal(PlacementCandidateKind.NewSandbox, result.Value.CandidateKind);
        Assert.Null(result.Value.SandboxId);
        Assert.True(result.Value.RequiresProvisioning);
        Assert.False(result.Value.RequiresWake);
        Assert.Equal("public", result.Value.PoolName);
        Assert.NotNull(result.Value.Reservation);
        Assert.Equal(TrustGroup.Public, result.Value.Reservation!.TrustGroup);
    }

    [Fact]
    public async Task TrustGroupIsolation_PrivateRequestNeverCoLocatedOnSandboxWithActivePublicReservation()
    {
        var (service, inventory, _, _) = CreateHarness();

        // Sandbox without explicit pool trust-group restriction, no UID isolation
        inventory.UpsertSandbox(new SandboxPlacementCandidate(
            CreateSandboxInfo("sbx-open", poolName: "custom-unscoped", trustGroups: null),
            CreateMetrics(),
            SupportsUnixUidIsolation: false));

        var pubResult = await service.PlaceAndReserveAsync(
            CreateRequest(projectId: "proj-pub", trustGroup: TrustGroup.Public, preferredPool: "public"),
            CancellationToken.None);
        Assert.True(pubResult.IsSuccess);
        Assert.Equal(new SandboxId("sbx-open"), pubResult.Value.SandboxId);

        // Private request must NOT co-locate onto sbx-open while public reservation is active
        var privResult = await service.PlaceAndReserveAsync(
            CreateRequest(projectId: "proj-priv", trustGroup: TrustGroup.Private, preferredPool: "default"),
            CancellationToken.None);

        Assert.True(privResult.IsSuccess);
        Assert.True(privResult.Value.IsPlaced);
        Assert.NotEqual(new SandboxId("sbx-open"), privResult.Value.SandboxId);
        Assert.True(privResult.Value.RequiresProvisioning);
        Assert.Equal("default", privResult.Value.PoolName);
    }

    [Fact]
    public async Task TrustGroupIsolation_GuestWithUnixUidIsolationAllowsCoLocationWhenPoolPermitsBoth()
    {
        var options = new SandboxPlacementOptions
        {
            Pools =
            [
                new SandboxPoolConfig(
                    Name: "uid-isolated",
                    RuntimeType: SandboxPoolType.Default,
                    Region: "us",
                    Shape: SandboxShape.Small4x16,
                    DiskGb: 40,
                    TrustGroups: [TrustGroup.Private, TrustGroup.Public],
                    SupportsUnixUidIsolation: true)
            ]
        };

        var (service, inventory, _, _) = CreateHarness(options);

        inventory.UpsertSandbox(new SandboxPlacementCandidate(
            CreateSandboxInfo("sbx-uid", poolName: "uid-isolated", trustGroups: [TrustGroup.Private, TrustGroup.Public]),
            CreateMetrics(),
            SupportsUnixUidIsolation: true,
            HostedProjects: [new HostedProjectOccupancy(new ProjectId("proj-priv"), TrustGroup.Private)]));

        var pubResult = await service.PlaceAndReserveAsync(
            CreateRequest(projectId: "proj-pub", trustGroup: TrustGroup.Public, preferredPool: "uid-isolated"),
            CancellationToken.None);

        Assert.True(pubResult.IsSuccess);
        Assert.True(pubResult.Value.IsPlaced);
        Assert.Equal(new SandboxId("sbx-uid"), pubResult.Value.SandboxId);
        Assert.False(pubResult.Value.RequiresProvisioning);
    }

    [Fact]
    public async Task Scoring_WarmProjectAffinityBeatsEmptyRunningSandbox()
    {
        var (service, inventory, _, _) = CreateHarness();

        inventory.UpsertSandbox(new SandboxPlacementCandidate(
            CreateSandboxInfo("sbx-empty"),
            CreateMetrics(vcpus: 4, activeTurns: 0, memPct: 10.0, freeDiskGiB: 35.0)));

        inventory.UpsertSandbox(new SandboxPlacementCandidate(
            CreateSandboxInfo("sbx-warm"),
            CreateMetrics(vcpus: 4, activeTurns: 3, memPct: 45.0, freeDiskGiB: 20.0),
            WarmProjectIds: [new ProjectId("proj-alpha")]));

        var result = await service.PlaceAndReserveAsync(
            CreateRequest(projectId: "proj-alpha"),
            CancellationToken.None);

        Assert.True(result.IsSuccess);
        Assert.True(result.Value.IsPlaced);
        Assert.Equal(PlacementCandidateKind.AwakeSandboxWithRepoAffinity, result.Value.CandidateKind);
        Assert.Equal(new SandboxId("sbx-warm"), result.Value.SandboxId);
        Assert.False(result.Value.RequiresWake);
        Assert.False(result.Value.RequiresProvisioning);
    }

    [Fact]
    public async Task Scoring_BestFitBinPackingPacksTighterSandboxFirst()
    {
        var (service, inventory, _, _) = CreateHarness();

        // Both have 8 max turn slots (4 vCPU * 2); sbx-sparse has 0 active, sbx-tighter has 5 active
        inventory.UpsertSandbox(new SandboxPlacementCandidate(
            CreateSandboxInfo("sbx-a-sparse"),
            CreateMetrics(vcpus: 4, activeTurns: 0, memPct: 15.0, freeDiskGiB: 32.0)));

        inventory.UpsertSandbox(new SandboxPlacementCandidate(
            CreateSandboxInfo("sbx-b-tighter"),
            CreateMetrics(vcpus: 4, activeTurns: 5, memPct: 50.0, freeDiskGiB: 22.0)));

        var result = await service.PlaceAndReserveAsync(
            CreateRequest(projectId: "proj-new"),
            CancellationToken.None);

        Assert.True(result.IsSuccess);
        Assert.True(result.Value.IsPlaced);
        Assert.Equal(PlacementCandidateKind.AwakeSandboxWithRoom, result.Value.CandidateKind);
        Assert.Equal(new SandboxId("sbx-b-tighter"), result.Value.SandboxId);
    }

    [Fact]
    public async Task Scoring_AwakeByoHostTakesPriorityOverManagedSandboxes()
    {
        var (service, inventory, _, _) = CreateHarness();

        inventory.UpsertByoHost(new ByoHostCandidate(
            HostPeerId: new PeerId("peer-homelab"),
            Name: "homelab",
            Shape: SandboxShape.Large8x64,
            DiskGb: 200,
            Metrics: CreateMetrics(vcpus: 8, activeTurns: 1, memPct: 25.0, freeDiskGiB: 120.0),
            IsAwake: true,
            TrustGroups: [TrustGroup.Private, TrustGroup.Sensitive]));

        inventory.UpsertSandbox(new SandboxPlacementCandidate(
            CreateSandboxInfo("sbx-warm"),
            CreateMetrics(),
            WarmProjectIds: [new ProjectId("proj-1")]));

        var result = await service.PlaceAndReserveAsync(
            CreateRequest(projectId: "proj-1"),
            CancellationToken.None);

        Assert.True(result.IsSuccess);
        Assert.Equal(PlacementCandidateKind.AwakeByoHost, result.Value.CandidateKind);
        Assert.Null(result.Value.SandboxId);
        Assert.Equal(new PeerId("peer-homelab"), result.Value.HostPeerId);
        Assert.False(result.Value.RequiresWake);
        Assert.False(result.Value.RequiresProvisioning);
    }

    [Fact]
    public async Task Scoring_SleepingSandboxSelectedWithRequiresWakeBeforeScaleUp_PreferringWarmAffinity()
    {
        var (service, inventory, _, _) = CreateHarness();

        inventory.UpsertSandbox(new SandboxPlacementCandidate(
            CreateSandboxInfo("sbx-sleep-cold", state: SandboxState.Sleeping, lastActivityAtUtc: FixedNow.AddMinutes(-2)),
            CreateMetrics(),
            ReadinessStage: GuestReadinessStage.Unknown));

        inventory.UpsertSandbox(new SandboxPlacementCandidate(
            CreateSandboxInfo("sbx-sleep-warm", state: SandboxState.Sleeping, lastActivityAtUtc: FixedNow.AddMinutes(-30)),
            CreateMetrics(),
            ReadinessStage: GuestReadinessStage.Unknown,
            WarmRepositoryIds: ["github.com/org/noe"]));

        var result = await service.PlaceAndReserveAsync(
            CreateRequest(projectId: "proj-noe", repositoryId: "github.com/org/noe"),
            CancellationToken.None);

        Assert.True(result.IsSuccess);
        Assert.True(result.Value.IsPlaced);
        Assert.Equal(PlacementCandidateKind.SleepingSandbox, result.Value.CandidateKind);
        Assert.Equal(new SandboxId("sbx-sleep-warm"), result.Value.SandboxId);
        Assert.True(result.Value.RequiresWake);
        Assert.False(result.Value.RequiresProvisioning);
        Assert.NotNull(result.Value.Reservation);
    }

    [Fact]
    public async Task RuntimeEnforcement_RequiresVmNeverLandsOnDefaultPool_TargetsVmPoolWithin100Gb()
    {
        var (service, inventory, _, _) = CreateHarness();

        // Only a default gVisor sandbox is running
        inventory.UpsertSandbox(new SandboxPlacementCandidate(
            CreateSandboxInfo("sbx-gvisor", poolName: "default", runtimeType: SandboxPoolType.Default),
            CreateMetrics(),
            WarmProjectIds: [new ProjectId("proj-playwright")]));

        var vmRequest = CreateRequest(
            projectId: "proj-playwright",
            preferredPool: "default",
            requiresVmRuntime: true);

        var result = await service.PlaceAndReserveAsync(vmRequest, CancellationToken.None);

        Assert.True(result.IsSuccess);
        Assert.True(result.Value.IsPlaced);
        Assert.Equal(PlacementCandidateKind.NewSandbox, result.Value.CandidateKind);
        Assert.Null(result.Value.SandboxId);
        Assert.True(result.Value.RequiresProvisioning);
        Assert.Equal("vm", result.Value.PoolName);

        // Verify the configured vm pool respects the <= 100 GB platform invariant
        var vmPool = SandboxPlacementOptions.CreateDefaultPools().Single(p => p.Name == "vm");
        Assert.Equal(SandboxPoolType.Vm, vmPool.RuntimeType);
        Assert.True(vmPool.DiskGb <= SandboxDefaults.VmMaxDiskGb);
        Assert.Equal(80, vmPool.DiskGb);
    }

    [Fact]
    public async Task Concurrency_TwentyParallelReservationsOnFourSlotSandbox_ExactlyFourBindAndSixteenSpill()
    {
        var (service, inventory, _, _) = CreateHarness();

        // 2 vCPU * 2 turns/vCPU = 4 turn slots max
        inventory.UpsertSandbox(new SandboxPlacementCandidate(
            CreateSandboxInfo("sbx-4slot", shape: new SandboxShape(2, 16, "2x16"), diskGb: 40),
            CreateMetrics(vcpus: 2, activeTurns: 0, memPct: 10.0, freeDiskGiB: 32.0)));

        var barrier = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var tasks = Enumerable.Range(0, 20)
            .Select(async i =>
            {
                await barrier.Task;
                var req = CreateRequest(
                    projectId: "proj-fanout",
                    threadId: $"thr-fanout-{i:D2}",
                    turnSlots: 1,
                    ramMb: 512,
                    diskGrowthGiB: 0.25);
                return await service.PlaceAndReserveAsync(req, CancellationToken.None);
            })
            .ToArray();

        barrier.SetResult();
        var results = await Task.WhenAll(tasks);

        Assert.All(results, r => Assert.True(r.IsSuccess && r.Value.IsPlaced));

        var boundToSandbox = results.Where(r => r.Value.SandboxId == new SandboxId("sbx-4slot")).ToArray();
        var spilled = results.Where(r => r.Value.SandboxId != new SandboxId("sbx-4slot")).ToArray();

        Assert.Equal(4, boundToSandbox.Length);
        Assert.Equal(16, spilled.Length);
        Assert.All(spilled, r =>
        {
            Assert.Equal(PlacementCandidateKind.NewSandbox, r.Value.CandidateKind);
            Assert.True(r.Value.RequiresProvisioning);
            Assert.Equal("default", r.Value.PoolName);
        });

        var activeOnSandbox = await service.ListActiveReservationsAsync(new SandboxId("sbx-4slot"), CancellationToken.None);
        Assert.Equal(4, activeOnSandbox.Count);
        Assert.Equal(4, activeOnSandbox.Sum(r => r.TurnSlots));
    }

    [Fact]
    public async Task IdempotencyAndLifecycle_RepeatDoesNotDoubleConsume_ReleaseAndTtlExpiryRestoreSlots()
    {
        var (service, inventory, _, time) = CreateHarness();

        // 1-slot sandbox so any double-consumption immediately causes spillover
        inventory.UpsertSandbox(new SandboxPlacementCandidate(
            CreateSandboxInfo("sbx-1slot", shape: new SandboxShape(1, 16, "1x16")),
            CreateMetrics(vcpus: 1, activeTurns: 0, memPct: 10.0, freeDiskGiB: 30.0),
            MaxTurnSlotsOverride: 1));

        var req1 = CreateRequest(projectId: "proj-1", threadId: "thr-1", ttl: TimeSpan.FromMinutes(10));

        var first = await service.PlaceAndReserveAsync(req1, "idem-key-1", CancellationToken.None);
        var repeat = await service.PlaceAndReserveAsync(req1, "idem-key-1", CancellationToken.None);

        Assert.True(first.IsSuccess);
        Assert.True(repeat.IsSuccess);
        Assert.Equal(new SandboxId("sbx-1slot"), first.Value.SandboxId);
        Assert.Equal(first.Value.Reservation!.ReservationId, repeat.Value.Reservation!.ReservationId);

        // Conflicting parameters under the same explicit idempotency key fail with IdempotencyConflict
        var conflicting = await service.PlaceAndReserveAsync(
            req1 with { TurnSlots = 2 },
            "idem-key-1",
            CancellationToken.None);
        Assert.False(conflicting.IsSuccess);
        Assert.Equal(NoeErrorCode.IdempotencyConflict, conflicting.Error.Code);

        var activeBeforeRelease = await service.ListActiveReservationsAsync(new SandboxId("sbx-1slot"), CancellationToken.None);
        Assert.Single(activeBeforeRelease);

        // Release restores slot immediately
        bool released = await service.ReleaseReservationAsync(first.Value.Reservation.ReservationId, CancellationToken.None);
        Assert.True(released);
        Assert.False(await service.ReleaseReservationAsync(first.Value.Reservation.ReservationId, CancellationToken.None));

        var req2 = CreateRequest(projectId: "proj-1", threadId: "thr-2", ttl: TimeSpan.FromMinutes(10));
        var afterRelease = await service.PlaceAndReserveAsync(req2, CancellationToken.None);
        Assert.True(afterRelease.IsSuccess);
        Assert.Equal(new SandboxId("sbx-1slot"), afterRelease.Value.SandboxId);

        // Extend keeps reservation alive past original 10-minute TTL
        bool extended = await service.ExtendReservationAsync(
            afterRelease.Value.Reservation!.ReservationId,
            TimeSpan.FromMinutes(5),
            CancellationToken.None);
        Assert.True(extended);

        time.Advance(TimeSpan.FromMinutes(12));
        Assert.Single(await service.ListActiveReservationsAsync(new SandboxId("sbx-1slot"), CancellationToken.None));

        // Advancing past extended 15-minute expiry automatically reclaims the reservation and restores the slot
        time.Advance(TimeSpan.FromMinutes(4));
        Assert.Empty(await service.ListActiveReservationsAsync(new SandboxId("sbx-1slot"), CancellationToken.None));

        var req3 = CreateRequest(projectId: "proj-1", threadId: "thr-3", ttl: TimeSpan.FromMinutes(10));
        var afterExpiry = await service.PlaceAndReserveAsync(req3, CancellationToken.None);
        Assert.True(afterExpiry.IsSuccess);
        Assert.Equal(new SandboxId("sbx-1slot"), afterExpiry.Value.SandboxId);
    }

    [Fact]
    public async Task StateGuards_DrainingEvacuatingDeletingQuarantinedAndUnreadySandboxesAreSkipped()
    {
        var (service, inventory, _, _) = CreateHarness();

        inventory.UpsertSandbox(new SandboxPlacementCandidate(
            CreateSandboxInfo("sbx-draining", state: SandboxState.Draining),
            CreateMetrics()));

        inventory.UpsertSandbox(new SandboxPlacementCandidate(
            CreateSandboxInfo("sbx-deleting", state: SandboxState.Deleting),
            CreateMetrics()));

        inventory.UpsertSandbox(new SandboxPlacementCandidate(
            CreateSandboxInfo("sbx-evacuating", state: SandboxState.Running),
            CreateMetrics(),
            IsEvacuating: true));

        inventory.UpsertSandbox(new SandboxPlacementCandidate(
            CreateSandboxInfo("sbx-quarantined", state: SandboxState.Running),
            CreateMetrics(),
            IsQuarantined: true));

        inventory.UpsertSandbox(new SandboxPlacementCandidate(
            CreateSandboxInfo("sbx-not-ready", state: SandboxState.Running),
            CreateMetrics(),
            ReadinessStage: GuestReadinessStage.StateSynchronized));

        var result = await service.PlaceAndReserveAsync(CreateRequest(), CancellationToken.None);

        Assert.True(result.IsSuccess);
        Assert.True(result.Value.IsPlaced);
        Assert.Equal(PlacementCandidateKind.NewSandbox, result.Value.CandidateKind);
        Assert.Null(result.Value.SandboxId);
        Assert.True(result.Value.RequiresProvisioning);
    }

    [Fact]
    public async Task HeadroomGuard_ActiveReservationsCountTowardMemoryAndDiskLimits()
    {
        var (service, inventory, _, _) = CreateHarness();

        // 4x16 sandbox (16384 MB RAM) starting at 65% RAM used; 80% cap leaves 15% = 2457.6 MB headroom
        inventory.UpsertSandbox(new SandboxPlacementCandidate(
            CreateSandboxInfo("sbx-mem-tight", shape: SandboxShape.Small4x16, diskGb: 40),
            CreateMetrics(vcpus: 4, activeTurns: 0, memPct: 65.0, freeDiskGiB: 20.0)));

        // First request reserves 2048 MB (12.5% -> 77.5% < 80%): fits!
        var first = await service.PlaceAndReserveAsync(
            CreateRequest(threadId: "thr-ram-1", ramMb: 2048, diskGrowthGiB: 0.5),
            CancellationToken.None);
        Assert.True(first.IsSuccess);
        Assert.Equal(new SandboxId("sbx-mem-tight"), first.Value.SandboxId);

        // Second request reserves 1024 MB (6.25% -> 83.75% >= 80%): must spill even though 7 turn slots remain!
        var second = await service.PlaceAndReserveAsync(
            CreateRequest(threadId: "thr-ram-2", ramMb: 1024, diskGrowthGiB: 0.5),
            CancellationToken.None);
        Assert.True(second.IsSuccess);
        Assert.Equal(PlacementCandidateKind.NewSandbox, second.Value.CandidateKind);
        Assert.True(second.Value.RequiresProvisioning);
    }

    [Fact]
    public async Task BudgetGuard_DispatchCapHitOnScaleUpReturnsBudgetExceededDenial()
    {
        var budgetService = Substitute.For<ISandboxBudgetService>();
        var policy = new SandboxBudgetPolicy(MonthlyBudgetUsd: 60m, SoftCapPercent: 80, DispatchCapPercent: 100);
        var exhaustedSnapshot = new SandboxBudgetSnapshot(
            PeriodStartUtc: FixedNow.AddDays(-15),
            PeriodEndUtc: FixedNow.AddDays(15),
            Policy: policy,
            AccruedComputeUsd: 55m,
            AccruedDiskUsd: 3m,
            AccruedSnapshotUsd: 1m,
            AccruedTokenUsd: 1m,
            ActiveReservedUsd: 0m,
            CommittedMonthlyFloorUsd: 4m,
            CapturedAtUtc: FixedNow);

        budgetService.GetSnapshotAsync(Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(exhaustedSnapshot));

        var (service, _, _, _) = CreateHarness(budgetService: budgetService);

        var result = await service.PlaceAndReserveAsync(
            CreateRequest(budgetUsd: 2.00m),
            CancellationToken.None);

        Assert.True(result.IsSuccess);
        Assert.False(result.Value.IsPlaced);
        Assert.False(result.Value.RequiresProvisioning);
        Assert.Null(result.Value.Reservation);
        Assert.Equal(NoeErrorCode.BudgetExceeded, result.Value.DenialCode);
        Assert.Equal("default", result.Value.PoolName);
    }

    [Fact]
    public async Task BudgetGuard_ReserveAsyncDenialBlocksScaleUpAndReleaseCleansUpBudgetLease()
    {
        var budgetService = Substitute.For<ISandboxBudgetService>();
        var policy = new SandboxBudgetPolicy(MonthlyBudgetUsd: 60m);
        var healthySnapshot = new SandboxBudgetSnapshot(
            FixedNow.AddDays(-1),
            FixedNow.AddDays(29),
            policy,
            AccruedComputeUsd: 10m,
            AccruedDiskUsd: 3m,
            AccruedSnapshotUsd: 0m,
            AccruedTokenUsd: 0m,
            ActiveReservedUsd: 0m,
            CommittedMonthlyFloorUsd: 3m,
            CapturedAtUtc: FixedNow);

        budgetService.GetSnapshotAsync(Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(healthySnapshot));

        var linkedBudgetLease = LeaseId.New();
        budgetService.ReserveAsync(Arg.Any<BudgetReservationRequest>(), Arg.Any<CancellationToken>())
            .Returns(
                callInfo => ValueTask.FromResult(NoeResult<BudgetReservation>.Success(new BudgetReservation(
                    linkedBudgetLease,
                    callInfo.Arg<BudgetReservationRequest>().ProjectId,
                    callInfo.Arg<BudgetReservationRequest>().ThreadId,
                    callInfo.Arg<BudgetReservationRequest>().SandboxId,
                    callInfo.Arg<BudgetReservationRequest>().ReservedUsd,
                    callInfo.Arg<BudgetReservationRequest>().AuthorityTerm,
                    FixedNow,
                    FixedNow.AddMinutes(15),
                    callInfo.Arg<BudgetReservationRequest>().Purpose))),
                _ => ValueTask.FromResult(NoeResult<BudgetReservation>.Failure(
                    NoeErrorCode.BudgetExceeded,
                    "Hard monthly budget cap exceeded.")));

        budgetService.ReleaseReservationAsync(linkedBudgetLease, Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(true));

        var (service, _, _, _) = CreateHarness(budgetService: budgetService);

        // First call succeeds and links budget lease
        var ok = await service.PlaceAndReserveAsync(CreateRequest(threadId: "thr-b1", budgetUsd: 1.50m), CancellationToken.None);
        Assert.True(ok.IsSuccess);
        Assert.True(ok.Value.IsPlaced);
        Assert.True(ok.Value.RequiresProvisioning);

        // Second call gets denied by budget service ReserveAsync
        var denied = await service.PlaceAndReserveAsync(CreateRequest(threadId: "thr-b2", budgetUsd: 1.50m), CancellationToken.None);
        Assert.True(denied.IsSuccess);
        Assert.False(denied.Value.IsPlaced);
        Assert.Equal(NoeErrorCode.BudgetExceeded, denied.Value.DenialCode);

        // Releasing placement reservation also releases the linked budget reservation
        bool released = await service.ReleaseReservationAsync(ok.Value.Reservation!.ReservationId, CancellationToken.None);
        Assert.True(released);
        await budgetService.Received(1).ReleaseReservationAsync(linkedBudgetLease, Arg.Any<CancellationToken>());
    }

    [Fact]
    public async Task PreWake_DeduplicatesConcurrentTriggersIntoSingleSandboxLifecycleQueueEnqueue()
    {
        var enqueued = new ConcurrentBag<(QueueName Queue, EnqueueRequest Request)>();
        var queue = Substitute.For<INoeQueue>();
        queue.EnqueueAsync(Arg.Any<QueueName>(), Arg.Any<EnqueueRequest>(), Arg.Any<CancellationToken>())
            .Returns(callInfo => new ValueTask<EnqueueResult>(Task.Run(async () =>
            {
                await Task.Delay(15);
                var qName = callInfo.Arg<QueueName>();
                var req = callInfo.Arg<EnqueueRequest>();
                enqueued.Add((qName, req));
                return new EnqueueResult(
                    ItemId: 1,
                    Seq: 1,
                    Queue: qName,
                    Lane: req.Lane,
                    PayloadDigest: new Sha256Digest(new string('a', 64)),
                    Status: EnqueueStatus.Enqueued);
            })));

        var (service, inventory, _, _) = CreateHarness(queue: queue);

        inventory.UpsertSandbox(new SandboxPlacementCandidate(
            CreateSandboxInfo("sbx-asleep", state: SandboxState.Sleeping, generation: 7),
            CreateMetrics(),
            ReadinessStage: GuestReadinessStage.Unknown));

        var triggers = new[]
        {
            PreWakeTrigger.ComposerFocusWithDraft,
            PreWakeTrigger.AttachmentProcessing,
            PreWakeTrigger.Run,
            PreWakeTrigger.Steer,
            PreWakeTrigger.Terminal,
            PreWakeTrigger.Preview,
            PreWakeTrigger.TakeOver,
            PreWakeTrigger.ComposerFocusWithDraft,
            PreWakeTrigger.Run,
            PreWakeTrigger.Steer
        };

        var barrier = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var tasks = triggers.Select(async trigger =>
        {
            await barrier.Task;
            return await service.RequestPreWakeAsync(
                new PreWakeRequest(
                    new SandboxId("sbx-asleep"),
                    new ProjectId("proj-1"),
                    new ThreadId("thr-1"),
                    trigger,
                    FixedNow),
                CancellationToken.None);
        }).ToArray();

        barrier.SetResult();
        var results = await Task.WhenAll(tasks);

        Assert.All(results, r =>
        {
            Assert.True(r.IsSuccess);
            Assert.NotNull(r.Value);
            Assert.Equal(SandboxState.Waking, r.Value!.CurrentState);
        });

        Assert.Single(enqueued);
        var item = enqueued.Single();
        Assert.Equal(new QueueName("sandbox_lifecycle"), item.Queue);
        Assert.Equal("prewake:sbx-asleep:7", item.Request.IdempotencyKey);
        Assert.Equal("sandbox:sbx-asleep", item.Request.OrderingKey);
        Assert.Equal(QueueLane.Control, item.Request.Lane);

        using var doc = JsonDocument.Parse(item.Request.PayloadJson);
        Assert.Equal("wake", doc.RootElement.GetProperty("action").GetString());
        Assert.Equal("sbx-asleep", doc.RootElement.GetProperty("sandboxId").GetString());
        Assert.Equal(7, doc.RootElement.GetProperty("generation").GetInt64());

        // Subsequent trigger after a new sleep generation enqueues a fresh wake item
        inventory.UpsertSandbox(new SandboxPlacementCandidate(
            CreateSandboxInfo("sbx-asleep", state: SandboxState.Sleeping, generation: 8),
            CreateMetrics(),
            ReadinessStage: GuestReadinessStage.Unknown));

        var nextGenResult = await service.RequestPreWakeAsync(
            new PreWakeRequest(
                new SandboxId("sbx-asleep"),
                new ProjectId("proj-1"),
                new ThreadId("thr-2"),
                PreWakeTrigger.Run,
                FixedNow.AddMinutes(30)),
            CancellationToken.None);

        Assert.True(nextGenResult.IsSuccess);
        Assert.Equal(2, enqueued.Count);
        Assert.Contains(enqueued, e => e.Request.IdempotencyKey == "prewake:sbx-asleep:8");
    }

    [Fact]
    public async Task PreWake_AlreadyRunningReturnsNullWithoutEnqueue_DrainingReturnsConflict()
    {
        var queue = Substitute.For<INoeQueue>();
        var (service, inventory, _, _) = CreateHarness(queue: queue);

        inventory.UpsertSandbox(new SandboxPlacementCandidate(
            CreateSandboxInfo("sbx-running", state: SandboxState.Running),
            CreateMetrics()));

        inventory.UpsertSandbox(new SandboxPlacementCandidate(
            CreateSandboxInfo("sbx-draining", state: SandboxState.Draining),
            CreateMetrics()));

        var runningResult = await service.RequestPreWakeAsync(
            new PreWakeRequest(new SandboxId("sbx-running"), new ProjectId("proj-1"), null, PreWakeTrigger.Run, FixedNow),
            CancellationToken.None);
        Assert.True(runningResult.IsSuccess);
        Assert.Null(runningResult.Value);

        var drainingResult = await service.RequestPreWakeAsync(
            new PreWakeRequest(new SandboxId("sbx-draining"), new ProjectId("proj-1"), null, PreWakeTrigger.Run, FixedNow),
            CancellationToken.None);
        Assert.False(drainingResult.IsSuccess);
        Assert.Equal(NoeErrorCode.Conflict, drainingResult.Error.Code);

        await queue.DidNotReceiveWithAnyArgs().EnqueueAsync(default, default!, default);
    }

    [Fact]
    public async Task DependencyInjection_AddNoeSandboxPlacementWiresServiceAndDefaults()
    {
        var services = new ServiceCollection();
        services.AddNoeSandboxPlacement(opts =>
        {
            opts.ScaleUpCooldown = TimeSpan.FromSeconds(30);
        });

        await using var provider = services.BuildServiceProvider();
        var placement = provider.GetRequiredService<ISandboxPlacementService>();
        var concrete = provider.GetRequiredService<SandboxPlacementService>();

        Assert.Same(concrete, placement);

        var decision = await placement.PlaceAndReserveAsync(CreateRequest(), CancellationToken.None);
        Assert.True(decision.IsSuccess);
        Assert.True(decision.Value.IsPlaced);
        Assert.True(decision.Value.RequiresProvisioning);
        Assert.Equal("default", decision.Value.PoolName);

        // Cooldown blocks immediate second scale-up in the same pool
        var throttled = await placement.PlaceAndReserveAsync(CreateRequest(), CancellationToken.None);
        Assert.True(throttled.IsSuccess);
        Assert.False(throttled.Value.IsPlaced);
        Assert.Equal(NoeErrorCode.RateLimited, throttled.Value.DenialCode);
    }

    [Fact]
    public async Task SqlitePersistenceHook_PersistsCommitExtendReleaseAndExpiryToPlacementReservationsTable()
    {
        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync();

        await using (var ddl = connection.CreateCommand())
        {
            ddl.CommandText =
                """
                CREATE TABLE placement_reservations (
                    reservation_id TEXT PRIMARY KEY,
                    sandbox_id TEXT NULL,
                    host_peer_id TEXT NULL,
                    project_id TEXT NOT NULL,
                    thread_id TEXT NOT NULL,
                    trust_group TEXT NOT NULL,
                    turn_slots INTEGER NOT NULL,
                    estimated_ram_mb INTEGER NOT NULL,
                    estimated_disk_growth_gib REAL NOT NULL,
                    reserved_budget_usd NUMERIC NOT NULL,
                    state TEXT NOT NULL,
                    authority_term INTEGER NOT NULL,
                    owner_epoch INTEGER NOT NULL,
                    created_at_ms INTEGER NOT NULL,
                    expires_at_ms INTEGER NOT NULL,
                    released_at_ms INTEGER NULL
                );
                """;
            await ddl.ExecuteNonQueryAsync();
        }

        var writer = new InMemoryConnectionSqliteWriteExecutor(connection);
        var hook = new SqlitePlacementReservationPersistenceHook(writer);
        var time = new FakeTimeProvider(FixedNow);
        var inventory = new InMemoryPlacementInventory();
        inventory.UpsertSandbox(new SandboxPlacementCandidate(CreateSandboxInfo("sbx-sql"), CreateMetrics()));

        using var store = new InMemoryPlacementStore(hook);
        var service = new SandboxPlacementService(new SandboxPlacementOptions(), inventory, store, timeProvider: time);

        var r1 = await service.PlaceAndReserveAsync(CreateRequest(threadId: "thr-sql-1", ttl: TimeSpan.FromMinutes(10)), CancellationToken.None);
        Assert.True(r1.IsSuccess);
        var id1 = r1.Value.Reservation!.ReservationId;
        Assert.Equal("active", await QueryReservationStateAsync(connection, id1));

        Assert.True(await service.ExtendReservationAsync(id1, TimeSpan.FromMinutes(5), CancellationToken.None));
        Assert.True(await service.ReleaseReservationAsync(id1, CancellationToken.None));
        Assert.Equal("released", await QueryReservationStateAsync(connection, id1));

        var r2 = await service.PlaceAndReserveAsync(CreateRequest(threadId: "thr-sql-2", ttl: TimeSpan.FromMinutes(5)), CancellationToken.None);
        Assert.True(r2.IsSuccess);
        var id2 = r2.Value.Reservation!.ReservationId;
        Assert.Equal("active", await QueryReservationStateAsync(connection, id2));

        time.Advance(TimeSpan.FromMinutes(6));
        Assert.Equal(1, await service.ReclaimExpiredReservationsAsync(CancellationToken.None));
        Assert.Equal("expired", await QueryReservationStateAsync(connection, id2));
    }

    private static async Task<string?> QueryReservationStateAsync(SqliteConnection connection, LeaseId reservationId)
    {
        await using var cmd = connection.CreateCommand();
        cmd.CommandText = "SELECT state FROM placement_reservations WHERE reservation_id = $id;";
        cmd.Parameters.AddWithValue("$id", reservationId.Value);
        return (string?)await cmd.ExecuteScalarAsync();
    }

    private sealed class InMemoryConnectionSqliteWriteExecutor(SqliteConnection connection) : ISqliteWriteExecutor
    {
        public async ValueTask<T> ExecuteAsync<T>(Func<IWriteUnit, CancellationToken, ValueTask<T>> operation, CancellationToken ct = default)
        {
            await using var tx = await connection.BeginTransactionAsync(ct);
            var unit = new SimpleWriteUnit(connection, tx);
            var result = await operation(unit, ct);
            await tx.CommitAsync(ct);
            return result;
        }
    }

    private sealed class SimpleWriteUnit(DbConnection connection, DbTransaction transaction) : IWriteUnit
    {
        public DbConnection Connection { get; } = connection;
        public DbTransaction Transaction { get; } = transaction;
        public long PostCommitCommitSeq { get; set; }
        public void RegisterPostCommitTopic(TopicKey topic) { }
    }
}
