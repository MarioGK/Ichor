using System.Collections.Immutable;
using System.Text;
using System.Text.RegularExpressions;
using Noe.Primitives;
using SharpYaml;
using SharpYaml.Events;

namespace Noe.Registry.Skills;

/// <summary>
/// Strictly parses <c>SKILL.md</c> documents (YAML frontmatter + Markdown body) using SharpYaml.
/// Rejects duplicate keys, unknown keys, YAML aliases, nested mappings, path-traversal names, and empty bodies.
/// </summary>
public sealed partial class SkillFrontmatterParser
{
    public const int MaxDocumentBytes = 256 * 1024;
    public const int MaxNameLength = 64;
    public const int MaxDescriptionLength = 1024;
    public const int MaxVersionLength = 64;
    public const int MaxPermissionLength = 128;
    public const string DefaultVersion = "1.0.0";

    private static readonly string[] AllowedKeys =
    [
        "name",
        "description",
        "permissions",
        "version",
        "origin"
    ];

    public static SkillFrontmatterParser Default { get; } = new();

    /// <summary>
    /// Validates that a skill name is safe for filesystem paths (no traversal, separators, or control chars).
    /// </summary>
    public static bool IsValidSkillName(string? name)
    {
        if (string.IsNullOrEmpty(name) || name.Length > MaxNameLength)
        {
            return false;
        }

        if (name.Contains("..", StringComparison.Ordinal)
            || name.Contains('/', StringComparison.Ordinal)
            || name.Contains('\\', StringComparison.Ordinal)
            || name.Contains(':', StringComparison.Ordinal)
            || name.Contains('\0', StringComparison.Ordinal))
        {
            return false;
        }

        return SkillNameRegex().IsMatch(name);
    }

    public static bool IsValidVersion(string? version) =>
        !string.IsNullOrEmpty(version)
        && version.Length <= MaxVersionLength
        && SkillVersionRegex().IsMatch(version);

    public static bool IsValidPermission(string? permission) =>
        !string.IsNullOrEmpty(permission)
        && permission.Length <= MaxPermissionLength
        && SkillPermissionRegex().IsMatch(permission);

