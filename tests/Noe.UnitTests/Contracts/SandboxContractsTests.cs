using System.Text.Json;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.UnitTests.Contracts;

public sealed class SandboxContractsTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 18, 12, 0, 0, TimeSpan.Zero);

    [Fact]
    public void VerifiedAgent37PricingAndDefaultsMatchPlan()
    {
        Assert.Equal(0.08m, SandboxDefaults.DiskUsdPerGbMonth);
        Assert.Equal(0.08m, SandboxDefaults.SnapshotUsdPerGbMonth);
        Assert.Equal(0.08m, SandboxCostEstimate.DiskUsdPerGbMonth);
        Assert.Equal(0.08m, SandboxCostEstimate.SnapshotUsdPerGbMonth);
        Assert.NotEqual(0.09m, SandboxDefaults.DiskUsdPerGbMonth);

        Assert.Equal(40, SandboxDefaults.DefaultDiskGb);
        Assert.Equal(12, SandboxDefaults.PlatformDefaultDiskGb);
        Assert.Equal(100, SandboxDefaults.VmMaxDiskGb);
        Assert.Equal(40, SandboxPoolConfig.DefaultDiskGb);
        Assert.Equal(100, SandboxPoolConfig.VmMaxDiskGb);

        Assert.True(SandboxDefaults.NativeAutoSleep);
        Assert.Equal(3600, SandboxDefaults.NativeIdleTimeoutSeconds);
        Assert.False(SandboxDefaults.NativeAutoWake);
        Assert.Null(SandboxDefaults.NativeAutoDeleteSeconds);
        Assert.Equal(TimeSpan.FromHours(24), SandboxDefaults.IdempotencyWindow);

        Assert.True(SandboxDefaults.IsValidGuestPath(SandboxDefaults.GuestLivezPath));
        Assert.True(SandboxDefaults.IsValidGuestPath(SandboxDefaults.GuestReadyzPath));
        Assert.True(SandboxDefaults.IsValidGuestPath("/_noe/livez?v=1"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/health"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/health/"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/health?check=1"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/health#frag"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/health/?a=1#b"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/./health"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/a/../health"));
        Assert.False(SandboxDefaults.IsValidGuestPath("//health"));
        Assert.False(SandboxDefaults.IsValidGuestPath("///health"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/%68ealth"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/%68ealth/"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/%2fhealth"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/a/../%68ealth"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/%2568ealth"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/%2568ealth/"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/%252568ealth"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/%252fhealth"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/a/../%2568ealth"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/a/%252e%252e/health"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/a/%252e%252e/health/"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/%252e%252e/health"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/%2525252568ealth"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/%252525252568ealth"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/%252f/health"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/health%00"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/%00health"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/%5chealth"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/a\\..\\health"));

        // R-REVPNNR Medium 1: consecutive slashes before dot-segments (pre- and post-unescape)
        Assert.False(SandboxDefaults.IsValidGuestPath("/a//../health"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/a///../health"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/a//%2e%2e/health"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/a/%252f%252e%252e/health"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/a/b//../../health"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/a//../health?v=1"));

        // R-REVPNNR Medium 2: encoded query/fragment characters after unescaping
        Assert.False(SandboxDefaults.IsValidGuestPath("/%3f/%252e%252e/health"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/%23/%252e%252e/health"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/a/%253f/%252e%252e/%252e%252e/health"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/health%3fcheck=1"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/health%23frag"));

        // R-REVPNNR Low 3: fail-closed cap on deeply nested percent-encoding (>16 passes)
        string deepNested20Health = "/%" + string.Concat(Enumerable.Repeat("25", 20)) + "68ealth";
        string deepNested20Benign = "/%" + string.Concat(Enumerable.Repeat("25", 20)) + "61";
        Assert.False(SandboxDefaults.IsValidGuestPath(deepNested20Health));
        Assert.False(SandboxDefaults.IsValidGuestPath(deepNested20Benign));

        // R-REMPCLAIM Medium 1: pre-dot-folding unescaping catches encoded segments before Uri.TryCreate folds '..'
        Assert.False(SandboxDefaults.IsValidGuestPath("/a/%2f/../health"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/a/%252f/../health"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/a/%252e/../health"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/a/%3f/../_noe/livez"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/a/%23/../_noe/livez"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/a/%00/../_noe/livez"));
        Assert.False(SandboxDefaults.IsValidGuestPath("/a/%5c/../_noe/livez"));
        string deepNested20BeforeDotDot = "/a/%" + string.Concat(Enumerable.Repeat("25", 20)) + "61/../_noe/livez";
        Assert.False(SandboxDefaults.IsValidGuestPath(deepNested20BeforeDotDot));
        Assert.False(SandboxDefaults.IsValidGuestPath("/%2568ealth/%2f/.."));

        // Legitimate paths remain valid
        Assert.True(SandboxDefaults.IsValidGuestPath("/"));
        Assert.True(SandboxDefaults.IsValidGuestPath("/_noe/livez"));
        Assert.True(SandboxDefaults.IsValidGuestPath("/_noe/livez?v=1"));
        Assert.True(SandboxDefaults.IsValidGuestPath("/_noe/readyz"));
        Assert.True(SandboxDefaults.IsValidGuestPath("/_noe/health"));

        foreach (int reservedPort in new[] { 22022, 22023, 3737, 7681 })
            Assert.True(SandboxDefaults.IsReservedGuestPort(reservedPort));
        Assert.False(SandboxDefaults.IsReservedGuestPort(SandboxDefaults.DefaultGuestPort));

        // §10.2 worked cost checks
        var defaultAwakeAllMonth = SandboxCostEstimate.EstimateMonthly(SandboxDefaults.DefaultPoolComputeUsdPerMonth, 1m, 40);
        Assert.Equal(14.40m, defaultAwakeAllMonth.ComputeUsd);
        Assert.Equal(3.20m, defaultAwakeAllMonth.DiskUsd);
        Assert.Equal(17.60m, defaultAwakeAllMonth.TotalUsd);

        var defaultAsleepAllMonth = SandboxCostEstimate.EstimateMonthly(SandboxDefaults.DefaultPoolComputeUsdPerMonth, 0m, 40);
        Assert.Equal(0m, defaultAsleepAllMonth.ComputeUsd);
        Assert.Equal(3.20m, defaultAsleepAllMonth.DiskUsd);
        Assert.Equal(3.20m, defaultAsleepAllMonth.TotalUsd);

        var platformDefault12Gb = SandboxCostEstimate.EstimateMonthly(SandboxDefaults.DefaultPoolComputeUsdPerMonth, 1m, 12);
        Assert.Equal(15.36m, platformDefault12Gb.TotalUsd);

        Assert.Equal(0.96m, SandboxCostEstimate.ComputeDiskUsd(12));
        Assert.Equal(0.96m, SandboxCostEstimate.ComputeStorageUsd(12_000_000_000L));
    }

    [Fact]
    public void Agent37ProviderOptionsEnforceAutoWakeFalseAndAutoDeleteNull()
    {
        var defaults = new Agent37ProviderOptions();
        Assert.False(defaults.NativeAutoWake);
        Assert.Null(defaults.NativeAutoDeleteSeconds);
        Assert.True(defaults.Validate().IsSuccess);

        var badAutoSleep = defaults with { NativeAutoSleep = false };
        Assert.Equal(NoeErrorCode.ValidationFailed, badAutoSleep.Validate().Error!.Code);

        var badIdleTimeout = defaults with { NativeIdleTimeoutSeconds = SandboxDefaults.NativeIdleTimeoutSeconds - 1 };
        Assert.Equal(NoeErrorCode.ValidationFailed, badIdleTimeout.Validate().Error!.Code);
        Assert.True((defaults with { NativeIdleTimeoutSeconds = SandboxDefaults.NativeIdleTimeoutSeconds }).Validate().IsSuccess);

        var badWake = defaults with { NativeAutoWake = true };
        Assert.Equal(NoeErrorCode.ValidationFailed, badWake.Validate().Error!.Code);

        var badAutoDelete = defaults with { NativeAutoDeleteSeconds = 86400 };
        Assert.Equal(NoeErrorCode.ValidationFailed, badAutoDelete.Validate().Error!.Code);

        var badPort = defaults with { GuestPort = 22022 };
        Assert.Equal(NoeErrorCode.ValidationFailed, badPort.Validate().Error!.Code);

        var badScheme = defaults with { ApiBase = "http://api.agent37.com/v1" };
        Assert.Equal(NoeErrorCode.ValidationFailed, badScheme.Validate().Error!.Code);

        var badIdleDelete = defaults with { IdleDeleteDays = 5 };
        Assert.Equal(NoeErrorCode.ValidationFailed, badIdleDelete.Validate().Error!.Code);
    }

    [Fact]
    public void VmDiskCapAndTrustGroupPoolValidationWork()
    {
        var validVm = new SandboxPoolConfig("vm", SandboxPoolType.Vm, "eu", SandboxShape.Medium4x32, DiskGb: 100);
        Assert.True(validVm.Validate().IsSuccess);
        Assert.True(validVm.SupportsSnapshotMode(SnapshotMode.Filesystem));
        Assert.True(validVm.SupportsSnapshotMode(SnapshotMode.Full));

        var oversizedVm = validVm with { DiskGb = 101 };
        var oversizedResult = oversizedVm.Validate();
        Assert.False(oversizedResult.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, oversizedResult.Error.Code);

        var defaultPool = new SandboxPoolConfig(
            "default",
            SandboxPoolType.Default,
            "us",
            SandboxShape.Small4x16,
            TrustGroups: [TrustGroup.Private, TrustGroup.Sensitive]);
        Assert.Equal(40, defaultPool.DiskGb);
        Assert.True(defaultPool.Validate().IsSuccess);
        Assert.True(defaultPool.SupportsSnapshotMode(SnapshotMode.Filesystem));
        Assert.False(defaultPool.SupportsSnapshotMode(SnapshotMode.Full));

        var mixedWithoutUid = defaultPool with
        {
            TrustGroups = [TrustGroup.Public, TrustGroup.Private],
            SupportsUnixUidIsolation = false
        };
        var mixedResult = mixedWithoutUid.Validate();
        Assert.False(mixedResult.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, mixedResult.Error.Code);

        var mixedWithUid = mixedWithoutUid with { SupportsUnixUidIsolation = true };
        Assert.True(mixedWithUid.Validate().IsSuccess);

        Assert.True(SandboxShape.TryParse("8x64", out var parsed));
        Assert.Equal(SandboxShape.Large8x64, parsed);
        Assert.Equal(16, parsed!.MaxTurnSlots);
    }

    [Fact]
    public void SandboxCreateRequestDefaultsAndValidationEnforceInvariants()
    {
        var req = new SandboxCreateRequest(
            SandboxId.New(),
            "default",
            SandboxPoolType.Default,
            "us",
            SandboxShape.Small4x16);

        Assert.Equal(40, req.DiskGb);
        Assert.True(req.AutoSleep);
        Assert.Equal(3600, req.IdleTimeoutSeconds);
        Assert.False(req.AutoWake);
        Assert.Null(req.AutoDeleteSeconds);
        Assert.Equal(18420, req.GuestPort);
        Assert.True(req.Validate().IsSuccess);

        Assert.Equal(NoeErrorCode.ValidationFailed, (req with { AutoWake = true }).Validate().Error!.Code);
        Assert.Equal(NoeErrorCode.ValidationFailed, (req with { AutoDeleteSeconds = 600 }).Validate().Error!.Code);
        Assert.Equal(NoeErrorCode.ValidationFailed, (req with { GuestPort = 7681 }).Validate().Error!.Code);
        Assert.Equal(
            NoeErrorCode.ValidationFailed,
            (req with { RuntimeType = SandboxPoolType.Vm, DiskGb = 101 }).Validate().Error!.Code);

        var intentKey = new IntentKey("intent-123");
        Assert.Equal("sbx-create-intent-123", SandboxDefaults.FormatCreateIdempotencyKey(intentKey));
    }

    [Fact]
    public void SandboxCreateRequest_ToString_RedactsBootstrapEnrollmentToken()
    {
        const string secretToken = "enroll-secret-token-xyz-987";
        var withToken = new SandboxCreateRequest(
            SandboxId.New(),
            "default",
            SandboxPoolType.Default,
            "us",
            SandboxShape.Small4x16,
            BootstrapEnrollmentToken: secretToken);

        string redacted = withToken.ToString();
        Assert.DoesNotContain(secretToken, redacted, StringComparison.Ordinal);
        Assert.Contains("BootstrapEnrollmentToken = [REDACTED]", redacted, StringComparison.Ordinal);

        var withoutToken = withToken with { BootstrapEnrollmentToken = null };
        string unpopulated = withoutToken.ToString();
        Assert.Contains("BootstrapEnrollmentToken = null", unpopulated, StringComparison.Ordinal);
        Assert.DoesNotContain("[REDACTED]", unpopulated, StringComparison.Ordinal);
    }

    [Fact]
    public void GuestReadinessRequiresAllFourStagesForPlacement()
    {
        var extId = SandboxExternalId.New();

        var partial = new GuestReadiness(
            extId,
            GuestReadinessStage.StateSynchronized,
            LivezOk: true,
            BootstrapAuthenticated: true,
            StateSynchronized: true,
            ExecutionReady: false,
            CheckedAtUtc: Now,
            BlockingReason: "Harness probe pending");

        Assert.False(partial.IsPlacementEligible);
        Assert.True(partial.HasReached(GuestReadinessStage.ProcessAlive));
        Assert.True(partial.HasReached(GuestReadinessStage.Authenticated));
        Assert.True(partial.HasReached(GuestReadinessStage.StateSynchronized));
        Assert.False(partial.HasReached(GuestReadinessStage.ExecutionReady));

        var ready = partial with
        {
            Stage = GuestReadinessStage.ExecutionReady,
            ExecutionReady = true,
            BlockingReason = null,
            StageDetails =
            [
                new(GuestReadinessStage.ProcessAlive, true, Now.AddSeconds(-4), "/_noe/livez 200"),
                new(GuestReadinessStage.Authenticated, true, Now.AddSeconds(-3), "bootstrap token redeemed"),
                new(GuestReadinessStage.StateSynchronized, true, Now.AddSeconds(-2), "grants + oplog applied"),
                new(GuestReadinessStage.ExecutionReady, true, Now, "worktrees + harness probes ok")
            ]
        };

        Assert.True(ready.IsPlacementEligible);
        Assert.True(ready.HasReached(GuestReadinessStage.ExecutionReady));
    }

    [Fact]
    public void HoldKindCoversAllSevenProtectedCategoriesAndExpiryChecksWork()
    {
        var expected = new[]
        {
            HoldKind.ActiveTurn,
            HoldKind.Compaction,
            HoldKind.NativeTask,
            HoldKind.Migration,
            HoldKind.Evacuation,
            HoldKind.InteractivePty,
            HoldKind.Manual
        };

        Assert.Equal(expected, Enum.GetValues<HoldKind>());

        var hold = new LifecycleHold(
            LeaseId.New(),
            SandboxId.New(),
            HoldKind.Compaction,
            "compaction-worker-1",
            AuthorityTerm.New(),
            Now,
            ExpiresAtUtc: Now.AddMinutes(5));

        Assert.True(hold.IsActiveAt(Now.AddMinutes(4)));
        Assert.False(hold.IsActiveAt(Now.AddMinutes(5)));

        var indefiniteHold = hold with { ExpiresAtUtc = null, Kind = HoldKind.Manual };
        Assert.True(indefiniteHold.IsActiveAt(Now.AddDays(30)));

        var badHoldReq = new HoldRequest(SandboxId.New(), HoldKind.ActiveTurn, "run-1", AuthorityTerm.New(), TimeSpan.Zero);
        Assert.Equal(NoeErrorCode.ValidationFailed, badHoldReq.Validate().Error!.Code);
    }

    [Fact]
    public void DeletionReceiptRefusesIncompleteEvacuationAndAcceptsVerifiedAck()
    {
        var sandboxId = SandboxId.New();
        var externalId = SandboxExternalId.New();
        var generation = new JournalGeneration(3);
        var activeThread = ThreadId.New();
        var archivedThread = ThreadId.New();
        var excludedThread = ThreadId.New();
        var manifestDigest = Sha256Digest.Compute("evac-manifest-v3");

        var manifest = new EvacuationManifest(
            sandboxId,
            externalId,
            generation,
            OwnerEpoch.New(),
            Threads:
            [
                new EvacuationThreadEntry(
                    activeThread,
                    ProjectId.New(),
                    IsArchived: false,
                    generation,
                    4096,
                    Sha256Digest.Compute("journal-active"),
                    [Sha256Digest.Compute("att-1")],
                    ["refs/noe/checkpoints/1"],
                    HasDirtyWorktree: true,
                    WorktreeManifestDigest: Sha256Digest.Compute("wt-1"),
                    CheckpointGaps: null,
                    Status: EvacuationItemStatus.Replicated),
                new EvacuationThreadEntry(
                    archivedThread,
                    ProjectId.New(),
                    IsArchived: true,
                    generation,
                    1024,
                    Sha256Digest.Compute("journal-archived"),
                    [],
                    [],
                    HasDirtyWorktree: false,
                    Status: EvacuationItemStatus.Replicated),
                new EvacuationThreadEntry(
                    excludedThread,
                    ProjectId.New(),
                    IsArchived: true,
                    generation,
                    512,
                    Sha256Digest.Compute("journal-excluded"),
                    [],
                    [],
                    HasDirtyWorktree: false,
                    CheckpointGaps: ["large-binary.bin > 50MB"],
                    Status: EvacuationItemStatus.ExcludedByUser)
            ],
            ScratchDirectories: ["/home/node/scratch"],
            RetainedArtifactDigests: [Sha256Digest.Compute("artifact-1")],
            UserApprovedExclusions:
            [
                new EvacuationExclusion("large-binary.bin", "User approved discard", UserId.New(), Now, "audit-42")
            ],
            ManifestDigest: manifestDigest,
            CreatedAtUtc: Now);

        var ack = new EvacuationAck(
            sandboxId,
            generation,
            manifestDigest,
            PeerId.New(),
            AuthorityTerm.New(),
            AnchorReachable: true,
            AllTransfersCertain: true,
            AcknowledgedThreads: [activeThread, archivedThread],
            AcknowledgedAtUtc: Now.AddSeconds(5));

        var receipt = new DeletionReceipt(
            DeletionReceiptId.New(),
            sandboxId,
            externalId,
            generation,
            manifestDigest,
            ack,
            AuthorityTerm.New(),
            Now.AddSeconds(6),
            NetBirdPeerCleanupScheduled: true,
            IssuedBy: "anchor-1");

        Assert.True(receipt.ValidateFor(manifest).IsSuccess);

        // Anchor unreachable -> refused
        var offlineReceipt = receipt with { VerificationAck = ack with { AnchorReachable = false } };
        Assert.Equal(NoeErrorCode.EvacuationIncomplete, offlineReceipt.ValidateFor(manifest).Error!.Code);

        // Uncertain transfer -> refused
        var uncertainReceipt = receipt with { VerificationAck = ack with { AllTransfersCertain = false } };
        Assert.Equal(NoeErrorCode.EvacuationIncomplete, uncertainReceipt.ValidateFor(manifest).Error!.Code);

        // Missing archived thread acknowledgement -> refused
        var missingArchivedAck = receipt with { VerificationAck = ack with { AcknowledgedThreads = [activeThread] } };
        Assert.Equal(NoeErrorCode.EvacuationIncomplete, missingArchivedAck.ValidateFor(manifest).Error!.Code);

        // Unresolved checkpoint gap on non-excluded thread -> refused
        var gappedManifest = manifest with
        {
            Threads =
            [
                manifest.Threads[0] with { CheckpointGaps = ["lfs-pointer-missing"] },
                manifest.Threads[1],
                manifest.Threads[2]
            ]
        };
        Assert.Equal(NoeErrorCode.EvacuationIncomplete, receipt.ValidateFor(gappedManifest).Error!.Code);

        // Wrong generation -> refused
        var staleGenReceipt = receipt with { SandboxGeneration = new JournalGeneration(2) };
        Assert.Equal(NoeErrorCode.EvacuationIncomplete, staleGenReceipt.ValidateFor(manifest).Error!.Code);
    }

    [Fact]
    public void SnapshotStampComputesOrderIndependentDigestAndValidatesVmDiskCap()
    {
        var templateDigest = Sha256Digest.Compute("template-v1");
        var setupDigest = Sha256Digest.Compute("setup-v1");

        var stampA = new SnapshotStamp(
            templateDigest,
            setupDigest,
            "0.1.0",
            new Dictionary<string, string> { ["claude"] = "2.1.0", ["codex"] = "0.9.0", ["pi"] = "1.4.0" },
            "us",
            SandboxPoolType.Default,
            40,
            "linux/amd64",
            new Dictionary<string, string> { ["b"] = "2", ["a"] = "1" });

        var stampB = new SnapshotStamp(
            templateDigest,
            setupDigest,
            "0.1.0",
            new Dictionary<string, string> { ["pi"] = "1.4.0", ["claude"] = "2.1.0", ["codex"] = "0.9.0" },
            "us",
            SandboxPoolType.Default,
            40,
            "linux/amd64",
            new Dictionary<string, string> { ["a"] = "1", ["b"] = "2" });

        Assert.Equal(stampA.ComputeDigest(), stampB.ComputeDigest());
        Assert.NotEqual(stampA.ComputeDigest(), (stampA with { DiskGb = 60 }).ComputeDigest());
        Assert.NotEqual(stampA.ComputeDigest(), (stampA with { Region = "eu" }).ComputeDigest());
        Assert.NotEqual(stampA.ComputeDigest(), (stampA with { RuntimeType = SandboxPoolType.Vm }).ComputeDigest());

        Assert.True(stampA.Validate().IsSuccess);
        Assert.Equal(
            NoeErrorCode.ValidationFailed,
            (stampA with { RuntimeType = SandboxPoolType.Vm, DiskGb = 101 }).Validate().Error!.Code);
    }

    [Fact]
    public void BudgetSnapshotTracksSoftCapDispatchCapAndHostAdmissionThresholds()
    {
        var policy = new SandboxBudgetPolicy(MonthlyBudgetUsd: 60m, SoftCapPercent: 80, DispatchCapPercent: 100);
        Assert.True(policy.Validate().IsSuccess);
        Assert.Equal(48m, policy.SoftCapUsd);
        Assert.Equal(60m, policy.DispatchCapUsd);

        var nominal = new SandboxBudgetSnapshot(
            Now,
            Now.AddDays(30),
            policy,
            AccruedComputeUsd: 20m,
            AccruedDiskUsd: 9.60m,
            AccruedSnapshotUsd: 0.96m,
            AccruedTokenUsd: 5m,
            ActiveReservedUsd: 4m,
            CommittedMonthlyFloorUsd: 10.56m,
            CapturedAtUtc: Now);

        Assert.Equal(35.56m, nominal.TotalAccruedUsd);
        Assert.Equal(39.56m, nominal.ProjectedUsd);
        Assert.Equal(SandboxBudgetState.Nominal, nominal.State);
        Assert.True(nominal.CanAcceptNewReservation(20m));
        Assert.False(nominal.CanAcceptNewReservation(21m));

        var softCap = nominal with { ActiveReservedUsd = 13m };
        Assert.Equal(SandboxBudgetState.SoftCapReached, softCap.State);

        var dispatchCap = nominal with { ActiveReservedUsd = 25m };
        Assert.Equal(SandboxBudgetState.DispatchCapReached, dispatchCap.State);
        Assert.Equal(0m, dispatchCap.RemainingDispatchBudgetUsd);

        var metrics = new SandboxHostMetrics(
            VCpus: 4,
            ActiveTurnSlots: 5,
            ReservedTurnSlots: 2,
            MemoryUtilizationPercent: 75.0,
            FreeDiskGiB: 10.0,
            SampledAtUtc: Now);

        Assert.True(metrics.MeetsAdmissionThresholds(additionalTurns: 1, requiredDiskGiB: 6.0));
        Assert.False(metrics.MeetsAdmissionThresholds(additionalTurns: 2)); // 5+2+2 = 9 > 8
        Assert.False((metrics with { MemoryUtilizationPercent = 80.0 }).MeetsAdmissionThresholds());
        Assert.False(metrics.MeetsAdmissionThresholds(additionalTurns: 1, requiredDiskGiB: 6.1)); // leaves 3.9 < 4
    }

    [Fact]
    public void AllSandboxContractsRoundTripWithNoeJsonConventions()
    {
        var options = NoeJsonConventions.Options;

        // [Flags] SandboxProviderCapabilities: None, single, and combined
        AssertRoundTrip(SandboxProviderCapabilities.None, options);
        AssertRoundTrip(SandboxProviderCapabilities.Sleep, options);
        AssertRoundTrip(
            SandboxProviderCapabilities.Sleep |
            SandboxProviderCapabilities.SnapshotFilesystem |
            SandboxProviderCapabilities.IdempotentCreate |
            SandboxProviderCapabilities.NativeBackups,
            options);

        var sandboxId = SandboxId.New();
        var externalId = SandboxExternalId.New();
        var snapshotId = SnapshotId.New();
        var projectId = ProjectId.New();
        var threadId = ThreadId.New();
        var leaseId = LeaseId.New();
        var peerId = PeerId.New();
        var digest = Sha256Digest.Compute("payload");

        var createReq = new SandboxCreateRequest(
            sandboxId,
            "default",
            SandboxPoolType.Default,
            "us",
            SandboxShape.Small4x16,
            DiskGb: 40,
            FromSnapshotId: snapshotId,
            Metadata: new Dictionary<string, string> { ["noe.pool"] = "default" });
        var createReqBack = RoundTrip(createReq, options);
        Assert.Equal(createReq.SandboxId, createReqBack.SandboxId);
        Assert.Equal(createReq.DiskGb, createReqBack.DiskGb);
        Assert.False(createReqBack.AutoWake);
        Assert.Null(createReqBack.AutoDeleteSeconds);
        Assert.Equal("default", createReqBack.Metadata!["noe.pool"]);

        var sandboxInfo = new SandboxInfo(
            sandboxId,
            externalId,
            "default",
            SandboxPoolType.Default,
            "us",
            SandboxShape.Small4x16,
            40,
            SandboxState.Running,
            StateVersion: 7,
            Generation: new JournalGeneration(2),
            OwnerEpoch: new OwnerEpoch(4),
            AutoSleep: true,
            IdleTimeoutSeconds: 3600,
            AutoWake: false,
            AutoDeleteSeconds: null,
            GuestPort: 18420,
            CreatedAtUtc: Now,
            UpdatedAtUtc: Now.AddMinutes(1),
            LastActivityAtUtc: Now.AddMinutes(1),
            SourceSnapshotId: snapshotId,
            MeshPeerId: peerId,
            TrustGroups: [TrustGroup.Private, TrustGroup.Sensitive],
            Metadata: new Dictionary<string, string> { ["k"] = "v" });

        var createOutcome = SandboxCreateOutcome.ReplayedFrom(sandboxInfo, "sbx-create:abc", digest, Now);
        var createOutcomeBack = RoundTrip(createOutcome, options);
        Assert.True(createOutcomeBack.Replayed);
        Assert.Equal(200, createOutcomeBack.HttpStatusCode);
        Assert.Equal(SandboxCreateStatus.Replayed, createOutcomeBack.Status);
        Assert.Equal(externalId, createOutcomeBack.Sandbox.ExternalId);

        var created201 = SandboxCreateOutcome.Created(sandboxInfo, "sbx-create:def", digest, Now);
        Assert.False(created201.Replayed);
        Assert.Equal(201, created201.HttpStatusCode);

        var wake = new WakeOutcome(
            externalId,
            SandboxState.Sleeping,
            SandboxState.Running,
            MemoryNotRestored: true,
            RequiresGuestRebootstrap: true,
            TimeSpan.FromSeconds(4.2),
            Now,
            "cold resume after memory reclaim");
        var wakeBack = RoundTrip(wake, options);
        Assert.Equal(wake, wakeBack);
        Assert.True(wakeBack.MemoryNotRestored);

        AssertRoundTrip(
            new SnapshotOutcome(snapshotId, externalId, SnapshotMode.Filesystem, SandboxPoolType.Default, "us", 40, 2_500_000_000L, digest, true, Now, "snap-ext-1"),
            options);

        AssertRoundTrip(
            new ExecOutcome(externalId, FixedRecoveryAction.RestartGuestDaemon, 0, "restarted", "", false, TimeSpan.FromMilliseconds(350), Now),
            options);

        var readiness = new GuestReadiness(
            externalId,
            GuestReadinessStage.ExecutionReady,
            true,
            true,
            true,
            true,
            Now,
            [new GuestReadinessCheck(GuestReadinessStage.ProcessAlive, true, Now, "ok")]);
        var readinessBack = RoundTrip(readiness, options);
        Assert.True(readinessBack.IsPlacementEligible);
        Assert.Single(readinessBack.StageDetails!);

        var reservation = new SandboxReservation(
            leaseId,
            sandboxId,
            peerId,
            projectId,
            threadId,
            TrustGroup.Private,
            TurnSlots: 1,
            EstimatedRamMb: 2048,
            EstimatedDiskGrowthGiB: 1.5,
            ReservedBudgetUsd: 0.75m,
            AuthorityTerm: new AuthorityTerm(3),
            OwnerEpoch: new OwnerEpoch(2),
            CreatedAtUtc: Now,
            ExpiresAtUtc: Now.AddMinutes(15));
        AssertRoundTrip(reservation, options);

        AssertRoundTrip(
            new ReservationRequest(projectId, threadId, TrustGroup.Private, "default", 1, 2048, 1.5, 0.75m, TimeSpan.FromMinutes(15), new AuthorityTerm(3), "repo-1", sandboxId),
            options);

        AssertRoundTrip(
            new PlacementDecision(true, PlacementCandidateKind.AwakeSandboxWithRepoAffinity, sandboxId, null, "default", false, false, reservation, "matched repo affinity"),
            options);

        AssertRoundTrip(
            new LifecycleHold(leaseId, sandboxId, HoldKind.InteractivePty, "pty-1", new AuthorityTerm(1), Now, Now.AddMinutes(30), threadId, "open terminal"),
            options);

        AssertRoundTrip(
            new SleepEligibility(sandboxId, true, 0, 0, Now.AddMinutes(12), Now.AddMinutes(10), "idle"),
            options);

        AssertRoundTrip(
            new SleepOutcome(sandboxId, externalId, true, SandboxState.Sleeping, new JournalGeneration(2), true, true, Now),
            options);

        var threadEntry = new EvacuationThreadEntry(
            threadId,
            projectId,
            IsArchived: true,
            new JournalGeneration(2),
            2048,
            digest,
            [digest],
            ["refs/noe/checkpoints/1"],
            HasDirtyWorktree: false,
            Status: EvacuationItemStatus.Replicated);
        var manifest = new EvacuationManifest(
            sandboxId,
            externalId,
            new JournalGeneration(2),
            new OwnerEpoch(4),
            [threadEntry],
            ["/home/node/scratch"],
            [digest],
            [new EvacuationExclusion("scratch/tmp", "approved", UserId.New(), Now, "audit-1")],
            digest,
            Now);
        var manifestBack = RoundTrip(manifest, options);
        Assert.Equal(manifest.ManifestDigest, manifestBack.ManifestDigest);
        Assert.Single(manifestBack.Threads);

        var ack = new EvacuationAck(sandboxId, new JournalGeneration(2), digest, peerId, new AuthorityTerm(1), true, true, [threadId], Now);
        var receipt = new DeletionReceipt(DeletionReceiptId.New(), sandboxId, externalId, new JournalGeneration(2), digest, ack, new AuthorityTerm(1), Now, true, "anchor");
        var receiptBack = RoundTrip(receipt, options);
        Assert.Equal(receipt.ReceiptId, receiptBack.ReceiptId);
        Assert.True(receiptBack.ValidateFor(manifestBack).IsSuccess);

        var policy = new SandboxBudgetPolicy();
        AssertRoundTrip(policy, options);
        AssertRoundTrip(new SandboxCostEstimate(14.40m, 3.20m, 0.96m, 1.25m), options);
        AssertRoundTrip(
            new SandboxBudgetSnapshot(Now, Now.AddDays(30), policy, 10m, 3.20m, 0.96m, 1m, 2m, 4.16m, Now),
            options);
        AssertRoundTrip(
            new BudgetReservation(leaseId, projectId, threadId, sandboxId, 1.50m, new AuthorityTerm(2), Now, Now.AddMinutes(20), "turn"),
            options);
        AssertRoundTrip(new Agent37ProviderOptions(), options);
    }

    [Fact]
    public void SandboxProviderInterfaceExposesExactPlanSection22Members()
    {
        var type = typeof(ISandboxProvider);
        Assert.NotNull(type.GetProperty(nameof(ISandboxProvider.Name)));
        Assert.NotNull(type.GetProperty(nameof(ISandboxProvider.Capabilities)));
        Assert.NotNull(type.GetMethod(nameof(ISandboxProvider.CreateAsync)));
        Assert.NotNull(type.GetMethod(nameof(ISandboxProvider.GetAsync)));
        Assert.NotNull(type.GetMethod(nameof(ISandboxProvider.ListByMetadataAsync)));
        Assert.NotNull(type.GetMethod(nameof(ISandboxProvider.StartAsync)));
        Assert.NotNull(type.GetMethod(nameof(ISandboxProvider.SleepAsync)));
        Assert.NotNull(type.GetMethod(nameof(ISandboxProvider.DeleteAsync)));
        Assert.NotNull(type.GetMethod(nameof(ISandboxProvider.SnapshotAsync)));
        Assert.NotNull(type.GetMethod(nameof(ISandboxProvider.RunFixedRecoveryAsync)));
        Assert.NotNull(type.GetMethod(nameof(ISandboxProvider.GetReadinessAsync)));
    }

    private static T RoundTrip<T>(T value, JsonSerializerOptions options)
    {
        string json = JsonSerializer.Serialize(value, options);
        var deserialized = JsonSerializer.Deserialize<T>(json, options);
        Assert.NotNull(deserialized);
        return deserialized;
    }

    private static void AssertRoundTrip<T>(T value, JsonSerializerOptions options)
    {
        var deserialized = RoundTrip(value, options);
        Assert.Equal(value, deserialized);
    }
}
