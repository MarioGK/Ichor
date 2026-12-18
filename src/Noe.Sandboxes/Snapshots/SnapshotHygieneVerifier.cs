using System.Text.Json;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Sandboxes.Snapshots;

/// <summary>
/// Telemetry returned by probing an ephemeral child sandbox booted from a candidate golden snapshot (§10.8, Astra H11).
/// </summary>
public sealed record ChildHygieneProbeResult(
    SandboxExternalId ChildExternalId,
    string? MachineId,
    string? NoePeerId,
    string? NetBirdIdentity,
    string? SshHostKeyFingerprint,
    IReadOnlyList<string> DiscoveredPaths,
    IReadOnlyDictionary<string, string> ObservedEnvironment,
    IReadOnlyList<string> PresentToolchains,
    bool HomeCleanlyInitialized,
    bool IndependentStorageVerified = true,
    string? StorageMountIdentifier = null,
    bool HasPreExistingNetBirdIdentity = false,
    IReadOnlyList<string>? PreExistingIdentityArtifacts = null);

/// <summary>
/// Executes read-only hygiene inspection against an ephemeral child sandbox booted from a candidate golden snapshot.
/// </summary>
public interface IHygieneProbeRunner
{
    ValueTask<ChildHygieneProbeResult> ProbeChildAsync(
        SandboxInfo childSandbox,
        SnapshotOutcome candidateSnapshot,
        string childLabel,
        CancellationToken ct);
}

/// <summary>
/// Default <see cref="IHygieneProbeRunner"/> invoking allowlisted <see cref="FixedRecoveryAction.CollectDiagnostics"/>
/// and parsing JSON hygiene telemetry from guest stdout (failing closed if diagnostics are unavailable or malformed).
/// </summary>
public sealed class DefaultProviderHygieneProbeRunner : IHygieneProbeRunner
{
    private readonly ISandboxProvider _provider;

    public DefaultProviderHygieneProbeRunner(ISandboxProvider provider)
    {
        _provider = provider ?? throw new ArgumentNullException(nameof(provider));
    }

    public async ValueTask<ChildHygieneProbeResult> ProbeChildAsync(
        SandboxInfo childSandbox,
        SnapshotOutcome candidateSnapshot,
        string childLabel,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(childSandbox);
        ArgumentNullException.ThrowIfNull(candidateSnapshot);

        ExecOutcome exec = await _provider
            .RunFixedRecoveryAsync(childSandbox.ExternalId, FixedRecoveryAction.CollectDiagnostics, ct)
            .ConfigureAwait(false);

        if (!exec.Succeeded || string.IsNullOrWhiteSpace(exec.StandardOutput))
        {
            return new ChildHygieneProbeResult(
                ChildExternalId: childSandbox.ExternalId,
                MachineId: null,
                NoePeerId: null,
                NetBirdIdentity: null,
                SshHostKeyFingerprint: null,
                DiscoveredPaths: [],
                ObservedEnvironment: new Dictionary<string, string>(StringComparer.Ordinal),
                PresentToolchains: [],
                HomeCleanlyInitialized: false,
                IndependentStorageVerified: false,
                PreExistingIdentityArtifacts: ["diagnostics_probe_failed"]);
        }

        try
        {
            ChildHygieneProbePayload? payload = JsonSerializer.Deserialize<ChildHygieneProbePayload>(
                exec.StandardOutput,
                NoeJsonConventions.Options);

            if (payload is null)
            {
                return new ChildHygieneProbeResult(
                    ChildExternalId: childSandbox.ExternalId,
                    MachineId: null,
                    NoePeerId: null,
                    NetBirdIdentity: null,
                    SshHostKeyFingerprint: null,
                    DiscoveredPaths: [],
                    ObservedEnvironment: new Dictionary<string, string>(StringComparer.Ordinal),
                    PresentToolchains: [],
                    HomeCleanlyInitialized: false,
                    IndependentStorageVerified: false,
                    PreExistingIdentityArtifacts: ["diagnostics_payload_empty"]);
            }

            return new ChildHygieneProbeResult(
                ChildExternalId: childSandbox.ExternalId,
                MachineId: payload.MachineId,
                NoePeerId: payload.NoePeerId,
                NetBirdIdentity: payload.NetBirdIdentity,
                SshHostKeyFingerprint: payload.SshHostKeyFingerprint,
                DiscoveredPaths: payload.DiscoveredPaths ?? [],
                ObservedEnvironment: payload.ObservedEnvironment ?? new Dictionary<string, string>(StringComparer.Ordinal),
                PresentToolchains: payload.PresentToolchains ?? [],
                HomeCleanlyInitialized: payload.HomeCleanlyInitialized,
                IndependentStorageVerified: payload.IndependentStorageVerified,
                StorageMountIdentifier: payload.StorageMountIdentifier,
                HasPreExistingNetBirdIdentity: payload.HasPreExistingNetBirdIdentity,
                PreExistingIdentityArtifacts: payload.PreExistingIdentityArtifacts);
        }
        catch (JsonException)
        {
            return new ChildHygieneProbeResult(
                ChildExternalId: childSandbox.ExternalId,
                MachineId: null,
                NoePeerId: null,
                NetBirdIdentity: null,
                SshHostKeyFingerprint: null,
                DiscoveredPaths: [],
                ObservedEnvironment: new Dictionary<string, string>(StringComparer.Ordinal),
                PresentToolchains: [],
                HomeCleanlyInitialized: false,
                IndependentStorageVerified: false,
                PreExistingIdentityArtifacts: ["diagnostics_payload_invalid_json"]);
        }
    }

