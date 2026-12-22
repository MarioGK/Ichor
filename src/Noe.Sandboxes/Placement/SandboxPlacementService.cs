using System.Buffers;
using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Queues;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;
using Noe.Sandboxes.Budget;

namespace Noe.Sandboxes.Placement;

/// <summary>
/// Sandbox placement scoring, atomic resource/budget reservation, trust-group isolation enforcement,
/// and deduplicated execution-intent pre-wake queueing (§7.6, §10.9, §24.1, S03).
/// </summary>
public sealed class SandboxPlacementService : ISandboxPlacementService
{
    private static readonly JsonSerializerOptions WakePayloadJsonOptions = new(JsonSerializerDefaults.Web);
    private static readonly TimeSpan PreWakeDeduplicationTtl = TimeSpan.FromMinutes(2);
    private const int MaxEnqueuedPreWakes = 4096;

    private readonly SandboxPlacementOptions _options;
    private readonly IPlacementInventory _inventory;
    private readonly IPlacementStore _store;
    private readonly ISandboxBudgetService? _budgetService;
    private readonly INoeQueue? _queue;
    private readonly TimeProvider _timeProvider;
    private readonly IPlacementCompensationSink? _compensationSink;
    private readonly ILogger<SandboxPlacementService>? _logger;

    private readonly Dictionary<string, DateTimeOffset> _poolLastScaleUpUtc = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, Task<NoeResult<WakeOutcome?>>> _inFlightPreWakes = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, DateTimeOffset> _enqueuedPreWakes = new(StringComparer.Ordinal);

    public SandboxPlacementService(
        SandboxPlacementOptions options,
        IPlacementInventory inventory,
        IPlacementStore store,
        ISandboxBudgetService? budgetService = null,
        INoeQueue? queue = null,
        TimeProvider? timeProvider = null,
        IPlacementCompensationSink? compensationSink = null,
        ILogger<SandboxPlacementService>? logger = null)
    {
        ArgumentNullException.ThrowIfNull(options);
        ArgumentNullException.ThrowIfNull(inventory);
        ArgumentNullException.ThrowIfNull(store);

        var validation = options.Validate();
        if (!validation.IsSuccess)
            throw new ArgumentException(validation.Error.Message, nameof(options));

        _options = options;
        _inventory = inventory;
        _store = store;
        _budgetService = budgetService;
        _queue = queue;
        _timeProvider = timeProvider ?? TimeProvider.System;
        _compensationSink = compensationSink;
        _logger = logger;
    }

    /// <inheritdoc />
    public ValueTask<NoeResult<PlacementDecision>> PlaceAndReserveAsync(ReservationRequest request, CancellationToken ct) =>
        PlaceAndReserveAsync(request, idempotencyKey: null, budgetOptions: null, ct);

    /// <summary>
    /// Scores candidates, checks trust groups and budget, and atomically commits a reservation with explicit or derived idempotency.
    /// </summary>
    public ValueTask<NoeResult<PlacementDecision>> PlaceAndReserveAsync(
        ReservationRequest request,
        string? idempotencyKey,
        CancellationToken ct) =>
        PlaceAndReserveAsync(request, idempotencyKey, budgetOptions: null, ct);

    /// <summary>
    /// Scores candidates, checks trust groups and budget (including explicit emergency lifecycle overrides),
    /// and atomically commits a reservation with explicit or derived idempotency (T19-H20).
    /// </summary>
    public async ValueTask<NoeResult<PlacementDecision>> PlaceAndReserveAsync(
        ReservationRequest request,
        string? idempotencyKey,
        BudgetReservationOptions? budgetOptions,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);

        var validation = request.Validate();
        if (!validation.IsSuccess)
            return NoeResult<PlacementDecision>.Failure(validation.Error);

        if (!double.IsFinite(request.EstimatedDiskGrowthGiB))
        {
            return NoeResult<PlacementDecision>.Failure(
                NoeErrorCode.ValidationFailed,
                "EstimatedDiskGrowthGiB must be a finite non-negative number.");
        }

        string effectiveKey = string.IsNullOrWhiteSpace(idempotencyKey)
            ? DeriveDefaultIdempotencyKey(request)
            : $"key:{idempotencyKey.Trim()}";
        string requestFingerprint = ComputeRequestFingerprint(request, budgetOptions);

