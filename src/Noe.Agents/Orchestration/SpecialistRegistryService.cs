using System.Collections.Concurrent;
using Noe.Abstractions.Agents;
using Noe.Agents.BuiltIn;
using Noe.Agents.Presets;
using Noe.Contracts.Agents;
using Noe.Primitives;
using Noe.Providers.Profiles;
using ContractRole = Noe.Contracts.Agents.SpecialistRole;

namespace Noe.Agents.Orchestration;

/// <summary>
/// Optional override layer loaded from project or block YAML/Markdown documents.
/// </summary>
public sealed record SpecialistOverrideLayer(
    string SpecialistKey,
    string Markdown,
    OverrideScope Scope,
    bool TrustedApproval = false);

/// <summary>
/// Optional custom specialist definition document loaded alongside the built-in contracts.
/// </summary>
public sealed record CustomSpecialistDefinition(
    string Name,
    string Markdown,
    PresetOrigin Origin = PresetOrigin.Project);

/// <summary>
/// Startup options for <see cref="SpecialistRegistryService"/>.
/// </summary>
public sealed class SpecialistRegistryOptions
{
    public IReadOnlyList<CustomSpecialistDefinition> CustomSpecialists { get; init; } = [];
    public IReadOnlyList<SpecialistOverrideLayer> Overrides { get; init; } = [];
    public IReadOnlySet<string> KnownSkills { get; init; } = new HashSet<string>(StringComparer.Ordinal);
}

/// <summary>
/// Startup-validated registry of built-in and custom specialist contracts (packet A02, Astra L06).
/// Loads <see cref="BuiltInSpecialists"/> via <see cref="SpecialistPresetParser"/>, validates every
/// profile reference against <see cref="ModelProfileRegistry"/> at startup, enforces persona-free
/// contracts, and requires trusted approval before widening <c>canEditRepo</c> from <c>false</c> to <c>true</c>.
/// </summary>
public sealed class SpecialistRegistryService : ISpecialistRegistry
{
    public const int DefaultReviewToCodingMaxReturns = 2;
    public const int DefaultGatesToCodingMaxReturns = 3;

    private readonly Lock _registryLock = new();
    private readonly SpecialistPresetParser _parser;
    private readonly ModelProfileRegistry _modelProfiles;
    private readonly ConcurrentDictionary<string, SpecialistPreset> _presets = new(StringComparer.OrdinalIgnoreCase);
    private readonly ConcurrentDictionary<string, SpecialistContract> _contracts = new(StringComparer.OrdinalIgnoreCase);
    private readonly HashSet<string> _knownProfiles;
    private readonly HashSet<string> _knownSkills;

    public SpecialistRegistryService(
        ModelProfileRegistry modelProfiles,
        SpecialistRegistryOptions? options = null)
    {
        ArgumentNullException.ThrowIfNull(modelProfiles);
        _modelProfiles = modelProfiles;
        _knownProfiles = new HashSet<string>(
            modelProfiles.Profiles.Select(p => p.Name),
            StringComparer.OrdinalIgnoreCase);
        _knownSkills = options?.KnownSkills is { } skills
            ? new HashSet<string>(skills, StringComparer.OrdinalIgnoreCase)
            : new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        _parser = new SpecialistPresetParser(_knownProfiles);
        Initialize(options);
    }

    /// <summary>Creates a registry wired to the default built-in <see cref="ModelProfileRegistry"/>.</summary>
    public static SpecialistRegistryService CreateDefault(
        TimeProvider? timeProvider = null,
        SpecialistRegistryOptions? options = null)
    {
        var time = timeProvider ?? TimeProvider.System;
        var wire = EndpointWireCatalog.CreateDefault();
        var pricing = VersionedPricingCatalog.CreateDefault(new Noe.Providers.Routing.DeepSeekPeakSchedule());
        var asOf = DateOnly.FromDateTime(time.GetUtcNow().UtcDateTime);
        var registry = ModelProfileRegistry.CreateBuiltIn(wire, pricing, asOf);
        return new SpecialistRegistryService(registry, options);
    }

    public ModelProfileRegistry ModelProfiles => _modelProfiles;

    public IReadOnlyList<SpecialistContract> ListSpecialists() =>
        _contracts.Values
            .OrderBy(c => c.SpecialistKey, StringComparer.Ordinal)
            .ToArray();

