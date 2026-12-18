using System.Globalization;
using System.Text;
using System.Text.Json.Serialization;
using Noe.Primitives;
using Noe.Providers.Claude.Transport;

namespace Noe.Providers.Claude;

/// <summary>Wire values accepted by <c>claude --permission-mode</c>.</summary>
public enum ClaudePermissionMode
{
    Default,
    AcceptEdits,
    Plan,
    BypassPermissions,
}

/// <summary>
/// Configuration for <see cref="ClaudeCodeProviderAdapter"/> and its managed
/// <c>claude --print --input-format stream-json --output-format stream-json --verbose</c> processes (E06b).
/// Credentials are never read from the ambient environment: they reach the child only through
/// <see cref="ApiKey"/> or <see cref="OAuthToken"/>, and <see cref="ToString"/> never prints them.
/// </summary>
public sealed class ClaudeCodeProviderOptions
{
    /// <summary>Default per-line ceiling for stdout JSONL frames (8 MiB).</summary>
    public const int DefaultMaxLineBytes = 8 * 1024 * 1024;

    /// <summary>
    /// Upper bound for <see cref="ShutdownGracePeriod"/>. Callers with a tighter deadline (the transcript bridge's exit
    /// confirmation, for example) cut the grace period short through their cancellation token; the tree is then killed.
    /// </summary>
    public static readonly TimeSpan MaxShutdownGracePeriod = TimeSpan.FromSeconds(30);

    /// <summary>Stable provider instance identity registered with Noe.</summary>
    public ProviderInstanceId InstanceId { get; set; } = new("claude-code-default");

    /// <summary>Executable name or absolute path of the Claude Code CLI.</summary>
    public string BinaryPath { get; set; } = "claude";

    /// <summary>Working directory used when a session request has no workspace path.</summary>
    public string? DefaultWorkingDirectory { get; set; }

    /// <summary>
    /// Isolated <c>CLAUDE_CONFIG_DIR</c> for this instance; the host's <c>$HOME/.claude</c> is never used. Null creates a
    /// private per-instance directory (mode <c>0700</c> on Unix) that is deleted when the adapter is disposed. An explicit
    /// directory is created with mode <c>0700</c> when missing; an existing one must be a real directory (no symlink or
    /// reparse point) that grants nothing to group or others, or the adapter refuses to launch the CLI.
    /// </summary>
    public string? ConfigDirectory { get; set; }

    /// <summary><c>--model</c> value. Null lets the CLI choose.</summary>
    public string? Model { get; set; }

    /// <summary><c>--append-system-prompt</c> value. Must not start with <c>-</c>.</summary>
    public string? AppendSystemPrompt { get; set; }

    /// <summary><c>--permission-mode</c> value. Null leaves the CLI default.</summary>
    public ClaudePermissionMode? PermissionMode { get; set; }

    /// <summary><c>--max-turns</c> value. Null leaves the CLI default.</summary>
    public int? MaxTurns { get; set; }

    /// <summary><c>--mcp-config &lt;path&gt;</c>. Must be an absolute path.</summary>
    public string? McpConfigPath { get; set; }

    /// <summary>
    /// Adds <c>--strict-mcp-config</c> to every launch (default), so only servers from <see cref="McpConfigPath"/> load and
    /// ambient user or project MCP configuration never does; without <see cref="McpConfigPath"/> no MCP server loads.
    /// </summary>
    public bool StrictMcpConfig { get; set; } = true;

    /// <summary>Adds <c>--include-partial-messages</c> so text and thinking arrive as incremental <c>stream_event</c> deltas.</summary>
    public bool IncludePartialMessages { get; set; } = true;

    /// <summary>
    /// Adds <c>--permission-prompt-tool stdio</c>. Tool permission prompts then arrive as <c>control_request</c>
    /// frames answered by <see cref="IClaudeToolPermissionHandler"/> (deny when none is registered).
    /// </summary>
    public bool PermissionPromptViaStdio { get; set; }

    /// <summary>
    /// Explicit Anthropic API key passed as <c>ANTHROPIC_API_KEY</c>. Never sourced from the host environment and never
    /// serialized.
    /// </summary>
    [JsonIgnore]
    public string? ApiKey { get; set; }

