using System.Globalization;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;
using Noe.Sandboxes.Agent37;
using Noe.Sandboxes.Lifecycle;

namespace Noe.Sandboxes.Bootstrap;

/// <summary>
/// Coordinates single-use guest bootstrap token issuance &amp; redemption, strict four-stage readiness evaluation
/// (<c>ProcessAlive -&gt; Authenticated -&gt; StateSynchronized -&gt; ExecutionReady</c>), and explicit wake-before-dial
/// including <c>202</c> async relocation and <c>memory_not_restored</c> cold-wake recovery (§10.3–§10.4, F03, S02).
/// </summary>
public sealed class SandboxBootstrapCoordinator
{
    private readonly ISandboxProvider _sandboxProvider;
    private readonly ISandboxLifecycleArbiter? _arbiter;
    private readonly Func<AuthorityTerm>? _currentTerm;
    private readonly bool _allowStandaloneStart;
    private readonly IBootstrapTokenStore _tokenStore;
    private readonly SemaphoreSlim _cleanupGate = new(1, 1);
    private static readonly TimeSpan CleanupTimeout = TimeSpan.FromSeconds(15);
    private static readonly GuestReadinessStage[] OrderedReadinessStages =
    [
        GuestReadinessStage.ProcessAlive,
        GuestReadinessStage.Authenticated,
        GuestReadinessStage.StateSynchronized,
        GuestReadinessStage.ExecutionReady
    ];
    private readonly IBootstrapEnvCleaner _envCleaner;
    private readonly ISandboxStateTracker _stateTracker;
    private readonly SandboxBootstrapOptions _options;
    private readonly IMeshSetupKeyRevoker? _meshSetupKeyRevoker;
    private readonly IColdWakeResyncHandler? _coldWakeResyncHandler;
    private readonly TimeProvider _timeProvider;
    private readonly Func<double> _jitterSampleProvider;
    private readonly ILogger<SandboxBootstrapCoordinator> _logger;

    public SandboxBootstrapCoordinator(
        ISandboxProvider sandboxProvider,
        IBootstrapTokenStore tokenStore,
        IBootstrapEnvCleaner envCleaner,
        ISandboxStateTracker stateTracker,
        SandboxBootstrapOptions? options = null,
        IMeshSetupKeyRevoker? meshSetupKeyRevoker = null,
        IColdWakeResyncHandler? coldWakeResyncHandler = null,
        TimeProvider? timeProvider = null,
        ILogger<SandboxBootstrapCoordinator>? logger = null,
        Func<double>? jitterSampleProvider = null,
        ISandboxLifecycleArbiter? arbiter = null,
        Func<AuthorityTerm>? currentTerm = null,
        bool allowStandaloneStart = false)
    {
        _arbiter = arbiter;
        _currentTerm = currentTerm;
        _allowStandaloneStart = allowStandaloneStart;
        _sandboxProvider = sandboxProvider ?? throw new ArgumentNullException(nameof(sandboxProvider));
        _tokenStore = tokenStore ?? throw new ArgumentNullException(nameof(tokenStore));
        _envCleaner = envCleaner ?? throw new ArgumentNullException(nameof(envCleaner));
        _stateTracker = stateTracker ?? throw new ArgumentNullException(nameof(stateTracker));
        _options = options ?? new SandboxBootstrapOptions();

        NoeResult<SandboxBootstrapOptions> validation = _options.Validate();
        if (!validation.IsSuccess)
            throw new ArgumentException(validation.Error.Message, nameof(options));

        _meshSetupKeyRevoker = meshSetupKeyRevoker;
        _coldWakeResyncHandler = coldWakeResyncHandler;
        _timeProvider = timeProvider ?? TimeProvider.System;
        _logger = logger ?? NullLogger<SandboxBootstrapCoordinator>.Instance;
        _jitterSampleProvider = jitterSampleProvider ?? (() => Random.Shared.NextDouble());
    }

