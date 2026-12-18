using Noe.Primitives;

namespace Noe.Provider.Pi;

/// <summary>
/// Configuration options for <see cref="PiProviderAdapter"/> and its managed <c>pi --mode rpc</c> processes.
/// </summary>
public sealed class PiProviderOptions
{
    /// <summary>Stable provider instance identity registered with Noe.</summary>
    public ProviderInstanceId InstanceId { get; set; } = new("pi-default");

    /// <summary>Executable name or absolute path to the Pi CLI binary.</summary>
    public string BinaryPath { get; set; } = "pi";

    /// <summary>Default working directory when opening sessions without an explicit workspace path.</summary>
    public string? DefaultWorkingDirectory { get; set; }

    /// <summary>Optional root directory used to isolate per-instance HOME/XDG/Pi config state.</summary>
    public string? InstanceStateDirectory { get; set; }

    /// <summary>Prefix for outbound RPC request IDs on live sessions (default <c>noe-</c>).</summary>
    public string RequestIdPrefix { get; set; } = "noe-";

    /// <summary>Prefix for outbound RPC request IDs on background compaction helper sessions (default <c>noe-h-</c>).</summary>
    public string HelperRequestIdPrefix { get; set; } = "noe-h-";

    /// <summary>Grace period between <c>SIGTERM</c> and <c>SIGKILL</c> when shutting down a child Pi process.</summary>
    public TimeSpan ShutdownGracePeriod { get; set; } = TimeSpan.FromSeconds(3);

    /// <summary>Timeout waiting for an RPC command response before failing.</summary>
    public TimeSpan RpcResponseTimeout { get; set; } = TimeSpan.FromSeconds(30);

    /// <summary>Whether to enable the Noe MCP extension bridge configuration when MCP servers are pinned.</summary>
    public bool EnableMcpExtension { get; set; } = true;

    /// <summary>Whether to enable the live compaction extension lifecycle contract.</summary>
    public bool EnableLiveCompactionExtension { get; set; } = true;

    /// <summary>Whether <see cref="PiProviderAdapter.OpenSessionAsync"/> queries <c>get_state</c> immediately on open.</summary>
    public bool QueryStateOnOpen { get; set; } = true;

    /// <summary>Optional explicit path to the Pi extension script/package loaded on launch.</summary>
    public string? ExtensionPath { get; set; }

    /// <summary>Explicit caller-supplied environment overrides (never populated from ambient secrets).</summary>
    public IReadOnlyDictionary<string, string>? EnvironmentOverrides { get; set; }

    /// <summary>Additional safe CLI arguments appended to the launch command.</summary>
    public IReadOnlyList<string> AdditionalArguments { get; set; } = [];
}
