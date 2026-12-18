using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Sandboxes.Budget;

/// <summary>
/// Configuration for <see cref="SandboxBudgetService"/> (§10.10, §24.1).
/// </summary>
public sealed class SandboxBudgetOptions
{
    public SandboxBudgetPolicy Policy { get; set; } = new();

    /// <summary>
    /// When <c>true</c>, <see cref="BudgetWorkClass.Background"/> reservations are deferred once
    /// the soft cap is reached while <see cref="BudgetWorkClass.Foreground"/> and
    /// <see cref="BudgetWorkClass.Critical"/> reservations continue with a warning.
    /// Defaults to <c>false</c> (all non-emergency work warns between soft cap and 100% dispatch cap).
    /// </summary>
    public bool DeferBackgroundAtSoftCap { get; set; }

    public NoeResult<SandboxBudgetOptions> Validate()
    {
        if (Policy is null)
            return NoeResult<SandboxBudgetOptions>.Failure(NoeErrorCode.ValidationFailed, "SandboxBudgetPolicy is required.");

        var policyResult = Policy.Validate();
        if (!policyResult.IsSuccess)
            return NoeResult<SandboxBudgetOptions>.Failure(policyResult.Error);

        return NoeResult<SandboxBudgetOptions>.Success(this);
    }

    public static SandboxBudgetOptions FromAgent37Options(Agent37ProviderOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        return new SandboxBudgetOptions
        {
            Policy = new SandboxBudgetPolicy(
                MonthlyBudgetUsd: options.MonthlyBudgetUsd,
                SoftCapPercent: options.SoftCapPercent,
                DispatchCapPercent: SandboxDefaults.DefaultDispatchCapPercent,
                DiskUsdPerGbMonth: SandboxDefaults.DiskUsdPerGbMonth,
                SnapshotUsdPerGbMonth: SandboxDefaults.SnapshotUsdPerGbMonth)
        };
    }
}

/// <summary>
/// Admission decision for a budget reservation request.
/// </summary>
public enum BudgetReservationDecisionKind
{
    Allowed,
    AllowedWithWarning,
    Denied
}

/// <summary>
/// Priority class of work requesting budget headroom.
/// </summary>
public enum BudgetWorkClass
{
    Foreground,
    Background,
    Critical,
    EmergencyLifecycle
}

/// <summary>
/// Sandbox operation classification used to guarantee that emergency evacuation, deletion,
/// and sleep are never blocked by budget dispatch caps (§10.6, §10.10).
/// </summary>
public enum BudgetOperationKind
{
    CreateSandbox,
    WakeSandbox,
    RunTurn,
    EvacuateSandbox,
    DeleteSandbox,
    SleepSandbox
}

/// <summary>
/// Spend category for budget accruals and settlements.
/// </summary>
public enum BudgetCostCategory
{
    Compute,
    Disk,
    Snapshot,
    Token
}

/// <summary>
/// Lifecycle state of a persisted budget reservation.
/// </summary>
public enum BudgetReservationState
{
    Active,
    Settled,
    Released,
    Expired
}

/// <summary>
/// Additional options for an atomic reservation request (idempotency key, work class, operation kind).
/// </summary>
public sealed record BudgetReservationOptions(
    string? IdempotencyKey = null,
    BudgetWorkClass WorkClass = BudgetWorkClass.Foreground,
    BudgetOperationKind OperationKind = BudgetOperationKind.RunTurn)
{
    public static BudgetReservationOptions Default { get; } = new();

    public bool IsEmergencyLifecycle =>
        WorkClass == BudgetWorkClass.EmergencyLifecycle ||
        OperationKind is BudgetOperationKind.EvacuateSandbox or BudgetOperationKind.DeleteSandbox or BudgetOperationKind.SleepSandbox;

    public static BudgetReservationOptions ForIntent(
        IntentKey idempotencyKey,
        BudgetWorkClass workClass = BudgetWorkClass.Foreground,
        BudgetOperationKind operationKind = BudgetOperationKind.RunTurn)
    {
        ArgumentException.ThrowIfNullOrEmpty(idempotencyKey.Value);
        return new BudgetReservationOptions(idempotencyKey.Value, workClass, operationKind);
    }

    public static BudgetReservationOptions ForEmergency(
        BudgetOperationKind operationKind,
        string? idempotencyKey = null)
    {
        if (operationKind is not (BudgetOperationKind.EvacuateSandbox or BudgetOperationKind.DeleteSandbox or BudgetOperationKind.SleepSandbox))
        {
            throw new ArgumentOutOfRangeException(
                nameof(operationKind),
                "Emergency lifecycle options require EvacuateSandbox, DeleteSandbox, or SleepSandbox.");
        }

        return new BudgetReservationOptions(idempotencyKey, BudgetWorkClass.EmergencyLifecycle, operationKind);
    }
}

/// <summary>
/// Rich outcome of an atomic budget reservation check and commit.
/// </summary>
public sealed record BudgetReservationDecision(
    BudgetReservationDecisionKind Decision,
    SandboxBudgetState BudgetState,
    BudgetReservation? Reservation,
    SandboxBudgetSnapshot Snapshot,
    bool WasIdempotentReplay,
    string? WarningMessage = null,
    NoeError? Error = null)
{
    public bool IsAllowed => Decision is BudgetReservationDecisionKind.Allowed or BudgetReservationDecisionKind.AllowedWithWarning;
    public bool IsHealthy => BudgetState == SandboxBudgetState.Nominal;
}