    /// <summary>
    /// Mints a CSPRNG 32-byte single-use <c>NOE_BOOTSTRAP_TOKEN</c>, persists ONLY its SHA-256 hash
    /// bound to <c>(SandboxId, PeerId, Generation)</c>, and never logs the raw token.
    /// </summary>
    public async Task<BootstrapTokenIssuance> IssueBootstrapTokenAsync(
        BootstrapTokenRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        if (string.IsNullOrEmpty(request.SandboxId.Value))
            throw new ArgumentException("SandboxId is required.", nameof(request));
        if (string.IsNullOrEmpty(request.PeerId.Value))
            throw new ArgumentException("PeerId is required.", nameof(request));

        TimeSpan ttl = request.TimeToLive ?? _options.BootstrapTokenTtl;
        if (ttl <= TimeSpan.Zero || ttl > TimeSpan.FromHours(1))
            throw new ArgumentOutOfRangeException(nameof(request), ttl, "Bootstrap token TTL must be positive and at most 1 hour.");

        DateTimeOffset issuedAtUtc = _timeProvider.GetUtcNow();
        DateTimeOffset expiresAtUtc = issuedAtUtc + ttl;

        string rawToken = BootstrapCrypto.GenerateBootstrapToken();
        Sha256Digest tokenHash = BootstrapCrypto.ComputeSha256Digest(rawToken);

        var record = new BootstrapTokenRecord(
            SandboxId: request.SandboxId,
            ExternalId: request.ExternalId,
            PeerId: request.PeerId,
            Generation: request.Generation,
            TokenHash: tokenHash,
            IssuedAtUtc: issuedAtUtc,
            ExpiresAtUtc: expiresAtUtc,
            MeshSetupKeyId: request.MeshSetupKeyId,
            IsRedeemed: false,
            RedeemedAtUtc: null);

        await _tokenStore.StoreAsync(record, ct).ConfigureAwait(false);

        _logger.LogInformation(
            "Issued single-use bootstrap token for sandbox {SandboxId} (peer {PeerId}, generation {Generation}, expires {ExpiresAtUtc:O}).",
            request.SandboxId.Value,
            request.PeerId.Value,
            request.Generation.Value,
            expiresAtUtc);

        return new BootstrapTokenIssuance(
            SandboxId: request.SandboxId,
            ExternalId: request.ExternalId,
            PeerId: request.PeerId,
            Generation: request.Generation,
            TokenHash: tokenHash,
            RawToken: rawToken,
            IssuedAtUtc: issuedAtUtc,
            ExpiresAtUtc: expiresAtUtc,
            MeshSetupKeyId: request.MeshSetupKeyId);
    }

    /// <summary>
    /// Verifies a presented bootstrap token in constant time, atomically invalidates it server-side,
    /// revokes any bound NetBird one-off setup key via callback/revoker, and ALWAYS calls
    /// <see cref="IBootstrapEnvCleaner.UnsetBootstrapTokenAsync"/> (<c>PATCH {"env":{"NOE_BOOTSTRAP_TOKEN":null}}</c>)
    /// even if NetBird setup-key revocation throws. Never logs the raw token or setup key.
    /// </summary>
    public async Task<BootstrapCompletionResult> CompleteBootstrapAsync(
        SandboxId sandboxId,
        string token,
        SandboxExternalId? externalIdOverride = null,
        PeerId? expectedPeerId = null,
        JournalGeneration? expectedGeneration = null,
        Func<string, CancellationToken, Task>? revokeMeshSetupKeyCallback = null,
        CancellationToken ct = default)
    {
        DateTimeOffset nowUtc = _timeProvider.GetUtcNow();

        if (string.IsNullOrEmpty(sandboxId.Value) || string.IsNullOrWhiteSpace(token))
        {
            _logger.LogWarning("Rejected bootstrap completion for sandbox {SandboxId}: missing identifier or token.", sandboxId.Value);
            return new BootstrapCompletionResult(
                Succeeded: false,
                Status: BootstrapRedemptionStatus.InvalidToken,
                SandboxId: sandboxId,
                ExternalId: externalIdOverride,
                PeerId: expectedPeerId,
                Generation: expectedGeneration,
                EnvUnsetAttempted: false,
                EnvUnsetSucceeded: false,
                EnvUnsetError: null,
                MeshSetupKeyRevokeAttempted: false,
                MeshSetupKeyRevoked: false,
                MeshSetupKeyRevokeError: null,
                CompletedAtUtc: nowUtc,
                DiagnosticMessage: "SandboxId and non-empty bootstrap token are required.");
        }

        byte[] presentedSha256 = BootstrapCrypto.ComputeSha256Bytes(token);
        BootstrapRedemptionResult redemption = await _tokenStore
            .TryRedeemAsync(sandboxId, presentedSha256, nowUtc, expectedPeerId, expectedGeneration, ct, externalIdOverride)
            .ConfigureAwait(false);

        if (redemption.Record is not { } record ||
            redemption.Status is not (BootstrapRedemptionStatus.Succeeded or BootstrapRedemptionStatus.AlreadyRedeemed))
        {
            _logger.LogWarning("Rejected bootstrap redemption for sandbox {SandboxId} with status {Status}.",
                sandboxId.Value, redemption.Status);
            return new(false, redemption.Status, sandboxId, redemption.Record?.ExternalId, expectedPeerId,
                expectedGeneration, false, false, null, false, false, null, nowUtc, redemption.FailureReason);
        }

        // A valid replay may resume unfinished obligations but never authenticates again.
        var cleanup = await RunCleanupAsync(record.TokenHash, revokeMeshSetupKeyCallback).ConfigureAwait(false);
        if (redemption.Succeeded && record.ExternalId is { } external)
        {
            using var timeout = new CancellationTokenSource(CleanupTimeout);
            await _stateTracker.MarkReadinessStageAsync(external, GuestReadinessStage.Authenticated, nowUtc,
                timeout.Token).ConfigureAwait(false);
        }

        return new(redemption.Succeeded, redemption.Status, sandboxId, record.ExternalId, record.PeerId, record.Generation,
            cleanup.EnvAttempted, cleanup.EnvAttempted && cleanup.EnvError is null, cleanup.EnvError,
            cleanup.MeshAttempted, cleanup.MeshAttempted && cleanup.MeshError is null, cleanup.MeshError, nowUtc,
            BuildCleanupDiagnostic(cleanup.MeshError, cleanup.EnvError) ?? redemption.FailureReason);
    }

