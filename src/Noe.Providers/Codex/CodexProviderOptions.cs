using System.Text;
using Noe.Contracts.Providers;
using Noe.Primitives;

namespace Noe.Providers.Codex;

/// <summary>
/// Configuration options for <see cref="CodexProviderAdapter"/> and its managed
/// <c>codex app-server</c> subprocesses. <see cref="ToString"/> redacts secret-bearing values.
/// </summary>
public sealed class CodexProviderOptions
{
    private static readonly string[] SecretKeyMarkers =
    [
        "KEY",
        "TOKEN",
        "SECRET",
        "PASSWORD",
        "PASSWD",
        "AUTH",
        "COOKIE",
        "CREDENTIAL",
        "PRIVATE",
        "SIGNING",
    ];

    /// <summary>Stable provider instance identity registered with Noe.</summary>
    public ProviderInstanceId InstanceId { get; set; } = new("codex-default");

    /// <summary>Executable name or absolute path to the Codex CLI binary.</summary>
    public string BinaryPath { get; set; } = "codex";

    /// <summary>Default working directory when opening sessions without an explicit workspace path.</summary>
    public string? DefaultWorkingDirectory { get; set; }

    /// <summary>
    /// Optional root directory used to isolate <c>CODEX_HOME</c> (and XDG/HOME directories)
    /// per sandbox or workspace.
    /// </summary>
    public string? CodexHomeDirectory { get; set; }

    /// <summary>Default model identifier passed to <c>thread/start</c> and <c>turn/start</c>.</summary>
    public string? DefaultModel { get; set; }

    /// <summary>Approval policy passed to <c>turn/start</c> (default <c>never</c>).</summary>
    public string ApprovalPolicy { get; set; } = "never";

    /// <summary>Sandbox policy type passed to <c>turn/start</c> (default <c>dangerFullAccess</c>).</summary>
    public string SandboxPolicyType { get; set; } = "dangerFullAccess";

    /// <summary>Optional <c>summary</c> field sent on <c>turn/start</c> (e.g. <c>auto</c>).</summary>
    public string? TurnSummaryMode { get; set; }

    /// <summary>Client name sent during the <c>initialize</c> handshake.</summary>
    public string ClientName { get; set; } = "Noe";

    /// <summary>Client title sent during the <c>initialize</c> handshake.</summary>
    public string ClientTitle { get; set; } = "Noe";

    /// <summary>Client version sent during the <c>initialize</c> handshake.</summary>
    public string ClientVersion { get; set; } = "0.1.0";

    /// <summary>Whether to request <c>capabilities.experimentalApi = true</c> on <c>initialize</c>.</summary>
    public bool EnableExperimentalApi { get; set; } = true;

    /// <summary>Optional notification methods to opt out of during <c>initialize</c>.</summary>
    public IReadOnlyList<string> OptOutNotificationMethods { get; set; } = [];

    /// <summary>Whether to emit native async compaction config when supported by the probed version.</summary>
    public bool EnableAsyncCompaction { get; set; } = true;

    /// <summary>Threshold percent (1..100) emitted for table-threshold <c>features.async_compaction</c>.</summary>
    public int AsyncCompactionThresholdPercent { get; set; } = 85;

    /// <summary>Whether to emit <c>suppress_unstable_features_warning = true</c> with async compaction config.</summary>
    public bool SuppressUnstableFeaturesWarning { get; set; } = true;

    /// <summary>Optional <c>tools.update_plan.enabled</c> thread config value.</summary>
    public bool? EnableUpdatePlanTool { get; set; }

    /// <summary>Optional <c>mcp_optional_startup_grace_ms</c> thread config value.</summary>
    public int? McpOptionalStartupGraceMs { get; set; }

    /// <summary>Optional <c>features.concurrent_reasoning_summaries</c> thread config value.</summary>
    public bool? EnableConcurrentReasoningSummaries { get; set; }