    public NoeResult<ParsedSkillDocument> Parse(string markdown)
    {
        ArgumentNullException.ThrowIfNull(markdown);

        if (Encoding.UTF8.GetByteCount(markdown) > MaxDocumentBytes)
        {
            return NoeResult<ParsedSkillDocument>.Failure(
                NoeErrorCode.ValidationFailed,
                $"SKILL.md exceeds the maximum size of {MaxDocumentBytes / 1024} KiB.");
        }

        if (!TrySplitFrontmatter(markdown, out var frontmatter, out var body, out var splitError))
        {
            return NoeResult<ParsedSkillDocument>.Failure(NoeErrorCode.ValidationFailed, splitError!);
        }

        var fieldsResult = ParseFrontmatterFields(frontmatter);
        if (!fieldsResult.IsSuccess)
        {
            return NoeResult<ParsedSkillDocument>.Failure(fieldsResult.Error);
        }

        var fields = fieldsResult.Value;

        if (!TryReadRequiredScalar(fields, "name", out var name, out var error))
        {
            return NoeResult<ParsedSkillDocument>.Failure(NoeErrorCode.ValidationFailed, error!);
        }

        if (!IsValidSkillName(name))
        {
            return NoeResult<ParsedSkillDocument>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Invalid skill name '{name}'. Names must match [a-z0-9][a-z0-9._-]* (1..{MaxNameLength} chars) with no path traversal.");
        }

        if (!TryReadRequiredScalar(fields, "description", out var description, out error))
        {
            return NoeResult<ParsedSkillDocument>.Failure(NoeErrorCode.ValidationFailed, error!);
        }

        if (description!.Length > MaxDescriptionLength)
        {
            return NoeResult<ParsedSkillDocument>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Skill 'description' exceeds {MaxDescriptionLength} characters.");
        }

        string version = DefaultVersion;
        if (fields.TryGetValue("version", out var versionField) && !IsYamlNull(versionField))
        {
            if (versionField.Scalar is null || string.IsNullOrWhiteSpace(versionField.Scalar))
            {
                return NoeResult<ParsedSkillDocument>.Failure(
                    NoeErrorCode.ValidationFailed,
                    $"Line {versionField.Line}: 'version' must be a non-empty string.");
            }

            version = versionField.Scalar.Trim();
            if (!IsValidVersion(version))
            {
                return NoeResult<ParsedSkillDocument>.Failure(
                    NoeErrorCode.ValidationFailed,
                    $"Line {versionField.Line}: invalid skill version '{version}'.");
            }
        }

        SkillSourceOrigin? declaredOrigin = null;
        if (fields.TryGetValue("origin", out var originField) && !IsYamlNull(originField))
        {
            if (originField.Scalar is null || !SkillSourceOriginExtensions.TryParse(originField.Scalar, out var parsedOrigin))
            {
                return NoeResult<ParsedSkillDocument>.Failure(
                    NoeErrorCode.ValidationFailed,
                    $"Line {originField.Line}: invalid skill origin '{originField.Scalar}'.");
            }

            declaredOrigin = parsedOrigin;
        }

        var permissions = ImmutableArray<string>.Empty;
        if (fields.TryGetValue("permissions", out var permissionsField) && !IsYamlNull(permissionsField))
        {
            if (!TryReadPermissions(permissionsField, out permissions, out error))
            {
                return NoeResult<ParsedSkillDocument>.Failure(NoeErrorCode.ValidationFailed, error!);
            }
        }

        if (string.IsNullOrWhiteSpace(body))
        {
            return NoeResult<ParsedSkillDocument>.Failure(
                NoeErrorCode.ValidationFailed,
                "SKILL.md must contain a non-empty instruction body after the YAML frontmatter.");
        }

        var digest = Sha256Digest.Compute(markdown);
        return NoeResult<ParsedSkillDocument>.Success(new ParsedSkillDocument(
            Name: name!,
            Description: description,
            Permissions: permissions,
            Version: version,
            DeclaredOrigin: declaredOrigin,
            Body: body,
            DocumentDigest: digest));
    }

    public async ValueTask<NoeResult<ParsedSkillDocument>> ParseFileAsync(string skillFilePath, CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(skillFilePath);

        if (!File.Exists(skillFilePath))
        {
            return NoeResult<ParsedSkillDocument>.Failure(
                NoeErrorCode.NotFound,
                $"Skill file '{skillFilePath}' was not found.");
        }

        var info = new FileInfo(skillFilePath);
        if (info.Length > MaxDocumentBytes)
        {
            return NoeResult<ParsedSkillDocument>.Failure(
                NoeErrorCode.ValidationFailed,
                $"SKILL.md exceeds the maximum size of {MaxDocumentBytes / 1024} KiB.");
        }

        string content = await File.ReadAllTextAsync(skillFilePath, Encoding.UTF8, ct).ConfigureAwait(false);
        return Parse(content);
    }

    private static bool TrySplitFrontmatter(string markdown, out string frontmatter, out string body, out string? error)
    {
        frontmatter = string.Empty;
        body = string.Empty;
        error = null;

        var normalized = markdown.TrimStart('\uFEFF').Replace("\r\n", "\n", StringComparison.Ordinal);
        var lines = normalized.Split('\n');
        if (lines.Length == 0 || lines[0].TrimEnd() != "---")
        {
            error = "SKILL.md must start with a '---' YAML frontmatter delimiter.";
            return false;
        }

        int closingIndex = Array.FindIndex(lines, 1, static line => line.TrimEnd() == "---");
        if (closingIndex < 0)
        {
            error = "SKILL.md YAML frontmatter is missing its closing '---' delimiter.";
            return false;
        }

        frontmatter = string.Join('\n', lines[1..closingIndex]);
        body = string.Join('\n', lines[(closingIndex + 1)..]).Trim();
        return true;
    }

