using System.Diagnostics;
using System.Globalization;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Sandboxes.Budget;

/// <summary>
/// Sandbox budget engine implementing projected-cost reservations, soft (80%) vs hard dispatch (100%)
/// cap enforcement, $0.08/GB-mo disk and snapshot accrual, and UTC calendar-month reconciliation (§10.10, S08).
/// </summary>
public sealed class SandboxBudgetService : ISandboxBudgetService, IExtendableSandboxBudgetService
{
    private readonly IBudgetStore _store;
    private readonly TimeProvider _timeProvider;
    private readonly IBudgetAlertSink? _alertSink;
    private readonly SandboxBudgetOptions _options;

    public SandboxBudgetService(
        SandboxBudgetOptions? options = null,
        IBudgetStore? store = null,
        TimeProvider? timeProvider = null,
        IBudgetAlertSink? alertSink = null)
    {
        _options = options ?? new SandboxBudgetOptions();
        var validation = _options.Validate();
        if (!validation.IsSuccess)
            throw new ArgumentException(validation.Error.Message, nameof(options));

        _store = store ?? new InMemoryBudgetStore();
        _timeProvider = timeProvider ?? TimeProvider.System;
        _alertSink = alertSink;
    }

    public SandboxBudgetService(
        SandboxBudgetPolicy policy,
        IBudgetStore? store = null,
        TimeProvider? timeProvider = null,
        IBudgetAlertSink? alertSink = null)
        : this(new SandboxBudgetOptions { Policy = policy ?? throw new ArgumentNullException(nameof(policy)) }, store, timeProvider, alertSink)
    {
    }

    public SandboxBudgetPolicy Policy => _options.Policy;
    public SandboxBudgetOptions Options => _options;

    /// <summary>
    /// Raised synchronously when a visible budget warning, dispatch-cap denial, or month rollover occurs.
    /// </summary>
    public event Action<BudgetAlertEvent>? BudgetAlertRaised;

    public async ValueTask<SandboxBudgetSnapshot> GetSnapshotAsync(CancellationToken ct = default)
    {
        var nowUtc = _timeProvider.GetUtcNow();
        var result = await _store.GetSnapshotAsync(_options.Policy, nowUtc, ct).ConfigureAwait(false);
        await EmitRolloverIfNeededAsync(result.RolledOverPeriod, result.Snapshot, nowUtc, ct).ConfigureAwait(false);
        return result.Snapshot;
    }

    public ValueTask<NoeResult<BudgetReservation>> ReserveAsync(
        BudgetReservationRequest request,
        CancellationToken ct = default) =>
        ReserveAsync(request, BudgetReservationOptions.Default, ct);

    public ValueTask<NoeResult<BudgetReservation>> ReserveAsync(
        BudgetReservationRequest request,
        IntentKey idempotencyKey,
        CancellationToken ct = default) =>
        ReserveAsync(request, BudgetReservationOptions.ForIntent(idempotencyKey), ct);

    public async ValueTask<NoeResult<BudgetReservation>> ReserveAsync(
        BudgetReservationRequest request,
        BudgetReservationOptions options,
        CancellationToken ct = default)
    {
        var decision = await ReserveWithDecisionAsync(request, options, ct).ConfigureAwait(false);
        return decision.IsAllowed
            ? NoeResult<BudgetReservation>.Success(decision.Reservation!)
            : NoeResult<BudgetReservation>.Failure(
                decision.Error ?? new NoeError(NoeErrorCode.BudgetExceeded, "Sandbox budget reservation denied."));
    }

