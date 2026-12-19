using Microsoft.Extensions.Time.Testing;
using Noe.Execution.Concurrency;

namespace Noe.UnitTests.Execution;

public sealed class AimdGovernorTests
{
    private static readonly DateTimeOffset BaseTime = new(2026, 12, 18, 12, 0, 0, TimeSpan.Zero);

    // -------------------------------------------------------------------------
    // AimdConcurrencyGovernor
    // -------------------------------------------------------------------------

    [Fact]
    public async Task RateLimited429_DropBackoffProbeRecovery_ReturnsToHealthy()
    {
        var clock = new FakeTimeProvider(BaseTime);
        var options = new AimdGovernorOptions
        {
            ObservationWindow = TimeSpan.FromSeconds(30),
            MaxRecoveryWindow = 6,
            BackoffBase = TimeSpan.FromSeconds(2),
        };
        var governor = new AimdConcurrencyGovernor(options, clock);

        // Initial state is Healthy with MaxRecoveryWindow.
        var initial = governor.GetState("inst-a");
        Assert.Equal(AimdPressurePhase.Healthy, initial.Phase);
        Assert.Equal(6, initial.Limit);

        // First request hits HTTP 429 RateLimited.
        await using (var first = await governor.AcquireAsync("inst-a"))
        {
            first.ReportOutcome(AimdSignal.RateLimited());
        }

        var dropped = governor.GetState("inst-a");
        Assert.Equal(AimdPressurePhase.Probing, dropped.Phase);
        Assert.Equal(1, dropped.Limit);
        Assert.Equal(BaseTime + TimeSpan.FromSeconds(2), dropped.BlockedUntil);

        // Backoff blocks acquisition before 2 s elapse.
        clock.Advance(TimeSpan.FromSeconds(1));
        Assert.False(governor.TryAcquire("inst-a", out var deniedLease, out var retryAfter));
        Assert.Null(deniedLease);
        Assert.Equal(TimeSpan.FromSeconds(1), retryAfter);

        // Async waiter parks on FakeTimeProvider until backoff expires.
        var probeTask = governor.AcquireAsync("inst-a").AsTask();
        Assert.False(probeTask.IsCompleted);

        clock.Advance(TimeSpan.FromSeconds(1));
        await using var probeLease = await probeTask.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.True(probeLease.IsHeld);

        // While the single probe is active, a second concurrent acquire is blocked.
        Assert.False(governor.TryAcquire("inst-a", out var secondProbe, out _));
        Assert.Null(secondProbe);

        // Probe succeeds -> transitions Probing -> Recovering with Limit incremented (1 -> 2).
        probeLease.ReportSuccess();
        await probeLease.DisposeAsync();

        var recovering = governor.GetState("inst-a");
        Assert.Equal(AimdPressurePhase.Recovering, recovering.Phase);
        Assert.Equal(2, recovering.Limit);

        // In Recovering with Limit=2, pacing between launches is ceil(2000ms / 2) = 1000ms.
        await using var rec1 = await governor.AcquireAsync("inst-a");
        Assert.False(governor.TryAcquire("inst-a", out _, out var pacingDelay));
        Assert.Equal(TimeSpan.FromSeconds(1), pacingDelay);

        clock.Advance(TimeSpan.FromSeconds(1));
        await using var rec2 = await governor.AcquireAsync("inst-a");
        // Now ActivePermits == Limit (2), so a 3rd concurrent launch is blocked by limit.
        Assert.False(governor.TryAcquire("inst-a", out _, out var limitDelay));
        Assert.Null(limitDelay);

        rec1.ReportSuccess();
        rec2.ReportSuccess();
        await rec1.DisposeAsync();
        await rec2.DisposeAsync();

        // Limit should have additively increased 2 -> 3 -> 4.
        Assert.Equal(AimdPressurePhase.Recovering, governor.GetState("inst-a").Phase);
        Assert.Equal(4, governor.GetState("inst-a").Limit);

        // Two more post-backoff successes bring Limit 4 -> 5 -> Healthy (6).
        clock.Advance(TimeSpan.FromSeconds(1));
        await using (var s1 = await governor.AcquireAsync("inst-a"))
        {
            s1.ReportSuccess();
        }

        Assert.Equal(AimdPressurePhase.Recovering, governor.GetState("inst-a").Phase);
        Assert.Equal(5, governor.GetState("inst-a").Limit);

        clock.Advance(TimeSpan.FromSeconds(1));
        await using (var s2 = await governor.AcquireAsync("inst-a"))
        {
            s2.ReportSuccess();
        }

        var recovered = governor.GetState("inst-a");
        Assert.Equal(AimdPressurePhase.Healthy, recovered.Phase);
        Assert.Equal(6, recovered.Limit);
        Assert.Null(recovered.BlockedUntil);
        Assert.Null(recovered.NextAllowedAt);
    }

