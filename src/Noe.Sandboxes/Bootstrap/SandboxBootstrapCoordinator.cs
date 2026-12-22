using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Sandboxes.Bootstrap;

/// <summary>
/// Coordinates single-use guest bootstrap token issuance &amp; redemption, strict four-stage readiness evaluation
/// (<c>ProcessAlive -&gt; Authenticated -&gt; StateSynchronized -&gt; ExecutionReady</c>), and explicit wake-before-dial
/// including <c>202</c> async relocation and <c>memory_not_restored</c> cold-wake recovery (§10.3–§10.4, F03, S02).
/// </summary>
public sealed class SandboxBootstrapCoordinator : IDisposable
{
    private static readonly TimeSpan CleanupTimeout = TimeSpan.FromSeconds(15);

    private readonly IBootstrapTokenStore _tokenStore;
    private readonly IBootstrapEnvCleaner _envCleaner;
    private readonly ISandboxStateTracker _stateTracker;
    private readonly SandboxBootstrapOptions _options;
    private readonly IMeshSetupKeyRevoker? _meshSetupKeyRevoker;
    private readonly TimeProvider _timeProvider;
    private readonly ILogger<SandboxBootstrapCoordinator> _logger;
    private readonly SemaphoreSlim _cleanupGate = new(1, 1);
    private readonly SandboxReadinessPoller _readinessPoller;
    private readonly SandboxWakeCoordinator _wakeCoordinator;
    private int _disposed;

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
        ArgumentNullException.ThrowIfNull(sandboxProvider);
        _tokenStore = tokenStore ?? throw new ArgumentNullException(nameof(tokenStore));
        _envCleaner = envCleaner ?? throw new ArgumentNullException(nameof(envCleaner));
        _stateTracker = stateTracker ?? throw new ArgumentNullException(nameof(stateTracker));
        _options = options ?? new SandboxBootstrapOptions();

        NoeResult<SandboxBootstrapOptions> validation = _options.Validate();
        if (!validation.IsSuccess)
            throw new ArgumentException(validation.Error.Message, nameof(options));

        _meshSetupKeyRevoker = meshSetupKeyRevoker;
        _timeProvider = timeProvider ?? TimeProvider.System;
        _logger = logger ?? NullLogger<SandboxBootstrapCoordinator>.Instance;
        Func<double> effectiveJitter = jitterSampleProvider ?? (() => Random.Shared.NextDouble());

        _readinessPoller = new SandboxReadinessPoller(
            sandboxProvider,
            _stateTracker,
            _options,
            coldWakeResyncHandler,
            arbiter,
            currentTerm,
            _timeProvider,
            effectiveJitter,
            _logger);

        _wakeCoordinator = new SandboxWakeCoordinator(
            sandboxProvider,
            _stateTracker,
            _options,
            coldWakeResyncHandler,
            arbiter,
            currentTerm,
            allowStandaloneStart,
            _readinessPoller,
            _timeProvider,
            _logger);
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) == 0)
            _cleanupGate.Dispose();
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
        var cleanup = await RunCleanupAsync(record.TokenHash, revokeMeshSetupKeyCallback, CancellationToken.None).ConfigureAwait(false);
        if (redemption.Succeeded && record.ExternalId is { } external)
        {
            using var timeout = new CancellationTokenSource(CleanupTimeout, _timeProvider);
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
            await RunCleanupAsync(item.TokenHash, null, ct).ConfigureAwait(false);
        }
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
        _readinessPoller.WaitForReadyAsync(externalId, deadline, targetStage, synchronize: null, ct);

    /// <summary>
    /// Enforces wake-before-dial for sandboxes with <c>auto_wake = false</c> (§10.4, F03 §4.4):
    /// routes explicit execution intent through the lifecycle arbiter before dialing a sleeping guest,
    /// waits with bounded backoff on HTTP <c>202</c> relocation/cold-storage pull, detects <c>memory_not_restored</c>
    /// (marking in-memory PTYs/ephemeral processes lost and triggering cold-wake re-sync), and then verifies four-stage readiness.
    /// </summary>
    public Task<EnsureAwakeResult> EnsureAwakeAndReadyAsync(
        SandboxExternalId externalId,
        TimeSpan? wakeDeadline = null,
        TimeSpan? readinessDeadline = null,
        CancellationToken ct = default,
        PreWakeTrigger? executionIntent = null) =>
        _wakeCoordinator.EnsureAwakeAndReadyAsync(externalId, wakeDeadline, readinessDeadline, ct, executionIntent);

    internal static bool HasMemoryNotRestoredMetadata(SandboxInfo info) =>
        SandboxWakeCoordinator.HasMemoryNotRestoredMetadata(info);

    private async Task<(bool MeshAttempted, Exception? MeshError, bool EnvAttempted, Exception? EnvError)>
        RunCleanupAsync(Sha256Digest hash, Func<string, CancellationToken, Task>? revoke, CancellationToken ct)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        await _cleanupGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            using var readTimeout = new CancellationTokenSource(CleanupTimeout, _timeProvider);
            var item = (await _tokenStore.PendingAsync(hash, readTimeout.Token).ConfigureAwait(false)).SingleOrDefault();
            if (item is null)
                return default;

            // Each obligation has an independent budget, including durable confirmation.
            async Task<Exception?> Attempt(BootstrapCleanupAction action, Func<CancellationToken, Task> perform)
            {
                using var timeout = new CancellationTokenSource(CleanupTimeout, _timeProvider);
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