    private sealed record ChildHygieneProbePayload(
        string? MachineId,
        string? NoePeerId,
        string? NetBirdIdentity,
        string? SshHostKeyFingerprint,
        IReadOnlyList<string>? DiscoveredPaths,
        IReadOnlyDictionary<string, string>? ObservedEnvironment,
        IReadOnlyList<string>? PresentToolchains,
        bool HomeCleanlyInitialized,
        bool IndependentStorageVerified = true,
        string? StorageMountIdentifier = null,
        bool HasPreExistingNetBirdIdentity = false,
        IReadOnlyList<string>? PreExistingIdentityArtifacts = null);
}

/// <summary>
/// Two-child golden snapshot hygiene gate (Astra H11, §10.8, RG2).
/// Boots two independent ephemeral children from a candidate snapshot, verifies distinct runtime identities,
/// zero leaked credential/state files or secrets, baked toolchains, clean <c>/home/node</c> initialization,
/// and independent storage, and always tears down both children in <c>finally</c>.
/// </summary>
public sealed class SnapshotHygieneVerifier
{
    private static readonly string[] ForbiddenPathPrefixes =
    [
        "/home/node/.noe/vault",
        "/home/node/.claude",
        "/home/node/.codex",
        "/home/node/.gemini",
        "/home/node/.t3",
        "/home/node/.config/gh",
        "/etc/netbird/config.json",
        "/etc/netbird/",
        "/var/lib/netbird/",
        "/home/node/.ssh/id_",
        "/home/node/.ssh/authorized_keys"
    ];

    private static readonly string[] ForbiddenPathSegments =
    [
        "antigravity-acp",
        ".git-credentials",
        ".netrc",
        "NB_SETUP_KEY",
        "NOE_BOOTSTRAP_TOKEN"
    ];

    private static readonly string[] ForbiddenFileExtensions =
    [
        ".key",
        ".pem"
    ];

    private readonly ISandboxProvider _provider;
    private readonly IHygieneProbeRunner _probeRunner;
    private readonly SnapshotHygieneOptions _options;
    private readonly IEphemeralSandboxRegistry _ephemeralRegistry;
    private readonly IBuilderDeletionReceiptIssuer _receiptIssuer;
    private readonly TimeProvider _timeProvider;
    private readonly ILogger<SnapshotHygieneVerifier>? _logger;