    [Fact]
    public void PressureSignals_529Overloaded_ServerOverloaded_UsageLimit_AndParsers()
    {
        var clock = new FakeTimeProvider(BaseTime);
        var governor = new AimdConcurrencyGovernor(timeProvider: clock);

        // 529 Overloaded with explicit RetryAfter.
        var sig529 = AimdSignal.TryFromStatusCode(529, retryAfter: TimeSpan.FromSeconds(5));
        Assert.NotNull(sig529);
        Assert.Equal(AimdSignalKind.Overloaded, sig529.Kind);
        governor.RecordSignal("inst-529", sig529);
        var state529 = governor.GetState("inst-529");
        Assert.Equal(AimdPressurePhase.Probing, state529.Phase);
        Assert.Equal(BaseTime + TimeSpan.FromSeconds(5), state529.BlockedUntil);

        // ServerOverloaded falls back to BackoffBase (2 s).
        var sigServer = AimdSignal.TryFromProviderError("serverOverloaded");
        Assert.NotNull(sigServer);
        Assert.Equal(AimdSignalKind.ServerOverloaded, sigServer.Kind);
        governor.RecordSignal("inst-srv", sigServer);
        Assert.Equal(BaseTime + TimeSpan.FromSeconds(2), governor.GetState("inst-srv").BlockedUntil);

        // UsageLimit with ResetAt blocks until ResetAt, and SignalQuotaOpened lifts it early.
        var resetAt = BaseTime + TimeSpan.FromMinutes(10);
        var sigUsage = AimdSignal.TryFromProviderError("usage_limit", resetAt: resetAt);
        Assert.NotNull(sigUsage);
        Assert.Equal(AimdSignalKind.UsageLimit, sigUsage.Kind);
        governor.RecordSignal("inst-usage", sigUsage);
        Assert.Equal(resetAt, governor.GetState("inst-usage").BlockedUntil);
        Assert.False(governor.TryAcquire("inst-usage", out _, out var wait));
        Assert.Equal(TimeSpan.FromMinutes(10), wait);

        governor.SignalQuotaOpened("inst-usage");
        Assert.Equal(AimdPressurePhase.Healthy, governor.GetState("inst-usage").Phase);
        Assert.True(governor.TryAcquire("inst-usage", out var lease, out _));
        lease!.Dispose();

        // Message regex detection for HTTP 429 text.
        var sigMsg = AimdSignal.TryFromProviderError(null, "Upstream failed: HTTP 429 Too Many Requests");
        Assert.NotNull(sigMsg);
        Assert.Equal(AimdSignalKind.RateLimited, sigMsg.Kind);
    }

    [Fact]
    public async Task ObservationWindow_CoalescesConcurrentDrops_AndReducesAgainAfterWindow()
    {
        var clock = new FakeTimeProvider(BaseTime);
        var governor = new AimdConcurrencyGovernor(
            new AimdGovernorOptions
            {
                ObservationWindow = TimeSpan.FromSeconds(30),
                MaxRecoveryWindow = 24,
                BackoffBase = TimeSpan.FromSeconds(2),
            },
            clock);

        // Start 12 concurrent launches so recent starts = 12.
        var leases = new List<PermitLease>();
        for (var i = 0; i < 12; i++)
        {
            leases.Add(await governor.AcquireAsync("inst-obs"));
        }

        // First 429 drops Limit to min(24/2, 12-2) = 10.
        governor.RecordSignal("inst-obs", AimdSignal.RateLimited(TimeSpan.FromSeconds(3)));
        Assert.Equal(10, governor.GetState("inst-obs").Limit);
        Assert.Equal(BaseTime + TimeSpan.FromSeconds(3), governor.GetState("inst-obs").BlockedUntil);

        // Second 429 inside the 30 s ObservationWindow extends BlockedUntil without reducing Limit again.
        clock.Advance(TimeSpan.FromSeconds(5));
        governor.RecordSignal("inst-obs", AimdSignal.RateLimited(TimeSpan.FromSeconds(4)));
        Assert.Equal(10, governor.GetState("inst-obs").Limit);
        Assert.Equal(BaseTime + TimeSpan.FromSeconds(9), governor.GetState("inst-obs").BlockedUntil);

        // Third 429 after 30 s ObservationWindow reduces Limit again (min(10/2, recent-2) <= 5).
        clock.Advance(TimeSpan.FromSeconds(26)); // Total 31 s since first reduction.
        governor.RecordSignal("inst-obs", AimdSignal.RateLimited(TimeSpan.FromSeconds(2)));
        Assert.True(governor.GetState("inst-obs").Limit <= 5);

        foreach (var l in leases)
        {
            await l.DisposeAsync();
        }
    }

    [Fact]
    public async Task PreBackoffLaunchSuccess_DoesNotAdvanceRecovery()
    {
        var clock = new FakeTimeProvider(BaseTime);
        var governor = new AimdConcurrencyGovernor(timeProvider: clock);

        await using var preBackoff = await governor.AcquireAsync("inst-pre");
        clock.Advance(TimeSpan.FromSeconds(1));
        governor.RecordSignal("inst-pre", AimdSignal.RateLimited(TimeSpan.FromSeconds(2)));
        // BlockedUntil is BaseTime + 3 s, while preBackoff.AcquiredAt is BaseTime + 0 s.

        clock.Advance(TimeSpan.FromSeconds(3)); // Now BaseTime + 4 s.
        preBackoff.ReportSuccess();
        await preBackoff.DisposeAsync();

        // Must still be Probing because preBackoff launched before BlockedUntil.
        Assert.Equal(AimdPressurePhase.Probing, governor.GetState("inst-pre").Phase);
        Assert.Equal(1, governor.GetState("inst-pre").Limit);

        // A post-backoff probe launched at BaseTime + 4 s DOES advance Probing -> Recovering.
        await using var probe = await governor.AcquireAsync("inst-pre");
        probe.ReportSuccess();
        Assert.Equal(AimdPressurePhase.Recovering, governor.GetState("inst-pre").Phase);
        Assert.Equal(2, governor.GetState("inst-pre").Limit);
    }

