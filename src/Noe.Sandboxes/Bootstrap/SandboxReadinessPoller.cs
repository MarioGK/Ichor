using System.Globalization;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;
using Noe.Sandboxes.Agent37;
using Noe.Sandboxes.Lifecycle;

namespace Noe.Sandboxes.Bootstrap;

/// <summary>
/// Evaluates strict four-stage guest readiness (<c>ProcessAlive -&gt; Authenticated -&gt; StateSynchronized -&gt; ExecutionReady</c>)
/// with bounded deadlines, lifecycle admission probing, and jittered exponential backoff (§10.3, F03, S02).
/// </summary>
internal sealed class SandboxReadinessPoller
{
    private static readonly GuestReadinessStage[] OrderedReadinessStages =
    [
        GuestReadinessStage.ProcessAlive,
        GuestReadinessStage.Authenticated,
        GuestReadinessStage.StateSynchronized,
        GuestReadinessStage.ExecutionReady
    ];

    private readonly ISandboxProvider _sandboxProvider;
    private readonly ISandboxStateTracker _stateTracker;
    private readonly SandboxBootstrapOptions _options;
    private readonly IColdWakeResyncHandler? _coldWakeResyncHandler;
    private readonly ISandboxLifecycleArbiter? _arbiter;
    private readonly Func<AuthorityTerm>? _currentTerm;
    private readonly TimeProvider _timeProvider;
    private readonly Func<double> _jitterSampleProvider;
    private readonly ILogger _logger;

    public SandboxReadinessPoller(
        ISandboxProvider sandboxProvider,
        ISandboxStateTracker stateTracker,
        SandboxBootstrapOptions options,
        IColdWakeResyncHandler? coldWakeResyncHandler,
        ISandboxLifecycleArbiter? arbiter,
        Func<AuthorityTerm>? currentTerm,
        TimeProvider timeProvider,
        Func<double> jitterSampleProvider,
        ILogger logger)
    {
        _sandboxProvider = sandboxProvider;
        _stateTracker = stateTracker;
        _options = options;
        _coldWakeResyncHandler = coldWakeResyncHandler;
        _arbiter = arbiter;
        _currentTerm = currentTerm;
        _timeProvider = timeProvider;
        _jitterSampleProvider = jitterSampleProvider;
        _logger = logger;
    }

    public Task<GuestReadiness> WaitForReadyAsync(
        SandboxExternalId externalId,
        TimeSpan? deadline,
        GuestReadinessStage targetStage,
        Func<bool, Task>? synchronize,
        CancellationToken ct)
    {
        if (string.IsNullOrEmpty(externalId.Value))
            throw new ArgumentException("ExternalId is required.", nameof(externalId));

        TimeSpan effectiveDeadline = deadline ?? _options.DefaultReadinessDeadline;
        if (effectiveDeadline <= TimeSpan.Zero)
            throw new ArgumentOutOfRangeException(nameof(deadline), effectiveDeadline, "Readiness deadline must be positive.");

        if (targetStage == GuestReadinessStage.Unknown)
            throw new ArgumentOutOfRangeException(nameof(targetStage), targetStage, "Target readiness stage must be at least ProcessAlive.");

        return WaitForReadyCoreAsync(externalId, effectiveDeadline, targetStage, synchronize, ct);
    }