    private sealed record YamlField(string? Scalar, IReadOnlyList<string>? Items, bool Plain, int Line);

    private static NoeResult<Dictionary<string, YamlField>> ParseFrontmatterFields(string yaml)
    {
        if (string.IsNullOrWhiteSpace(yaml))
        {
            return NoeResult<Dictionary<string, YamlField>>.Failure(
                NoeErrorCode.ValidationFailed,
                "SKILL.md YAML frontmatter must not be empty.");
        }

        var fields = new Dictionary<string, YamlField>(StringComparer.Ordinal);
        var seenCaseInsensitive = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        try
        {
            using var reader = new StringReader(yaml);
            var parser = Parser.CreateParser(reader);
            MoveRequired(parser);
            if (parser.Current is not StreamStart)
            {
                return NoeResult<Dictionary<string, YamlField>>.Failure(
                    NoeErrorCode.ValidationFailed,
                    "Expected start of YAML stream in SKILL.md frontmatter.");
            }

            MoveRequired(parser);
            if (parser.Current is StreamEnd)
            {
                return NoeResult<Dictionary<string, YamlField>>.Failure(
                    NoeErrorCode.ValidationFailed,
                    "SKILL.md YAML frontmatter must contain a mapping.");
            }

            if (parser.Current is not DocumentStart)
            {
                return NoeResult<Dictionary<string, YamlField>>.Failure(
                    NoeErrorCode.ValidationFailed,
                    "Expected YAML document start in SKILL.md frontmatter.");
            }

            MoveRequired(parser);
            if (parser.Current is not MappingStart)
            {
                return NoeResult<Dictionary<string, YamlField>>.Failure(
                    NoeErrorCode.ValidationFailed,
                    "SKILL.md frontmatter must be a flat YAML mapping of 'key: value' pairs.");
            }

            while (true)
            {
                MoveRequired(parser);
                if (parser.Current is MappingEnd)
                {
                    break;
                }

                if (parser.Current is not Scalar keyScalar)
                {
                    return NoeResult<Dictionary<string, YamlField>>.Failure(
                        NoeErrorCode.ValidationFailed,
                        "SKILL.md frontmatter keys must be plain scalar strings.");
                }

                string key = keyScalar.Value;
                int line = (int)keyScalar.Start.Line + 2;

                MoveRequired(parser);
                var valueResult = ReadValue(parser, key, line);
                if (!valueResult.IsSuccess)
                {
                    return NoeResult<Dictionary<string, YamlField>>.Failure(valueResult.Error);
                }

                if (!seenCaseInsensitive.Add(key))
                {
                    return NoeResult<Dictionary<string, YamlField>>.Failure(
                        NoeErrorCode.ValidationFailed,
                        $"Line {line}: duplicate YAML frontmatter key '{key}'.");
                }

                if (!AllowedKeys.Contains(key, StringComparer.Ordinal))
                {
                    return NoeResult<Dictionary<string, YamlField>>.Failure(
                        NoeErrorCode.ValidationFailed,
                        $"Line {line}: unknown YAML frontmatter key '{key}'. Allowed keys: {string.Join(", ", AllowedKeys)}.");
                }

                fields.Add(key, valueResult.Value with { Line = line });
            }

            MoveRequired(parser);
            if (parser.Current is not DocumentEnd)
            {
                return NoeResult<Dictionary<string, YamlField>>.Failure(
                    NoeErrorCode.ValidationFailed,
                    "Unexpected trailing content in SKILL.md YAML frontmatter.");
            }

            MoveRequired(parser);
            if (parser.Current is not StreamEnd)
            {
                return NoeResult<Dictionary<string, YamlField>>.Failure(
                    NoeErrorCode.ValidationFailed,
                    "Multiple YAML documents are not allowed in SKILL.md frontmatter.");
            }
        }
        catch (YamlException ex)
        {
            return NoeResult<Dictionary<string, YamlField>>.Failure(
                NoeErrorCode.ValidationFailed,
                "Invalid YAML in SKILL.md frontmatter: " + ex.Message);
        }

        return NoeResult<Dictionary<string, YamlField>>.Success(fields);
    }