    /// <summary>
    /// Explicit OAuth token passed as <c>CLAUDE_CODE_OAUTH_TOKEN</c>. Never sourced from the host environment and never
    /// serialized.
    /// </summary>
    [JsonIgnore]
    public string? OAuthToken { get; set; }

    /// <summary>Explicit, non-secret environment overrides. Credential-shaped keys are rejected; use the dedicated options.</summary>
    public IReadOnlyDictionary<string, string>? EnvironmentOverrides { get; set; }

    /// <summary>
    /// Exact CLI versions whose transcript schema the compaction bridge is verified against (plan §14.2 R0).
    /// Empty by default: every version falls back to native blocking <c>/compact</c> (fail closed).
    /// </summary>
    public IReadOnlyList<string> VerifiedCompactionCliVersions { get; set; } = [];

    /// <summary>Opt-in for the 1-hour prompt-cache TTL. Off by default: warmth is computed with the 5-minute TTL.</summary>
    public bool UseExtendedPromptCacheTtl { get; set; }

    /// <summary>Context window reported on <c>UsageUpdated</c> until the CLI reports one in <c>result.modelUsage</c>.</summary>
    public long? ContextWindowTokens { get; set; }

    /// <summary>Maximum UTF-8 bytes of a single stdout frame. Larger frames are dropped and reported, never buffered whole.</summary>
    public int MaxLineBytes { get; set; } = DefaultMaxLineBytes;

    /// <summary>Maximum characters of stderr kept for diagnostics.</summary>
    public int MaxStderrChars { get; set; } = 32 * 1024;

    /// <summary>Grace period between closing stdin and killing the process tree. At most <see cref="MaxShutdownGracePeriod"/>.</summary>
    public TimeSpan ShutdownGracePeriod { get; set; } = TimeSpan.FromSeconds(3);

    /// <summary>Timeout for a <c>control_response</c> to an outbound <c>control_request</c>.</summary>
    public TimeSpan ControlResponseTimeout { get; set; } = TimeSpan.FromSeconds(10);

    /// <summary>How long a cancelled turn waits for the CLI's <c>result</c> after an interrupt before the process is torn down.</summary>
    public TimeSpan InterruptDrainTimeout { get; set; } = TimeSpan.FromSeconds(5);

    /// <summary>Timeout for <c>claude --version</c>.</summary>
    public TimeSpan VersionProbeTimeout { get; set; } = TimeSpan.FromSeconds(15);

    /// <summary>Upper bound on <c>RawDiagnostic</c> events emitted for one turn.</summary>
    public int MaxDiagnosticsPerTurn { get; set; } = 64;

