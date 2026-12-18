using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Noe.Agents.BuiltIn;
using SharpYaml;
using SharpYaml.Events;

namespace Noe.Agents.Presets;

/// <summary>
/// Parses specialist preset documents (Markdown with YAML front matter), merges block and project overrides
/// monotonically, and validates ports and model-profile references against a startup allowlist (Astra L06).
/// </summary>
public sealed partial class SpecialistPresetParser
{
    public const int MaxDocumentBytes = 64 * 1024;
    private const int MaxDisplayName = 64;
    private const int MaxDescription = 512;

    private static readonly string[] PresetKeys =
    [
        "displayName", "role", "description", "canEditRepo", "ports", "outputs",
        "defaultModelProfile", "subAgentsEnabled", "preferParallelFlash", "source",
    ];

    private static readonly string[] OverrideKeys =
    [
        "displayName", "description", "canEditRepo", "ports", "outputs",
        "defaultModelProfile", "subAgentsEnabled", "preferParallelFlash", "source",
    ];

    /// <summary>Output field names the structured port contract reserves for itself.</summary>
    public static IReadOnlyList<string> ReservedOutputFields { get; } = ["port", "summary", "problem", "fault", "question"];

    private readonly HashSet<string> modelProfiles;

    public SpecialistPresetParser(IEnumerable<string> modelProfileAllowlist)
    {
        ArgumentNullException.ThrowIfNull(modelProfileAllowlist);
        modelProfiles = new HashSet<string>(modelProfileAllowlist, StringComparer.Ordinal);
    }

    public IReadOnlySet<string> ModelProfiles => modelProfiles;

