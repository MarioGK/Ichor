using System.Text.RegularExpressions;
using Noe.Primitives;

namespace Noe.Agents.Bot;

/// <summary>
/// Enforces the persona-free Project Bot contract using the same framing rules as <c>SpecialistPresetParser</c>.
/// </summary>
public static partial class BotPersonaGuard
{
    public static bool ContainsPersonaLanguage(string? text, out string matchedPhrase)
    {
        matchedPhrase = string.Empty;
        if (string.IsNullOrWhiteSpace(text))
            return false;

        var match = PersonaLanguage().Match(text);
        if (!match.Success)
            return false;

        matchedPhrase = match.Value;
        return true;
    }

    public static NoeError? Validate(string? text, string fieldName)
    {
        if (ContainsPersonaLanguage(text, out var matched))
        {
            return new NoeError(
                NoeErrorCode.ValidationFailed,
                $"Project bots are persona-free; remove '{matched}' from {fieldName}. State scope and tasks instead.");
        }

        return null;
    }

    // Matches SpecialistPresetParser.PersonaLanguage() in src/Noe.Agents/Presets/SpecialistPresetParser.cs.
    [GeneratedRegex(
        @"\b(you\s+are\s+(a|an|the)\b|you're\s+(a|an|the)\b|act\s+as\b|acting\s+as\b|pretend\b|role[\s-]?play|persona\b|your\s+name\s+is\b|I\s+am\s+(a|an|the)\b)",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex PersonaLanguage();
}
