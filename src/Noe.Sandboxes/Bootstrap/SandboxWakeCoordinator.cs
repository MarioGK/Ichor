using Microsoft.Extensions.Logging;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;
using Noe.Sandboxes.Agent37;

namespace Noe.Sandboxes.Bootstrap;

/// <summary>
/// Orchestrates explicit wake-before-dial for sandboxes with <c>auto_wake = false</c>, including
/// HTTP <c>202</c> async relocation polling, <c>memory_not_restored</c> cold-wake recovery,
/// and handoff to <see cref="SandboxReadinessPoller"/> (§10.4, F03 §4.4, S02).
/// </summary>
internal sealed class SandboxWakeCoordinator
{
    private readonly ISandboxProvider _sandboxProvider;
    private readonly ISandboxLifecycleArbiter? _arbiter;
    private readonly Func<AuthorityTerm>? _currentTerm;
    private readonly bool _allowStandaloneStart;
    private readonly ISandboxStateTracker _stateTracker;
    private readonly SandboxBootstrapOptions _options;
    private readonly IColdWakeResyncHandler? _coldWakeResyncHandler;
    private readonly SandboxReadinessPoller _readinessPoller;
    private readonly TimeProvider _timeProvider;
    private readonly ILogger _logger;

    public SandboxWakeCoordinator(
        ISandboxProvider sandboxProvider,
        ISandboxStateTracker stateTracker,
        SandboxBootstrapOptions options,
        IColdWakeResyncHandler? coldWakeResyncHandler,
        ISandboxLifecycleArbiter? arbiter,
        Func<AuthorityTerm>? currentTerm,
        bool allowStandaloneStart,
        SandboxReadinessPoller readinessPoller,
        TimeProvider timeProvider,
        ILogger logger)
    {
        _sandboxProvider = sandboxProvider;
        _stateTracker = stateTracker;
        _options = options;
        _coldWakeResyncHandler = coldWakeResyncHandler;
        _arbiter = arbiter;
        _currentTerm = currentTerm;
        _allowStandaloneStart = allowStandaloneStart;
        _readinessPoller = readinessPoller;
        _timeProvider = timeProvider;
        _logger = logger;
    }

