using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Sandboxes.Bootstrap;
using Noe.Sandboxes.Snapshots;

namespace Noe.Sandboxes.Agent37;

/// <summary>
/// Metadata keys attached to or parsed from Agent 37 instance metadata by <see cref="Agent37SandboxProvider"/>.
/// </summary>
public static class Agent37MetadataKeys
{
    public const string SandboxId = "noe_sandbox_id";
    public const string Pool = "noe_pool";
    public const string Generation = "noe_generation";
    public const string IntentId = "noe_intent_id";
    public const string Template = "noe_template";
    public const string Name = "noe_name";
    public const string StatusReasonCode = "agent37.status_reason.code";
    public const string StatusReasonOperation = "agent37.status_reason.operation";
    public const string StatusReasonMessage = "agent37.status_reason.message";
}

/// <summary>
/// Agent 37 implementation of <see cref="ISandboxProvider"/> coordinating the separate management and guest HTTP planes (§10, §22, S01).
/// </summary>
public sealed class Agent37SandboxProvider : ISandboxProvider, IAttemptBoundSandboxDeleter
{
    public const string ProviderName = "agent37";
    private const int MaxStandaloneCreates = 4096;

    private readonly Agent37ManagementClient _managementClient;
    private readonly Agent37GuestClient _guestClient;
    private readonly Agent37ClientOptions _options;
    private readonly Lazy<IDeletionReceiptVerifier> _deletionReceiptVerifier;
    private readonly TimeProvider _timeProvider;
    private readonly Func<ISqliteWriteExecutor?>? _writer;
    private readonly ConcurrentDictionary<string, CreateDispatch> _standaloneCreates = new(StringComparer.Ordinal);
    private volatile bool _createIntentsSchemaReady;
    private sealed record CreateDispatch(DateTimeOffset FirstDispatchedAt, Sha256Digest DispatchDigest);

    public Agent37SandboxProvider(
        Agent37ManagementClient managementClient,
        Agent37GuestClient guestClient,
        Agent37ClientOptions options,
        IDeletionReceiptVerifier? deletionReceiptVerifier = null,
        TimeProvider? timeProvider = null)
        : this(managementClient, guestClient, options, () => deletionReceiptVerifier ?? RejectAllDeletionReceiptVerifier.Instance,
            timeProvider, null)
    {
    }

    internal Agent37SandboxProvider(
        Agent37ManagementClient managementClient,
        Agent37GuestClient guestClient,
        Agent37ClientOptions options,
        Func<IDeletionReceiptVerifier> deletionReceiptVerifier,
        TimeProvider? timeProvider,
        Func<ISqliteWriteExecutor?>? writer)
    {
        _managementClient = managementClient ?? throw new ArgumentNullException(nameof(managementClient));
        _guestClient = guestClient ?? throw new ArgumentNullException(nameof(guestClient));
        _options = options ?? throw new ArgumentNullException(nameof(options));
        ArgumentNullException.ThrowIfNull(deletionReceiptVerifier);
        _deletionReceiptVerifier = new Lazy<IDeletionReceiptVerifier>(
            deletionReceiptVerifier,
            LazyThreadSafetyMode.PublicationOnly);
        _timeProvider = timeProvider ?? TimeProvider.System;
        _writer = writer;
    }

    public string Name => ProviderName;

    public SandboxProviderCapabilities Capabilities =>
        SandboxProviderCapabilities.Sleep |
        SandboxProviderCapabilities.SnapshotFilesystem |
        SandboxProviderCapabilities.SnapshotFull |
        SandboxProviderCapabilities.IdempotentCreate |
        SandboxProviderCapabilities.NativeBackups |
        SandboxProviderCapabilities.FixedRecoveryExec;

    public Agent37ManagementClient Management => _managementClient;
    public Agent37GuestClient Guest => _guestClient;

    public Task<SandboxCreateOutcome> CreateAsync(
        SandboxCreateRequest request,
        string idempotencyKey,
        CancellationToken ct) =>
        CreateAsync(request, idempotencyKey, builderEnvironment: null, ct);

    /// <summary>
    /// Creates an Agent 37 sandbox instance, optionally transmitting an explicit, allowlisted
    /// <paramref name="builderEnvironment"/> (validated via <see cref="BuilderCredentialGuard"/>)
    /// even when <see cref="SandboxCreateRequest.BootstrapEnrollmentToken"/> is <c>null</c> (T19-M12).
    /// </summary>
    public async Task<SandboxCreateOutcome> CreateAsync(
        SandboxCreateRequest request,
        string idempotencyKey,
        IReadOnlyDictionary<string, string>? builderEnvironment,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);
        var validation = request.Validate();
        if (!validation.IsSuccess)
            throw new ArgumentException(validation.Error.Message, nameof(request));

        string validKey = Agent37IdValidator.ValidateIdempotencyKey(idempotencyKey, nameof(idempotencyKey));

        if (!request.AutoSleep)
            throw new ArgumentException("auto_sleep must be true on Agent 37 user-work sandboxes.", nameof(request));