    public SnapshotHygieneVerifier(
        ISandboxProvider provider,
        IHygieneProbeRunner probeRunner,
        SnapshotHygieneOptions? options = null,
        IBuilderDeletionReceiptIssuer? receiptIssuer = null,
        TimeProvider? timeProvider = null,
        ILogger<SnapshotHygieneVerifier>? logger = null,
        IEphemeralSandboxRegistry? ephemeralRegistry = null)
    {
        _provider = provider ?? throw new ArgumentNullException(nameof(provider));
        _probeRunner = probeRunner ?? throw new ArgumentNullException(nameof(probeRunner));
        _options = options ?? new SnapshotHygieneOptions();
        _timeProvider = timeProvider ?? TimeProvider.System;
        _ephemeralRegistry = ephemeralRegistry ?? new InMemoryEphemeralSandboxRegistry();
        _receiptIssuer = receiptIssuer ?? new EphemeralDeletionReceiptVerifier(_ephemeralRegistry, _timeProvider);
        _logger = logger;
    }

    public async ValueTask<SnapshotHygieneReport> VerifyAsync(
        SnapshotOutcome candidate,
        string poolName,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(candidate);
        ArgumentException.ThrowIfNullOrWhiteSpace(poolName);

        var spawnedChildren = new List<(SandboxId SandboxId, SandboxExternalId ExternalId)>(capacity: 2);
        try
        {
            SandboxInfo childA = await SpawnHygieneChildAsync(candidate, poolName, "child-a", spawnedChildren, ct)
                .ConfigureAwait(false);
            SandboxInfo childB = await SpawnHygieneChildAsync(candidate, poolName, "child-b", spawnedChildren, ct)
                .ConfigureAwait(false);

            ChildHygieneProbeResult probeA = await _probeRunner
                .ProbeChildAsync(childA, candidate, "child-a", ct)
                .ConfigureAwait(false);
            ChildHygieneProbeResult probeB = await _probeRunner
                .ProbeChildAsync(childB, candidate, "child-b", ct)
                .ConfigureAwait(false);

            return EvaluateProbes(candidate.SnapshotId, probeA, probeB);
        }
        finally
        {
            foreach ((SandboxId sandboxId, SandboxExternalId externalId) in spawnedChildren)
            {
                await CleanupChildBestEffortAsync(sandboxId, externalId).ConfigureAwait(false);
            }
        }
    }