    public async Task<EnsureAwakeResult> EnsureAwakeAndReadyAsync(
        SandboxExternalId externalId,
        TimeSpan? wakeDeadline,
        TimeSpan? readinessDeadline,
        CancellationToken ct,
        PreWakeTrigger? executionIntent)
    {
        if (string.IsNullOrEmpty(externalId.Value))
            throw new ArgumentException("ExternalId is required.", nameof(externalId));

        TimeSpan effectiveWakeDeadline = wakeDeadline ?? _options.DefaultWakeDeadline;
        if (effectiveWakeDeadline <= TimeSpan.Zero)
            throw new ArgumentOutOfRangeException(nameof(wakeDeadline), effectiveWakeDeadline, "Wake deadline must be positive.");

        TimeSpan effectiveReadinessDeadline = readinessDeadline ?? _options.DefaultReadinessDeadline;
        if (effectiveReadinessDeadline <= TimeSpan.Zero)
            throw new ArgumentOutOfRangeException(nameof(readinessDeadline), effectiveReadinessDeadline, "Readiness deadline must be positive.");

        DateTimeOffset startedAtUtc = _timeProvider.GetUtcNow();
        DateTimeOffset wakeDeadlineUtc = startedAtUtc + effectiveWakeDeadline;

        TrackedSandboxState? tracked = await _stateTracker.GetAsync(externalId, ct).ConfigureAwait(false);
        SandboxId? sandboxId = tracked?.SandboxId;
        SandboxState currentState;
        bool memoryNotRestored = tracked?.MemoryNotRestored ?? false;
        bool inMemoryProcessesLost = tracked?.InMemoryProcessesLost ?? false;
        bool requiresColdWakeResync = tracked?.RequiresColdWakeResync ?? false;

        if (tracked is not null && tracked.State != SandboxState.Running)
        {
            currentState = tracked.State;
        }
        else
        {
            // Management-plane GET never wakes a sleeping sandbox (F03 §4.4).
            SandboxInfo? info = await _sandboxProvider.GetAsync(externalId, ct).ConfigureAwait(false);
            if (info is null || info.ExternalId != externalId || (sandboxId.HasValue && info.SandboxId != sandboxId))
            {
                DateTimeOffset now = _timeProvider.GetUtcNow();
                GuestReadiness missingReadiness = SandboxReadinessPoller.BuildSimpleUnready(
                    externalId, now, $"Sandbox '{externalId.Value}' was not found on provider.");
                return new EnsureAwakeResult(
                    ExternalId: externalId,
                    IsReady: false,
                    WakeTriggered: false,
                    WasAsyncRelocation: false,
                    MemoryNotRestored: false,
                    InMemoryProcessesLost: false,
                    ColdWakeResyncTriggered: false,
                    FinalState: SandboxState.Deleted,
                    WakeOutcome: null,
                    Readiness: missingReadiness,
                    DiagnosticMessage: missingReadiness.BlockingReason);
            }

            sandboxId = info.SandboxId;
            currentState = info.State;
            if (HasMemoryNotRestoredMetadata(info))
            {
                memoryNotRestored = true;
                inMemoryProcessesLost = true;
                requiresColdWakeResync = true;
            }

            await _stateTracker.UpsertAsync(
                new TrackedSandboxState(
                    ExternalId: externalId,
                    State: currentState,
                    UpdatedAtUtc: _timeProvider.GetUtcNow(),
                    SandboxId: info.SandboxId,
                    LastStatusTimestampUtc: tracked?.LastStatusTimestampUtc,
                    MemoryNotRestored: memoryNotRestored,
                    InMemoryProcessesLost: inMemoryProcessesLost,
                    RequiresColdWakeResync: requiresColdWakeResync),
                ct).ConfigureAwait(false);
        }

        if (currentState is SandboxState.Failed or SandboxState.Deleting or SandboxState.Deleted)
        {
            DateTimeOffset now = _timeProvider.GetUtcNow();
            GuestReadiness terminalReadiness = SandboxReadinessPoller.BuildSimpleUnready(
                externalId,
                now,
                $"Cannot wake sandbox '{externalId.Value}' in terminal state {currentState}.");
            return new EnsureAwakeResult(
                ExternalId: externalId,
                IsReady: false,
                WakeTriggered: false,
                WasAsyncRelocation: false,
                MemoryNotRestored: memoryNotRestored,
                InMemoryProcessesLost: inMemoryProcessesLost,
                ColdWakeResyncTriggered: false,
                FinalState: currentState,
                WakeOutcome: null,
                Readiness: terminalReadiness,
                DiagnosticMessage: terminalReadiness.BlockingReason);
        }

        bool wakeTriggered = false;
        bool wasAsyncRelocation = false;
        WakeOutcome? wakeOutcome = null;

        // 1. Explicit wake when sleeping or stopped — NEVER dial guest URL while asleep!
        if (currentState is SandboxState.Sleeping or SandboxState.Stopped)
        {
            EnsureAwakeResult Refused(string reason) => new(externalId, false, false, false,
                memoryNotRestored, inMemoryProcessesLost, false, currentState, null,
                SandboxReadinessPoller.BuildSimpleUnready(externalId, _timeProvider.GetUtcNow(), reason), reason);

            if (_arbiter is not null)
            {
                if (executionIntent is not { } intent || !Enum.IsDefined(intent) ||
                    _currentTerm?.Invoke() is not { Value: > 0 } term)
                    return Refused("Wake requires explicit execution intent and current authority.");
                if (sandboxId is null)
                {
                    var observed = await _sandboxProvider.GetAsync(externalId, ct).ConfigureAwait(false);
                    if (observed?.ExternalId == externalId)
                        sandboxId = observed.SandboxId;
                }
                if (sandboxId is not { } id || id == default)
                    return Refused("Cannot identify sandbox for wake admission.");
                var admitted = await _arbiter.WakeAsync(id, term, intent.ToString(), ct).ConfigureAwait(false);
                if (!admitted.IsSuccess)
                    return Refused(admitted.Error.Message);
                wakeOutcome = admitted.Value;
                if (wakeOutcome.ExternalId != externalId)
                    return Refused("Wake returned a different sandbox.");
            }
            else if (_allowStandaloneStart)
                wakeOutcome = await StartWithBoundedRetryAsync(externalId, wakeDeadlineUtc, ct).ConfigureAwait(false);
            else
                return Refused("Sandbox lifecycle arbiter is unavailable.");
            wakeTriggered = true;
            currentState = wakeOutcome.CurrentState;

            if (wakeOutcome.MemoryNotRestored || wakeOutcome.RequiresGuestRebootstrap)
            {
                memoryNotRestored = true;
                inMemoryProcessesLost = true;
                requiresColdWakeResync = true;
                await _stateTracker.MarkColdWakeAsync(
                    externalId,
                    statusReasonCode: "memory_not_restored",
                    statusReasonMessage: wakeOutcome.DiagnosticMessage,
                    observedAtUtc: _timeProvider.GetUtcNow(),
                    ct).ConfigureAwait(false);
            }
            else
            {
                await UpdateStatePreservingFieldsAsync(externalId, currentState, ct).ConfigureAwait(false);
            }

            if (currentState is SandboxState.Starting or SandboxState.Waking)
                wasAsyncRelocation = true;
        }

        // 2. If HTTP 202 moving/relocating (or already Starting/Waking/Provisioning), poll management GET until Running.
        //    NEVER dial guest URL until provider reports Running!
        if (currentState is SandboxState.Starting or SandboxState.Waking or SandboxState.Provisioning or SandboxState.Restarting)
        {
            (SandboxState polledState, SandboxInfo? polledInfo, bool timedOut) =
                await WaitForRunningStateAsync(externalId, wakeDeadlineUtc, ct).ConfigureAwait(false);

            currentState = polledState;

            if (polledInfo is not null && HasMemoryNotRestoredMetadata(polledInfo))
            {
                memoryNotRestored = true;
                inMemoryProcessesLost = true;
                requiresColdWakeResync = true;
                string? reasonMsg = GetMetadataValue(polledInfo, Agent37MetadataKeys.StatusReasonMessage);

                wakeOutcome = wakeOutcome is not null
                    ? wakeOutcome with
                    {
                        CurrentState = currentState,
                        MemoryNotRestored = true,
                        RequiresGuestRebootstrap = true,
                        DiagnosticMessage = reasonMsg ?? wakeOutcome.DiagnosticMessage
                    }
                    : new WakeOutcome(
                        ExternalId: externalId,
                        PreviousState: SandboxState.Starting,
                        CurrentState: currentState,
                        MemoryNotRestored: true,
                        RequiresGuestRebootstrap: true,
                        Elapsed: _timeProvider.GetUtcNow() - startedAtUtc,
                        CompletedAtUtc: _timeProvider.GetUtcNow(),
                        DiagnosticMessage: reasonMsg ?? "Wake booted fresh from disk; processes running before sleep were not restored.");

                await _stateTracker.MarkColdWakeAsync(
                    externalId,
                    statusReasonCode: "memory_not_restored",
                    statusReasonMessage: reasonMsg,
                    observedAtUtc: _timeProvider.GetUtcNow(),
                    ct).ConfigureAwait(false);
            }
            else
            {
                await UpdateStatePreservingFieldsAsync(externalId, currentState, ct).ConfigureAwait(false);
            }

            if (timedOut || currentState != SandboxState.Running)
            {
                DateTimeOffset now = _timeProvider.GetUtcNow();
                string reason = timedOut
                    ? $"Timed out waiting for sandbox '{externalId.Value}' to finish relocating/starting (last state: {currentState}); guest URL was not dialed."
                    : $"Sandbox '{externalId.Value}' did not reach Running state (current state: {currentState}); guest URL was not dialed.";

                GuestReadiness unready = SandboxReadinessPoller.BuildSimpleUnready(externalId, now, reason);
                return new EnsureAwakeResult(
                    ExternalId: externalId,
                    IsReady: false,
                    WakeTriggered: wakeTriggered,
                    WasAsyncRelocation: wasAsyncRelocation,
                    MemoryNotRestored: memoryNotRestored,
                    InMemoryProcessesLost: inMemoryProcessesLost,
                    ColdWakeResyncTriggered: false,
                    FinalState: currentState,
                    WakeOutcome: wakeOutcome,
                    Readiness: unready,
                    DiagnosticMessage: reason);
            }
        }

        if (currentState != SandboxState.Running)
        {
            string reason = $"Sandbox is {currentState}. Guest readiness requires Running.";
            return new(externalId, false, wakeTriggered, wasAsyncRelocation, memoryNotRestored, inMemoryProcessesLost,
                false, currentState, wakeOutcome,
                SandboxReadinessPoller.BuildSimpleUnready(externalId, _timeProvider.GetUtcNow(), reason), reason);
        }

        // 3. Cold-wake re-bootstrap / re-sync on memory_not_restored (in-memory PTYs/ephemeral processes lost).
        bool coldWakeResyncTriggered = false;
        async Task Synchronize(bool cold)
        {
            if (coldWakeResyncTriggered || (!requiresColdWakeResync && !cold))
                return;
            _logger.LogInformation(
                "Detected memory_not_restored cold wake for sandbox {ExternalId}; in-memory PTYs/ephemeral processes marked lost, triggering re-sync.",
                externalId.Value);

            if (_coldWakeResyncHandler is not null)
                await _coldWakeResyncHandler.HandleColdWakeResyncAsync(externalId, wakeOutcome, ct).ConfigureAwait(false);

            await _stateTracker.ClearColdWakeResyncPendingAsync(externalId, _timeProvider.GetUtcNow(), ct).ConfigureAwait(false);
            coldWakeResyncTriggered = true;
        }

        // 4. Sandbox is confirmed Running — now safe to dial guest readiness endpoints.
        GuestReadiness readiness = await _readinessPoller.WaitForReadyAsync(
            externalId, effectiveReadinessDeadline, GuestReadinessStage.ExecutionReady, Synchronize, ct).ConfigureAwait(false);

        return new EnsureAwakeResult(
            ExternalId: externalId,
            IsReady: readiness.IsPlacementEligible,
            WakeTriggered: wakeTriggered,
            WasAsyncRelocation: wasAsyncRelocation,
            MemoryNotRestored: memoryNotRestored,
            InMemoryProcessesLost: inMemoryProcessesLost,
            ColdWakeResyncTriggered: coldWakeResyncTriggered,
            FinalState: currentState,
            WakeOutcome: wakeOutcome,
            Readiness: readiness,
            DiagnosticMessage: readiness.BlockingReason ?? wakeOutcome?.DiagnosticMessage);
    }

