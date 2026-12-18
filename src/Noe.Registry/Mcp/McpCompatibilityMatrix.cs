using Noe.Contracts.Mesh;
using Noe.Contracts.Providers;

namespace Noe.Registry.Mcp;

/// <summary>
/// Compatibility verdict for pairing an MCP server registration with a harness parity entry.
/// </summary>
public enum McpCompatibilityStatus
{
    Supported,
    Degraded,
    Unsupported
}

/// <summary>
/// Optional runtime context refining compatibility evaluation (for example Antigravity Connect-RPC readiness).
/// </summary>
public sealed record McpCompatibilityContext(
    bool AntigravityReadinessConfirmed = true,
    bool PiExtensionAvailable = true,
    bool UsesOAuth = false);

/// <summary>
/// Deterministic compatibility evaluation result for a single <c>(server, HarnessParity)</c> pair.
/// </summary>
public sealed record McpCompatibilityEntry(
    HarnessParity Harness,
    McpCompatibilityStatus Status,
    string InjectionMechanism,
    string DiscoveryMode,
    string ElicitationSupport,
    bool SupportsOAuth,
    bool RequiresReadinessCheck,
    string? Reason);

/// <summary>
/// Evaluates MCP server registrations against all 7 <see cref="HarnessParity"/> entries (§11.3 / §13).
/// </summary>
public sealed class McpCompatibilityMatrix
{
    public static McpCompatibilityMatrix Default { get; } = new();

    public McpCompatibilityEntry Evaluate(
        McpServerRegistration server,
        HarnessParity harness,
        McpCompatibilityContext? context = null)
    {
        ArgumentNullException.ThrowIfNull(server);
        var ctx = context ?? new McpCompatibilityContext();

        return harness switch
        {
            HarnessParity.DirectApi => EvaluateDirectApi(server.Transport, ctx),
            HarnessParity.OpenCodeV1 => EvaluateOpenCode(harness, server.Transport, ctx),
            HarnessParity.OpenCodeV2 => EvaluateOpenCode(harness, server.Transport, ctx),
            HarnessParity.Codex => EvaluateCodex(server.Transport, ctx),
            HarnessParity.ClaudeCode => EvaluateClaudeCode(server.Transport, ctx),
            HarnessParity.Antigravity => EvaluateAntigravity(server.Transport, ctx),
            HarnessParity.Pi => EvaluatePi(server.Transport, ctx),
            _ => throw new ArgumentOutOfRangeException(nameof(harness), harness, "Unknown harness parity entry.")
        };
    }

    public McpCompatibilityEntry Evaluate(
        McpServerRecord server,
        HarnessParity harness,
        McpCompatibilityContext? context = null)
    {
        ArgumentNullException.ThrowIfNull(server);
        var effectiveContext = (context ?? new McpCompatibilityContext()) with
        {
            UsesOAuth = (context?.UsesOAuth ?? false) || server.OAuth is { Enabled: true }
        };
        return Evaluate(server.ToContract(), harness, effectiveContext);
    }

    public IReadOnlyList<McpCompatibilityEntry> EvaluateAll(
        McpServerRegistration server,
        McpCompatibilityContext? context = null)
    {
        ArgumentNullException.ThrowIfNull(server);
        var entries = ProviderGeneration.ParityEntries;
        var results = new McpCompatibilityEntry[entries.Count];
        for (int i = 0; i < entries.Count; i++)
        {
            results[i] = Evaluate(server, entries[i], context);
        }

        return results;
    }

    public IReadOnlyList<McpCompatibilityEntry> EvaluateAll(
        McpServerRecord server,
        McpCompatibilityContext? context = null)
    {
        ArgumentNullException.ThrowIfNull(server);
        var entries = ProviderGeneration.ParityEntries;
        var results = new McpCompatibilityEntry[entries.Count];
        for (int i = 0; i < entries.Count; i++)
        {
            results[i] = Evaluate(server, entries[i], context);
        }

        return results;
    }