        if (request.IdleTimeoutSeconds < SandboxDefaults.NativeIdleTimeoutSeconds)
        {
            throw new ArgumentOutOfRangeException(
                nameof(request),
                request.IdleTimeoutSeconds,
                $"idle_timeout_seconds ({request.IdleTimeoutSeconds}) must be at least {SandboxDefaults.NativeIdleTimeoutSeconds} seconds on managed Agent 37 sandboxes.");
        }

        if (request.RuntimeType == SandboxPoolType.Performance && request.DiskGb > SandboxDefaults.VmMaxDiskGb)
        {
            throw new ArgumentException(
                $"Performance sandbox disk_gb ({request.DiskGb}) exceeds the maximum of {SandboxDefaults.VmMaxDiskGb} GB.",
                nameof(request));
        }

        const string createPrefix = "sbx-create-";
        string intentId = validKey.StartsWith(createPrefix, StringComparison.Ordinal) && validKey.Length > createPrefix.Length
            ? validKey[createPrefix.Length..] : validKey;
        var metadata = SandboxReconciler.ManagedMetadata(request.Metadata, intentId);
        metadata[Agent37MetadataKeys.SandboxId] = request.SandboxId.Value;
        metadata.TryAdd(Agent37MetadataKeys.Pool, request.PoolName);

        NoeResult<IReadOnlyDictionary<string, string>?> builderEnvResult =
            BuilderCredentialGuard.ExtractValidatedBuilderEnvironment(metadata, builderEnvironment);
        if (!builderEnvResult.IsSuccess)
            throw new ArgumentException(builderEnvResult.Error.Message, nameof(request));

        Dictionary<string, string?>? env = null;
        if (builderEnvResult.Value is { Count: > 0 } validatedBuilderEnv)
        {
            if (!string.IsNullOrWhiteSpace(request.BootstrapEnrollmentToken))
            {
                throw new ArgumentException(
                    "Credential-free builder mode prohibits BootstrapEnrollmentToken.",
                    nameof(request));
            }

            env = new Dictionary<string, string?>(StringComparer.Ordinal);
            foreach ((string key, string value) in validatedBuilderEnv)
                env[key] = value;
        }
        else if (!string.IsNullOrWhiteSpace(request.BootstrapEnrollmentToken))
        {
            env = new Dictionary<string, string?>(StringComparer.Ordinal)
            {
                ["NOE_ROLE"] = "sandbox",
                [Agent37ManagementClient.BootstrapTokenEnvKey] = request.BootstrapEnrollmentToken
            };
        }

        string? template = request.FromSnapshotId?.Value;
        if (string.IsNullOrWhiteSpace(template) &&
            metadata.TryGetValue(Agent37MetadataKeys.Template, out string? metaTemplate) &&
            !string.IsNullOrWhiteSpace(metaTemplate))
        {
            template = metaTemplate;
        }

        template ??= _options.DefaultTemplate;

        string name = metadata.TryGetValue(Agent37MetadataKeys.Name, out string? metaName) &&
                      !string.IsNullOrWhiteSpace(metaName)
            ? metaName
            : $"noe-sbx-{request.PoolName}-{request.SandboxId.Value}";

        var wireRequest = new Agent37CreateInstanceRequest(
            Template: template,
            Type: ToWireRuntimeType(request.RuntimeType),
            Region: request.Region,
            Resources: new Agent37Resources(request.Shape.VCpus, request.Shape.MemoryGb, request.DiskGb),
            Name: name,
            Metadata: metadata,
            Env: env,
            AutoSleep: request.AutoSleep,
            IdleTimeoutSeconds: request.IdleTimeoutSeconds,
            AutoWake: false,
            AutoDeleteSeconds: null,
            Network: _options.DefaultNetwork);

        string canonicalRequest = NoeJsonConventions.Canonicalize(
            JsonSerializer.Serialize(wireRequest, Agent37Json.Options));
        Sha256Digest requestDigest = Sha256Digest.Compute(canonicalRequest);

        // A custom key and a canonical sbx-create- key can identify the same metadata intent.
        // Only an identical key AND body receive Agent 37's native replay protection.
        var dispatchDigest = Sha256Digest.Compute($"{validKey}\n{requestDigest.Value}");
        var dispatch = await RememberCreateAsync(intentId, dispatchDigest, ct).ConfigureAwait(false);
        if (dispatch.DispatchDigest != dispatchDigest)
            throw Agent37ErrorMapper.CreateProtocolException(HttpStatusCode.Conflict, Agent37ErrorCode.IdempotencyKeyReused,
                "idempotency_key_reused", "The create intent is already bound to a different request.");