    /// <summary>Validates every value that reaches a command line or environment. Throws <see cref="ArgumentException"/>.</summary>
    public void Validate()
    {
        ClaudeArgumentGuard.RequireSafeBinary(BinaryPath, nameof(BinaryPath));
        if (DefaultWorkingDirectory is not null)
            ClaudeArgumentGuard.RequireSafePath(DefaultWorkingDirectory, nameof(DefaultWorkingDirectory));
        if (ConfigDirectory is not null)
            ClaudeArgumentGuard.RequireAbsolutePath(ConfigDirectory, nameof(ConfigDirectory));
        if (Model is not null)
            ClaudeArgumentGuard.RequireSafeToken(Model, nameof(Model));
        if (AppendSystemPrompt is not null)
            ClaudeArgumentGuard.RequireSafeText(AppendSystemPrompt, nameof(AppendSystemPrompt));
        if (MaxTurns is { } turns)
            ArgumentOutOfRangeException.ThrowIfNegativeOrZero(turns, nameof(MaxTurns));
        if (McpConfigPath is not null)
            ClaudeArgumentGuard.RequireAbsolutePath(McpConfigPath, nameof(McpConfigPath));
        if (ApiKey is not null)
            ClaudeArgumentGuard.RequireCredential(ApiKey, nameof(ApiKey));
        if (OAuthToken is not null)
            ClaudeArgumentGuard.RequireCredential(OAuthToken, nameof(OAuthToken));
        if (EnvironmentOverrides is not null)
            foreach (var (key, value) in EnvironmentOverrides)
                ClaudeEnvironmentBuilder.RequireSafeOverride(key, value);
        foreach (var version in VerifiedCompactionCliVersions)
            if (!ClaudeCliVersion.TryParseExact(version, out _))
                throw new ArgumentException($"Verified compaction CLI version '{version}' is not an exact semantic version.",
                    nameof(VerifiedCompactionCliVersions));
        ArgumentOutOfRangeException.ThrowIfLessThan(MaxLineBytes, 1024, nameof(MaxLineBytes));
        ArgumentOutOfRangeException.ThrowIfNegative(MaxStderrChars, nameof(MaxStderrChars));
        ArgumentOutOfRangeException.ThrowIfLessThan(ShutdownGracePeriod, TimeSpan.Zero, nameof(ShutdownGracePeriod));
        ArgumentOutOfRangeException.ThrowIfGreaterThan(ShutdownGracePeriod, MaxShutdownGracePeriod, nameof(ShutdownGracePeriod));
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(ControlResponseTimeout, TimeSpan.Zero, nameof(ControlResponseTimeout));
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(InterruptDrainTimeout, TimeSpan.Zero, nameof(InterruptDrainTimeout));
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(VersionProbeTimeout, TimeSpan.Zero, nameof(VersionProbeTimeout));
        ArgumentOutOfRangeException.ThrowIfNegative(MaxDiagnosticsPerTurn, nameof(MaxDiagnosticsPerTurn));
    }

    /// <summary>Wire spelling of a permission mode.</summary>
    public static string ToWire(ClaudePermissionMode mode) => mode switch
    {
        ClaudePermissionMode.Default => "default",
        ClaudePermissionMode.AcceptEdits => "acceptEdits",
        ClaudePermissionMode.Plan => "plan",
        ClaudePermissionMode.BypassPermissions => "bypassPermissions",
        _ => throw new ArgumentOutOfRangeException(nameof(mode), mode, "Unknown permission mode."),
    };

    /// <summary>Redacted summary: credentials and override values are never printed.</summary>
    public override string ToString()
    {
        var sb = new StringBuilder("ClaudeCodeProviderOptions { ");
        sb.Append(CultureInfo.InvariantCulture, $"InstanceId = {InstanceId}, BinaryPath = {BinaryPath}, ");
        sb.Append(CultureInfo.InvariantCulture, $"ConfigDirectory = {ConfigDirectory ?? "(private per-instance)"}, ");
        sb.Append(CultureInfo.InvariantCulture, $"Model = {Model ?? "(cli default)"}, ");
        sb.Append(CultureInfo.InvariantCulture, $"PermissionMode = {(PermissionMode is { } mode ? ToWire(mode) : "(cli default)")}, ");
        sb.Append(CultureInfo.InvariantCulture, $"MaxTurns = {(MaxTurns?.ToString(CultureInfo.InvariantCulture) ?? "(cli default)")}, ");
        sb.Append(CultureInfo.InvariantCulture, $"McpConfigPath = {McpConfigPath ?? "(none)"}, ");
        sb.Append(CultureInfo.InvariantCulture, $"ApiKey = {ClaudeSecretRedactor.Describe(ApiKey)}, ");
        sb.Append(CultureInfo.InvariantCulture, $"OAuthToken = {ClaudeSecretRedactor.Describe(OAuthToken)}, ");
        sb.Append("EnvironmentOverrides = [");
        if (EnvironmentOverrides is not null)
            sb.AppendJoin(", ", EnvironmentOverrides.Keys.Order(StringComparer.Ordinal).Select(k => k + "=" + ClaudeSecretRedactor.Redacted));
        sb.Append("], ");
        sb.Append(CultureInfo.InvariantCulture, $"VerifiedCompactionCliVersions = [{string.Join(", ", VerifiedCompactionCliVersions)}], ");
        sb.Append(CultureInfo.InvariantCulture, $"UseExtendedPromptCacheTtl = {UseExtendedPromptCacheTtl} }}");
        return sb.ToString();
    }
}