    [Fact]
    public async Task ResetInstance_CredentialRotation_WakesWaitersAndIgnoresStaleGeneration()
    {
        var clock = new FakeTimeProvider(BaseTime);
        var governor = new AimdConcurrencyGovernor(timeProvider: clock);

        var oldLease = await governor.AcquireAsync("inst-rot");
        governor.RecordSignal("inst-rot", AimdSignal.RateLimited(TimeSpan.FromSeconds(60)));
        Assert.Equal(AimdPressurePhase.Probing, governor.GetState("inst-rot").Phase);

        // Start a waiter blocked on the 60 s backoff.
        var waiterTask = governor.AcquireAsync("inst-rot").AsTask();
        Assert.False(waiterTask.IsCompleted);

        // Rotate credentials -> instant reset to Healthy, generation bumps, waiter wakes immediately.
        governor.ResetInstance("inst-rot");
        await using var newLease = await waiterTask.WaitAsync(TimeSpan.FromSeconds(2));

        var afterReset = governor.GetState("inst-rot");
        Assert.Equal(AimdPressurePhase.Healthy, afterReset.Phase);
        Assert.Equal(1, afterReset.Generation);
        Assert.Equal(1, afterReset.ActivePermits);

        // Stale lease from generation 0 reporting 429 and disposing must not affect generation 1.
        oldLease.ReportOutcome(AimdSignal.RateLimited(TimeSpan.FromSeconds(30)));
        await oldLease.DisposeAsync();

        var afterStale = governor.GetState("inst-rot");
        Assert.Equal(AimdPressurePhase.Healthy, afterStale.Phase);
        Assert.Equal(1, afterStale.ActivePermits);
        Assert.Null(afterStale.BlockedUntil);
    }

    [Fact]
    public async Task WaitingParent_ReleaseWhileWaitingForChildren_FreesPermitForChildAndReacquires()
    {
        var clock = new FakeTimeProvider(BaseTime);
        var governor = new AimdConcurrencyGovernor(
            new AimdGovernorOptions { DefaultMaxConcurrency = 1 },
            clock);

        await using var parentLease = await governor.AcquireAsync("inst-parent");
        Assert.True(parentLease.IsHeld);
        Assert.False(parentLease.IsWaitingForChildren);
        Assert.Equal(1, governor.GetState("inst-parent").ActivePermits);

        // Child cannot acquire while parent holds the sole permit.
        var childTask = governor.AcquireAsync("inst-parent").AsTask();
        Assert.False(childTask.IsCompleted);

        // Parent releases permit while waiting for children -> child immediately unblocks.
        governor.ReleaseWhileWaitingForChildren(parentLease);
        // Calling a second time must be idempotent.
        parentLease.ReleaseWhileWaitingForChildren();
        Assert.False(parentLease.IsHeld);
        Assert.True(parentLease.IsWaitingForChildren);

        await using var childLease = await childTask.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.True(childLease.IsHeld);
        Assert.Equal(1, governor.GetState("inst-parent").ActivePermits);

        // Parent tries to reacquire while child still runs -> waits until child finishes.
        var reacquireTask = parentLease.ReacquireAfterChildrenAsync().AsTask();
        Assert.False(reacquireTask.IsCompleted);

        await childLease.DisposeAsync();
        await reacquireTask.WaitAsync(TimeSpan.FromSeconds(2));

        Assert.True(parentLease.IsHeld);
        Assert.False(parentLease.IsWaitingForChildren);
        Assert.Equal(1, governor.GetState("inst-parent").ActivePermits);

        await parentLease.DisposeAsync();
        await parentLease.DisposeAsync(); // Idempotent dispose.
        Assert.Equal(0, governor.GetState("inst-parent").ActivePermits);
    }

    [Fact]
    public void IdleResetWindow_ResetsDegradedInstanceAndIsolatesOtherInstances()
    {
        var clock = new FakeTimeProvider(BaseTime);
        var governor = new AimdConcurrencyGovernor(
            new AimdGovernorOptions
            {
                BackoffBase = TimeSpan.FromSeconds(2),
                IdleResetWindow = TimeSpan.FromMinutes(5),
            },
            clock);

        governor.RecordSignal("inst-degraded", AimdSignal.RateLimited());
        Assert.Equal(AimdPressurePhase.Probing, governor.GetState("inst-degraded").Phase);

        // Other instance remains completely unaffected.
        Assert.Equal(AimdPressurePhase.Healthy, governor.GetState("inst-other").Phase);
        Assert.True(governor.TryAcquire("inst-other", out var otherLease, out _));
        otherLease!.Dispose();

        // Advance past BlockedUntil (2 s) + IdleResetWindow (5 min).
        clock.Advance(TimeSpan.FromMinutes(5) + TimeSpan.FromSeconds(2));
        Assert.Equal(AimdPressurePhase.Healthy, governor.GetState("inst-degraded").Phase);
    }

