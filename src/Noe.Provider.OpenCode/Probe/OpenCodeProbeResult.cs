namespace Noe.Provider.OpenCode.Probe;

/// <summary>
/// Outcome status of an OpenCode HTTP server or CLI version probe.
/// </summary>
public enum OpenCodeProbeStatus
{
    Success = 0,
    Unauthorized = 1,
    NotOpenCode = 2,
    InvalidUrl = 3,
    Unreachable = 4,
    TimedOut = 5,
}

/// <summary>
/// Options controlling an <see cref="OpenCodeVersionProbe"/> request.
/// </summary>
public sealed record OpenCodeProbeOptions
{
    /// <summary>
    /// Optional Basic auth password (sent with UTF-8 username <c>opencode</c>).
    /// </summary>
    public string? ServerPassword { get; init; }

    /// <summary>
    /// Per-endpoint probe request timeout. Defaults to 5 seconds.
    /// </summary>
    public TimeSpan RequestTimeout { get; init; } = TimeSpan.FromSeconds(5);

    public override string ToString()
    {
        var passwordDisplay = string.IsNullOrEmpty(ServerPassword) ? "<null>" : "<redacted>";
        return $"OpenCodeProbeOptions {{ ServerPassword = {passwordDisplay}, RequestTimeout = {RequestTimeout} }}";
    }
}

/// <summary>
/// Result of probing an OpenCode HTTP server or CLI binary.
/// </summary>
public sealed record OpenCodeProbeResult(
    OpenCodeProbeStatus Status,
    OpenCodeGeneration Generation,
    OpenCodeSemanticVersion? Version,
    int? ServerPid = null,
    string? MatchedEndpoint = null,
    string? ErrorDetail = null)
{
    /// <summary>
    /// True when the probe positively identified an OpenCode v1 or v2 server.
    /// </summary>
    public bool IsSuccess => Status == OpenCodeProbeStatus.Success && Generation != OpenCodeGeneration.Unknown;

    /// <summary>
    /// Raw semantic version string when identified.
    /// </summary>
    public string? RawVersion => Version?.Raw;

    /// <summary>
    /// True only for OpenCode v2 servers at or above version <c>2.3.1</c>.
    /// </summary>
    public bool SupportsV2NativeBackgroundCompaction =>
        Generation == OpenCodeGeneration.V2 &&
        Version is { } version &&
        version.SupportsV2NativeBackgroundCompaction;

    public static OpenCodeProbeResult Succeeded(
        OpenCodeGeneration generation,
        OpenCodeSemanticVersion version,
        int? serverPid = null,
        string? matchedEndpoint = null) =>
        new(OpenCodeProbeStatus.Success, generation, version, serverPid, matchedEndpoint, null);

    public static OpenCodeProbeResult Failed(OpenCodeProbeStatus status, string errorDetail) =>
        new(status, OpenCodeGeneration.Unknown, null, null, null, errorDetail);
}