    /// <summary>
    /// Pure deterministic evaluation of two child probe results against all Astra H11 / §10.8 hygiene invariants.
    /// </summary>
    public SnapshotHygieneReport EvaluateProbes(
        SnapshotId snapshotId,
        ChildHygieneProbeResult childA,
        ChildHygieneProbeResult childB)
    {
        ArgumentNullException.ThrowIfNull(childA);
        ArgumentNullException.ThrowIfNull(childB);

        var failures = new List<string>();
        bool distinctIdentities = true;
        bool emptyCredentialStores = true;
        bool independentStorage = true;

        // 1 & 4: Distinct runtime-generated identity values & zero pre-existing identity reuse
        if (string.IsNullOrWhiteSpace(childA.MachineId))
        {
            distinctIdentities = false;
            failures.Add("child-a reported an empty machine-id; runtime identity generation failed.");
        }

        if (string.IsNullOrWhiteSpace(childB.MachineId))
        {
            distinctIdentities = false;
            failures.Add("child-b reported an empty machine-id; runtime identity generation failed.");
        }

        if (!string.IsNullOrWhiteSpace(childA.MachineId) &&
            !string.IsNullOrWhiteSpace(childB.MachineId) &&
            string.Equals(childA.MachineId.Trim(), childB.MachineId.Trim(), StringComparison.OrdinalIgnoreCase))
        {
            distinctIdentities = false;
            failures.Add($"Duplicate machine-id detected across child-a and child-b ('{childA.MachineId}').");
        }

        if (string.IsNullOrWhiteSpace(childA.NoePeerId))
        {
            distinctIdentities = false;
            failures.Add("child-a reported an empty noe-peer-id; runtime identity generation failed.");
        }

        if (string.IsNullOrWhiteSpace(childB.NoePeerId))
        {
            distinctIdentities = false;
            failures.Add("child-b reported an empty noe-peer-id; runtime identity generation failed.");
        }

        if (!string.IsNullOrWhiteSpace(childA.NoePeerId) &&
            !string.IsNullOrWhiteSpace(childB.NoePeerId) &&
            string.Equals(childA.NoePeerId.Trim(), childB.NoePeerId.Trim(), StringComparison.OrdinalIgnoreCase))
        {
            distinctIdentities = false;
            failures.Add($"Duplicate noe-peer-id detected across child-a and child-b ('{childA.NoePeerId}').");
        }

        if (childA.HasPreExistingNetBirdIdentity)
        {
            distinctIdentities = false;
            failures.Add("child-a booted with a pre-existing NetBird identity baked into the snapshot.");
        }

        if (childB.HasPreExistingNetBirdIdentity)
        {
            distinctIdentities = false;
            failures.Add("child-b booted with a pre-existing NetBird identity baked into the snapshot.");
        }

        if (!string.IsNullOrWhiteSpace(childA.NetBirdIdentity) &&
            !string.IsNullOrWhiteSpace(childB.NetBirdIdentity) &&
            string.Equals(childA.NetBirdIdentity.Trim(), childB.NetBirdIdentity.Trim(), StringComparison.OrdinalIgnoreCase))
        {
            distinctIdentities = false;
            failures.Add($"Duplicate NetBird identity detected across child-a and child-b ('{childA.NetBirdIdentity}').");
        }

        if (!string.IsNullOrWhiteSpace(childA.SshHostKeyFingerprint) &&
            !string.IsNullOrWhiteSpace(childB.SshHostKeyFingerprint) &&
            string.Equals(childA.SshHostKeyFingerprint.Trim(), childB.SshHostKeyFingerprint.Trim(), StringComparison.OrdinalIgnoreCase))
        {
            distinctIdentities = false;
            failures.Add($"SSH host key reuse detected across child-a and child-b ('{childA.SshHostKeyFingerprint}').");
        }

        CheckPreExistingIdentityArtifacts("child-a", childA, ref distinctIdentities, failures);
        CheckPreExistingIdentityArtifacts("child-b", childB, ref distinctIdentities, failures);

        // 2: Zero leftover credential/state files & zero leaked secrets in environment
        CheckLeakedPathsAndEnv("child-a", childA, ref emptyCredentialStores, ref distinctIdentities, failures);
        CheckLeakedPathsAndEnv("child-b", childB, ref emptyCredentialStores, ref distinctIdentities, failures);

        // 3: Expected /opt & /usr/local baked toolchains + clean /home/node initialization + independent storage
        CheckToolchainsAndHome("child-a", childA, failures);
        CheckToolchainsAndHome("child-b", childB, failures);

        if (!childA.IndependentStorageVerified)
        {
            independentStorage = false;
            failures.Add("child-a failed independent persistent storage verification.");
        }

        if (!childB.IndependentStorageVerified)
        {
            independentStorage = false;
            failures.Add("child-b failed independent persistent storage verification.");
        }

        if (!string.IsNullOrWhiteSpace(childA.StorageMountIdentifier) &&
            !string.IsNullOrWhiteSpace(childB.StorageMountIdentifier) &&
            string.Equals(childA.StorageMountIdentifier.Trim(), childB.StorageMountIdentifier.Trim(), StringComparison.Ordinal))
        {
            independentStorage = false;
            failures.Add($"child-a and child-b share identical storage mount identifier '{childA.StorageMountIdentifier}'.");
        }

        bool passed = distinctIdentities && emptyCredentialStores && independentStorage && failures.Count == 0;

        return new SnapshotHygieneReport(
            SnapshotId: snapshotId,
            Passed: passed,
            DistinctPeerIdentities: distinctIdentities,
            EmptyCredentialStores: emptyCredentialStores,
            IndependentStorage: independentStorage,
            VerifiedAtUtc: _timeProvider.GetUtcNow(),
            Failures: failures.Count == 0 ? null : failures);
    }