    // -------------------------------------------------------------------------
    // AccountQuotaBroker (Astra M16)
    // -------------------------------------------------------------------------

    [Fact]
    public async Task AccountQuotaBroker_TwoInstancesSharingMetaMuse_Enforces150RpmSliding60sWindow()
    {
        var clock = new FakeTimeProvider(BaseTime);
        var broker = new AccountQuotaBroker(clock);
        broker.RegisterAccount(AccountQuotaPolicy.MetaMuseEmber("meta-muse"), "ember-us-1", "ember-us-2");

        // Instance 1 consumes 90 requests at t = 0 s.
        for (var i = 0; i < 90; i++)
        {
            var res = broker.TryAcquire("ember-us-1", estimatedTokens: 1_000);
            Assert.True(res.Granted);
            await res.Lease!.DisposeAsync();
        }

        // Instance 2 consumes 60 requests at t = 30 s (aggregate = 150 RPM).
        clock.Advance(TimeSpan.FromSeconds(30));
        for (var i = 0; i < 60; i++)
        {
            var res = broker.TryAcquire("ember-us-2", estimatedTokens: 1_000);
            Assert.True(res.Granted);
            await res.Lease!.DisposeAsync();
        }

        // At t = 35 s, 151st request from EITHER instance is denied with RpmExceeded and RetryAfter = 25 s.
        clock.Advance(TimeSpan.FromSeconds(5));
        var deniedFrom1 = broker.TryAcquire("ember-us-1", estimatedTokens: 1_000);
        Assert.False(deniedFrom1.Granted);
        Assert.Equal(QuotaDenialReason.RpmExceeded, deniedFrom1.DenialReason);
        Assert.Equal(TimeSpan.FromSeconds(25), deniedFrom1.RetryAfter);

        var deniedFrom2 = broker.TryAcquire("ember-us-2", estimatedTokens: 1_000);
        Assert.False(deniedFrom2.Granted);
        Assert.Equal(QuotaDenialReason.RpmExceeded, deniedFrom2.DenialReason);
        Assert.Equal(TimeSpan.FromSeconds(25), deniedFrom2.RetryAfter);

        // Advance 25 s (t = 60 s): the 90 requests from t = 0 s expire; 60 from t = 30 s remain active.
        clock.Advance(TimeSpan.FromSeconds(25));
        Assert.Equal(60, broker.GetSnapshot("meta-muse").RequestsInWindow);

        for (var i = 0; i < 90; i++)
        {
            var res = broker.TryAcquire("ember-us-2", estimatedTokens: 1_000);
            Assert.True(res.Granted);
            await res.Lease!.DisposeAsync();
        }

        // Now back at 150 RPM; next denial points to t = 90 s (RetryAfter = 30 s).
        var deniedAgain = broker.TryAcquire("ember-us-1", estimatedTokens: 1_000);
        Assert.False(deniedAgain.Granted);
        Assert.Equal(QuotaDenialReason.RpmExceeded, deniedAgain.DenialReason);
        Assert.Equal(TimeSpan.FromSeconds(30), deniedAgain.RetryAfter);
    }

    [Fact]
    public async Task AccountQuotaBroker_TwoInstancesSharingMetaMuse_Enforces3MTpmAndSettleReconciliation()
    {
        var clock = new FakeTimeProvider(BaseTime);
        var broker = new AccountQuotaBroker(clock);
        broker.RegisterAccount(AccountQuotaPolicy.MetaMuseEmber("meta-muse"), "ember-a", "ember-b");

        // Instance A reserves 2,000,000 tokens; Instance B reserves 900,000 tokens (total 2,900,000).
        var resA = broker.TryAcquire("ember-a", estimatedTokens: 2_000_000);
        var resB = broker.TryAcquire("ember-b", estimatedTokens: 900_000);
        Assert.True(resA.Granted);
        Assert.True(resB.Granted);

        // Next 200,000-token request exceeds the 3,000,000 TPM cap.
        var denied = broker.TryAcquire("ember-b", estimatedTokens: 200_000);
        Assert.False(denied.Granted);
        Assert.Equal(QuotaDenialReason.TpmExceeded, denied.DenialReason);
        Assert.Equal(TimeSpan.FromSeconds(60), denied.RetryAfter);

        // Instance A settles actual usage at 500,000 tokens -> immediately frees 1,500,000 TPM headroom!
        resA.Lease!.Settle(actualTokens: 500_000);
        Assert.Equal(500_000, resA.Lease.SettledTokens);
        Assert.Equal(1_400_000, broker.GetSnapshot("meta-muse").TokensInWindow);

        var allowedAfterSettle = broker.TryAcquire("ember-b", estimatedTokens: 1_600_000);
        Assert.True(allowedAfterSettle.Granted);
        Assert.Equal(3_000_000, broker.GetSnapshot("meta-muse").TokensInWindow);

        // Settling after the 60 s sliding window has expired must not underflow or corrupt TokensInWindow.
        clock.Advance(TimeSpan.FromSeconds(61));
        Assert.Equal(0, broker.GetSnapshot("meta-muse").TokensInWindow);
        resB.Lease!.Settle(actualTokens: 100_000);
        Assert.Equal(0, broker.GetSnapshot("meta-muse").TokensInWindow);

        await resA.Lease.DisposeAsync();
        await resB.Lease.DisposeAsync();
        await allowedAfterSettle.Lease!.DisposeAsync();
    }

