using System.Globalization;
using System.Text.RegularExpressions;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Providers.Claude.Transport;

namespace Noe.Providers.Claude;

/// <summary>A parsed Claude CLI semantic version (<c>MAJOR.MINOR.PATCH[-pre][+build]</c>).</summary>
public readonly partial record struct ClaudeCliVersion(int Major, int Minor, int Patch, string? PreRelease) : IComparable<ClaudeCliVersion>
{
    /// <summary>Canonical text, for example <c>2.1.352</c>. Build metadata is dropped.</summary>
    public override string ToString() => PreRelease is null
        ? string.Create(CultureInfo.InvariantCulture, $"{Major}.{Minor}.{Patch}")
        : string.Create(CultureInfo.InvariantCulture, $"{Major}.{Minor}.{Patch}-{PreRelease}");

    /// <summary>Pre-releases sort before their release; pre-release labels compare ordinally (conservative).</summary>
    public int CompareTo(ClaudeCliVersion other)
    {
        int c = Major.CompareTo(other.Major);
        if (c != 0) return c;
        c = Minor.CompareTo(other.Minor);
        if (c != 0) return c;
        c = Patch.CompareTo(other.Patch);
        if (c != 0) return c;
        if (PreRelease is null) return other.PreRelease is null ? 0 : 1;
        return other.PreRelease is null ? -1 : string.CompareOrdinal(PreRelease, other.PreRelease);
    }

    public static bool operator <(ClaudeCliVersion left, ClaudeCliVersion right) => left.CompareTo(right) < 0;
    public static bool operator >(ClaudeCliVersion left, ClaudeCliVersion right) => left.CompareTo(right) > 0;
    public static bool operator <=(ClaudeCliVersion left, ClaudeCliVersion right) => left.CompareTo(right) <= 0;
    public static bool operator >=(ClaudeCliVersion left, ClaudeCliVersion right) => left.CompareTo(right) >= 0;

    /// <summary>Parses a bare version such as <c>2.1.352</c> or <c>v2.1.352-beta.1</c>; anything else fails.</summary>
    public static bool TryParseExact(string? text, out ClaudeCliVersion version)
    {
        version = default;
        if (string.IsNullOrWhiteSpace(text))
            return false;
        var match = ExactPattern().Match(text.Trim());
        return match.Success && TryBuild(match, out version);
    }

    /// <summary>
    /// Extracts the version from <c>claude --version</c> output, which must read <c>X.Y.Z (Claude Code)</c>. Output that
    /// does not identify itself as Claude Code, or carries no semantic version, fails (fail closed).
    /// </summary>
    public static bool TryParseCliOutput(string? output, out ClaudeCliVersion version)
    {
        version = default;
        if (string.IsNullOrWhiteSpace(output) || output.Length > 4096)
            return false;
        var line = output.AsSpan().Trim();
        int newline = line.IndexOfAny('\r', '\n');
        if (newline >= 0)
            line = line[..newline].TrimEnd();
        var match = CliOutputPattern().Match(line.ToString());
        return match.Success && TryBuild(match, out version);
    }

    private static bool TryBuild(Match match, out ClaudeCliVersion version)
    {
        version = default;
        if (!int.TryParse(match.Groups["major"].ValueSpan, NumberStyles.None, CultureInfo.InvariantCulture, out int major) ||
            !int.TryParse(match.Groups["minor"].ValueSpan, NumberStyles.None, CultureInfo.InvariantCulture, out int minor) ||
            !int.TryParse(match.Groups["patch"].ValueSpan, NumberStyles.None, CultureInfo.InvariantCulture, out int patch))
            return false;
        version = new ClaudeCliVersion(major, minor, patch, match.Groups["pre"].Success ? match.Groups["pre"].Value : null);
        return true;
    }

    [GeneratedRegex(@"^[vV]?(?<major>0|[1-9]\d{0,8})\.(?<minor>0|[1-9]\d{0,8})\.(?<patch>0|[1-9]\d{0,8})(?:-(?<pre>[0-9A-Za-z.\-]{1,64}))?(?:\+[0-9A-Za-z.\-]{1,64})?$",
        RegexOptions.CultureInvariant)]
    private static partial Regex ExactPattern();

    [GeneratedRegex(@"^[vV]?(?<major>0|[1-9]\d{0,8})\.(?<minor>0|[1-9]\d{0,8})\.(?<patch>0|[1-9]\d{0,8})(?:-(?<pre>[0-9A-Za-z.\-]{1,64}))?(?:\+[0-9A-Za-z.\-]{1,64})?\s+\(Claude Code\)$",
        RegexOptions.CultureInvariant)]
    private static partial Regex CliOutputPattern();
}

/// <summary>Result of a <c>claude --version</c> probe.</summary>
public sealed record ClaudeVersionProbeResult(
    ProbeStatus Status,
    ClaudeCliVersion? Version,
    IReadOnlyList<string> Diagnostics)
{
    public ProviderGeneration? Generation => Version is { } v ? ProviderGeneration.ClaudeCode(v.ToString()) : null;
}

/// <summary>
/// Probes <c>claude --version</c> with the isolated environment. Unknown output, a failing command, a timeout or a
/// version below <see cref="MinimumSupportedVersion"/> all fail closed: no generation is usable and no capability is claimed.
/// </summary>
public sealed class ClaudeVersionProbe(IClaudeCliVersionRunner runner)
{
    /// <summary>Oldest CLI whose <c>stream-json</c> input/output protocol this adapter speaks.</summary>
    public static readonly ClaudeCliVersion MinimumSupportedVersion = new(2, 0, 0, null);

    private readonly IClaudeCliVersionRunner _runner = runner ?? throw new ArgumentNullException(nameof(runner));

    public async Task<ClaudeVersionProbeResult> ProbeAsync(
        string binaryPath,
        string workingDirectory,
        IReadOnlyDictionary<string, string> environment,
        TimeSpan timeout,
        CancellationToken ct)
    {
        ClaudeVersionCommandResult result;
        try
        {
            result = await _runner.GetVersionAsync(binaryPath, workingDirectory, environment, timeout, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException || !ct.IsCancellationRequested)
        {
            return new(ProbeStatus.Unreachable, null, [$"claude --version could not run: {ex.GetType().Name}."]);
        }

        if (!result.Succeeded)
        {
            var stderr = result.StandardError ?? string.Empty;
            if (stderr.Contains("login", StringComparison.OrdinalIgnoreCase)
                || stderr.Contains("unauthorized", StringComparison.OrdinalIgnoreCase)
                || stderr.Contains("authentication", StringComparison.OrdinalIgnoreCase)
                || stderr.Contains("api key", StringComparison.OrdinalIgnoreCase))
                return new(ProbeStatus.Unauthenticated, null, ["claude --version reported an authentication error."]);
            return new(ProbeStatus.Unreachable, null,
                [string.Create(CultureInfo.InvariantCulture, $"claude --version exited with code {result.ExitCode}.")]);
        }

        if (!ClaudeCliVersion.TryParseCliOutput(result.StandardOutput, out var version))
            return new(ProbeStatus.NotThisProvider, null, ["claude --version output is not '<semver> (Claude Code)'."]);

        if (version < MinimumSupportedVersion)
            return new(ProbeStatus.UnsupportedVersion, version,
                [$"Claude Code {version} is below the minimum stream-json version {MinimumSupportedVersion}."]);

        return new(ProbeStatus.Ready, version, [$"Probed Claude Code {version} (stream-json)."]);
    }
}
