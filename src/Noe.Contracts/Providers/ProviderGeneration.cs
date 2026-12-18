using System.Globalization;
using System.Text.Json.Serialization;

namespace Noe.Contracts.Providers;

/// <summary>The six day-1 harness families (§12.2).</summary>
public enum ProviderKind { DirectApi, OpenCode, Codex, ClaudeCode, Antigravity, Pi }

/// <summary>
/// The seven entries of the executable harness parity matrix (§13). OpenCode v1 and v2 are distinct
/// generations with distinct fixtures, adapters and compaction packets.
/// </summary>
public enum HarnessParity { DirectApi, OpenCodeV1, OpenCodeV2, Codex, ClaudeCode, Antigravity, Pi }

/// <summary>A probed (never assumed) harness generation: parity entry plus wire protocol and version.</summary>
public sealed record ProviderGeneration
{
    /// <summary>OpenCode v2 background-compaction configuration is version-gated (§12.2).</summary>
    public const string OpenCodeV2BackgroundCompactionMinimum = "2.3.1";

    [JsonConstructor]
    public ProviderGeneration(ProviderKind kind, HarnessParity parity, string protocol, string version)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(protocol);
        ArgumentException.ThrowIfNullOrWhiteSpace(version);
        if (KindOf(parity) != kind)
            throw new ArgumentException($"Parity entry {parity} does not belong to provider kind {kind}.", nameof(parity));
        Kind = kind;
        Parity = parity;
        Protocol = protocol;
        Version = version;
    }

    public ProviderGeneration(HarnessParity parity, string version) : this(KindOf(parity), parity, ProtocolOf(parity), version) { }

    public ProviderKind Kind { get; }
    public HarnessParity Parity { get; }

    /// <summary>Wire protocol, for example <c>http-sse</c>, <c>stdio-jsonrpc</c>, <c>stream-json</c>, <c>acp</c>.</summary>
    public string Protocol { get; }

    /// <summary>Probed version string (CLI, app-server, server or provider profile version).</summary>
    public string Version { get; }

    /// <summary>Stable key for registries and fixtures, for example <c>openCodeV2/2.3.1</c>.</summary>
    [JsonIgnore]
    public string Key => string.Create(CultureInfo.InvariantCulture, $"{JsonNamingPolicyName(Parity)}/{Version}");

    /// <summary>All seven parity entries, in matrix order.</summary>
    public static IReadOnlyList<HarnessParity> ParityEntries { get; } = Enum.GetValues<HarnessParity>();

    public static ProviderKind KindOf(HarnessParity parity) => parity switch
    {
        HarnessParity.DirectApi => ProviderKind.DirectApi,
        HarnessParity.OpenCodeV1 or HarnessParity.OpenCodeV2 => ProviderKind.OpenCode,
        HarnessParity.Codex => ProviderKind.Codex,
        HarnessParity.ClaudeCode => ProviderKind.ClaudeCode,
        HarnessParity.Antigravity => ProviderKind.Antigravity,
        HarnessParity.Pi => ProviderKind.Pi,
        _ => throw new ArgumentOutOfRangeException(nameof(parity), parity, "Unknown parity entry.")
    };

    public static string ProtocolOf(HarnessParity parity) => parity switch
    {
        HarnessParity.DirectApi => "http-sse",
        HarnessParity.OpenCodeV1 or HarnessParity.OpenCodeV2 => "http-sse",
        HarnessParity.Codex => "stdio-jsonrpc",
        HarnessParity.ClaudeCode => "stream-json",
        HarnessParity.Antigravity => "acp",
        HarnessParity.Pi => "rpc",
        _ => throw new ArgumentOutOfRangeException(nameof(parity), parity, "Unknown parity entry.")
    };

    public static ProviderGeneration DirectApi(string profileVersion) => new(HarnessParity.DirectApi, profileVersion);
    public static ProviderGeneration OpenCodeV1(string version) => new(HarnessParity.OpenCodeV1, version);
    public static ProviderGeneration OpenCodeV2(string version) => new(HarnessParity.OpenCodeV2, version);
    public static ProviderGeneration Codex(string appServerVersion) => new(HarnessParity.Codex, appServerVersion);
    public static ProviderGeneration ClaudeCode(string cliVersion) => new(HarnessParity.ClaudeCode, cliVersion);
    public static ProviderGeneration Antigravity(string agyVersion) => new(HarnessParity.Antigravity, agyVersion);
    public static ProviderGeneration Pi(string version) => new(HarnessParity.Pi, version);

    /// <summary>
    /// Compares the numeric part of <see cref="Version"/> against <paramref name="minimum"/>. An unparseable
    /// version is never "at least" anything, so version-gated features stay disabled (fail closed).
    /// </summary>
    public bool IsAtLeast(string minimum) =>
        TryParseNumericVersion(Version, out var actual) && TryParseNumericVersion(minimum, out var required) && actual >= required;

    private static bool TryParseNumericVersion(string text, out System.Version version)
    {
        var span = text.AsSpan().Trim();
        if (span.Length > 0 && (span[0] == 'v' || span[0] == 'V'))
            span = span[1..];
        int end = span.IndexOfAny('-', '+', ' ');
        if (end >= 0)
            span = span[..end];
        if (System.Version.TryParse(span, out var parsed))
        {
            version = new System.Version(parsed.Major, parsed.Minor, Math.Max(parsed.Build, 0), Math.Max(parsed.Revision, 0));
            return true;
        }
        if (int.TryParse(span, NumberStyles.None, CultureInfo.InvariantCulture, out int major))
        {
            version = new System.Version(major, 0, 0, 0);
            return true;
        }
        version = new System.Version();
        return false;
    }

    private static string JsonNamingPolicyName(HarnessParity parity)
    {
        string name = parity.ToString();
        return string.Concat(char.ToLowerInvariant(name[0]).ToString(), name[1..]);
    }
}
