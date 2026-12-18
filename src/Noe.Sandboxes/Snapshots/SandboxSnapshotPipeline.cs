using System.Globalization;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Sandboxes.Snapshots;

/// <summary>
/// Golden image snapshot pipeline implementing content-addressed reuse, credential-free builder mode,
/// mandatory <see cref="SnapshotMode.Filesystem"/> capture, F04 12 GB / 15 GB size gating,
/// two-child hygiene verification, and dependency-safe orphan base reaping (§10.7–§10.8, Astra H11, S05).
/// </summary>
public sealed class SandboxSnapshotPipeline : ISandboxSnapshotPipeline
{
    private readonly ISandboxProvider _provider;
    private readonly IBaseSnapshotStore _store;
    private readonly SnapshotHygieneVerifier _hygieneVerifier;
    private readonly SnapshotPipelineOptions _options;
    private readonly TimeProvider _timeProvider;
    private readonly ISnapshotWarningSink? _warningSink;
    private readonly ISnapshotArtifactCleaner? _artifactCleaner;
    private readonly IEphemeralSandboxRegistry _ephemeralRegistry;
    private readonly IBuilderDeletionReceiptIssuer _receiptIssuer;
    private readonly ILogger<SandboxSnapshotPipeline>? _logger;

    public SandboxSnapshotPipeline(
        ISandboxProvider provider,
        IBaseSnapshotStore? store = null,
        SnapshotHygieneVerifier? hygieneVerifier = null,
        SnapshotPipelineOptions? options = null,
        TimeProvider? timeProvider = null,
        ISnapshotWarningSink? warningSink = null,
        ISnapshotArtifactCleaner? artifactCleaner = null,
        IBuilderDeletionReceiptIssuer? receiptIssuer = null,
        ILogger<SandboxSnapshotPipeline>? logger = null,
        IEphemeralSandboxRegistry? ephemeralRegistry = null)
    {
        _provider = provider ?? throw new ArgumentNullException(nameof(provider));
        _options = options ?? new SnapshotPipelineOptions();
        NoeResult<SnapshotPipelineOptions> optionsValidation = _options.Validate();
        if (!optionsValidation.IsSuccess)
            throw new ArgumentException(optionsValidation.Error.Message, nameof(options));

        _store = store ?? new InMemoryBaseSnapshotStore();
        _timeProvider = timeProvider ?? TimeProvider.System;
        _warningSink = warningSink;
        _artifactCleaner = artifactCleaner;
        _ephemeralRegistry = ephemeralRegistry ?? new InMemoryEphemeralSandboxRegistry();
        _receiptIssuer = receiptIssuer ?? new EphemeralDeletionReceiptVerifier(_ephemeralRegistry, _timeProvider);
        _logger = logger;

        _hygieneVerifier = hygieneVerifier ?? new SnapshotHygieneVerifier(
            _provider,
            new DefaultProviderHygieneProbeRunner(_provider),
            _options.Hygiene,
            _receiptIssuer,
            _timeProvider,
            logger: null,
            ephemeralRegistry: _ephemeralRegistry);
    }

    /// <inheritdoc />
    public async ValueTask<SnapshotOutcome?> FindByStampAsync(Sha256Digest stampDigest, CancellationToken ct)
    {
        if (string.IsNullOrEmpty(stampDigest.Value))
            return null;

        BaseSnapshotRecord? active = await _store.FindActiveByStampAsync(stampDigest, ct).ConfigureAwait(false);
        return active is { IsReusableActive: true } ? active.Outcome : null;
    }

    /// <summary>
    /// Finds a verified active golden snapshot matching both <paramref name="poolName"/> and <paramref name="stampDigest"/> (R-REVPN M16, H6).
    /// </summary>
    public async ValueTask<SnapshotOutcome?> FindByStampAsync(string poolName, Sha256Digest stampDigest, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(poolName) || string.IsNullOrEmpty(stampDigest.Value))
            return null;