    /// <summary>Lowercase hex SHA-256 of the UTF-8 bytes of <paramref name="content"/>.</summary>
    public static string ComputeDigest(string content) =>
        Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(content)));

    public PresetParseResult<SpecialistPreset> Parse(string name, string markdown, PresetOrigin origin = PresetOrigin.BuiltIn)
    {
        ArgumentNullException.ThrowIfNull(name);
        ArgumentNullException.ThrowIfNull(markdown);
        var errors = new List<PresetError>();
        if (!Split(markdown, requireFrontMatter: true, errors, out var frontMatter, out var body))
            return PresetParseResult<SpecialistPreset>.Fail(errors);
        var fields = ReadFrontMatter(frontMatter, PresetKeys, errors);
        if (fields is null) return PresetParseResult<SpecialistPreset>.Fail(errors);

        var reader = new FieldReader(fields, errors);
        var displayName = reader.Text("displayName", required: true);
        var role = reader.Text("role", required: true);
        var description = reader.Text("description", required: true);
        var canEditRepo = reader.Flag("canEditRepo", required: true);
        var ports = reader.List("ports", required: true);
        var outputs = reader.List("outputs", required: false);
        var profile = reader.Text("defaultModelProfile", required: true);
        var subAgents = reader.Flag("subAgentsEnabled", required: false);
        var parallel = reader.Flag("preferParallelFlash", required: false);
        var source = reader.Source("source");
        if (body.Length == 0) errors.Add(new(PresetErrorCodes.MissingPrompt, "The task contract after the front matter is empty."));
        if (errors.Count > 0) return PresetParseResult<SpecialistPreset>.Fail(errors);

        var preset = new SpecialistPreset
        {
            Name = name,
            DisplayName = displayName!,
            Role = role!,
            Description = description!,
            CanEditRepo = canEditRepo!.Value,
            Ports = ports!,
            Outputs = outputs ?? [],
            DefaultModelProfile = profile!,
            SubAgentsEnabled = subAgents ?? false,
            PreferParallelFlash = parallel ?? false,
            Source = source ?? PresetSourceMode.Full,
            Prompt = body,
            ContentDigest = ComputeDigest(markdown),
            Origin = origin,
        };
        var invalid = Validate(preset);
        return invalid.Count > 0 ? PresetParseResult<SpecialistPreset>.Fail(invalid) : PresetParseResult<SpecialistPreset>.Ok(preset);
    }

    /// <summary>
    /// Parses an override document. Front matter is optional; its keys are a subset of the preset keys
    /// (<c>role</c> cannot be overridden). The body becomes additional instructions.
    /// <paramref name="trustedApproval"/> must come from a trusted approval path, never from the document itself.
    /// </summary>
    public PresetParseResult<SpecialistPresetOverride> ParseOverride(string markdown, OverrideScope scope, bool trustedApproval = false)
    {
        ArgumentNullException.ThrowIfNull(markdown);
        var errors = new List<PresetError>();
        if (!Split(markdown, requireFrontMatter: false, errors, out var frontMatter, out var body))
            return PresetParseResult<SpecialistPresetOverride>.Fail(errors);
        var fields = ReadFrontMatter(frontMatter, OverrideKeys, errors);
        if (fields is null) return PresetParseResult<SpecialistPresetOverride>.Fail(errors);

        var reader = new FieldReader(fields, errors);
        var result = new SpecialistPresetOverride
        {
            Scope = scope,
            TrustedApproval = trustedApproval,
            DisplayName = reader.Text("displayName", required: false),
            Description = reader.Text("description", required: false),
            CanEditRepo = reader.Flag("canEditRepo", required: false),
            Ports = reader.List("ports", required: false),
            Outputs = reader.List("outputs", required: false),
            DefaultModelProfile = reader.Text("defaultModelProfile", required: false),
            SubAgentsEnabled = reader.Flag("subAgentsEnabled", required: false),
            PreferParallelFlash = reader.Flag("preferParallelFlash", required: false),
            Source = reader.Source("source"),
            AdditionalInstructions = body.Length == 0 ? null : body,
            ContentDigest = ComputeDigest(markdown),
        };
        if (result.DefaultModelProfile is { } named && !modelProfiles.Contains(named))
            errors.Add(UnknownProfile(named));
        return errors.Count > 0 ? PresetParseResult<SpecialistPresetOverride>.Fail(errors) : PresetParseResult<SpecialistPresetOverride>.Ok(result);
    }

    /// <summary>
    /// Applies project overrides, then block overrides (each group in the given order). Monotonic: the prompt is
    /// only appended to, outputs only grow, and <c>canEditRepo</c> widens only with a trusted approval.
    /// The merged preset is re-validated; any error fails the whole merge.
    /// </summary>
    public PresetParseResult<SpecialistPreset> Merge(SpecialistPreset preset, IEnumerable<SpecialistPresetOverride> overrides)
    {
        ArgumentNullException.ThrowIfNull(preset);
        ArgumentNullException.ThrowIfNull(overrides);
        var errors = new List<PresetError>();
        var current = preset;
        var digests = new List<string>(preset.OverrideDigests);
        var prompt = new StringBuilder(preset.Prompt);
        foreach (var layer in overrides.Select((o, i) => (o, i)).OrderBy(x => x.o.Scope).ThenBy(x => x.i).Select(x => x.o))
        {
            var canEdit = current.CanEditRepo;
            if (layer.CanEditRepo is { } wanted)
            {
                if (wanted && !current.CanEditRepo && !layer.TrustedApproval)
                    errors.Add(new(PresetErrorCodes.CapabilityEscalation,
                        $"A {Scope(layer.Scope)} override cannot grant repository edits to '{preset.Name}' without trusted approval.", "canEditRepo"));
                else canEdit = wanted;
            }

            if (layer.AdditionalInstructions is { Length: > 0 } extra)
                prompt.Append("\n\nAdditional instructions (").Append(Scope(layer.Scope)).Append("):\n").Append(extra.Trim());

            current = current with
            {
                DisplayName = layer.DisplayName ?? current.DisplayName,
                Description = layer.Description ?? current.Description,
                CanEditRepo = canEdit,
                Ports = layer.Ports ?? current.Ports,
                Outputs = layer.Outputs is null ? current.Outputs : [.. current.Outputs.Concat(layer.Outputs).Distinct(StringComparer.Ordinal)],
                DefaultModelProfile = layer.DefaultModelProfile ?? current.DefaultModelProfile,
                SubAgentsEnabled = layer.SubAgentsEnabled ?? current.SubAgentsEnabled,
                PreferParallelFlash = layer.PreferParallelFlash ?? current.PreferParallelFlash,
                Source = layer.Source ?? current.Source,
            };
            digests.Add(layer.ContentDigest ?? CanonicalDigest(layer));
        }

        if (errors.Count > 0) return PresetParseResult<SpecialistPreset>.Fail(errors);
        var merged = current with
        {
            Prompt = prompt.ToString(),
            OverrideDigests = digests,
            ContentDigest = digests.Count == preset.OverrideDigests.Count
                ? preset.ContentDigest
                : ComputeDigest(preset.ContentDigest + "\n" + string.Join("\n", digests.Skip(preset.OverrideDigests.Count))),
        };
        var invalid = Validate(merged);
        return invalid.Count > 0 ? PresetParseResult<SpecialistPreset>.Fail(invalid) : PresetParseResult<SpecialistPreset>.Ok(merged);
    }

    public PresetParseResult<SpecialistPreset> Merge(SpecialistPreset preset, params SpecialistPresetOverride[] overrides) =>
        Merge(preset, (IEnumerable<SpecialistPresetOverride>)overrides);

    /// <summary>Validates one preset: names, ports, required role ports, outputs, model profile, flags and persona-free text.</summary>
    public IReadOnlyList<PresetError> Validate(SpecialistPreset preset)
    {
        ArgumentNullException.ThrowIfNull(preset);
        var errors = new List<PresetError>();
        if (!PresetName().IsMatch(preset.Name))
            errors.Add(new(PresetErrorCodes.InvalidName, $"'{preset.Name}' is not a preset name (lowercase letters, digits, '-').", "name"));
        if (!PresetName().IsMatch(preset.Role))
            errors.Add(new(PresetErrorCodes.InvalidField, $"'{preset.Role}' is not a role name (lowercase letters, digits, '-').", "role"));
        if (string.IsNullOrWhiteSpace(preset.DisplayName) || preset.DisplayName.Length > MaxDisplayName)
            errors.Add(new(PresetErrorCodes.InvalidField, $"displayName must be 1–{MaxDisplayName} characters.", "displayName"));
        if (string.IsNullOrWhiteSpace(preset.Description) || preset.Description.Length > MaxDescription)
            errors.Add(new(PresetErrorCodes.InvalidField, $"description must be 1–{MaxDescription} characters.", "description"));
        if (string.IsNullOrWhiteSpace(preset.Prompt))
            errors.Add(new(PresetErrorCodes.MissingPrompt, "The task contract after the front matter is empty."));

        if (preset.Ports.Count == 0)
            errors.Add(new(PresetErrorCodes.InvalidPort, "At least one port is required.", "ports"));
        var seenPorts = new HashSet<string>(StringComparer.Ordinal);
        foreach (var port in preset.Ports)
        {
            if (!PortName().IsMatch(port))
                errors.Add(new(PresetErrorCodes.InvalidPort, $"'{port}' is not a port name (lowercase snake_case, at most 32 characters).", "ports"));
            else if (!seenPorts.Add(port))
                errors.Add(new(PresetErrorCodes.DuplicatePort, $"Port '{port}' is declared twice.", "ports"));
        }
        foreach (var required in SpecialistRoles.RequiredPorts(preset.Role))
            if (!seenPorts.Contains(required))
                errors.Add(new(PresetErrorCodes.MissingRequiredPort, $"Role '{preset.Role}' requires port '{required}'.", "ports"));

        var seenOutputs = new HashSet<string>(StringComparer.Ordinal);
        foreach (var output in preset.Outputs)
        {
            if (!OutputName().IsMatch(output))
                errors.Add(new(PresetErrorCodes.InvalidOutput, $"'{output}' is not an output field name.", "outputs"));
            else if (ReservedOutputFields.Contains(output, StringComparer.Ordinal))
                errors.Add(new(PresetErrorCodes.InvalidOutput, $"'{output}' is reserved by the port contract.", "outputs"));
            else if (!seenOutputs.Add(output))
                errors.Add(new(PresetErrorCodes.InvalidOutput, $"Output '{output}' is declared twice.", "outputs"));
        }

        if (!modelProfiles.Contains(preset.DefaultModelProfile))
            errors.Add(UnknownProfile(preset.DefaultModelProfile));
        if (preset.PreferParallelFlash && !preset.SubAgentsEnabled)
            errors.Add(new(PresetErrorCodes.InvalidField, "preferParallelFlash requires subAgentsEnabled: true.", "preferParallelFlash"));

        foreach (var (field, text) in new[] { ("displayName", preset.DisplayName), ("description", preset.Description), ("prompt", preset.Prompt) })
            if (PersonaLanguage().Match(text ?? "") is { Success: true } match)
                errors.Add(new(PresetErrorCodes.PersonaLanguage,
                    $"Specialist contracts are persona-free; remove '{match.Value}'. State the task, scope and output instead.", field));
        return errors;
    }

    /// <summary>
    /// Startup validation (Astra L06): every preset is valid, names are unique, and every profile reference
    /// resolves against the allowlist. Returns all problems; <see cref="EnsureValid"/> fails fast on them.
    /// </summary>
    public IReadOnlyList<PresetError> ValidateStartup(IEnumerable<SpecialistPreset> presets)
    {
        ArgumentNullException.ThrowIfNull(presets);
        var errors = new List<PresetError>();
        var names = new HashSet<string>(StringComparer.Ordinal);
        foreach (var preset in presets)
        {
            if (!names.Add(preset.Name))
                errors.Add(new(PresetErrorCodes.DuplicatePreset, $"Preset '{preset.Name}' is defined twice.", "name"));
            errors.AddRange(Validate(preset).Select(e => e with { Message = $"{preset.Name}: {e.Message}" }));
        }
        return errors;
    }

    public void EnsureValid(IEnumerable<SpecialistPreset> presets)
    {
        var errors = ValidateStartup(presets);
        if (errors.Count > 0) throw new SpecialistPresetValidationException(errors);
    }

    /// <summary>Parses and validates every built-in specialist; throws on any problem.</summary>
    public IReadOnlyList<SpecialistPreset> LoadBuiltIns()
    {
        var presets = new List<SpecialistPreset>();
        var errors = new List<PresetError>();
        foreach (var (name, markdown) in BuiltInSpecialists.All)
        {
            var parsed = Parse(name, markdown, PresetOrigin.BuiltIn);
            if (parsed.IsSuccess) presets.Add(parsed.Value!);
            else errors.AddRange(parsed.Errors.Select(e => e with { Message = $"{name}: {e.Message}" }));
        }
        if (errors.Count > 0) throw new SpecialistPresetValidationException(errors);
        EnsureValid(presets);
        return presets;
    }

    private PresetError UnknownProfile(string name) =>
        new(PresetErrorCodes.UnknownModelProfile,
            $"Model profile '{name}' is not defined. Known: {string.Join(", ", modelProfiles.Order(StringComparer.Ordinal))}.",
            "defaultModelProfile");

    private static string Scope(OverrideScope scope) => scope == OverrideScope.Project ? "project" : "block";

    private static string CanonicalDigest(SpecialistPresetOverride o)
    {
        static string Flag(bool? value) => value is null ? "~" : value.Value ? "true" : "false";
        static string Items(IReadOnlyList<string>? items) => items is null ? "~" : "[" + string.Join(",", items) + "]";
        var text = new StringBuilder()
            .Append("scope=").Append(Scope(o.Scope)).Append('\n')
            .Append("trusted=").Append(Flag(o.TrustedApproval)).Append('\n')
            .Append("displayName=").Append(o.DisplayName ?? "~").Append('\n')
            .Append("description=").Append(o.Description ?? "~").Append('\n')
            .Append("canEditRepo=").Append(Flag(o.CanEditRepo)).Append('\n')
            .Append("ports=").Append(Items(o.Ports)).Append('\n')
            .Append("outputs=").Append(Items(o.Outputs)).Append('\n')
            .Append("defaultModelProfile=").Append(o.DefaultModelProfile ?? "~").Append('\n')
            .Append("subAgentsEnabled=").Append(Flag(o.SubAgentsEnabled)).Append('\n')
            .Append("preferParallelFlash=").Append(Flag(o.PreferParallelFlash)).Append('\n')
            .Append("source=").Append(o.Source?.ToString() ?? "~").Append('\n')
            .Append("instructions=").Append(o.AdditionalInstructions ?? "~");
        return ComputeDigest(text.ToString());
    }

    // Splits a document into front matter and body. A BOM and CRLF line endings are tolerated.
    private static bool Split(string markdown, bool requireFrontMatter, List<PresetError> errors, out string frontMatter, out string body)
    {
        frontMatter = "";
        body = "";
        if (Encoding.UTF8.GetByteCount(markdown) > MaxDocumentBytes)
        {
            errors.Add(new(PresetErrorCodes.TooLarge, $"The document exceeds {MaxDocumentBytes / 1024} KiB."));
            return false;
        }
        var lines = markdown.TrimStart('\uFEFF').Replace("\r\n", "\n", StringComparison.Ordinal).Split('\n');
        if (lines.Length == 0 || lines[0].TrimEnd() != "---")
        {
            if (requireFrontMatter)
            {
                errors.Add(new(PresetErrorCodes.MissingFrontMatter, "The document must start with a '---' front matter line."));
                return false;
            }
            body = string.Join('\n', lines).Trim();
            return true;
        }
        var end = Array.FindIndex(lines, 1, line => line.TrimEnd() == "---");
        if (end < 0)
        {
            errors.Add(new(PresetErrorCodes.UnterminatedFrontMatter, "The front matter does not end with a '---' line."));
            return false;
        }
        frontMatter = string.Join('\n', lines[1..end]);
        body = string.Join('\n', lines[(end + 1)..]).Trim();
        return true;
    }

    private sealed record YamlField(string? Scalar, IReadOnlyList<string>? Items, bool Plain, int Line);

    // Reads a flat front-matter mapping of scalars and scalar sequences. Nested mappings, aliases and duplicate
    // keys are rejected; unknown keys are rejected so typos cannot silently drop a restriction.
    private static Dictionary<string, YamlField>? ReadFrontMatter(string yaml, string[] allowed, List<PresetError> errors)
    {
        var fields = new Dictionary<string, YamlField>(StringComparer.Ordinal);
        if (string.IsNullOrWhiteSpace(yaml)) return fields;
        var before = errors.Count;
        try
        {
            using var text = new StringReader(yaml);
            var parser = Parser.CreateParser(text);
            Next(parser);
            if (parser.Current is not StreamStart) throw new YamlException("Expected the start of a YAML stream.");
            Next(parser);
            if (parser.Current is StreamEnd) return fields;
            if (parser.Current is not DocumentStart) throw new YamlException("Expected a YAML document.");
            Next(parser);
            if (parser.Current is Scalar { Value.Length: 0 })
                return fields;
            if (parser.Current is not MappingStart)
            {
                errors.Add(new(PresetErrorCodes.NotAMapping, "The front matter must be a mapping of 'key: value' lines."));
                return null;
            }
            while (true)
            {
                Next(parser);
                if (parser.Current is MappingEnd) break;
                if (parser.Current is not Scalar keyEvent)
                {
                    errors.Add(new(PresetErrorCodes.NotAMapping, "Front matter keys must be plain names."));
                    return null;
                }
                var key = keyEvent.Value;
                var line = (int)keyEvent.Start.Line + 2;
                Next(parser);
                var value = ReadValue(parser, key, errors);
                if (!allowed.Contains(key, StringComparer.Ordinal))
                    errors.Add(new(PresetErrorCodes.UnknownKey, $"Line {line}: '{key}' is not a known field ({string.Join(", ", allowed)}).", key));
                else if (!fields.TryAdd(key, value with { Line = line }))
                    errors.Add(new(PresetErrorCodes.DuplicateKey, $"Line {line}: '{key}' is set twice.", key));
            }
        }
        catch (YamlException ex)
        {
            errors.Add(new(PresetErrorCodes.InvalidYaml, "The front matter is not valid YAML: " + ex.Message));
        }
        return errors.Count > before ? null : fields;
    }

    private static void Next(IParser parser)
    {
        if (!parser.MoveNext()) throw new YamlException("Unexpected end of the YAML stream.");
    }

    private static YamlField ReadValue(IParser parser, string key, List<PresetError> errors)
    {
        switch (parser.Current)
        {
            case Scalar scalar:
                return new YamlField(scalar.Value, null, scalar.Style == ScalarStyle.Plain, 0);
            case SequenceStart:
                var items = new List<string>();
                while (true)
                {
                    Next(parser);
                    if (parser.Current is SequenceEnd) return new YamlField(null, items, false, 0);
                    if (parser.Current is Scalar item) items.Add(item.Value);
                    else
                    {
                        errors.Add(new(PresetErrorCodes.InvalidField, $"'{key}' must be a list of plain values.", key));
                        SkipNode(parser);
                    }
                }
            case AnchorAlias:
                errors.Add(new(PresetErrorCodes.InvalidField, $"'{key}' uses a YAML alias; aliases are not allowed.", key));
                return new YamlField(null, null, false, 0);
            default:
                errors.Add(new(PresetErrorCodes.InvalidField, $"'{key}' must be a value or a list, not a nested mapping.", key));
                SkipNode(parser);
                return new YamlField(null, null, false, 0);
        }
    }

    // Skips the node whose start event is current, including all nested events.
    private static void SkipNode(IParser parser)
    {
        var depth = parser.Current is MappingStart or SequenceStart ? 1 : 0;
        while (depth > 0)
        {
            Next(parser);
            if (parser.Current is MappingStart or SequenceStart) depth++;
            else if (parser.Current is MappingEnd or SequenceEnd) depth--;
        }
    }

    private sealed class FieldReader(Dictionary<string, YamlField> fields, List<PresetError> errors)
    {
        public string? Text(string key, bool required)
        {
            if (!fields.TryGetValue(key, out var field) || IsNull(field))
            {
                if (required) errors.Add(new(PresetErrorCodes.MissingField, $"'{key}' is required.", key));
                return null;
            }
            if (field.Scalar is null || string.IsNullOrWhiteSpace(field.Scalar))
            {
                errors.Add(new(PresetErrorCodes.InvalidField, $"Line {field.Line}: '{key}' must be a non-empty text.", key));
                return null;
            }
            return field.Scalar.Trim();
        }

        public bool? Flag(string key, bool required)
        {
            if (!fields.TryGetValue(key, out var field) || IsNull(field))
            {
                if (required) errors.Add(new(PresetErrorCodes.MissingField, $"'{key}' is required.", key));
                return null;
            }
            if (field is { Plain: true, Scalar: { } raw })
            {
                if (string.Equals(raw, "true", StringComparison.OrdinalIgnoreCase)) return true;
                if (string.Equals(raw, "false", StringComparison.OrdinalIgnoreCase)) return false;
            }
            errors.Add(new(PresetErrorCodes.InvalidField, $"Line {field.Line}: '{key}' must be true or false.", key));
            return null;
        }

        public IReadOnlyList<string>? List(string key, bool required)
        {
            if (!fields.TryGetValue(key, out var field) || IsNull(field))
            {
                if (required) errors.Add(new(PresetErrorCodes.MissingField, $"'{key}' is required.", key));
                return null;
            }
            // A plain scalar is accepted as a comma-separated list ("ports: pass, rework").
            var items = field.Items ?? (field.Scalar ?? "").Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
            return [.. items.Select(i => i.Trim())];
        }

        public PresetSourceMode? Source(string key)
        {
            if (!fields.TryGetValue(key, out var field) || IsNull(field)) return null;
            switch (field.Scalar?.Trim().ToLowerInvariant())
            {
                case "full": return PresetSourceMode.Full;
                case "summary": return PresetSourceMode.Summary;
                default:
                    errors.Add(new(PresetErrorCodes.InvalidField, $"Line {field.Line}: '{key}' is 'full' or 'summary'.", key));
                    return null;
            }
        }

        private static bool IsNull(YamlField field) =>
            field.Items is null && (field.Scalar is null || (field.Plain && field.Scalar is "" or "~" or "null"));
    }

    [GeneratedRegex("^[a-z][a-z0-9-]{0,63}$", RegexOptions.CultureInvariant)]
    private static partial Regex PresetName();

    [GeneratedRegex("^[a-z][a-z0-9_]{0,31}$", RegexOptions.CultureInvariant)]
    private static partial Regex PortName();

    [GeneratedRegex("^[a-zA-Z][a-zA-Z0-9_]{0,63}$", RegexOptions.CultureInvariant)]
    private static partial Regex OutputName();

    // Persona framing: identity statements, role-play and "act as" instructions. Contracts state task and scope only.
    [GeneratedRegex(@"\b(you\s+are\s+(a|an|the)\b|you're\s+(a|an|the)\b|act\s+as\b|acting\s+as\b|pretend\b|role[\s-]?play|persona\b|your\s+name\s+is\b|I\s+am\s+(a|an|the)\b)",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex PersonaLanguage();
}
