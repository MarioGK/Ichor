using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Sandboxes;
using Noe.Data.Writers;
using Noe.Primitives;
using Noe.Sandboxes.Budget;

namespace Noe.UnitTests.Sandboxes;

public sealed class SandboxBudgetTests
{
    private static readonly DateTimeOffset AprilStartUtc = new(2026, 4, 1, 0, 0, 0, TimeSpan.Zero);

    private static SandboxPoolConfig CreateDefaultPool(int diskGb = SandboxDefaults.DefaultDiskGb) =>
        new(
            Name: "default",
            RuntimeType: SandboxPoolType.Default,
            Region: "us",
            Shape: SandboxShape.Small4x16,
            DiskGb: diskGb);

    private static SandboxPoolConfig CreateVmPool(int diskGb = SandboxDefaults.VmMaxDiskGb) =>
        new(
            Name: "vm",
            RuntimeType: SandboxPoolType.Vm,
            Region: "eu",
            Shape: SandboxShape.Medium4x32,
            DiskGb: diskGb);

    private static BudgetReservationRequest CreateRequest(
        decimal reservedUsd,
        TimeSpan? ttl = null,
        ProjectId? projectId = null,
        ThreadId? threadId = null,
        SandboxId? sandboxId = null,
        string purpose = "turn") =>
        new(
            ProjectId: projectId ?? ProjectId.New(),
            ThreadId: threadId ?? ThreadId.New(),
            SandboxId: sandboxId ?? SandboxId.New(),
            ReservedUsd: reservedUsd,
            Ttl: ttl ?? TimeSpan.FromMinutes(15),
            AuthorityTerm: new AuthorityTerm(1),
            Purpose: purpose);

    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (File.Exists(Path.Combine(dir.FullName, "Noe.slnx")))
                return dir.FullName;
            dir = dir.Parent;
        }

        throw new InvalidOperationException("Could not locate Noe repository root containing Noe.slnx.");
    }

    [Fact]
    public void ExactPricingMath_DefaultPoolDiskSnapshotsAndVmDiskAreAccurate()
    {
        var time = new FakeTimeProvider(AprilStartUtc);
        var service = new SandboxBudgetService(timeProvider: time);

        // Verified constants: $0.08/GB-mo for both attached disks and stored snapshots, $14.40/mo default compute.
        Assert.Equal(0.08m, SandboxDefaults.DiskUsdPerGbMonth);
        Assert.Equal(0.08m, SandboxDefaults.SnapshotUsdPerGbMonth);
        Assert.Equal(14.40m, SandboxDefaults.DefaultPoolComputeUsdPerMonth);

        // default 4x16 + platform default 12 GB disk = $14.40 + $0.96 = $15.36/mo
        var default12Gb = service.EstimateMonthlyCost(CreateDefaultPool(diskGb: 12));
        Assert.Equal(14.40m, default12Gb.ComputeUsd);
        Assert.Equal(0.96m, default12Gb.DiskUsd);
        Assert.Equal(0m, default12Gb.SnapshotUsd);
        Assert.Equal(15.36m, default12Gb.TotalUsd);

        // default 4x16 + Noe default 40 GB disk = $14.40 + $3.20 = $17.60/mo
        var default40Gb = service.EstimateMonthlyCost(CreateDefaultPool(diskGb: 40));
        Assert.Equal(14.40m, default40Gb.ComputeUsd);
        Assert.Equal(3.20m, default40Gb.DiskUsd);
        Assert.Equal(17.60m, default40Gb.TotalUsd);

        // Fully asleep default 4x16 + 40 GB disk = $3.20/mo disk only
        var asleep40Gb = service.EstimateMonthlyCost(CreateDefaultPool(diskGb: 40), awakeFraction: 0m);
        Assert.Equal(0m, asleep40Gb.ComputeUsd);
        Assert.Equal(3.20m, asleep40Gb.DiskUsd);
        Assert.Equal(3.20m, asleep40Gb.TotalUsd);

        // 100 GB VM disk = $8.00/mo
        var vm100Gb = service.EstimateMonthlyCost(CreateVmPool(diskGb: 100));
        Assert.Equal(8.00m, vm100Gb.DiskUsd);
        Assert.Equal(8.00m, SandboxCostCalculator.ComputeMonthlyDiskUsd(100));

        // Snapshots at $0.08/GB-mo (12 GB = $0.96/mo; 100 GB = $8.00/mo)
        Assert.Equal(0.96m, SandboxCostCalculator.ComputeMonthlySnapshotUsd(12m));
        Assert.Equal(8.00m, SandboxCostCalculator.ComputeMonthlySnapshotUsd(100m));

        // §10.2 worked example: 3 default sandboxes awake 8h/day (1/3) + 3x40 GB disk + 12 GB snapshots
        var perSandbox = service.EstimateMonthlyCost(CreateDefaultPool(40), awakeFraction: 1m / 3m, snapshotGb: 4m);
        decimal threeSandboxesTotal = perSandbox.TotalUsd * 3m;
        Assert.Equal(14.40m, perSandbox.ComputeUsd * 3m);
        Assert.Equal(9.60m, perSandbox.DiskUsd * 3m);
        Assert.Equal(0.96m, perSandbox.SnapshotUsd * 3m);
        Assert.Equal(24.96m, threeSandboxesTotal);
    }

    [Theory]
    [InlineData(-10, 1)]
    [InlineData(0, 1)]
    [InlineData(1, -10)]
    [InlineData(1, 0)]
    public void ResolveMonthlyComputeRate_RejectsNonPositiveShapesEvenWithConfiguredRate(int vCpus, int memoryGb)
    {
        var pool = CreateDefaultPool() with { Shape = new SandboxShape(vCpus, memoryGb) };
        Assert.Throws<ArgumentOutOfRangeException>(() => SandboxCostCalculator.ResolveMonthlyComputeRateUsd(pool));
        Assert.Throws<ArgumentOutOfRangeException>(() => SandboxCostCalculator.ResolveMonthlyComputeRateUsd(
            pool with { EstimatedComputeUsdPerMonth = 1m }));
    }

    [Theory]
    // default (gVisor, 1x compute): $0.80/vCPU-mo + $0.70/GB-RAM-mo
    [InlineData(SandboxPoolType.Default, "us", 2, 4, 4, "4.40", "4.72")]
    [InlineData(SandboxPoolType.Default, "us", 4, 8, 6, "8.80", "9.28")]
    [InlineData(SandboxPoolType.Default, "us", 4, 16, 12, "14.40", "15.36")]
    [InlineData(SandboxPoolType.Default, "us", 4, 16, 40, "14.40", "17.60")]
    [InlineData(SandboxPoolType.Default, "us", 4, 32, 24, "25.60", "27.52")]
    [InlineData(SandboxPoolType.Default, "us", 4, 32, 40, "25.60", "28.80")]
    // vm (KVM, 2.5x compute)
    [InlineData(SandboxPoolType.Vm, "eu", 2, 4, 4, "11.00", "11.32")]
    [InlineData(SandboxPoolType.Vm, "eu", 2, 8, 6, "18.00", "18.48")]
    [InlineData(SandboxPoolType.Vm, "eu", 4, 8, 6, "22.00", "22.48")]
    [InlineData(SandboxPoolType.Vm, "eu", 4, 16, 12, "36.00", "36.96")]
    [InlineData(SandboxPoolType.Vm, "eu", 4, 32, 24, "64.00", "65.92")]
    [InlineData(SandboxPoolType.Vm, "eu", 4, 32, 40, "64.00", "67.20")]
    [InlineData(SandboxPoolType.Vm, "eu", 4, 32, 100, "64.00", "72.00")]
    [InlineData(SandboxPoolType.Vm, "eu", 8, 32, 24, "72.00", "73.92")]
    [InlineData(SandboxPoolType.Vm, "eu", 8, 64, 48, "128.00", "131.84")]
    [InlineData(SandboxPoolType.Vm, "eu", 8, 64, 100, "128.00", "136.00")]
    // performance (dedicated-core KVM, 4x compute)
    [InlineData(SandboxPoolType.Performance, "eu", 2, 4, 4, "17.60", "17.92")]
    [InlineData(SandboxPoolType.Performance, "eu", 4, 8, 6, "35.20", "35.68")]
    [InlineData(SandboxPoolType.Performance, "eu", 4, 16, 12, "57.60", "58.56")]
    [InlineData(SandboxPoolType.Performance, "eu", 4, 32, 24, "102.40", "104.32")]
    [InlineData(SandboxPoolType.Performance, "eu", 8, 64, 48, "204.80", "208.64")]
    [InlineData(SandboxPoolType.Performance, "eu", 8, 64, 100, "204.80", "212.80")]
    public void ResolveMonthlyComputeRateAndEstimate_MatchesVerifiedAgent37PricingMatrix(
        SandboxPoolType runtimeType,
        string region,
        int vcpus,
        int memoryGb,
        int diskGb,
        string expectedComputeUsd,
        string expectedTotalUsd)
    {
        var pool = new SandboxPoolConfig(
            Name: $"{runtimeType}-{vcpus}x{memoryGb}",
            RuntimeType: runtimeType,
            Region: region,
            Shape: new SandboxShape(vcpus, memoryGb),
            DiskGb: diskGb);

        decimal expectedCompute = decimal.Parse(expectedComputeUsd, System.Globalization.CultureInfo.InvariantCulture);
        decimal expectedTotal = decimal.Parse(expectedTotalUsd, System.Globalization.CultureInfo.InvariantCulture);
        decimal expectedDisk = Math.Round(diskGb * 0.08m, SandboxCostCalculator.MonthlyDecimalPlaces, MidpointRounding.AwayFromZero);

        Assert.Equal(expectedCompute, SandboxCostCalculator.ResolveMonthlyComputeRateUsd(pool));

        var estimate = SandboxCostCalculator.EstimateMonthlyCost(pool);
        Assert.Equal(expectedCompute, estimate.ComputeUsd);
        Assert.Equal(expectedDisk, estimate.DiskUsd);
        Assert.Equal(0m, estimate.SnapshotUsd);
        Assert.Equal(expectedTotal, estimate.TotalUsd);
    }

    [Fact]
    public void BudgetSourceDirectory_ContainsNoLegacyZeroPointZeroNineRateAnywhere()
    {
        string budgetDir = Path.Combine(FindRepoRoot(), "src", "Noe.Sandboxes", "Budget");
        Assert.True(Directory.Exists(budgetDir), $"Expected budget directory at {budgetDir}");

        string[] files = Directory.GetFiles(budgetDir, "*.cs", SearchOption.AllDirectories);
        Assert.NotEmpty(files);

        string forbiddenDollarRate = "$" + "0.09";
        string forbiddenLiteral = "0.0" + "9";

        foreach (string file in files)
        {
            string content = File.ReadAllText(file);
            Assert.DoesNotContain(forbiddenDollarRate, content, StringComparison.Ordinal);
            Assert.DoesNotContain(forbiddenLiteral, content, StringComparison.Ordinal);
        }
    }

    [Fact]
    public async Task ProratedAccrualAndPlacement_UsesExactDecimalArithmeticAcrossMonthLengths()
    {
        // April 2026 has 30 days = 720 hours.
        var aprilTime = new FakeTimeProvider(AprilStartUtc);
        var aprilService = new SandboxBudgetService(timeProvider: aprilTime);
        var sandboxId = SandboxId.New();
        var snapshotId = SnapshotId.New();

        // Full 30-day month placement estimate for default 4x16 + 40 GB + 12 GB snapshot
        var fullAprilEstimate = await aprilService.EstimatePlacementAsync(
            CreateDefaultPool(40),
            TimeSpan.FromDays(30),
            snapshotGb: 12m,
            estimatedTokenUsd: 1.25m);
        Assert.Equal(14.40m, fullAprilEstimate.ComputeUsd);
        Assert.Equal(3.20m, fullAprilEstimate.DiskUsd);
        Assert.Equal(0.96m, fullAprilEstimate.SnapshotUsd);
        Assert.Equal(1.25m, fullAprilEstimate.TokenUsd);
        Assert.Equal(19.81m, fullAprilEstimate.TotalUsd);

        // Half-month (360h / 720h = 0.5) disk + snapshot accrual
        var diskAccrual = await aprilService.RecordDiskAccrualAsync(sandboxId, diskGb: 40, elapsed: TimeSpan.FromHours(360));
        var snapAccrual = await aprilService.RecordSnapshotAccrualAsync(snapshotId, snapshotGb: 12m, elapsed: TimeSpan.FromHours(360), sandboxId);
        var snapByBytes = await aprilService.RecordSnapshotAccrualByBytesAsync(snapshotId, storedBytes: 12_000_000_000L, elapsed: TimeSpan.FromHours(360), sandboxId);
        Assert.Equal(1.60m, diskAccrual.DiskUsd);
        Assert.Equal(0.48m, snapAccrual.SnapshotUsd);
        Assert.Equal(0.48m, snapByBytes.SnapshotUsd);

        var snap = await aprilService.GetSnapshotAsync();
        Assert.Equal(1.60m, snap.AccruedDiskUsd);
        Assert.Equal(0.96m, snap.AccruedSnapshotUsd);

        // Leap February 2028 has 29 days = 696 hours; 348 hours = exact 0.5 of month.
        var leapFebTime = new FakeTimeProvider(new DateTimeOffset(2028, 2, 1, 0, 0, 0, TimeSpan.Zero));
        var leapFebService = new SandboxBudgetService(timeProvider: leapFebTime);
        var halfLeapDisk = await leapFebService.RecordDiskAccrualAsync(sandboxId, diskGb: 100, elapsed: TimeSpan.FromHours(348));
        Assert.Equal(4.00m, halfLeapDisk.DiskUsd); // 100 GB * $0.08 * (348 / 696) = $4.00 exact

        // January 2026 has 31 days = 744 hours; 744 hours = exact 1.0 of month.
        var janTime = new FakeTimeProvider(new DateTimeOffset(2026, 1, 15, 0, 0, 0, TimeSpan.Zero));
        var janService = new SandboxBudgetService(timeProvider: janTime);
        var fullJanCompute = await janService.RecordComputeAccrualAsync(sandboxId, CreateDefaultPool(40), TimeSpan.FromHours(744));
        Assert.Equal(14.40m, fullJanCompute.ComputeUsd);
    }

    [Fact]
    public async Task AlertFailures_DoNotHideCommittedReservationOrSettlement()
    {
        var sink = new ThrowingAlertSink();
        var service = new SandboxBudgetService(new SandboxBudgetPolicy(MonthlyBudgetUsd: 60m),
            timeProvider: new FakeTimeProvider(AprilStartUtc), alertSink: sink);
        List<BudgetAlertKind> observed = [];
        service.BudgetAlertRaised += _ => throw new InvalidOperationException("subscriber failed");
        service.BudgetAlertRaised += alert => observed.Add(alert.Kind);

        var reservation = await service.ReserveAsync(CreateRequest(50m));
        Assert.True(reservation.IsSuccess);
        var id = reservation.Value.ReservationId;
        Assert.Equal(id, Assert.Single(await service.GetActiveReservationsAsync()).ReservationId);
        Assert.Equal(BudgetAlertKind.SoftCapWarning, Assert.Single(sink.Attempts));

        var settled = await service.SettleAsync(id, 60m);
        Assert.True(settled.IsSuccess);
        Assert.Equal(id, settled.Value.ReservationId);
        Assert.Equal(60m, settled.Value.Snapshot.TotalAccruedUsd);
        Assert.Empty(await service.GetActiveReservationsAsync());
        Assert.Equal([BudgetAlertKind.SoftCapWarning, BudgetAlertKind.DispatchCapReached], sink.Attempts);
        Assert.Equal(sink.Attempts, observed);
    }

    private sealed class ThrowingAlertSink : IBudgetAlertSink
    {
        public List<BudgetAlertKind> Attempts { get; } = [];

        public ValueTask OnBudgetAlertAsync(BudgetAlertEvent alert, CancellationToken ct)
        {
            Attempts.Add(alert.Kind);
            return ValueTask.FromException(new IOException("alert delivery failed"));
        }
    }

    [Fact]
    public async Task SoftCapWarning_Vs_HardDispatchCapDenial_AndEmergencyLifecycleBypass()
    {
        var time = new FakeTimeProvider(AprilStartUtc);
        var policy = new SandboxBudgetPolicy(MonthlyBudgetUsd: 60m, SoftCapPercent: 80, DispatchCapPercent: 100);
        var sink = new RecordingAlertSink();
        var raisedEvents = new List<BudgetAlertEvent>();

        var service = new SandboxBudgetService(policy, timeProvider: time, alertSink: sink);
        service.BudgetAlertRaised += raisedEvents.Add;

        // 1. Below soft cap ($40 / $60 = 66.7%) -> Allowed (Nominal), no warning.
        var d1 = await service.ReserveWithDecisionAsync(CreateRequest(40m, purpose: "initial-work"));
        Assert.Equal(BudgetReservationDecisionKind.Allowed, d1.Decision);
        Assert.Equal(SandboxBudgetState.Nominal, d1.BudgetState);
        Assert.True(d1.IsHealthy);
        Assert.Null(d1.WarningMessage);
        Assert.Empty(raisedEvents);

        // 2. Cross soft cap ($40 + $10 = $50 >= $48, < $60) -> AllowedWithWarning (SoftCapReached) + alert fired.
        var d2 = await service.ReserveWithDecisionAsync(CreateRequest(10m, purpose: "soft-cap-work"));
        Assert.Equal(BudgetReservationDecisionKind.AllowedWithWarning, d2.Decision);
        Assert.Equal(SandboxBudgetState.SoftCapReached, d2.BudgetState);
        Assert.NotNull(d2.WarningMessage);
        Assert.Single(raisedEvents);
        Assert.Equal(BudgetAlertKind.SoftCapWarning, raisedEvents[0].Kind);
        Assert.True(raisedEvents[0].IsThresholdCrossing);
        Assert.Single(sink.Events);

        // 3. Exceed dispatch cap ($50 + $11 = $61 > $60) -> Denied (DispatchCapReached, BudgetExceeded).
        var d3 = await service.ReserveWithDecisionAsync(
            CreateRequest(11m, purpose: "create-sandbox"),
            new BudgetReservationOptions(OperationKind: BudgetOperationKind.CreateSandbox));
        Assert.Equal(BudgetReservationDecisionKind.Denied, d3.Decision);
        Assert.Equal(SandboxBudgetState.DispatchCapReached, d3.BudgetState);
        Assert.Null(d3.Reservation);
        Assert.Equal(NoeErrorCode.BudgetExceeded, d3.Error!.Code);

        // Fill remaining headroom up to exact 100% ($50 + $10 = $60).
        var d4 = await service.ReserveWithDecisionAsync(CreateRequest(10m, purpose: "fill-to-cap"));
        Assert.Equal(BudgetReservationDecisionKind.AllowedWithWarning, d4.Decision);
        Assert.Equal(SandboxBudgetState.DispatchCapReached, d4.BudgetState);
        Assert.Equal(0m, d4.Snapshot.RemainingDispatchBudgetUsd);

        // 4. At 100%: new sandbox creates, wakes, and turns are blocked (even for $0.01 or $0).
        Assert.False(await service.CanDispatchOperationAsync(BudgetOperationKind.CreateSandbox, 1m));
        Assert.False(await service.CanDispatchOperationAsync(BudgetOperationKind.WakeSandbox, 0.50m));
        Assert.False(await service.CanDispatchOperationAsync(BudgetOperationKind.RunTurn, 0m));

        var deniedWake = await service.ReserveAsync(
            CreateRequest(0.50m, purpose: "wake-sandbox"),
            new BudgetReservationOptions(OperationKind: BudgetOperationKind.WakeSandbox));
        Assert.False(deniedWake.IsSuccess);
        Assert.Equal(NoeErrorCode.BudgetExceeded, deniedWake.Error.Code);

        // 5. Emergency evacuation, deletion, and sleep are NEVER blocked even at/above 100%!
        Assert.True(await service.CanDispatchOperationAsync(BudgetOperationKind.EvacuateSandbox, 2m));
        Assert.True(await service.CanDispatchOperationAsync(BudgetOperationKind.DeleteSandbox, 0m));
        Assert.True(await service.CanDispatchOperationAsync(BudgetOperationKind.SleepSandbox, 0m));

        var evacDecision = await service.ReserveWithDecisionAsync(
            CreateRequest(0.25m, purpose: "emergency-evacuation"),
            BudgetReservationOptions.ForEmergency(BudgetOperationKind.EvacuateSandbox));
        Assert.True(evacDecision.IsAllowed);
        Assert.Equal(BudgetReservationDecisionKind.AllowedWithWarning, evacDecision.Decision);
        Assert.NotNull(evacDecision.Reservation);

        var deleteDecision = await service.ReserveWithDecisionAsync(
            CreateRequest(0m, purpose: "emergency-delete"),
            BudgetReservationOptions.ForEmergency(BudgetOperationKind.DeleteSandbox));
        Assert.True(deleteDecision.IsAllowed);

        var sleepDecision = await service.ReserveWithDecisionAsync(
            CreateRequest(0m, purpose: "emergency-sleep"),
            BudgetReservationOptions.ForEmergency(BudgetOperationKind.SleepSandbox));
        Assert.True(sleepDecision.IsAllowed);
    }

    [Fact]
    public async Task OptionalDeferBackgroundAtSoftCap_AllowsForegroundAndCriticalWhileDeferringBackground()
    {
        var time = new FakeTimeProvider(AprilStartUtc);
        var options = new SandboxBudgetOptions
        {
            Policy = new SandboxBudgetPolicy(MonthlyBudgetUsd: 60m, SoftCapPercent: 80, DispatchCapPercent: 100),
            DeferBackgroundAtSoftCap = true
        };
        var service = new SandboxBudgetService(options, timeProvider: time);

        // Push spend to $48 (exact 80% soft cap).
        await service.RecordAccrualAsync(new SandboxCostEstimate(48m, 0m, 0m, 0m), sandboxId: null);

        // Background work is deferred at soft cap.
        Assert.False(await service.CanDispatchOperationAsync(BudgetOperationKind.RunTurn, 1m, BudgetWorkClass.Background));
        var bgDecision = await service.ReserveWithDecisionAsync(
            CreateRequest(1m, purpose: "bg-compaction"),
            new BudgetReservationOptions(WorkClass: BudgetWorkClass.Background));
        Assert.Equal(BudgetReservationDecisionKind.Denied, bgDecision.Decision);
        Assert.Equal(NoeErrorCode.BudgetExceeded, bgDecision.Error!.Code);

        // Foreground and Critical work still allowed with warning between 80% and 100%.
        var fgDecision = await service.ReserveWithDecisionAsync(
            CreateRequest(5m, purpose: "fg-turn"),
            new BudgetReservationOptions(WorkClass: BudgetWorkClass.Foreground));
        Assert.Equal(BudgetReservationDecisionKind.AllowedWithWarning, fgDecision.Decision);

        var critDecision = await service.ReserveWithDecisionAsync(
            CreateRequest(5m, purpose: "critical-fix"),
            new BudgetReservationOptions(WorkClass: BudgetWorkClass.Critical));
        Assert.Equal(BudgetReservationDecisionKind.AllowedWithWarning, critDecision.Decision);
    }

    [Fact]
    public async Task ConcurrentReserveRace_InMemory_CannotOversubscribePast100Percent()
    {
        var time = new FakeTimeProvider(AprilStartUtc);
        var policy = new SandboxBudgetPolicy(MonthlyBudgetUsd: 60m, SoftCapPercent: 80, DispatchCapPercent: 100);
        var service = new SandboxBudgetService(policy, timeProvider: time);

        // 64 concurrent callers each trying to reserve $7.00 -> max 8 can fit ($56.00 <= $60.00).
        const int callers = 64;
        using var startBarrier = new ManualResetEventSlim(false);

        var tasks = Enumerable.Range(0, callers).Select(i => Task.Run(async () =>
        {
            startBarrier.Wait();
            return await service.ReserveAsync(CreateRequest(7m, purpose: $"race-{i}"));
        })).ToArray();

        startBarrier.Set();
        var results = await Task.WhenAll(tasks);

        int succeeded = results.Count(r => r.IsSuccess);
        int denied = results.Count(r => !r.IsSuccess && r.Error!.Code == NoeErrorCode.BudgetExceeded);

        Assert.Equal(8, succeeded);
        Assert.Equal(callers - 8, denied);

        var snapshot = await service.GetSnapshotAsync();
        Assert.Equal(56m, snapshot.ActiveReservedUsd);
        Assert.Equal(56m, snapshot.ProjectedUsd);
        Assert.True(snapshot.ProjectedUsd <= policy.DispatchCapUsd);
        Assert.Equal(4m, snapshot.RemainingDispatchBudgetUsd);
    }

    [Fact]
    public async Task IdempotentReserve_SettleReconcilesDelta_ReleaseFreesHeadroom_AndExpiryReclaims()
    {
        var time = new FakeTimeProvider(AprilStartUtc);
        var policy = new SandboxBudgetPolicy(MonthlyBudgetUsd: 60m, SoftCapPercent: 80, DispatchCapPercent: 100);
        var service = new SandboxBudgetService(policy, timeProvider: time);

        var projectId = ProjectId.New();
        var threadId = ThreadId.New();
        var sandboxId = SandboxId.New();
        var intentKey = IntentKey.New();
        var req = CreateRequest(20m, ttl: TimeSpan.FromMinutes(10), projectId: projectId, threadId: threadId, sandboxId: sandboxId);

        // 1. Idempotent reserve via explicit IntentKey does not double-count.
        var first = await service.ReserveWithDecisionAsync(req, BudgetReservationOptions.ForIntent(intentKey));
        var second = await service.ReserveWithDecisionAsync(req, BudgetReservationOptions.ForIntent(intentKey));
        Assert.True(first.IsAllowed);
        Assert.False(first.WasIdempotentReplay);
        Assert.True(second.IsAllowed);
        Assert.True(second.WasIdempotentReplay);
        Assert.Equal(first.Reservation!.ReservationId, second.Reservation!.ReservationId);

        var snap = await service.GetSnapshotAsync();
        Assert.Equal(20m, snap.ActiveReservedUsd);

        // Conflicting parameters for the same active idempotency key fail with IdempotencyConflict.
        var conflicting = await service.ReserveAsync(req with { ReservedUsd = 25m }, intentKey);
        Assert.False(conflicting.IsSuccess);
        Assert.Equal(NoeErrorCode.IdempotencyConflict, conflicting.Error.Code);

        // Idempotent reserve via ISandboxBudgetService embedded purpose key also works.
        ISandboxBudgetService iface = service;
        var ifaceKey = IntentKey.New();
        var ifaceReq = CreateRequest(10m, purpose: SandboxBudgetKeys.WithIdempotencyKey(ifaceKey, "placement"));
        var iface1 = await iface.ReserveAsync(ifaceReq, CancellationToken.None);
        var iface2 = await iface.ReserveAsync(ifaceReq, CancellationToken.None);
        Assert.True(iface1.IsSuccess);
        Assert.True(iface2.IsSuccess);
        Assert.Equal(iface1.Value.ReservationId, iface2.Value.ReservationId);
        Assert.Equal(30m, (await service.GetSnapshotAsync()).ActiveReservedUsd);

        // 2. Settle reconciles delta: reserved $20, actual $12.50 -> delta -$7.50, frees $7.50 headroom.
        var settleResult = await service.SettleAsync(
            first.Reservation.ReservationId,
            new SandboxCostEstimate(ComputeUsd: 10m, DiskUsd: 1.50m, SnapshotUsd: 0.50m, TokenUsd: 0.50m));
        Assert.True(settleResult.IsSuccess);
        Assert.Equal(20m, settleResult.Value.ReservedUsd);
        Assert.Equal(12.50m, settleResult.Value.ActualCost.TotalUsd);
        Assert.Equal(-7.50m, settleResult.Value.DeltaUsd);
        Assert.False(settleResult.Value.WasExpiredBeforeSettle);
        Assert.Equal(10m, settleResult.Value.Snapshot.ActiveReservedUsd);
        Assert.Equal(12.50m, settleResult.Value.Snapshot.TotalAccruedUsd);
        Assert.Equal(22.50m, settleResult.Value.Snapshot.ProjectedUsd);

        // Double settle returns Conflict.
        var doubleSettle = await service.SettleAsync(first.Reservation.ReservationId, 1m);
        Assert.False(doubleSettle.IsSuccess);
        Assert.Equal(NoeErrorCode.Conflict, doubleSettle.Error.Code);

        // 3. Release frees headroom immediately.
        Assert.True(await service.ReleaseAsync(iface1.Value.ReservationId));
        Assert.False(await service.ReleaseAsync(iface1.Value.ReservationId)); // idempotent false on already released
        Assert.Equal(0m, (await service.GetSnapshotAsync()).ActiveReservedUsd);

        // 4. Expired reservation is reclaimed automatically via FakeTimeProvider.
        var expiring = await service.ReserveAsync(CreateRequest(45m, ttl: TimeSpan.FromMinutes(5), purpose: "short-lived"));
        Assert.True(expiring.IsSuccess);
        Assert.Equal(45m, (await service.GetSnapshotAsync()).ActiveReservedUsd);

        // Currently projected = 12.50 + 45 = 57.50 -> requesting $10 fails before expiry.
        var blocked = await service.ReserveAsync(CreateRequest(10m));
        Assert.False(blocked.IsSuccess);
        Assert.Equal(NoeErrorCode.BudgetExceeded, blocked.Error.Code);

        // Advance past 5-minute TTL -> expired hold reclaimed automatically.
        time.Advance(TimeSpan.FromMinutes(5));
        var afterExpiry = await service.GetSnapshotAsync();
        Assert.Equal(0m, afterExpiry.ActiveReservedUsd);
        Assert.Equal(47.50m, afterExpiry.RemainingDispatchBudgetUsd);

        var nowAllowed = await service.ReserveAsync(CreateRequest(10m));
        Assert.True(nowAllowed.IsSuccess);
    }

    [Fact]
    public async Task MonthRollover_ResetsAccrualCleanly_ArchivesReconciliation_AndKeepsCommittedFloor()
    {
        var aprilEnd = new DateTimeOffset(2026, 4, 30, 23, 50, 0, TimeSpan.Zero);
        var time = new FakeTimeProvider(aprilEnd);
        var policy = new SandboxBudgetPolicy(MonthlyBudgetUsd: 60m, SoftCapPercent: 80, DispatchCapPercent: 100);
        var alerts = new List<BudgetAlertEvent>();
        var service = new SandboxBudgetService(policy, timeProvider: time);
        service.BudgetAlertRaised += alerts.Add;

        var sandboxA = SandboxId.New();
        var sandboxB = SandboxId.New();
        var snapshotA = SnapshotId.New();

        // Track committed floor: 2x40 GB disk ($6.40) + 12 GB snapshot ($0.96) = $7.36/mo
        await service.TrackSandboxDiskAsync(sandboxA, 40);
        await service.TrackSandboxDiskAsync(sandboxB, 40);
        await service.TrackSnapshotStorageAsync(snapshotA, 12m);

        // Accrue $52 in April (triggers soft cap).
        await service.RecordAccrualAsync(
            new SandboxCostEstimate(ComputeUsd: 35m, DiskUsd: 6.40m, SnapshotUsd: 0.96m, TokenUsd: 9.64m),
            sandboxA);

        // One short reservation (expires before midnight) and one in-flight reservation (spans midnight).
        var shortRes = await service.ReserveAsync(CreateRequest(3m, ttl: TimeSpan.FromMinutes(5), purpose: "expires-in-april"));
        var inFlightRes = await service.ReserveAsync(CreateRequest(4m, ttl: TimeSpan.FromMinutes(30), purpose: "spans-rollover"));
        Assert.True(shortRes.IsSuccess);
        Assert.True(inFlightRes.IsSuccess);

        var aprilSnap = await service.GetSnapshotAsync();
        Assert.Equal(AprilStartUtc, aprilSnap.PeriodStartUtc);
        Assert.Equal(new DateTimeOffset(2026, 5, 1, 0, 0, 0, TimeSpan.Zero), aprilSnap.PeriodEndUtc);
        Assert.Equal(52.00m, aprilSnap.TotalAccruedUsd);
        Assert.Equal(7.00m, aprilSnap.ActiveReservedUsd);
        Assert.Equal(7.36m, aprilSnap.CommittedMonthlyFloorUsd);
        Assert.Equal(SandboxBudgetState.SoftCapReached, aprilSnap.State);

        // Advance 15 minutes -> 2026-05-01 00:05 UTC (UTC calendar month rollover!).
        time.Advance(TimeSpan.FromMinutes(15));

        var maySnap = await service.GetSnapshotAsync();
        Assert.Equal(new DateTimeOffset(2026, 5, 1, 0, 0, 0, TimeSpan.Zero), maySnap.PeriodStartUtc);
        Assert.Equal(new DateTimeOffset(2026, 6, 1, 0, 0, 0, TimeSpan.Zero), maySnap.PeriodEndUtc);
        Assert.Equal(0m, maySnap.AccruedComputeUsd);
        Assert.Equal(0m, maySnap.AccruedDiskUsd);
        Assert.Equal(0m, maySnap.AccruedSnapshotUsd);
        Assert.Equal(0m, maySnap.AccruedTokenUsd);
        Assert.Equal(0m, maySnap.TotalAccruedUsd);

        // Expired short reservation was reclaimed; in-flight reservation stays protected; storage floor persists!
        Assert.Equal(4.00m, maySnap.ActiveReservedUsd);
        Assert.Equal(7.36m, maySnap.CommittedMonthlyFloorUsd);
        Assert.Equal(SandboxBudgetState.Nominal, maySnap.State);
        Assert.Equal(56.00m, maySnap.RemainingDispatchBudgetUsd);

        // April reconciliation was archived accurately.
        var history = await service.GetReconciliationHistoryAsync();
        var aprilRec = Assert.Single(history);
        Assert.Equal("2026-04", aprilRec.PeriodKey);
        Assert.Equal(35m, aprilRec.AccruedComputeUsd);
        Assert.Equal(6.40m, aprilRec.AccruedDiskUsd);
        Assert.Equal(0.96m, aprilRec.AccruedSnapshotUsd);
        Assert.Equal(9.64m, aprilRec.AccruedTokenUsd);
        Assert.Equal(52.00m, aprilRec.TotalAccruedUsd);
        Assert.Equal(1, aprilRec.ExpiredReservationCount);
        Assert.Equal(4.00m, aprilRec.CarryOverActiveReservedUsd);
        Assert.Contains(alerts, a => a.Kind == BudgetAlertKind.MonthRolledOver);

        // Advance another full month (all reservations expired) -> June starts completely fresh at $0.
        time.Advance(TimeSpan.FromDays(32));
        var juneSnap = await service.GetSnapshotAsync();
        Assert.Equal(new DateTimeOffset(2026, 6, 1, 0, 0, 0, TimeSpan.Zero), juneSnap.PeriodStartUtc);
        Assert.Equal(0m, juneSnap.TotalAccruedUsd);
        Assert.Equal(0m, juneSnap.ActiveReservedUsd);
        Assert.Equal(60m, juneSnap.RemainingDispatchBudgetUsd);
        Assert.Equal(7.36m, juneSnap.CommittedMonthlyFloorUsd);
    }

    [Fact]
    public async Task SqliteBudgetStore_PersistsAcrossReopen_AndPreventsConcurrentOversubscription()
    {
        string tempDir = Path.Combine(Path.GetTempPath(), $"noe-budget-test-{Guid.NewGuid():N}");
        string dbPath = Path.Combine(tempDir, "budget.db");
        Directory.CreateDirectory(tempDir);

        try
        {
            var time = new FakeTimeProvider(AprilStartUtc);
            var policy = new SandboxBudgetPolicy(MonthlyBudgetUsd: 60m, SoftCapPercent: 80, DispatchCapPercent: 100);
            var sandboxId = SandboxId.New();
            var snapshotId = SnapshotId.New();
            var intentKey = IntentKey.New();
            LeaseId reservedId;

            await using (var store = new SqliteBudgetStore(dbPath))
            {
                var service = new SandboxBudgetService(policy, store, time);
                await service.TrackSandboxDiskAsync(sandboxId, 40);
                await service.TrackSnapshotStorageAsync(snapshotId, 12m);
                await service.RecordDiskAccrualAsync(sandboxId, 40, TimeSpan.FromHours(360)); // $1.60

                var req = CreateRequest(15m, ttl: TimeSpan.FromMinutes(30), sandboxId: sandboxId, purpose: "sqlite-turn");
                var r1 = await service.ReserveAsync(req, intentKey);
                var r2 = await service.ReserveAsync(req, intentKey);
                Assert.True(r1.IsSuccess);
                Assert.True(r2.IsSuccess);
                Assert.Equal(r1.Value.ReservationId, r2.Value.ReservationId);
                reservedId = r1.Value.ReservationId;

                var snap = await service.GetSnapshotAsync();
                Assert.Equal(1.60m, snap.AccruedDiskUsd);
                Assert.Equal(15.00m, snap.ActiveReservedUsd);
                Assert.Equal(4.16m, snap.CommittedMonthlyFloorUsd); // $3.20 + $0.96
            }

            // Reopen fresh SqliteBudgetStore against the same file -> state is preserved verbatim.
            await using (var reopenedStore = new SqliteBudgetStore(dbPath))
            {
                var service = new SandboxBudgetService(policy, reopenedStore, time);
                var snap = await service.GetSnapshotAsync();
                Assert.Equal(1.60m, snap.AccruedDiskUsd);
                Assert.Equal(15.00m, snap.ActiveReservedUsd);
                Assert.Equal(4.16m, snap.CommittedMonthlyFloorUsd);

                // Settle persisted reservation ($15 reserved -> $10 actual -> $11.60 total accrued, $0 reserved).
                var settled = await service.SettleAsync(reservedId, 10m, BudgetCostCategory.Compute);
                Assert.True(settled.IsSuccess);
                Assert.Equal(-5m, settled.Value.DeltaUsd);
                Assert.Equal(11.60m, settled.Value.Snapshot.TotalAccruedUsd);
                Assert.Equal(0m, settled.Value.Snapshot.ActiveReservedUsd);

                // Concurrent race on SQLite store cannot exceed remaining $48.40 headroom.
                var tasks = Enumerable.Range(0, 20)
                    .Select(i => service.ReserveAsync(CreateRequest(10m, purpose: $"sql-race-{i}")).AsTask())
                    .ToArray();
                var results = await Task.WhenAll(tasks);

                Assert.Equal(4, results.Count(r => r.IsSuccess)); // 4 * $10 = $40 <= $48.40
                var postRace = await service.GetSnapshotAsync();
                Assert.Equal(51.60m, postRace.ProjectedUsd);
                Assert.True(postRace.ProjectedUsd <= policy.DispatchCapUsd);
            }
        }
        finally
        {
            if (Directory.Exists(tempDir))
                Directory.Delete(tempDir, recursive: true);
        }
    }

    [Fact]
    public async Task SqliteBudgetStore_IntegratesWithMainSqliteWriterActor()
    {
        string tempDir = Path.Combine(Path.GetTempPath(), $"noe-budget-writer-{Guid.NewGuid():N}");
        string dbPath = Path.Combine(tempDir, "noe.db");
        Directory.CreateDirectory(tempDir);

        try
        {
            var time = new FakeTimeProvider(AprilStartUtc);
            var notifier = new CommitNotifier();
            await using var writer = new MainSqliteWriterActor(dbPath, notifier);
            var store = new SqliteBudgetStore(writer);
            var service = new SandboxBudgetService(new SandboxBudgetPolicy(MonthlyBudgetUsd: 60m), store, time);

            var res = await service.ReserveAsync(CreateRequest(12m, purpose: "writer-actor-turn"));
            Assert.True(res.IsSuccess);

            var settled = await service.SettleAsync(res.Value.ReservationId, 9.50m, BudgetCostCategory.Compute);
            Assert.True(settled.IsSuccess);
            Assert.Equal(9.50m, settled.Value.Snapshot.AccruedComputeUsd);
            Assert.Equal(0m, settled.Value.Snapshot.ActiveReservedUsd);
        }
        finally
        {
            if (Directory.Exists(tempDir))
                Directory.Delete(tempDir, recursive: true);
        }
    }

    [Fact]
    public async Task ServiceCollectionExtensions_RegisterBudgetServiceAndPolicyCleanly()
    {
        var time = new FakeTimeProvider(AprilStartUtc);
        var services = new ServiceCollection();
        services.AddSingleton<TimeProvider>(time);
        services.AddNoeSandboxBudget(new Agent37ProviderOptions(MonthlyBudgetUsd: 75m, SoftCapPercent: 75));

        await using var provider = services.BuildServiceProvider();
        var iface = provider.GetRequiredService<ISandboxBudgetService>();
        var concrete = provider.GetRequiredService<SandboxBudgetService>();

        Assert.Same(concrete, iface);
        Assert.Equal(75m, concrete.Policy.MonthlyBudgetUsd);
        Assert.Equal(75, concrete.Policy.SoftCapPercent);
        Assert.Equal(0.08m, concrete.Policy.DiskUsdPerGbMonth);
        Assert.Equal(0.08m, concrete.Policy.SnapshotUsdPerGbMonth);

        var snapshot = await iface.GetSnapshotAsync(CancellationToken.None);
        Assert.Equal(75m, snapshot.RemainingDispatchBudgetUsd);
        Assert.Equal(SandboxBudgetState.Nominal, snapshot.State);
    }

    [Fact]
    public async Task OverrunAndExpiredSettle_IdempotencyReuseAfterExpiry_AndValidationFailures()
    {
        var time = new FakeTimeProvider(AprilStartUtc);
        var policy = new SandboxBudgetPolicy(MonthlyBudgetUsd: 60m, SoftCapPercent: 80, DispatchCapPercent: 100);
        var service = new SandboxBudgetService(policy, timeProvider: time);

        // Invalid request fails validation without consuming headroom.
        var invalidRes = await service.ReserveAsync(CreateRequest(-1m));
        Assert.False(invalidRes.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, invalidRes.Error.Code);

        var zeroTtl = await service.ReserveAsync(CreateRequest(5m, ttl: TimeSpan.Zero));
        Assert.False(zeroTtl.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, zeroTtl.Error.Code);

        // Overrun settlement: reserved $5, actual $7.25 -> delta +$2.25 accurately recorded.
        var key = IntentKey.New();
        var r1 = await service.ReserveAsync(CreateRequest(5m, ttl: TimeSpan.FromMinutes(10)), key);
        Assert.True(r1.IsSuccess);
        var overrun = await service.SettleAsync(r1.Value.ReservationId, 7.25m, BudgetCostCategory.Token);
        Assert.True(overrun.IsSuccess);
        Assert.Equal(2.25m, overrun.Value.DeltaUsd);
        Assert.Equal(7.25m, overrun.Value.Snapshot.AccruedTokenUsd);
        Assert.Equal(0m, overrun.Value.Snapshot.ActiveReservedUsd);

        // After settling, same key can be reused for a new reservation without colliding.
        var r2 = await service.ReserveAsync(CreateRequest(4m, ttl: TimeSpan.FromMinutes(5)), key);
        Assert.True(r2.IsSuccess);
        Assert.NotEqual(r1.Value.ReservationId, r2.Value.ReservationId);

        // Let r2 expire, then settle late so actual spend is never lost.
        time.Advance(TimeSpan.FromMinutes(10));
        var lateSettle = await service.SettleAsync(r2.Value.ReservationId, 3.50m, BudgetCostCategory.Compute);
        Assert.True(lateSettle.IsSuccess);
        Assert.True(lateSettle.Value.WasExpiredBeforeSettle);
        Assert.Equal(3.50m, lateSettle.Value.Snapshot.AccruedComputeUsd);
        Assert.Equal(10.75m, lateSettle.Value.Snapshot.TotalAccruedUsd);
        Assert.Equal(0m, lateSettle.Value.Snapshot.ActiveReservedUsd);

        // Unknown reservation settle returns NotFound.
        var missing = await service.SettleAsync(LeaseId.New(), 1m);
        Assert.False(missing.IsSuccess);
        Assert.Equal(NoeErrorCode.NotFound, missing.Error.Code);
    }

    [Fact]
    public async Task SqliteBudgetStore_RollsOverMonthCleanlyAcrossReopen()
    {
        string tempDir = Path.Combine(Path.GetTempPath(), $"noe-budget-rollover-{Guid.NewGuid():N}");
        string dbPath = Path.Combine(tempDir, "rollover.db");
        Directory.CreateDirectory(tempDir);

        try
        {
            var policy = new SandboxBudgetPolicy(MonthlyBudgetUsd: 60m, SoftCapPercent: 80, DispatchCapPercent: 100);
            var sandboxId = SandboxId.New();

            await using (var store = new SqliteBudgetStore(dbPath))
            {
                var aprilTime = new FakeTimeProvider(new DateTimeOffset(2026, 4, 20, 12, 0, 0, TimeSpan.Zero));
                var service = new SandboxBudgetService(policy, store, aprilTime);
                await service.TrackSandboxDiskAsync(sandboxId, 40);
                await service.RecordAccrualAsync(new SandboxCostEstimate(20m, 3.20m, 0.96m, 0m), sandboxId);
            }

            await using (var reopened = new SqliteBudgetStore(dbPath))
            {
                var mayTime = new FakeTimeProvider(new DateTimeOffset(2026, 5, 2, 0, 0, 0, TimeSpan.Zero));
                var service = new SandboxBudgetService(policy, reopened, mayTime);

                var maySnap = await service.GetSnapshotAsync();
                Assert.Equal(new DateTimeOffset(2026, 5, 1, 0, 0, 0, TimeSpan.Zero), maySnap.PeriodStartUtc);
                Assert.Equal(0m, maySnap.TotalAccruedUsd);
                Assert.Equal(3.20m, maySnap.CommittedMonthlyFloorUsd);

                var history = await service.GetReconciliationHistoryAsync();
                var april = Assert.Single(history);
                Assert.Equal("2026-04", april.PeriodKey);
                Assert.Equal(24.16m, april.TotalAccruedUsd);
            }
        }
        finally
        {
            if (Directory.Exists(tempDir))
                Directory.Delete(tempDir, recursive: true);
        }
    }

    [Fact]
    public async Task SqliteBudgetStore_ExtendReservationPersistsAcrossReopen_AndRejectsExpiredOrSettled()
    {
        string tempDir = Path.Combine(Path.GetTempPath(), $"noe-budget-extend-{Guid.NewGuid():N}");
        string dbPath = Path.Combine(tempDir, "budget.db");
        Directory.CreateDirectory(tempDir);

        try
        {
            var time = new FakeTimeProvider(AprilStartUtc);
            var policy = new SandboxBudgetPolicy(MonthlyBudgetUsd: 60m);
            LeaseId reservationId;

            await using (var store = new SqliteBudgetStore(dbPath))
            {
                var service = new SandboxBudgetService(policy, store, time);
                var reserved = await service.ReserveAsync(CreateRequest(8m, ttl: TimeSpan.FromMinutes(10)));
                Assert.True(reserved.IsSuccess);
                reservationId = reserved.Value.ReservationId;

                Assert.True(await service.ExtendReservationAsync(reservationId, AprilStartUtc.AddMinutes(25)));
            }

            // Reopen after advancing 15 minutes (past original 10-minute TTL, inside extended 25-minute TTL)
            time.Advance(TimeSpan.FromMinutes(15));
            await using (var reopened = new SqliteBudgetStore(dbPath))
            {
                var service = new SandboxBudgetService(policy, reopened, time);
                var active = await service.GetActiveReservationsAsync();
                var res = Assert.Single(active);
                Assert.Equal(reservationId, res.ReservationId);
                Assert.Equal(AprilStartUtc.AddMinutes(25), res.ExpiresAtUtc);

                // Settling prevents subsequent extension
                var settled = await service.SettleAsync(reservationId, 5m);
                Assert.True(settled.IsSuccess);
                Assert.False(await service.ExtendReservationAsync(reservationId, TimeSpan.FromMinutes(10)));
            }
        }
        finally
        {
            if (Directory.Exists(tempDir))
                Directory.Delete(tempDir, recursive: true);
        }
    }

    private sealed class RecordingAlertSink : IBudgetAlertSink
    {
        public List<BudgetAlertEvent> Events { get; } = [];

        public ValueTask OnBudgetAlertAsync(BudgetAlertEvent alert, CancellationToken ct)
        {
            Events.Add(alert);
            return ValueTask.CompletedTask;
        }
    }
}