    private static McpCompatibilityEntry EvaluateDirectApi(McpTransport transport, McpCompatibilityContext ctx)
        => new(
            Harness: HarnessParity.DirectApi,
            Status: McpCompatibilityStatus.Supported,
            InjectionMechanism: "in-process",
            DiscoveryMode: "tool_search/tool_call",
            ElicitationSupport: "inline-card",
            SupportsOAuth: true,
            RequiresReadinessCheck: false,
            Reason: null);

    private static McpCompatibilityEntry EvaluateOpenCode(HarnessParity harness, McpTransport transport, McpCompatibilityContext ctx)
    {
        var label = harness == HarnessParity.OpenCodeV1 ? "OpenCode v1" : "OpenCode v2";
        return transport switch
        {
            McpTransport.Http => new McpCompatibilityEntry(
                Harness: harness,
                Status: McpCompatibilityStatus.Supported,
                InjectionMechanism: "opencode.json",
                DiscoveryMode: "native",
                ElicitationSupport: "none",
                SupportsOAuth: false,
                RequiresReadinessCheck: false,
                Reason: ctx.UsesOAuth
                    ? $"{label} uses loopback bearer tokens injected by Noe; native OAuth exchange stays on the refresh authority."
                    : null),
            McpTransport.Sse => new McpCompatibilityEntry(
                Harness: harness,
                Status: McpCompatibilityStatus.Degraded,
                InjectionMechanism: "opencode.json",
                DiscoveryMode: "native",
                ElicitationSupport: "none",
                SupportsOAuth: false,
                RequiresReadinessCheck: false,
                Reason: $"{label} prefers Streamable HTTP; SSE requires the Noe loopback adapter."),
            McpTransport.Stdio => new McpCompatibilityEntry(
                Harness: harness,
                Status: McpCompatibilityStatus.Unsupported,
                InjectionMechanism: "opencode.json",
                DiscoveryMode: "native",
                ElicitationSupport: "none",
                SupportsOAuth: false,
                RequiresReadinessCheck: false,
                Reason: $"{label} only supports HTTP MCP transport natively; stdio servers require an external loopback HTTP bridge."),
            _ => throw new ArgumentOutOfRangeException(nameof(transport), transport, "Unknown MCP transport.")
        };
    }

    private static McpCompatibilityEntry EvaluateCodex(McpTransport transport, McpCompatibilityContext ctx)
        => transport switch
        {
            McpTransport.Stdio or McpTransport.Http => new McpCompatibilityEntry(
                Harness: HarnessParity.Codex,
                Status: McpCompatibilityStatus.Supported,
                InjectionMechanism: "CODEX_HOME/config.toml",
                DiscoveryMode: "native",
                ElicitationSupport: "partial",
                SupportsOAuth: false,
                RequiresReadinessCheck: false,
                Reason: ctx.UsesOAuth
                    ? "Codex receives a Noe-managed loopback bearer token instead of executing OAuth refreshes directly."
                    : null),
            McpTransport.Sse => new McpCompatibilityEntry(
                Harness: HarnessParity.Codex,
                Status: McpCompatibilityStatus.Degraded,
                InjectionMechanism: "CODEX_HOME/config.toml",
                DiscoveryMode: "native",
                ElicitationSupport: "partial",
                SupportsOAuth: false,
                RequiresReadinessCheck: false,
                Reason: "Codex prefers stdio or Streamable HTTP; SSE requires a loopback HTTP bridge."),
            _ => throw new ArgumentOutOfRangeException(nameof(transport), transport, "Unknown MCP transport.")
        };

