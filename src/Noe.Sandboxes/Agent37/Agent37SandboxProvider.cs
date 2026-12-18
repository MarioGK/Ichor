using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;
using Noe.Primitives.Serialization;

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
public sealed class Agent37SandboxProvider : ISandboxProvider
{
    public const string ProviderName = "agent37";

    private readonly Agent37ManagementClient _managementClient;
    private readonly Agent37GuestClient _guestClient;
    private readonly Agent37ClientOptions _options;
    private readonly IDeletionReceiptVerifier? _deletionReceiptVerifier;
    private readonly TimeProvider _timeProvider;

    public Agent37SandboxProvider(
        Agent37ManagementClient managementClient,
        Agent37GuestClient guestClient,
        Agent37ClientOptions options,
        IDeletionReceiptVerifier? deletionReceiptVerifier = null,
        TimeProvider? timeProvider = null)
    {
        _managementClient = managementClient ?? throw new ArgumentNullException(nameof(managementClient));
        _guestClient = guestClient ?? throw new ArgumentNullException(nameof(guestClient));
        _options = options ?? throw new ArgumentNullException(nameof(options));
        _deletionReceiptVerifier = deletionReceiptVerifier;
        _timeProvider = timeProvider ?? TimeProvider.System;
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

    public async Task<SandboxCreateOutcome> CreateAsync(
        SandboxCreateRequest request,
        string idempotencyKey,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);
        var validation = request.Validate();
        if (!validation.IsSuccess)
            throw new ArgumentException(validation.Error.Message, nameof(request));

        string validKey = Agent37IdValidator.ValidateIdempotencyKey(idempotencyKey, nameof(idempotencyKey));

        if (!request.AutoSleep)
            throw new ArgumentException("auto_sleep must be true on Agent 37 user-work sandboxes.", nameof(request));

        if (request.RuntimeType == SandboxPoolType.Performance && request.DiskGb > SandboxDefaults.VmMaxDiskGb)
        {
            throw new ArgumentException(
                $"Performance sandbox disk_gb ({request.DiskGb}) exceeds the maximum of {SandboxDefaults.VmMaxDiskGb} GB.",
                nameof(request));
        }

        var metadata = new Dictionary<string, string>(StringComparer.Ordinal);
        if (request.Metadata is not null)
        {
            foreach ((string key, string value) in request.Metadata)
                metadata[key] = value;
        }

        metadata.TryAdd(Agent37MetadataKeys.SandboxId, request.SandboxId.Value);
        metadata.TryAdd(Agent37MetadataKeys.Pool, request.PoolName);

        Dictionary<string, string?>? env = null;
        if (!string.IsNullOrWhiteSpace(request.BootstrapEnrollmentToken))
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

    public async Task DeleteAsync(SandboxExternalId id, DeletionReceiptId receipt, CancellationToken ct)
    {
        Agent37IdValidator.ValidateInstanceId(id, nameof(id));

        if (string.IsNullOrWhiteSpace(receipt.Value))
        {
            throw new Agent37DeletionRefusedException(
                id,
                receipt,
                $"Deletion of sandbox '{id.Value}' refused: a non-empty verified DeletionReceiptId is required.");
        }

        if (_deletionReceiptVerifier is not null)
        {
            bool verified = await _deletionReceiptVerifier.IsVerifiedAsync(id, receipt, ct).ConfigureAwait(false);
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

        Agent37Template template = await _managementClient.CreateSnapshotAsync(
            id,
            new Agent37SnapshotRequest(validName, description, wireMode),
            ct).ConfigureAwait(false);

        Agent37TemplateRevision? latestRevision = template.Revisions is { Count: > 0 }
            ? template.Revisions[^1]
            : null;

        string externalRef = latestRevision?.SnapshotId
            ?? string.Create(CultureInfo.InvariantCulture, $"{template.Name}@{template.Revision}");
        SnapshotId snapshotId = new(externalRef);
        Sha256Digest stampDigest = ParseOrComputeDigest(template.ImageDigest, externalRef);
        long storedBytes = latestRevision?.SizeBytes ?? 0L;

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
            CreatedAtUtc: DateTimeOffset.FromUnixTimeSeconds(template.Created),
            ExternalSnapshotRef: externalRef);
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