        var elapsed = _timeProvider.GetUtcNow() - dispatch.FirstDispatchedAt;
        if (elapsed >= SandboxDefaults.IdempotencyWindow || elapsed < TimeSpan.Zero)
        {
            var existing = await SandboxReconciler.FindManagedCreateAsync(this, intentId, ct).ConfigureAwait(false);
            if (existing is not null)
            {
                if (existing.Metadata?.TryGetValue(Agent37MetadataKeys.SandboxId, out string? id) == true &&
                    id != request.SandboxId.Value)
                    throw new InvalidOperationException("The managed create intent belongs to a different sandbox.");
                return SandboxCreateOutcome.ReplayedFrom(existing with
                {
                    SandboxId = request.SandboxId,
                    PoolName = request.PoolName,
                    GuestPort = request.GuestPort,
                    SourceSnapshotId = request.FromSnapshotId ?? existing.SourceSnapshotId
                }, validKey, requestDigest, _timeProvider.GetUtcNow());
            }
        }

        Agent37CreateInstanceResponse response = await _managementClient
            .CreateInstanceAsync(wireRequest, validKey, ct)
            .ConfigureAwait(false);

        DateTimeOffset recordedAt = _timeProvider.GetUtcNow();
        SandboxInfo info = MapToSandboxInfo(
            response.Instance,
            fallbackSandboxId: request.SandboxId,
            fallbackPoolName: request.PoolName,
            guestPort: request.GuestPort,
            sourceSnapshotId: request.FromSnapshotId,
            nowUtc: recordedAt);