    internal static bool HasMemoryNotRestoredMetadata(SandboxInfo info) =>
        string.Equals(
            GetMetadataValue(info, Agent37MetadataKeys.StatusReasonCode),
            "memory_not_restored",
            StringComparison.OrdinalIgnoreCase);

    private async Task<WakeOutcome> StartWithBoundedRetryAsync(
        SandboxExternalId externalId,
        DateTimeOffset wakeDeadlineUtc,
        CancellationToken ct)
    {
        int attempt = 0;
        while (true)
        {
            ct.ThrowIfCancellationRequested();
            attempt++;

            try
            {
                return await _sandboxProvider.StartAsync(externalId, ct).ConfigureAwait(false);
            }
            catch (Agent37ApiException ex) when (ex.IsRetryable)
            {
                DateTimeOffset now = _timeProvider.GetUtcNow();
                TimeSpan remaining = wakeDeadlineUtc - now;
                if (remaining <= TimeSpan.Zero)
                    throw;

                TimeSpan delay = ex.RetryAfter is { } retryAfter && retryAfter < remaining
                    ? retryAfter
                    : _readinessPoller.ComputeJitteredDelay(attempt - 1, remaining);

                if (delay > TimeSpan.Zero)
                    await Task.Delay(delay, _timeProvider, ct).ConfigureAwait(false);
            }
        }
    }

