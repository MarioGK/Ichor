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
using Noe.Data;
using Noe.Data.Writers;
using Noe.Primitives;
using Noe.Sandboxes.Budget;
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

    [Fact]
    public async Task SqlitePlacementStore_RecoversActiveReservationsAcrossRestartOnNoeDbInitializerDatabase()
    {
        string tempDir = Path.Combine(Path.GetTempPath(), $"noe-placement-h13-{Guid.NewGuid():N}");
        string dbPath = Path.Combine(tempDir, "noe.db");
        string backupDir = Path.Combine(tempDir, "backups");
        Directory.CreateDirectory(tempDir);

        try
        {
            var time = new FakeTimeProvider(FixedNow);
            await new NoeDbInitializer(timeProvider: time).InitializeAsync(dbPath, backupDir, CancellationToken.None);

            // 2 vCPU * 2 turns/vCPU = 4 turn slots max
            var sandboxCandidate = new SandboxPlacementCandidate(
                CreateSandboxInfo("sbx-4slot-restart", shape: new SandboxShape(2, 16, "2x16"), diskGb: 40),
                CreateMetrics(vcpus: 2, activeTurns: 0, memPct: 10.0, freeDiskGiB: 32.0));

            var req1 = CreateRequest(projectId: "proj-h13", threadId: "thr-h13-1", turnSlots: 1, ramMb: 512, diskGrowthGiB: 0.25, budgetUsd: 1.00m, ttl: TimeSpan.FromMinutes(20));
            var req2 = CreateRequest(projectId: "proj-h13", threadId: "thr-h13-2", turnSlots: 1, ramMb: 512, diskGrowthGiB: 0.25, budgetUsd: 1.00m, ttl: TimeSpan.FromMinutes(20));
            var req3 = CreateRequest(projectId: "proj-h13", threadId: "thr-h13-3", turnSlots: 1, ramMb: 512, diskGrowthGiB: 0.25, budgetUsd: 1.00m, ttl: TimeSpan.FromMinutes(20));
            var req4 = CreateRequest(projectId: "proj-h13", threadId: "thr-h13-4", turnSlots: 1, ramMb: 512, diskGrowthGiB: 0.25, budgetUsd: 1.00m, ttl: TimeSpan.FromMinutes(20));

            LeaseId firstReservationId;

            // Process 1: reserve 4/4 slots via AddNoeSandboxPlacement + AddNoeSqlitePlacementPersistence + MainSqliteWriterActor
            var notifier1 = new CommitNotifier();
            await using (var writer1 = new MainSqliteWriterActor(dbPath, notifier1))
            {
                var services1 = new ServiceCollection();
                services1.AddSingleton<TimeProvider>(time);
                services1.AddSingleton<ISqliteWriteExecutor>(writer1);
                services1.AddNoeSandboxBudgetSqlite(opts => opts.Policy = new SandboxBudgetPolicy(MonthlyBudgetUsd: 60m));
                services1.AddNoeSandboxPlacement();
                services1.AddNoeSqlitePlacementPersistence();

                await using var sp1 = services1.BuildServiceProvider();
                Assert.IsType<SqlitePlacementStore>(sp1.GetRequiredService<IPlacementStore>());

                var inventory1 = sp1.GetRequiredService<InMemoryPlacementInventory>();
                inventory1.UpsertSandbox(sandboxCandidate);

                var placement1 = sp1.GetRequiredService<SandboxPlacementService>();
                var r1 = await placement1.PlaceAndReserveAsync(req1, "h13-key-1", CancellationToken.None);
                var r2 = await placement1.PlaceAndReserveAsync(req2, "h13-key-2", CancellationToken.None);
                var r3 = await placement1.PlaceAndReserveAsync(req3, "h13-key-3", CancellationToken.None);
                var r4 = await placement1.PlaceAndReserveAsync(req4, "h13-key-4", CancellationToken.None);

                Assert.All([r1, r2, r3, r4], r =>
                {
                    Assert.True(r.IsSuccess);
                    Assert.True(r.Value.IsPlaced);
                    Assert.Equal(new SandboxId("sbx-4slot-restart"), r.Value.SandboxId);
                });

                firstReservationId = r1.Value.Reservation!.ReservationId;
            }

            // Process 2 (simulated restart): brand-new SqlitePlacementStore + SqliteBudgetStore + SandboxPlacementService against the same DB
            await using var restartedPlacementStore = new SqlitePlacementStore(dbPath);
            await using var restartedBudgetStore = new SqliteBudgetStore(dbPath);
            var restartedBudgetService = new SandboxBudgetService(
                new SandboxBudgetPolicy(MonthlyBudgetUsd: 60m),
                restartedBudgetStore,
                time);

            var inventory2 = new InMemoryPlacementInventory();
            inventory2.UpsertSandbox(sandboxCandidate);

            var placement2 = new SandboxPlacementService(
                new SandboxPlacementOptions(),
                inventory2,
                restartedPlacementStore,
                restartedBudgetService,
                timeProvider: time);

            // Active reservations are immediately visible after restart
            var activeAfterRestart = await placement2.ListActiveReservationsAsync(new SandboxId("sbx-4slot-restart"), CancellationToken.None);
            Assert.Equal(4, activeAfterRestart.Count);

            // 5th distinct request MUST spill to NewSandbox — cannot double-allocate the 4 persisted slots!
            var req5 = CreateRequest(projectId: "proj-h13", threadId: "thr-h13-5", turnSlots: 1, ramMb: 512, diskGrowthGiB: 0.25, budgetUsd: 1.00m, ttl: TimeSpan.FromMinutes(20));
            var r5 = await placement2.PlaceAndReserveAsync(req5, "h13-key-5", CancellationToken.None);
            Assert.True(r5.IsSuccess);
            Assert.True(r5.Value.IsPlaced);
            Assert.Equal(PlacementCandidateKind.NewSandbox, r5.Value.CandidateKind);
            Assert.Null(r5.Value.SandboxId);
            Assert.True(r5.Value.RequiresProvisioning);

            // Idempotent replay of one of the 4 persisted keys returns the exact existing reservation!
            var replay1 = await placement2.PlaceAndReserveAsync(req1, "h13-key-1", CancellationToken.None);
            Assert.True(replay1.IsSuccess);
            Assert.True(replay1.Value.IsPlaced);
            Assert.Equal(firstReservationId, replay1.Value.Reservation!.ReservationId);
            Assert.Equal(new SandboxId("sbx-4slot-restart"), replay1.Value.SandboxId);

            // Conflicting parameters under the persisted idempotency key fail with IdempotencyConflict
            var conflict1 = await placement2.PlaceAndReserveAsync(req1 with { TurnSlots = 2 }, "h13-key-1", CancellationToken.None);
            Assert.False(conflict1.IsSuccess);
            Assert.Equal(NoeErrorCode.IdempotencyConflict, conflict1.Error.Code);

            // Releasing one recovered placement reservation releases its persisted linked budget reservation as well
            decimal reservedBeforeRelease = (await restartedBudgetService.GetSnapshotAsync()).ActiveReservedUsd;
            Assert.True(await placement2.ReleaseReservationAsync(firstReservationId, CancellationToken.None));
            decimal reservedAfterRelease = (await restartedBudgetService.GetSnapshotAsync()).ActiveReservedUsd;
            Assert.Equal(reservedBeforeRelease - 1.00m, reservedAfterRelease);
        }
        finally
        {
            if (Directory.Exists(tempDir))
                Directory.Delete(tempDir, recursive: true);
        }
    }

    [Fact]
    public async Task ExtendReservation_ExtendsLinkedBudgetTtlAndFailsClosedIfBudgetCannotExtend()
    {
        var time = new FakeTimeProvider(FixedNow);
        var budgetService = new SandboxBudgetService(
            new SandboxBudgetPolicy(MonthlyBudgetUsd: 60m),
            new InMemoryBudgetStore(),
            time);
        var inventory = new InMemoryPlacementInventory();
        inventory.UpsertSandbox(new SandboxPlacementCandidate(CreateSandboxInfo("sbx-ext"), CreateMetrics()));

        using var store = new InMemoryPlacementStore();
        var placement = new SandboxPlacementService(
            new SandboxPlacementOptions(),
            inventory,
            store,
            budgetService,
            timeProvider: time);

        // 1. Place with 10-minute TTL and $5.00 budget reservation
        var placed = await placement.PlaceAndReserveAsync(
            CreateRequest(threadId: "thr-ext-1", budgetUsd: 5.00m, ttl: TimeSpan.FromMinutes(10)),
            CancellationToken.None);
        Assert.True(placed.IsSuccess);
        LeaseId placementId = placed.Value.Reservation!.ReservationId;

        var storedBefore = await store.TryGetByIdAsync(placementId, CancellationToken.None);
        Assert.NotNull(storedBefore?.BudgetReservationId);
        LeaseId budgetId = storedBefore!.BudgetReservationId!.Value;

        // Extend placement by +15 minutes (total 25 minutes from FixedNow)
        bool extended = await placement.ExtendReservationAsync(placementId, TimeSpan.FromMinutes(15), CancellationToken.None);
        Assert.True(extended);

        // Advance 12 minutes (past original 10-minute TTL, inside extended 25-minute TTL)
        time.Advance(TimeSpan.FromMinutes(12));

        // BOTH placement and linked budget reservations remain active!
        var activePlacements = await placement.ListActiveReservationsAsync(new SandboxId("sbx-ext"), CancellationToken.None);
        Assert.Single(activePlacements);
        Assert.Equal(FixedNow.AddMinutes(25), activePlacements[0].ExpiresAtUtc);

        var activeBudgets = await budgetService.GetActiveReservationsAsync(CancellationToken.None);
        var matchedBudget = Assert.Single(activeBudgets, b => b.ReservationId == budgetId);
        Assert.True(matchedBudget.ExpiresAtUtc >= activePlacements[0].ExpiresAtUtc);
        Assert.Equal(5.00m, (await budgetService.GetSnapshotAsync(CancellationToken.None)).ActiveReservedUsd);

        // 2. If the linked budget reservation is already released/settled and cannot be extended, placement extension MUST fail!
        Assert.True(await budgetService.ReleaseReservationAsync(budgetId, CancellationToken.None));
        DateTimeOffset expiryBeforeFailedExtend = activePlacements[0].ExpiresAtUtc;

        bool rejectedExtend = await placement.ExtendReservationAsync(placementId, TimeSpan.FromMinutes(10), CancellationToken.None);
        Assert.False(rejectedExtend);

        var afterRejectedExtend = await store.TryGetByIdAsync(placementId, CancellationToken.None);
        Assert.Equal(expiryBeforeFailedExtend, afterRejectedExtend!.Reservation.ExpiresAtUtc);

        // 3. Non-extendable ISandboxBudgetService implementation also fails closed on extension
        var nonExtendableBudget = Substitute.For<ISandboxBudgetService>();
        nonExtendableBudget.GetSnapshotAsync(Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(await budgetService.GetSnapshotAsync(CancellationToken.None)));
        nonExtendableBudget.ReserveAsync(Arg.Any<BudgetReservationRequest>(), Arg.Any<CancellationToken>())
            .Returns(callInfo => ValueTask.FromResult(NoeResult<BudgetReservation>.Success(new BudgetReservation(
                LeaseId.New(),
                callInfo.Arg<BudgetReservationRequest>().ProjectId,
                callInfo.Arg<BudgetReservationRequest>().ThreadId,
                callInfo.Arg<BudgetReservationRequest>().SandboxId,
                callInfo.Arg<BudgetReservationRequest>().ReservedUsd,
                callInfo.Arg<BudgetReservationRequest>().AuthorityTerm,
                time.GetUtcNow(),
                time.GetUtcNow().AddMinutes(10),
                callInfo.Arg<BudgetReservationRequest>().Purpose))));

        using var store2 = new InMemoryPlacementStore();
        var placement2 = new SandboxPlacementService(
            new SandboxPlacementOptions(),
            inventory,
            store2,
            nonExtendableBudget,
            timeProvider: time);

        var placed2 = await placement2.PlaceAndReserveAsync(
            CreateRequest(threadId: "thr-ext-nonextendable", budgetUsd: 2.00m, ttl: TimeSpan.FromMinutes(10)),
            CancellationToken.None);
        Assert.True(placed2.IsSuccess);
        Assert.False(await placement2.ExtendReservationAsync(
            placed2.Value.Reservation!.ReservationId,
            TimeSpan.FromMinutes(5),
            CancellationToken.None));
    }

    [Fact]
    public async Task CancelledPlacementCommit_ReleasesReservedBudgetViaIndependentToken_AndRecordsCompensationFailures()
    {
        var time = new FakeTimeProvider(FixedNow);
        var budgetService = new SandboxBudgetService(
            new SandboxBudgetPolicy(MonthlyBudgetUsd: 60m),
            new InMemoryBudgetStore(),
            time);

        var inventory = new InMemoryPlacementInventory();
        inventory.UpsertSandbox(new SandboxPlacementCandidate(CreateSandboxInfo("sbx-cancel"), CreateMetrics()));

        // Case 1: Caller token is cancelled right as TryCommitAsync runs -> budget reservation MUST still be released!
        using var cts = new CancellationTokenSource();
        using var innerStore = new InMemoryPlacementStore();
        var cancellingStore = new CancellingOnCommitPlacementStore(innerStore, () => cts.Cancel());

        var placement = new SandboxPlacementService(
            new SandboxPlacementOptions(),
            inventory,
            cancellingStore,
            budgetService,
            timeProvider: time);

        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () =>
            await placement.PlaceAndReserveAsync(
                CreateRequest(threadId: "thr-cancel-1", budgetUsd: 12.50m, ttl: TimeSpan.FromMinutes(15)),
                cts.Token));

        // Zero leaked budget!
        var snapAfterCancel = await budgetService.GetSnapshotAsync(CancellationToken.None);
        Assert.Equal(0m, snapAfterCancel.ActiveReservedUsd);
        Assert.Empty(await budgetService.GetActiveReservationsAsync(CancellationToken.None));

        // Case 2: If compensation release itself fails, failure is recorded via IPlacementCompensationSink (never silently swallowed)
        var failingBudget = Substitute.For<ISandboxBudgetService>();
        failingBudget.GetSnapshotAsync(Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(snapAfterCancel));
        var leakedLeaseId = LeaseId.New();
        failingBudget.ReserveAsync(Arg.Any<BudgetReservationRequest>(), Arg.Any<CancellationToken>())
            .Returns(callInfo => ValueTask.FromResult(NoeResult<BudgetReservation>.Success(new BudgetReservation(
                leakedLeaseId,
                callInfo.Arg<BudgetReservationRequest>().ProjectId,
                callInfo.Arg<BudgetReservationRequest>().ThreadId,
                callInfo.Arg<BudgetReservationRequest>().SandboxId,
                callInfo.Arg<BudgetReservationRequest>().ReservedUsd,
                callInfo.Arg<BudgetReservationRequest>().AuthorityTerm,
                FixedNow,
                FixedNow.AddMinutes(15),
                callInfo.Arg<BudgetReservationRequest>().Purpose))));
        failingBudget.ReleaseReservationAsync(leakedLeaseId, Arg.Any<CancellationToken>())
            .Returns<ValueTask<bool>>(_ => ValueTask.FromException<bool>(new IOException("Simulated budget store outage")));

        var compensationSink = new RecordingPlacementCompensationSink();
        using var cts2 = new CancellationTokenSource();
        using var innerStore2 = new InMemoryPlacementStore();
        var cancellingStore2 = new CancellingOnCommitPlacementStore(innerStore2, () => cts2.Cancel());

        var placementWithSink = new SandboxPlacementService(
            new SandboxPlacementOptions(),
            inventory,
            cancellingStore2,
            failingBudget,
            timeProvider: time,
            compensationSink: compensationSink);

        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () =>
            await placementWithSink.PlaceAndReserveAsync(
                CreateRequest(threadId: "thr-cancel-2", budgetUsd: 7.00m, ttl: TimeSpan.FromMinutes(15)),
                cts2.Token));

        var recorded = Assert.Single(compensationSink.Failures);
        Assert.Equal(leakedLeaseId, recorded.BudgetReservationId);
        Assert.Equal(7.00m, recorded.ReservedUsd);
        Assert.Equal("placement_commit_cancelled", recorded.Reason);
        Assert.IsType<IOException>(recorded.Exception);
    }

    [Theory]
    [InlineData("draining")]
    [InlineData("deleting")]
    [InlineData("deleted")]
    [InlineData("quarantined")]
    public async Task T19_H6_SqlitePlacementStore_RejectsStaleLifecycleStateAndRollsBackLinkedBudget(string staleState)
    {
        string tempDir = Path.Combine(Path.GetTempPath(), $"noe-placement-h6-state-{Guid.NewGuid():N}");
        string dbPath = Path.Combine(tempDir, "noe.db");
        string backupDir = Path.Combine(tempDir, "backups");
        Directory.CreateDirectory(tempDir);

        try
        {
            var time = new FakeTimeProvider(FixedNow);
            await new NoeDbInitializer(timeProvider: time).InitializeAsync(dbPath, backupDir, CancellationToken.None);

            // Seed sandboxes table with the sandbox already transitioned to draining/deleting/deleted/quarantined
            await SeedSandboxRowAsync(dbPath, "sbx-race", staleState, generation: 3);

            await using var placementStore = new SqlitePlacementStore(dbPath);
            await using var budgetStore = new SqliteBudgetStore(dbPath);
            var budgetService = new SandboxBudgetService(
                new SandboxBudgetPolicy(MonthlyBudgetUsd: 60m),
                budgetStore,
                time);

            // Placement inventory still has a stale Running snapshot (simulating race before SQLite insert)
            var inventory = new InMemoryPlacementInventory();
            inventory.UpsertSandbox(new SandboxPlacementCandidate(
                CreateSandboxInfo("sbx-race", state: SandboxState.Running, generation: 3),
                CreateMetrics()));

            var placement = new SandboxPlacementService(
                new SandboxPlacementOptions(),
                inventory,
                placementStore,
                budgetService,
                timeProvider: time);

            var result = await placement.PlaceAndReserveAsync(
                CreateRequest(threadId: $"thr-h6-{staleState}", budgetUsd: 4.25m),
                CancellationToken.None);

            Assert.False(result.IsSuccess);
            Assert.Equal(NoeErrorCode.Conflict, result.Error.Code);

            // Zero active placement reservations persisted and linked budget reservation rolled back cleanly!
            Assert.Empty(await placement.ListActiveReservationsAsync(new SandboxId("sbx-race"), CancellationToken.None));
            var budgetSnap = await budgetService.GetSnapshotAsync(CancellationToken.None);
            Assert.Equal(0m, budgetSnap.ActiveReservedUsd);
            Assert.Empty(await budgetService.GetActiveReservationsAsync(CancellationToken.None));
        }
        finally
        {
            if (Directory.Exists(tempDir))
                Directory.Delete(tempDir, recursive: true);
        }
    }

    [Fact]
    public async Task T19_H6_SqlitePlacementStoreAndHook_RejectGenerationMismatchAndActiveEvacuationHoldWithBudgetRollback()
    {
        string tempDir = Path.Combine(Path.GetTempPath(), $"noe-placement-h6-genhold-{Guid.NewGuid():N}");
        string dbPath = Path.Combine(tempDir, "noe.db");
        string backupDir = Path.Combine(tempDir, "backups");
        Directory.CreateDirectory(tempDir);

        try
        {
            var time = new FakeTimeProvider(FixedNow);
            await new NoeDbInitializer(timeProvider: time).InitializeAsync(dbPath, backupDir, CancellationToken.None);

            // Case 1: Generation incremented in DB (actual=5 vs candidate expected=4)
            await SeedSandboxRowAsync(dbPath, "sbx-gen-stale", "running", generation: 5);

            await using var placementStore = new SqlitePlacementStore(dbPath);
            await using var budgetStore = new SqliteBudgetStore(dbPath);
            var budgetService = new SandboxBudgetService(
                new SandboxBudgetPolicy(MonthlyBudgetUsd: 60m),
                budgetStore,
                time);

            var inventory = new InMemoryPlacementInventory();
            inventory.UpsertSandbox(new SandboxPlacementCandidate(
                CreateSandboxInfo("sbx-gen-stale", state: SandboxState.Running, generation: 4),
                CreateMetrics()));

            var placement = new SandboxPlacementService(
                new SandboxPlacementOptions(),
                inventory,
                placementStore,
                budgetService,
                timeProvider: time);

            var genResult = await placement.PlaceAndReserveAsync(
                CreateRequest(threadId: "thr-h6-gen", budgetUsd: 3.00m),
                CancellationToken.None);
            Assert.False(genResult.IsSuccess);
            Assert.Equal(NoeErrorCode.Conflict, genResult.Error.Code);
            Assert.Equal(0m, (await budgetService.GetSnapshotAsync(CancellationToken.None)).ActiveReservedUsd);

            // Case 2: Active HoldKind.Evacuation in lifecycle_holds rejects commit and rolls back budget
            await SeedSandboxRowAsync(dbPath, "sbx-evac-hold", "running", generation: 2);
            await SeedLifecycleHoldRowAsync(dbPath, "hold-evac-1", "sbx-evac-hold", "Evacuation", "active");

            var inventory2 = new InMemoryPlacementInventory();
            inventory2.UpsertSandbox(new SandboxPlacementCandidate(
                CreateSandboxInfo("sbx-evac-hold", state: SandboxState.Running, generation: 2),
                CreateMetrics()));

            var placement2 = new SandboxPlacementService(
                new SandboxPlacementOptions(),
                inventory2,
                placementStore,
                budgetService,
                timeProvider: time);

            var evacResult = await placement2.PlaceAndReserveAsync(
                CreateRequest(threadId: "thr-h6-evac", budgetUsd: 3.50m),
                CancellationToken.None);
            Assert.False(evacResult.IsSuccess);
            Assert.Equal(NoeErrorCode.Conflict, evacResult.Error.Code);
            Assert.Equal(0m, (await budgetService.GetSnapshotAsync(CancellationToken.None)).ActiveReservedUsd);

            // Case 3: SqlitePlacementReservationPersistenceHook also enforces sandbox_holds Evacuation hold + rolls back budget
            await using var conn = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = dbPath, Pooling = false }.ToString());
            await conn.OpenAsync();
            await using (var ddl = conn.CreateCommand())
            {
                ddl.CommandText = """
                    CREATE TABLE IF NOT EXISTS sandbox_holds (
                        hold_id TEXT PRIMARY KEY,
                        sandbox_id TEXT NOT NULL,
                        kind TEXT NOT NULL,
                        state TEXT NOT NULL
                    );
                    INSERT INTO sandbox_holds (hold_id, sandbox_id, kind, state)
                    VALUES ('sh-1', 'sbx-hook-evac', 'Evacuation', 'active');
                    """;
                await ddl.ExecuteNonQueryAsync();
            }

            await SeedSandboxRowAsync(dbPath, "sbx-hook-evac", "running", generation: 1);
            var hook = new SqlitePlacementReservationPersistenceHook(new InMemoryConnectionSqliteWriteExecutor(conn));
            using var hookStore = new InMemoryPlacementStore(hook);
            var hookInventory = new InMemoryPlacementInventory();
            hookInventory.UpsertSandbox(new SandboxPlacementCandidate(
                CreateSandboxInfo("sbx-hook-evac", state: SandboxState.Running, generation: 1),
                CreateMetrics()));

            var hookPlacement = new SandboxPlacementService(
                new SandboxPlacementOptions(),
                hookInventory,
                hookStore,
                budgetService,
                timeProvider: time);

            var hookResult = await hookPlacement.PlaceAndReserveAsync(
                CreateRequest(threadId: "thr-h6-hook", budgetUsd: 2.25m),
                CancellationToken.None);
            Assert.False(hookResult.IsSuccess);
            Assert.Equal(NoeErrorCode.Conflict, hookResult.Error.Code);
            Assert.Equal(0m, (await budgetService.GetSnapshotAsync(CancellationToken.None)).ActiveReservedUsd);
            Assert.Empty(await hookPlacement.ListActiveReservationsAsync(new SandboxId("sbx-hook-evac"), CancellationToken.None));
        }
        finally
        {
            if (Directory.Exists(tempDir))
                Directory.Delete(tempDir, recursive: true);
        }
    }

    [Fact]
    public async Task T19_H20_ZeroEstimateSleepingPaidSandbox_ChecksDispatchCapReservesComputeAndAllowsEmergencyException()
    {
        var time = new FakeTimeProvider(FixedNow);
        var policy = new SandboxBudgetPolicy(MonthlyBudgetUsd: 60m, SoftCapPercent: 80, DispatchCapPercent: 100);
        var budgetService = new SandboxBudgetService(policy, new InMemoryBudgetStore(), time);

        var inventory = new InMemoryPlacementInventory();
        inventory.UpsertSandbox(new SandboxPlacementCandidate(
            CreateSandboxInfo("sbx-sleep-paid", state: SandboxState.Sleeping, generation: 1),
            CreateMetrics(),
            ReadinessStage: GuestReadinessStage.Unknown));

        using var store = new InMemoryPlacementStore();
        var placement = new SandboxPlacementService(
            new SandboxPlacementOptions(),
            inventory,
            store,
            budgetService,
            timeProvider: time);

        // 1. With budget headroom, zero-estimate sleeping paid sandbox placement estimates & reserves incremental compute cost
        var withHeadroom = await placement.PlaceAndReserveAsync(
            CreateRequest(threadId: "thr-h20-headroom", budgetUsd: 0m, ttl: TimeSpan.FromHours(1)),
            CancellationToken.None);
        Assert.True(withHeadroom.IsSuccess);
        Assert.True(withHeadroom.Value.IsPlaced);
        Assert.Equal(PlacementCandidateKind.SleepingSandbox, withHeadroom.Value.CandidateKind);
        Assert.True(withHeadroom.Value.RequiresWake);
        Assert.True(withHeadroom.Value.Reservation!.ReservedBudgetUsd > 0m);
        Assert.True((await budgetService.GetSnapshotAsync(CancellationToken.None)).ActiveReservedUsd > 0m);
        Assert.True(await placement.ReleaseReservationAsync(withHeadroom.Value.Reservation.ReservationId, CancellationToken.None));
        Assert.Equal(0m, (await budgetService.GetSnapshotAsync(CancellationToken.None)).ActiveReservedUsd);

        // 2. Exhaust monthly budget to 100% dispatch cap ($60 / $60)
        await budgetService.RecordAccrualAsync(
            new SandboxCostEstimate(ComputeUsd: 60m, DiskUsd: 0m, SnapshotUsd: 0m),
            sandboxId: null,
            CancellationToken.None);

        // Zero-estimate sleeping paid sandbox MUST be denied with BudgetExceeded (never bypass dispatch cap!)
        var deniedAtCap = await placement.PlaceAndReserveAsync(
            CreateRequest(threadId: "thr-h20-denied", budgetUsd: 0m, ttl: TimeSpan.FromMinutes(30)),
            CancellationToken.None);
        Assert.True(deniedAtCap.IsSuccess);
        Assert.False(deniedAtCap.Value.IsPlaced);
        Assert.Equal(NoeErrorCode.BudgetExceeded, deniedAtCap.Value.DenialCode);
        Assert.Null(deniedAtCap.Value.Reservation);

        // 3. Explicitly authorized emergency lifecycle exception is still permitted at dispatch cap
        var emergencyAllowed = await placement.PlaceAndReserveAsync(
            CreateRequest(threadId: "thr-h20-emergency", budgetUsd: 0m, ttl: TimeSpan.FromMinutes(15)),
            idempotencyKey: "h20-emergency-evac",
            budgetOptions: BudgetReservationOptions.ForEmergency(BudgetOperationKind.EvacuateSandbox),
            CancellationToken.None);
        Assert.True(emergencyAllowed.IsSuccess);
        Assert.True(emergencyAllowed.Value.IsPlaced);
        Assert.Equal(new SandboxId("sbx-sleep-paid"), emergencyAllowed.Value.SandboxId);
    }

    private static async Task SeedSandboxRowAsync(string dbPath, string sandboxId, string state, long generation)
    {
        await using var conn = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = dbPath, Pooling = false }.ToString());
        await conn.OpenAsync();
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            INSERT INTO sandboxes (
                sandbox_id, external_id, provider, pool, runtime_type, shape, region, disk_gb,
                generation, owner_epoch, state, state_version, trust_group, auto_sleep,
                idle_timeout_seconds, auto_wake, guest_port, authority_term, created_at_ms, updated_at_ms
            ) VALUES (
                $id, $extId, 'agent37', 'default', 'default', '4x16', 'us', 40,
                $gen, 1, $state, 1, 'private', 1, 3600, 0, 18420, 1, $nowMs, $nowMs
            )
            ON CONFLICT(sandbox_id) DO UPDATE SET
                state = excluded.state,
                generation = excluded.generation;
            """;
        cmd.Parameters.AddWithValue("$id", sandboxId);
        cmd.Parameters.AddWithValue("$extId", $"ext{sandboxId.Replace("-", string.Empty, StringComparison.Ordinal).ToLowerInvariant()}");
        cmd.Parameters.AddWithValue("$gen", generation);
        cmd.Parameters.AddWithValue("$state", state);
        cmd.Parameters.AddWithValue("$nowMs", FixedNow.ToUnixTimeMilliseconds());
        await cmd.ExecuteNonQueryAsync();
    }

    private static async Task SeedLifecycleHoldRowAsync(string dbPath, string holdId, string sandboxId, string kind, string state)
    {
        await using var conn = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = dbPath, Pooling = false }.ToString());
        await conn.OpenAsync();
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            INSERT INTO lifecycle_holds (
                hold_id, sandbox_id, kind, owner_ref, state, authority_term, acquired_at_ms
            ) VALUES (
                $holdId, $sandboxId, $kind, 'evacuation-test', $state, 1, $nowMs
            );
            """;
        cmd.Parameters.AddWithValue("$holdId", holdId);
        cmd.Parameters.AddWithValue("$sandboxId", sandboxId);
        cmd.Parameters.AddWithValue("$kind", kind);
        cmd.Parameters.AddWithValue("$state", state);
        cmd.Parameters.AddWithValue("$nowMs", FixedNow.ToUnixTimeMilliseconds());
        await cmd.ExecuteNonQueryAsync();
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

    private sealed class CancellingOnCommitPlacementStore(IPlacementStore inner, Action onBeforeCommit) : IPlacementStore
    {
        public ValueTask<T> ExecuteAtomicAsync<T>(Func<CancellationToken, ValueTask<T>> operation, CancellationToken ct) =>
            inner.ExecuteAtomicAsync(operation, ct);

        public ValueTask<IReadOnlyList<StoredPlacementReservation>> ReclaimExpiredAsync(DateTimeOffset nowUtc, CancellationToken ct) =>
            inner.ReclaimExpiredAsync(nowUtc, ct);

        public ValueTask<StoredPlacementReservation?> TryGetActiveByIdempotencyKeyAsync(string idempotencyKey, DateTimeOffset nowUtc, CancellationToken ct) =>
            inner.TryGetActiveByIdempotencyKeyAsync(idempotencyKey, nowUtc, ct);

        public ValueTask<StoredPlacementReservation?> TryGetByIdAsync(LeaseId reservationId, CancellationToken ct) =>
            inner.TryGetByIdAsync(reservationId, ct);

        public ValueTask<IReadOnlyList<StoredPlacementReservation>> ListActiveAsync(DateTimeOffset nowUtc, CancellationToken ct) =>
            inner.ListActiveAsync(nowUtc, ct);

        public ValueTask<IReadOnlyList<StoredPlacementReservation>> ListActiveForSandboxAsync(SandboxId sandboxId, DateTimeOffset nowUtc, CancellationToken ct) =>
            inner.ListActiveForSandboxAsync(sandboxId, nowUtc, ct);

        public ValueTask<IReadOnlyList<StoredPlacementReservation>> ListActiveForHostAsync(PeerId hostPeerId, DateTimeOffset nowUtc, CancellationToken ct) =>
            inner.ListActiveForHostAsync(hostPeerId, nowUtc, ct);

        public ValueTask<bool> TryCommitAsync(StoredPlacementReservation record, DateTimeOffset nowUtc, CancellationToken ct)
        {
            onBeforeCommit();
            ct.ThrowIfCancellationRequested();
            return inner.TryCommitAsync(record, nowUtc, ct);
        }

        public ValueTask<StoredPlacementReservation?> ReleaseAsync(LeaseId reservationId, DateTimeOffset releasedAtUtc, CancellationToken ct) =>
            inner.ReleaseAsync(reservationId, releasedAtUtc, ct);

        public ValueTask<bool> ExtendAsync(LeaseId reservationId, TimeSpan additionalTtl, DateTimeOffset nowUtc, CancellationToken ct) =>
            inner.ExtendAsync(reservationId, additionalTtl, nowUtc, ct);

        public ValueTask<bool> TryExtendExactAsync(
            LeaseId reservationId,
            DateTimeOffset expectedExpiresAtUtc,
            DateTimeOffset newExpiresAtUtc,
            DateTimeOffset nowUtc,
            CancellationToken ct) =>
            inner.TryExtendExactAsync(reservationId, expectedExpiresAtUtc, newExpiresAtUtc, nowUtc, ct);
    }

    [Fact]
    public async Task R_REVPN_H3_TwoSqlitePlacementStores_RacingOnFinalSlotAndTrustGroup_NeverOverbookAndRollbackBudget()
    {
        string tempDir = Path.Combine(Path.GetTempPath(), $"noe-placement-h3-{Guid.NewGuid():N}");
        string dbPath = Path.Combine(tempDir, "noe.db");
        string backupDir = Path.Combine(tempDir, "backups");
        Directory.CreateDirectory(tempDir);

        try
        {
            var time = new FakeTimeProvider(FixedNow);
            await new NoeDbInitializer(timeProvider: time).InitializeAsync(dbPath, backupDir, CancellationToken.None);

            // Part 1: Two separate SqlitePlacementStore instances race on the final slot (4 max, 3 active => 1 remaining)
            await using var storeA = new SqlitePlacementStore(dbPath);
            await using var storeB = new SqlitePlacementStore(dbPath);
            await using var budgetStore = new SqliteBudgetStore(dbPath);
            var budgetService = new SandboxBudgetService(
                new SandboxBudgetPolicy(MonthlyBudgetUsd: 60m),
                budgetStore,
                time);

            var sandbox = new SandboxPlacementCandidate(
                CreateSandboxInfo("sbx-final-slot", shape: new SandboxShape(2, 16, "2x16"), diskGb: 40),
                CreateMetrics(vcpus: 2, activeTurns: 3, memPct: 20.0, freeDiskGiB: 30.0));

            var inventory = new InMemoryPlacementInventory();
            inventory.UpsertSandbox(sandbox);

            using var commitBarrier = new Barrier(2);
            var gatedStoreA = new BarrierBeforeCommitPlacementStore(storeA, () => commitBarrier.SignalAndWait(TimeSpan.FromSeconds(5)));
            var gatedStoreB = new BarrierBeforeCommitPlacementStore(storeB, () => commitBarrier.SignalAndWait(TimeSpan.FromSeconds(5)));

            var placementA = new SandboxPlacementService(new SandboxPlacementOptions(), inventory, gatedStoreA, budgetService, timeProvider: time);
            var placementB = new SandboxPlacementService(new SandboxPlacementOptions(), inventory, gatedStoreB, budgetService, timeProvider: time);

            var reqA = CreateRequest(projectId: "proj-h3", threadId: "thr-h3-a", turnSlots: 1, budgetUsd: 3.50m, ttl: TimeSpan.FromMinutes(15));
            var reqB = CreateRequest(projectId: "proj-h3", threadId: "thr-h3-b", turnSlots: 1, budgetUsd: 3.50m, ttl: TimeSpan.FromMinutes(15));

            Task<NoeResult<PlacementDecision>> taskA = Task.Run(() => placementA.PlaceAndReserveAsync(reqA, "h3-race-a", CancellationToken.None).AsTask());
            Task<NoeResult<PlacementDecision>> taskB = Task.Run(() => placementB.PlaceAndReserveAsync(reqB, "h3-race-b", CancellationToken.None).AsTask());
            NoeResult<PlacementDecision>[] results = await Task.WhenAll(taskA, taskB);

            Assert.Single(results, r => r.IsSuccess && r.Value.IsPlaced);
            NoeResult<PlacementDecision> loser = Assert.Single(results, r => !r.IsSuccess);
            Assert.Equal(NoeErrorCode.Conflict, loser.Error!.Code);

            IReadOnlyList<StoredPlacementReservation> activeInDb = await storeA.ListActiveForSandboxAsync(
                new SandboxId("sbx-final-slot"), FixedNow, CancellationToken.None);
            Assert.Single(activeInDb);

            // Loser's linked budget reservation MUST be rolled back cleanly
            SandboxBudgetSnapshot budgetSnap = await budgetService.GetSnapshotAsync(CancellationToken.None);
            Assert.Equal(3.50m, budgetSnap.ActiveReservedUsd);

            // Part 2: Two separate SqlitePlacementStore instances racing with conflicting trust groups (Private vs Public)
            // on an empty sandbox without Unix UID isolation -> second commit MUST fail with Conflict.
            var mixedSandbox = new SandboxPlacementCandidate(
                CreateSandboxInfo("sbx-trust-race", shape: new SandboxShape(2, 16, "2x16"), diskGb: 40, trustGroups: [TrustGroup.Private]),
                CreateMetrics(vcpus: 2, activeTurns: 0, memPct: 10.0, freeDiskGiB: 30.0),
                SupportsUnixUidIsolation: false);

            var privateRec = new StoredPlacementReservation(
                Reservation: new SandboxReservation(
                    LeaseId.New(),
                    new SandboxId("sbx-trust-race"),
                    null,
                    new ProjectId("proj-priv"),
                    new ThreadId("thr-priv"),
                    TrustGroup.Private,
                    1,
                    512,
                    0.5,
                    1.00m,
                    new AuthorityTerm(1),
                    default,
                    FixedNow,
                    FixedNow.AddMinutes(10)),
                IdempotencyKey: "trust-race-priv",
                RequestFingerprint: "fp-priv",
                Decision: new PlacementDecision(true, PlacementCandidateKind.AwakeSandboxWithRoom, new SandboxId("sbx-trust-race"), null, "default", false, false, null, "ok"),
                RuntimeType: SandboxPoolType.Default,
                PoolName: "default",
                CommitConstraints: new PlacementCommitConstraints(4, 0, 0, 16 * 1024d, 10d, 80d, 40, 30d, 4d, 85d, GuestSupportsUnixUidIsolation: false));

            var publicRec = privateRec with
            {
                Reservation = privateRec.Reservation with
                {
                    ReservationId = LeaseId.New(),
                    ProjectId = new ProjectId("proj-pub"),
                    ThreadId = new ThreadId("thr-pub"),
                    TrustGroup = TrustGroup.Public
                },
                IdempotencyKey = "trust-race-pub",
                RequestFingerprint = "fp-pub"
            };

            Assert.True(await storeA.TryCommitAsync(privateRec, FixedNow, CancellationToken.None));
            Assert.False(await storeB.TryCommitAsync(publicRec, FixedNow, CancellationToken.None));
        }
        finally
        {
            if (Directory.Exists(tempDir))
                Directory.Delete(tempDir, recursive: true);
        }
    }

    [Fact]
    public async Task R_REVPN_H4_TwoSqlitePlacementStores_ConcurrentExtend_NeverOutlivesBudgetExpiry()
    {
        string tempDir = Path.Combine(Path.GetTempPath(), $"noe-placement-h4-{Guid.NewGuid():N}");
        string dbPath = Path.Combine(tempDir, "noe.db");
        string backupDir = Path.Combine(tempDir, "backups");
        Directory.CreateDirectory(tempDir);

        try
        {
            var time = new FakeTimeProvider(FixedNow);
            await new NoeDbInitializer(timeProvider: time).InitializeAsync(dbPath, backupDir, CancellationToken.None);

            await using var storeA = new SqlitePlacementStore(dbPath);
            await using var storeB = new SqlitePlacementStore(dbPath);
            await using var budgetStore = new SqliteBudgetStore(dbPath);
            var budgetService = new SandboxBudgetService(
                new SandboxBudgetPolicy(MonthlyBudgetUsd: 60m),
                budgetStore,
                time);

            var inventory = new InMemoryPlacementInventory();
            inventory.UpsertSandbox(new SandboxPlacementCandidate(CreateSandboxInfo("sbx-ext-race"), CreateMetrics()));

            var initialService = new SandboxPlacementService(new SandboxPlacementOptions(), inventory, storeA, budgetService, timeProvider: time);
            var placed = await initialService.PlaceAndReserveAsync(
                CreateRequest(threadId: "thr-h4-race", budgetUsd: 5.00m, ttl: TimeSpan.FromMinutes(10)),
                CancellationToken.None);
            Assert.True(placed.IsSuccess);
            LeaseId placementId = placed.Value.Reservation!.ReservationId;
            LeaseId budgetId = (await storeA.TryGetByIdAsync(placementId, CancellationToken.None))!.BudgetReservationId!.Value;

            // Synchronize both stores so both read expiry=T+10m before either commits the CAS extension (+5m each).
            using var extendBarrier = new Barrier(2);
            int barrierTriggeredA = 0;
            int barrierTriggeredB = 0;
            var gatedStoreA = new BarrierBeforeExtendPlacementStore(storeA, () =>
            {
                if (Interlocked.Exchange(ref barrierTriggeredA, 1) == 0)
                    extendBarrier.SignalAndWait(TimeSpan.FromSeconds(5));
            });
            var gatedStoreB = new BarrierBeforeExtendPlacementStore(storeB, () =>
            {
                if (Interlocked.Exchange(ref barrierTriggeredB, 1) == 0)
                    extendBarrier.SignalAndWait(TimeSpan.FromSeconds(5));
            });

            var serviceA = new SandboxPlacementService(new SandboxPlacementOptions(), inventory, gatedStoreA, budgetService, timeProvider: time);
            var serviceB = new SandboxPlacementService(new SandboxPlacementOptions(), inventory, gatedStoreB, budgetService, timeProvider: time);

            Task<bool> extA = Task.Run(() => serviceA.ExtendReservationAsync(placementId, TimeSpan.FromMinutes(5), CancellationToken.None).AsTask());
            Task<bool> extB = Task.Run(() => serviceB.ExtendReservationAsync(placementId, TimeSpan.FromMinutes(5), CancellationToken.None).AsTask());
            bool[] outcomes = await Task.WhenAll(extA, extB);

            Assert.All(outcomes, Assert.True);

            StoredPlacementReservation? finalPlacement = await storeA.TryGetByIdAsync(placementId, CancellationToken.None);
            Assert.NotNull(finalPlacement);
            Assert.Equal(FixedNow.AddMinutes(20), finalPlacement!.Reservation.ExpiresAtUtc);

            var activeBudgets = await budgetService.GetActiveReservationsAsync(CancellationToken.None);
            var finalBudget = Assert.Single(activeBudgets, b => b.ReservationId == budgetId);
            Assert.True(
                finalBudget.ExpiresAtUtc >= finalPlacement.Reservation.ExpiresAtUtc,
                $"Budget expiry ({finalBudget.ExpiresAtUtc:O}) must never be earlier than placement expiry ({finalPlacement.Reservation.ExpiresAtUtc:O}).");

            // Stale expected expiry CAS MUST return false without mutating stored expiry
            Assert.False(await storeA.TryExtendExactAsync(
                placementId,
                expectedExpiresAtUtc: FixedNow.AddMinutes(10),
                newExpiresAtUtc: FixedNow.AddMinutes(25),
                nowUtc: FixedNow,
                CancellationToken.None));
            Assert.Equal(FixedNow.AddMinutes(20), (await storeA.TryGetByIdAsync(placementId, CancellationToken.None))!.Reservation.ExpiresAtUtc);
        }
        finally
        {
            if (Directory.Exists(tempDir))
                Directory.Delete(tempDir, recursive: true);
        }
    }

    [Fact]
    public async Task R_REVPN_H5_RequestFingerprint_PreventsDelimiterInjectionAndIncludesTtlAndWorkClass()
    {
        var reqPipeLeft = CreateRequest(projectId: "a|b", threadId: "c", ttl: TimeSpan.FromMinutes(10));
        var reqPipeRight = CreateRequest(projectId: "a", threadId: "b|c", ttl: TimeSpan.FromMinutes(10));
        var reqDifferentTtl = CreateRequest(projectId: "a|b", threadId: "c", ttl: TimeSpan.FromMinutes(20));
        var reqNullRepo = reqPipeLeft with { RepositoryId = null };
        var reqEmptyRepo = reqPipeLeft with { RepositoryId = string.Empty };

        string fpLeft = SandboxPlacementService.ComputeRequestFingerprint(reqPipeLeft);
        string fpRight = SandboxPlacementService.ComputeRequestFingerprint(reqPipeRight);
        string fpDifferentTtl = SandboxPlacementService.ComputeRequestFingerprint(reqDifferentTtl);
        string fpNullRepo = SandboxPlacementService.ComputeRequestFingerprint(reqNullRepo);
        string fpEmptyRepo = SandboxPlacementService.ComputeRequestFingerprint(reqEmptyRepo);
        string fpBackground = SandboxPlacementService.ComputeRequestFingerprint(
            reqPipeLeft,
            new BudgetReservationOptions(WorkClass: BudgetWorkClass.Background));

        Assert.NotEqual(fpLeft, fpRight);
        Assert.NotEqual(fpLeft, fpDifferentTtl);
        Assert.NotEqual(fpNullRepo, fpEmptyRepo);
        Assert.NotEqual(fpLeft, fpBackground);

        // End-to-end idempotency conflict check via PlaceAndReserveAsync
        var time = new FakeTimeProvider(FixedNow);
        var inventory = new InMemoryPlacementInventory();
        inventory.UpsertSandbox(new SandboxPlacementCandidate(CreateSandboxInfo("sbx-fp"), CreateMetrics()));
        using var store = new InMemoryPlacementStore();
        var placement = new SandboxPlacementService(new SandboxPlacementOptions(), inventory, store, timeProvider: time);

        var first = await placement.PlaceAndReserveAsync(reqPipeLeft, "shared-key", CancellationToken.None);
        Assert.True(first.IsSuccess);

        var pipeCollisionAttempt = await placement.PlaceAndReserveAsync(reqPipeRight, "shared-key", CancellationToken.None);
        Assert.False(pipeCollisionAttempt.IsSuccess);
        Assert.Equal(NoeErrorCode.IdempotencyConflict, pipeCollisionAttempt.Error.Code);

        var ttlDriftAttempt = await placement.PlaceAndReserveAsync(reqDifferentTtl, "shared-key", CancellationToken.None);
        Assert.False(ttlDriftAttempt.IsSuccess);
        Assert.Equal(NoeErrorCode.IdempotencyConflict, ttlDriftAttempt.Error.Code);
    }

    [Fact]
    public async Task R_REVPN_M13_SqlitePlacementStore_RolledBackFirstTransaction_DoesNotPoisonSchemaInitialized()
    {
        await using var conn = new SqliteConnection("Data Source=:memory:");
        await conn.OpenAsync();

        var executor = new FailFirstCommitSqliteWriteExecutor(conn);
        using var store = new SqlitePlacementStore(executor);

        // First call executes DDL inside a transaction that rolls back and throws
        await Assert.ThrowsAsync<IOException>(() => store.ListActiveAsync(FixedNow, CancellationToken.None).AsTask());

        // Confirm placement_reservation_meta was rolled back and does NOT exist yet
        await using (var checkCmd = conn.CreateCommand())
        {
            checkCmd.CommandText = "SELECT 1 FROM sqlite_master WHERE type='table' AND name='placement_reservation_meta';";
            Assert.Null(await checkCmd.ExecuteScalarAsync());
        }

        // Second call MUST re-run schema initialization and succeed cleanly!
        IReadOnlyList<StoredPlacementReservation> active = await store.ListActiveAsync(FixedNow, CancellationToken.None);
        Assert.Empty(active);

        await using (var checkCmd2 = conn.CreateCommand())
        {
            checkCmd2.CommandText = "SELECT 1 FROM sqlite_master WHERE type='table' AND name='placement_reservation_meta';";
            Assert.NotNull(await checkCmd2.ExecuteScalarAsync());
        }
    }

    [Fact]
    public async Task R_REVPN_M15_PlacementScorer_RejectsSlotAndRamIntegerOverflowAndNonFiniteDisk()
    {
        var time = new FakeTimeProvider(FixedNow);
        var inventory = new InMemoryPlacementInventory();
        inventory.UpsertSandbox(new SandboxPlacementCandidate(
            CreateSandboxInfo("sbx-overflow", shape: SandboxShape.Small4x16, diskGb: 40),
            CreateMetrics(vcpus: 4, activeTurns: 1, memPct: 10.0, freeDiskGiB: 30.0)));

        using var store = new InMemoryPlacementStore();
        var placement = new SandboxPlacementService(new SandboxPlacementOptions(), inventory, store, timeProvider: time);

        // Seed 1 active reservation with 1 slot + 512 MB RAM so 1 + int.MaxValue and 512 + long.MaxValue would wrap negative
        var seed = await placement.PlaceAndReserveAsync(
            CreateRequest(threadId: "thr-seed", turnSlots: 1, ramMb: 512, diskGrowthGiB: 1.0),
            CancellationToken.None);
        Assert.True(seed.IsSuccess);
        Assert.True(seed.Value.IsPlaced);

        // 1 + int.MaxValue slots MUST be rejected (not placed on existing sandbox or new sandbox)
        var slotOverflow = await placement.PlaceAndReserveAsync(
            CreateRequest(threadId: "thr-slot-ovf", turnSlots: int.MaxValue, ramMb: 512, diskGrowthGiB: 1.0),
            CancellationToken.None);
        Assert.True(slotOverflow.IsSuccess);
        Assert.False(slotOverflow.Value.IsPlaced);

        // 512 + long.MaxValue RAM MUST be rejected
        var ramOverflow = await placement.PlaceAndReserveAsync(
            CreateRequest(threadId: "thr-ram-ovf", turnSlots: 1, ramMb: long.MaxValue, diskGrowthGiB: 1.0),
            CancellationToken.None);
        Assert.True(ramOverflow.IsSuccess);
        Assert.False(ramOverflow.Value.IsPlaced);

        // Non-finite disk growth MUST fail validation
        var nanDisk = await placement.PlaceAndReserveAsync(
            CreateRequest(threadId: "thr-nan-disk", turnSlots: 1, ramMb: 512, diskGrowthGiB: double.NaN),
            CancellationToken.None);
        Assert.False(nanDisk.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, nanDisk.Error.Code);
    }

    private sealed class FailFirstCommitSqliteWriteExecutor(SqliteConnection connection) : ISqliteWriteExecutor
    {
        private int _calls;

        public async ValueTask<T> ExecuteAsync<T>(Func<IWriteUnit, CancellationToken, ValueTask<T>> operation, CancellationToken ct = default)
        {
            int attempt = Interlocked.Increment(ref _calls);
            await using var tx = connection.BeginTransaction(deferred: false);
            var unit = new SimpleWriteUnit(connection, tx);
            T result = await operation(unit, ct);
            if (attempt == 1)
            {
                await tx.RollbackAsync(ct);
                throw new IOException("Simulated first-transaction commit failure after DDL.");
            }

            await tx.CommitAsync(ct);
            return result;
        }
    }

    private sealed class BarrierBeforeCommitPlacementStore(IPlacementStore inner, Action onBeforeCommit) : IPlacementStore
    {
        public ValueTask<T> ExecuteAtomicAsync<T>(Func<CancellationToken, ValueTask<T>> operation, CancellationToken ct) =>
            inner.ExecuteAtomicAsync(operation, ct);

        public ValueTask<IReadOnlyList<StoredPlacementReservation>> ReclaimExpiredAsync(DateTimeOffset nowUtc, CancellationToken ct) =>
            inner.ReclaimExpiredAsync(nowUtc, ct);

        public ValueTask<StoredPlacementReservation?> TryGetActiveByIdempotencyKeyAsync(string idempotencyKey, DateTimeOffset nowUtc, CancellationToken ct) =>
            inner.TryGetActiveByIdempotencyKeyAsync(idempotencyKey, nowUtc, ct);

        public ValueTask<StoredPlacementReservation?> TryGetByIdAsync(LeaseId reservationId, CancellationToken ct) =>
            inner.TryGetByIdAsync(reservationId, ct);

        public ValueTask<IReadOnlyList<StoredPlacementReservation>> ListActiveAsync(DateTimeOffset nowUtc, CancellationToken ct) =>
            inner.ListActiveAsync(nowUtc, ct);

        public ValueTask<IReadOnlyList<StoredPlacementReservation>> ListActiveForSandboxAsync(SandboxId sandboxId, DateTimeOffset nowUtc, CancellationToken ct) =>
            inner.ListActiveForSandboxAsync(sandboxId, nowUtc, ct);

        public ValueTask<IReadOnlyList<StoredPlacementReservation>> ListActiveForHostAsync(PeerId hostPeerId, DateTimeOffset nowUtc, CancellationToken ct) =>
            inner.ListActiveForHostAsync(hostPeerId, nowUtc, ct);

        public ValueTask<bool> TryCommitAsync(StoredPlacementReservation record, DateTimeOffset nowUtc, CancellationToken ct)
        {
            onBeforeCommit();
            return inner.TryCommitAsync(record, nowUtc, ct);
        }

        public ValueTask<StoredPlacementReservation?> ReleaseAsync(LeaseId reservationId, DateTimeOffset releasedAtUtc, CancellationToken ct) =>
            inner.ReleaseAsync(reservationId, releasedAtUtc, ct);

        public ValueTask<bool> ExtendAsync(LeaseId reservationId, TimeSpan additionalTtl, DateTimeOffset nowUtc, CancellationToken ct) =>
            inner.ExtendAsync(reservationId, additionalTtl, nowUtc, ct);

        public ValueTask<bool> TryExtendExactAsync(
            LeaseId reservationId,
            DateTimeOffset expectedExpiresAtUtc,
            DateTimeOffset newExpiresAtUtc,
            DateTimeOffset nowUtc,
            CancellationToken ct) =>
            inner.TryExtendExactAsync(reservationId, expectedExpiresAtUtc, newExpiresAtUtc, nowUtc, ct);
    }

    private sealed class BarrierBeforeExtendPlacementStore(IPlacementStore inner, Action onBeforeExtend) : IPlacementStore
    {
        public ValueTask<T> ExecuteAtomicAsync<T>(Func<CancellationToken, ValueTask<T>> operation, CancellationToken ct) =>
            inner.ExecuteAtomicAsync(operation, ct);

        public ValueTask<IReadOnlyList<StoredPlacementReservation>> ReclaimExpiredAsync(DateTimeOffset nowUtc, CancellationToken ct) =>
            inner.ReclaimExpiredAsync(nowUtc, ct);

        public ValueTask<StoredPlacementReservation?> TryGetActiveByIdempotencyKeyAsync(string idempotencyKey, DateTimeOffset nowUtc, CancellationToken ct) =>
            inner.TryGetActiveByIdempotencyKeyAsync(idempotencyKey, nowUtc, ct);

        public ValueTask<StoredPlacementReservation?> TryGetByIdAsync(LeaseId reservationId, CancellationToken ct) =>
            inner.TryGetByIdAsync(reservationId, ct);

        public ValueTask<IReadOnlyList<StoredPlacementReservation>> ListActiveAsync(DateTimeOffset nowUtc, CancellationToken ct) =>
            inner.ListActiveAsync(nowUtc, ct);

        public ValueTask<IReadOnlyList<StoredPlacementReservation>> ListActiveForSandboxAsync(SandboxId sandboxId, DateTimeOffset nowUtc, CancellationToken ct) =>
            inner.ListActiveForSandboxAsync(sandboxId, nowUtc, ct);

        public ValueTask<IReadOnlyList<StoredPlacementReservation>> ListActiveForHostAsync(PeerId hostPeerId, DateTimeOffset nowUtc, CancellationToken ct) =>
            inner.ListActiveForHostAsync(hostPeerId, nowUtc, ct);

        public ValueTask<bool> TryCommitAsync(StoredPlacementReservation record, DateTimeOffset nowUtc, CancellationToken ct) =>
            inner.TryCommitAsync(record, nowUtc, ct);

        public ValueTask<StoredPlacementReservation?> ReleaseAsync(LeaseId reservationId, DateTimeOffset releasedAtUtc, CancellationToken ct) =>
            inner.ReleaseAsync(reservationId, releasedAtUtc, ct);

        public ValueTask<bool> ExtendAsync(LeaseId reservationId, TimeSpan additionalTtl, DateTimeOffset nowUtc, CancellationToken ct) =>
            inner.ExtendAsync(reservationId, additionalTtl, nowUtc, ct);

        public ValueTask<bool> TryExtendExactAsync(
            LeaseId reservationId,
            DateTimeOffset expectedExpiresAtUtc,
            DateTimeOffset newExpiresAtUtc,
            DateTimeOffset nowUtc,
            CancellationToken ct)
        {
            onBeforeExtend();
            return inner.TryExtendExactAsync(reservationId, expectedExpiresAtUtc, newExpiresAtUtc, nowUtc, ct);
        }
    }

    private sealed class RecordingPlacementCompensationSink : IPlacementCompensationSink
    {
        public List<PlacementBudgetCompensationFailure> Failures { get; } = [];

        public ValueTask OnBudgetRollbackFailedAsync(PlacementBudgetCompensationFailure failure, CancellationToken ct)
        {
            Failures.Add(failure);
            return ValueTask.CompletedTask;
        }
    }
}
