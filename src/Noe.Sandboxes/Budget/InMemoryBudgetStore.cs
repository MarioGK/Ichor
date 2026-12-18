using System.Globalization;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Sandboxes.Budget;

/// <summary>
/// Thread-safe in-memory <see cref="IBudgetStore"/> implementation.
/// Serializes all reserve, settle, release, accrual, and rollover operations under a single lock
/// so concurrent reservation requests can never oversubscribe past the dispatch cap.
/// </summary>
public sealed class InMemoryBudgetStore : IBudgetStore
{
    private readonly Lock _gate = new();

    private BillingPeriod? _activePeriod;
    private readonly Dictionary<LeaseId, BudgetReservationRecord> _reservations = [];
    private readonly Dictionary<string, LeaseId> _activeIdempotencyKeys = new(StringComparer.Ordinal);
    private readonly List<BudgetAccrualRecord> _accruals = [];
    private readonly Dictionary<SandboxId, int> _diskCommitmentsGb = [];
    private readonly Dictionary<SnapshotId, decimal> _snapshotCommitmentsGb = [];
    private readonly Dictionary<string, MonthlyBudgetReconciliation> _reconciliations = new(StringComparer.Ordinal);

    public ValueTask<BudgetStoreSnapshotResult> GetSnapshotAsync(
        SandboxBudgetPolicy policy,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(policy);
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            var rolledOver = EnsureActivePeriodAndReclaimExpired_NoLock(policy, nowUtc);
            var snapshot = BuildSnapshot_NoLock(policy, nowUtc);
            return ValueTask.FromResult(new BudgetStoreSnapshotResult(snapshot, rolledOver));
        }
    }

    public ValueTask<BudgetStoreReserveResult> ReserveAtomicAsync(
        BudgetReservationRequest request,
        BudgetReservationOptions options,
        SandboxBudgetPolicy policy,
        bool deferBackgroundAtSoftCap,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);
        ArgumentNullException.ThrowIfNull(options);
        ArgumentNullException.ThrowIfNull(policy);
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            var rolledOver = EnsureActivePeriodAndReclaimExpired_NoLock(policy, nowUtc);
            var previousSnapshot = BuildSnapshot_NoLock(policy, nowUtc);
            var previousState = previousSnapshot.State;

            string? effectiveKey = ResolveIdempotencyKey(request, options);
            if (effectiveKey is not null && _activeIdempotencyKeys.TryGetValue(effectiveKey, out var existingId))
            {
                if (_reservations.TryGetValue(existingId, out var existingRecord) &&
                    existingRecord.State == BudgetReservationState.Active)
                {
                    if (!MatchesReservationRequest(existingRecord.Reservation, request))
                    {
                        var conflictError = new NoeError(
                            NoeErrorCode.IdempotencyConflict,
                            $"Active budget reservation for key '{effectiveKey}' has different request parameters.");
                        var conflictDecision = new BudgetReservationDecision(
                            BudgetReservationDecisionKind.Denied,
                            previousState,
                            Reservation: null,
                            previousSnapshot,
                            WasIdempotentReplay: false,
                            WarningMessage: null,
                            Error: conflictError);
                        return ValueTask.FromResult(new BudgetStoreReserveResult(conflictDecision, previousState, rolledOver));
                    }

                    var replayDecisionKind = previousState == SandboxBudgetState.Nominal
                        ? BudgetReservationDecisionKind.Allowed
                        : BudgetReservationDecisionKind.AllowedWithWarning;
                    string? replayWarning = replayDecisionKind == BudgetReservationDecisionKind.AllowedWithWarning
                        ? FormatWarningMessage(previousSnapshot, options)
                        : null;

                    var replayDecision = new BudgetReservationDecision(
                        replayDecisionKind,
                        previousState,
                        existingRecord.Reservation,
                        previousSnapshot,
                        WasIdempotentReplay: true,
                        WarningMessage: replayWarning);

                    return ValueTask.FromResult(new BudgetStoreReserveResult(replayDecision, previousState, rolledOver));
                }

                _activeIdempotencyKeys.Remove(effectiveKey);
            }

            decimal currentProjected = previousSnapshot.ProjectedUsd;
            decimal projectedAfter = currentProjected + request.ReservedUsd;

            if (!options.IsEmergencyLifecycle)
            {
                if (currentProjected >= policy.DispatchCapUsd || projectedAfter > policy.DispatchCapUsd)
                {
                    string reason = string.Create(
                        CultureInfo.InvariantCulture,
                        $"Sandbox budget dispatch cap (${policy.DispatchCapUsd:F2}) exceeded: projected ${currentProjected:F2} + requested ${request.ReservedUsd:F2} = ${projectedAfter:F2}.");
                    var error = new NoeError(NoeErrorCode.BudgetExceeded, reason);
                    var deniedDecision = new BudgetReservationDecision(
                        BudgetReservationDecisionKind.Denied,
                        SandboxBudgetState.DispatchCapReached,
                        Reservation: null,
                        previousSnapshot,
                        WasIdempotentReplay: false,
                        WarningMessage: null,
                        Error: error);
                    return ValueTask.FromResult(new BudgetStoreReserveResult(deniedDecision, previousState, rolledOver));
                }

                if (deferBackgroundAtSoftCap &&
                    options.WorkClass == BudgetWorkClass.Background &&
                    projectedAfter >= policy.SoftCapUsd)
                {
                    string reason = string.Create(
                        CultureInfo.InvariantCulture,
                        $"Sandbox budget soft cap (${policy.SoftCapUsd:F2}, {policy.SoftCapPercent}%) reached; background dispatch deferred at projected ${projectedAfter:F2}.");
                    var error = new NoeError(NoeErrorCode.BudgetExceeded, reason);
                    var deferredDecision = new BudgetReservationDecision(
                        BudgetReservationDecisionKind.Denied,
                        SandboxBudgetState.SoftCapReached,
                        Reservation: null,
                        previousSnapshot,
                        WasIdempotentReplay: false,
                        WarningMessage: reason,
                        Error: error);
                    return ValueTask.FromResult(new BudgetStoreReserveResult(deferredDecision, previousState, rolledOver));
                }
            }

            var utcNow = nowUtc.ToUniversalTime();
            var reservation = new BudgetReservation(
                ReservationId: LeaseId.New(),
                ProjectId: request.ProjectId,
                ThreadId: request.ThreadId,
                SandboxId: request.SandboxId,
                ReservedUsd: request.ReservedUsd,
                AuthorityTerm: request.AuthorityTerm,
                CreatedAtUtc: utcNow,
                ExpiresAtUtc: utcNow + request.Ttl,
                Purpose: request.Purpose);

            var period = _activePeriod!.Value;
            var record = new BudgetReservationRecord(
                reservation,
                period.PeriodKey,
                effectiveKey,
                BudgetReservationState.Active);

            _reservations[reservation.ReservationId] = record;
            if (effectiveKey is not null)
                _activeIdempotencyKeys[effectiveKey] = reservation.ReservationId;

            var postSnapshot = BuildSnapshot_NoLock(policy, utcNow);
            var postState = postSnapshot.State;

            BudgetReservationDecisionKind decisionKind;
            string? warningMessage;
            if (postState == SandboxBudgetState.Nominal)
            {
                decisionKind = BudgetReservationDecisionKind.Allowed;
                warningMessage = null;
            }
            else
            {
                decisionKind = BudgetReservationDecisionKind.AllowedWithWarning;
                warningMessage = FormatWarningMessage(postSnapshot, options);
            }

            var decision = new BudgetReservationDecision(
                decisionKind,
                postState,
                reservation,
                postSnapshot,
                WasIdempotentReplay: false,
                WarningMessage: warningMessage);

            return ValueTask.FromResult(new BudgetStoreReserveResult(decision, previousState, rolledOver));
        }
    }

    public ValueTask<BudgetStoreSettleResult> SettleAtomicAsync(
        LeaseId reservationId,
        SandboxCostEstimate actualCost,
        SandboxBudgetPolicy policy,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(actualCost);
        ArgumentNullException.ThrowIfNull(policy);
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            var rolledOver = EnsureActivePeriodAndReclaimExpired_NoLock(policy, nowUtc);
            var previousState = BuildSnapshot_NoLock(policy, nowUtc).State;

            if (!_reservations.TryGetValue(reservationId, out var existing))
            {
                var notFound = NoeResult<BudgetSettlementResult>.Failure(
                    NoeErrorCode.NotFound,
                    $"Budget reservation '{reservationId}' was not found.");
                return ValueTask.FromResult(new BudgetStoreSettleResult(notFound, previousState, rolledOver));
            }

            if (existing.State is BudgetReservationState.Settled or BudgetReservationState.Released)
            {
                var conflict = NoeResult<BudgetSettlementResult>.Failure(
                    NoeErrorCode.Conflict,
                    $"Budget reservation '{reservationId}' is already {existing.State.ToString().ToLowerInvariant()}.");
                return ValueTask.FromResult(new BudgetStoreSettleResult(conflict, previousState, rolledOver));
            }

            bool wasExpired = existing.State == BudgetReservationState.Expired;
            var utcNow = nowUtc.ToUniversalTime();

            var settledRecord = existing with
            {
                State = BudgetReservationState.Settled,
                ActualUsd = actualCost.TotalUsd,
                SettledAtUtc = utcNow
            };
            _reservations[reservationId] = settledRecord;

            if (existing.IdempotencyKey is not null &&
                _activeIdempotencyKeys.TryGetValue(existing.IdempotencyKey, out var mappedId) &&
                mappedId == reservationId)
            {
                _activeIdempotencyKeys.Remove(existing.IdempotencyKey);
            }

            var period = _activePeriod!.Value;
            _accruals.Add(new BudgetAccrualRecord(
                AccrualId: Guid.CreateVersion7().ToString("D"),
                PeriodKey: period.PeriodKey,
                SandboxId: existing.Reservation.SandboxId,
                ReservationId: reservationId,
                Cost: actualCost,
                RecordedAtUtc: utcNow,
                Note: $"settle:{existing.Reservation.Purpose}"));

            var postSnapshot = BuildSnapshot_NoLock(policy, utcNow);
            decimal deltaUsd = actualCost.TotalUsd - existing.Reservation.ReservedUsd;

            var settlement = new BudgetSettlementResult(
                ReservationId: reservationId,
                ReservedUsd: existing.Reservation.ReservedUsd,
                ActualCost: actualCost,
                DeltaUsd: deltaUsd,
                WasExpiredBeforeSettle: wasExpired,
                SettledAtUtc: utcNow,
                Snapshot: postSnapshot);

            return ValueTask.FromResult(new BudgetStoreSettleResult(
                NoeResult<BudgetSettlementResult>.Success(settlement),
                previousState,
                rolledOver));
        }
    }

    public ValueTask<bool> ReleaseAtomicAsync(
        LeaseId reservationId,
        SandboxBudgetPolicy policy,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(policy);
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            EnsureActivePeriodAndReclaimExpired_NoLock(policy, nowUtc);

            if (!_reservations.TryGetValue(reservationId, out var existing) ||
                existing.State != BudgetReservationState.Active)
            {
                return ValueTask.FromResult(false);
            }

            var utcNow = nowUtc.ToUniversalTime();
            _reservations[reservationId] = existing with
            {
                State = BudgetReservationState.Released,
                ReleasedAtUtc = utcNow
            };

            if (existing.IdempotencyKey is not null &&
                _activeIdempotencyKeys.TryGetValue(existing.IdempotencyKey, out var mappedId) &&
                mappedId == reservationId)
            {
                _activeIdempotencyKeys.Remove(existing.IdempotencyKey);
            }

            return ValueTask.FromResult(true);
        }
    }

    public ValueTask<bool> ExtendAtomicAsync(
        LeaseId reservationId,
        TimeSpan additionalTtl,
        DateTimeOffset? minimumExpiresAtUtc,
        SandboxBudgetPolicy policy,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(policy);
        ct.ThrowIfCancellationRequested();

        if (additionalTtl < TimeSpan.Zero || (additionalTtl == TimeSpan.Zero && minimumExpiresAtUtc is null))
            return ValueTask.FromResult(false);

        lock (_gate)
        {
            EnsureActivePeriodAndReclaimExpired_NoLock(policy, nowUtc);

            if (!_reservations.TryGetValue(reservationId, out var existing) ||
                existing.State != BudgetReservationState.Active)
            {
                return ValueTask.FromResult(false);
            }

            var utcNow = nowUtc.ToUniversalTime();
            var targetExpiry = existing.Reservation.ExpiresAtUtc + additionalTtl;
            if (minimumExpiresAtUtc is { } minExpiry)
            {
                var utcMin = minExpiry.ToUniversalTime();
                if (utcMin > targetExpiry)
                    targetExpiry = utcMin;
            }

            if (targetExpiry <= utcNow)
                return ValueTask.FromResult(false);

            _reservations[reservationId] = existing with
            {
                Reservation = existing.Reservation with { ExpiresAtUtc = targetExpiry }
            };

            return ValueTask.FromResult(true);
        }
    }

    public ValueTask<BudgetStoreAccrualResult> RecordAccrualAsync(
        SandboxCostEstimate accrual,
        SandboxId? sandboxId,
        string? note,
        SandboxBudgetPolicy policy,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(accrual);
        ArgumentNullException.ThrowIfNull(policy);
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            var rolledOver = EnsureActivePeriodAndReclaimExpired_NoLock(policy, nowUtc);
            var previousState = BuildSnapshot_NoLock(policy, nowUtc).State;
            var utcNow = nowUtc.ToUniversalTime();
            var period = _activePeriod!.Value;

            var record = new BudgetAccrualRecord(
                AccrualId: Guid.CreateVersion7().ToString("D"),
                PeriodKey: period.PeriodKey,
                SandboxId: sandboxId,
                ReservationId: null,
                Cost: accrual,
                RecordedAtUtc: utcNow,
                Note: note);

            _accruals.Add(record);
            var postSnapshot = BuildSnapshot_NoLock(policy, utcNow);

            return ValueTask.FromResult(new BudgetStoreAccrualResult(record, postSnapshot, previousState, rolledOver));
        }
    }

    public ValueTask UpsertDiskCommitmentAsync(
        SandboxId sandboxId,
        int diskGb,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(diskGb);
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            if (diskGb == 0)
                _diskCommitmentsGb.Remove(sandboxId);
            else
                _diskCommitmentsGb[sandboxId] = diskGb;
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask<bool> RemoveDiskCommitmentAsync(SandboxId sandboxId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            return ValueTask.FromResult(_diskCommitmentsGb.Remove(sandboxId));
        }
    }

    public ValueTask UpsertSnapshotCommitmentAsync(
        SnapshotId snapshotId,
        decimal snapshotGb,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(snapshotGb);
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            if (snapshotGb == 0m)
                _snapshotCommitmentsGb.Remove(snapshotId);
            else
                _snapshotCommitmentsGb[snapshotId] = snapshotGb;
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask<bool> RemoveSnapshotCommitmentAsync(SnapshotId snapshotId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            return ValueTask.FromResult(_snapshotCommitmentsGb.Remove(snapshotId));
        }
    }

    public ValueTask<MonthlyBudgetReconciliation> ReconcilePeriodAsync(
        SandboxBudgetPolicy policy,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(policy);
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            var rolledOver = EnsureActivePeriodAndReclaimExpired_NoLock(policy, nowUtc);
            var utcNow = nowUtc.ToUniversalTime();
            var period = _activePeriod!.Value;

            var summary = BuildReconciliation_NoLock(period, policy, utcNow);
            _reconciliations[period.PeriodKey] = summary;
            return ValueTask.FromResult(rolledOver is not null && rolledOver.PeriodKey == summary.PeriodKey ? rolledOver : summary);
        }
    }

    public ValueTask<IReadOnlyList<BudgetReservation>> GetActiveReservationsAsync(
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            ReclaimExpired_NoLock(nowUtc);
            var active = new List<BudgetReservation>();
            foreach (var record in _reservations.Values)
            {
                if (record.State == BudgetReservationState.Active)
                    active.Add(record.Reservation);
            }

            return ValueTask.FromResult<IReadOnlyList<BudgetReservation>>(active);
        }
    }

    public ValueTask<IReadOnlyList<BudgetAccrualRecord>> GetAccrualsAsync(
        string? periodKey,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            if (periodKey is null)
                return ValueTask.FromResult<IReadOnlyList<BudgetAccrualRecord>>([.. _accruals]);

            var filtered = _accruals
                .Where(a => string.Equals(a.PeriodKey, periodKey, StringComparison.Ordinal))
                .ToList();
            return ValueTask.FromResult<IReadOnlyList<BudgetAccrualRecord>>(filtered);
        }
    }

    public ValueTask<IReadOnlyList<MonthlyBudgetReconciliation>> GetReconciliationsAsync(CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            var ordered = _reconciliations.Values
                .OrderBy(r => r.PeriodStartUtc)
                .ToList();
            return ValueTask.FromResult<IReadOnlyList<MonthlyBudgetReconciliation>>(ordered);
        }
    }

    private MonthlyBudgetReconciliation? EnsureActivePeriodAndReclaimExpired_NoLock(
        SandboxBudgetPolicy policy,
        DateTimeOffset nowUtc)
    {
        var utcNow = nowUtc.ToUniversalTime();
        ReclaimExpired_NoLock(utcNow);

        var targetPeriod = BillingPeriod.FromTimestamp(utcNow);
        if (_activePeriod is null)
        {
            _activePeriod = targetPeriod;
            return null;
        }

        var current = _activePeriod.Value;
        if (current.PeriodKey == targetPeriod.PeriodKey)
            return null;

        // Close and archive the previous period before advancing to the new UTC calendar month.
        var reconciliation = BuildReconciliation_NoLock(current, policy, utcNow);
        _reconciliations[current.PeriodKey] = reconciliation;
        _activePeriod = targetPeriod;
        return reconciliation;
    }

    private void ReclaimExpired_NoLock(DateTimeOffset nowUtc)
    {
        var utcNow = nowUtc.ToUniversalTime();
        List<LeaseId>? expiredIds = null;

        foreach (var (id, record) in _reservations)
        {
            if (record.State == BudgetReservationState.Active && record.Reservation.IsExpired(utcNow))
            {
                expiredIds ??= [];
                expiredIds.Add(id);
            }
        }

        if (expiredIds is null)
            return;

        foreach (var id in expiredIds)
        {
            var record = _reservations[id];
            _reservations[id] = record with { State = BudgetReservationState.Expired };

            if (record.IdempotencyKey is not null &&
                _activeIdempotencyKeys.TryGetValue(record.IdempotencyKey, out var mappedId) &&
                mappedId == id)
            {
                _activeIdempotencyKeys.Remove(record.IdempotencyKey);
            }
        }
    }

    private SandboxBudgetSnapshot BuildSnapshot_NoLock(SandboxBudgetPolicy policy, DateTimeOffset nowUtc)
    {
        var utcNow = nowUtc.ToUniversalTime();
        var period = _activePeriod ?? BillingPeriod.FromTimestamp(utcNow);

        decimal compute = 0m;
        decimal disk = 0m;
        decimal snapshot = 0m;
        decimal token = 0m;

        foreach (var entry in _accruals)
        {
            if (!string.Equals(entry.PeriodKey, period.PeriodKey, StringComparison.Ordinal))
                continue;

            compute += entry.Cost.ComputeUsd;
            disk += entry.Cost.DiskUsd;
            snapshot += entry.Cost.SnapshotUsd;
            token += entry.Cost.TokenUsd;
        }

        decimal activeReserved = 0m;
        foreach (var record in _reservations.Values)
        {
            if (record.State == BudgetReservationState.Active)
                activeReserved += record.Reservation.ReservedUsd;
        }

        decimal committedFloor = ComputeCommittedFloor_NoLock(policy);

        return new SandboxBudgetSnapshot(
            PeriodStartUtc: period.StartUtc,
            PeriodEndUtc: period.EndUtc,
            Policy: policy,
            AccruedComputeUsd: compute,
            AccruedDiskUsd: disk,
            AccruedSnapshotUsd: snapshot,
            AccruedTokenUsd: token,
            ActiveReservedUsd: activeReserved,
            CommittedMonthlyFloorUsd: committedFloor,
            CapturedAtUtc: utcNow);
    }

    private MonthlyBudgetReconciliation BuildReconciliation_NoLock(
        BillingPeriod period,
        SandboxBudgetPolicy policy,
        DateTimeOffset reconciledAtUtc)
    {
        decimal compute = 0m;
        decimal disk = 0m;
        decimal snapshot = 0m;
        decimal token = 0m;

        foreach (var entry in _accruals)
        {
            if (!string.Equals(entry.PeriodKey, period.PeriodKey, StringComparison.Ordinal))
                continue;

            compute += entry.Cost.ComputeUsd;
            disk += entry.Cost.DiskUsd;
            snapshot += entry.Cost.SnapshotUsd;
            token += entry.Cost.TokenUsd;
        }

        int settledCount = 0;
        int expiredCount = 0;
        int releasedCount = 0;
        decimal carryOverReserved = 0m;

        foreach (var record in _reservations.Values)
        {
            if (string.Equals(record.PeriodKey, period.PeriodKey, StringComparison.Ordinal))
            {
                switch (record.State)
                {
                    case BudgetReservationState.Settled:
                        settledCount++;
                        break;
                    case BudgetReservationState.Expired:
                        expiredCount++;
                        break;
                    case BudgetReservationState.Released:
                        releasedCount++;
                        break;
                    case BudgetReservationState.Active:
                        carryOverReserved += record.Reservation.ReservedUsd;
                        break;
                }
            }
            else if (record.State == BudgetReservationState.Active)
            {
                carryOverReserved += record.Reservation.ReservedUsd;
            }
        }

        return new MonthlyBudgetReconciliation(
            PeriodKey: period.PeriodKey,
            PeriodStartUtc: period.StartUtc,
            PeriodEndUtc: period.EndUtc,
            Policy: policy,
            AccruedComputeUsd: compute,
            AccruedDiskUsd: disk,
            AccruedSnapshotUsd: snapshot,
            AccruedTokenUsd: token,
            CommittedMonthlyFloorUsd: ComputeCommittedFloor_NoLock(policy),
            CarryOverActiveReservedUsd: carryOverReserved,
            SettledReservationCount: settledCount,
            ExpiredReservationCount: expiredCount,
            ReleasedReservationCount: releasedCount,
            ReconciledAtUtc: reconciledAtUtc);
    }

    private decimal ComputeCommittedFloor_NoLock(SandboxBudgetPolicy policy)
    {
        long totalDiskGb = 0;
        foreach (int gb in _diskCommitmentsGb.Values)
            totalDiskGb += gb;

        decimal totalSnapshotGb = 0m;
        foreach (decimal gb in _snapshotCommitmentsGb.Values)
            totalSnapshotGb += gb;

        decimal diskFloor = Math.Round(totalDiskGb * policy.DiskUsdPerGbMonth, SandboxCostCalculator.MonthlyDecimalPlaces, MidpointRounding.AwayFromZero);
        decimal snapshotFloor = Math.Round(totalSnapshotGb * policy.SnapshotUsdPerGbMonth, SandboxCostCalculator.MonthlyDecimalPlaces, MidpointRounding.AwayFromZero);
        return diskFloor + snapshotFloor;
    }

    internal static string? ResolveIdempotencyKey(BudgetReservationRequest request, BudgetReservationOptions options)
    {
        if (!string.IsNullOrWhiteSpace(options.IdempotencyKey))
            return options.IdempotencyKey.Trim();

        return SandboxBudgetKeys.TryExtractIdempotencyKey(request.Purpose);
    }

    internal static bool MatchesReservationRequest(BudgetReservation existing, BudgetReservationRequest incoming) =>
        existing.ProjectId == incoming.ProjectId &&
        existing.ThreadId == incoming.ThreadId &&
        existing.SandboxId == incoming.SandboxId &&
        existing.ReservedUsd == incoming.ReservedUsd;

    internal static string FormatWarningMessage(SandboxBudgetSnapshot snapshot, BudgetReservationOptions options)
    {
        if (options.IsEmergencyLifecycle && snapshot.State == SandboxBudgetState.DispatchCapReached)
        {
            return string.Create(
                CultureInfo.InvariantCulture,
                $"Emergency lifecycle operation '{options.OperationKind}' permitted while budget dispatch cap is reached (${snapshot.ProjectedUsd:F2} / ${snapshot.Policy.DispatchCapUsd:F2}).");
        }

        if (snapshot.State == SandboxBudgetState.DispatchCapReached)
        {
            return string.Create(
                CultureInfo.InvariantCulture,
                $"Sandbox budget reached 100% dispatch cap (${snapshot.ProjectedUsd:F2} / ${snapshot.Policy.DispatchCapUsd:F2}); new non-emergency dispatches are now blocked.");
        }

        return string.Create(
            CultureInfo.InvariantCulture,
            $"Sandbox budget soft cap ({snapshot.Policy.SoftCapPercent}%, ${snapshot.Policy.SoftCapUsd:F2}) reached: projected ${snapshot.ProjectedUsd:F2} of ${snapshot.Policy.MonthlyBudgetUsd:F2} monthly budget.");
    }
}
