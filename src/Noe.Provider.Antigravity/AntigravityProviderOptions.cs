using Noe.Primitives;

namespace Noe.Provider.Antigravity;

/// <summary>
/// Configuration for <see cref="AntigravityProviderAdapter"/> and its managed <c>agy acp</c> process (E07).
/// One provider instance owns one ACP connection; sessions are multiplexed over it.
/// </summary>
public sealed class AntigravityProviderOptions
{
    /// <summary>Stable provider instance identity registered with Noe.</summary>
    public ProviderInstanceId InstanceId { get; set; } = new("antigravity-default");

    /// <summary>Executable name or absolute path to the pinned <c>agy</c> binary.</summary>
    public string BinaryPath { get; set; } = "agy";

    /// <summary>
    /// Root directory that holds ALL per-instance Antigravity state (HOME, GEMINI_HOME, ANTIGRAVITY_HOME, XDG
    /// directories and TMPDIR). Required: without it the agent would read the host's ambient OAuth state.
    /// </summary>
    public string? StateRoot { get; set; }

    /// <summary>Working directory for the <c>agy acp</c> process. Defaults to the instance state directory.</summary>
    public string? ProcessWorkingDirectory { get; set; }

    /// <summary>
    /// Preferred ACP authentication method. <c>oauth-business</c> falls back to <c>oauth-personal</c> when the
    /// agent no longer advertises it (agy 1.5.29+). Methods the agent does not advertise are never attempted.
    /// </summary>
    public string AuthMethod { get; set; } = AntigravityAuthMethods.OAuthPersonal;

    /// <summary>ACP <c>clientInfo.name</c>.</summary>
    public string ClientName { get; set; } = "noe";

    /// <summary>ACP <c>clientInfo.title</c>.</summary>
    public string ClientTitle { get; set; } = "Noe";

    /// <summary>ACP <c>clientInfo.version</c>.</summary>
    public string ClientVersion { get; set; } = "0.1.0";

    /// <summary>Whether <c>clientCapabilities</c> is sent in <c>initialize</c>.</summary>
    public bool AdvertiseClientCapabilities { get; set; } = true;

    /// <summary>
    /// Whether the client serves <c>fs/read_text_file</c> (confined to the session workspace). Writes and terminals
    /// are never advertised.
    /// </summary>
    public bool ClientFileReads { get; set; } = true;

    /// <summary>Upper bound for a single <c>fs/read_text_file</c> answer.</summary>
    public int MaxClientFileReadBytes { get; set; } = 1024 * 1024;

    /// <summary>Text appended to the agent system prompt when the agent advertises <c>systemPrompt.append</c>.</summary>
    public string? SystemPromptAppend { get; set; }

    /// <summary>MCP server names that agy &gt;= 1.5.26 must load eagerly (sent as <c>_meta.antigravity.eagerMcpServers</c>).</summary>
    public IReadOnlyList<string> EagerMcpServers { get; set; } = [];

    /// <summary>Profile MCP server names whose readiness is awaited over Connect-RPC after a session opens.</summary>
    public IReadOnlyList<string> ProfileMcpServerNames { get; set; } = [];

    /// <summary>Whether <see cref="AntigravityProviderAdapter.OpenSessionAsync"/> waits for profile MCP readiness.</summary>
    public bool AwaitMcpReadinessOnOpen { get; set; } = true;

    /// <summary>Optional agy language-server log file used to discover the Connect-RPC port.</summary>
    public string? LanguageServerLogPath { get; set; }

    /// <summary>Use the IPv6 loopback (<c>[::1]</c>) for local Connect-RPC probes when the OS supports IPv6.</summary>
    public bool PreferIPv6Loopback { get; set; }

    /// <summary>MCP readiness polling configuration.</summary>
    public AntigravityMcpReadinessOptions McpReadiness { get; set; } = new();

    /// <summary>Timeout for bounded ACP requests (initialize, authenticate, session/new). Prompts are unbounded.</summary>
    public TimeSpan RpcResponseTimeout { get; set; } = TimeSpan.FromSeconds(60);

    /// <summary>How long a cancelled turn waits for the agent's <c>cancelled</c> stop reason before giving up.</summary>
    public TimeSpan CancelDrainTimeout { get; set; } = TimeSpan.FromSeconds(5);

    /// <summary>Grace period between <c>SIGTERM</c> and <c>SIGKILL</c> on shutdown.</summary>
    public TimeSpan ShutdownGracePeriod { get; set; } = TimeSpan.FromSeconds(3);

    /// <summary>Explicit caller-supplied environment additions. State-path keys are reserved and rejected.</summary>
    public IReadOnlyDictionary<string, string>? EnvironmentOverrides { get; set; }

    /// <summary>Additional safe CLI arguments appended after <c>acp</c>.</summary>
    public IReadOnlyList<string> AdditionalArguments { get; set; } = [];
}

/// <summary>Connect-RPC MCP readiness polling configuration (bounded, <see cref="TimeProvider"/>-driven).</summary>
public sealed class AntigravityMcpReadinessOptions
{
    /// <summary>Delays for the first polls, then <see cref="SteadyPollDelay"/> (mirrors the t3code schedule).</summary>
    public IReadOnlyList<TimeSpan> EarlyPollDelays { get; set; } =
    [
        TimeSpan.FromMilliseconds(25),
        TimeSpan.FromMilliseconds(50),
        TimeSpan.FromMilliseconds(75),
        TimeSpan.FromMilliseconds(100),
        TimeSpan.FromMilliseconds(125),
        TimeSpan.FromMilliseconds(125),
    ];

    /// <summary>Steady-state delay between polls.</summary>
    public TimeSpan SteadyPollDelay { get; set; } = TimeSpan.FromMilliseconds(250);

    /// <summary>Overall bound for waiting until every configured server is terminal.</summary>
    public TimeSpan Timeout { get; set; } = TimeSpan.FromSeconds(10);

    /// <summary>Per-request HTTP timeout.</summary>
    public TimeSpan RequestTimeout { get; set; } = TimeSpan.FromSeconds(2);

    /// <summary>Allow plain HTTP to non-loopback addresses (for example a private mesh address). Off by default.</summary>
    public bool AllowNonLoopbackHttp { get; set; }
}

/// <summary>Well-known Antigravity ACP authentication method ids.</summary>
public static class AntigravityAuthMethods
{
    public const string OAuthPersonal = "oauth-personal";
    public const string OAuthBusiness = "oauth-business";
}