    private void CheckPreExistingIdentityArtifacts(
        string label,
        ChildHygieneProbeResult probe,
        ref bool distinctIdentities,
        List<string> failures)
    {
        if (probe.PreExistingIdentityArtifacts is not { Count: > 0 })
            return;

        distinctIdentities = false;
        foreach (string artifact in probe.PreExistingIdentityArtifacts)
        {
            failures.Add($"{label} reported pre-existing identity artifact '{artifact}'.");
        }
    }

    private void CheckLeakedPathsAndEnv(
        string label,
        ChildHygieneProbeResult probe,
        ref bool emptyCredentialStores,
        ref bool distinctIdentities,
        List<string> failures)
    {
        if (probe.DiscoveredPaths is not null)
        {
            foreach (string rawPath in probe.DiscoveredPaths)
            {
                if (string.IsNullOrWhiteSpace(rawPath))
                    continue;

                string normalized = NormalizeLinuxPath(rawPath);
                if (IsForbiddenCredentialOrStatePath(normalized, out string reason))
                {
                    emptyCredentialStores = false;
                    if (normalized.StartsWith("/etc/netbird", StringComparison.OrdinalIgnoreCase) ||
                        normalized.StartsWith("/var/lib/netbird", StringComparison.OrdinalIgnoreCase))
                    {
                        distinctIdentities = false;
                    }

                    failures.Add($"{label} contains forbidden credential/state artifact '{rawPath}' ({reason}).");
                }
            }
        }

        if (probe.ObservedEnvironment is not null)
        {
            foreach (string envKey in probe.ObservedEnvironment.Keys)
            {
                if (BuilderCredentialGuard.IsForbiddenEnvVar(envKey))
                {
                    emptyCredentialStores = false;
                    failures.Add($"{label} exposed forbidden environment variable '{envKey}'.");
                }
            }
        }
    }

    private void CheckToolchainsAndHome(string label, ChildHygieneProbeResult probe, List<string> failures)
    {
        if (!probe.HomeCleanlyInitialized)
            failures.Add($"{label} /home/node was not cleanly initialized from baked defaults.");

        IReadOnlyList<string> present = probe.PresentToolchains ?? [];
        foreach (string required in _options.RequiredToolchains)
        {
            if (string.IsNullOrWhiteSpace(required))
                continue;

            string normalizedReq = NormalizeLinuxPath(required).TrimEnd('/');
            bool found = false;
            foreach (string item in present)
            {
                if (string.IsNullOrWhiteSpace(item))
                    continue;

                string normalizedItem = NormalizeLinuxPath(item).TrimEnd('/');
                if (string.Equals(normalizedItem, normalizedReq, StringComparison.Ordinal) ||
                    normalizedItem.StartsWith(normalizedReq + "/", StringComparison.Ordinal))
                {
                    found = true;
                    break;
                }
            }

            if (!found)
                failures.Add($"{label} is missing required baked toolchain '{required}'.");
        }
    }