    /// <summary>
    /// Atomically evaluates the active billing period, reclaims expired holds, checks idempotency,
    /// enforces soft/dispatch caps (never blocking emergency evacuation/deletion/sleep), and commits a reservation.
    /// </summary>
    public async ValueTask<BudgetReservationDecision> ReserveWithDecisionAsync(
        BudgetReservationRequest request,
        BudgetReservationOptions? options = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        var effectiveOptions = options ?? BudgetReservationOptions.Default;

        var nowUtc = _timeProvider.GetUtcNow();
        var validation = request.Validate();
        if (!validation.IsSuccess)
        {
            var currentSnapshot = await GetSnapshotAsync(ct).ConfigureAwait(false);
            return new BudgetReservationDecision(
                BudgetReservationDecisionKind.Denied,
                currentSnapshot.State,
                Reservation: null,
                currentSnapshot,
                WasIdempotentReplay: false,
                WarningMessage: null,
                Error: validation.Error);
        }

        var storeResult = await _store.ReserveAtomicAsync(
            request,
            effectiveOptions,
            _options.Policy,
            _options.DeferBackgroundAtSoftCap,
            nowUtc,
            ct).ConfigureAwait(false);

        await EmitRolloverIfNeededAsync(storeResult.RolledOverPeriod, storeResult.Decision.Snapshot, nowUtc, ct)
            .ConfigureAwait(false);

        var decision = storeResult.Decision;
        if (!decision.WasIdempotentReplay)
        {
            if (decision.Decision == BudgetReservationDecisionKind.AllowedWithWarning)
            {
                await EmitAlertAsync(new BudgetAlertEvent(
                    BudgetAlertKind.SoftCapWarning,
                    decision.Snapshot,
                    nowUtc,
                    decision.WarningMessage ?? "Sandbox budget soft cap warning.",
                    IsThresholdCrossing: storeResult.PreviousState == SandboxBudgetState.Nominal,
                    ProjectId: request.ProjectId,
                    SandboxId: request.SandboxId,
                    WorkClass: effectiveOptions.WorkClass), ct).ConfigureAwait(false);

                if (decision.BudgetState == SandboxBudgetState.DispatchCapReached &&
                    storeResult.PreviousState != SandboxBudgetState.DispatchCapReached)
                {
                    await EmitAlertAsync(new BudgetAlertEvent(
                        BudgetAlertKind.DispatchCapReached,
                        decision.Snapshot,
                        nowUtc,
                        string.Create(
                            CultureInfo.InvariantCulture,
                            $"Sandbox budget dispatch cap (${_options.Policy.DispatchCapUsd:F2}) reached."),
                        IsThresholdCrossing: true,
                        ProjectId: request.ProjectId,
                        SandboxId: request.SandboxId,
                        WorkClass: effectiveOptions.WorkClass), ct).ConfigureAwait(false);
                }
            }
            else if (decision.Decision == BudgetReservationDecisionKind.Denied &&
                     decision.Error?.Code == NoeErrorCode.BudgetExceeded)
            {
                await EmitAlertAsync(new BudgetAlertEvent(
                    BudgetAlertKind.ReservationDenied,
                    decision.Snapshot,
                    nowUtc,
                    decision.Error.Message,
                    IsThresholdCrossing: false,
                    ProjectId: request.ProjectId,
                    SandboxId: request.SandboxId,
                    WorkClass: effectiveOptions.WorkClass), ct).ConfigureAwait(false);
            }
        }

        return decision;
    }

    /// <summary>
    /// Evaluates whether an operation kind is permitted under the current budget snapshot without reserving funds.
    /// Emergency evacuation, deletion, and sleep are always permitted regardless of dispatch cap.
    /// </summary>
    public async ValueTask<bool> CanDispatchOperationAsync(
        BudgetOperationKind operationKind,
        decimal estimatedUsd = 0m,
        BudgetWorkClass workClass = BudgetWorkClass.Foreground,
        CancellationToken ct = default)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(estimatedUsd);

        var options = new BudgetReservationOptions(WorkClass: workClass, OperationKind: operationKind);
        if (options.IsEmergencyLifecycle)
            return true;

        var snapshot = await GetSnapshotAsync(ct).ConfigureAwait(false);
        if (snapshot.ProjectedUsd >= snapshot.Policy.DispatchCapUsd ||
            snapshot.ProjectedUsd + estimatedUsd > snapshot.Policy.DispatchCapUsd)
        {
            return false;
        }

        if (_options.DeferBackgroundAtSoftCap &&
            workClass == BudgetWorkClass.Background &&
            snapshot.ProjectedUsd + estimatedUsd >= snapshot.Policy.SoftCapUsd)
        {
            return false;
        }

