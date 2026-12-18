using System.Globalization;
using System.Text.RegularExpressions;

namespace Noe.Provider.OpenCode.Probe;

/// <summary>
/// Semantic version parser and comparator for OpenCode CLI and server versions.
/// </summary>
public readonly partial record struct OpenCodeSemanticVersion(
    int Major,
    int Minor,
    int Patch,
    string? Prerelease,
    string? BuildMetadata,
    string Raw) : IComparable<OpenCodeSemanticVersion>
{
    /// <summary>
    /// First OpenCode v2 release supporting native background compaction configuration (matching t3code).
    /// </summary>
    public static OpenCodeSemanticVersion MinimumV2NativeBackgroundCompactionVersion { get; } =
        new(2, 3, 1, null, null, "2.3.1");

    /// <summary>
    /// Converts the numeric core to a <see cref="Version"/>.
    /// </summary>
    public Version ToSystemVersion() => new(Major, Minor, Patch);

    /// <summary>
    /// Determines whether this version supports OpenCode v2 native background compaction (<c>&gt;= 2.3.1</c>).
    /// </summary>
    public bool SupportsV2NativeBackgroundCompaction =>
        Major >= 2 && CompareTo(MinimumV2NativeBackgroundCompactionVersion) >= 0;

    /// <summary>
    /// Strictly parses a semantic version string (with optional leading <c>v</c>/<c>V</c>).
    /// </summary>
    public static bool TryParse(string? input, out OpenCodeSemanticVersion version)
    {
        version = default;
        if (string.IsNullOrWhiteSpace(input))
        {
            return false;
        }

        var trimmed = input.Trim();
        var match = StrictSemverRegex().Match(trimmed);
        if (!match.Success)
        {
            return false;
        }

        return TryBuildFromMatch(match, trimmed, out version);
    }

    /// <summary>
    /// Extracts a semantic version from CLI output such as <c>1.18.32</c> or <c>opencode v2.0.18</c>.
    /// </summary>
    public static bool TryExtractFromCliOutput(string? output, out OpenCodeSemanticVersion version)
    {
        version = default;
        if (string.IsNullOrWhiteSpace(output))
        {
            return false;
        }

        var trimmed = output.Trim();
        if (trimmed.Contains('<') || trimmed.IndexOfAny(['\r', '\n']) >= 0)
        {
            return false;
        }

        var match = EmbeddedSemverRegex().Match(trimmed);
        if (!match.Success)
        {
            return false;
        }

        return TryBuildFromMatch(match, match.Groups["core"].Value, out version);
    }

    private static bool TryBuildFromMatch(Match match, string raw, out OpenCodeSemanticVersion version)
    {
        version = default;
        if (!int.TryParse(match.Groups["major"].ValueSpan, NumberStyles.None, CultureInfo.InvariantCulture, out var major) ||
            !int.TryParse(match.Groups["minor"].ValueSpan, NumberStyles.None, CultureInfo.InvariantCulture, out var minor) ||
            !int.TryParse(match.Groups["patch"].ValueSpan, NumberStyles.None, CultureInfo.InvariantCulture, out var patch))
        {
            return false;
        }

        var prerelease = match.Groups["prerelease"].Success ? match.Groups["prerelease"].Value : null;
        var build = match.Groups["build"].Success ? match.Groups["build"].Value : null;
        var normalized = raw.StartsWith('v') || raw.StartsWith('V') ? raw[1..] : raw;

        version = new OpenCodeSemanticVersion(major, minor, patch, prerelease, build, normalized);
        return true;
    }

    public int CompareTo(OpenCodeSemanticVersion other)
    {
        var cmp = Major.CompareTo(other.Major);
        if (cmp != 0) return cmp;

        cmp = Minor.CompareTo(other.Minor);
        if (cmp != 0) return cmp;

        cmp = Patch.CompareTo(other.Patch);
        if (cmp != 0) return cmp;

        return ComparePrerelease(Prerelease, other.Prerelease);
    }

    private static int ComparePrerelease(string? left, string? right)
    {
        if (string.IsNullOrEmpty(left) && string.IsNullOrEmpty(right))
        {
            return 0;
        }

        // Release version has higher precedence than a prerelease version.
        if (string.IsNullOrEmpty(left))
        {
            return 1;
        }

        if (string.IsNullOrEmpty(right))
        {
            return -1;
        }

        var leftParts = left.Split('.');
        var rightParts = right.Split('.');
        var common = Math.Min(leftParts.Length, rightParts.Length);

        for (var i = 0; i < common; i++)
        {
            var lp = leftParts[i];
            var rp = rightParts[i];
            var leftIsNum = long.TryParse(lp, NumberStyles.None, CultureInfo.InvariantCulture, out var leftNum);
            var rightIsNum = long.TryParse(rp, NumberStyles.None, CultureInfo.InvariantCulture, out var rightNum);

            int cmp;
            if (leftIsNum && rightIsNum)
            {
                cmp = leftNum.CompareTo(rightNum);
            }
            else if (leftIsNum != rightIsNum)
            {
                // Numeric identifiers always have lower precedence than non-numeric identifiers.
                cmp = leftIsNum ? -1 : 1;
            }
            else
            {
                cmp = string.CompareOrdinal(lp, rp);
            }

            if (cmp != 0)
            {
                return cmp;
            }
        }

        return leftParts.Length.CompareTo(rightParts.Length);
    }

    public static bool operator <(OpenCodeSemanticVersion left, OpenCodeSemanticVersion right) => left.CompareTo(right) < 0;
    public static bool operator <=(OpenCodeSemanticVersion left, OpenCodeSemanticVersion right) => left.CompareTo(right) <= 0;
    public static bool operator >(OpenCodeSemanticVersion left, OpenCodeSemanticVersion right) => left.CompareTo(right) > 0;
    public static bool operator >=(OpenCodeSemanticVersion left, OpenCodeSemanticVersion right) => left.CompareTo(right) >= 0;

    public override string ToString() => Raw;

    [GeneratedRegex(
        @"^[vV]?(?<core>(?<major>0|[1-9]\d*)\.(?<minor>0|[1-9]\d*)\.(?<patch>0|[1-9]\d*)(?:-(?<prerelease>[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+(?<build>[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?)$",
        RegexOptions.CultureInvariant)]
    private static partial Regex StrictSemverRegex();

    [GeneratedRegex(
        @"^(?:opencode\s+)?[vV]?(?<core>(?<major>0|[1-9]\d*)\.(?<minor>0|[1-9]\d*)\.(?<patch>0|[1-9]\d*)(?:-(?<prerelease>[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+(?<build>[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?)$",
        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex EmbeddedSemverRegex();
}
