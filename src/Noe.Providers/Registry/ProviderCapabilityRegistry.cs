using System.Collections.Immutable;
using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Providers.Profiles;
using ContractsModelProfile = Noe.Contracts.Providers.ModelProfile;
using ContractsSpecialistProfileRef = Noe.Contracts.Providers.SpecialistProfileRef;

namespace Noe.Providers.Registry;

/// <summary>One row of the 7-entry harness parity matrix for U07 Recoverability Dashboard tile #8 and <c>noe doctor</c>.</summary>
public sealed record HarnessParityMatrixEntry(
    HarnessParity Parity,
    ProviderKind Kind,
    string Protocol,
    bool Covered,
    int RegisteredCount,
    int UsableCount,
    IReadOnlyList<ProviderRegistration> Registrations,
    IReadOnlyList<ProbeResult> ProbeResults);

/// <summary>
/// Thread-safe registry of <see cref="INoeProviderAdapter"/> instances keyed by <see cref="ProviderInstanceId"/> (E09).
/// Tracks probed <see cref="ProbeResult"/> and <see cref="ProviderCapabilities"/> across all 7 <see cref="HarnessParity"/>
/// entries (keeping OpenCode v1 and v2 strictly distinct) and performs fail-closed startup validation (Astra L06).
/// </summary>
public sealed class ProviderCapabilityRegistry : IProviderCapabilityRegistry
{
    private readonly Lock _gate = new();
    private readonly Dictionary<ProviderInstanceId, Entry> _entries = [];
    private readonly TimeProvider _timeProvider;

