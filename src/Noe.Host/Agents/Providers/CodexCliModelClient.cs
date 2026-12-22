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

    public override NativeCliKind Cli => NativeCliKind.Codex;

    protected override TeamSubscriptionKind Kind => TeamSubscriptionKind.CodexCli;

    protected override string ProviderType => "codex-cli";

    protected override string DisplayName => "Codex CLI";

    protected override string ExecutableSetting => Options.CodexExecutable;

    protected override bool IncludeSystemPromptInInput => true;

    protected override bool SupportsImages => true;

    protected override IReadOnlyList<string> BuildArguments(NoeModelRequest request, string runDirectory)
    {
        List<string> args =
        [
            "exec", "--json", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules",
            "--no-subagents", "--sandbox", "read-only", "--color", "never", "--cd", runDirectory,
            "-c", "approval_policy=\"never\"",
            "-c", "web_search=\"disabled\"",
            "-c", "mcp_servers={}",
        ];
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

    private protected override NativeCliDecoder CreateDecoder(string? secret) => new CodexExecDecoder(DisplayName, secret);
}

/// <summary>Decodes <c>codex exec --json</c> JSONL. Only message and reasoning items are allowed.</summary>
internal sealed class CodexExecDecoder(string displayName, string? secret) : NativeCliDecoder(displayName, secret)
{
    private bool _wroteText;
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
                        if (completed && Str(item, "text") is { Length: > 0 } text)
                        {
                            output.Add(new NoeModelEvent.TextDelta(_wroteText ? "\n\n" + text : text));
                            _wroteText = true;
                        }

                        break;
                    case "reasoning":
                        if (completed && Str(item, "text") is { Length: > 0 } thought)
                        {
                            output.Add(new NoeModelEvent.ReasoningDelta(thought));
                        }

                        break;
                    case "error":
                        _lastError = Str(item, "message") ?? _lastError;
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
