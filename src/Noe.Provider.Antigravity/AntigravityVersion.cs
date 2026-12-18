using System.Diagnostics.CodeAnalysis;
using System.Globalization;

namespace Noe.Provider.Antigravity;

/// <summary>
/// Strict semantic version of the <c>agy</c> agent (<c>agentInfo.version</c>). Pre-release builds sort below their
/// release (<c>1.5.0-rc.1 &lt; 1.5.0</c>), so a release-gated feature never turns on for a pre-release (fail closed).
/// </summary>
public readonly record struct AntigravityVersion(int Major, int Minor, int Patch, string? PreRelease) : IComparable<AntigravityVersion>
{
    public static bool TryParse(string? text, [NotNullWhen(true)] out AntigravityVersion? version)
    {
        version = null;
        if (string.IsNullOrWhiteSpace(text))
            return false;

        var span = text.AsSpan().Trim();
        if (span.Length > 0 && (span[0] == 'v' || span[0] == 'V'))
            span = span[1..];

        int plus = span.IndexOf('+');
        if (plus >= 0)
            span = span[..plus];

        string? preRelease = null;
        int dash = span.IndexOf('-');
        if (dash >= 0)
        {
            var pre = span[(dash + 1)..];
            if (pre.IsEmpty || pre.ContainsAny(' ', '\t'))
                return false;
            preRelease = pre.ToString();
            span = span[..dash];
        }

        Span<Range> parts = stackalloc Range[4];
        if (span.Split(parts, '.') != 3)
            return false;

        if (!TryParsePart(span[parts[0]], out int major)
            || !TryParsePart(span[parts[1]], out int minor)
            || !TryParsePart(span[parts[2]], out int patch))
            return false;

        version = new AntigravityVersion(major, minor, patch, preRelease);
        return true;
    }

    public static AntigravityVersion Parse(string text) =>
        TryParse(text, out var version) ? version.Value : throw new FormatException($"Invalid Antigravity version '{text}'.");

    /// <summary>True when <paramref name="text"/> parses and is at least <paramref name="minimum"/>; unparseable is never enough.</summary>
    public static bool IsAtLeast(string? text, AntigravityVersion minimum) =>
        TryParse(text, out var version) && version.Value.CompareTo(minimum) >= 0;

    public int CompareTo(AntigravityVersion other)
    {
        int c = Major.CompareTo(other.Major);
        if (c != 0) return c;
        c = Minor.CompareTo(other.Minor);
        if (c != 0) return c;
        c = Patch.CompareTo(other.Patch);
        if (c != 0) return c;
        if (PreRelease is null) return other.PreRelease is null ? 0 : 1;
        if (other.PreRelease is null) return -1;
        return string.CompareOrdinal(PreRelease, other.PreRelease);
    }

    public static bool operator <(AntigravityVersion left, AntigravityVersion right) => left.CompareTo(right) < 0;
    public static bool operator >(AntigravityVersion left, AntigravityVersion right) => left.CompareTo(right) > 0;
    public static bool operator <=(AntigravityVersion left, AntigravityVersion right) => left.CompareTo(right) <= 0;
    public static bool operator >=(AntigravityVersion left, AntigravityVersion right) => left.CompareTo(right) >= 0;

    public override string ToString() =>
        PreRelease is null
            ? string.Create(CultureInfo.InvariantCulture, $"{Major}.{Minor}.{Patch}")
            : string.Create(CultureInfo.InvariantCulture, $"{Major}.{Minor}.{Patch}-{PreRelease}");

    private static bool TryParsePart(ReadOnlySpan<char> part, out int value)
    {
        value = 0;
        if (part.IsEmpty || part.Length > 9 || (part.Length > 1 && part[0] == '0'))
            return false;
        return int.TryParse(part, NumberStyles.None, CultureInfo.InvariantCulture, out value);
    }
}

/// <summary>Release gates for version-sensitive Antigravity behaviour (§12.3, M10).</summary>
public static class AntigravityFeatureGates
{
    /// <summary>Oldest <c>agy acp</c> release this adapter drives (pre-1.5 queue semantics).</summary>
    public static readonly AntigravityVersion MinimumSupported = new(1, 4, 0, null);

    /// <summary><c>agy acp</c> 1.5.0 steers a running turn with a concurrent <c>session/prompt</c>; 1.4 queues it.</summary>
    public static readonly AntigravityVersion PromptSteering = new(1, 5, 0, null);

    /// <summary>Child work (<c>invoke_subagent</c>, <c>swarm</c>), usage telemetry and elicitation forms.</summary>
    public static readonly AntigravityVersion ChildWorkAndElicitation = new(1, 5, 0, null);

    /// <summary><c>agy</c> 1.5.26 lazy-loads client MCP servers unless <c>_meta</c> names them eager.</summary>
    public static readonly AntigravityVersion EagerMcpServers = new(1, 5, 26, null);
}
