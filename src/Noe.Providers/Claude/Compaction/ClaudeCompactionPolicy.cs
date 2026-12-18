namespace Noe.Providers.Claude.Compaction;

public enum ClaudeCompactionPath
{
    /// <summary>Blocking native <c>/compact</c>, sent only on an idle turn.</summary>
    NativeCompact,

    /// <summary>Speculative fork + <c>/compact</c> on the copy + verified transcript splice (K03).</summary>
    TranscriptBridge,
}

public sealed record ClaudeCompactionDecision(ClaudeCompactionPath Path, string Reason)
{
    public bool UsesBridge => Path == ClaudeCompactionPath.TranscriptBridge;
}

/// <summary>
/// Chooses between the verified transcript bridge and native <c>/compact</c>. Fails closed: the bridge is used only when
/// the probed CLI version is in the adapter's allowlist, a seam is registered, the seam itself verifies that version,
/// and the running session reported no different version.
/// </summary>
public static class ClaudeCompactionPolicy
{
    public static ClaudeCompactionDecision Decide(
        string? probedCliVersion,
        string? sessionCliVersion,
        IReadOnlyCollection<string> verifiedCliVersions,
        IClaudeTranscriptCompactionSeam? seam)
    {
        ArgumentNullException.ThrowIfNull(verifiedCliVersions);
        if (string.IsNullOrWhiteSpace(probedCliVersion))
            return Native("no-probed-cli-version");
        if (!verifiedCliVersions.Contains(probedCliVersion, StringComparer.Ordinal))
            return Native($"cli-version-not-allowlisted:{probedCliVersion}");
        if (seam is null)
            return Native("transcript-seam-not-registered");
        if (!seam.VerifiedCliVersions.Contains(probedCliVersion, StringComparer.Ordinal))
            return Native($"seam-does-not-verify:{probedCliVersion}");
        if (sessionCliVersion is not null && !string.Equals(sessionCliVersion, probedCliVersion, StringComparison.Ordinal))
            return Native($"session-cli-version-mismatch:{sessionCliVersion}");
        return new ClaudeCompactionDecision(ClaudeCompactionPath.TranscriptBridge, $"verified-cli-version:{probedCliVersion}");
    }

    private static ClaudeCompactionDecision Native(string reason) => new(ClaudeCompactionPath.NativeCompact, reason);
}
