using System.Text.Json;
using Noe.Contracts.Ui;

namespace Noe.Host.Agents.Providers;

/// <summary>
/// Text-only inference through <c>codex exec --json</c> for a workspace's Codex CLI subscription
/// (<see cref="TeamSubscriptionKind.CodexCli"/>, provider type <c>codex-cli</c>). <c>CODEX_HOME</c> is the
/// workspace's own home; the workspace secret, if any, is passed as <c>CODEX_API_KEY</c>. The user config, rules,
/// subagents, MCP servers, web search and every tool feature are off, the sandbox is read-only and the working
/// directory is a fresh empty folder. Any tool item ends the call.
/// </summary>
public sealed class CodexCliModelClient(NativeCliAccountHomes homes, NativeCliOptions? options = null)
    : NativeCliModelClient(homes, options)
{
    private static readonly HashSet<string> s_efforts = new(StringComparer.Ordinal) { "minimal", "low", "medium", "high", "xhigh" };

    private const string DeveloperToolFreeOverride =
        "developer_instructions=\"Do not call exec, wait, or any built-in Codex tool; all Codex tools are disabled. Reply in plain text only.\"";

    private const string DeveloperNoeToolOverride = """
        developer_instructions='CRITICAL: Built-in Codex tools (exec, wait) are disabled, and the Codex read-only sandbox applies ONLY to those disabled Codex tools—NOT to Noe tools. Noe itself executes every tool listed in the system prompt (including read_file, write_file, edit_file, delete_file, execute_tool) on the project repository whenever your JSON output has "mode":"tool". Never refuse writes due to the Codex sandbox and never say Noe tools are unavailable. To call a tool, respond immediately with JSON like {"mode":"tool","noe_tool":"read_file","arguments_json":"{\"path\":\"README.md\"}","text":null} (one tool per turn). Only set "mode":"text" after ALL requested tool actions have been executed and confirmed in the conversation history.'
        """;

    public override NativeCliKind Cli => NativeCliKind.Codex;

    protected override TeamSubscriptionKind Kind => TeamSubscriptionKind.CodexCli;

    protected override string ProviderType => "codex-cli";

    protected override string DisplayName => "Codex CLI";

    protected override string ExecutableSetting => Options.CodexExecutable;

    protected override bool IncludeSystemPromptInInput => true;

    protected override bool SupportsImages => true;

    protected override bool UsesStructuredToolSchema => true;

    protected override IReadOnlyList<string> BuildArguments(NoeModelRequest request, string runDirectory)
    {
        bool useToolSchema = request.Tools.Count > 0;
        List<string> args =
        [
            "exec", "--json", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules",
            "--no-subagents", "--sandbox", "read-only", "--color", "never", "--cd", runDirectory,
            "-c", "approval_policy=\"never\"",
            "-c", "web_search=\"disabled\"",
            "-c", "mcp_servers={}",
            "-c", useToolSchema ? DeveloperNoeToolOverride : DeveloperToolFreeOverride,
        ];
        if (useToolSchema)
        {
            var schemaFile = Path.Combine(runDirectory, "noe-output-schema.json");
            File.WriteAllText(schemaFile, StructuredToolOutputSchemaJson);
            args.AddRange(["--output-schema", schemaFile]);
        }

        if (request.Endpoint.ModelId != "auto")
            args.AddRange(["--model", request.Endpoint.ModelId]);
        foreach (var feature in Options.CodexDisabledFeatures)
        {
            args.Add("--disable");
            args.Add(feature);
        }

        if (request.ReasoningEffort is { } effort && s_efforts.Contains(effort))
        {
            args.Add("-c");
            args.Add($"model_reasoning_effort=\"{effort}\"");
        }

        // The attached form takes exactly one value, so an image can never swallow the next argument.
        args.AddRange(NativeCliPrompt.ImagesOf(request).Select(image => "--image=" + image.Path));

        args.Add("-"); // The prompt comes from stdin, never from argv.
        return args;
    }

    protected override void ConfigureEnvironment(IDictionary<string, string?> env, string home, string? secret)
    {
        env["CODEX_HOME"] = home;
        if (secret is not null)
        {
            env["CODEX_API_KEY"] = secret;
        }
    }

    private protected override NativeCliDecoder CreateDecoder(NoeModelRequest request, string? secret) =>
        new CodexExecDecoder(DisplayName, secret, structuredOutput: request.Tools.Count > 0);

    private protected override NativeCliDecoder CreateDecoder(string? secret) =>
        new CodexExecDecoder(DisplayName, secret, structuredOutput: false);
}