    public ProviderCapabilityRegistry(TimeProvider? timeProvider = null)
    {
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    public NoeResult<ProviderRegistration> Register(INoeProviderAdapter adapter)
    {
        ArgumentNullException.ThrowIfNull(adapter);

        var generation = adapter.Generation;
        if (generation is null)
        {
            return NoeResult<ProviderRegistration>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Adapter '{adapter.InstanceId}' did not report a ProviderGeneration.");
        }

        if (ProviderGeneration.KindOf(generation.Parity) != generation.Kind)
        {
            return NoeResult<ProviderRegistration>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Adapter '{adapter.InstanceId}' claims contradictory ProviderKind '{generation.Kind}' for parity '{generation.Parity}'.");
        }

        lock (_gate)
        {
            if (_entries.ContainsKey(adapter.InstanceId))
            {
                return NoeResult<ProviderRegistration>.Failure(
                    NoeErrorCode.Conflict,
                    $"Provider instance '{adapter.InstanceId}' is already registered.");
            }

            var registration = new ProviderRegistration(
                adapter.InstanceId,
                generation,
                adapter.Capabilities,
                _timeProvider.GetUtcNow());
            _entries[adapter.InstanceId] = new Entry(adapter, registration, Probe: null);
            return NoeResult<ProviderRegistration>.Success(registration);
        }
    }

    /// <summary>Records the latest probed generation and capabilities for a registered provider instance.</summary>
    public NoeResult<ProviderRegistration> RecordProbe(ProbeResult probeResult)
    {
        ArgumentNullException.ThrowIfNull(probeResult);

        if (probeResult.Generation is { } gen && ProviderGeneration.KindOf(gen.Parity) != gen.Kind)
        {
            return NoeResult<ProviderRegistration>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Probe for '{probeResult.InstanceId}' claims contradictory ProviderKind '{gen.Kind}' for parity '{gen.Parity}'.");
        }

        lock (_gate)
        {
            if (!_entries.TryGetValue(probeResult.InstanceId, out var existing))
            {
                return NoeResult<ProviderRegistration>.Failure(
                    NoeErrorCode.NotFound,
                    $"Provider instance '{probeResult.InstanceId}' is not registered.");
            }

            if (probeResult.Generation is { } probedGen
                && probedGen.Parity != existing.Registration.Generation.Parity)
            {
                return NoeResult<ProviderRegistration>.Failure(
                    NoeErrorCode.ValidationFailed,
                    $"Probe for '{probeResult.InstanceId}' attempted to change parity from '{existing.Registration.Generation.Parity}' to '{probedGen.Parity}'.");
            }

            var updatedGeneration = probeResult.Generation ?? existing.Registration.Generation;
            var updatedRegistration = existing.Registration with
            {
                Generation = updatedGeneration,
                Capabilities = probeResult.Capabilities,
            };

            _entries[probeResult.InstanceId] = existing with
            {
                Registration = updatedRegistration,
                Probe = probeResult,
            };

            return NoeResult<ProviderRegistration>.Success(updatedRegistration);
        }
    }

    /// <summary>Probes every registered adapter and records its latest <see cref="ProbeResult"/>.</summary>
    public async Task<IReadOnlyList<ProbeResult>> ProbeAllAsync(CancellationToken ct)
    {
        INoeProviderAdapter[] adapters;
        lock (_gate)
        {
            adapters = _entries.Values
                .OrderBy(e => e.Registration.InstanceId)
                .Select(e => e.Adapter)
                .ToArray();
        }

        var results = new List<ProbeResult>(adapters.Length);
        foreach (var adapter in adapters)
        {
            var probe = await adapter.ProbeAsync(ct).ConfigureAwait(false);
            var recorded = RecordProbe(probe);
            if (!recorded.IsSuccess)
            {
                var rejected = new ProbeResult(
                    adapter.InstanceId,
                    ProbeStatus.NotThisProvider,
                    Generation: null,
                    ProviderCapabilities.None,
                    probe.ProbedAt,
                    [.. probe.Diagnostics, recorded.Error?.Message ?? "Probe result rejected by registry."]);
                RecordProbe(rejected);
                results.Add(rejected);
            }
            else
            {
                results.Add(probe);
            }
        }

        return results;
    }

    public INoeProviderAdapter? Get(ProviderInstanceId instanceId)
    {
        lock (_gate)
        {
            return _entries.TryGetValue(instanceId, out var entry) ? entry.Adapter : null;
        }
    }

    public ProbeResult? GetProbe(ProviderInstanceId instanceId)
    {
        lock (_gate)
        {
            return _entries.TryGetValue(instanceId, out var entry) ? entry.Probe : null;
        }
    }

    public IReadOnlyList<ProviderRegistration> List()
    {
        lock (_gate)
        {
            return _entries.Values
                .Select(e => e.Registration)
                .OrderBy(r => r.InstanceId)
                .ToImmutableArray();
        }
    }

    /// <inheritdoc />
    public IReadOnlyDictionary<HarnessParity, IReadOnlyList<ProviderRegistration>> ListParityGenerations()
    {
        lock (_gate)
        {
            var map = new Dictionary<HarnessParity, IReadOnlyList<ProviderRegistration>>(ProviderGeneration.ParityEntries.Count);
            foreach (var parity in ProviderGeneration.ParityEntries)
            {
                var matches = _entries.Values
                    .Where(e => e.Registration.Generation.Parity == parity)
                    .Select(e => e.Registration)
                    .OrderBy(r => r.InstanceId)
                    .ToImmutableArray();
                map[parity] = matches;
            }

            return map;
        }
    }

    /// <summary>Returns the full 7-entry harness parity matrix for U07 dashboard tile #8 and <c>noe doctor</c>.</summary>
    public IReadOnlyList<HarnessParityMatrixEntry> GetParityMatrix()
    {
        lock (_gate)
        {
            var matrix = new List<HarnessParityMatrixEntry>(ProviderGeneration.ParityEntries.Count);
            foreach (var parity in ProviderGeneration.ParityEntries)
            {
                var matchingEntries = _entries.Values
                    .Where(e => e.Registration.Generation.Parity == parity)
                    .OrderBy(e => e.Registration.InstanceId)
                    .ToArray();
                var registrations = matchingEntries.Select(e => e.Registration).ToImmutableArray();
                var probes = matchingEntries.Where(e => e.Probe is not null).Select(e => e.Probe!).ToImmutableArray();
                var usableCount = probes.Count(p => p.IsUsable);

                matrix.Add(new HarnessParityMatrixEntry(
                    Parity: parity,
                    Kind: ProviderGeneration.KindOf(parity),
                    Protocol: ProviderGeneration.ProtocolOf(parity),
                    Covered: registrations.Length > 0,
                    RegisteredCount: registrations.Length,
                    UsableCount: usableCount,
                    Registrations: registrations,
                    ProbeResults: probes));
            }

            return matrix;
        }
    }

    /// <inheritdoc />
    public ReferenceValidationReport ValidateReferences(
        IReadOnlyList<ContractsModelProfile> profiles,
        IReadOnlyList<ContractsSpecialistProfileRef> specialists)
    {
        ArgumentNullException.ThrowIfNull(profiles);
        ArgumentNullException.ThrowIfNull(specialists);

        var issues = new List<ReferenceValidationIssue>();
        var registrations = SnapshotRegistrations();
        ValidateRegistrationConsistency(registrations, issues);

        var profileById = new Dictionary<string, List<ContractsModelProfile>>(StringComparer.OrdinalIgnoreCase);
        foreach (var profile in profiles)
        {
            if (!profileById.TryGetValue(profile.ProfileId, out var list))
            {
                list = [];
                profileById[profile.ProfileId] = list;
            }
            list.Add(profile);

            if (!registrations.TryGetValue(profile.Provider, out var reg))
            {
                issues.Add(new ReferenceValidationIssue(
                    profile.ProfileId,
                    ReferenceIssueKind.UnknownProvider,
                    $"Model profile '{profile.ProfileId}@v{profile.Version}' references unregistered provider instance '{profile.Provider}'."));
                continue;
            }

            var missing = reg.Capabilities.Missing(profile.RequiredCapabilities);
            if (missing != ProviderCapabilities.None)
            {
                issues.Add(new ReferenceValidationIssue(
                    profile.ProfileId,
                    ReferenceIssueKind.MissingCapability,
                    $"Provider instance '{profile.Provider}' is missing capabilities [{missing}] required by profile '{profile.ProfileId}@v{profile.Version}'."));
            }
        }

        foreach (var specialist in specialists)
        {
            if (!profileById.TryGetValue(specialist.Profile.ProfileId, out var candidates))
            {
                issues.Add(new ReferenceValidationIssue(
                    specialist.SpecialistName,
                    ReferenceIssueKind.UnknownProfile,
                    $"Specialist '{specialist.SpecialistName}' references unknown model profile '{specialist.Profile.ProfileId}'."));
                continue;
            }

            var exact = candidates.FirstOrDefault(p => p.Version == specialist.Profile.Version);
            if (exact is null)
            {
                issues.Add(new ReferenceValidationIssue(
                    specialist.SpecialistName,
                    ReferenceIssueKind.ProfileVersionMismatch,
                    $"Specialist '{specialist.SpecialistName}' pins profile '{specialist.Profile.ProfileId}@v{specialist.Profile.Version}', which is not registered."));
                continue;
            }

            if (registrations.TryGetValue(exact.Provider, out var reg))
            {
                var missing = reg.Capabilities.Missing(specialist.RequiredCapabilities);
                if (missing != ProviderCapabilities.None)
                {
                    issues.Add(new ReferenceValidationIssue(
                        specialist.SpecialistName,
                        ReferenceIssueKind.MissingCapability,
                        $"Provider instance '{exact.Provider}' is missing capabilities [{missing}] required by specialist '{specialist.SpecialistName}'."));
                }
            }
        }

        return new ReferenceValidationReport(issues);
    }

    /// <summary>
    /// Fail-closed startup validation against E04's <see cref="ModelProfileRegistry"/> (Astra L06):
    /// rejects specialists referencing unknown profiles (e.g. legacy <c>"standard"</c>), enabled profiles
    /// bound to unregistered <see cref="ProviderInstanceId"/>s (when <paramref name="strictInstances"/> is true),
    /// and any adapter claiming contradictory <see cref="ProviderKind"/> vs <see cref="HarnessParity"/>.
    /// </summary>
    public ReferenceValidationReport ValidateStartupReferences(
        ModelProfileRegistry modelProfiles,
        IReadOnlyDictionary<string, string> specialistProfileRefs,
        IReadOnlyDictionary<string, ProviderInstanceId>? profileInstanceBindings = null,
        bool strictInstances = true)
    {
        ArgumentNullException.ThrowIfNull(modelProfiles);
        ArgumentNullException.ThrowIfNull(specialistProfileRefs);

        var issues = new List<ReferenceValidationIssue>();
        var registrations = SnapshotRegistrations();
        ValidateRegistrationConsistency(registrations, issues);

        foreach (var (specialist, profileName) in specialistProfileRefs)
        {
            if (string.IsNullOrWhiteSpace(profileName) || !modelProfiles.TryGet(profileName, out _))
            {
                issues.Add(new ReferenceValidationIssue(
                    specialist,
                    ReferenceIssueKind.UnknownProfile,
                    $"Specialist '{specialist}' references unknown model profile '{profileName}'."));
            }
        }

        if (profileInstanceBindings is not null)
        {
            foreach (var (profileName, instanceId) in profileInstanceBindings)
            {
                var knownProfile = !string.IsNullOrWhiteSpace(profileName) && modelProfiles.TryGet(profileName, out _);
                if (!knownProfile)
                {
                    issues.Add(new ReferenceValidationIssue(
                        profileName,
                        ReferenceIssueKind.UnknownProfile,
                        $"Binding references unknown model profile '{profileName}'."));
                }

                if (strictInstances && !registrations.ContainsKey(instanceId))
                {
                    issues.Add(new ReferenceValidationIssue(
                        profileName,
                        ReferenceIssueKind.UnknownProvider,
                        knownProfile
                            ? $"Model profile '{profileName}' references unregistered provider instance '{instanceId}'."
                            : $"Binding for '{profileName}' references unregistered provider instance '{instanceId}'."));
                }
            }
        }

        return new ReferenceValidationReport(issues);
    }

    private Dictionary<ProviderInstanceId, ProviderRegistration> SnapshotRegistrations()
    {
        lock (_gate)
        {
            return _entries.ToDictionary(kv => kv.Key, kv => kv.Value.Registration);
        }
    }

    private static void ValidateRegistrationConsistency(
        IReadOnlyDictionary<ProviderInstanceId, ProviderRegistration> registrations,
        List<ReferenceValidationIssue> issues)
    {
        foreach (var (id, reg) in registrations)
        {
            if (ProviderGeneration.KindOf(reg.Generation.Parity) != reg.Generation.Kind)
            {
                issues.Add(new ReferenceValidationIssue(
                    id.Value,
                    ReferenceIssueKind.UnknownProvider,
                    $"Provider instance '{id}' claims contradictory ProviderKind '{reg.Generation.Kind}' for parity '{reg.Generation.Parity}'."));
            }
        }
    }

    private sealed record Entry(
        INoeProviderAdapter Adapter,
        ProviderRegistration Registration,
        ProbeResult? Probe);
}
