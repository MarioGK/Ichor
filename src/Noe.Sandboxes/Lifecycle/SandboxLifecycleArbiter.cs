using System.Collections.Concurrent;
using System.Net;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Sandboxes;
using Noe.Data.Entities;
using Noe.Primitives;
using Noe.Sandboxes.Agent37;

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
    SandboxLifecycleStore store, ISandboxProvider provider, ISandboxDrainHook drain, ISandboxHeartbeat heartbeat)
    : ISandboxLifecycleArbiter
{
    // The writer serializes admissions. This gate also serializes guest I/O with the start of drain.
    private readonly ConcurrentDictionary<SandboxId, SemaphoreSlim> _gates = new();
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
            if (request.AuthorityTerm != box.Term)
                return NoeResult<LifecycleHold>.Failure(NoeErrorCode.StaleTerm, "Stale hold authority.");
            var ttl = request.Ttl ?? DefaultLease;
            if (!Enum.IsDefined(request.Kind) || !ValidTtl(box, ttl))
                return NoeResult<LifecycleHold>.Failure(NoeErrorCode.ValidationFailed, "Invalid hold kind or lease.");
            var evacuation = request.Kind == HoldKind.Evacuation && box.State == SandboxState.Sleeping;
            if (box.State != SandboxState.Running && !evacuation &&
                !(emergency && box.State == SandboxState.Draining && !box.Control.PauseCommitted))
                return NoeResult<LifecycleHold>.Failure(NoeErrorCode.Conflict, $"Cannot acquire a hold while {box.State}.");

            var hold = new LifecycleHoldEntity
            {
                HoldId = LeaseId.New().Value, SandboxId = box.Id.Value, Kind = request.Kind.ToString(),
                OwnerRef = request.OwnerRef, AuthorityTerm = box.Term.Value, ThreadId = request.ThreadId?.Value,
                Reason = request.Reason, AcquiredAtMs = box.NowMs, ExpiresAtMs = (box.Now + ttl).ToUnixTimeMilliseconds()
            };
            box.Db.Add(hold);
            box.Holds.Add(hold);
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
                if (term != box.Term)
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
        var start = await Begin(id, term, true, deadline, ct);
        if (!start.IsSuccess)
            return NoeResult<SleepOutcome>.Failure(start.Error);
        var status = start.Value;
        bool OwnsDrain(SandboxTransaction box) => box.State == SandboxState.Draining &&
            box.Row.StateVersion == status.StateVersion && box.Term == term;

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

    public async ValueTask<NoeResult<WakeOutcome>> WakeAsync(SandboxId sandboxId, AuthorityTerm term,
        string reason, CancellationToken ct)
    {
        var gate = Gate(sandboxId);
        await gate.WaitAsync(ct);
        try
        {
            var before = await store.WithSandbox(sandboxId, box =>
            {
                if (term != box.Term || box.State != SandboxState.Sleeping || box.Holds.Count > 0)
                    return null;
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
                if (box.Row.StateVersion != before.StateVersion || box.Term != term)
                    return NoeResult<WakeOutcome>.Failure(NoeErrorCode.StaleTerm, "Wake ownership changed.");
                box.Transition(result.CurrentState);
                if (result.CurrentState == SandboxState.Running)
                    box.Control.ColdWakeRequired = false;
                return NoeResult<WakeOutcome>.Success(before.ColdWakeRequired
                    ? result with { MemoryNotRestored = true, RequiresGuestRebootstrap = true } : result);
            }, CancellationToken.None);
        }
        finally { gate.Release(); }
    }

    // After a lost response, the instance may already be asleep. Only management-plane evidence
    // may make it placeable again. If the lookup also fails, leave the transition fenced for recovery.
    internal async Task RecoverTransitionAsync(SandboxLifecycleStatus before, bool providerCalled,
        AuthorityTerm term, CancellationToken ct)
    {
        var observed = SandboxState.Running;
        if (providerCalled)
        {
            var info = await provider.GetAsync(before.ExternalId, ct);
            if (info is null || info.ExternalId != before.ExternalId)
                return;
            observed = info.State;
        }
        await store.WithSandbox(before.SandboxId, box =>
        {
            if (box.State != before.State || box.Row.StateVersion != before.StateVersion || box.Term != term ||
                box.Generation != before.Generation || box.ExternalId != before.ExternalId)
                return false;
            if (observed == SandboxState.Sleeping && before.State == SandboxState.Draining)
                box.Control.ColdWakeRequired = true;
            box.Transition(observed);
            return true;
        }, ct);
    }
}