    [Fact]
    public async Task AccountQuotaBroker_DeepSeek2500Concurrent_SharedAcrossTwoInstances()
    {
        var clock = new FakeTimeProvider(BaseTime);
        var broker = new AccountQuotaBroker(clock);
        broker.RegisterAccount(AccountQuotaPolicy.DeepSeek("deepseek"), "ds-east", "ds-west");

        var held = new List<QuotaLease>(2_500);
        for (var i = 0; i < 1_500; i++)
        {
            var r = broker.TryAcquire("ds-east", estimatedTokens: 100);
            Assert.True(r.Granted);
            held.Add(r.Lease!);
        }

        for (var i = 0; i < 1_000; i++)
        {
            var r = broker.TryAcquire("ds-west", estimatedTokens: 100);
            Assert.True(r.Granted);
            held.Add(r.Lease!);
        }

        Assert.Equal(2_500, broker.GetSnapshot("deepseek").ActiveConcurrent);

        // 2,501st concurrent request from either instance is denied with ConcurrencyExceeded.
        var denied = broker.TryAcquire("ds-west", estimatedTokens: 100);
        Assert.False(denied.Granted);
        Assert.Equal(QuotaDenialReason.ConcurrencyExceeded, denied.DenialReason);

        // Releasing one lease from ds-east immediately lets ds-west acquire.
        await held[0].DisposeAsync();
        held.RemoveAt(0);

        var granted = broker.TryAcquire("ds-west", estimatedTokens: 100);
        Assert.True(granted.Granted);
        await granted.Lease!.DisposeAsync();

        foreach (var lease in held)
        {
            await lease.DisposeAsync();
        }

        Assert.Equal(0, broker.GetSnapshot("deepseek").ActiveConcurrent);
    }

    [Fact]
    public async Task AccountQuotaBroker_UsdBudgetReservation_DeniesAndReconcilesOnSettle()
    {
        var clock = new FakeTimeProvider(BaseTime);
        var broker = new AccountQuotaBroker(clock);
        broker.RegisterAccount(
            new AccountQuotaPolicy
            {
                AccountId = "budget-acct",
                BudgetLimitUsd = 10.00m,
            },
            "inst-1",
            "inst-2");

        var res1 = broker.TryAcquire("inst-1", estimatedTokens: 5_000, estimatedCostUsd: 7.50m);
        Assert.True(res1.Granted);

        // Projected spend (7.50 + 3.00 = 10.50 > 10.00) -> BudgetExceeded.
        var denied = broker.TryAcquire("inst-2", estimatedTokens: 2_000, estimatedCostUsd: 3.00m);
        Assert.False(denied.Granted);
        Assert.Equal(QuotaDenialReason.BudgetExceeded, denied.DenialReason);

        // Reconcile actual cost ($2.25) -> $5.25 freed immediately.
        res1.Lease!.Settle(actualTokens: 4_200, actualCostUsd: 2.25m);
        var snapAfterSettle = broker.GetSnapshot("budget-acct");
        Assert.Equal(0m, snapAfterSettle.ReservedCostUsd);
        Assert.Equal(2.25m, snapAfterSettle.CommittedCostUsd);

        // $7.75 now fits exactly ($2.25 + $7.75 = $10.00).
        var res2 = broker.TryAcquire("inst-2", estimatedTokens: 2_000, estimatedCostUsd: 7.75m);
        Assert.True(res2.Granted);

        // Aborting locally via ReleaseUnused returns the $7.75 reservation.
        res2.Lease!.ReleaseUnused();
        var snapAfterRelease = broker.GetSnapshot("budget-acct");
        Assert.Equal(0m, snapAfterRelease.ReservedCostUsd);
        Assert.Equal(2.25m, snapAfterRelease.CommittedCostUsd);

        await res1.Lease.DisposeAsync();
    }

    [Fact]
    public async Task AccountQuotaBroker_RecordRetryAfter_BlocksSharedAccountAndWakesViaFakeTime()
    {
        var clock = new FakeTimeProvider(BaseTime);
        var broker = new AccountQuotaBroker(clock);
        broker.RegisterAccount(AccountQuotaPolicy.MetaMuseEmber("meta-muse"), "ember-1", "ember-2");

        broker.RecordRetryAfter("ember-1", TimeSpan.FromSeconds(12));

        // Instance 2 sharing the same account sees explicit RetryAfter denial.
        var denied = broker.TryAcquire("ember-2", estimatedTokens: 500);
        Assert.False(denied.Granted);
        Assert.Equal(QuotaDenialReason.RetryAfter, denied.DenialReason);
        Assert.Equal(TimeSpan.FromSeconds(12), denied.RetryAfter);

        // AcquireAsync waits cleanly on FakeTimeProvider and succeeds once cooldown elapses.
        var waitTask = broker
            .AcquireAsync(new QuotaAcquireRequest("ember-2", EstimatedTokens: 500))
            .AsTask();
        Assert.False(waitTask.IsCompleted);

        clock.Advance(TimeSpan.FromSeconds(12));
        var acquired = await waitTask.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.True(acquired.Granted);
        await acquired.Lease!.DisposeAsync();
    }