    /// <summary>Grace period between <c>SIGTERM</c> and <c>SIGKILL</c> when tearing down <c>codex app-server</c>.</summary>
    public TimeSpan ShutdownGracePeriod { get; set; } = TimeSpan.FromSeconds(3);

    /// <summary>One-shot timeout waiting for a JSON-RPC response before failing the command.</summary>
    public TimeSpan RpcResponseTimeout { get; set; } = TimeSpan.FromSeconds(30);

    /// <summary>
    /// Explicit ambient environment variable names permitted to pass through from the host process.
    /// Empty by default so ambient secrets are never leaked to child processes.
    /// </summary>
    public IReadOnlyList<string> AllowedAmbientEnvironmentKeys { get; set; } = [];

    /// <summary>Explicit caller-supplied environment overrides (redacted in <see cref="ToString"/>).</summary>
    public IReadOnlyDictionary<string, string>? EnvironmentOverrides { get; set; }

    /// <summary>Additional safe CLI arguments appended after <c>app-server</c>.</summary>
    public IReadOnlyList<string> AdditionalArguments { get; set; } = [];

    /// <summary>Optional handler for validating secret-free values or returning redacted descriptions.</summary>
    public static bool IsSensitiveKey(string key)
    {
        if (string.IsNullOrEmpty(key))
        {
            return false;
        }

        foreach (var marker in SecretKeyMarkers)
        {
            if (key.Contains(marker, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        return false;
    }

    public override string ToString()
    {
        var sb = new StringBuilder();
        sb.Append("CodexProviderOptions { ");
        sb.Append("InstanceId = ").Append(InstanceId.Value);
        sb.Append(", BinaryPath = ").Append(BinaryPath);
        sb.Append(", DefaultModel = ").Append(DefaultModel ?? "<null>");
        sb.Append(", ApprovalPolicy = ").Append(ApprovalPolicy);
        sb.Append(", SandboxPolicyType = ").Append(SandboxPolicyType);
        sb.Append(", EnableAsyncCompaction = ").Append(EnableAsyncCompaction);
        sb.Append(", AsyncCompactionThresholdPercent = ").Append(AsyncCompactionThresholdPercent);
        sb.Append(", CodexHomeDirectory = ").Append(CodexHomeDirectory ?? "<null>");
        sb.Append(", AllowedAmbientEnvironmentKeys = [").Append(string.Join(", ", AllowedAmbientEnvironmentKeys)).Append(']');

        if (EnvironmentOverrides is null || EnvironmentOverrides.Count == 0)
        {
            sb.Append(", EnvironmentOverrides = {}");
        }
        else
        {
            sb.Append(", EnvironmentOverrides = { ");
            var first = true;
            foreach (var key in EnvironmentOverrides.Keys.OrderBy(static k => k, StringComparer.Ordinal))
            {
                if (!first)
                {
                    sb.Append(", ");
                }

                first = false;
                sb.Append(key).Append(" = <redacted>");
            }

            sb.Append(" }");
        }

        if (AdditionalArguments.Count == 0)
        {
            sb.Append(", AdditionalArguments = []");
        }
        else
        {
            sb.Append(", AdditionalArguments = [");
            for (var i = 0; i < AdditionalArguments.Count; i++)
            {
                if (i > 0)
                {
                    sb.Append(", ");
                }

                var arg = AdditionalArguments[i];
                sb.Append(ShouldRedactArgument(arg) ? "<redacted>" : arg);
            }

            sb.Append(']');
        }

        sb.Append(" }");
        return sb.ToString();
    }

    private static bool ShouldRedactArgument(string arg)
    {
        var eq = arg.IndexOf('=');
        if (eq > 0)
        {
            var name = arg[..eq].TrimStart('-');
            if (IsSensitiveKey(name))
            {
                return true;
            }
        }

        return IsSensitiveKey(arg)
            || arg.StartsWith("sk-", StringComparison.OrdinalIgnoreCase)
            || arg.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase);
    }
}