    private async Task<GuestReadiness> WaitForReadyCoreAsync(
        SandboxExternalId externalId,
        TimeSpan effectiveDeadline,
        GuestReadinessStage targetStage,
        Func<bool, Task>? synchronize,
        CancellationToken ct)
    {
        DateTimeOffset startedAtUtc = _timeProvider.GetUtcNow();
        DateTimeOffset deadlineUtc = startedAtUtc + effectiveDeadline;

        var reachedAt = new Dictionary<GuestReadinessStage, DateTimeOffset>();
        var stageDetails = new Dictionary<GuestReadinessStage, string?>();
        GuestReadinessStage highestObserved = GuestReadinessStage.Unknown;
        GuestReadinessStage currentStage = GuestReadinessStage.Unknown;
        GuestReadinessStage? lastPersistedStage = null;
        string? lastBlockingReason = null;
        int attempts = 0;

        Func<bool, Task<GuestReadiness>>? admittedProbe = _arbiter is null
            ? null
            : async cold =>
            {
                if (synchronize is not null)
                    await synchronize(cold).ConfigureAwait(false);
                else if (cold && _coldWakeResyncHandler is not null)
                    await _coldWakeResyncHandler.HandleColdWakeResyncAsync(externalId, null, ct).ConfigureAwait(false);
                return await _sandboxProvider.GetReadinessAsync(externalId, ct).ConfigureAwait(false);
            };

        while (true)
        {
            ct.ThrowIfCancellationRequested();
            attempts++;
            DateTimeOffset probeAtUtc = _timeProvider.GetUtcNow();
            bool persistedThisTick = false;

            try
            {
                var info = await _sandboxProvider.GetAsync(externalId, ct).ConfigureAwait(false);
                if (info is not { State: SandboxState.Running } || info.ExternalId != externalId)
                    return BuildSimpleUnready(externalId, probeAtUtc, "Management has not confirmed a running sandbox.");

                GuestReadiness? probed;
                if (admittedProbe is not null)
                {
                    probed = await ProbeWithAdmissionAsync(info, admittedProbe, ct).ConfigureAwait(false);
                }
                else
                {
                    if (synchronize is not null)
                        await synchronize(false).ConfigureAwait(false);
                    probed = await _sandboxProvider.GetReadinessAsync(externalId, ct).ConfigureAwait(false);
                }

                if (probed is null || probed.ExternalId != externalId)
                    return BuildSimpleUnready(externalId, probeAtUtc, "Lifecycle has not admitted this guest probe.");
                (GuestReadinessStage validatedStage, string? validationWarning) = ValidateStrictProgression(probed);

                if (validatedStage < currentStage)
                {
                    lastBlockingReason = string.Create(
                        CultureInfo.InvariantCulture,
                        $"Guest readiness regressed from {currentStage} to {validatedStage} on attempt {attempts}.");
                    ResetRegressedStages(reachedAt, stageDetails, validatedStage);
                }
                else
                {
                    lastBlockingReason = validationWarning ?? probed.BlockingReason;
                }

                currentStage = validatedStage;
                if (validatedStage > highestObserved)
                    highestObserved = validatedStage;

                RecordReachedStages(reachedAt, stageDetails, validatedStage, probeAtUtc, probed.StageDetails, lastBlockingReason);

                bool reachedTarget = validatedStage >= targetStage && HasMetTargetBooleans(probed, targetStage);
                if (lastPersistedStage != validatedStage || reachedTarget)
                {
                    await _stateTracker.MarkReadinessStageAsync(externalId, validatedStage, probeAtUtc, ct).ConfigureAwait(false);
                    lastPersistedStage = validatedStage;
                    persistedThisTick = true;
                }

                if (reachedTarget)
                {
                    return BuildDiagnosticReadiness(
                        externalId,
                        validatedStage,
                        probeAtUtc,
                        reachedAt,
                        stageDetails,
                        blockingReason: null);
                }
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (Agent37ApiException ex) when (ex.Code is Agent37ErrorCode.AutoWakeDisabled or Agent37ErrorCode.InstanceSuspended)
            {
                if (lastPersistedStage.HasValue && !persistedThisTick)
                {
                    await _stateTracker.MarkReadinessStageAsync(externalId, currentStage, probeAtUtc, ct).ConfigureAwait(false);
                }

                string failFastReason = string.Create(
                    CultureInfo.InvariantCulture,
                    $"Readiness aborted after {attempts} attempt(s): {ex.RawCode} ({ex.Message}).");

                return BuildDiagnosticReadiness(
                    externalId,
                    currentStage,
                    probeAtUtc,
                    reachedAt,
                    stageDetails,
                    blockingReason: failFastReason);
            }
            catch (Exception ex)
            {
                lastBlockingReason = $"Probe attempt {attempts} failed ({ex.GetType().Name}): {ex.Message}";
                _logger.LogDebug(
                    ex,
                    "Readiness probe attempt {Attempt} failed for sandbox {ExternalId}; will retry until deadline.",
                    attempts,
                    externalId.Value);
            }

            DateTimeOffset nowUtc = _timeProvider.GetUtcNow();
            TimeSpan remaining = deadlineUtc - nowUtc;
            if (remaining <= TimeSpan.Zero)
            {
                if (lastPersistedStage.HasValue && !persistedThisTick)
                {
                    await _stateTracker.MarkReadinessStageAsync(externalId, currentStage, nowUtc, ct).ConfigureAwait(false);
                }

                TimeSpan elapsed = nowUtc - startedAtUtc;
                string timeoutReason = string.Create(
                    CultureInfo.InvariantCulture,
                    $"Timed out waiting for stage {targetStage} after {elapsed.TotalMilliseconds:F0} ms ({attempts} attempt(s)); current={currentStage}, highest={highestObserved}. Last detail: {lastBlockingReason ?? "none"}");

                return BuildDiagnosticReadiness(
                    externalId,
                    currentStage,
                    nowUtc,
                    reachedAt,
                    stageDetails,
                    blockingReason: timeoutReason);
            }

            TimeSpan delay = ComputeJitteredDelay(attempts - 1, remaining);
            if (delay > TimeSpan.Zero)
                await Task.Delay(delay, _timeProvider, ct).ConfigureAwait(false);
        }
    }

    private async Task<GuestReadiness?> ProbeWithAdmissionAsync(
        SandboxInfo info,
        Func<bool, Task<GuestReadiness>> probe,
        CancellationToken ct)
    {
        if (_arbiter is SandboxLifecycleArbiter lifecycle)
            return await lifecycle.ProbeRunningAsync(info, probe, ct).ConfigureAwait(false);
        if (_arbiter is null)
            return await probe(false).ConfigureAwait(false);
        if (_currentTerm?.Invoke() is not { Value: > 0 } term)
            return null;
        var hold = await _arbiter.AcquireHoldAsync(new(info.SandboxId, HoldKind.Manual, "bootstrap-readiness", term), ct);
        if (!hold.IsSuccess)
            return null;
        try { return await probe(false).ConfigureAwait(false); }
        finally { await _arbiter.ReleaseHoldAsync(hold.Value.HoldId, CancellationToken.None).ConfigureAwait(false); }
    }

    public TimeSpan ComputeJitteredDelay(int retryIndex, TimeSpan remainingBudget)
    {
        if (_options.PollInitialBackoff <= TimeSpan.Zero || remainingBudget <= TimeSpan.Zero)
            return TimeSpan.Zero;

        int cappedExponent = Math.Min(retryIndex, 20);
        double baseMs = _options.PollInitialBackoff.TotalMilliseconds * Math.Pow(2.0, cappedExponent);
        double clampedMs = Math.Min(baseMs, _options.PollMaxBackoff.TotalMilliseconds);

        if (_options.PollJitterFactor > 0.0)
        {
            double sample = Math.Clamp(_jitterSampleProvider(), 0.0, 1.0);
            double jitterMultiplier = 1.0 + (((sample * 2.0) - 1.0) * _options.PollJitterFactor);
            clampedMs = Math.Max(0.0, clampedMs * jitterMultiplier);
        }

        double boundedMs = Math.Min(clampedMs, remainingBudget.TotalMilliseconds);
        return TimeSpan.FromMilliseconds(boundedMs);
    }

    public static GuestReadiness BuildSimpleUnready(
        SandboxExternalId externalId,
        DateTimeOffset checkedAtUtc,
        string reason) =>
        new(
            ExternalId: externalId,
            Stage: GuestReadinessStage.Unknown,
            LivezOk: false,
            BootstrapAuthenticated: false,
            StateSynchronized: false,
            ExecutionReady: false,
            CheckedAtUtc: checkedAtUtc,
            StageDetails:
            [
                new GuestReadinessCheck(GuestReadinessStage.ProcessAlive, Passed: false, Detail: reason),
                new GuestReadinessCheck(GuestReadinessStage.Authenticated, Passed: false),
                new GuestReadinessCheck(GuestReadinessStage.StateSynchronized, Passed: false),
                new GuestReadinessCheck(GuestReadinessStage.ExecutionReady, Passed: false)
            ],
            BlockingReason: reason);

    private static (GuestReadinessStage ValidatedStage, string? Warning) ValidateStrictProgression(GuestReadiness probed)
    {
        // Strict prerequisite chain: ProcessAlive -> Authenticated -> StateSynchronized -> ExecutionReady.
        // A guest cannot claim a higher stage while any lower-stage prerequisite is false.
        GuestReadinessStage contiguous = GuestReadinessStage.Unknown;
        if (probed.LivezOk)
        {
            contiguous = GuestReadinessStage.ProcessAlive;
            if (probed.BootstrapAuthenticated)
            {
                contiguous = GuestReadinessStage.Authenticated;
                if (probed.StateSynchronized)
                {
                    contiguous = GuestReadinessStage.StateSynchronized;
                    if (probed.ExecutionReady)
                        contiguous = GuestReadinessStage.ExecutionReady;
                }
            }
        }

        GuestReadinessStage effective = (GuestReadinessStage)Math.Min((int)probed.Stage, (int)contiguous);
        if (probed.Stage > contiguous)
        {
            string warning = string.Create(
                CultureInfo.InvariantCulture,
                $"Guest reported stage {probed.Stage} while strict prerequisite chain only satisfies {contiguous}.");
            return (effective, warning);
        }

        return (effective, null);
    }

    private static bool HasMetTargetBooleans(GuestReadiness probed, GuestReadinessStage targetStage) =>
        targetStage switch
        {
            GuestReadinessStage.ProcessAlive => probed.LivezOk,
            GuestReadinessStage.Authenticated => probed.LivezOk && probed.BootstrapAuthenticated,
            GuestReadinessStage.StateSynchronized => probed.LivezOk && probed.BootstrapAuthenticated && probed.StateSynchronized,
            GuestReadinessStage.ExecutionReady => probed.IsPlacementEligible,
            _ => false
        };

    private static void RecordReachedStages(
        Dictionary<GuestReadinessStage, DateTimeOffset> reachedAt,
        Dictionary<GuestReadinessStage, string?> stageDetails,
        GuestReadinessStage validatedStage,
        DateTimeOffset probeAtUtc,
        IReadOnlyList<GuestReadinessCheck>? incomingChecks,
        string? blockingReason)
    {
        if (incomingChecks is not null)
        {
            foreach (GuestReadinessCheck check in incomingChecks)
            {
                if (!string.IsNullOrWhiteSpace(check.Detail))
                    stageDetails[check.Stage] = check.Detail;
            }
        }

        foreach (GuestReadinessStage stage in OrderedReadinessStages)
        {
            if (validatedStage >= stage)
            {
                reachedAt.TryAdd(stage, probeAtUtc);
            }
            else if (!string.IsNullOrWhiteSpace(blockingReason) && stage == validatedStage + 1)
            {
                stageDetails[stage] = blockingReason;
            }
        }
    }

    private static void ResetRegressedStages(
        Dictionary<GuestReadinessStage, DateTimeOffset> reachedAt,
        Dictionary<GuestReadinessStage, string?> stageDetails,
        GuestReadinessStage newStage)
    {
        foreach (GuestReadinessStage stage in OrderedReadinessStages)
        {
            if (stage > newStage)
            {
                reachedAt.Remove(stage);
                stageDetails.Remove(stage);
            }
        }
    }

    private static GuestReadiness BuildDiagnosticReadiness(
        SandboxExternalId externalId,
        GuestReadinessStage stage,
        DateTimeOffset checkedAtUtc,
        Dictionary<GuestReadinessStage, DateTimeOffset> reachedAt,
        Dictionary<GuestReadinessStage, string?> stageDetails,
        string? blockingReason)
    {
        bool livezOk = stage >= GuestReadinessStage.ProcessAlive;
        bool authenticated = stage >= GuestReadinessStage.Authenticated;
        bool synchronized = stage >= GuestReadinessStage.StateSynchronized;
        bool executionReady = stage >= GuestReadinessStage.ExecutionReady;

        IReadOnlyList<GuestReadinessCheck> checks =
        [
            BuildStageCheck(GuestReadinessStage.ProcessAlive, livezOk, reachedAt, stageDetails, !livezOk ? blockingReason : null),
            BuildStageCheck(GuestReadinessStage.Authenticated, authenticated, reachedAt, stageDetails, livezOk && !authenticated ? blockingReason : null),
            BuildStageCheck(GuestReadinessStage.StateSynchronized, synchronized, reachedAt, stageDetails, authenticated && !synchronized ? blockingReason : null),
            BuildStageCheck(GuestReadinessStage.ExecutionReady, executionReady, reachedAt, stageDetails, synchronized && !executionReady ? blockingReason : null)
        ];

        return new GuestReadiness(
            ExternalId: externalId,
            Stage: stage,
            LivezOk: livezOk,
            BootstrapAuthenticated: authenticated,
            StateSynchronized: synchronized,
            ExecutionReady: executionReady,
            CheckedAtUtc: checkedAtUtc,
            StageDetails: checks,
            BlockingReason: blockingReason);
    }

    private static GuestReadinessCheck BuildStageCheck(
        GuestReadinessStage stage,
        bool passed,
        Dictionary<GuestReadinessStage, DateTimeOffset> reachedAt,
        Dictionary<GuestReadinessStage, string?> stageDetails,
        string? fallbackDetail)
    {
        DateTimeOffset? ts = passed && reachedAt.TryGetValue(stage, out DateTimeOffset recorded) ? recorded : null;
        string? detail = stageDetails.TryGetValue(stage, out string? recordedDetail) && !string.IsNullOrWhiteSpace(recordedDetail)
            ? recordedDetail
            : fallbackDetail;

        return new GuestReadinessCheck(stage, passed, ts, detail);
    }
}
