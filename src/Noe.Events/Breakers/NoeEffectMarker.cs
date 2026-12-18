using System.Text.RegularExpressions;

namespace Noe.Events.Breakers;

/// <summary>
/// Formats and extracts Noe effect markers stamped on outbound comments, reviews, and commit trailers (§16.3, Astra M19).
/// </summary>
public static partial class NoeEffectMarker
{
    public static string FormatCommentMarker(string effectId)
    {
        ValidateEffectId(effectId);
        return $"<!-- noe:effect:{effectId} -->";
    }

    public static string FormatCommitTrailer(string effectId)
    {
        ValidateEffectId(effectId);
        return $"Noe-Effect: {effectId}";
    }

    /// <summary>
    /// Attempts to extract a Noe effect ID from a comment/review body (<c>&lt;!-- noe:effect:{id} --&gt;</c>)
    /// or commit trailer (<c>Noe-Effect: {id}</c>).
    /// Neutralized markers (<c>&lt;!-- not-noe:effect:{id} --&gt;</c>) are intentionally ignored.
    /// </summary>
    public static bool TryExtractEffectId(string? text, out string? effectId)
    {
        if (string.IsNullOrWhiteSpace(text))
        {
            effectId = null;
            return false;
        }

        var htmlMatch = HtmlEffectMarkerRegex().Match(text);
        if (htmlMatch.Success)
        {
            effectId = htmlMatch.Groups[1].Value;
            return true;
        }

        var trailerMatch = CommitTrailerRegex().Match(text);
        if (trailerMatch.Success)
        {
            effectId = trailerMatch.Groups[1].Value;
            return true;
        }

        effectId = null;
        return false;
    }

    internal static void ValidateEffectId(string effectId)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(effectId);
        if (!ValidEffectIdRegex().IsMatch(effectId))
        {
            throw new ArgumentException(
                $"Invalid effect ID '{effectId}'. Effect IDs must contain only ASCII letters, digits, '.', '_', ':', or '-'.",
                nameof(effectId));
        }
    }

    [GeneratedRegex(@"^[A-Za-z0-9._:-]+$", RegexOptions.CultureInvariant)]
    private static partial Regex ValidEffectIdRegex();

    [GeneratedRegex(@"<!--\s*noe:effect:([A-Za-z0-9._:-]+)\s*-->", RegexOptions.CultureInvariant)]
    private static partial Regex HtmlEffectMarkerRegex();

    [GeneratedRegex(@"^Noe-Effect:\s*([A-Za-z0-9._:-]+)\s*$", RegexOptions.Multiline | RegexOptions.CultureInvariant)]
    private static partial Regex CommitTrailerRegex();
}