/// <summary>
/// Result of settling a reservation against actual billed spend.
/// </summary>
public sealed record BudgetSettlementResult(
    LeaseId ReservationId,
    decimal ReservedUsd,
    SandboxCostEstimate ActualCost,
    decimal DeltaUsd,
    bool WasExpiredBeforeSettle,
    DateTimeOffset SettledAtUtc,
    SandboxBudgetSnapshot Snapshot);

/// <summary>
/// Classification of visible budget alert events raised by <see cref="SandboxBudgetService"/>.
/// </summary>
public enum BudgetAlertKind
{
    SoftCapWarning,
    DispatchCapReached,
    ReservationDenied,
    MonthRolledOver
}

/// <summary>
/// Visible budget signal emitted on soft-cap warnings, dispatch-cap enforcement, denials, and month rollovers.
/// </summary>
public sealed record BudgetAlertEvent(
    BudgetAlertKind Kind,
    SandboxBudgetSnapshot Snapshot,
    DateTimeOffset OccurredAtUtc,
    string Message,
    bool IsThresholdCrossing,
    ProjectId? ProjectId = null,
    SandboxId? SandboxId = null,
    BudgetWorkClass? WorkClass = null);

/// <summary>
/// Optional capability interface implemented by <see cref="ISandboxBudgetService"/> implementations
/// that support extending active budget reservation TTLs in lockstep with placement lease extensions (RMERGE-H15).
/// </summary>
public interface IExtendableSandboxBudgetService : ISandboxBudgetService
{
    ValueTask<bool> ExtendReservationAsync(
        LeaseId reservationId,
        DateTimeOffset newExpiresAtUtc,
        CancellationToken ct = default);

    ValueTask<bool> ExtendReservationAsync(
        LeaseId reservationId,
        TimeSpan additionalTtl,
        CancellationToken ct = default);
}

/// <summary>
/// Optional sink receiving budget alert signals (e.g., push notifications, SSE badges, audit logs).
/// </summary>
public interface IBudgetAlertSink
{
    ValueTask OnBudgetAlertAsync(BudgetAlertEvent alert, CancellationToken ct);
}

/// <summary>
/// Stored reservation record with lifecycle state, optional idempotency key, and reconciliation metadata.
/// </summary>
public sealed record BudgetReservationRecord(
    BudgetReservation Reservation,
    string PeriodKey,
    string? IdempotencyKey,
    BudgetReservationState State,
    decimal? ActualUsd = null,
    DateTimeOffset? SettledAtUtc = null,
    DateTimeOffset? ReleasedAtUtc = null);

/// <summary>
/// Stored accrual ledger entry within a UTC calendar billing period.
/// </summary>
public sealed record BudgetAccrualRecord(
    string AccrualId,
    string PeriodKey,
    SandboxId? SandboxId,
    LeaseId? ReservationId,
    SandboxCostEstimate Cost,
    DateTimeOffset RecordedAtUtc,
    string? Note = null);

/// <summary>
/// Reconciled summary archived when a UTC calendar billing month closes or is explicitly reconciled.
/// </summary>
public sealed record MonthlyBudgetReconciliation(
    string PeriodKey,
    DateTimeOffset PeriodStartUtc,
    DateTimeOffset PeriodEndUtc,
    SandboxBudgetPolicy Policy,
    decimal AccruedComputeUsd,
    decimal AccruedDiskUsd,
    decimal AccruedSnapshotUsd,
    decimal AccruedTokenUsd,
    decimal CommittedMonthlyFloorUsd,
    decimal CarryOverActiveReservedUsd,
    int SettledReservationCount,
    int ExpiredReservationCount,
    int ReleasedReservationCount,
    DateTimeOffset ReconciledAtUtc)
{
    public decimal TotalAccruedUsd => AccruedComputeUsd + AccruedDiskUsd + AccruedSnapshotUsd + AccruedTokenUsd;
}

/// <summary>
/// Helper for embedding and parsing optional idempotency keys when invoking
/// <see cref="Noe.Abstractions.Sandboxes.ISandboxBudgetService.ReserveAsync"/> directly.
/// </summary>
public static class SandboxBudgetKeys
{
    private const string KeyPrefix = "idempotency:";

    public static string WithIdempotencyKey(IntentKey intentKey, string purpose)
    {
        ArgumentException.ThrowIfNullOrEmpty(intentKey.Value);
        ArgumentException.ThrowIfNullOrWhiteSpace(purpose);
        return $"{KeyPrefix}{intentKey.Value}|{purpose}";
    }

    public static string WithIdempotencyKey(string idempotencyKey, string purpose)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(idempotencyKey);
        ArgumentException.ThrowIfNullOrWhiteSpace(purpose);
        return $"{KeyPrefix}{idempotencyKey.Trim()}|{purpose}";
    }

    public static string? TryExtractIdempotencyKey(string? purpose)
    {
        if (string.IsNullOrWhiteSpace(purpose) ||
            !purpose.StartsWith(KeyPrefix, StringComparison.Ordinal))
        {
            return null;
        }

        int separator = purpose.IndexOf('|', KeyPrefix.Length);
        string key = separator >= 0
            ? purpose[KeyPrefix.Length..separator]
            : purpose[KeyPrefix.Length..];

        return string.IsNullOrWhiteSpace(key) ? null : key.Trim();
    }
}