    // -------------------------------------------------------------------------
    // ForegroundReservedSemaphore (Astra M23)
    // -------------------------------------------------------------------------

    [Fact]
    public async Task ForegroundReservedSemaphore_96BackgroundRequests_Leaves1PermitForForegroundHumanTurn()
    {
        var clock = new FakeTimeProvider(BaseTime);
        var semaphore = new ForegroundReservedSemaphore(
            maxPermits: ForegroundReservedSemaphore.DefaultMaxPermits,
            reservedForForeground: ForegroundReservedSemaphore.DefaultReservedForForeground,
            timeProvider: clock);

        Assert.Equal(64, semaphore.MaxPermits);
        Assert.Equal(1, semaphore.ReservedForForeground);
        Assert.Equal(63, semaphore.MaxBackgroundPermits);

        // Submit 96 background subagent turns concurrently.
        var backgroundTasks = new Task<SemaphoreLease>[96];
        for (var i = 0; i < 96; i++)
        {
            backgroundTasks[i] = semaphore.AcquireAsync(TurnPriority.Background).AsTask();
        }

        // Exactly 63 background subagents are admitted immediately; 33 remain queued.
        Assert.Equal(63, backgroundTasks.Count(static t => t.IsCompletedSuccessfully));
        Assert.Equal(63, semaphore.ActiveBackground);
        Assert.Equal(0, semaphore.ActiveForeground);
        Assert.Equal(63, semaphore.ActiveTotal);
        Assert.Equal(33, semaphore.QueuedBackground);
        Assert.Equal(0, semaphore.AvailableForBackground);
        Assert.Equal(1, semaphore.AvailableForForeground);

        // A foreground human turn arrives under full 96-agent background load -> admitted IMMEDIATELY!
        var humanTurnTask = semaphore.AcquireAsync(TurnPriority.Foreground);
        Assert.True(humanTurnTask.IsCompletedSuccessfully);
        var humanLease = await humanTurnTask;
        Assert.Equal(TurnPriority.Foreground, humanLease.Priority);
        Assert.Equal(1, semaphore.ActiveForeground);
        Assert.Equal(64, semaphore.ActiveTotal);
        Assert.Equal(0, semaphore.AvailableForForeground);

        // When the human turn finishes, the 33 queued background agents must NOT steal the reserved permit!
        await humanLease.DisposeAsync();
        Assert.Equal(0, semaphore.ActiveForeground);
        Assert.Equal(63, semaphore.ActiveBackground);
        Assert.Equal(33, semaphore.QueuedBackground);
        Assert.Equal(1, semaphore.AvailableForForeground);

        // A second foreground human turn still enters immediately with zero wait.
        Assert.True(semaphore.TryAcquire(TurnPriority.Foreground, out var secondHuman));
        Assert.NotNull(secondHuman);
        await secondHuman!.DisposeAsync();

        // Releasing one background agent wakes exactly one queued background agent while preserving the reserved permit.
        var activeBgLease = await backgroundTasks[0];
        await activeBgLease.DisposeAsync();
        var newlyAdmitted = await backgroundTasks[63].WaitAsync(TimeSpan.FromSeconds(2));
        Assert.True(newlyAdmitted.IsHeld);
        Assert.Equal(63, semaphore.ActiveBackground);
        Assert.Equal(32, semaphore.QueuedBackground);
        Assert.Equal(1, semaphore.AvailableForForeground);

        // Drain all remaining background tasks cleanly.
        for (var i = 1; i < 96; i++)
        {
            var lease = await backgroundTasks[i].WaitAsync(TimeSpan.FromSeconds(2));
            await lease.DisposeAsync();
        }

        Assert.Equal(0, semaphore.ActiveTotal);
        Assert.Equal(0, semaphore.QueuedTotal);
    }

