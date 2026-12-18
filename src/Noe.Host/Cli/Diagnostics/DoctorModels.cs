using System.Text.RegularExpressions;
using Noe.Host.Config;

namespace Noe.Host.Cli.Diagnostics;

/// <summary>Outcome of an individual <c>noe doctor</c> check or aggregated report (§25).</summary>
public enum DoctorCheckStatus
{
    Pass,
    Warn,
    Fail,
    Skip,
}

/// <summary>Structured result produced by a single <see cref="INoeDoctorProbe"/>.</summary>
public sealed record DoctorCheckResult(
    string Id,
    string Category,
    string Title,
    DoctorCheckStatus Status,
    string Summary,
    string? Remediation,
    long DurationMs,
    IReadOnlyDictionary<string, string>? Details = null);

/// <summary>Aggregated deterministic diagnostic report produced by <see cref="NoeDoctorService"/>.</summary>
public sealed record DoctorReport(
    DateTimeOffset GeneratedAtUtc,
    DoctorCheckStatus OverallStatus,
    IReadOnlyList<DoctorCheckResult> Checks);

/// <summary>Execution context passed to every <see cref="INoeDoctorProbe"/>.</summary>
public sealed class DoctorCheckContext
{
    public DoctorCheckContext(
        NoeConfig config,
        NoePaths paths,
        TimeProvider timeProvider,
        string? configPath = null,
        NoeConfigLoadResult? configLoadResult = null,
        bool strict = false)
    {
        Config = config ?? throw new ArgumentNullException(nameof(config));
        Paths = paths ?? throw new ArgumentNullException(nameof(paths));
        TimeProvider = timeProvider ?? throw new ArgumentNullException(nameof(timeProvider));
        ConfigPath = configPath;
        ConfigLoadResult = configLoadResult;
        Strict = strict;
    }

    public NoeConfig Config { get; }

    public NoePaths Paths { get; }

    public TimeProvider TimeProvider { get; }

    public string? ConfigPath { get; }

    public NoeConfigLoadResult? ConfigLoadResult { get; }

    public bool Strict { get; }
}

/// <summary>Options controlling a single <see cref="NoeDoctorService.RunAsync"/> execution.</summary>
public sealed record DoctorRunOptions
{
    public string? ConfigPath { get; init; }

    public string? DataDir { get; init; }

    public bool Strict { get; init; }

    public NoeConfig? ConfigOverride { get; init; }

    public NoeConfigLoadResult? ConfigLoadResultOverride { get; init; }
}

/// <summary>Composable diagnostic probe executed by <see cref="NoeDoctorService"/>.</summary>
public interface INoeDoctorProbe
{
    string Id { get; }

    string Category { get; }

    string Title { get; }

    int Order => 100;

    ValueTask<DoctorCheckResult> RunAsync(DoctorCheckContext context, CancellationToken ct = default);
}

/// <summary>Canonical identifiers for the 12 built-in <c>noe doctor</c> checks.</summary>
public static class DoctorCheckIds
{
    public const string ConfigSchema = "config-schema";
    public const string SqliteIntegrity = "sqlite-integrity";
    public const string CertificatesTls = "certificates-tls";
    public const string NetBirdMesh = "netbird-mesh";
    public const string Agent37Config = "agent37-config";
    public const string GitHubBranchProtection = "github-branch-protection";
    public const string OrphanedSandboxesPeers = "orphaned-sandboxes-peers";
    public const string GoldenImageStaleness = "golden-image-staleness";
    public const string HarnessParity = "harness-parity";
    public const string BackupRecencyDrill = "backup-recency-drill";
    public const string QuarantineState = "quarantine-state";
    public const string VaultPlaintextGuard = "vault-plaintext-guard";

    public static readonly IReadOnlyList<string> All =
    [
        ConfigSchema,
        SqliteIntegrity,
        CertificatesTls,
        NetBirdMesh,
        Agent37Config,
        GitHubBranchProtection,
        OrphanedSandboxesPeers,
        GoldenImageStaleness,
        HarnessParity,
        BackupRecencyDrill,
        QuarantineState,
        VaultPlaintextGuard,
    ];
}