        return true;
    }

    public ValueTask<bool> ReleaseReservationAsync(LeaseId reservationId, CancellationToken ct = default) =>
        _store.ReleaseAtomicAsync(reservationId, _options.Policy, _timeProvider.GetUtcNow(), ct);

    public ValueTask<bool> ReleaseAsync(LeaseId reservationId, CancellationToken ct = default) =>
        ReleaseReservationAsync(reservationId, ct);

    public ValueTask<bool> ExtendReservationAsync(
        LeaseId reservationId,
        DateTimeOffset newExpiresAtUtc,
        CancellationToken ct = default) =>
        _store.ExtendAtomicAsync(
            reservationId,
            TimeSpan.Zero,
            newExpiresAtUtc,
            _options.Policy,
            _timeProvider.GetUtcNow(),
            ct);

    public ValueTask<bool> ExtendReservationAsync(
        LeaseId reservationId,
        TimeSpan additionalTtl,
        CancellationToken ct = default) =>
        additionalTtl <= TimeSpan.Zero
            ? ValueTask.FromResult(false)
            : _store.ExtendAtomicAsync(
                reservationId,
                additionalTtl,
                minimumExpiresAtUtc: null,
                _options.Policy,
                _timeProvider.GetUtcNow(),
                ct);

    /// <summary>
    /// Reconciles actual billed spend against a reservation and releases its hold atomically.
    /// </summary>
    public async ValueTask<NoeResult<BudgetSettlementResult>> SettleAsync(
        LeaseId reservationId,
        SandboxCostEstimate actualCost,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actualCost);
        ValidateCostEstimate(actualCost);

        var nowUtc = _timeProvider.GetUtcNow();
        var storeResult = await _store.SettleAtomicAsync(reservationId, actualCost, _options.Policy, nowUtc, ct)
            .ConfigureAwait(false);

        if (storeResult.Settlement.IsSuccess)
        {
            var settlement = storeResult.Settlement.Value;
            await EmitRolloverIfNeededAsync(storeResult.RolledOverPeriod, settlement.Snapshot, nowUtc, ct)
                .ConfigureAwait(false);
            await EmitThresholdCrossingsAsync(storeResult.PreviousState, settlement.Snapshot, nowUtc, sandboxId: null, ct)
                .ConfigureAwait(false);
        }

        return storeResult.Settlement;
    }

    /// <summary>
    /// Reconciles a single-category actual USD amount against a reservation and releases its hold atomically.
    /// </summary>
    public ValueTask<NoeResult<BudgetSettlementResult>> SettleAsync(
        LeaseId reservationId,
        decimal actualUsd,
        BudgetCostCategory category = BudgetCostCategory.Compute,
        CancellationToken ct = default)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(actualUsd);

        var cost = category switch
        {
            BudgetCostCategory.Compute => new SandboxCostEstimate(actualUsd, 0m, 0m, 0m),
            BudgetCostCategory.Disk => new SandboxCostEstimate(0m, actualUsd, 0m, 0m),
            BudgetCostCategory.Snapshot => new SandboxCostEstimate(0m, 0m, actualUsd, 0m),
            BudgetCostCategory.Token => new SandboxCostEstimate(0m, 0m, 0m, actualUsd),
            _ => throw new ArgumentOutOfRangeException(nameof(category))
        };

        return SettleAsync(reservationId, cost, ct);
    }

    public async ValueTask RecordAccrualAsync(
        SandboxCostEstimate accrual,
        SandboxId? sandboxId,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(accrual);
        ValidateCostEstimate(accrual);

        var nowUtc = _timeProvider.GetUtcNow();
        var result = await _store.RecordAccrualAsync(accrual, sandboxId, note: null, _options.Policy, nowUtc, ct)
            .ConfigureAwait(false);

        await EmitRolloverIfNeededAsync(result.RolledOverPeriod, result.Snapshot, nowUtc, ct).ConfigureAwait(false);
        await EmitThresholdCrossingsAsync(result.PreviousState, result.Snapshot, nowUtc, sandboxId, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Records pro-rated compute accrual for an awake sandbox interval within the active UTC calendar month.
    /// </summary>
    public async ValueTask<SandboxCostEstimate> RecordComputeAccrualAsync(
        SandboxId sandboxId,
        SandboxPoolConfig pool,
        TimeSpan awakeDuration,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(pool);
        var nowUtc = _timeProvider.GetUtcNow();
        var period = BillingPeriod.FromTimestamp(nowUtc);

        decimal monthlyCompute = SandboxCostCalculator.ResolveMonthlyComputeRateUsd(pool);
        decimal computeUsd = SandboxCostCalculator.ComputeProratedComputeUsd(monthlyCompute, awakeDuration, period);
        var estimate = new SandboxCostEstimate(computeUsd, 0m, 0m, 0m);

        var result = await _store.RecordAccrualAsync(estimate, sandboxId, $"compute:{pool.Name}", _options.Policy, nowUtc, ct)
            .ConfigureAwait(false);
        await EmitRolloverIfNeededAsync(result.RolledOverPeriod, result.Snapshot, nowUtc, ct).ConfigureAwait(false);
        await EmitThresholdCrossingsAsync(result.PreviousState, result.Snapshot, nowUtc, sandboxId, ct).ConfigureAwait(false);
        return estimate;
    }

    /// <summary>
    /// Records pro-rated attached sandbox disk accrual at $0.08/GB-mo (or configured policy rate)
    /// over the active UTC calendar month length.
    /// </summary>
    public async ValueTask<SandboxCostEstimate> RecordDiskAccrualAsync(
        SandboxId sandboxId,
        int diskGb,
        TimeSpan elapsed,
        CancellationToken ct = default)
    {
        var nowUtc = _timeProvider.GetUtcNow();
        var period = BillingPeriod.FromTimestamp(nowUtc);

        decimal diskUsd = SandboxCostCalculator.ComputeProratedDiskUsd(diskGb, elapsed, period, _options.Policy);
        var estimate = new SandboxCostEstimate(0m, diskUsd, 0m, 0m);

        var result = await _store.RecordAccrualAsync(estimate, sandboxId, $"disk:{diskGb}gb", _options.Policy, nowUtc, ct)
            .ConfigureAwait(false);
        await EmitRolloverIfNeededAsync(result.RolledOverPeriod, result.Snapshot, nowUtc, ct).ConfigureAwait(false);
        await EmitThresholdCrossingsAsync(result.PreviousState, result.Snapshot, nowUtc, sandboxId, ct).ConfigureAwait(false);
        return estimate;
    }

    /// <summary>
    /// Records pro-rated stored snapshot accrual at $0.08/GB-mo (or configured policy rate)
    /// over the active UTC calendar month length.
    /// </summary>
    public async ValueTask<SandboxCostEstimate> RecordSnapshotAccrualAsync(
        SnapshotId snapshotId,
        decimal snapshotGb,
        TimeSpan elapsed,
        SandboxId? sandboxId = null,
        CancellationToken ct = default)
    {
        var nowUtc = _timeProvider.GetUtcNow();
        var period = BillingPeriod.FromTimestamp(nowUtc);

        decimal snapshotUsd = SandboxCostCalculator.ComputeProratedSnapshotUsd(snapshotGb, elapsed, period, _options.Policy);
        var estimate = new SandboxCostEstimate(0m, 0m, snapshotUsd, 0m);

        var result = await _store.RecordAccrualAsync(estimate, sandboxId, $"snapshot:{snapshotId}", _options.Policy, nowUtc, ct)
            .ConfigureAwait(false);
        await EmitRolloverIfNeededAsync(result.RolledOverPeriod, result.Snapshot, nowUtc, ct).ConfigureAwait(false);
        await EmitThresholdCrossingsAsync(result.PreviousState, result.Snapshot, nowUtc, sandboxId, ct).ConfigureAwait(false);
        return estimate;
    }

    /// <summary>
    /// Records pro-rated stored snapshot accrual from exact byte count at $0.08/GB-mo.
    /// </summary>
    public async ValueTask<SandboxCostEstimate> RecordSnapshotAccrualByBytesAsync(
        SnapshotId snapshotId,
        long storedBytes,
        TimeSpan elapsed,
        SandboxId? sandboxId = null,
        CancellationToken ct = default)
    {
        var nowUtc = _timeProvider.GetUtcNow();
        var period = BillingPeriod.FromTimestamp(nowUtc);

        decimal snapshotUsd = SandboxCostCalculator.ComputeProratedSnapshotUsdFromBytes(storedBytes, elapsed, period, _options.Policy);
        var estimate = new SandboxCostEstimate(0m, 0m, snapshotUsd, 0m);

        var result = await _store.RecordAccrualAsync(estimate, sandboxId, $"snapshot:{snapshotId}", _options.Policy, nowUtc, ct)
            .ConfigureAwait(false);
        await EmitRolloverIfNeededAsync(result.RolledOverPeriod, result.Snapshot, nowUtc, ct).ConfigureAwait(false);
        await EmitThresholdCrossingsAsync(result.PreviousState, result.Snapshot, nowUtc, sandboxId, ct).ConfigureAwait(false);
        return estimate;
    }

    public ValueTask<SandboxCostEstimate> EstimatePlacementAsync(
        SandboxPoolConfig pool,
        TimeSpan expectedAwakeDuration,
        decimal snapshotGb,
        decimal estimatedTokenUsd,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        var period = BillingPeriod.FromTimestamp(_timeProvider.GetUtcNow());
        var estimate = SandboxCostCalculator.EstimatePlacementCost(
            pool,
            expectedAwakeDuration,
            snapshotGb,
            estimatedTokenUsd,
            period,
            _options.Policy);
        return ValueTask.FromResult(estimate);
    }

    public SandboxCostEstimate EstimateMonthlyCost(
        SandboxPoolConfig pool,
        decimal awakeFraction = 1m,
        decimal snapshotGb = 0m,
        decimal tokenUsd = 0m) =>
        SandboxCostCalculator.EstimateMonthlyCost(pool, awakeFraction, snapshotGb, tokenUsd, _options.Policy);

    public SandboxCostEstimate EstimateMonthlyCost(
        decimal monthlyComputeRateUsd,
        decimal awakeFraction,
        int diskGb,
        decimal snapshotGb = 0m,
        decimal tokenUsd = 0m) =>
        SandboxCostCalculator.EstimateMonthlyCost(monthlyComputeRateUsd, awakeFraction, diskGb, snapshotGb, tokenUsd, _options.Policy);

    /// <summary>
    /// Tracks an attached sandbox disk in the committed monthly floor (disks keep billing while sleeping).
    /// </summary>
    public ValueTask TrackSandboxDiskAsync(SandboxId sandboxId, int diskGb, CancellationToken ct = default) =>
        _store.UpsertDiskCommitmentAsync(sandboxId, diskGb, _timeProvider.GetUtcNow(), ct);

    public ValueTask<bool> UntrackSandboxDiskAsync(SandboxId sandboxId, CancellationToken ct = default) =>
        _store.RemoveDiskCommitmentAsync(sandboxId, ct);

    /// <summary>
    /// Tracks a stored snapshot in the committed monthly floor ($0.08/GB-mo).
    /// </summary>
    public ValueTask TrackSnapshotStorageAsync(SnapshotId snapshotId, decimal snapshotGb, CancellationToken ct = default) =>
        _store.UpsertSnapshotCommitmentAsync(snapshotId, snapshotGb, _timeProvider.GetUtcNow(), ct);

    public ValueTask<bool> UntrackSnapshotStorageAsync(SnapshotId snapshotId, CancellationToken ct = default) =>
        _store.RemoveSnapshotCommitmentAsync(snapshotId, ct);

    public ValueTask<MonthlyBudgetReconciliation> ReconcileMonthAsync(CancellationToken ct = default) =>
        _store.ReconcilePeriodAsync(_options.Policy, _timeProvider.GetUtcNow(), ct);

    public ValueTask<IReadOnlyList<BudgetReservation>> GetActiveReservationsAsync(CancellationToken ct = default) =>
        _store.GetActiveReservationsAsync(_timeProvider.GetUtcNow(), ct);

    public ValueTask<IReadOnlyList<BudgetAccrualRecord>> GetAccrualsAsync(
        string? periodKey = null,
        CancellationToken ct = default) =>
        _store.GetAccrualsAsync(periodKey, ct);

    public ValueTask<IReadOnlyList<MonthlyBudgetReconciliation>> GetReconciliationHistoryAsync(
        CancellationToken ct = default) =>
        _store.GetReconciliationsAsync(ct);

    private static void ValidateCostEstimate(SandboxCostEstimate cost)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(cost.ComputeUsd);
        ArgumentOutOfRangeException.ThrowIfNegative(cost.DiskUsd);
        ArgumentOutOfRangeException.ThrowIfNegative(cost.SnapshotUsd);
        ArgumentOutOfRangeException.ThrowIfNegative(cost.TokenUsd);
    }

    private async ValueTask EmitThresholdCrossingsAsync(
        SandboxBudgetState previousState,
        SandboxBudgetSnapshot postSnapshot,
        DateTimeOffset nowUtc,
        SandboxId? sandboxId,
        CancellationToken ct)
    {
        if (previousState == SandboxBudgetState.Nominal &&
            postSnapshot.State >= SandboxBudgetState.SoftCapReached)
        {
            await EmitAlertAsync(new BudgetAlertEvent(
                BudgetAlertKind.SoftCapWarning,
                postSnapshot,
                nowUtc,
                string.Create(
                    CultureInfo.InvariantCulture,
                    $"Sandbox budget soft cap ({postSnapshot.Policy.SoftCapPercent}%, ${postSnapshot.Policy.SoftCapUsd:F2}) reached: projected ${postSnapshot.ProjectedUsd:F2}."),
                IsThresholdCrossing: true,
                SandboxId: sandboxId), ct).ConfigureAwait(false);
        }

        if (previousState != SandboxBudgetState.DispatchCapReached &&
            postSnapshot.State == SandboxBudgetState.DispatchCapReached)
        {
            await EmitAlertAsync(new BudgetAlertEvent(
                BudgetAlertKind.DispatchCapReached,
                postSnapshot,
                nowUtc,
                string.Create(
                    CultureInfo.InvariantCulture,
                    $"Sandbox budget dispatch cap (${postSnapshot.Policy.DispatchCapUsd:F2}) reached: projected ${postSnapshot.ProjectedUsd:F2}."),
                IsThresholdCrossing: true,
                SandboxId: sandboxId), ct).ConfigureAwait(false);
        }
    }

    private ValueTask EmitRolloverIfNeededAsync(
        MonthlyBudgetReconciliation? rolledOver,
        SandboxBudgetSnapshot newPeriodSnapshot,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        if (rolledOver is null)
            return ValueTask.CompletedTask;

        var alert = new BudgetAlertEvent(
            BudgetAlertKind.MonthRolledOver,
            newPeriodSnapshot,
            nowUtc,
            string.Create(
                CultureInfo.InvariantCulture,
                $"Billing month '{rolledOver.PeriodKey}' closed and reconciled at ${rolledOver.TotalAccruedUsd:F2}; new UTC month started."),
            IsThresholdCrossing: false);

        return EmitAlertAsync(alert, ct);
    }

    private async ValueTask EmitAlertAsync(BudgetAlertEvent alert, CancellationToken ct)
    {
        // The ledger has committed. Even cancellation of a notification must not hide a lease or settlement.
        foreach (var handler in Delegate.EnumerateInvocationList(BudgetAlertRaised))
        {
            try
            {
                handler(alert);
            }
            catch (Exception ex) when (ex is not (OutOfMemoryException or StackOverflowException or AccessViolationException))
            {
                Trace.TraceWarning("Budget alert handler failed for {0} ({1}).", alert.Kind, ex.GetType().Name);
            }
        }

        if (_alertSink is null)
            return;

        try
        {
            await _alertSink.OnBudgetAlertAsync(alert, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not (OutOfMemoryException or StackOverflowException or AccessViolationException))
        {
            Trace.TraceWarning("Budget alert sink failed for {0} ({1}).", alert.Kind, ex.GetType().Name);
        }
    }
}