/// <summary>Decodes <c>codex exec --json</c> JSONL. Only message and reasoning items are allowed.</summary>
internal sealed class CodexExecDecoder(string displayName, string? secret, bool structuredOutput = false)
    : NativeCliDecoder(displayName, secret)
{
    private bool _wroteText;
    private bool _codeModeHostDisabled;
    private int _rejectedExecCalls;
    private string? _lastError;

    public override void Decode(JsonElement line, List<NoeModelEvent> output)
    {
        switch (Str(line, "type"))
        {
            case "item.started" or "item.updated" or "item.completed":
                var item = Obj(line, "item");
                var completed = Str(line, "type") == "item.completed";
                switch (Str(item, "type") ?? Str(item, "item_type"))
                {
                    case "agent_message" or "assistant_message":
                        if (completed && Str(item, "text") is { Length: > 0 } raw)
                        {
                            // In structured output mode, ignore interim commentary updates so they never corrupt
                            // the final JSON envelope parsed for Noe tool dispatch.
                            if (structuredOutput && string.Equals(Str(item, "phase"), "commentary", StringComparison.Ordinal))
                                break;
                            string decoded = structuredOutput ? NativeCliModelClient.UnwrapStructuredToolEnvelope(raw) : raw;
                            if (decoded.Length > 0)
                            {
                                output.Add(new NoeModelEvent.TextDelta(_wroteText ? "\n\n" + decoded : decoded));
                                _wroteText = true;
                            }
                        }

                        break;
                    case "reasoning":
                        if (completed && Str(item, "text") is { Length: > 0 } thought)
                        {
                            output.Add(new NoeModelEvent.ReasoningDelta(thought));
                        }

                        break;
                    case "error":
                        var msg = Str(item, "message");
                        if (msg is not null && msg.Contains("code-mode host is disabled", StringComparison.OrdinalIgnoreCase))
                        {
                            _codeModeHostDisabled = true;
                        }
                        else
                        {
                            _lastError = msg ?? _lastError;
                        }

                        break;
                    case "tool_call" when _codeModeHostDisabled &&
                        string.Equals(Str(item, "tool"), "exec", StringComparison.Ordinal):
                        // Models with server-side tool_mode=code_mode_only may still attempt Codex's disabled `exec`
                        // tool; Codex refuses it immediately because code_mode_host is off and lets the model recover
                        // into the structured Noe tool JSON response. Bound attempts so a stuck model still stops.
                        if (completed && ++_rejectedExecCalls > 2)
                            throw ToolAttempt();
                        break;
                    default:
                        throw ToolAttempt(); // command_execution, file_change, mcp_tool_call, web_search, todo_list, ...
                }

                break;
            case "turn.completed":
                var usage = Obj(line, "usage");
                output.Add(new NoeModelEvent.Usage(Num(usage, "input_tokens"),
                    Num(usage, "output_tokens") + Num(usage, "reasoning_output_tokens"), Num(usage, "cached_input_tokens"), 0));
                output.Add(new NoeModelEvent.Completed(NoeStopReason.EndTurn));
                IsComplete = true;
                break;
            case "turn.failed":
                throw Failure(Str(Obj(line, "error"), "message") ?? _lastError ?? "The turn failed.");
            case "error":
                // Reconnect notices also arrive here. Only a turn that never completes turns this into a failure.
                _lastError = Str(line, "message") ?? _lastError;
                break;
        }
    }

    public override void Finish(int? exitCode, string stderrTail, List<NoeModelEvent> output)
    {
        if (!IsComplete)
        {
            throw Incomplete(exitCode, stderrTail, _lastError);
        }
    }
}
