using System.Collections.Frozen;

namespace Noe.Events.Catalog;

/// <summary>How the capability a facade call needs is derived from its options object.</summary>
public enum CapabilityRule
{
    /// <summary>The capability is the fixed <see cref="FacadeOperation.Capability"/> string.</summary>
    Fixed,

    /// <summary><c>dispatch:{role}</c>, with <c>role</c> read from the options object.</summary>
    DispatchRole,

    /// <summary><c>emit:{type}</c>, with <c>type</c> read from the options object; only <c>custom.*</c> types.</summary>
    EmitType,

    /// <summary><c>http:{allowlistId}</c>, with <c>allowlistId</c> read from the options object.</summary>
    HttpAllowlist,
}

/// <summary>One field of a facade options object, used for <c>noe-events.d.ts</c> generation.</summary>
public sealed record FacadeField(string Name, string TsType, bool Optional = false, string? Doc = null);

/// <summary>
/// One host operation of the <c>@noe/events</c> SDK facade. Every operation takes exactly one plain options object with a
/// required <c>stepKey</c> (and optional <c>itemKey</c>), returns a <c>Promise</c>, and is routed through
/// <see cref="Runtime.IEventHostBridge"/> after a capability check and the durable call ledger.
/// </summary>
/// <param name="Module">The facade export holding the function (<c>bot</c>), or <c>null</c> for a top-level function (<c>emit</c>).</param>
/// <param name="Function">The function name inside the module.</param>
/// <param name="Resumable">
/// Whether a call left <c>started</c> by a crash may re-attach on replay. Non-resumable calls return <c>Interrupted</c>
/// instead, so nothing is double-posted or double-merged.
/// </param>
/// <param name="Capability">The fixed capability (<see cref="CapabilityRule.Fixed"/>) or the capability prefix.</param>
public sealed record FacadeOperation(
    string? Module,
    string Function,
    bool Resumable,
    CapabilityRule Rule,
    string Capability,
    IReadOnlyList<FacadeField> Fields,
    string ResultTsType,
    string Doc)
{
    /// <summary>The operation name recorded in the call ledger, e.g. <c>bot.postSummary</c> or <c>emit</c>.</summary>
    public string Operation => Module is null ? Function : Module + "." + Function;
}

/// <summary>The generated, immutable <c>@noe/events</c> facade definition.</summary>
public static class NoeEventsFacade
{
    /// <summary>The module specifier handler scripts import from.</summary>
    public const string ModuleSpecifier = "@noe/events";

    /// <summary>The frozen, non-writable global the import is rewritten to.</summary>
    public const string GlobalName = "__noe_facade__";

    /// <summary>Exports that never cross the host boundary.</summary>
    public const string OnExport = "on";