/// <summary>JSON schema for local <c>toolchain.lock.json</c> golden-image metadata.</summary>
public sealed record ToolchainLockDocument(
    DateTimeOffset? BuiltAtUtc = null,
    DateTimeOffset? UpdatedAtUtc = null,
    DateTimeOffset? GeneratedAtUtc = null,
    string? BaseDigest = null,
    string? ImageDigest = null,
    string? PinnedDigest = null,
    string? BaseTag = null,
    bool? CredentialFreeVerified = null,
    IReadOnlyList<ToolchainLockSnapshot>? Snapshots = null,
    IReadOnlyList<ToolchainLockSnapshot>? Images = null);

/// <summary>Individual snapshot/image entry inside <c>toolchain.lock.json</c>.</summary>
public sealed record ToolchainLockSnapshot(
    string Name,
    DateTimeOffset? BuiltAtUtc = null,
    string? PinnedDigest = null,
    string? BaseDigest = null,
    bool? CredentialFreeVerified = null);

/// <summary>Source-generated JSON reader model for <c>quarantine.json</c> written by <c>RestoreService</c> (§21.3).</summary>
public sealed record QuarantineFileDocument(
    int SchemaVersion,
    bool Quarantined,
    string? Reason,
    string? BackupGenerationId,
    string? SourcePeerId,
    string? SourceIncarnation,
    string? NewIncarnation,
    DateTimeOffset? RestoredAtUtc,
    int QuarantinedEffectsCount,
    bool ExternalEffectsDisabled,
    bool AuthorityClaimDisabled);

/// <summary>Durable summary written to <c>last-drill.json</c> in the backup root by <c>noe drill</c>.</summary>
public sealed record LastDrillRecord(
    string DrillId,
    string BackupGenerationId,
    bool Passed,
    DateTimeOffset ExecutedAtUtc,
    long DurationMs,
    int VerifiedJournals,
    int VerifiedAttachments,
    int QuarantinedEffectsCount,
    string? MintedIncarnation,
    string? FailureReason)
{
    public const string FileName = "last-drill.json";
}

/// <summary>Configuration options registered via <c>AddNoeDiagnostics</c>.</summary>
public sealed class NoeDiagnosticsOptions
{
    /// <summary>Warn when a TLS certificate expires within this many days (default 14).</summary>
    public int CertificateWarnDays { get; set; } = 14;

    /// <summary>Warn when a golden image or <c>toolchain.lock.json</c> is older than this many days (default 30).</summary>
    public int GoldenImageMaxAgeDays { get; set; } = 30;

    /// <summary>Warn when the newest backup or passing restore drill is older than this many days (default 14).</summary>
    public int BackupDrillThresholdDays { get; set; } = 14;

    /// <summary>Optional explicit path to <c>toolchain.lock.json</c>. Defaults to <c>&lt;NOE_HOME&gt;/toolchain.lock.json</c>.</summary>
    public string? ToolchainLockPath { get; set; }

    /// <summary>
    /// Opt-in flag allowing unauthenticated loopback callers to access diagnostics endpoints (default <c>false</c>, fail-closed).
    /// Authenticated non-owner/non-admin callers remain forbidden even when this option is enabled.
    /// </summary>
    public bool AllowAnonymousLocalAdmin { get; set; }
}

/// <summary>
/// Secret redactor ensuring tokens, API keys, passwords, and private keys are never emitted
/// in doctor diagnostics, recoverability details, or CLI output.
/// </summary>
public static partial class DoctorSecretRedactor
{
    public const string RedactedPlaceholder = "[REDACTED]";

    public static string RedactText(string? value)
    {
        if (string.IsNullOrEmpty(value))
        {
            return string.Empty;
        }

        var redacted = PemPrivateKeyRegex().Replace(value, RedactedPlaceholder);
        redacted = UrlCredentialsRegex().Replace(redacted, "$1$2:" + RedactedPlaceholder + "@");
        redacted = BearerTokenRegex().Replace(redacted, "$1" + RedactedPlaceholder);
        redacted = KnownTokenPrefixRegex().Replace(redacted, RedactedPlaceholder);
        redacted = KeyValueSecretRegex().Replace(redacted, "$1" + RedactedPlaceholder);
        return redacted;
    }

    public static string? RedactNullable(string? value) =>
        value is null ? null : RedactText(value);