    [Fact]
    public async Task ForegroundReservedSemaphore_ForegroundWaitersWakeBeforeBackgroundWaiters()
    {
        var semaphore = new ForegroundReservedSemaphore(maxPermits: 4, reservedForForeground: 1);

        // Fill all 4 permits: 3 background + 1 foreground.
        var bg1 = await semaphore.AcquireAsync(TurnPriority.Background);
        var bg2 = await semaphore.AcquireAsync(TurnPriority.Background);
        var bg3 = await semaphore.AcquireAsync(TurnPriority.Background);
        var fg1 = await semaphore.AcquireAsync(TurnPriority.Foreground);

        // Queue a background waiter FIRST, then a second foreground waiter.
        var bgWaiter = semaphore.AcquireAsync(TurnPriority.Background).AsTask();
        var fgWaiter = semaphore.AcquireAsync(TurnPriority.Foreground).AsTask();
        Assert.False(bgWaiter.IsCompleted);
        Assert.False(fgWaiter.IsCompleted);

        // Releasing a background permit must wake the foreground waiter ahead of the background waiter.
        await bg1.DisposeAsync();
        var fg2 = await fgWaiter.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.Equal(TurnPriority.Foreground, fg2.Priority);
        Assert.False(bgWaiter.IsCompleted);

        // Releasing both foreground permits and one more background permit unblocks bgWaiter.
        await fg1.DisposeAsync();
        await fg2.DisposeAsync();
        var bg4 = await bgWaiter.WaitAsync(TimeSpan.FromSeconds(2));

        await bg2.DisposeAsync();
        await bg3.DisposeAsync();
        await bg4.DisposeAsync();
        Assert.Equal(0, semaphore.ActiveTotal);
    }

    [Fact]
    public async Task ForegroundReservedSemaphore_TimeoutAndCancellation_NeverLeakPermits()
    {
        var clock = new FakeTimeProvider(BaseTime);
        var semaphore = new ForegroundReservedSemaphore(maxPermits: 3, reservedForForeground: 1, timeProvider: clock);

        // Fill the 2 background permits.
        await using var bg1 = await semaphore.AcquireAsync(TurnPriority.Background);
        await using var bg2 = await semaphore.AcquireAsync(TurnPriority.Background);

        // TryAcquireAsync times out via FakeTimeProvider without leaking permits.
        var timeoutTask = semaphore.TryAcquireAsync(TurnPriority.Background, TimeSpan.FromSeconds(10)).AsTask();
        Assert.Equal(1, semaphore.QueuedBackground);
        clock.Advance(TimeSpan.FromSeconds(10));
        var timedOut = await timeoutTask.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.Null(timedOut);
        Assert.Equal(0, semaphore.QueuedBackground);

        // AcquireAsync honors CancellationToken cleanly.
        using var cts = new CancellationTokenSource();
        var cancelTask = semaphore.AcquireAsync(TurnPriority.Background, cts.Token).AsTask();
        Assert.Equal(1, semaphore.QueuedBackground);
        await cts.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => cancelTask);
        Assert.Equal(0, semaphore.QueuedBackground);