    private bool IsForbiddenCredentialOrStatePath(string normalizedPath, out string reason)
    {
        foreach (string prefix in ForbiddenPathPrefixes)
        {
            if (normalizedPath.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            {
                reason = $"matches forbidden prefix '{prefix}'";
                return true;
            }
        }

        foreach (string extra in _options.AdditionalForbiddenPaths)
        {
            if (!string.IsNullOrWhiteSpace(extra) &&
                normalizedPath.StartsWith(NormalizeLinuxPath(extra), StringComparison.OrdinalIgnoreCase))
            {
                reason = $"matches configured forbidden prefix '{extra}'";
                return true;
            }
        }

        foreach (string segment in ForbiddenPathSegments)
        {
            if (normalizedPath.Contains(segment, StringComparison.OrdinalIgnoreCase))
            {
                reason = $"contains forbidden state/credential segment '{segment}'";
                return true;
            }
        }

        foreach (string ext in ForbiddenFileExtensions)
        {
            if (normalizedPath.EndsWith(ext, StringComparison.OrdinalIgnoreCase))
            {
                reason = $"matches forbidden secret key extension '*{ext}'";
                return true;
            }
        }

        reason = string.Empty;
        return false;
    }

    private static string NormalizeLinuxPath(string path) =>
        path.Trim().Replace('\\', '/');

    private async Task<SandboxInfo> SpawnHygieneChildAsync(
        SnapshotOutcome candidate,
        string poolName,
        string childLabel,
        List<(SandboxId SandboxId, SandboxExternalId ExternalId)> spawnedChildren,
        CancellationToken ct)
    {
        SandboxId childSandboxId = SandboxId.New();
        var metadata = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["noe_purpose"] = "golden-snapshot-hygiene-probe",
            ["noe_hygiene_child"] = childLabel,
            ["noe_candidate_snapshot_id"] = candidate.SnapshotId.Value,
            [BuilderCredentialGuard.MeshEnrollmentMetaKey] = BuilderCredentialGuard.MeshEnrollmentDisabledValue
        };

        var createRequest = new SandboxCreateRequest(
            SandboxId: childSandboxId,
            PoolName: poolName,
            RuntimeType: candidate.RuntimeType,
            Region: candidate.Region,
            Shape: _options.ChildShape,
            DiskGb: candidate.DiskGb,
            FromSnapshotId: candidate.SnapshotId,
            AutoSleep: SandboxDefaults.NativeAutoSleep,
            IdleTimeoutSeconds: SandboxDefaults.NativeIdleTimeoutSeconds,
            AutoWake: false,
            AutoDeleteSeconds: null,
            GuestPort: SandboxDefaults.DefaultGuestPort,
            BootstrapEnrollmentToken: null,
            Metadata: metadata);

        string idempotencyKey = $"sbx-hygiene-{childSandboxId.Value}";
        SandboxCreateOutcome created = await _provider
            .CreateAsync(createRequest, idempotencyKey, ct)
            .ConfigureAwait(false);

        JournalGeneration childGeneration = created.Sandbox.Generation.Value > 0
            ? created.Sandbox.Generation
            : new JournalGeneration(1);
        await _ephemeralRegistry.RegisterAsync(
            new EphemeralSandboxRecord(
                LocalId: created.Sandbox.SandboxId,
                ExternalId: created.Sandbox.ExternalId,
                Generation: childGeneration,
                Purpose: EphemeralSandboxPurposes.HygieneProbe,
                ZeroHostedWork: true,
                CreatedAtUtc: _timeProvider.GetUtcNow()),
            CancellationToken.None).ConfigureAwait(false);

        spawnedChildren.Add((created.Sandbox.SandboxId, created.Sandbox.ExternalId));
        return created.Sandbox;
    }

    private async Task CleanupChildBestEffortAsync(SandboxId sandboxId, SandboxExternalId externalId)
    {
        try
        {
            DeletionReceiptId receipt = await _receiptIssuer
                .IssueEphemeralReceiptAsync(
                    sandboxId,
                    externalId,
                    EphemeralSandboxPurposes.HygieneProbe,
                    CancellationToken.None)
                .ConfigureAwait(false);

            await _provider.DeleteAsync(externalId, receipt, CancellationToken.None).ConfigureAwait(false);
            await _ephemeralRegistry
                .MarkDeletedAsync(externalId, _timeProvider.GetUtcNow(), CancellationToken.None)
                .ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            try
            {
                await _ephemeralRegistry
                    .RecordDeleteFailureAsync(externalId, ex.Message, _timeProvider.GetUtcNow(), CancellationToken.None)
                    .ConfigureAwait(false);
            }
            catch (Exception recordEx)
            {
                _logger?.LogError(
                    recordEx,
                    "Failed to record pending retry for failed hygiene child cleanup {ExternalId} ({SandboxId}).",
                    externalId.Value,
                    sandboxId.Value);
            }

            _logger?.LogWarning(
                ex,
                "Failed to tear down ephemeral hygiene child sandbox {ExternalId} ({SandboxId}); recorded in ephemeral registry for retry.",
                externalId.Value,
                sandboxId.Value);
        }
    }
}