    public static IReadOnlyDictionary<string, string>? RedactDetails(IReadOnlyDictionary<string, string>? details)
    {
        if (details is null || details.Count == 0)
        {
            return details;
        }

        var sanitized = new Dictionary<string, string>(details.Count, StringComparer.Ordinal);
        foreach (var (key, value) in details)
        {
            if (IsSensitiveDetailKey(key, value))
            {
                sanitized[key] = RedactedPlaceholder;
            }
            else
            {
                sanitized[key] = RedactText(value);
            }
        }

        return sanitized;
    }

    public static DoctorCheckResult SanitizeResult(DoctorCheckResult result)
    {
        ArgumentNullException.ThrowIfNull(result);
        return result with
        {
            Summary = RedactText(result.Summary),
            Remediation = RedactNullable(result.Remediation),
            Details = RedactDetails(result.Details),
        };
    }

    public static bool IsSensitiveDetailKey(string key) => IsSensitiveDetailKey(key, value: null);

    public static bool IsSensitiveDetailKey(string key, string? value)
    {
        if (string.IsNullOrWhiteSpace(key))
        {
            return false;
        }

        var lower = key.ToLowerInvariant();
        if (lower.EndsWith("_ref", StringComparison.Ordinal) ||
            (lower.EndsWith("ref", StringComparison.Ordinal) && lower.Contains("secret", StringComparison.Ordinal)))
        {
            // Only skip redaction for *_ref keys when the value is a valid vault secret reference name;
            // literal tokens accidentally stored in a *_ref field must still be redacted.
            if (value is not null && NoeConfigValidator.IsSecretReference(value))
            {
                return false;
            }
        }

        return lower.Contains("token", StringComparison.Ordinal)
            || lower.Contains("secret", StringComparison.Ordinal)
            || lower.Contains("password", StringComparison.Ordinal)
            || lower.Contains("passwd", StringComparison.Ordinal)
            || lower.Contains("pwd", StringComparison.Ordinal)
            || lower.Contains("apikey", StringComparison.Ordinal)
            || lower.Contains("api_key", StringComparison.Ordinal)
            || lower.Contains("accountkey", StringComparison.Ordinal)
            || lower.Contains("account_key", StringComparison.Ordinal)
            || lower.Contains("sharedaccesskey", StringComparison.Ordinal)
            || lower.Contains("shared_access_key", StringComparison.Ordinal)
            || lower.Contains("private_key", StringComparison.Ordinal)
            || lower.Contains("privatekey", StringComparison.Ordinal)
            || lower.Contains("authorization", StringComparison.Ordinal)
            || lower.Contains("credential", StringComparison.Ordinal);
    }

    [GeneratedRegex(@"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----", RegexOptions.CultureInvariant)]
    private static partial Regex PemPrivateKeyRegex();

    [GeneratedRegex(@"([a-zA-Z][a-zA-Z0-9+.\-]*://)([^/@:\s]+):([^/@\s]+)@", RegexOptions.CultureInvariant)]
    private static partial Regex UrlCredentialsRegex();

    [GeneratedRegex(@"(?i)\b(Bearer\s+|Basic\s+|Token\s+)[A-Za-z0-9._\-~+/=]{8,}", RegexOptions.CultureInvariant)]
    private static partial Regex BearerTokenRegex();

    [GeneratedRegex(@"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{12,}\b|\bgithub_pat_[A-Za-z0-9_]{16,}\b|\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_\-]{12,}\b|\ba37_[A-Za-z0-9_\-]{10,}\b|\bnbp_[A-Za-z0-9_\-]{10,}\b|\bAIza[0-9A-Za-z\-_]{20,}\b", RegexOptions.CultureInvariant)]
    private static partial Regex KnownTokenPrefixRegex();

    [GeneratedRegex(@"(?i)\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|bearer[_-]?token|private[_-]?key|client[_-]?secret|webhook[_-]?secret|account[_-]?key|shared[_-]?access[_-]?key|password|passwd|pwd|token|secret)\s*[:=]\s*)(?:""[^""]*""|'[^']*'|[^\s,;]+)", RegexOptions.CultureInvariant)]
    private static partial Regex KeyValueSecretRegex();
}
