using System.Collections.Concurrent;
using System.Net;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Sandboxes;
using Noe.Data.Entities;
using Noe.Primitives;
using Noe.Sandboxes.Agent37;
using Noe.Sandboxes.Bootstrap;
using Noe.Sandboxes.Placement;

namespace Noe.Sandboxes.Lifecycle;

/// <summary>Wait for in-flight RPCs, flush through committed byte ends and await the clean peer close.
/// Return the acknowledged sandbox generation. Any incomplete flush or close must fail.</summary>
public interface ISandboxDrainHook
{
    ValueTask<JournalGeneration> FlushAndCloseConnectionsAsync(SandboxId sandboxId, CancellationToken ct);
}

public interface ISandboxHeartbeat
{
    Task<bool> SendAsync(SandboxExternalId id, int port, CancellationToken ct);
}

internal sealed class Agent37Heartbeat(Agent37GuestClient guest) : ISandboxHeartbeat
{
    public Task<bool> SendAsync(SandboxExternalId id, int port, CancellationToken ct) =>
        guest.CheckLivezAsync(id, port, ct);
}

public sealed class SandboxLifecycleArbiter(
    SandboxLifecycleStore store, [FromKeyedServices("managed")] ISandboxProvider provider,
    ISandboxDrainHook drain, ISandboxHeartbeat heartbeat,
    IColdWakeResyncHandler? coldWake = null)
    : ISandboxLifecycleArbiter
{
    // The writer serializes admissions. This gate also serializes guest I/O with the start of drain.
    private readonly ConcurrentDictionary<SandboxId, SemaphoreSlim> _gates = new();
    private readonly ConcurrentDictionary<SandboxId, SemaphoreSlim> _drains = new();
    private SemaphoreSlim Gate(SandboxId id) => _gates.GetOrAdd(id, _ => new(1, 1));
    private static readonly TimeSpan DefaultLease = TimeSpan.FromMinutes(30);

    public ValueTask<NoeResult<LifecycleHold>> AcquireHoldAsync(HoldRequest request, CancellationToken ct) =>
        Acquire(request, null, false, ct);

    public ValueTask<NoeResult<LifecycleHold>> AcquireHoldAsync(HoldRequest request, OwnerEpoch ownerEpoch,
        CancellationToken ct) => Acquire(request, ownerEpoch, false, ct);

    public ValueTask<NoeResult<LifecycleHold>> AcquireEmergencyHoldAsync(HoldRequest request, OwnerEpoch ownerEpoch,
        CancellationToken ct) => Acquire(request, ownerEpoch, true, ct);

    private ValueTask<NoeResult<LifecycleHold>> Acquire(HoldRequest request, OwnerEpoch? epoch, bool emergency,
        CancellationToken ct)
    {
        var validation = request.Validate();
        if (!validation.IsSuccess)
            return ValueTask.FromResult(NoeResult<LifecycleHold>.Failure(validation.Error));
        return store.WithSandbox(request.SandboxId, box =>
        {
            if (epoch.HasValue && epoch.Value.Value != box.Row.OwnerEpoch)
                return NoeResult<LifecycleHold>.Failure(NoeErrorCode.StaleEpoch, "Stale hold owner epoch.");
            if (!box.Authoritative(request.AuthorityTerm))
                return NoeResult<LifecycleHold>.Failure(NoeErrorCode.StaleTerm, "Stale hold authority.");
            var ttl = request.Ttl ?? DefaultLease;
            if (!Enum.IsDefined(request.Kind) || !ValidTtl(box, ttl))
                return NoeResult<LifecycleHold>.Failure(NoeErrorCode.ValidationFailed, "Invalid hold kind or lease.");
            var evacuation = request.Kind == HoldKind.Evacuation && box.State == SandboxState.Sleeping;
            if (box.State != SandboxState.Running && !evacuation &&
                !(emergency && box.State == SandboxState.Draining && !box.Control.PauseCommitted))
                return NoeResult<LifecycleHold>.Failure(NoeErrorCode.Conflict, $"Cannot acquire a hold while {box.State}.");

            if (request.Kind == HoldKind.Evacuation && (box.EvacuationHeld || box.WorkHeld))
                return NoeResult<LifecycleHold>.Failure(NoeErrorCode.Conflict,
                    string.Join(" ", box.Holds.Select(h => $"Active {h.Kind} hold {h.HoldId} ({h.OwnerRef}).")));
            if (request.Kind is HoldKind.Compaction or HoldKind.ActiveTurn &&
                (box.Control.ManifestId is not null || box.EvacuationHeld))
                return NoeResult<LifecycleHold>.Failure(NoeErrorCode.Conflict, "Evacuation is in progress.");

            var hold = new LifecycleHoldEntity
            {
                HoldId = LeaseId.New().Value, SandboxId = box.Id.Value, Kind = request.Kind.ToString(),
                OwnerRef = request.OwnerRef, AuthorityTerm = box.Term.Value, ThreadId = request.ThreadId?.Value,
                Reason = request.Reason, AcquiredAtMs = box.NowMs, ExpiresAtMs = (box.Now + ttl).ToUnixTimeMilliseconds()
            };
            box.Db.Add(hold);
            box.Holds.Add(hold);
            if (request.Kind == HoldKind.Evacuation)
                box.PublishPeerState();
            if (box.State == SandboxState.Running)
                box.Schedule();
            return NoeResult<LifecycleHold>.Success(ToHold(hold));
        }, ct);
    }

    private static bool ValidTtl(SandboxTransaction box, TimeSpan ttl) =>
        ttl >= TimeSpan.FromMilliseconds(1) && ttl <= DateTimeOffset.MaxValue - box.Now;

    public ValueTask<bool> ReleaseHoldAsync(LeaseId holdId, CancellationToken ct) => ChangeHold(holdId, null, ct);

    public ValueTask<bool> RenewHoldAsync(LeaseId holdId, TimeSpan ttl, CancellationToken ct) =>
        ChangeHold(holdId, ttl, ct);

    private async ValueTask<bool> ChangeHold(LeaseId id, TimeSpan? ttl, CancellationToken ct)
    {
        var sandbox = await store.Write(db => db.Set<LifecycleHoldEntity>().Find(id.Value)?.SandboxId, ct);
        if (sandbox is null)
            return false;
        var gate = Gate(new(sandbox));
        await gate.WaitAsync(ct);
        try
        {
            return await store.WithSandbox(new(sandbox), box =>
            {
                var hold = box.Holds.Find(h => h.HoldId == id.Value);
                if (hold is null)
                    return false;
                if (ttl is { } duration)
                {
                    if (!ValidTtl(box, duration) || hold.AuthorityTerm != box.Term.Value)
                        return false;
                    hold.ExpiresAtMs = (box.Now + duration).ToUnixTimeMilliseconds();
                }
                else
                {
                    hold.State = "released";
                    hold.ReleasedAtMs = box.NowMs;
                    box.Holds.Remove(hold);
                    if (SandboxTransaction.IsKind(hold, HoldKind.Evacuation))
                        box.PublishPeerState();
                }
                if (box.State == SandboxState.Running)
                    box.Schedule();
                return true;
            }, ct);
        }
        finally { gate.Release(); }
    }

    private static LifecycleHold ToHold(LifecycleHoldEntity h) => new(new(h.HoldId), new(h.SandboxId),
        Enum.Parse<HoldKind>(h.Kind, true), h.OwnerRef, new(h.AuthorityTerm),
        DateTimeOffset.FromUnixTimeMilliseconds(h.AcquiredAtMs),
        h.ExpiresAtMs is { } ms ? DateTimeOffset.FromUnixTimeMilliseconds(ms) : null,
        h.ThreadId is null ? null : new ThreadId(h.ThreadId), h.Reason);

    public ValueTask<IReadOnlyList<LifecycleHold>> ListActiveHoldsAsync(SandboxId sandboxId, CancellationToken ct) =>
        store.WithSandbox<IReadOnlyList<LifecycleHold>>(sandboxId, box => box.Holds.Select(ToHold).ToArray(), ct);

    public ValueTask<bool> ShouldSendKeepaliveHeartbeat(SandboxId sandboxId, CancellationToken ct = default) =>
        store.WithSandbox(sandboxId, box => box.HeartbeatDue, ct);

    public async ValueTask<bool> SendActivityHeartbeatIfHeldAsync(SandboxId sandboxId, CancellationToken ct)
    {
        var gate = Gate(sandboxId);
        await gate.WaitAsync(ct);
        try
        {
            var target = await store.WithSandbox(sandboxId, box => (box.HeartbeatDue, box.ExternalId, box.Row.GuestPort), ct);
            if (!target.HeartbeatDue || !await heartbeat.SendAsync(target.ExternalId, target.GuestPort, ct))
                return false;
            return await store.WithSandbox(sandboxId, box =>
            {
                box.Control.LastHeartbeatMs = box.NowMs;
                if (box.Holds.Count > 0)
                    box.Schedule();
                return true;
            }, CancellationToken.None);
        }
        finally { gate.Release(); }
    }

    public ValueTask<SleepEligibility> EvaluateSleepEligibilityAsync(SandboxId sandboxId,
        DateTimeOffset? warmCacheExpiryUtc, CancellationToken ct) => store.WithSandbox(sandboxId, box =>
    {
        var reservations = box.Reservations;
        var boundary = box.Control.DeadlineAction == "sleep" ? box.Status.DeadlineUtc : null;
        var cache = warmCacheExpiryUtc - SandboxDefaults.ClaudeWarmCacheLeadTime;
        if (cache > boundary)
            cache = boundary;
        var reason = Blocker(box, reservations) ?? (boundary > box.Now ? "Idle deadline has not elapsed." : null);
        return new SleepEligibility(sandboxId, reason is null, box.Holds.Count, reservations, boundary,
            box.State == SandboxState.Running ? cache : null, reason ?? "Idle");
    }, ct);

    private static string? Blocker(SandboxTransaction box, int reservations)
    {
        if (box.Holds.Count > 0)
            return $"BlockedByHolds({string.Join(", ", box.Holds.Select(h => $"{h.Kind} {h.HoldId}"))})";
        if (reservations > 0)
            return $"Blocked by {reservations} placement reservation(s).";
        return box.State == SandboxState.Running ? null : $"Sandbox is {box.State}.";
    }

    public async ValueTask<NoeResult<SandboxState>> BeginDrainAsync(SandboxId sandboxId, AuthorityTerm term,
        string reason, CancellationToken ct)
    {
        var start = await Begin(sandboxId, term, false, null, ct);
        return start.IsSuccess ? NoeResult<SandboxState>.Success(start.Value.State) :
            NoeResult<SandboxState>.Failure(start.Error);
    }

    private async ValueTask<NoeResult<SandboxLifecycleStatus>> Begin(SandboxId id, AuthorityTerm term,
        bool claim, SandboxDeadline? deadline, CancellationToken ct)
    {
        var gate = Gate(id);
        await gate.WaitAsync(ct);
        try
        {
            return await store.WithSandbox(id, box =>
            {
                if (!box.Authoritative(term))
                    return NoeResult<SandboxLifecycleStatus>.Failure(NoeErrorCode.StaleTerm, "Stale drain authority.");
                if (deadline is not null && !box.Matches(deadline))
                    return NoeResult<SandboxLifecycleStatus>.Failure(NoeErrorCode.Conflict, "Superseded sleep check.");
                if (claim && box.State == SandboxState.Draining && !box.Control.PauseCommitted &&
                    !box.Control.Flushing && box.Row.AuthorityTerm == term.Value)
                {
                    if (box.Holds.Count != 0 || box.Reservations != 0)
                    {
                        box.Transition(SandboxState.Running);
                        return NoeResult<SandboxLifecycleStatus>.Failure(NoeErrorCode.Conflict, Blocker(box, box.Reservations)!);
                    }
                    box.Control.Flushing = true;
                    return NoeResult<SandboxLifecycleStatus>.Success(box.Status);
                }
                // No await between reading leases/holds and changing placement visibility.
                if (Blocker(box, box.Reservations) is { } blocked)
                {
                    if (deadline is not null && box.State == SandboxState.Running && box.Holds.Count == 0)
                        box.DeferUntilReservationsExpire();
                    return NoeResult<SandboxLifecycleStatus>.Failure(NoeErrorCode.Conflict, blocked);
                }
                box.Transition(SandboxState.Draining);
                box.Control.Flushing = claim;
                return NoeResult<SandboxLifecycleStatus>.Success(box.Status);
            }, ct);
        }
        finally { gate.Release(); }
    }

    public ValueTask<NoeResult<SleepOutcome>> TrySleepAsync(SandboxId sandboxId, AuthorityTerm term,
        CancellationToken ct = default) => TryAtomicSleepAsync(sandboxId, term, ct);

    public ValueTask<NoeResult<SleepOutcome>> TryAtomicSleepAsync(SandboxId sandboxId, AuthorityTerm term,
        CancellationToken ct) => Sleep(sandboxId, term, null, ct);

    internal async ValueTask<NoeResult<SleepOutcome>> Sleep(SandboxId id, AuthorityTerm term,
        SandboxDeadline? deadline, CancellationToken ct)
    {
        var claim = _drains.GetOrAdd(id, _ => new(1, 1));
        if (!await claim.WaitAsync(0, ct))
            return NoeResult<SleepOutcome>.Failure(NoeErrorCode.Conflict, "Drain already in progress.");
        try { return await SleepCore(id, term, deadline, ct); }
        finally { claim.Release(); }
    }

    private async ValueTask<NoeResult<SleepOutcome>> SleepCore(SandboxId id, AuthorityTerm term,
        SandboxDeadline? deadline, CancellationToken ct)
    {
        var start = await Begin(id, term, true, deadline, ct);
        if (!start.IsSuccess)
            return NoeResult<SleepOutcome>.Failure(start.Error);
        var status = start.Value;
        bool OwnsDrain(SandboxTransaction box) => box.State == SandboxState.Draining &&
            box.Row.StateVersion == status.StateVersion && box.Authoritative(term);

        var cold = false;
        var pauseRequested = false;
        try
        {
            var flushed = await drain.FlushAndCloseConnectionsAsync(id, ct);
            var ready = await store.WithSandbox(id, box =>
            {
                if (!OwnsDrain(box) || flushed != box.Generation || box.Holds.Count != 0 || box.Reservations != 0)
                    return false;
                box.Control.PauseCommitted = true;
                return true;
            }, ct);
            if (!ready)
                throw new InvalidOperationException("Drain interrupted by work, a stale generation or a changed authority.");
            pauseRequested = true;
            await provider.SleepAsync(status.ExternalId, ct);
        }
        catch (Agent37ApiException ex) when (pauseRequested && ex.StatusCode == HttpStatusCode.BadGateway &&
            ex.Code == Agent37ErrorCode.MemoryNotSaved && ex.InstanceLeftSleepingWithoutMemory)
        {
            cold = true;
        }
        catch (Exception ex)
        {
            await RecoverTransitionAsync(status, pauseRequested, term, CancellationToken.None);
            if (ex is OperationCanceledException)
                throw;
            return NoeResult<SleepOutcome>.Failure(NoeErrorCode.Conflict, $"Drain or sleep failed: {ex.Message}");
        }

        return await store.WithSandbox(id, box =>
        {
            if (!OwnsDrain(box))
                return NoeResult<SleepOutcome>.Failure(NoeErrorCode.StaleTerm, "Drain ownership changed during sleep.");
            box.Control.ColdWakeRequired = cold;
            box.Transition(SandboxState.Sleeping);
            return NoeResult<SleepOutcome>.Success(new(id, status.ExternalId, true, box.State, box.Generation,
                true, true, box.Now, cold ? "memory_not_saved" : null));
        }, CancellationToken.None);
    }

    public ValueTask<NoeResult<WakeOutcome>> WakeAsync(SandboxId sandboxId, AuthorityTerm term,
        string reason, CancellationToken ct) => Wake(sandboxId, term, null, ct);

    internal async ValueTask<NoeResult<WakeOutcome>> Wake(SandboxId sandboxId, AuthorityTerm term,
        SandboxLifecycleWakePayload? request, CancellationToken ct)
    {
        var gate = Gate(sandboxId);
        await gate.WaitAsync(ct);
        try
        {
            var before = await store.WithSandbox(sandboxId, box =>
            {
                if (!box.Authoritative(term) || box.State is not (SandboxState.Sleeping or SandboxState.Stopped) ||
                    box.Holds.Count > 0)
                    return null;
                // Validate in the admission transaction. The same generation can sleep many times.
                if (request is not null && (box.State != SandboxState.Sleeping || request.SandboxId != box.Id ||
                    request.ExternalId != box.ExternalId || request.Generation != box.Generation ||
                    request.RequestedAtUtc.ToUnixTimeMilliseconds() < box.Row.UpdatedAtMs ||
                    request.RequestedAtUtc.ToUnixTimeMilliseconds() > box.NowMs))
                    return null;
                box.Control.ManifestId = null;
                box.Control.AckId = null;
                box.Transition(SandboxState.Waking);
                return box.Status;
            }, ct);
            if (before is null)
                return NoeResult<WakeOutcome>.Failure(NoeErrorCode.Conflict, "Wake requires an idle sleeping sandbox and current authority.");
            WakeOutcome result;
            try { result = await provider.StartAsync(before.ExternalId, ct); }
            catch
            {
                await RecoverTransitionAsync(before, true, term, CancellationToken.None);
                throw;
            }
            return await store.WithSandbox(sandboxId, box =>
            {
                if (box.Row.StateVersion != before.StateVersion || !box.Authoritative(term))
                    return NoeResult<WakeOutcome>.Failure(NoeErrorCode.StaleTerm, "Wake ownership changed.");
                if (result.ExternalId != before.ExternalId)
                    return NoeResult<WakeOutcome>.Failure(NoeErrorCode.Conflict, "Wake returned a different sandbox.");
                box.Control.ColdWakeRequired |= result.MemoryNotRestored || result.RequiresGuestRebootstrap;
                box.Transition(result.CurrentState switch
                {
                    SandboxState.Running => SandboxState.Waking,
                    SandboxState.Provisioning or SandboxState.Restarting => SandboxState.Starting,
                    _ => result.CurrentState
                });
                // Start acceptance, including synchronous warm starts, is not guest readiness.
                result = result with { CurrentState = box.State };
                return NoeResult<WakeOutcome>.Success(before.ColdWakeRequired
                    ? result with { MemoryNotRestored = true, RequiresGuestRebootstrap = true } : result);
            }, CancellationToken.None);
        }
        finally { gate.Release(); }
    }

    internal async Task RecoverDrainAsync(SandboxId id, SandboxDeadline? deadline, AuthorityTerm term, CancellationToken ct)
    {
        var claim = _drains.GetOrAdd(id, _ => new(1, 1));
        if (!await claim.WaitAsync(0, ct))
            return;
        try
        {
            var snapshot = await store.WithSandbox(id, box =>
                box.State == SandboxState.Draining && box.Authoritative(term) &&
                (deadline is null || box.Matches(deadline)) ? (box.Status, box.Control.PauseCommitted) : default, ct);
            if (snapshot.Status is not null)
                await RecoverTransitionAsync(snapshot.Status, snapshot.PauseCommitted, term, ct);
        }
        finally { claim.Release(); }
    }

    // Share the admission gate with Begin so a drain cannot begin between management
    // verification and a bootstrap guest probe (or cold-wake resynchronization).
    internal async Task<GuestReadiness?> ProbeRunningAsync(SandboxInfo info,
        Func<bool, Task<GuestReadiness>> probe, CancellationToken ct)
    {
        var gate = Gate(info.SandboxId);
        await gate.WaitAsync(ct);
        try
        {
            var before = await store.WithSandbox(info.SandboxId, box =>
                box.ExternalId == info.ExternalId && box.Generation == info.Generation && box.Authoritative(box.Term)
                    ? (box.Status, box.Term) : default, ct);
            if (before.Status is null)
                return null;
            if (before.Status.State is SandboxState.Waking or SandboxState.Starting)
                return await RecoverTransitionAsync(before.Status, true, before.Term, ct, info, probe);
            return before.Status.State == SandboxState.Running ? await probe(false) : null;
        }
        finally { gate.Release(); }
    }

    internal async Task RecoverWakeAsync(SandboxId id, SandboxDeadline? deadline, AuthorityTerm term, CancellationToken ct)
    {
        var gate = Gate(id);
        await gate.WaitAsync(ct);
        try
        {
            var before = await store.WithSandbox(id, box =>
            {
                if (box.State is not (SandboxState.Waking or SandboxState.Starting) || !box.Authoritative(term) ||
                    deadline is not null && !box.Matches(deadline))
                    return null;
                if (box.Control.DeadlineMs is null)
                    box.Schedule();
                return box.Status;
            }, ct);
            if (before is not null)
                await RecoverTransitionAsync(before, true, term, ct);
        }
        finally { gate.Release(); }
    }

    // A pending start stays fenced across restart and transient management or guest failures.
    // Only a management-confirmed Running sandbox may be probed for guest synchronization.
    private async Task<GuestReadiness?> RecoverTransitionAsync(SandboxLifecycleStatus before, bool providerCalled,
        AuthorityTerm term, CancellationToken ct, SandboxInfo? management = null, Func<bool, Task<GuestReadiness>>? probe = null)
    {
        GuestReadiness? readiness = null;
        var observed = SandboxState.Running;
        bool waking = before.State is SandboxState.Starting or SandboxState.Waking;
        bool cold = before.ColdWakeRequired;
        if (providerCalled)
        {
            var info = management ?? await provider.GetAsync(before.ExternalId, ct);
            if (info is null || info.ExternalId != before.ExternalId || info.SandboxId != before.SandboxId ||
                info.Generation != before.Generation)
            {
                if (!waking)
                    return null;
                observed = before.State;
            }
            else
            {
                observed = info.State;
                if (waking && observed is SandboxState.Provisioning or SandboxState.Restarting)
                    observed = SandboxState.Starting;
                if (waking && observed == SandboxState.Running)
                {
                    cold |= SandboxBootstrapCoordinator.HasMemoryNotRestoredMetadata(info);
                    if (probe is not null)
                        readiness = await probe(cold);
                    else
                    {
                        if (cold && coldWake is not null)
                            await coldWake.HandleColdWakeResyncAsync(before.ExternalId, null, ct);
                        readiness = await provider.GetReadinessAsync(before.ExternalId, ct);
                    }
                    if (readiness is null || readiness.ExternalId != before.ExternalId || !readiness.IsPlacementEligible)
                        observed = SandboxState.Waking;
                }
            }
        }
        var committed = await store.WithSandbox(before.SandboxId, box =>
        {
            if (box.State != before.State || box.Row.StateVersion != before.StateVersion || !box.Authoritative(term) ||
                box.Generation != before.Generation || box.ExternalId != before.ExternalId)
                return false;
            if (waking)
                box.Control.ColdWakeRequired = cold && observed != SandboxState.Running;
            if (observed == SandboxState.Sleeping && before.State == SandboxState.Draining)
                box.Control.ColdWakeRequired = true;
            if (observed == before.State && (waking || observed == SandboxState.Draining))
                box.Schedule();
            else
                box.Transition(observed);
            return true;
        }, ct);
        return committed ? readiness : null;
    }
}