        await bg1.DisposeAsync();
        await bg2.DisposeAsync();
        Assert.Equal(0, semaphore.ActiveTotal);
        Assert.Equal(2, semaphore.AvailableForBackground);
        Assert.Equal(3, semaphore.AvailableForForeground);
    }

    [Fact]
    public async Task ForegroundReservedSemaphore_LeaseReleaseWhileWaitingForChildren_FreesSlotAndReacquires()
    {
        var semaphore = new ForegroundReservedSemaphore(maxPermits: 2, reservedForForeground: 1);

        // Only 1 background slot exists.
        await using var parent = await semaphore.AcquireAsync(TurnPriority.Background);
        var childTask = semaphore.AcquireAsync(TurnPriority.Background).AsTask();
        Assert.False(childTask.IsCompleted);

        parent.ReleaseWhileWaitingForChildren();
        Assert.False(parent.IsHeld);
        Assert.True(parent.IsWaitingForChildren);

        await using var child = await childTask.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.Equal(1, semaphore.ActiveBackground);

        var reacquire = parent.ReacquireAfterChildrenAsync().AsTask();
        Assert.False(reacquire.IsCompleted);

        await child.DisposeAsync();
        await reacquire.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.True(parent.IsHeld);
        Assert.Equal(1, semaphore.ActiveBackground);

        await parent.DisposeAsync();
        Assert.Equal(0, semaphore.ActiveBackground);
    }

    [Fact]
    public async Task AimdGovernor_CancellationWhileBackedOff_ThrowsAndLeaksZeroPermits()
    {
        var clock = new FakeTimeProvider(BaseTime);
        var governor = new AimdConcurrencyGovernor(timeProvider: clock);

        governor.RecordSignal("inst-cancel", AimdSignal.RateLimited(TimeSpan.FromSeconds(30)));

        using var cts = new CancellationTokenSource();
        var pending = governor.AcquireAsync("inst-cancel", cts.Token).AsTask();
        Assert.False(pending.IsCompleted);

        await cts.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => pending);
        Assert.Equal(0, governor.GetState("inst-cancel").ActivePermits);
    }

    [Fact]
    public async Task AccountQuotaBroker_UnderEstimationWindowedBudgetAndFailFastOversizedRequest()
    {
        var clock = new FakeTimeProvider(BaseTime);
        var broker = new AccountQuotaBroker(clock);
        broker.RegisterAccount(
            new AccountQuotaPolicy
            {
                AccountId = "windowed-acct",
                TokensPerMinute = 10_000,
                BudgetLimitUsd = 5.00m,
                BudgetWindow = TimeSpan.FromMinutes(1),
            },
            "inst-w1",
            "inst-w2");

        // Oversized single request (> entire TPM limit) fails fast in AcquireAsync with RetryAfter == null.
        var oversized = await broker.AcquireAsync(
            new QuotaAcquireRequest("inst-w1", EstimatedTokens: 20_000),
            maxWait: TimeSpan.FromMinutes(5));
        Assert.False(oversized.Granted);
        Assert.Equal(QuotaDenialReason.TpmExceeded, oversized.DenialReason);
        Assert.Null(oversized.RetryAfter);

        // Under-estimation: reserve 2,000 tokens / $1.00, settle at 7,000 tokens / $4.00.
        var lease1 = broker.TryAcquire("inst-w1", estimatedTokens: 2_000, estimatedCostUsd: 1.00m);
        Assert.True(lease1.Granted);
        lease1.Lease!.Settle(actualTokens: 7_000, actualCostUsd: 4.00m);
        Assert.Throws<InvalidOperationException>(() => lease1.Lease.Settle(actualTokens: 1_000, actualCostUsd: 0.50m));
        await lease1.Lease.DisposeAsync();

        var snap = broker.GetSnapshot("windowed-acct");
        Assert.Equal(7_000, snap.TokensInWindow);
        Assert.Equal(4.00m, snap.CommittedCostUsd);
        Assert.Equal(0m, snap.ReservedCostUsd);

        // Next request for $2.00 exceeds the $5.00 windowed budget; AcquireAsync waits until the 1 min window expires.
        var waitTask = broker
            .AcquireAsync(new QuotaAcquireRequest("inst-w2", EstimatedTokens: 1_000, EstimatedCostUsd: 2.00m))
            .AsTask();
        Assert.False(waitTask.IsCompleted);

        clock.Advance(TimeSpan.FromMinutes(1));
        var acquired = await waitTask.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.True(acquired.Granted);
        await acquired.Lease!.DisposeAsync();
    }

    [Fact]
    public async Task AccountQuotaBroker_ConcurrentContentionAcrossTwoInstances_NeverExceedsLimits()
    {
        var clock = new FakeTimeProvider(BaseTime);
        var broker = new AccountQuotaBroker(clock);
        broker.RegisterAccount(
            new AccountQuotaPolicy
            {
                AccountId = "shared-concurrent",
                RequestsPerMinute = 100,
                MaxConcurrentRequests = 25,
            },
            "inst-c1",
            "inst-c2");

        var grantedCount = 0;
        var concurrencyDeniedCount = 0;
        var rpmDeniedCount = 0;
        var maxObservedConcurrent = 0;
        var active = 0;
        var gate = new Lock();

        var tasks = Enumerable.Range(0, 150).Select(async i =>
        {
            var inst = i % 2 == 0 ? "inst-c1" : "inst-c2";
            var res = broker.TryAcquire(inst, estimatedTokens: 10);
            if (!res.Granted)
            {
                lock (gate)
                {
                    if (res.DenialReason == QuotaDenialReason.ConcurrencyExceeded) concurrencyDeniedCount++;
                    else if (res.DenialReason == QuotaDenialReason.RpmExceeded) rpmDeniedCount++;
                }

                return;
            }

            try
            {
                var current = Interlocked.Increment(ref active);
                lock (gate)
                {
                    grantedCount++;
                    if (current > maxObservedConcurrent) maxObservedConcurrent = current;
                }

                await Task.Yield();
            }
            finally
            {
                Interlocked.Decrement(ref active);
                await res.Lease!.DisposeAsync();
            }
        }).ToArray();

        await Task.WhenAll(tasks);

        Assert.True(maxObservedConcurrent <= 25);
        Assert.True(grantedCount <= 100);
        Assert.Equal(150, grantedCount + concurrencyDeniedCount + rpmDeniedCount);
        Assert.Equal(0, broker.GetSnapshot("shared-concurrent").ActiveConcurrent);
    }

    [Fact]
    public async Task ForegroundReservedSemaphore_OversizedTimeoutThrow_ReleasesWaiterAndCancellationRegistration()
    {
        using var cts = new CancellationTokenSource();
        var weakRef = await RunOversizedTimeoutAsync(cts.Token);

        for (int i = 0; i < 6 && weakRef.IsAlive; i++)
        {
            GC.Collect();
            GC.WaitForPendingFinalizers();
            GC.Collect();
        }

        Assert.False(weakRef.IsAlive, "CancellationTokenRegistration retained the semaphore after CreateTimer threw.");
        GC.KeepAlive(cts);
    }

    [System.Runtime.CompilerServices.MethodImpl(System.Runtime.CompilerServices.MethodImplOptions.NoInlining)]
    private static async Task<WeakReference> RunOversizedTimeoutAsync(CancellationToken ct)
    {
        var semaphore = new ForegroundReservedSemaphore(maxPermits: 1, reservedForForeground: 1, timeProvider: TimeProvider.System);
        var weakRef = new WeakReference(semaphore);
        using (await semaphore.AcquireAsync(TurnPriority.Foreground, CancellationToken.None))
        {
            await Assert.ThrowsAsync<ArgumentOutOfRangeException>(async () =>
                await semaphore.TryAcquireAsync(TurnPriority.Foreground, TimeSpan.FromDays(60), ct));
        }

        Assert.Equal(0, semaphore.ActiveTotal);
        return weakRef;
    }
}