    private static McpCompatibilityEntry EvaluateClaudeCode(McpTransport transport, McpCompatibilityContext ctx)
        => transport switch
        {
            McpTransport.Stdio or McpTransport.Http => new McpCompatibilityEntry(
                Harness: HarnessParity.ClaudeCode,
                Status: McpCompatibilityStatus.Supported,
                InjectionMechanism: "--mcp-config",
                DiscoveryMode: "native",
                ElicitationSupport: "native",
                SupportsOAuth: false,
                RequiresReadinessCheck: false,
                Reason: ctx.UsesOAuth
                    ? "Claude Code receives a Noe-held token via loopback instead of refreshing rotating OAuth tokens."
                    : null),
            McpTransport.Sse => new McpCompatibilityEntry(
                Harness: HarnessParity.ClaudeCode,
                Status: McpCompatibilityStatus.Degraded,
                InjectionMechanism: "--mcp-config",
                DiscoveryMode: "native",
                ElicitationSupport: "native",
                SupportsOAuth: false,
                RequiresReadinessCheck: false,
                Reason: "Claude Code prefers stdio or Streamable HTTP; SSE runs in degraded compatibility mode."),
            _ => throw new ArgumentOutOfRangeException(nameof(transport), transport, "Unknown MCP transport.")
        };

    private static McpCompatibilityEntry EvaluateAntigravity(McpTransport transport, McpCompatibilityContext ctx)
    {
        if (!ctx.AntigravityReadinessConfirmed)
        {
            return new McpCompatibilityEntry(
                Harness: HarnessParity.Antigravity,
                Status: McpCompatibilityStatus.Degraded,
                InjectionMechanism: "acp-mcp-profile",
                DiscoveryMode: "native",
                ElicitationSupport: "acp",
                SupportsOAuth: false,
                RequiresReadinessCheck: true,
                Reason: "Antigravity Connect-RPC / ACP MCP readiness check has not completed.");
        }

        return transport switch
        {
            McpTransport.Stdio or McpTransport.Http => new McpCompatibilityEntry(
                Harness: HarnessParity.Antigravity,
                Status: McpCompatibilityStatus.Supported,
                InjectionMechanism: "acp-mcp-profile",
                DiscoveryMode: "native",
                ElicitationSupport: "acp",
                SupportsOAuth: false,
                RequiresReadinessCheck: true,
                Reason: null),
            McpTransport.Sse => new McpCompatibilityEntry(
                Harness: HarnessParity.Antigravity,
                Status: McpCompatibilityStatus.Degraded,
                InjectionMechanism: "acp-mcp-profile",
                DiscoveryMode: "native",
                ElicitationSupport: "acp",
                SupportsOAuth: false,
                RequiresReadinessCheck: true,
                Reason: "Antigravity ACP MCP profile prefers stdio or Streamable HTTP; SSE requires loopback bridge and readiness wait."),
            _ => throw new ArgumentOutOfRangeException(nameof(transport), transport, "Unknown MCP transport.")
        };
    }

    private static McpCompatibilityEntry EvaluatePi(McpTransport transport, McpCompatibilityContext ctx)
    {
        if (!ctx.PiExtensionAvailable)
        {
            return new McpCompatibilityEntry(
                Harness: HarnessParity.Pi,
                Status: McpCompatibilityStatus.Unsupported,
                InjectionMechanism: "pi-mcp-extension",
                DiscoveryMode: "extension",
                ElicitationSupport: "none",
                SupportsOAuth: false,
                RequiresReadinessCheck: false,
                Reason: "Pi MCP extension wrapper (E08) is not installed in the sandbox.");
        }

        return new McpCompatibilityEntry(
            Harness: HarnessParity.Pi,
            Status: McpCompatibilityStatus.Degraded,
            InjectionMechanism: "pi-mcp-extension",
            DiscoveryMode: "extension",
            ElicitationSupport: "none",
            SupportsOAuth: false,
            RequiresReadinessCheck: false,
            Reason: "Pi exposes MCP tools through the Noe Pi MCP extension wrapper (E08) with loopback bearer auth.");
    }
}