        return await _store.ExecuteAtomicAsync(async innerCt =>
        {
            var nowUtc = _timeProvider.GetUtcNow();
            await _store.ReclaimExpiredAsync(nowUtc, innerCt).ConfigureAwait(false);

            var existing = await _store.TryGetActiveByIdempotencyKeyAsync(effectiveKey, nowUtc, innerCt).ConfigureAwait(false);
            if (existing is not null)
            {
                if (!string.Equals(existing.RequestFingerprint, requestFingerprint, StringComparison.Ordinal))
                {
                    return NoeResult<PlacementDecision>.Failure(
                        NoeErrorCode.IdempotencyConflict,
                        $"Active placement reservation for idempotency key '{effectiveKey}' has conflicting parameters.");
                }

                return NoeResult<PlacementDecision>.Success(existing.Decision);
            }

            var byoHosts = await _inventory.ListByoHostsAsync(innerCt).ConfigureAwait(false);
            var sandboxes = await _inventory.ListSandboxesAsync(innerCt).ConfigureAwait(false);
            var activeReservations = await _store.ListActiveAsync(nowUtc, innerCt).ConfigureAwait(false);

            var plan = SandboxPlacementScorer.SelectCandidate(
                request,
                _options,
                byoHosts,
                sandboxes,
                activeReservations,
                _poolLastScaleUpUtc,
                nowUtc);

            if (!plan.IsPlaced)
            {
                return NoeResult<PlacementDecision>.Success(new PlacementDecision(
                    IsPlaced: false,
                    CandidateKind: null,
                    SandboxId: null,
                    HostPeerId: null,
                    PoolName: plan.PoolName,
                    RequiresWake: false,
                    RequiresProvisioning: false,
                    Reservation: null,
                    Reason: plan.Reason,
                    DenialCode: plan.DenialCode));
            }

            LeaseId? budgetReservationId = null;
            decimal reservedBudgetUsd = request.EstimatedBudgetUsd;

            var budgetCheck = await TryReserveBudgetAsync(request, plan, budgetOptions, innerCt).ConfigureAwait(false);
            if (!budgetCheck.IsAllowed)
            {
                return NoeResult<PlacementDecision>.Success(new PlacementDecision(
                    IsPlaced: false,
                    CandidateKind: null,
                    SandboxId: null,
                    HostPeerId: null,
                    PoolName: plan.PoolName,
                    RequiresWake: false,
                    RequiresProvisioning: false,
                    Reservation: null,
                    Reason: budgetCheck.DenialReason,
                    DenialCode: budgetCheck.DenialCode));
            }

            budgetReservationId = budgetCheck.BudgetReservationId;
            reservedBudgetUsd = budgetCheck.ReservedUsd;

            var reservation = new SandboxReservation(
                ReservationId: LeaseId.New(),
                SandboxId: plan.SandboxId,
                HostPeerId: plan.HostPeerId,
                ProjectId: request.ProjectId,
                ThreadId: request.ThreadId,
                TrustGroup: request.TrustGroup,
                TurnSlots: request.TurnSlots,
                EstimatedRamMb: request.EstimatedRamMb,
                EstimatedDiskGrowthGiB: request.EstimatedDiskGrowthGiB,
                ReservedBudgetUsd: reservedBudgetUsd,
                AuthorityTerm: request.AuthorityTerm,
                OwnerEpoch: plan.OwnerEpoch,
                CreatedAtUtc: nowUtc,
                ExpiresAtUtc: nowUtc + request.Ttl);

            var decision = new PlacementDecision(
                IsPlaced: true,
                CandidateKind: plan.CandidateKind,
                SandboxId: plan.SandboxId,
                HostPeerId: plan.HostPeerId,
                PoolName: plan.PoolName,
                RequiresWake: plan.RequiresWake,
                RequiresProvisioning: plan.RequiresProvisioning,
                Reservation: reservation,
                Reason: plan.Reason,
                DenialCode: null);

            var record = new StoredPlacementReservation(
                Reservation: reservation,
                IdempotencyKey: effectiveKey,
                RequestFingerprint: requestFingerprint,
                Decision: decision,
                RuntimeType: plan.RuntimeType,
                PoolName: plan.PoolName,
                BudgetReservationId: budgetReservationId,
                ExpectedSandboxGeneration: plan.ExpectedSandboxGeneration,
                CommitConstraints: plan.CommitConstraints);

            bool committed = false;
            try
            {
                committed = await _store.TryCommitAsync(record, nowUtc, innerCt).ConfigureAwait(false);
                if (!committed)
                {
                    await RollbackBudgetAsync(
                        budgetReservationId,
                        reservation,
                        reason: "placement_commit_conflict").ConfigureAwait(false);
                    return NoeResult<PlacementDecision>.Failure(
                        NoeErrorCode.Conflict,
                        "Failed to commit placement reservation due to concurrent conflict.");
                }

                if (plan.RequiresProvisioning && !string.IsNullOrWhiteSpace(plan.PoolName))
                    _poolLastScaleUpUtc[plan.PoolName] = nowUtc;

                return NoeResult<PlacementDecision>.Success(decision);
            }
            catch (Exception ex)
            {
                if (!committed)
                {
                    string reason = ex is OperationCanceledException
                        ? "placement_commit_cancelled"
                        : "placement_commit_failed";
                    await RollbackBudgetAsync(budgetReservationId, reservation, reason).ConfigureAwait(false);
                }
                throw;
            }
        }, ct).ConfigureAwait(false);
    }

    /// <inheritdoc />
    public async ValueTask<bool> ReleaseReservationAsync(LeaseId reservationId, CancellationToken ct)
    {
        var releasedRecord = await _store.ExecuteAtomicAsync(async innerCt =>
        {
            var nowUtc = _timeProvider.GetUtcNow();
            await _store.ReclaimExpiredAsync(nowUtc, innerCt).ConfigureAwait(false);
            return await _store.ReleaseAsync(reservationId, nowUtc, innerCt).ConfigureAwait(false);
        }, ct).ConfigureAwait(false);

        if (releasedRecord is null)
            return false;

        if (releasedRecord.BudgetReservationId is { } budgetId && _budgetService is not null)
        {
            await RollbackBudgetAsync(budgetId, releasedRecord.Reservation, reason: "placement_released")
                .ConfigureAwait(false);
        }

        return true;
    }

    /// <inheritdoc />
    public async ValueTask<bool> ExtendReservationAsync(LeaseId reservationId, TimeSpan additionalTtl, CancellationToken ct)
    {
        if (additionalTtl <= TimeSpan.Zero)
            return false;

        const int maxCasAttempts = 8;

        return await _store.ExecuteAtomicAsync(async innerCt =>
        {
            for (int attempt = 0; attempt < maxCasAttempts; attempt++)
            {
                var nowUtc = _timeProvider.GetUtcNow();
                await _store.ReclaimExpiredAsync(nowUtc, innerCt).ConfigureAwait(false);

                var existing = await _store.TryGetByIdAsync(reservationId, innerCt).ConfigureAwait(false);
                if (existing is null || !existing.IsActive(nowUtc))
                    return false;

                DateTimeOffset expectedExpiresAtUtc = existing.Reservation.ExpiresAtUtc;
                DateTimeOffset targetExpiresAtUtc = expectedExpiresAtUtc + additionalTtl;

                if (existing.BudgetReservationId is { } budgetReservationId)
                {
                    if (_budgetService is not IExtendableSandboxBudgetService extendableBudgetService)
                        return false;

                    bool budgetExtended = await extendableBudgetService
                        .ExtendReservationAsync(budgetReservationId, targetExpiresAtUtc, innerCt)
                        .ConfigureAwait(false);
                    if (!budgetExtended)
                        return false;
                }

                // R-REVPN H4: Commit exact absolute target expiry with expected-expiry CAS so concurrent
                // stores cannot stack additive deltas past the coordinated budget reservation expiry.
                bool updated = await _store
                    .TryExtendExactAsync(reservationId, expectedExpiresAtUtc, targetExpiresAtUtc, nowUtc, innerCt)
                    .ConfigureAwait(false);
                if (updated)
                    return true;
            }

            return false;
        }, ct).ConfigureAwait(false);
    }

    /// <inheritdoc />
    public async ValueTask<IReadOnlyList<SandboxReservation>> ListActiveReservationsAsync(SandboxId sandboxId, CancellationToken ct)
    {
        return await _store.ExecuteAtomicAsync(async innerCt =>
        {
            var nowUtc = _timeProvider.GetUtcNow();
            await _store.ReclaimExpiredAsync(nowUtc, innerCt).ConfigureAwait(false);
            var active = await _store.ListActiveForSandboxAsync(sandboxId, nowUtc, innerCt).ConfigureAwait(false);
            return (IReadOnlyList<SandboxReservation>)active.Select(static r => r.Reservation).ToArray();
        }, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Explicitly reclaims expired reservations as of the current <see cref="TimeProvider"/> timestamp.
    /// </summary>
    public async ValueTask<int> ReclaimExpiredReservationsAsync(CancellationToken ct)
    {
        return await _store.ExecuteAtomicAsync(async innerCt =>
        {
            var expired = await _store.ReclaimExpiredAsync(_timeProvider.GetUtcNow(), innerCt).ConfigureAwait(false);
            return expired.Count;
        }, ct).ConfigureAwait(false);
    }

    /// <inheritdoc />
    public async ValueTask<NoeResult<WakeOutcome?>> RequestPreWakeAsync(PreWakeRequest request, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);

        if (string.IsNullOrEmpty(request.SandboxId.Value))
            return NoeResult<WakeOutcome?>.Failure(NoeErrorCode.ValidationFailed, "SandboxId is required.");

        if (string.IsNullOrEmpty(request.ProjectId.Value))
            return NoeResult<WakeOutcome?>.Failure(NoeErrorCode.ValidationFailed, "ProjectId is required.");

        if (!Enum.IsDefined(request.Trigger))
            return NoeResult<WakeOutcome?>.Failure(NoeErrorCode.ValidationFailed, $"Unsupported pre-wake trigger '{request.Trigger}'.");

        var candidate = await _inventory.GetSandboxAsync(request.SandboxId, ct).ConfigureAwait(false);
        if (candidate is null)
            return NoeResult<WakeOutcome?>.Failure(NoeErrorCode.NotFound, $"Sandbox '{request.SandboxId.Value}' was not found.");

        string idempotencyKey = FormatPreWakeIdempotencyKey(candidate.Sandbox.SandboxId, candidate.Sandbox.Generation);

        if (candidate.IsMarkedEvacuatingOrQuarantined ||
            candidate.Sandbox.State is SandboxState.Draining or SandboxState.Deleting or SandboxState.Deleted or SandboxState.Failed)
        {
            _enqueuedPreWakes.TryRemove(idempotencyKey, out _);
            return NoeResult<WakeOutcome?>.Failure(
                NoeErrorCode.Conflict,
                $"Sandbox '{request.SandboxId.Value}' is in state '{candidate.Sandbox.State}' and cannot be pre-woken.");
        }

        if (candidate.Sandbox.State == SandboxState.Running)
        {
            _enqueuedPreWakes.TryRemove(idempotencyKey, out _);
            return NoeResult<WakeOutcome?>.Success(null);
        }

        if (candidate.Sandbox.State is not (SandboxState.Sleeping or SandboxState.Waking))
        {
            return NoeResult<WakeOutcome?>.Failure(
                NoeErrorCode.Conflict,
                $"Sandbox '{request.SandboxId.Value}' is in state '{candidate.Sandbox.State}' and is not sleeping.");
        }

        if (_queue is null)
        {
            return NoeResult<WakeOutcome?>.Failure(
                NoeErrorCode.CapabilityNotSupported,
                "No INoeQueue is configured to enqueue sandbox_lifecycle wake items.");
        }

        var nowUtc = _timeProvider.GetUtcNow();

        // Fast-path: recently enqueued for this sandbox generation and not expired or superseded by a later sleep cycle
        if (IsActiveEnqueuedPreWake(idempotencyKey, candidate.Sandbox, nowUtc))
        {
            return NoeResult<WakeOutcome?>.Success(CreateDeduplicatedWakeOutcome(candidate.Sandbox, idempotencyKey, nowUtc));
        }

        // Single-flight deduplication across concurrent pre-wake triggers for the same (sandboxId, generation)
        var tcs = new TaskCompletionSource<NoeResult<WakeOutcome?>>(TaskCreationOptions.RunContinuationsAsynchronously);
        var inflightTask = _inFlightPreWakes.GetOrAdd(idempotencyKey, tcs.Task);
        if (!ReferenceEquals(inflightTask, tcs.Task))
        {
            var leaderResult = await inflightTask.WaitAsync(ct).ConfigureAwait(false);
            if (!leaderResult.IsSuccess)
                return leaderResult;

            return NoeResult<WakeOutcome?>.Success(CreateDeduplicatedWakeOutcome(candidate.Sandbox, idempotencyKey, _timeProvider.GetUtcNow()));
        }

        try
        {
            // Re-check after winning leader slot in case another leader finished just before GetOrAdd
            if (IsActiveEnqueuedPreWake(idempotencyKey, candidate.Sandbox, nowUtc))
            {
                var dupResult = NoeResult<WakeOutcome?>.Success(CreateDeduplicatedWakeOutcome(candidate.Sandbox, idempotencyKey, nowUtc));
                tcs.TrySetResult(dupResult);
                return dupResult;
            }

            var payload = new SandboxLifecycleWakePayload(
                Action: "wake",
                SandboxId: candidate.Sandbox.SandboxId,
                ExternalId: candidate.Sandbox.ExternalId,
                Generation: candidate.Sandbox.Generation,
                ProjectId: request.ProjectId,
                ThreadId: request.ThreadId,
                Trigger: request.Trigger,
                RequestedAtUtc: request.RequestedAtUtc);

            var enqueueRequest = new EnqueueRequest
            {
                PayloadJson = JsonSerializer.Serialize(payload, WakePayloadJsonOptions),
                IdempotencyKey = idempotencyKey,
                OrderingKey = $"sandbox:{candidate.Sandbox.SandboxId.Value}",
                Lane = _options.PreWakeQueueLane,
                Priority = _options.PreWakePriority
            };

            var enqueueResult = await _queue.EnqueueAsync(_options.LifecycleQueueName, enqueueRequest, ct).ConfigureAwait(false);
            if (enqueueResult.Status == EnqueueStatus.IdempotencyConflict)
            {
                var conflict = NoeResult<WakeOutcome?>.Failure(
                    NoeErrorCode.IdempotencyConflict,
                    enqueueResult.ErrorMessage ?? $"Pre-wake idempotency conflict for '{idempotencyKey}'.");
                tcs.TrySetResult(conflict);
                return conflict;
            }

            RecordEnqueuedPreWake(idempotencyKey, nowUtc);

            var outcome = new WakeOutcome(
                ExternalId: candidate.Sandbox.ExternalId,
                PreviousState: candidate.Sandbox.State,
                CurrentState: SandboxState.Waking,
                MemoryNotRestored: false,
                RequiresGuestRebootstrap: false,
                Elapsed: TimeSpan.Zero,
                CompletedAtUtc: nowUtc,
                DiagnosticMessage: enqueueResult.Status == EnqueueStatus.Deduplicated
                    ? $"Deduplicated pre-wake '{idempotencyKey}' in queue '{_options.LifecycleQueueName.Value}'."
                    : $"Enqueued pre-wake '{idempotencyKey}' in queue '{_options.LifecycleQueueName.Value}' for trigger '{request.Trigger}'.");

            var success = NoeResult<WakeOutcome?>.Success(outcome);
            tcs.TrySetResult(success);
            return success;
        }
        catch (Exception ex)
        {
            tcs.TrySetException(ex);
            throw;
        }
        finally
        {
            _inFlightPreWakes.TryRemove(new KeyValuePair<string, Task<NoeResult<WakeOutcome?>>>(idempotencyKey, tcs.Task));
        }
    }

    public static string FormatPreWakeIdempotencyKey(SandboxId sandboxId, JournalGeneration generation) =>
        $"prewake:{sandboxId.Value}:{generation.Value.ToString(CultureInfo.InvariantCulture)}";

    private async ValueTask<BudgetCheckResult> TryReserveBudgetAsync(
        ReservationRequest request,
        ScoredPlacementPlan plan,
        BudgetReservationOptions? budgetOptions,
        CancellationToken ct)
    {
        if (_budgetService is null)
            return BudgetCheckResult.Allowed(null, request.EstimatedBudgetUsd);

        bool isEmergencyLifecycle = budgetOptions?.IsEmergencyLifecycle == true;
        bool isScaleUp = plan.CandidateKind == PlacementCandidateKind.NewSandbox || plan.RequiresProvisioning;
        bool isSleepingPaidInstance = plan.CandidateKind == PlacementCandidateKind.SleepingSandbox || plan.RequiresWake;
        bool isPaidManagedSandbox = plan.CandidateKind is
            PlacementCandidateKind.NewSandbox or
            PlacementCandidateKind.SleepingSandbox or
            PlacementCandidateKind.AwakeSandboxWithRepoAffinity or
            PlacementCandidateKind.AwakeSandboxWithRoom;

        decimal budgetAmount = request.EstimatedBudgetUsd;

        if (isEmergencyLifecycle)
        {
            if (budgetAmount <= 0m)
                return BudgetCheckResult.Allowed(null, 0m);

            string emergencyPurpose = $"sandbox-emergency:{budgetOptions!.OperationKind}:{plan.SandboxId?.Value ?? plan.PoolName ?? "target"}";
            var emergencyRequest = new BudgetReservationRequest(
                ProjectId: request.ProjectId,
                ThreadId: request.ThreadId,
                SandboxId: plan.SandboxId,
                ReservedUsd: budgetAmount,
                Ttl: request.Ttl,
                AuthorityTerm: request.AuthorityTerm,
                Purpose: emergencyPurpose);

            NoeResult<BudgetReservation>? emergencyResult = _budgetService is SandboxBudgetService concreteEmergencyBudget
                ? await concreteEmergencyBudget.ReserveAsync(emergencyRequest, budgetOptions, ct).ConfigureAwait(false)
                : await _budgetService.ReserveAsync(emergencyRequest, ct).ConfigureAwait(false);

            if (emergencyResult is null)
                return BudgetCheckResult.Allowed(null, budgetAmount);

            return emergencyResult.IsSuccess
                ? BudgetCheckResult.Allowed(emergencyResult.Value.ReservationId, emergencyResult.Value.ReservedUsd)
                : BudgetCheckResult.Denied(emergencyResult.Error.Code, emergencyResult.Error.Message);
        }

        // For sleeping paid instances (requiring wake) or scale-up provisioning, estimate incremental compute/placement
        // cost when the caller supplied a zero estimate so waking/provisioning paid compute is accounted for (T19-H20).
        if (budgetAmount <= 0m && (isScaleUp || isSleepingPaidInstance) && plan.SelectedPool is not null)
        {
            var estimate = await _budgetService.EstimatePlacementAsync(
                plan.SelectedPool,
                request.Ttl,
                snapshotGb: 0m,
                estimatedTokenUsd: 0m,
                ct).ConfigureAwait(false);

            if (estimate is not null)
            {
                decimal incrementalUsd = isScaleUp
                    ? estimate.TotalUsd
                    : (estimate.ComputeUsd > 0m ? estimate.ComputeUsd : estimate.TotalUsd);
                if (incrementalUsd > 0m)
                    budgetAmount = incrementalUsd;
            }
        }

        // Free user-owned BYO hosts with zero requested budget do not consume cloud sandbox spend.
        if (!isPaidManagedSandbox && budgetAmount <= 0m)
            return BudgetCheckResult.Allowed(null, 0m);

        // Enforce dispatch cap BEFORE any zero-cost early return for paid managed sandboxes (T19-H20).
        var snapshot = await _budgetService.GetSnapshotAsync(ct).ConfigureAwait(false);
        if (snapshot is not null &&
            (snapshot.State == SandboxBudgetState.DispatchCapReached || !snapshot.CanAcceptNewReservation(budgetAmount)))
        {
            return BudgetCheckResult.Denied(
                NoeErrorCode.BudgetExceeded,
                $"Sandbox budget dispatch cap reached (projected ${snapshot.ProjectedUsd:F2}, requested ${budgetAmount:F2}, cap ${snapshot.Policy.DispatchCapUsd:F2}).");
        }

        if (!isScaleUp && budgetAmount <= 0m)
            return BudgetCheckResult.Allowed(null, 0m);

        string purpose = isScaleUp
            ? $"sandbox-scale-up:{plan.PoolName}"
            : isSleepingPaidInstance
                ? $"sandbox-wake:{plan.SandboxId?.Value ?? plan.PoolName ?? "target"}"
                : $"sandbox-placement:{plan.SandboxId?.Value ?? plan.HostPeerId?.Value ?? "target"}";

        var budgetRequest = new BudgetReservationRequest(
            ProjectId: request.ProjectId,
            ThreadId: request.ThreadId,
            SandboxId: plan.SandboxId,
            ReservedUsd: budgetAmount,
            Ttl: request.Ttl,
            AuthorityTerm: request.AuthorityTerm,
            Purpose: purpose);

        var reserveResult = _budgetService is SandboxBudgetService concreteBudget && budgetOptions is not null
            ? await concreteBudget.ReserveAsync(budgetRequest, budgetOptions, ct).ConfigureAwait(false)
            : await _budgetService.ReserveAsync(budgetRequest, ct).ConfigureAwait(false);
        if (reserveResult is null)
            return BudgetCheckResult.Allowed(null, budgetAmount);

        if (!reserveResult.IsSuccess)
        {
            return BudgetCheckResult.Denied(
                reserveResult.Error.Code,
                reserveResult.Error.Message);
        }

        return BudgetCheckResult.Allowed(reserveResult.Value.ReservationId, reserveResult.Value.ReservedUsd);
    }

    private async ValueTask RollbackBudgetAsync(
        LeaseId? budgetReservationId,
        SandboxReservation placementReservation,
        string reason)
    {
        if (budgetReservationId is not { } id || _budgetService is null)
            return;

        using var cleanupCts = new CancellationTokenSource(_options.BudgetRollbackTimeout, _timeProvider);
        try
        {
            await _budgetService.ReleaseReservationAsync(id, cleanupCts.Token).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            var occurredAtUtc = _timeProvider.GetUtcNow();
            _logger?.LogError(
                ex,
                "Failed to release linked budget reservation {BudgetReservationId} for placement reservation {PlacementReservationId} ({Reason}).",
                id.Value,
                placementReservation.ReservationId.Value,
                reason);

            if (_compensationSink is not null)
            {
                var failure = new PlacementBudgetCompensationFailure(
                    BudgetReservationId: id,
                    PlacementReservationId: placementReservation.ReservationId,
                    ProjectId: placementReservation.ProjectId,
                    ThreadId: placementReservation.ThreadId,
                    SandboxId: placementReservation.SandboxId,
                    ReservedUsd: placementReservation.ReservedBudgetUsd,
                    Reason: reason,
                    Exception: ex,
                    OccurredAtUtc: occurredAtUtc);

                try
                {
                    using var sinkCts = new CancellationTokenSource(_options.BudgetRollbackTimeout, _timeProvider);
                    await _compensationSink.OnBudgetRollbackFailedAsync(failure, sinkCts.Token).ConfigureAwait(false);
                }
                catch (Exception sinkEx)
                {
                    _logger?.LogError(
                        sinkEx,
                        "Placement compensation sink failed while recording budget rollback failure for {BudgetReservationId}.",
                        id.Value);
                }
            }
        }
    }

    private static WakeOutcome CreateDeduplicatedWakeOutcome(
        SandboxInfo sandbox,
        string idempotencyKey,
        DateTimeOffset nowUtc) =>
        new(
            ExternalId: sandbox.ExternalId,
            PreviousState: sandbox.State,
            CurrentState: SandboxState.Waking,
            MemoryNotRestored: false,
            RequiresGuestRebootstrap: false,
            Elapsed: TimeSpan.Zero,
            CompletedAtUtc: nowUtc,
            DiagnosticMessage: $"Deduplicated in-flight pre-wake '{idempotencyKey}'.");

    private static string DeriveDefaultIdempotencyKey(ReservationRequest request) =>
        $"place:{request.ProjectId.Value}:{request.ThreadId.Value}:{request.AuthorityTerm.Value.ToString(CultureInfo.InvariantCulture)}";

    private bool IsActiveEnqueuedPreWake(string idempotencyKey, SandboxInfo sandbox, DateTimeOffset nowUtc)
    {
        if (!_enqueuedPreWakes.TryGetValue(idempotencyKey, out DateTimeOffset enqueuedAt))
            return false;

        bool expired = nowUtc - enqueuedAt >= PreWakeDeduplicationTtl;
        bool reSleptAfterEnqueue = sandbox.State == SandboxState.Sleeping && sandbox.UpdatedAtUtc > enqueuedAt;
        if (!expired && !reSleptAfterEnqueue)
            return true;

        _enqueuedPreWakes.TryRemove(new KeyValuePair<string, DateTimeOffset>(idempotencyKey, enqueuedAt));
        return false;
    }

    private void RecordEnqueuedPreWake(string idempotencyKey, DateTimeOffset nowUtc)
    {
        _enqueuedPreWakes[idempotencyKey] = nowUtc;

        if (_enqueuedPreWakes.Count <= MaxEnqueuedPreWakes)
            return;

        foreach (KeyValuePair<string, DateTimeOffset> entry in _enqueuedPreWakes)
        {
            if (nowUtc - entry.Value >= PreWakeDeduplicationTtl)
                _enqueuedPreWakes.TryRemove(entry);
        }

        if (_enqueuedPreWakes.Count <= MaxEnqueuedPreWakes)
            return;

        int toEvict = _enqueuedPreWakes.Count - MaxEnqueuedPreWakes;
        foreach (KeyValuePair<string, DateTimeOffset> entry in _enqueuedPreWakes.OrderBy(static kvp => kvp.Value))
        {
            if (toEvict <= 0)
                break;

            if (string.Equals(entry.Key, idempotencyKey, StringComparison.Ordinal))
                continue;

            if (_enqueuedPreWakes.TryRemove(entry))
                toEvict--;
        }
    }

    public static string ComputeRequestFingerprint(
        ReservationRequest request,
        BudgetReservationOptions? budgetOptions = null)
    {
        // R-REVPN H5: Encode every distinguishing field (including Ttl and budget work class/operation)
        // with explicit UTF-8 byte-length prefixing so opaque identifiers containing delimiters cannot collide.
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);

        AppendUtf8Field(hash, "v"u8, "2"u8);
        AppendField(hash, "project_id"u8, request.ProjectId.Value);
        AppendField(hash, "thread_id"u8, request.ThreadId.Value);
        AppendField(hash, "trust_group"u8, request.TrustGroup.ToString());
        AppendLowerTrimmedField(hash, "preferred_pool_name"u8, request.PreferredPoolName);
        AppendFormattedField(hash, "turn_slots"u8, request.TurnSlots);
        AppendFormattedField(hash, "estimated_ram_mb"u8, request.EstimatedRamMb);
        AppendFormattedField(hash, "estimated_disk_growth_gib"u8, request.EstimatedDiskGrowthGiB, "R");
        AppendFormattedField(hash, "estimated_budget_usd"u8, request.EstimatedBudgetUsd, "G");
        AppendFormattedField(hash, "ttl_ticks"u8, request.Ttl.Ticks);
        AppendFormattedField(hash, "authority_term"u8, request.AuthorityTerm.Value);
        AppendField(hash, "repository_id"u8, request.RepositoryId);
        AppendField(hash, "preferred_sandbox_id"u8, request.PreferredSandboxId?.Value);
        AppendUtf8Field(hash, "runtime"u8, request.RequiresVmRuntime ? "vm"u8 : "std"u8);
        AppendField(hash, "budget_work_class"u8, (budgetOptions?.WorkClass ?? BudgetWorkClass.Foreground).ToString());
        AppendField(hash, "budget_operation_kind"u8, (budgetOptions?.OperationKind ?? BudgetOperationKind.RunTurn).ToString());

        Span<byte> digest = stackalloc byte[SHA256.HashSizeInBytes];
        hash.GetHashAndReset(digest);
        return Convert.ToHexStringLower(digest);
    }

    private static void AppendUtf8Field(IncrementalHash hash, ReadOnlySpan<byte> nameUtf8, ReadOnlySpan<byte> valueUtf8)
    {
        Span<byte> header = stackalloc byte[5];
        BinaryPrimitives.WriteInt32LittleEndian(header, nameUtf8.Length);
        hash.AppendData(header[..4]);
        hash.AppendData(nameUtf8);

        header[0] = 1;
        BinaryPrimitives.WriteInt32LittleEndian(header[1..], valueUtf8.Length);
        hash.AppendData(header);
        hash.AppendData(valueUtf8);
    }

    private static void AppendLowerTrimmedField(IncrementalHash hash, ReadOnlySpan<byte> nameUtf8, string value)
    {
        ReadOnlySpan<char> trimmed = value.AsSpan().Trim();
        if (trimmed.Length <= 256)
        {
            Span<char> lower = stackalloc char[trimmed.Length];
            int written = trimmed.ToLowerInvariant(lower);
            if (written >= 0)
            {
                AppendSpanField(hash, nameUtf8, lower[..written]);
                return;
            }
        }

        AppendField(hash, nameUtf8, value.Trim().ToLowerInvariant());
    }

    private static void AppendFormattedField<T>(
        IncrementalHash hash,
        ReadOnlySpan<byte> nameUtf8,
        T value,
        ReadOnlySpan<char> format = default)
        where T : ISpanFormattable
    {
        Span<char> buffer = stackalloc char[64];
        if (value.TryFormat(buffer, out int charsWritten, format, CultureInfo.InvariantCulture))
        {
            AppendSpanField(hash, nameUtf8, buffer[..charsWritten]);
            return;
        }

        AppendField(hash, nameUtf8, value.ToString(format.IsEmpty ? null : format.ToString(), CultureInfo.InvariantCulture));
    }

    private static void AppendField(IncrementalHash hash, ReadOnlySpan<byte> nameUtf8, string? value)
    {
        if (value is null)
        {
            Span<byte> header = stackalloc byte[4];
            BinaryPrimitives.WriteInt32LittleEndian(header, nameUtf8.Length);
            hash.AppendData(header);
            hash.AppendData(nameUtf8);
            Span<byte> nullMarker = [0];
            hash.AppendData(nullMarker);
            return;
        }

        AppendSpanField(hash, nameUtf8, value.AsSpan());
    }

    private static void AppendSpanField(IncrementalHash hash, ReadOnlySpan<byte> nameUtf8, ReadOnlySpan<char> value)
    {
        Span<byte> header = stackalloc byte[5];
        BinaryPrimitives.WriteInt32LittleEndian(header, nameUtf8.Length);
        hash.AppendData(header[..4]);
        hash.AppendData(nameUtf8);

        int byteCount = Encoding.UTF8.GetByteCount(value);
        header[0] = 1;
        BinaryPrimitives.WriteInt32LittleEndian(header[1..], byteCount);
        hash.AppendData(header);

        if (byteCount == 0)
            return;

        if (byteCount <= 256)
        {
            Span<byte> buffer = stackalloc byte[byteCount];
            Encoding.UTF8.GetBytes(value, buffer);
            hash.AppendData(buffer);
            return;
        }

        byte[] rented = ArrayPool<byte>.Shared.Rent(byteCount);
        try
        {
            int written = Encoding.UTF8.GetBytes(value, rented);
            hash.AppendData(rented.AsSpan(0, written));
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(rented);
        }
    }

    private readonly record struct BudgetCheckResult(
        bool IsAllowed,
        LeaseId? BudgetReservationId,
        decimal ReservedUsd,
        NoeErrorCode DenialCode,
        string DenialReason)
    {
        public static BudgetCheckResult Allowed(LeaseId? budgetReservationId, decimal reservedUsd) =>
            new(true, budgetReservationId, reservedUsd, default, string.Empty);

        public static BudgetCheckResult Denied(NoeErrorCode denialCode, string reason) =>
            new(false, null, 0m, denialCode, reason);
    }
}
