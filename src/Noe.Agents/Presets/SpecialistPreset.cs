namespace Noe.Agents.Presets;

/// <summary>How much of the work item's source a specialist receives in its first prompt.</summary>
public enum PresetSourceMode
{
    /// <summary>Body, labels and comments.</summary>
    Full,

    /// <summary>Kind, number, title, address and labels only.</summary>
    Summary,
}

/// <summary>Where a preset document came from.</summary>
public enum PresetOrigin
{
    BuiltIn,
    Workspace,
    Project,
}

/// <summary>Where an override comes from. Project overrides apply before block overrides.</summary>
public enum OverrideScope
{
    Project,
    Block,
}

/// <summary>
/// A persona-free functional specialist contract: what a specialist may touch, which ports it can take,
/// which declared output fields it may return, and which model profile it starts on.
/// </summary>
public sealed record SpecialistPreset
{
    public required string Name { get; init; }
    public required string DisplayName { get; init; }
    public required string Role { get; init; }
    public required string Description { get; init; }
    public required bool CanEditRepo { get; init; }
    public required IReadOnlyList<string> Ports { get; init; }
    public IReadOnlyList<string> Outputs { get; init; } = [];
    public required string DefaultModelProfile { get; init; }
    public bool SubAgentsEnabled { get; init; }
    public bool PreferParallelFlash { get; init; }
    public PresetSourceMode Source { get; init; } = PresetSourceMode.Full;

    /// <summary>The Markdown body after the front matter: the functional task contract.</summary>
    public required string Prompt { get; init; }

    /// <summary>Lowercase hex SHA-256 of the source document, or of the base digest plus applied override digests.</summary>
    public required string ContentDigest { get; init; }

    public PresetOrigin Origin { get; init; } = PresetOrigin.BuiltIn;

    /// <summary>Digests of the overrides merged into this preset, in application order.</summary>
    public IReadOnlyList<string> OverrideDigests { get; init; } = [];
}

/// <summary>
/// A block or project override of a preset. Every field is optional. Overrides are monotonic:
/// the prompt is only appended to, outputs are only added to, and <see cref="CanEditRepo"/> can only be
/// widened from <c>false</c> to <c>true</c> when <see cref="TrustedApproval"/> is set by a trusted actor.
/// </summary>
public sealed record SpecialistPresetOverride
{
    public required OverrideScope Scope { get; init; }

    /// <summary>Set only by a trusted approval path (never from repository content).</summary>
    public bool TrustedApproval { get; init; }

    public string? DisplayName { get; init; }
    public string? Description { get; init; }
    public bool? CanEditRepo { get; init; }
    public IReadOnlyList<string>? Ports { get; init; }
    public IReadOnlyList<string>? Outputs { get; init; }
    public string? DefaultModelProfile { get; init; }
    public bool? SubAgentsEnabled { get; init; }
    public bool? PreferParallelFlash { get; init; }
    public PresetSourceMode? Source { get; init; }
    public string? AdditionalInstructions { get; init; }

    /// <summary>SHA-256 of the override document when parsed; computed canonically when null.</summary>
    public string? ContentDigest { get; init; }
}

/// <summary>One validation or parse problem. <see cref="Field"/> names the front-matter key when known.</summary>
public sealed record PresetError(string Code, string Message, string? Field = null)
{
    public override string ToString() => Field is null ? $"{Code}: {Message}" : $"{Code} ({Field}): {Message}";
}

public static class PresetErrorCodes
{
    public const string TooLarge = "preset.too_large";
    public const string MissingFrontMatter = "preset.front_matter.missing";
    public const string UnterminatedFrontMatter = "preset.front_matter.unterminated";
    public const string InvalidYaml = "preset.yaml.invalid";
    public const string NotAMapping = "preset.yaml.not_mapping";
    public const string UnknownKey = "preset.key.unknown";
    public const string DuplicateKey = "preset.key.duplicate";
    public const string MissingField = "preset.field.missing";
    public const string InvalidField = "preset.field.invalid";
    public const string MissingPrompt = "preset.prompt.missing";
    public const string InvalidName = "preset.name.invalid";
    public const string InvalidPort = "preset.port.invalid";
    public const string DuplicatePort = "preset.port.duplicate";
    public const string MissingRequiredPort = "preset.port.required_missing";
    public const string InvalidOutput = "preset.output.invalid";
    public const string UnknownModelProfile = "preset.model_profile.unknown";
    public const string PersonaLanguage = "preset.persona";
    public const string CapabilityEscalation = "preset.override.capability_escalation";
    public const string DuplicatePreset = "preset.duplicate";
}

/// <summary>The outcome of parsing, merging or validating a preset.</summary>
public sealed record PresetParseResult<T>(T? Value, IReadOnlyList<PresetError> Errors)
    where T : class
{
    public bool IsSuccess => Value is not null && Errors.Count == 0;

    public static PresetParseResult<T> Ok(T value) => new(value, []);

    public static PresetParseResult<T> Fail(IReadOnlyList<PresetError> errors) => new(null, errors);
}

/// <summary>Thrown at startup when a built-in or custom specialist references an unknown profile or breaks its contract.</summary>
public sealed class SpecialistPresetValidationException(IReadOnlyList<PresetError> errors)
    : Exception("Specialist preset validation failed: " + string.Join("; ", errors))
{
    public IReadOnlyList<PresetError> Errors { get; } = errors;
}

/// <summary>The functional roles Noe ships and the ports each must keep, whatever overrides say.</summary>
public static class SpecialistRoles
{
    public const string Pm = "pm";
    public const string Coding = "coding";
    public const string Qa = "qa";
    public const string Review = "review";

    private static readonly Dictionary<string, string[]> Required = new(StringComparer.Ordinal)
    {
        [Pm] = ["ready", "needs_input", "split"],
        [Coding] = ["pr_ready", "rework_done", "blocked"],
        [Qa] = ["pass", "fail", "blocked"],
        [Review] = ["pass", "rework"],
    };

    public static IReadOnlyCollection<string> Known => Required.Keys;

    /// <summary>The ports a role must declare; empty for a custom role.</summary>
    public static IReadOnlyList<string> RequiredPorts(string role) =>
        Required.TryGetValue(role, out var ports) ? ports : [];
}
