using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Providers.Codex.Protocol;
using Noe.Providers.Codex.Transport;

namespace Noe.Providers.Codex;

/// <summary>Detected schema generation for Codex native <c>features.async_compaction</c>.</summary>
public enum CodexAsyncCompactionSchema
{
    /// <summary>Unknown, unparseable, or pre-0.162 version — fail closed (do not auto-emit async compaction config).</summary>
    Unsupported,

    /// <summary>Codex 0.162.x and early 0.163 prereleases require boolean <c>features.async_compaction = true</c>.</summary>
    BooleanLegacy,

    /// <summary>Codex 0.163.5+ (with unset <c>model_auto_compact_token_limit</c>) accepts table threshold config.</summary>
    TableThreshold,
}

/// <summary>Parsed Codex CLI/app-server version metadata and async compaction capability classification.</summary>
public sealed record CodexVersionInfo(
    string RawVersion,
    string NormalizedVersion,
    Version? ParsedVersion,
    bool IsPrerelease,
    CodexAsyncCompactionSchema AsyncCompactionSchema)
{
    public bool SupportsAsyncCompaction => AsyncCompactionSchema != CodexAsyncCompactionSchema.Unsupported;
    public bool SupportsTableThresholdConfig => AsyncCompactionSchema == CodexAsyncCompactionSchema.TableThreshold;

    public static CodexVersionInfo Unknown(string raw = "unknown") =>
        new(raw, "0.0.0-unknown", null, IsPrerelease: false, CodexAsyncCompactionSchema.Unsupported);
}

/// <summary>
/// Builds validated JSON config entries and TOML fragments for Codex native async compaction.
/// Never emits raw secrets and fails closed to empty output when the version schema is unsupported.
/// </summary>
public static class CodexCompactionConfigBuilder
{
    public static readonly Version MinimumBooleanAsyncCompactionVersion = new(0, 162, 0);
    public static readonly Version MinimumTableThresholdVersion = new(0, 163, 5);

    public static CodexAsyncCompactionSchema ResolveSchema(
        CodexVersionInfo versionInfo,
        long? modelAutoCompactTokenLimit)
    {
        ArgumentNullException.ThrowIfNull(versionInfo);

        if (versionInfo.AsyncCompactionSchema == CodexAsyncCompactionSchema.Unsupported)
        {
            return CodexAsyncCompactionSchema.Unsupported;
        }

        if (versionInfo.AsyncCompactionSchema == CodexAsyncCompactionSchema.TableThreshold
            && modelAutoCompactTokenLimit is null)
        {
            return CodexAsyncCompactionSchema.TableThreshold;
        }

        return CodexAsyncCompactionSchema.BooleanLegacy;
    }

    public static IReadOnlyList<KeyValuePair<string, CodexConfigValue>> BuildThreadConfigEntries(
        CodexVersionInfo versionInfo,
        long? modelAutoCompactTokenLimit,
        CodexProviderOptions options)
    {
        ArgumentNullException.ThrowIfNull(versionInfo);
        ArgumentNullException.ThrowIfNull(options);

        var entries = new List<KeyValuePair<string, CodexConfigValue>>();

        if (options.EnableUpdatePlanTool is { } updatePlan)
        {
            AddValidatedEntry(entries, "tools.update_plan.enabled", CodexConfigValue.FromBoolean(updatePlan));
        }

        if (options.McpOptionalStartupGraceMs is { } graceMs)
        {
            if (graceMs < 0)
            {
                throw new ArgumentOutOfRangeException(nameof(options), "McpOptionalStartupGraceMs must be non-negative.");
            }

            AddValidatedEntry(entries, "mcp_optional_startup_grace_ms", CodexConfigValue.FromInt64(graceMs));
        }

        if (options.EnableConcurrentReasoningSummaries is { } concurrentSummaries)
        {
            AddValidatedEntry(entries, "features.concurrent_reasoning_summaries", CodexConfigValue.FromBoolean(concurrentSummaries));
        }

        if (options.EnableAsyncCompaction)
        {
            var schema = ResolveSchema(versionInfo, modelAutoCompactTokenLimit);
            switch (schema)
            {
                case CodexAsyncCompactionSchema.BooleanLegacy:
                    AddValidatedEntry(entries, "features.async_compaction", CodexConfigValue.FromBoolean(true));
                    if (options.SuppressUnstableFeaturesWarning)
                    {
                        AddValidatedEntry(entries, "suppress_unstable_features_warning", CodexConfigValue.FromBoolean(true));
                    }

                    break;

                case CodexAsyncCompactionSchema.TableThreshold:
                    var threshold = ValidateThresholdPercent(options.AsyncCompactionThresholdPercent);
                    AddValidatedEntry(entries, "features.async_compaction", CodexConfigValue.AsyncCompactionTable(threshold));
                    if (options.SuppressUnstableFeaturesWarning)
                    {
                        AddValidatedEntry(entries, "suppress_unstable_features_warning", CodexConfigValue.FromBoolean(true));
                    }

                    break;

                case CodexAsyncCompactionSchema.Unsupported:
                    // Fail closed: emit nothing for unknown/unparseable/unsupported versions.
                    break;
            }
        }

        return entries;
    }