    public static IReadOnlyList<FacadeOperation> Operations { get; } =
    [
        new(null, "emit", false, CapabilityRule.EmitType, "emit:", [
            new("type", "`custom.${string}`", Doc: "Event type; scripts may emit custom.* only."),
            new("payload", "unknown", true),
        ], "{ eventId: string }", "Emit a custom.* event."),
        new("bot", "postSummary", false, CapabilityRule.Fixed, "bot.postSummary", [
            new("text", "string"),
            new("threadId", "string", true),
        ], "{ messageId: string }", "Post a summary message from the Project Bot."),
        new("bot", "askUser", false, CapabilityRule.Fixed, "bot.askUser", [
            new("title", "string"),
            new("options", "string[]", true),
            new("urgent", "boolean", true),
            new("body", "string", true),
        ], "{ cardId: string }", "Raise a Needs-you card for the owner."),
        new("bot", "updateNotes", false, CapabilityRule.Fixed, "bot.updateNotes", [
            new("text", "string"),
            new("section", "string", true),
        ], "{ revision: number }", "Update the Project Bot notes."),
        new("specialist", "dispatch", true, CapabilityRule.DispatchRole, "dispatch:", [
            new("role", "\"pm\" | \"coding\" | \"qa\" | \"review\" | \"custom\""),
            new("prNumber", "number", true),
            new("headSha", "string", true),
            new("reason", "string", true),
            new("angles", "string[]", true),
            new("failedChecks", "unknown", true),
            new("instructions", "string", true),
        ], "{ threadId: string }", "Dispatch a specialist thread."),
        new("subagent", "fanOut", true, CapabilityRule.Fixed, "subagent.fanOut", [
            new("tasks", "{ prompt: string; role?: string }[]"),
            new("maxParallel", "number", true),
        ], "{ results: unknown[] }", "Fan a task out to subagents."),
        new("gates", "run", true, CapabilityRule.Fixed, "gates.run", [
            new("prNumber", "number", true),
            new("headSha", "string"),
            new("baseSha", "string", true),
            new("gates", "string[]", true),
        ], "{ runId: string }", "Run the mandatory gates against a clean worktree."),
        new("pow", "get", true, CapabilityRule.Fixed, "pow.get", [
            new("prNumber", "number", true),
            new("roundKey", "string", true),
        ], "unknown", "Read the authoritative Proof-of-Work round."),
        new("git", "treeSha", true, CapabilityRule.Fixed, "git.treeSha", [
            new("ref", "string"),
        ], "{ treeSha: string }", "Resolve the tree SHA of a ref."),
        new("github", "comment", false, CapabilityRule.Fixed, "github.comment", [
            new("prNumber", "number", true),
            new("issueNumber", "number", true),
            new("body", "string"),
        ], "{ commentId: number }", "Comment on a PR or issue."),
        new("github", "label", false, CapabilityRule.Fixed, "github.label", [
            new("prNumber", "number"),
            new("label", "string"),
        ], "{ applied: boolean }", "Apply a label to a PR."),
        new("github", "requestMerge", false, CapabilityRule.Fixed, "merge.request", [
            new("prNumber", "number"),
            new("expectedHeadSha", "string"),
            new("roundKey", "string"),
            new("method", "\"merge\" | \"squash\" | \"rebase\"", true),
        ], "{ requestId: string }", "Request a merge from the deterministic merge service (no credential in scripts)."),
        new("github", "createRevertPr", false, CapabilityRule.Fixed, "github.createRevertPr", [
            new("mergeSha", "string"),
            new("reason", "string", true),
        ], "{ prNumber: number }", "Open a revert PR."),
        new("merge", "request", false, CapabilityRule.Fixed, "merge.request", [
            new("prNumber", "number"),
            new("expectedHeadSha", "string"),
            new("roundKey", "string"),
            new("method", "\"merge\" | \"squash\" | \"rebase\"", true),
        ], "{ requestId: string }", "Request a merge from the deterministic merge service (no credential in scripts)."),
        new("sandbox", "wake", true, CapabilityRule.Fixed, "sandbox.wake", [
            new("sandboxId", "string"),
        ], "{ state: string }", "Wake a sleeping sandbox."),
        new("http", "fetch", false, CapabilityRule.HttpAllowlist, "http:", [
            new("allowlistId", "string", Doc: "Entry of outbound_allowlist in .noe/policy.toml."),
            new("url", "string"),
            new("method", "string", true),
            new("headers", "Record<string, string>", true),
            new("body", "string", true),
        ], "{ status: number; headers: Record<string, string>; body: string }", "Fetch an allow-listed URL."),
        new("events", "waitFor", true, CapabilityRule.Fixed, "events.waitFor", [
            new("type", "string"),
            new("filter", "Record<string, string | number | boolean | null>", true),
            new("timeoutSeconds", "number"),
        ], "{ timedOut: boolean; event?: NoeEvent }", "Durably wait for an event; the engine is disposed while waiting."),
    ];

    private static readonly FrozenDictionary<string, FacadeOperation> ByPath =
        Operations.ToFrozenDictionary(static o => o.Operation, StringComparer.Ordinal);

    /// <summary>The names a script may import from <c>@noe/events</c>.</summary>
    public static IReadOnlySet<string> Exports { get; } =
        Operations.Select(static o => o.Module ?? o.Function).Append(OnExport).ToFrozenSet(StringComparer.Ordinal);

    /// <summary>Find an operation by its facade path (<c>bot.postSummary</c>, <c>github.requestMerge</c>, <c>emit</c>).</summary>
    public static bool TryGet(string path, out FacadeOperation operation) => ByPath.TryGetValue(path, out operation!);
}