    private async Task<(SandboxState State, SandboxInfo? Info, bool TimedOut)> WaitForRunningStateAsync(
        SandboxExternalId externalId,
        DateTimeOffset wakeDeadlineUtc,
        CancellationToken ct)
    {
        int attempt = 0;
        SandboxState lastState = SandboxState.Starting;
        SandboxInfo? lastInfo = null;

        while (true)
        {
            ct.ThrowIfCancellationRequested();
            attempt++;

            SandboxInfo? info = await _sandboxProvider.GetAsync(externalId, ct).ConfigureAwait(false);
            if (info is null)
                return (SandboxState.Deleted, null, TimedOut: false);

            lastInfo = info;
            lastState = info.State;

            if (info.State == SandboxState.Running)
                return (SandboxState.Running, info, TimedOut: false);

            if (info.State is SandboxState.Failed or SandboxState.Stopped or SandboxState.Sleeping or SandboxState.Deleting or SandboxState.Deleted)
                return (info.State, info, TimedOut: false);

            DateTimeOffset now = _timeProvider.GetUtcNow();
            TimeSpan remaining = wakeDeadlineUtc - now;
            if (remaining <= TimeSpan.Zero)
                return (lastState, lastInfo, TimedOut: true);

            TimeSpan delay = _readinessPoller.ComputeJitteredDelay(attempt - 1, remaining);
            if (delay > TimeSpan.Zero)
                await Task.Delay(delay, _timeProvider, ct).ConfigureAwait(false);
        }
    }

    private async Task UpdateStatePreservingFieldsAsync(
        SandboxExternalId externalId,
        SandboxState newState,
        CancellationToken ct)
    {
        DateTimeOffset now = _timeProvider.GetUtcNow();
        if (_stateTracker is SandboxStateTracker tracker)
        {
            await tracker.UpdateStatePreservingFieldsAsync(externalId, newState, now, ct).ConfigureAwait(false);
            return;
        }

        TrackedSandboxState? existing = await _stateTracker.GetAsync(externalId, ct).ConfigureAwait(false);
        if (existing is not null)
        {
            await _stateTracker.UpsertAsync(
                existing with { State = newState, UpdatedAtUtc = now },
                ct).ConfigureAwait(false);
        }
        else
        {
            await _stateTracker.UpsertAsync(
                new TrackedSandboxState(externalId, newState, now),
                ct).ConfigureAwait(false);
        }
    }

    private static string? GetMetadataValue(SandboxInfo info, string key) =>
        info.Metadata is not null && info.Metadata.TryGetValue(key, out string? value)
            ? value
            : null;
}