    public SpecialistContract? GetSpecialist(string specialistKey)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(specialistKey);
        return _contracts.TryGetValue(specialistKey, out var contract) ? contract : null;
    }

    public SpecialistPreset? GetPreset(string specialistKey)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(specialistKey);
        return _presets.TryGetValue(specialistKey, out var preset) ? preset : null;
    }

    public IReadOnlyList<SpecialistContract> GetByRole(ContractRole role) =>
        _contracts.Values
            .Where(c => c.Role == role)
            .OrderBy(c => c.SpecialistKey, StringComparer.Ordinal)
            .ToArray();

    public NoeResult<bool> ValidateReferences(IReadOnlySet<string> knownProfiles, IReadOnlySet<string> knownSkills)
    {
        ArgumentNullException.ThrowIfNull(knownProfiles);
        ArgumentNullException.ThrowIfNull(knownSkills);

        var errors = new List<string>();
        foreach (var contract in _contracts.Values.OrderBy(c => c.SpecialistKey, StringComparer.Ordinal))
        {
            if (!knownProfiles.Contains(contract.ProfileRef))
                errors.Add($"Specialist '{contract.SpecialistKey}' references unknown profile '{contract.ProfileRef}'.");

            if (contract.EscalationProfileRef is { } escalation && !knownProfiles.Contains(escalation))
                errors.Add($"Specialist '{contract.SpecialistKey}' references unknown escalation profile '{escalation}'.");

            foreach (var tool in contract.AllowedTools)
            {
                if (tool.StartsWith("skill:", StringComparison.OrdinalIgnoreCase))
                {
                    var skillName = tool["skill:".Length..];
                    if (!knownSkills.Contains(skillName))
                        errors.Add($"Specialist '{contract.SpecialistKey}' references unknown skill '{skillName}'.");
                }
            }
        }

        return errors.Count == 0
            ? NoeResult<bool>.Success(true)
            : NoeResult<bool>.Failure(NoeErrorCode.ValidationFailed, string.Join("; ", errors));
    }

    /// <summary>
    /// Parses and applies a project or block override document to an existing specialist.
    /// Rejects persona language, unknown model profiles, and widening <c>canEditRepo</c> from
    /// <c>false</c> to <c>true</c> without <paramref name="trustedApproval"/>.
    /// </summary>
    public NoeResult<SpecialistContract> ApplyOverride(
        string specialistKey,
        string overrideMarkdown,
        OverrideScope scope,
        bool trustedApproval = false)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(specialistKey);
        ArgumentNullException.ThrowIfNull(overrideMarkdown);

        lock (_registryLock)
        {
            if (!_presets.TryGetValue(specialistKey, out var current))
            {
                return NoeResult<SpecialistContract>.Failure(
                    NoeErrorCode.NotFound,
                    $"Specialist '{specialistKey}' is not registered.");
            }

            var parsedOverride = _parser.ParseOverride(overrideMarkdown, scope, trustedApproval);
            if (!parsedOverride.IsSuccess)
            {
                return FailFromPresetErrors<SpecialistContract>(parsedOverride.Errors);
            }

            var merged = _parser.Merge(current, parsedOverride.Value!);
            if (!merged.IsSuccess)
            {
                return FailFromPresetErrors<SpecialistContract>(merged.Errors);
            }

            var contract = ToContract(merged.Value!);
            _presets[specialistKey] = merged.Value!;
            _contracts[specialistKey] = contract;
            return NoeResult<SpecialistContract>.Success(contract);
        }
    }

    /// <summary>
    /// Parses, validates, and registers a custom specialist preset document.
    /// </summary>
    public NoeResult<SpecialistContract> RegisterCustom(
        string name,
        string markdown,
        PresetOrigin origin = PresetOrigin.Project)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(name);
        ArgumentNullException.ThrowIfNull(markdown);

        var parsed = _parser.Parse(name, markdown, origin);
        if (!parsed.IsSuccess)
        {
            return FailFromPresetErrors<SpecialistContract>(parsed.Errors);
        }

        var contract = ToContract(parsed.Value!);
        lock (_registryLock)
        {
            if (!_presets.TryAdd(name, parsed.Value!))
            {
                return NoeResult<SpecialistContract>.Failure(
                    NoeErrorCode.Conflict,
                    $"{PresetErrorCodes.DuplicatePreset}: Specialist '{name}' is already registered.");
            }

            _contracts[name] = contract;
        }

        return NoeResult<SpecialistContract>.Success(contract);
    }

    private void Initialize(SpecialistRegistryOptions? options)
    {
        var loaded = new Dictionary<string, SpecialistPreset>(StringComparer.OrdinalIgnoreCase);
        var errors = new List<PresetError>();

        // 1. Load and validate all built-in specialists (pm, coding, qa, review).
        foreach (var builtIn in _parser.LoadBuiltIns())
        {
            loaded[builtIn.Name] = builtIn;
        }

        // 2. Load optional custom specialist definitions.
        if (options?.CustomSpecialists is { Count: > 0 } customList)
        {
            foreach (var custom in customList)
            {
                var parsed = _parser.Parse(custom.Name, custom.Markdown, custom.Origin);
                if (!parsed.IsSuccess)
                {
                    errors.AddRange(parsed.Errors.Select(e => e with { Message = $"{custom.Name}: {e.Message}" }));
                    continue;
                }

                if (loaded.ContainsKey(custom.Name))
                {
                    errors.Add(new(PresetErrorCodes.DuplicatePreset, $"Specialist '{custom.Name}' is defined twice.", "name"));
                    continue;
                }

                loaded[custom.Name] = parsed.Value!;
            }
        }

        if (errors.Count > 0)
            throw new SpecialistPresetValidationException(errors);

        // 3. Apply optional project/block overrides grouped per specialist (project before block).
        if (options?.Overrides is { Count: > 0 } overrideList)
        {
            foreach (var group in overrideList.GroupBy(o => o.SpecialistKey, StringComparer.OrdinalIgnoreCase))
            {
                if (!loaded.TryGetValue(group.Key, out var basePreset))
                {
                    errors.Add(new(PresetErrorCodes.InvalidName, $"Override targets unknown specialist '{group.Key}'.", "name"));
                    continue;
                }

                var parsedOverrides = new List<SpecialistPresetOverride>();
                foreach (var layer in group)
                {
                    var parsed = _parser.ParseOverride(layer.Markdown, layer.Scope, layer.TrustedApproval);
                    if (!parsed.IsSuccess)
                    {
                        errors.AddRange(parsed.Errors.Select(e => e with { Message = $"{group.Key}: {e.Message}" }));
                    }
                    else
                    {
                        parsedOverrides.Add(parsed.Value!);
                    }
                }

                if (parsedOverrides.Count > 0)
                {
                    var merged = _parser.Merge(basePreset, parsedOverrides);
                    if (!merged.IsSuccess)
                    {
                        errors.AddRange(merged.Errors.Select(e => e with { Message = $"{group.Key}: {e.Message}" }));
                    }
                    else
                    {
                        loaded[group.Key] = merged.Value!;
                    }
                }
            }
        }

        if (errors.Count > 0)
            throw new SpecialistPresetValidationException(errors);

        // 4. Final startup validation against model profile registry (Astra L06).
        _parser.EnsureValid(loaded.Values);

        foreach (var (key, preset) in loaded)
        {
            _presets[key] = preset;
            _contracts[key] = ToContract(preset);
        }

        // Verify escalation profile refs as well.
        var refCheck = ValidateReferences(_knownProfiles, _knownSkills);
        if (!refCheck.IsSuccess)
        {
            throw new SpecialistPresetValidationException(
            [
                new PresetError(PresetErrorCodes.UnknownModelProfile, refCheck.Error.Message, "defaultModelProfile")
            ]);
        }
    }

    private SpecialistContract ToContract(SpecialistPreset preset)
    {
        var role = MapRole(preset.Role);
        var escalationProfile = ResolveEscalationProfile(role);
        var allowedTools = BuildAllowedTools(preset, role);
        var writePaths = BuildAllowedWritePaths(preset, role);
        var maxReturns = role switch
        {
            ContractRole.Review => DefaultReviewToCodingMaxReturns,
            ContractRole.Qa => DefaultGatesToCodingMaxReturns,
            ContractRole.Coding => DefaultGatesToCodingMaxReturns,
            _ => DefaultReviewToCodingMaxReturns,
        };

        return new SpecialistContract(
            specialistKey: preset.Name,
            role: role,
            profileRef: preset.DefaultModelProfile,
            escalationProfileRef: escalationProfile,
            allowedTools: allowedTools,
            allowedWritePaths: writePaths,
            requiresWorktreeLease: preset.CanEditRepo,
            outputPorts: preset.Ports,
            maxReturns: maxReturns,
            maxCausationDepth: SpecialistContract.DefaultMaxCausationDepth,
            maxDepth: SpecialistContract.DefaultMaxSubagentDepth);
    }

    private string? ResolveEscalationProfile(ContractRole role)
    {
        var candidate = role switch
        {
            ContractRole.Pm => BuiltInModelProfiles.FrontierPlan,
            ContractRole.Review => BuiltInModelProfiles.FrontierReview,
            _ => null,
        };

        return candidate is not null && _knownProfiles.Contains(candidate) ? candidate : null;
    }

    private static IReadOnlyList<string> BuildAllowedTools(SpecialistPreset preset, ContractRole role)
    {
        var tools = new List<string> { "read_file", "search_files" };
        if (preset.CanEditRepo)
        {
            tools.Add("write_file");
            tools.Add("edit_file");
            tools.Add("run_focused_tests");
        }
        else if (role == ContractRole.Pm)
        {
            tools.Add("drive_write_notes");
        }

        if (preset.SubAgentsEnabled)
        {
            tools.Add("fan_out");
        }

        return tools;
    }

    private static IReadOnlyList<string> BuildAllowedWritePaths(SpecialistPreset preset, ContractRole role)
    {
        if (preset.CanEditRepo)
            return ["**"];
        if (role == ContractRole.Pm)
            return ["NOTES.md"];
        return [];
    }

    public static ContractRole MapRole(string roleName) => roleName.ToLowerInvariant() switch
    {
        SpecialistRoles.Pm => ContractRole.Pm,
        SpecialistRoles.Coding => ContractRole.Coding,
        SpecialistRoles.Qa => ContractRole.Qa,
        SpecialistRoles.Review => ContractRole.Review,
        _ => ContractRole.Custom,
    };

    private static NoeResult<T> FailFromPresetErrors<T>(IReadOnlyList<PresetError> errors)
    {
        var code = errors.Any(e => e.Code == PresetErrorCodes.CapabilityEscalation)
            ? NoeErrorCode.PolicyDenied
            : NoeErrorCode.ValidationFailed;
        return NoeResult<T>.Failure(code, string.Join("; ", errors));
    }
}