        BaseSnapshotRecord? active = await _store.FindActiveByStampAsync(poolName, stampDigest, ct).ConfigureAwait(false);
        return active is { IsReusableActive: true } ? active.Outcome : null;
    }

    /// <inheritdoc />
    public ValueTask<NoeResult<SnapshotOutcome>> BuildGoldenSnapshotAsync(
        SnapshotBuildRequest request,
        CancellationToken ct) =>
        BuildGoldenSnapshotAsync(request, buildOptions: null, ct);

    /// <summary>
    /// Builds (or reuses via content-addressed stamp) a credential-free golden base snapshot with optional
    /// per-build options such as builder shape, base template ref, non-secret builder environment, or warmup callback.
    /// </summary>
    public async ValueTask<NoeResult<SnapshotOutcome>> BuildGoldenSnapshotAsync(
        SnapshotBuildRequest request,
        SnapshotBuildOptions? buildOptions,
        CancellationToken ct)
    {
        if (request is null)
            return NoeResult<SnapshotOutcome>.Failure(NoeErrorCode.ValidationFailed, "SnapshotBuildRequest is required.");

        // 1. Fail closed immediately on invalid stamp, SnapshotMode.Full, or forbidden credentials/env vars
        NoeResult<bool> requestValidation = BuilderCredentialGuard.ValidateBuildRequest(
            request,
            buildOptions?.BuilderEnvironment);
        if (!requestValidation.IsSuccess)
            return NoeResult<SnapshotOutcome>.Failure(requestValidation.Error);

        if (!_provider.Capabilities.HasFlag(SandboxProviderCapabilities.SnapshotFilesystem))
        {
            return NoeResult<SnapshotOutcome>.Failure(
                NoeErrorCode.CapabilityNotSupported,
                $"Sandbox provider '{_provider.Name}' does not support SnapshotMode.Filesystem.");
        }

        Sha256Digest stampDigest = request.Stamp.ComputeDigest();

        // 2. Content-addressed reuse: return verified active snapshot for this pool without rebuilding (R-REVPN H6, M16)
        if (buildOptions?.ForceRebuild != true)
        {
            BaseSnapshotRecord? existingActive = await _store
                .FindActiveByStampAsync(request.PoolName, stampDigest, ct)
                .ConfigureAwait(false);
            if (existingActive is { IsReusableActive: true })
            {
                return NoeResult<SnapshotOutcome>.Success(existingActive.Outcome);
            }
        }

        SandboxShape builderShape = buildOptions?.BuilderShape ?? _options.BuilderShape;
        NoeResult<SandboxShape> shapeValidation = builderShape.Validate();
        if (!shapeValidation.IsSuccess)
            return NoeResult<SnapshotOutcome>.Failure(shapeValidation.Error);

        string? baseTemplateRef = buildOptions?.BaseTemplateRef ?? _options.DefaultBuilderTemplateRef;
        NoeResult<IReadOnlyDictionary<string, string>> metadataResult =
            BuilderCredentialGuard.BuildSanitizedBuilderMetadata(
                request,
                stampDigest,
                _options.DefaultBuilderEnvironment,
                buildOptions?.BuilderEnvironment,
                baseTemplateRef);
        if (!metadataResult.IsSuccess)
            return NoeResult<SnapshotOutcome>.Failure(metadataResult.Error);

        // 3. Provision temporary credential-free builder sandbox & always tear it down in finally
        SandboxId builderSandboxId = SandboxId.New();
        SandboxExternalId? builderExternalId = null;
        SnapshotOutcome rawSnapshot;

        try
        {
            var builderCreateRequest = new SandboxCreateRequest(
                SandboxId: builderSandboxId,
                PoolName: request.PoolName,
                RuntimeType: request.Stamp.RuntimeType,
                Region: request.Stamp.Region,
                Shape: builderShape,
                DiskGb: request.Stamp.DiskGb,
                FromSnapshotId: null,
                AutoSleep: SandboxDefaults.NativeAutoSleep,
                IdleTimeoutSeconds: SandboxDefaults.NativeIdleTimeoutSeconds,
                AutoWake: false,
                AutoDeleteSeconds: null,
                GuestPort: SandboxDefaults.DefaultGuestPort,
                BootstrapEnrollmentToken: null,
                Metadata: metadataResult.Value);

            string idempotencyKey = $"sbx-builder-{builderSandboxId.Value}";
            SandboxCreateOutcome created = await _provider
                .CreateAsync(builderCreateRequest, idempotencyKey, ct)
                .ConfigureAwait(false);
            builderExternalId = created.Sandbox.ExternalId;

            JournalGeneration builderGeneration = created.Sandbox.Generation.Value > 0
                ? created.Sandbox.Generation
                : new JournalGeneration(1);
            await _ephemeralRegistry.RegisterAsync(
                new EphemeralSandboxRecord(
                    LocalId: created.Sandbox.SandboxId,
                    ExternalId: created.Sandbox.ExternalId,
                    Generation: builderGeneration,
                    Purpose: EphemeralSandboxPurposes.GoldenSnapshotBuilder,
                    ZeroHostedWork: true,
                    CreatedAtUtc: _timeProvider.GetUtcNow()),
                CancellationToken.None).ConfigureAwait(false);

            if (buildOptions?.WarmupAction is not null)
                await buildOptions.WarmupAction(created.Sandbox, ct).ConfigureAwait(false);

            if (_options.SyncFilesystemBeforeSnapshot &&
                _provider.Capabilities.HasFlag(SandboxProviderCapabilities.FixedRecoveryExec))
            {
                ExecOutcome syncOutcome = await _provider
                    .RunFixedRecoveryAsync(created.Sandbox.ExternalId, FixedRecoveryAction.SyncFilesystem, ct)
                    .ConfigureAwait(false);

                if (!syncOutcome.Succeeded)
                {
                    return NoeResult<SnapshotOutcome>.Failure(
                        NoeErrorCode.Conflict,
                        $"Builder filesystem sync failed on '{created.Sandbox.ExternalId.Value}' (exit={syncOutcome.ExitCode}): {syncOutcome.StandardError}");
                }
            }

            // 4. Mandatory SnapshotMode.Filesystem capture
            rawSnapshot = await _provider
                .SnapshotAsync(created.Sandbox.ExternalId, SnapshotMode.Filesystem, ct)
                .ConfigureAwait(false);
        }
        finally
        {
            if (builderExternalId is { } extId)
                await CleanupBuilderBestEffortAsync(builderSandboxId, extId).ConfigureAwait(false);
        }

        if (string.IsNullOrWhiteSpace(rawSnapshot.SnapshotId.Value))
        {
            return NoeResult<SnapshotOutcome>.Failure(
                NoeErrorCode.ValidationFailed,
                "Provider returned a snapshot without a valid SnapshotId.");
        }

        if (rawSnapshot.Mode != SnapshotMode.Filesystem)
        {
            return NoeResult<SnapshotOutcome>.Failure(
                NoeErrorCode.PolicyDenied,
                $"Provider returned snapshot '{rawSnapshot.SnapshotId.Value}' with mode '{rawSnapshot.Mode}' instead of mandatory SnapshotMode.Filesystem.");
        }

        DateTimeOffset nowUtc = _timeProvider.GetUtcNow();
        SnapshotOutcome candidateOutcome = rawSnapshot with
        {
            Mode = SnapshotMode.Filesystem,
            RuntimeType = request.Stamp.RuntimeType,
            Region = request.Stamp.Region,
            DiskGb = request.Stamp.DiskGb,
            StampDigest = stampDigest,
            CredentialFreeVerified = false
        };

        // 5. Size budget gate (F04: 12 GB warning, 15 GB decimal hard cap) — fail closed on missing/zero/negative size_bytes (RMERGE-H14)
        if (candidateOutcome.StoredBytes <= 0)
        {
            return NoeResult<SnapshotOutcome>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Provider reported non-positive snapshot size ({candidateOutcome.StoredBytes} bytes) for '{candidateOutcome.SnapshotId.Value}'; positive verified size_bytes is required before size-cap evaluation and promotion.");
        }

        SnapshotSizeBudgetEvaluation sizeEval = SnapshotSizeBudgetEvaluator.Evaluate(
            candidateOutcome.StoredBytes,
            _options.SizeWarningThresholdBytes,
            _options.SizeHardCapBytes);

        var warnings = new List<string>();
        if (!sizeEval.IsAllowed)
        {
            var rejectedRecord = new BaseSnapshotRecord(
                Outcome: candidateOutcome,
                PoolName: request.PoolName,
                Stamp: request.Stamp,
                State: BaseSnapshotState.Quarantined,
                HygienePassed: false,
                UpdatedAtUtc: nowUtc,
                RetiredAtUtc: nowUtc,
                Warnings: [sizeEval.Message!],
                AuthorityTerm: _options.AuthorityTerm);
            await _store.SaveAsync(rejectedRecord, ct).ConfigureAwait(false);

            return NoeResult<SnapshotOutcome>.Failure(
                NoeErrorCode.PolicyDenied,
                sizeEval.Message!);
        }

        if (sizeEval.HasWarning && sizeEval.Message is not null)
        {
            warnings.Add(sizeEval.Message);
            _logger?.LogWarning(
                "Golden snapshot {SnapshotId} for pool {PoolName} exceeded warning threshold: {Message}",
                candidateOutcome.SnapshotId.Value,
                request.PoolName,
                sizeEval.Message);

            if (_warningSink is not null)
            {
                await _warningSink.OnSizeBudgetWarningAsync(
                    new SnapshotBudgetWarning(
                        candidateOutcome.SnapshotId,
                        request.PoolName,
                        candidateOutcome.StoredBytes,
                        sizeEval.WarningThresholdBytes,
                        sizeEval.HardCapBytes,
                        sizeEval.Message,
                        nowUtc),
                    ct).ConfigureAwait(false);
            }
        }

        // Save candidate in Building state prior to hygiene verification
        var buildingRecord = new BaseSnapshotRecord(
            Outcome: candidateOutcome,
            PoolName: request.PoolName,
            Stamp: request.Stamp,
            State: BaseSnapshotState.Building,
            HygienePassed: false,
            UpdatedAtUtc: nowUtc,
            Warnings: warnings.Count > 0 ? warnings : null,
            AuthorityTerm: _options.AuthorityTerm);
        await _store.SaveAsync(buildingRecord, ct).ConfigureAwait(false);

        // 6. Two-child hygiene verification gate before promotion (RG2 / Astra H11 / R-REVPN H6)
        if (!request.VerifyTwoChildHygiene)
        {
            // R-REVPN H6: When hygiene verification is skipped, NEVER lie and set CredentialFreeVerified = true
            // and NEVER promote the unverified candidate to Active for production reuse. Retain it in Building
            // state with CredentialFreeVerified = false so existing verified active snapshots are not superseded.
            return NoeResult<SnapshotOutcome>.Success(candidateOutcome);
        }

        SnapshotHygieneReport hygieneReport = await _hygieneVerifier
            .VerifyAsync(candidateOutcome, request.PoolName, ct)
            .ConfigureAwait(false);

        DateTimeOffset verifiedAtUtc = _timeProvider.GetUtcNow();
        if (!hygieneReport.Passed)
        {
            await _store.UpdateStateAsync(
                candidateOutcome.SnapshotId,
                BaseSnapshotState.FailedHygiene,
                verifiedAtUtc,
                retiredAtUtc: verifiedAtUtc,
                hygieneReport: hygieneReport,
                ct: ct).ConfigureAwait(false);

            string failureSummary = hygieneReport.Failures is { Count: > 0 }
                ? string.Join("; ", hygieneReport.Failures)
                : "Two-child hygiene verification failed.";

            return NoeResult<SnapshotOutcome>.Failure(
                NoeErrorCode.PolicyDenied,
                $"Candidate golden snapshot '{candidateOutcome.SnapshotId.Value}' failed two-child hygiene verification and was quarantined: {failureSummary}");
        }

        // 7. Promote verified candidate to Active ONLY after a passing two-child hygiene report is produced
        DateTimeOffset promotedAtUtc = _timeProvider.GetUtcNow();
        SnapshotOutcome promotedOutcome = candidateOutcome with { CredentialFreeVerified = true };
        var promotedRecord = buildingRecord with
        {
            Outcome = promotedOutcome,
            State = BaseSnapshotState.Active,
            HygienePassed = true,
            UpdatedAtUtc = promotedAtUtc,
            RetiredAtUtc = null,
            LastHygieneReport = hygieneReport
        };

        await _store.PromoteActiveAsync(promotedRecord, promotedAtUtc, ct).ConfigureAwait(false);
        return NoeResult<SnapshotOutcome>.Success(promotedOutcome);
    }

    /// <inheritdoc />
    public async ValueTask<NoeResult<SnapshotHygieneReport>> VerifyTwoChildHygieneAsync(
        SnapshotId snapshotId,
        CancellationToken ct)
    {
        if (string.IsNullOrEmpty(snapshotId.Value))
            return NoeResult<SnapshotHygieneReport>.Failure(NoeErrorCode.ValidationFailed, "SnapshotId is required.");

        BaseSnapshotRecord? record = await _store.GetByIdAsync(snapshotId, ct).ConfigureAwait(false);
        if (record is null)
            return NoeResult<SnapshotHygieneReport>.Failure(NoeErrorCode.NotFound, $"Snapshot '{snapshotId.Value}' was not found.");

        SnapshotHygieneReport report = await _hygieneVerifier
            .VerifyAsync(record.Outcome, record.PoolName, ct)
            .ConfigureAwait(false);

        DateTimeOffset nowUtc = _timeProvider.GetUtcNow();
        // R-REVPN M17: Conditionally record hygiene fields keyed on the observed expected state so a late
        // async verification never writes back a stale state and resurrects a concurrently superseded snapshot.
        await _store.RecordHygieneVerificationAsync(
            snapshotId,
            expectedState: record.State,
            hygieneReport: report,
            nowUtc: nowUtc,
            ct: ct).ConfigureAwait(false);

        return NoeResult<SnapshotHygieneReport>.Success(report);
    }

    /// <inheritdoc />
    public async ValueTask<IReadOnlyList<SnapshotOutcome>> ListSnapshotsAsync(string? poolName, CancellationToken ct)
    {
        IReadOnlyList<BaseSnapshotRecord> records = await _store
            .ListAsync(poolName, includeReaped: false, ct)
            .ConfigureAwait(false);

        var outcomes = new List<SnapshotOutcome>(records.Count);
        foreach (BaseSnapshotRecord record in records)
        {
            if (record.State is BaseSnapshotState.Active or BaseSnapshotState.Superseded or BaseSnapshotState.Deprecated)
                outcomes.Add(record.Outcome);
        }

        return outcomes;
    }

    /// <summary>
    /// Lists full snapshot records (including quarantined, failed-hygiene, superseded, and optionally reaped entries).
    /// </summary>
    public ValueTask<IReadOnlyList<BaseSnapshotRecord>> ListRecordsAsync(
        string? poolName = null,
        bool includeReaped = false,
        CancellationToken ct = default) =>
        _store.ListAsync(poolName, includeReaped, ct);

    /// <summary>
    /// Retrieves a single tracked <see cref="BaseSnapshotRecord"/> by ID.
    /// </summary>
    public ValueTask<BaseSnapshotRecord?> GetRecordAsync(SnapshotId snapshotId, CancellationToken ct = default) =>
        _store.GetByIdAsync(snapshotId, ct);

    /// <summary>
    /// Marks a snapshot as <see cref="BaseSnapshotState.Deprecated"/> so content-addressed reuse will rebuild
    /// a fresh golden image on the next build request.
    /// </summary>
    public ValueTask MarkDeprecatedAsync(SnapshotId snapshotId, CancellationToken ct = default)
    {
        DateTimeOffset nowUtc = _timeProvider.GetUtcNow();
        return _store.UpdateStateAsync(snapshotId, BaseSnapshotState.Deprecated, nowUtc, retiredAtUtc: nowUtc, ct: ct);
    }

    /// <summary>
    /// Registers an active <c>snapshot_dependencies</c> link (e.g., a live or sleeping sandbox descended from a snapshot).
    /// </summary>
    public ValueTask RegisterDependencyAsync(
        SnapshotId snapshotId,
        SandboxId sandboxId,
        CancellationToken ct = default) =>
        RegisterDependencyAsync(snapshotId, dependentKind: "sandbox", dependentId: sandboxId.Value, ct);

    /// <summary>
    /// Registers an active <c>snapshot_dependencies</c> link for an arbitrary dependent kind and identifier.
    /// </summary>
    public ValueTask RegisterDependencyAsync(
        SnapshotId snapshotId,
        string dependentKind,
        string dependentId,
        CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(dependentKind);
        ArgumentException.ThrowIfNullOrWhiteSpace(dependentId);

        var dependency = new SnapshotDependency(
            SnapshotId: snapshotId,
            DependentKind: dependentKind,
            DependentId: dependentId,
            CreatedAtUtc: _timeProvider.GetUtcNow(),
            ReleasedAtUtc: null,
            AuthorityTerm: _options.AuthorityTerm);

        return _store.AddDependencyAsync(dependency, ct);
    }

    /// <summary>
    /// Releases a sandbox's dependency on its parent base snapshot (e.g., after verified sandbox deletion).
    /// </summary>
    public ValueTask<bool> ReleaseDependencyAsync(
        SnapshotId snapshotId,
        SandboxId sandboxId,
        CancellationToken ct = default) =>
        _store.ReleaseDependencyAsync(snapshotId, "sandbox", sandboxId.Value, _timeProvider.GetUtcNow(), ct);

    /// <summary>
    /// Releases a dependency on a base snapshot.
    /// </summary>
    public ValueTask<bool> ReleaseDependencyAsync(
        SnapshotId snapshotId,
        string dependentKind,
        string dependentId,
        CancellationToken ct = default) =>
        _store.ReleaseDependencyAsync(snapshotId, dependentKind, dependentId, _timeProvider.GetUtcNow(), ct);

    /// <summary>
    /// Identifies superseded (or deprecated) base snapshots older than the retention window
    /// (<see cref="SnapshotRetentionPolicy.KeepLatestPerPool"/> and <see cref="SnapshotRetentionPolicy.GracePeriodDays"/>)
    /// that have zero active <c>snapshot_dependencies</c>, and reaps them to reclaim $0.08/GB-mo storage.
    /// Never reaps the currently active snapshot or any snapshot still referenced by a live/sleeping sandbox.
    /// </summary>
    public async ValueTask<SnapshotReapReport> ReapOrphanedSnapshotsAsync(
        string? poolName = null,
        SnapshotRetentionPolicy? retentionOverride = null,
        CancellationToken ct = default)
    {
        SnapshotRetentionPolicy policy = retentionOverride ?? _options.Retention;
        NoeResult<SnapshotRetentionPolicy> policyValidation = policy.Validate();
        if (!policyValidation.IsSuccess)
            throw new ArgumentException(policyValidation.Error.Message, nameof(retentionOverride));

        DateTimeOffset nowUtc = _timeProvider.GetUtcNow();
        IReadOnlyList<BaseSnapshotRecord> allRecords = await _store
            .ListAsync(poolName, includeReaped: false, ct)
            .ConfigureAwait(false);

        var reaped = new List<ReapedSnapshotEntry>();
        var skipped = new List<SkippedSnapshotEntry>();
        long totalReclaimedBytes = 0L;

        foreach (IGrouping<string, BaseSnapshotRecord> poolGroup in allRecords.GroupBy(r => r.PoolName, StringComparer.Ordinal))
        {
            List<BaseSnapshotRecord> orderedPool = poolGroup
                .OrderByDescending(r => r.Outcome.CreatedAtUtc)
                .ThenByDescending(r => r.Outcome.SnapshotId.Value, StringComparer.Ordinal)
                .ToList();

            // Protect the latest KeepLatestPerPool promoted snapshots (Active, Superseded, Deprecated)
            var protectedLatestIds = new HashSet<SnapshotId>();
            foreach (BaseSnapshotRecord candidate in orderedPool)
            {
                if (candidate.State is BaseSnapshotState.Active or BaseSnapshotState.Superseded or BaseSnapshotState.Deprecated)
                {
                    if (protectedLatestIds.Count < policy.KeepLatestPerPool)
                        protectedLatestIds.Add(candidate.Outcome.SnapshotId);
                }
            }

            foreach (BaseSnapshotRecord record in orderedPool)
            {
                ct.ThrowIfCancellationRequested();
                SnapshotId snapId = record.Outcome.SnapshotId;

                if (record.State == BaseSnapshotState.Active)
                {
                    skipped.Add(new SkippedSnapshotEntry(
                        snapId,
                        record.PoolName,
                        SnapshotReapSkipReason.ActiveSnapshot,
                        "Active base snapshot is never reaped."));
                    continue;
                }

                if (record.State is not (BaseSnapshotState.Superseded or BaseSnapshotState.Deprecated or BaseSnapshotState.ReapPending))
                {
                    skipped.Add(new SkippedSnapshotEntry(
                        snapId,
                        record.PoolName,
                        SnapshotReapSkipReason.NotEligibleState,
                        $"Snapshot is in state '{record.State}', not Superseded/Deprecated/ReapPending."));
                    continue;
                }

                if (protectedLatestIds.Contains(snapId))
                {
                    skipped.Add(new SkippedSnapshotEntry(
                        snapId,
                        record.PoolName,
                        SnapshotReapSkipReason.WithinKeepLatestWindow,
                        string.Create(
                            CultureInfo.InvariantCulture,
                            $"Protected by KeepLatestPerPool={policy.KeepLatestPerPool} retention window.")));
                    continue;
                }

                DateTimeOffset retiredReferenceUtc = record.RetiredAtUtc ?? record.Outcome.CreatedAtUtc;
                TimeSpan ageSinceRetired = nowUtc - retiredReferenceUtc;
                if (ageSinceRetired < policy.GracePeriod)
                {
                    skipped.Add(new SkippedSnapshotEntry(
                        snapId,
                        record.PoolName,
                        SnapshotReapSkipReason.WithinGracePeriod,
                        string.Create(
                            CultureInfo.InvariantCulture,
                            $"Retired {ageSinceRetired.TotalDays:F1} days ago (< GracePeriodDays={policy.GracePeriodDays}).")));
                    continue;
                }

                IReadOnlyList<SnapshotDependency> activeDeps = await _store
                    .GetActiveDependenciesAsync(snapId, ct)
                    .ConfigureAwait(false);
                if (activeDeps.Count > 0)
                {
                    skipped.Add(new SkippedSnapshotEntry(
                        snapId,
                        record.PoolName,
                        SnapshotReapSkipReason.HasActiveDependencies,
                        string.Create(
                            CultureInfo.InvariantCulture,
                            $"Referenced by {activeDeps.Count} active snapshot_dependencies record(s).")));
                    continue;
                }

                // T19-M7: Never mark a snapshot Reaped or claim reclaimed monthly savings unless an
                // artifact cleaner is registered and confirms external deletion (or 404 absence).
                if (_artifactCleaner is null)
                {
                    if (record.State != BaseSnapshotState.ReapPending)
                    {
                        await _store.UpdateStateAsync(
                            snapId,
                            BaseSnapshotState.ReapPending,
                            nowUtc,
                            retiredAtUtc: record.RetiredAtUtc ?? nowUtc,
                            ct: ct).ConfigureAwait(false);
                    }

                    skipped.Add(new SkippedSnapshotEntry(
                        snapId,
                        record.PoolName,
                        SnapshotReapSkipReason.CleanerNotConfigured,
                        "No ISnapshotArtifactCleaner is registered; snapshot kept in ReapPending with $0 claimed savings until external deletion is confirmed."));
                    continue;
                }

                try
                {
                    if (_artifactCleaner is IConfirmedSnapshotArtifactCleaner confirmedCleaner)
                    {
                        SnapshotArtifactDeletionStatus deletionStatus = await confirmedCleaner
                            .TryDeleteSnapshotArtifactAsync(record.Outcome, ct)
                            .ConfigureAwait(false);

                        if (deletionStatus is not (SnapshotArtifactDeletionStatus.Deleted or SnapshotArtifactDeletionStatus.AlreadyAbsent))
                        {
                            if (record.State != BaseSnapshotState.ReapPending)
                            {
                                await _store.UpdateStateAsync(
                                    snapId,
                                    BaseSnapshotState.ReapPending,
                                    nowUtc,
                                    retiredAtUtc: record.RetiredAtUtc ?? nowUtc,
                                    ct: ct).ConfigureAwait(false);
                            }

                            skipped.Add(new SkippedSnapshotEntry(
                                snapId,
                                record.PoolName,
                                SnapshotReapSkipReason.ExternalCleanupUnconfirmed,
                                $"External artifact deletion returned '{deletionStatus}'; snapshot kept in ReapPending with $0 claimed savings."));
                            continue;
                        }
                    }
                    else
                    {
                        await _artifactCleaner.DeleteSnapshotArtifactAsync(record.Outcome, ct).ConfigureAwait(false);
                    }
                }
                catch (Exception ex) when (ex is not OperationCanceledException || !ct.IsCancellationRequested)
                {
                    if (record.State != BaseSnapshotState.ReapPending)
                    {
                        await _store.UpdateStateAsync(
                            snapId,
                            BaseSnapshotState.ReapPending,
                            nowUtc,
                            retiredAtUtc: record.RetiredAtUtc ?? nowUtc,
                            ct: ct).ConfigureAwait(false);
                    }

                    _logger?.LogWarning(
                        ex,
                        "External cleanup failed while reaping orphan snapshot {SnapshotId}; leaving record in ReapPending.",
                        snapId.Value);
                    skipped.Add(new SkippedSnapshotEntry(
                        snapId,
                        record.PoolName,
                        SnapshotReapSkipReason.ExternalCleanupFailed,
                        $"External artifact deletion failed: {ex.Message}"));
                    continue;
                }

                await _store.UpdateStateAsync(
                    snapId,
                    BaseSnapshotState.Reaped,
                    nowUtc,
                    retiredAtUtc: record.RetiredAtUtc ?? nowUtc,
                    ct: ct).ConfigureAwait(false);

                long bytes = Math.Max(0L, record.Outcome.StoredBytes);
                decimal gb = Math.Round(bytes / (decimal)SnapshotSizeBudgetEvaluator.DecimalBytesPerGb, 6, MidpointRounding.AwayFromZero);
                decimal monthlyUsd = SandboxCostEstimate.ComputeStorageUsd(bytes);

                totalReclaimedBytes = checked(totalReclaimedBytes + bytes);
                reaped.Add(new ReapedSnapshotEntry(
                    SnapshotId: snapId,
                    PoolName: record.PoolName,
                    StoredBytes: bytes,
                    ReclaimedGb: gb,
                    ReclaimedMonthlyUsd: monthlyUsd,
                    ReapedAtUtc: nowUtc));
            }
        }

        decimal totalReclaimedGb = Math.Round(
            totalReclaimedBytes / (decimal)SnapshotSizeBudgetEvaluator.DecimalBytesPerGb,
            6,
            MidpointRounding.AwayFromZero);
        decimal totalMonthlySavingsUsd = SandboxCostEstimate.ComputeStorageUsd(totalReclaimedBytes);

        return new SnapshotReapReport(
            EvaluatedAtUtc: nowUtc,
            Reaped: reaped,
            Skipped: skipped,
            TotalReclaimedBytes: totalReclaimedBytes,
            TotalReclaimedGb: totalReclaimedGb,
            EstimatedMonthlySavingsUsd: totalMonthlySavingsUsd);
    }

    /// <summary>
    /// Lists ephemeral builder and hygiene sandboxes whose teardown failed and are awaiting retry cleanup (T19-H10).
    /// </summary>
    public ValueTask<IReadOnlyList<EphemeralSandboxRecord>> ListPendingEphemeralCleanupsAsync(CancellationToken ct = default) =>
        _ephemeralRegistry.ListPendingCleanupAsync(ct);

    /// <summary>
    /// Retries deletion for all ephemeral builder and hygiene sandboxes recorded as pending cleanup in
    /// <see cref="IEphemeralSandboxRegistry"/>, returning the count successfully deleted (T19-H10).
    /// </summary>
    public async ValueTask<int> RetryPendingEphemeralCleanupsAsync(CancellationToken ct = default)
    {
        IReadOnlyList<EphemeralSandboxRecord> pending = await _ephemeralRegistry
            .ListPendingCleanupAsync(ct)
            .ConfigureAwait(false);

        int deletedCount = 0;
        foreach (EphemeralSandboxRecord record in pending)
        {
            ct.ThrowIfCancellationRequested();
            try
            {
                DeletionReceiptId receipt = await _receiptIssuer
                    .IssueEphemeralReceiptAsync(record.LocalId, record.ExternalId, record.Purpose, ct)
                    .ConfigureAwait(false);
                await _provider.DeleteAsync(record.ExternalId, receipt, ct).ConfigureAwait(false);
                await _ephemeralRegistry
                    .MarkDeletedAsync(record.ExternalId, _timeProvider.GetUtcNow(), CancellationToken.None)
                    .ConfigureAwait(false);
                deletedCount++;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                await _ephemeralRegistry
                    .RecordDeleteFailureAsync(record.ExternalId, ex.Message, _timeProvider.GetUtcNow(), CancellationToken.None)
                    .ConfigureAwait(false);
                _logger?.LogWarning(
                    ex,
                    "Retry cleanup failed for ephemeral sandbox {ExternalId} ({SandboxId}, purpose={Purpose}); retained for future retry.",
                    record.ExternalId.Value,
                    record.LocalId.Value,
                    record.Purpose);
            }
        }

        return deletedCount;
    }

    private async Task CleanupBuilderBestEffortAsync(SandboxId builderSandboxId, SandboxExternalId builderExternalId)
    {
        try
        {
            DeletionReceiptId receipt = await _receiptIssuer
                .IssueEphemeralReceiptAsync(
                    builderSandboxId,
                    builderExternalId,
                    EphemeralSandboxPurposes.GoldenSnapshotBuilder,
                    CancellationToken.None)
                .ConfigureAwait(false);

            await _provider.DeleteAsync(builderExternalId, receipt, CancellationToken.None).ConfigureAwait(false);
            await _ephemeralRegistry
                .MarkDeletedAsync(builderExternalId, _timeProvider.GetUtcNow(), CancellationToken.None)
                .ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            try
            {
                await _ephemeralRegistry
                    .RecordDeleteFailureAsync(builderExternalId, ex.Message, _timeProvider.GetUtcNow(), CancellationToken.None)
                    .ConfigureAwait(false);
            }
            catch (Exception recordEx)
            {
                _logger?.LogError(
                    recordEx,
                    "Failed to record pending retry for failed builder cleanup {ExternalId} ({SandboxId}).",
                    builderExternalId.Value,
                    builderSandboxId.Value);
            }

            _logger?.LogWarning(
                ex,
                "Failed to clean up ephemeral builder sandbox {ExternalId} ({SandboxId}); recorded in ephemeral registry for retry.",
                builderExternalId.Value,
                builderSandboxId.Value);
        }
    }
}