    public async Task RetryPendingCleanupsAsync(CancellationToken ct = default)
    {
        foreach (var item in await _tokenStore.PendingAsync(null, ct).ConfigureAwait(false))
        {
            ct.ThrowIfCancellationRequested();
            await RunCleanupAsync(item.TokenHash, null).ConfigureAwait(false);
        }
    }

    private async Task<(bool MeshAttempted, Exception? MeshError, bool EnvAttempted, Exception? EnvError)>
        RunCleanupAsync(Sha256Digest hash, Func<string, CancellationToken, Task>? revoke)
    {
        await _cleanupGate.WaitAsync(CancellationToken.None).ConfigureAwait(false);
        try
        {
            using var readTimeout = new CancellationTokenSource(CleanupTimeout);
            var item = (await _tokenStore.PendingAsync(hash, readTimeout.Token).ConfigureAwait(false)).SingleOrDefault();
            if (item is null)
                return default;

            // Each obligation has an independent budget, including durable confirmation.
            async Task<Exception?> Attempt(BootstrapCleanupAction action, Func<CancellationToken, Task> perform)
            {
                using var timeout = new CancellationTokenSource(CleanupTimeout);
                try
                {
                    await perform(timeout.Token).WaitAsync(timeout.Token).ConfigureAwait(false);
                    await _tokenStore.ConfirmAsync(hash, action, timeout.Token).ConfigureAwait(false);
                    return null;
                }
                catch (Exception ex)
                {
                    _logger.LogWarning("Bootstrap cleanup {Action} remains pending for {SandboxId} ({ErrorType}).",
                        action, item.SandboxId, ex.GetType().Name);
                    return ex;
                }
            }

            if (revoke is null && _meshSetupKeyRevoker is not null)
                revoke = _meshSetupKeyRevoker.RevokeSetupKeyAsync;
            bool meshAttempted = item.SetupKeyId is not null && revoke is not null;
            bool envAttempted = item.ExternalId is not null;

            Exception? meshError = null;
            Exception? envError = null;
            if (meshAttempted && envAttempted)
            {
                Task<Exception?> meshTask = Attempt(
                    BootstrapCleanupAction.SetupKeyRevocation,
                    token => revoke!(item.SetupKeyId!, token));
                Task<Exception?> envTask = Attempt(
                    BootstrapCleanupAction.EnvCleanup,
                    token => _envCleaner.UnsetBootstrapTokenAsync(item.ExternalId!.Value, token));
                await Task.WhenAll(meshTask, envTask).ConfigureAwait(false);
                meshError = await meshTask.ConfigureAwait(false);
                envError = await envTask.ConfigureAwait(false);
            }
            else if (meshAttempted)
            {
                meshError = await Attempt(
                    BootstrapCleanupAction.SetupKeyRevocation,
                    token => revoke!(item.SetupKeyId!, token)).ConfigureAwait(false);
            }
            else if (envAttempted)
            {
                envError = await Attempt(
                    BootstrapCleanupAction.EnvCleanup,
                    token => _envCleaner.UnsetBootstrapTokenAsync(item.ExternalId!.Value, token)).ConfigureAwait(false);
            }

            return (meshAttempted, meshError, envAttempted, envError);
        }
        finally { _cleanupGate.Release(); }
    }