    private static void MoveRequired(IParser parser)
    {
        if (!parser.MoveNext())
        {
            throw new YamlException("Unexpected end of YAML stream.");
        }
    }

    private static NoeResult<YamlField> ReadValue(IParser parser, string key, int line)
    {
        switch (parser.Current)
        {
            case Scalar scalar:
                return NoeResult<YamlField>.Success(
                    new YamlField(scalar.Value, null, scalar.Style == ScalarStyle.Plain, line));

            case SequenceStart:
                var items = new List<string>();
                while (true)
                {
                    MoveRequired(parser);
                    if (parser.Current is SequenceEnd)
                    {
                        return NoeResult<YamlField>.Success(new YamlField(null, items, false, line));
                    }

                    if (parser.Current is not Scalar itemScalar)
                    {
                        return NoeResult<YamlField>.Failure(
                            NoeErrorCode.ValidationFailed,
                            $"Line {line}: '{key}' must be a sequence of scalar strings.");
                    }

                    items.Add(itemScalar.Value);
                }

            case AnchorAlias:
                return NoeResult<YamlField>.Failure(
                    NoeErrorCode.ValidationFailed,
                    $"Line {line}: YAML aliases are not allowed in '{key}'.");

            default:
                return NoeResult<YamlField>.Failure(
                    NoeErrorCode.ValidationFailed,
                    $"Line {line}: '{key}' must be a scalar or string sequence, not a nested mapping.");
        }
    }

    private static bool TryReadRequiredScalar(
        Dictionary<string, YamlField> fields,
        string key,
        out string? value,
        out string? error)
    {
        value = null;
        error = null;

        if (!fields.TryGetValue(key, out var field) || IsYamlNull(field))
        {
            error = $"SKILL.md frontmatter is missing required key '{key}'.";
            return false;
        }

        if (field.Scalar is null || string.IsNullOrWhiteSpace(field.Scalar))
        {
            error = $"Line {field.Line}: '{key}' must be a non-empty string.";
            return false;
        }

        value = field.Scalar.Trim();
        return true;
    }

    private static bool TryReadPermissions(
        YamlField field,
        out ImmutableArray<string> permissions,
        out string? error)
    {
        permissions = [];
        error = null;

        IEnumerable<string> rawItems;
        if (field.Items is not null)
        {
            rawItems = field.Items;
        }
        else if (field.Scalar is not null)
        {
            rawItems = field.Scalar.Split(',', StringSplitOptions.TrimEntries);
        }
        else
        {
            error = $"Line {field.Line}: 'permissions' must be a string list.";
            return false;
        }

        var validated = new List<string>();
        foreach (var raw in rawItems)
        {
            var trimmed = raw.Trim();
            if (!IsValidPermission(trimmed))
            {
                error = $"Line {field.Line}: invalid permission entry '{raw}'.";
                return false;
            }

            validated.Add(trimmed);
        }

        permissions = SkillPermissionClassifier.Normalize(validated);
        return true;
    }

    private static bool IsYamlNull(YamlField field) =>
        field.Items is null && (field.Scalar is null || (field.Plain && field.Scalar is "" or "~" or "null" or "NULL" or "Null"));

    [GeneratedRegex("^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$", RegexOptions.CultureInvariant)]
    private static partial Regex SkillNameRegex();

    [GeneratedRegex("^[a-zA-Z0-9][a-zA-Z0-9.+_-]{0,63}$", RegexOptions.CultureInvariant)]
    private static partial Regex SkillVersionRegex();

    [GeneratedRegex("^[a-zA-Z0-9*][a-zA-Z0-9._:*\\-]{0,127}$", RegexOptions.CultureInvariant)]
    private static partial Regex SkillPermissionRegex();
}