        return response.Replayed
            ? SandboxCreateOutcome.ReplayedFrom(info, validKey, requestDigest, recordedAt)
            : SandboxCreateOutcome.Created(info, validKey, requestDigest, recordedAt);
    }

    // Commit before POST, including when the response is lost. Retries never slide the 24-hour window.
    // Persist only the digest, never the wire body containing one-use credentials.
    private async ValueTask<CreateDispatch> RememberCreateAsync(string intentId, Sha256Digest digest, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var now = _timeProvider.GetUtcNow();
        if (_writer?.Invoke() is not { } writer)
        {
            CreateDispatch standalone = _standaloneCreates.GetOrAdd(intentId, new CreateDispatch(now, digest));
            PruneStandaloneCreates(now, keepIntentId: intentId);
            return standalone;
        }

        bool ranDdl = false;
        CreateDispatch dispatch = await writer.ExecuteAsync((unit, token) =>
        {
            token.ThrowIfCancellationRequested();
            using var command = unit.Connection.CreateCommand();
            command.Transaction = unit.Transaction;
            ranDdl = !_createIntentsSchemaReady;
            command.CommandText = ranDdl
                ? """
                  CREATE TABLE IF NOT EXISTS agent37_create_intents (
                      intent_id TEXT PRIMARY KEY, first_dispatched_at_ms INTEGER NOT NULL, dispatch_digest TEXT NOT NULL
                  ) STRICT;
                  INSERT INTO agent37_create_intents (intent_id, first_dispatched_at_ms, dispatch_digest)
                  VALUES ($intent, $now, $digest) ON CONFLICT(intent_id) DO NOTHING;
                  SELECT first_dispatched_at_ms, dispatch_digest FROM agent37_create_intents WHERE intent_id = $intent;
                  """
                : """
                  INSERT INTO agent37_create_intents (intent_id, first_dispatched_at_ms, dispatch_digest)
                  VALUES ($intent, $now, $digest) ON CONFLICT(intent_id) DO NOTHING;
                  SELECT first_dispatched_at_ms, dispatch_digest FROM agent37_create_intents WHERE intent_id = $intent;
                  """;
            command.Parameters.Add(new SqliteParameter("$intent", intentId));
            command.Parameters.Add(new SqliteParameter("$now", now.ToUnixTimeMilliseconds()));
            command.Parameters.Add(new SqliteParameter("$digest", digest.Value));
            using var reader = command.ExecuteReader();
            if (!reader.Read())
                throw new InvalidOperationException("Missing Agent 37 create dispatch.");
            return ValueTask.FromResult(new CreateDispatch(
                DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(0)), new(reader.GetString(1))));
        }, ct).ConfigureAwait(false);

        if (ranDdl)
            _createIntentsSchemaReady = true;

        return dispatch;
    }

    private void PruneStandaloneCreates(DateTimeOffset nowUtc, string keepIntentId)
    {
        foreach (KeyValuePair<string, CreateDispatch> entry in _standaloneCreates)
        {
            if (string.Equals(entry.Key, keepIntentId, StringComparison.Ordinal))
                continue;

            TimeSpan age = nowUtc - entry.Value.FirstDispatchedAt;
            if (age > SandboxDefaults.IdempotencyWindow)
                _standaloneCreates.TryRemove(entry);
        }

        if (_standaloneCreates.Count <= MaxStandaloneCreates)
            return;

        int toEvict = _standaloneCreates.Count - MaxStandaloneCreates;
        foreach (KeyValuePair<string, CreateDispatch> entry in _standaloneCreates.OrderBy(static kvp => kvp.Value.FirstDispatchedAt))
        {
            if (toEvict <= 0)
                break;

            if (string.Equals(entry.Key, keepIntentId, StringComparison.Ordinal))
                continue;

            if (_standaloneCreates.TryRemove(entry))
                toEvict--;
        }
    }

    public async Task<SandboxInfo?> GetAsync(SandboxExternalId id, CancellationToken ct)
    {
        Agent37IdValidator.ValidateInstanceId(id, nameof(id));
        Agent37Instance? instance = await _managementClient.GetInstanceAsync(id, ct).ConfigureAwait(false);
        if (instance is null)
            return null;

        return MapToSandboxInfo(
            instance,
            fallbackSandboxId: null,
            fallbackPoolName: null,
            guestPort: _options.Provider.GuestPort,
            sourceSnapshotId: null,
            nowUtc: _timeProvider.GetUtcNow());
    }

    public async Task<IReadOnlyList<SandboxInfo>> ListByMetadataAsync(
        IReadOnlyDictionary<string, string> metadata,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(metadata);
        IReadOnlyList<Agent37Instance> instances = await _managementClient.ListInstancesAsync(ct).ConfigureAwait(false);
        DateTimeOffset nowUtc = _timeProvider.GetUtcNow();

        var results = new List<SandboxInfo>();
        foreach (Agent37Instance instance in instances)
        {
            if (!MatchesMetadata(instance.Metadata, metadata))
                continue;

            results.Add(MapToSandboxInfo(
                instance,
                fallbackSandboxId: null,
                fallbackPoolName: null,
                guestPort: _options.Provider.GuestPort,
                sourceSnapshotId: null,
                nowUtc: nowUtc));
        }

        return results;
    }

    public async Task<WakeOutcome> StartAsync(SandboxExternalId id, CancellationToken ct)
    {
        Agent37IdValidator.ValidateInstanceId(id, nameof(id));
        long startedTimestamp = Stopwatch.GetTimestamp();

        Agent37StartResult startResult = await _managementClient.StartInstanceAsync(id, ct).ConfigureAwait(false);
        SandboxState currentState = ParseSandboxState(startResult.Status);
        bool memoryNotRestored = false;
        bool requiresRebootstrap = false;
        string? diagnosticMessage = null;

        if (startResult.IsAsyncMove)
        {
            currentState = SandboxState.Starting;
            diagnosticMessage = "Instance start accepted (HTTP 202); host relocation or cold-storage restore in progress.";
        }
        else if (_options.InspectInstanceAfterStart)
        {
            Agent37Instance? inspected = await _managementClient.GetInstanceAsync(id, ct).ConfigureAwait(false);
            if (inspected is not null)
            {
                currentState = ParseSandboxState(inspected.Status);
                if (inspected.IsMemoryNotRestored)
                {
                    memoryNotRestored = true;
                    requiresRebootstrap = true;
                    diagnosticMessage = inspected.StatusReason?.Message
                        ?? "Wake booted fresh from disk; processes running before sleep were not restored.";
                }
            }
        }

        TimeSpan elapsed = Stopwatch.GetElapsedTime(startedTimestamp);
        return new WakeOutcome(
            ExternalId: id,
            PreviousState: SandboxState.Sleeping,
            CurrentState: currentState,
            MemoryNotRestored: memoryNotRestored,
            RequiresGuestRebootstrap: requiresRebootstrap,
            Elapsed: elapsed,
            CompletedAtUtc: _timeProvider.GetUtcNow(),
            DiagnosticMessage: diagnosticMessage);
    }

    public async Task SleepAsync(SandboxExternalId id, CancellationToken ct)
    {
        Agent37IdValidator.ValidateInstanceId(id, nameof(id));
        await _managementClient.SleepInstanceAsync(id, ct).ConfigureAwait(false);
    }

    public Task DeleteAsync(SandboxExternalId id, DeletionReceiptId receipt, CancellationToken ct) =>
        DeleteCoreAsync(id, receipt, null, ct);

    public Task DeleteAsync(SandboxExternalId id, DeletionReceiptId receipt, int expectedAttempt, CancellationToken ct) =>
        DeleteCoreAsync(id, receipt, expectedAttempt, ct);

    private async Task DeleteCoreAsync(SandboxExternalId id, DeletionReceiptId receipt, int? expectedAttempt, CancellationToken ct)
    {
        Agent37IdValidator.ValidateInstanceId(id, nameof(id));

        if (string.IsNullOrWhiteSpace(receipt.Value))
        {
            throw new Agent37DeletionRefusedException(
                id,
                receipt,
                $"Deletion of sandbox '{id.Value}' refused: a non-empty verified DeletionReceiptId is required.");
        }

        var verifier = _deletionReceiptVerifier.Value;
        if (expectedAttempt is <= 0 || expectedAttempt.HasValue && verifier is not IGenerationBoundDeletionReceiptVerifier)
            throw new Agent37DeletionRefusedException(id, receipt, "Cannot verify the requested deletion attempt.");

        if (verifier is IGenerationBoundDeletionReceiptVerifier boundVerifier)
        {
            var auth = expectedAttempt.HasValue
                ? await boundVerifier.VerifyAuthorizationAsync(id, receipt, ct, expectedAttempt).ConfigureAwait(false)
                : await boundVerifier.VerifyAuthorizationAsync(id, receipt, ct).ConfigureAwait(false);

            if (!CompositeDeletionReceiptVerifier.IsValidBoundAuthorization(id, auth))
            {
                string detail = string.IsNullOrWhiteSpace(auth.FailureReason)
                    ? $"receipt must correspond to a generation-bound Deleting state for sandbox '{id.Value}' (got verified={auth.IsVerified}, externalId='{auth.ExternalId.Value}', generation={auth.Generation.Value}, state={auth.State})."
                    : auth.FailureReason;

                throw new Agent37DeletionRefusedException(
                    id,
                    receipt,
                    $"Deletion of sandbox '{id.Value}' refused: {detail}");
            }
        }
        else
        {
            bool verified = await verifier.IsVerifiedAsync(id, receipt, ct).ConfigureAwait(false);
            if (!verified)
            {
                throw new Agent37DeletionRefusedException(
                    id,
                    receipt,
                    $"Deletion of sandbox '{id.Value}' refused: DeletionReceiptId '{receipt.Value}' failed verification.");
            }
        }

        await _managementClient.DeleteInstanceAsync(id, ct).ConfigureAwait(false);
    }

    public Task<SnapshotOutcome> SnapshotAsync(SandboxExternalId id, SnapshotMode mode, CancellationToken ct)
    {
        string modeToken = ToWireSnapshotMode(mode);
        string name = string.Create(
            CultureInfo.InvariantCulture,
            $"noe-snap-{Agent37IdValidator.ValidateInstanceId(id, nameof(id))}-{modeToken}");
        return SnapshotAsync(id, name, description: null, mode, ct);
    }

    /// <summary>
    /// Creates a named snapshot template on Agent 37 with explicit name and description metadata.
    /// </summary>
    public async Task<SnapshotOutcome> SnapshotAsync(
        SandboxExternalId id,
        string snapshotName,
        string? description,
        SnapshotMode mode,
        CancellationToken ct)
    {
        Agent37IdValidator.ValidateInstanceId(id, nameof(id));
        string validName = Agent37IdValidator.ValidateResourceId(snapshotName, nameof(snapshotName));
        string wireMode = ToWireSnapshotMode(mode);

        Agent37Template initialTemplate = await _managementClient.CreateSnapshotAsync(
            id,
            new Agent37SnapshotRequest(validName, description, wireMode),
            ct).ConfigureAwait(false);

        string templateName = string.IsNullOrWhiteSpace(initialTemplate.Name) ? validName : initialTemplate.Name;
        int targetRevision = initialTemplate.Revision;

        (Agent37Template readyTemplate, Agent37TemplateRevision readyRevision) = await WaitForReadySnapshotRevisionAsync(
            initialTemplate,
            templateName,
            targetRevision,
            wireMode,
            ct).ConfigureAwait(false);

        string externalRef = readyRevision.SnapshotId!;
        SnapshotId snapshotId = new(externalRef);
        Sha256Digest stampDigest = ParseOrComputeDigest(
            readyRevision.ImageDigest ?? readyTemplate.ImageDigest,
            externalRef);
        long storedBytes = readyRevision.SizeBytes!.Value;
        long createdUnix = readyRevision.Created > 0 ? readyRevision.Created : readyTemplate.Created;

        return new SnapshotOutcome(
            SnapshotId: snapshotId,
            SourceSandboxExternalId: id,
            Mode: mode,
            RuntimeType: SandboxPoolType.Default,
            Region: "us",
            DiskGb: SandboxDefaults.DefaultDiskGb,
            StoredBytes: storedBytes,
            StampDigest: stampDigest,
            CredentialFreeVerified: false,
            CreatedAtUtc: DateTimeOffset.FromUnixTimeSeconds(createdUnix),
            ExternalSnapshotRef: externalRef);
    }

    private async Task<(Agent37Template Template, Agent37TemplateRevision Revision)> WaitForReadySnapshotRevisionAsync(
        Agent37Template initialTemplate,
        string templateName,
        int targetRevision,
        string expectedWireMode,
        CancellationToken ct)
    {
        if (TryValidateReadyTemplate(initialTemplate, targetRevision, expectedWireMode, out Agent37TemplateRevision? readyRevision, out string? terminalError))
            return (initialTemplate, readyRevision!);

        if (terminalError is not null)
            throw new InvalidOperationException(terminalError);

        DateTimeOffset startedUtc = _timeProvider.GetUtcNow();
        DateTimeOffset deadlineUtc = startedUtc + _options.SnapshotReadyTimeout;
        Agent37Template currentTemplate = initialTemplate;

        for (int attempt = 1; attempt <= _options.SnapshotReadyMaxPollAttempts; attempt++)
        {
            ct.ThrowIfCancellationRequested();

            TimeSpan remainingBeforePoll = deadlineUtc - _timeProvider.GetUtcNow();
            if (remainingBeforePoll <= TimeSpan.Zero)
            {
                throw new TimeoutException(
                    $"Timed out after {_options.SnapshotReadyTimeout} waiting for Agent 37 snapshot template '{templateName}' revision {targetRevision} to reach 'ready' with positive size_bytes (last status: '{currentTemplate.Status}').");
            }

            // R-REVPN M18: Bind a deadline-linked CancellationTokenSource through both the HTTP send
            // and response body read so an in-flight poll cannot hang past SnapshotReadyTimeout.
            Agent37Template? polled;
            using (var pollTimeoutCts = new CancellationTokenSource(remainingBeforePoll, _timeProvider))
            using (var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(ct, pollTimeoutCts.Token))
            {
                try
                {
                    polled = await _managementClient.GetTemplateAsync(templateName, linkedCts.Token).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (!ct.IsCancellationRequested &&
                                                         (pollTimeoutCts.IsCancellationRequested || _timeProvider.GetUtcNow() >= deadlineUtc))
                {
                    throw new TimeoutException(
                        $"Timed out after {_options.SnapshotReadyTimeout} waiting for Agent 37 snapshot template '{templateName}' revision {targetRevision} to reach 'ready' with positive size_bytes (last status: '{currentTemplate.Status}').");
                }
            }

            // Recheck deadline before accepting readiness (guards against late response right after deadline expiry).
            if (_timeProvider.GetUtcNow() >= deadlineUtc)
            {
                throw new TimeoutException(
                    $"Timed out after {_options.SnapshotReadyTimeout} waiting for Agent 37 snapshot template '{templateName}' revision {targetRevision} to reach 'ready' with positive size_bytes (last status: '{currentTemplate.Status}').");
            }

            if (polled is null)
            {
                throw new InvalidOperationException(
                    $"Agent 37 snapshot template '{templateName}' revision {targetRevision} returned 404 while waiting for readiness.");
            }

            currentTemplate = polled;

            if (TryValidateReadyTemplate(currentTemplate, targetRevision, expectedWireMode, out readyRevision, out terminalError))
                return (currentTemplate, readyRevision!);

            if (terminalError is not null)
                throw new InvalidOperationException(terminalError);

            if (attempt == _options.SnapshotReadyMaxPollAttempts)
            {
                throw new TimeoutException(
                    $"Agent 37 snapshot template '{templateName}' revision {targetRevision} did not reach 'ready' with positive size_bytes after {_options.SnapshotReadyMaxPollAttempts} poll attempts (last status: '{currentTemplate.Status}').");
            }

            TimeSpan delay = ComputeSnapshotPollDelay(attempt);
            if (delay > TimeSpan.Zero)
            {
                TimeSpan remaining = deadlineUtc - _timeProvider.GetUtcNow();
                if (remaining <= TimeSpan.Zero)
                {
                    throw new TimeoutException(
                        $"Timed out after {_options.SnapshotReadyTimeout} waiting for Agent 37 snapshot template '{templateName}' revision {targetRevision} to reach 'ready' with positive size_bytes (last status: '{currentTemplate.Status}').");
                }

                if (delay > remaining)
                    delay = remaining;

                await Task.Delay(delay, _timeProvider, ct).ConfigureAwait(false);
            }
        }

        throw new TimeoutException(
            $"Agent 37 snapshot template '{templateName}' revision {targetRevision} did not reach 'ready' with positive size_bytes.");
    }

    private TimeSpan ComputeSnapshotPollDelay(int attempt)
    {
        if (_options.SnapshotReadyPollInterval <= TimeSpan.Zero)
            return TimeSpan.Zero;

        long baseTicks = _options.SnapshotReadyPollInterval.Ticks;
        long maxTicks = Math.Max(baseTicks, _options.SnapshotReadyMaxPollInterval.Ticks);
        int shift = Math.Min(Math.Max(0, attempt - 1), 10);
        double scaledTicks = baseTicks * (double)(1 << shift);
        long boundedTicks = scaledTicks >= maxTicks ? maxTicks : (long)scaledTicks;
        return TimeSpan.FromTicks(boundedTicks);
    }

    private static bool TryValidateReadyTemplate(
        Agent37Template template,
        int targetRevision,
        string expectedWireMode,
        out Agent37TemplateRevision? readyRevision,
        out string? terminalError)
    {
        readyRevision = null;
        terminalError = null;

        string normalizedStatus = template.Status?.Trim().ToLowerInvariant() ?? string.Empty;
        if (normalizedStatus is "failed" or "error" or "deleted")
        {
            terminalError =
                $"Agent 37 snapshot template '{template.Name}' revision {targetRevision} entered terminal failure status '{template.Status}'.";
            return false;
        }

        if (!string.Equals(normalizedStatus, "ready", StringComparison.Ordinal))
            return false;

        Agent37TemplateRevision? matched = null;
        if (template.Revisions is { Count: > 0 })
        {
            if (targetRevision > 0)
            {
                for (int i = template.Revisions.Count - 1; i >= 0; i--)
                {
                    if (template.Revisions[i].Revision == targetRevision)
                    {
                        matched = template.Revisions[i];
                        break;
                    }
                }

                // If an earlier revision is still marked ready while targetRevision is being saved, keep polling.
                if (matched is null && template.Revision < targetRevision)
                    return false;
            }
            else
            {
                matched = template.Revisions[^1];
            }
        }
        else if (targetRevision > 0 && template.Revision < targetRevision)
        {
            return false;
        }

        if (matched is null)
        {
            terminalError =
                $"Agent 37 snapshot template '{template.Name}' reached 'ready' for revision {targetRevision} without a matching revision entry.";
            return false;
        }

        if (string.IsNullOrWhiteSpace(matched.SnapshotId))
        {
            terminalError =
                $"Agent 37 snapshot template '{template.Name}' revision {matched.Revision} reached 'ready' without a valid snapshot_id.";
            return false;
        }

        if (matched.SizeBytes is not > 0)
        {
            terminalError =
                $"Agent 37 snapshot template '{template.Name}' revision {matched.Revision} ('{matched.SnapshotId}') reached 'ready' without a positive size_bytes (reported: {matched.SizeBytes?.ToString(CultureInfo.InvariantCulture) ?? "null"}).";
            return false;
        }

        string? actualMode = !string.IsNullOrWhiteSpace(matched.Mode) ? matched.Mode : template.Mode;
        if (!string.Equals(actualMode?.Trim(), expectedWireMode, StringComparison.OrdinalIgnoreCase))
        {
            terminalError =
                $"Agent 37 snapshot template '{template.Name}' revision {matched.Revision} ('{matched.SnapshotId}') reported mode '{actualMode ?? "null"}' instead of required '{expectedWireMode}'.";
            return false;
        }

        readyRevision = matched;
        return true;
    }

    public async Task<ExecOutcome> RunFixedRecoveryAsync(
        SandboxExternalId id,
        FixedRecoveryAction action,
        CancellationToken ct)
    {
        Agent37IdValidator.ValidateInstanceId(id, nameof(id));
        long startedTimestamp = Stopwatch.GetTimestamp();

        Agent37ExecResponse response = await _guestClient
            .RunFixedRecoveryAsync(id, action, executionName: null, ct)
            .ConfigureAwait(false);

        return new ExecOutcome(
            ExternalId: id,
            Action: action,
            ExitCode: response.ExitCode,
            StandardOutput: response.Stdout,
            StandardError: response.Stderr,
            TimedOut: false,
            Duration: Stopwatch.GetElapsedTime(startedTimestamp),
            CompletedAtUtc: _timeProvider.GetUtcNow());
    }

    public Task<GuestReadiness> GetReadinessAsync(SandboxExternalId id, CancellationToken ct) =>
        _guestClient.GetReadinessAsync(id, _options.Provider.GuestPort, ct);

    /// <summary>
    /// Unsets <c>NOE_BOOTSTRAP_TOKEN</c> on the instance via <c>PATCH /v1/instances/{id}</c> after first redemption (F03 §2 Finding #5).
    /// </summary>
    public Task<Agent37Instance> UnsetBootstrapEnvAsync(SandboxExternalId id, CancellationToken ct = default) =>
        _managementClient.UnsetBootstrapEnvAsync(id, ct);

    private static SandboxInfo MapToSandboxInfo(
        Agent37Instance instance,
        SandboxId? fallbackSandboxId,
        string? fallbackPoolName,
        int guestPort,
        SnapshotId? sourceSnapshotId,
        DateTimeOffset nowUtc)
    {
        SandboxExternalId externalId = new(Agent37IdValidator.ValidateInstanceId(instance.Id));

        SandboxId sandboxId = fallbackSandboxId ??
            (instance.Metadata is not null &&
             instance.Metadata.TryGetValue(Agent37MetadataKeys.SandboxId, out string? rawSbxId) &&
             SandboxId.TryParse(rawSbxId, out SandboxId parsedSbxId)
                ? parsedSbxId
                : new SandboxId(externalId.Value));

        string poolName = fallbackPoolName ??
            (instance.Metadata is not null &&
             instance.Metadata.TryGetValue(Agent37MetadataKeys.Pool, out string? rawPool) &&
             !string.IsNullOrWhiteSpace(rawPool)
                ? rawPool
                : instance.Type);

        JournalGeneration generation = instance.Metadata is not null &&
            instance.Metadata.TryGetValue(Agent37MetadataKeys.Generation, out string? rawGen) &&
            JournalGeneration.TryParse(rawGen, out JournalGeneration parsedGen)
            ? parsedGen
            : JournalGeneration.New();

        Dictionary<string, string>? metadata = null;
        if (instance.Metadata is not null || instance.StatusReason is not null)
        {
            metadata = instance.Metadata is not null
                ? new Dictionary<string, string>(instance.Metadata, StringComparer.Ordinal)
                : new Dictionary<string, string>(StringComparer.Ordinal);

            if (instance.StatusReason is not null)
            {
                metadata[Agent37MetadataKeys.StatusReasonCode] = instance.StatusReason.Code;
                if (!string.IsNullOrWhiteSpace(instance.StatusReason.Operation))
                    metadata[Agent37MetadataKeys.StatusReasonOperation] = instance.StatusReason.Operation;
                if (!string.IsNullOrWhiteSpace(instance.StatusReason.Message))
                    metadata[Agent37MetadataKeys.StatusReasonMessage] = instance.StatusReason.Message;
            }
        }

        SnapshotId? effectiveSnapshot = sourceSnapshotId;
        if (effectiveSnapshot is null && !string.IsNullOrWhiteSpace(instance.Template) &&
            SnapshotId.TryParse(instance.Template, out SnapshotId parsedTemplateId))
        {
            effectiveSnapshot = parsedTemplateId;
        }

        return new SandboxInfo(
            SandboxId: sandboxId,
            ExternalId: externalId,
            PoolName: poolName,
            RuntimeType: ParseRuntimeType(instance.Type),
            Region: instance.Region,
            Shape: new SandboxShape(instance.Resources.Cpu, instance.Resources.Memory),
            DiskGb: instance.Resources.Disk,
            State: ParseSandboxState(instance.Status),
            StateVersion: instance.StatusReason?.At ?? instance.Created,
            Generation: generation,
            OwnerEpoch: OwnerEpoch.New(),
            AutoSleep: instance.AutoSleep,
            IdleTimeoutSeconds: instance.IdleTimeoutSeconds,
            AutoWake: instance.AutoWake,
            AutoDeleteSeconds: instance.AutoDeleteSeconds,
            GuestPort: guestPort,
            CreatedAtUtc: instance.CreatedAtUtc,
            UpdatedAtUtc: nowUtc,
            LastActivityAtUtc: instance.SleptAtUtc,
            SourceSnapshotId: effectiveSnapshot,
            MeshPeerId: null,
            TrustGroups: null,
            Metadata: metadata);
    }

    private static bool MatchesMetadata(
        IReadOnlyDictionary<string, string>? actual,
        IReadOnlyDictionary<string, string> filter)
    {
        if (filter.Count == 0)
            return true;

        if (actual is null || actual.Count == 0)
            return false;

        foreach ((string key, string expected) in filter)
        {
            if (!actual.TryGetValue(key, out string? value) || !string.Equals(value, expected, StringComparison.Ordinal))
                return false;
        }

        return true;
    }

    private static string ToWireRuntimeType(SandboxPoolType runtimeType) =>
        runtimeType switch
        {
            SandboxPoolType.Default => "default",
            SandboxPoolType.Vm => "vm",
            SandboxPoolType.Performance => "performance",
            _ => throw new ArgumentOutOfRangeException(nameof(runtimeType), runtimeType, "Unsupported sandbox runtime type.")
        };

    private static SandboxPoolType ParseRuntimeType(string? runtimeType) =>
        runtimeType?.Trim().ToLowerInvariant() switch
        {
            "vm" => SandboxPoolType.Vm,
            "performance" => SandboxPoolType.Performance,
            _ => SandboxPoolType.Default
        };

    private static string ToWireSnapshotMode(SnapshotMode mode) =>
        mode switch
        {
            SnapshotMode.Filesystem => "filesystem",
            SnapshotMode.Full => "full",
            _ => throw new ArgumentOutOfRangeException(nameof(mode), mode, "Unsupported snapshot mode.")
        };

    internal static SandboxState ParseSandboxState(string? status) =>
        status?.Trim().ToLowerInvariant() switch
        {
            "provisioning" => SandboxState.Provisioning,
            "running" => SandboxState.Running,
            "stopping" => SandboxState.Stopping,
            "stopped" => SandboxState.Stopped,
            "starting" => SandboxState.Starting,
            "restarting" => SandboxState.Restarting,
            "updating" => SandboxState.Updating,
            "sleeping" => SandboxState.Sleeping,
            "waking" => SandboxState.Waking,
            "draining" => SandboxState.Draining,
            "failed" => SandboxState.Failed,
            "deleting" => SandboxState.Deleting,
            "deleted" => SandboxState.Deleted,
            _ => SandboxState.Provisioning
        };

    private static Sha256Digest ParseOrComputeDigest(string? imageDigest, string fallbackSeed)
    {
        if (!string.IsNullOrWhiteSpace(imageDigest))
        {
            string normalized = imageDigest.StartsWith("sha256:", StringComparison.OrdinalIgnoreCase)
                ? imageDigest["sha256:".Length..]
                : imageDigest;

            if (Sha256Digest.TryParse(normalized, out Sha256Digest parsed))
                return parsed;
        }

        return Sha256Digest.Compute(fallbackSeed);
    }
}