    /// <summary>
    /// Emits a validated <c>CODEX_HOME/config.toml</c> fragment matching the probed generation.
    /// Returns an empty string when async compaction is disabled or unsupported.
    /// </summary>
    public static string BuildTomlFragment(
        CodexVersionInfo versionInfo,
        long? modelAutoCompactTokenLimit,
        int thresholdPercent = 85,
        bool suppressUnstableFeaturesWarning = true)
    {
        ArgumentNullException.ThrowIfNull(versionInfo);

        var schema = ResolveSchema(versionInfo, modelAutoCompactTokenLimit);
        if (schema == CodexAsyncCompactionSchema.Unsupported)
        {
            return string.Empty;
        }

        var sb = new StringBuilder();
        if (suppressUnstableFeaturesWarning)
        {
            sb.Append("suppress_unstable_features_warning = true\n");
        }

        if (schema == CodexAsyncCompactionSchema.BooleanLegacy)
        {
            sb.Append("[features]\n");
            sb.Append("async_compaction = true\n");
        }
        else
        {
            var validated = ValidateThresholdPercent(thresholdPercent);
            sb.Append("[features.async_compaction]\n");
            sb.Append("enabled = true\n");
            sb.Append(CultureInfo.InvariantCulture, $"model_async_compact_threshold_percent = {validated}\n");
        }

        return sb.ToString();
    }

    public static int ValidateThresholdPercent(int thresholdPercent)
    {
        if (thresholdPercent is < 1 or > 100)
        {
            throw new ArgumentOutOfRangeException(
                nameof(thresholdPercent),
                thresholdPercent,
                "Async compaction threshold percent must be between 1 and 100.");
        }

        return thresholdPercent;
    }

    private static void AddValidatedEntry(
        List<KeyValuePair<string, CodexConfigValue>> entries,
        string key,
        CodexConfigValue value)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(key);
        if (CodexProviderOptions.IsSensitiveKey(key))
        {
            throw new InvalidOperationException($"Refusing to emit sensitive config key '{key}' in Codex thread config.");
        }

        entries.Add(new KeyValuePair<string, CodexConfigValue>(key, value));
    }
}

/// <summary>
/// Probes Codex CLI version and computes truthful <see cref="ProviderGeneration"/> and
/// <see cref="ProviderCapabilities"/> (failing closed on unknown or unparseable versions).
/// </summary>
public static partial class CodexVersionProbe
{
    public const string MinimumSupportedVersion = "0.162.0";

