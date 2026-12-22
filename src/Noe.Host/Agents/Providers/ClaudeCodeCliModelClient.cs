using System.Text.Json;
using Noe.Contracts.Ui;

namespace Noe.Host.Agents.Providers;

/// <summary>
/// Text-only inference through <c>claude -p --output-format stream-json</c> for a workspace's Claude Code
/// subscription (<see cref="TeamSubscriptionKind.ClaudeCodeCli"/>, provider type <c>claude-code</c>).
/// <c>CLAUDE_CONFIG_DIR</c> is the workspace's own home; the workspace secret, if any, is passed as
/// <c>CLAUDE_CODE_OAUTH_TOKEN</c> (or <c>ANTHROPIC_API_KEY</c> for an API key). Built-in tools, MCP servers,
/// settings, skills, hooks and slash commands are off and nothing is persisted. A tool in the session's init
/// event, or any tool use, ends the call.
/// </summary>
public sealed class ClaudeCodeCliModelClient(NativeCliAccountHomes homes, NativeCliOptions? options = null, ClaudeWorkspaceRateLimits? rateLimits = null)
    : NativeCliModelClient(homes, options)
{
    private static readonly HashSet<string> s_efforts = new(StringComparer.Ordinal) { "low", "medium", "high", "xhigh", "max" };

    public override NativeCliKind Cli => NativeCliKind.ClaudeCode;

    protected override TeamSubscriptionKind Kind => TeamSubscriptionKind.ClaudeCodeCli;

    protected override string ProviderType => "claude-code";

    protected override string DisplayName => "Claude Code CLI";

    protected override string ExecutableSetting => Options.ClaudeExecutable;

    protected override bool IncludeSystemPromptInInput => false;

    protected override bool SupportsImages => true;

    /// <summary>Images travel as content blocks of one stream-json user message. Plain prompts stay plain text.</summary>
    protected override string EncodePrompt(string prompt, IReadOnlyList<NoeContentPart.File> images) =>
        images.Count == 0 ? prompt : JsonSerializer.Serialize(new
        {
            type = "user",
            message = new
            {
                role = "user",
                content = images.Select(object (image) => new
                {
                    type = "image",
                    source = new { type = "base64", media_type = image.MediaType, data = Convert.ToBase64String(File.ReadAllBytes(image.Path)) },
                }).Append(new { type = "text", text = prompt }),
            },
        }) + "\n";

    protected override IReadOnlyList<string> BuildArguments(NoeModelRequest request, string runDirectory)
    {
        // The system prompt goes through a file in the private run directory: argv is world-readable and bounded.
        var systemFile = Path.Combine(runDirectory, "system-prompt.md");
        File.WriteAllText(systemFile, SystemPromptOf(request));
        List<string> args =
        [
            "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
            "--input-format", NativeCliPrompt.ImagesOf(request).Count == 0 ? "text" : "stream-json",
            "--system-prompt-file", systemFile,
            "--tools", "",
            "--strict-mcp-config", "--mcp-config", """{"mcpServers":{}}""",
            "--safe-mode", "--disable-slash-commands", "--no-session-persistence",
            "--permission-mode", "dontAsk",
        ];
        if (request.Endpoint.ModelId != "auto")
            args.AddRange(["--model", request.Endpoint.ModelId]);
        if (request.ReasoningEffort is { } effort && s_efforts.Contains(effort))
        {
            args.Add("--effort");
            args.Add(effort);
        }

        return args;
    }

    protected override void ConfigureEnvironment(IDictionary<string, string?> env, string home, string? secret)
    {
        env["CLAUDE_CONFIG_DIR"] = home;
        env["DISABLE_AUTOUPDATER"] = "1";
        env["DISABLE_TELEMETRY"] = "1";
        env["DISABLE_ERROR_REPORTING"] = "1";
        env["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] = "1";
        if (secret is null)
        {
            return;
        }

        env[secret.StartsWith("sk-ant-api", StringComparison.Ordinal) ? "ANTHROPIC_API_KEY" : "CLAUDE_CODE_OAUTH_TOKEN"] = secret;
    }

    protected override Action<JsonElement>? ObserveFrames(Noe.Primitives.WorkspaceId workspace, string? secret) =>
        secret is null ? rateLimits?.Observe(workspace) : null;

    private protected override NativeCliDecoder CreateDecoder(string? secret) => new ClaudeStreamJsonDecoder(DisplayName, secret);
}

/// <summary>Decodes Claude Code <c>stream-json</c>. Partial deltas are preferred; whole messages are the fallback.</summary>
internal sealed class ClaudeStreamJsonDecoder(string displayName, string? secret) : NativeCliDecoder(displayName, secret)
{
    private bool _partial;
    private string? _stop;
    private string? _lastError;

    public override void Decode(JsonElement line, List<NoeModelEvent> output)
    {
        switch (Str(line, "type"))
        {
            case "system":
                if (Str(line, "subtype") == "init" && Obj(line, "tools") is { ValueKind: JsonValueKind.Array } tools &&
                    tools.GetArrayLength() > 0)
                {
                    throw ToolAttempt();
                }

                break;
            case "stream_event":
                StreamEvent(Obj(line, "event"), output);
                break;
            case "assistant":
                var message = Obj(line, "message");
                if (Str(message, "model") == "<synthetic>")
                {
                    break; // The CLI's own notice (e.g. "Not logged in"), reported again by the result event.
                }

                _stop = Str(message, "stop_reason") ?? _stop;
                if (Obj(message, "content") is not { ValueKind: JsonValueKind.Array } content)
                {
                    break;
                }

                foreach (var block in content.EnumerateArray())
                {
                    switch (Str(block, "type"))
                    {
                        case "text" when !_partial && Str(block, "text") is { Length: > 0 } text:
                            output.Add(new NoeModelEvent.TextDelta(text));
                            break;
                        case "thinking" when !_partial && Str(block, "thinking") is { Length: > 0 } thought:
                            output.Add(new NoeModelEvent.ReasoningDelta(thought));
                            break;
                        case "tool_use" or "server_tool_use" or "mcp_tool_use":
                            throw ToolAttempt();
                    }
                }

                break;
            case "user":
                if (Obj(Obj(line, "message"), "content") is { ValueKind: JsonValueKind.Array } results &&
                    results.EnumerateArray().Any(b => Str(b, "type") is "tool_result"))
                {
                    throw ToolAttempt();
                }

                break;
            case "result":
                Result(line, output);
                break;
        }
    }

    private void StreamEvent(JsonElement evt, List<NoeModelEvent> output)
    {
        switch (Str(evt, "type"))
        {
            case "content_block_start":
                if (Str(Obj(evt, "content_block"), "type") is "tool_use" or "server_tool_use" or "mcp_tool_use")
                {
                    throw ToolAttempt();
                }

                break;
            case "content_block_delta":
                var delta = Obj(evt, "delta");
                switch (Str(delta, "type"))
                {
                    case "text_delta" when Str(delta, "text") is { Length: > 0 } text:
                        _partial = true;
                        output.Add(new NoeModelEvent.TextDelta(text));
                        break;
                    case "thinking_delta" when Str(delta, "thinking") is { Length: > 0 } thought:
                        _partial = true;
                        output.Add(new NoeModelEvent.ReasoningDelta(thought));
                        break;
                    case "input_json_delta":
                        throw ToolAttempt();
                }

                break;
            case "message_delta":
                _stop = Str(Obj(evt, "delta"), "stop_reason") ?? _stop;
                break;
            case "error":
                _lastError = Str(Obj(evt, "error"), "message") ?? _lastError;
                break;
        }
    }

    private void Result(JsonElement line, List<NoeModelEvent> output)
    {
        var isError = line.TryGetProperty("is_error", out var e) && e.ValueKind == JsonValueKind.True;
        if (isError || Str(line, "subtype") is { } subtype && subtype != "success")
        {
            var message = Str(line, "result") ?? _lastError ?? Str(line, "subtype") ?? "The turn failed.";
            var status = (int)Num(line, "api_error_status");
            if (status >= 400)
            {
                var classified = NativeProviderErrors.Create(status, "", message, null);
                throw new NoeModelException(classified.Kind, Failure(message).Message);
            }

            throw Failure(message);
        }

        var usage = Obj(line, "usage");
        long cacheRead = Num(usage, "cache_read_input_tokens"), cacheWrite = Num(usage, "cache_creation_input_tokens");
        var cost = Obj(line, "total_cost_usd") is { ValueKind: JsonValueKind.Number } c && c.TryGetDecimal(out var d) ? d : 0m;
        output.Add(new NoeModelEvent.Usage(Num(usage, "input_tokens") + cacheRead + cacheWrite, Num(usage, "output_tokens"),
            cacheRead, cacheWrite, cost));
        _stop = Str(line, "stop_reason") ?? _stop;
        output.Add(new NoeModelEvent.Completed(_stop switch
        {
            "max_tokens" => NoeStopReason.MaxTokens,
            "refusal" => NoeStopReason.ContentFilter,
            _ => NoeStopReason.EndTurn,
        }));
        IsComplete = true;
    }

    public override void Finish(int? exitCode, string stderrTail, List<NoeModelEvent> output)
    {
        if (!IsComplete)
        {
            throw Incomplete(exitCode, stderrTail, _lastError);
        }
    }
}