    /// <summary>
    /// Evaluates strict four-stage guest readiness (<c>ProcessAlive -&gt; Authenticated -&gt; StateSynchronized -&gt; ExecutionReady</c>)
    /// with a bounded deadline and jittered exponential backoff using <see cref="TimeProvider"/>.
    /// Returns a rich <see cref="GuestReadiness"/> diagnostic on timeout or failure.
    /// </summary>
    public Task<GuestReadiness> WaitForReadyAsync(
        SandboxExternalId externalId,
        TimeSpan? deadline = null,
        GuestReadinessStage targetStage = GuestReadinessStage.ExecutionReady,
        CancellationToken ct = default) =>
        WaitForReadyCoreAsync(externalId, deadline, targetStage, null, ct);

    private async Task<GuestReadiness> WaitForReadyCoreAsync(SandboxExternalId externalId,
        TimeSpan? deadline, GuestReadinessStage targetStage, Func<bool, Task>? synchronize, CancellationToken ct)
    {
        if (string.IsNullOrEmpty(externalId.Value))
            throw new ArgumentException("ExternalId is required.", nameof(externalId));

        TimeSpan effectiveDeadline = deadline ?? _options.DefaultReadinessDeadline;
        if (effectiveDeadline <= TimeSpan.Zero)
            throw new ArgumentOutOfRangeException(nameof(deadline), effectiveDeadline, "Readiness deadline must be positive.");

        if (targetStage == GuestReadinessStage.Unknown)
            throw new ArgumentOutOfRangeException(nameof(targetStage), targetStage, "Target readiness stage must be at least ProcessAlive.");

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

    private async Task<GuestReadiness?> ProbeWithAdmissionAsync(SandboxInfo info,
        Func<bool, Task<GuestReadiness>> probe, CancellationToken ct)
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

    /// <summary>
    /// Enforces wake-before-dial for sandboxes with <c>auto_wake = false</c> (§10.4, F03 §4.4):
    /// routes explicit execution intent through the lifecycle arbiter before dialing a sleeping guest,
    /// waits with bounded backoff on HTTP <c>202</c> relocation/cold-storage pull, detects <c>memory_not_restored</c>
    /// (marking in-memory PTYs/ephemeral processes lost and triggering cold-wake re-sync), and then verifies four-stage readiness.
    /// </summary>
    public async Task<EnsureAwakeResult> EnsureAwakeAndReadyAsync(
        SandboxExternalId externalId,
        TimeSpan? wakeDeadline = null,
        TimeSpan? readinessDeadline = null,
        CancellationToken ct = default,
        PreWakeTrigger? executionIntent = null)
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
                GuestReadiness missingReadiness = BuildSimpleUnready(externalId, now, $"Sandbox '{externalId.Value}' was not found on provider.");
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
            GuestReadiness terminalReadiness = BuildSimpleUnready(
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
                BuildSimpleUnready(externalId, _timeProvider.GetUtcNow(), reason), reason);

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

                GuestReadiness unready = BuildSimpleUnready(externalId, now, reason);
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
                false, currentState, wakeOutcome, BuildSimpleUnready(externalId, _timeProvider.GetUtcNow(), reason), reason);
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
        GuestReadiness readiness = await WaitForReadyCoreAsync(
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
                    : ComputeJitteredDelay(attempt - 1, remaining);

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

            TimeSpan delay = ComputeJitteredDelay(attempt - 1, remaining);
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

    private TimeSpan ComputeJitteredDelay(int retryIndex, TimeSpan remainingBudget)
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

    private static GuestReadiness BuildSimpleUnready(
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

    internal static bool HasMemoryNotRestoredMetadata(SandboxInfo info) =>
        string.Equals(
            GetMetadataValue(info, Agent37MetadataKeys.StatusReasonCode),
            "memory_not_restored",
            StringComparison.OrdinalIgnoreCase);

    private static string? GetMetadataValue(SandboxInfo info, string key) =>
        info.Metadata is not null && info.Metadata.TryGetValue(key, out string? value)
            ? value
            : null;

    private static string? BuildCleanupDiagnostic(Exception? meshRevokeError, Exception? envUnsetError)
    {
        if (meshRevokeError is null && envUnsetError is null)
            return null;

        if (meshRevokeError is not null && envUnsetError is not null)
        {
            return $"Post-redemption cleanup encountered errors: mesh setup-key revoke failed ({meshRevokeError.Message}); PATCH env unset failed ({envUnsetError.Message}).";
        }

        if (meshRevokeError is not null)
            return $"NetBird setup-key revoke failed ({meshRevokeError.Message}); NOE_BOOTSTRAP_TOKEN was unset via PATCH.";

        return $"PATCH NOE_BOOTSTRAP_TOKEN unset failed ({envUnsetError!.Message}); bootstrap token remains invalidated server-side.";
    }
}