    [GeneratedRegex(@"^(?:codex(?:-cli)?\s+)?v?(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)(?<pre>-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex SemVerRegex();

    [GeneratedRegex(@"/(?<ver>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)", RegexOptions.CultureInvariant)]
    private static partial Regex UserAgentVersionRegex();

    public static CodexVersionInfo ParseVersion(string? rawOutput)
    {
        if (string.IsNullOrWhiteSpace(rawOutput))
        {
            return CodexVersionInfo.Unknown(rawOutput ?? string.Empty);
        }

        var trimmed = rawOutput.Trim();
        if (trimmed.Contains('<') || trimmed.IndexOfAny(['\r', '\n']) >= 0)
        {
            return CodexVersionInfo.Unknown(trimmed);
        }

        var match = SemVerRegex().Match(trimmed);
        if (!match.Success)
        {
            return CodexVersionInfo.Unknown(trimmed);
        }

        return ClassifyMatch(trimmed, match);
    }

    public static CodexVersionInfo ParseUserAgentVersion(string? userAgent)
    {
        if (string.IsNullOrWhiteSpace(userAgent))
        {
            return CodexVersionInfo.Unknown();
        }

        var trimmed = userAgent.Trim();
        if (trimmed.Contains('<') || trimmed.IndexOfAny(['\r', '\n']) >= 0)
        {
            return CodexVersionInfo.Unknown(trimmed);
        }

        var match = UserAgentVersionRegex().Match(trimmed);
        if (match.Success)
        {
            return ParseVersion(match.Groups["ver"].Value);
        }

        return ParseVersion(trimmed);
    }

    public static ProviderCapabilities BuildCapabilities(
        CodexVersionInfo versionInfo,
        bool enableAsyncCompaction)
    {
        ArgumentNullException.ThrowIfNull(versionInfo);

        if (versionInfo.ParsedVersion is not { } parsed)
        {
            return ProviderCapabilities.None;
        }

        var capabilities =
            ProviderCapabilities.Streaming
            | ProviderCapabilities.Steer
            | ProviderCapabilities.Interrupt
            | ProviderCapabilities.ToolCalls
            | ProviderCapabilities.Compact
            | ProviderCapabilities.ResumeBySessionId
            | ProviderCapabilities.CacheTelemetry
            | ProviderCapabilities.Elicitation;

        if (parsed >= CodexCompactionConfigBuilder.MinimumBooleanAsyncCompactionVersion)
        {
            capabilities |= ProviderCapabilities.Fork;
            if (enableAsyncCompaction && versionInfo.SupportsAsyncCompaction)
            {
                capabilities |= ProviderCapabilities.NativeAsyncCompaction;
            }
        }

        return capabilities;
    }

    public static async Task<(ProbeResult Result, CodexVersionInfo VersionInfo)> ProbeAsync(
        CodexProviderOptions options,
        ICodexCliVersionRunner versionRunner,
        string workingDirectory,
        IReadOnlyDictionary<string, string>? hostEnvironment,
        TimeProvider timeProvider,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(options);
        ArgumentNullException.ThrowIfNull(versionRunner);
        ArgumentNullException.ThrowIfNull(timeProvider);

        ct.ThrowIfCancellationRequested();

        var probedAt = timeProvider.GetUtcNow();
        var diagnostics = new List<string>();
        var isolatedEnv = CodexEnvironmentBuilder.BuildIsolatedEnvironment(
            options.InstanceId,
            codexHomeRoot: options.CodexHomeDirectory,
            workspacePath: workingDirectory,
            allowedAmbientKeys: options.AllowedAmbientEnvironmentKeys,
            explicitOverrides: options.EnvironmentOverrides,
            hostEnvironment: hostEnvironment);

        CodexVersionCommandResult commandResult;
        try
        {
            commandResult = await versionRunner
                .GetVersionAsync(options.BinaryPath, workingDirectory, isolatedEnv, ct)
                .ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            diagnostics.Add($"Failed to invoke Codex CLI: {ex.GetType().Name}");
            return (
                new ProbeResult(options.InstanceId, ProbeStatus.Unreachable, null, ProviderCapabilities.None, probedAt, diagnostics),
                CodexVersionInfo.Unknown());
        }

        if (!commandResult.Succeeded)
        {
            var stderr = commandResult.StandardError ?? string.Empty;
            if (stderr.Contains("unauthorized", StringComparison.OrdinalIgnoreCase)
                || stderr.Contains("authentication", StringComparison.OrdinalIgnoreCase)
                || stderr.Contains("api key", StringComparison.OrdinalIgnoreCase))
            {
                diagnostics.Add("Codex CLI reported an authentication error during probe.");
                return (
                    new ProbeResult(options.InstanceId, ProbeStatus.Unauthenticated, null, ProviderCapabilities.None, probedAt, diagnostics),
                    CodexVersionInfo.Unknown());
            }

            diagnostics.Add($"Codex CLI version check exited with code {commandResult.ExitCode}.");
            return (
                new ProbeResult(options.InstanceId, ProbeStatus.Unreachable, null, ProviderCapabilities.None, probedAt, diagnostics),
                CodexVersionInfo.Unknown());
        }

        var versionInfo = ParseVersion(commandResult.StandardOutput);
        if (versionInfo.ParsedVersion is null)
        {
            // Fail closed: report UnsupportedVersion with no capabilities when version cannot be parsed.
            var unknownGen = ProviderGeneration.Codex("0.0.0-unknown");
            diagnostics.Add("Codex CLI --version output could not be parsed; failing closed with no capabilities.");
            return (
                new ProbeResult(options.InstanceId, ProbeStatus.UnsupportedVersion, unknownGen, ProviderCapabilities.None, probedAt, diagnostics),
                versionInfo);
        }

        var generation = ProviderGeneration.Codex(versionInfo.NormalizedVersion);
        var capabilities = BuildCapabilities(versionInfo, options.EnableAsyncCompaction);

        if (!versionInfo.SupportsAsyncCompaction)
        {
            diagnostics.Add($"Probed Codex app-server {versionInfo.NormalizedVersion}; async compaction disabled (requires >= {MinimumSupportedVersion}).");
            return (
                new ProbeResult(options.InstanceId, ProbeStatus.Degraded, generation, capabilities, probedAt, diagnostics),
                versionInfo);
        }

        diagnostics.Add($"Probed Codex app-server {versionInfo.NormalizedVersion} (async compaction schema: {versionInfo.AsyncCompactionSchema}).");
        return (
            new ProbeResult(options.InstanceId, ProbeStatus.Ready, generation, capabilities, probedAt, diagnostics),
            versionInfo);
    }

    private static CodexVersionInfo ClassifyMatch(string raw, Match match)
    {
        if (!int.TryParse(match.Groups["major"].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var major)
            || !int.TryParse(match.Groups["minor"].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var minor)
            || !int.TryParse(match.Groups["patch"].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var patch))
        {
            return CodexVersionInfo.Unknown(raw);
        }

        var prereleaseSuffix = match.Groups["pre"].Value;
        var isPrerelease = !string.IsNullOrEmpty(prereleaseSuffix);
        var normalized = isPrerelease
            ? string.Create(CultureInfo.InvariantCulture, $"{major}.{minor}.{patch}{prereleaseSuffix}")
            : string.Create(CultureInfo.InvariantCulture, $"{major}.{minor}.{patch}");

        var parsed = new Version(major, minor, patch);

        CodexAsyncCompactionSchema schema;
        if (parsed < CodexCompactionConfigBuilder.MinimumBooleanAsyncCompactionVersion)
        {
            schema = CodexAsyncCompactionSchema.Unsupported;
        }
        else if (parsed < CodexCompactionConfigBuilder.MinimumTableThresholdVersion
                 || (parsed == CodexCompactionConfigBuilder.MinimumTableThresholdVersion && isPrerelease))
        {
            schema = CodexAsyncCompactionSchema.BooleanLegacy;
        }
        else
        {
            schema = CodexAsyncCompactionSchema.TableThreshold;
        }

        return new CodexVersionInfo(raw, normalized, parsed, isPrerelease, schema);
    }
}
