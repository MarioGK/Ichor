using System.Text.Json;
using System.Text.Json.Nodes;
using Noe.Contracts.Ui;

namespace Noe.Host.Agents.Providers;

/// <summary>
/// Text-only inference through <c>claude -p --output-format stream-json</c> for a workspace's Claude Code
/// subscription (<see cref="TeamSubscriptionKind.ClaudeCodeCli"/>, provider type <c>claude-code</c>).
/// <c>CLAUDE_CONFIG_DIR</c> is the workspace's own home; the workspace secret, if any, is passed as
/// <c>CLAUDE_CODE_OAUTH_TOKEN</c> (or <c>ANTHROPIC_API_KEY</c> for an API key). Built-in tools, MCP servers,
/// settings, skills, hooks and slash commands are off and nothing is persisted. When Noe tools are offered,
/// <c>--json-schema</c> enforces structured JSON output via Claude Code's built-in <c>StructuredOutput</c>
/// schema emitter, unless <see cref="CliFunctions"/> offers them as functions; any other CLI tool in the session ends the call.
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

    protected override bool UsesStructuredToolSchema => true;

    private enum CacheMark { OneHour, FiveMinutes, None }

    private static volatile CacheMark s_mark = CacheMark.OneHour;

    /// <summary>
    /// An hour also covers waiting for workers, CI or the user, and matches what the CLI uses for a subscription.
    /// API keys use five minutes. All marks of a request must agree.
    /// </summary>
    private static CacheMark Mark(string? secret) => s_mark == CacheMark.OneHour && IsApiKey(secret) ? CacheMark.FiveMinutes : s_mark;

    private static bool IsApiKey(string? secret) => secret?.StartsWith("sk-ant-api", StringComparison.Ordinal) == true;

    /// <summary>The API refused the marks, for example because another CLI version sets its own differently. Use weaker ones from now on.</summary>
    internal static void WeakenCacheMark() => s_mark = s_mark == CacheMark.OneHour ? CacheMark.FiveMinutes : CacheMark.None;

    /// <summary>
    /// One stream-json user message with images first and one content block per step of the history. Claude's prompt cache
    /// matches whole blocks up to a mark. The CLI only marks the end, which changes with every step, so mark the end of the
    /// history too: the next step then reads everything up to there from the cache.
    /// </summary>
    protected override string EncodePrompt(IReadOnlyList<string> prompt, IReadOnlyList<NoeContentPart.File> images, string? secret)
    {
        var content = new JsonArray();
        foreach (var image in images)
            content.Add(new JsonObject
            {
                ["type"] = "image",
                ["source"] = new JsonObject { ["type"] = "base64", ["media_type"] = image.MediaType, ["data"] = Convert.ToBase64String(File.ReadAllBytes(image.Path)) },
            });
        for (var i = 0; i < prompt.Count; i++)
        {
            var block = new JsonObject { ["type"] = "text", ["text"] = prompt[i] };
            if (i == prompt.Count - 2 && Mark(secret) is not CacheMark.None and var mark)
            {
                block["cache_control"] = new JsonObject { ["type"] = "ephemeral" };
                if (mark == CacheMark.OneHour) block["cache_control"]!["ttl"] = "1h";
            }
            content.Add(block);
        }
        return new JsonObject { ["type"] = "user", ["message"] = new JsonObject { ["role"] = "user", ["content"] = content } }.ToJsonString() + "\n";
    }

    protected override IReadOnlyList<string> BuildArguments(NoeModelRequest request, string runDirectory, bool functions)
    {
        bool useToolSchema = request.Tools.Count > 0 && !functions;
        // The system prompt goes through a file in the private run directory: argv is world-readable and bounded.
        var systemFile = Path.Combine(runDirectory, "system-prompt.md");
        File.WriteAllText(systemFile, SystemPromptOf(request, useToolSchema, functions));
        List<string> args =
        [
            "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
            "--input-format", "stream-json",
            "--system-prompt-file", systemFile,
            "--tools", "",
            "--strict-mcp-config", "--mcp-config", functions ? WriteServer(runDirectory) : """{"mcpServers":{}}""",
            "--disable-slash-commands", "--no-session-persistence",
            "--permission-mode", "dontAsk",
        ];
        // One model turn: the CLI then stops and reports usage, and Noe runs the calls.
        // Safe mode would also drop the tool server, so leave out every settings source instead.
        args.AddRange(functions
            ? ["--setting-sources", "", "--allowedTools", CliFunctions.Prefix + "*", "--max-turns", "1"]
            : ["--safe-mode"]);
        if (useToolSchema)
            args.AddRange(["--json-schema", StructuredToolOutputSchemaJson]);
        if (request.Endpoint.ModelId != "auto")
            args.AddRange(["--model", request.Endpoint.ModelId]);
        if (request.ReasoningEffort is { } effort && s_efforts.Contains(effort))
        {
            args.Add("--effort");
            args.Add(effort);
        }

        return args;
    }

    protected override Task<bool> PrepareFunctionsAsync(NoeModelRequest request, string executable, string home, string runDirectory,
        string? secret, CancellationToken ct) => Task.FromResult(true);

    private string WriteServer(string runDirectory)
    {
        var file = Path.Combine(runDirectory, "mcp.json");
        File.WriteAllText(file, JsonSerializer.Serialize(new
        {
            mcpServers = new Dictionary<string, object>
            {
                [CliFunctions.Server] = new { command = Options.ToolServer!.Command, args = (string[])[.. ToolServerArguments(runDirectory), "answer"], env = Options.ToolServer.Environment }
            }
        }));
        return file;
    }

    protected override void ConfigureEnvironment(IDictionary<string, string?> env, string home, string? secret)
    {
        env["CLAUDE_CONFIG_DIR"] = home;
        env["DISABLE_AUTOUPDATER"] = "1";
        env["DISABLE_TELEMETRY"] = "1";
        env["DISABLE_ERROR_REPORTING"] = "1";
        env["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] = "1";
        // The CLI puts its folder, the date, the server's own CLAUDE.md and the account's email address before the
        // conversation, some of them only on some calls. Noe needs none of it, and it breaks the prompt cache.
        env["CLAUDE_CODE_DISABLE_ENVIRONMENT_INFO"] = "1";
        env["CLAUDE_CODE_DISABLE_CURRENT_DATE"] = "1";
        env["CLAUDE_CODE_DISABLE_CLAUDE_MDS"] = "1";
        env["CLAUDE_CODE_DISABLE_ATTACHMENTS"] = "1";
        if (Mark(secret) == CacheMark.FiveMinutes) env["FORCE_PROMPT_CACHING_5M"] = "1";
        if (secret is null)
        {
            return;
        }

        env[IsApiKey(secret) ? "ANTHROPIC_API_KEY" : "CLAUDE_CODE_OAUTH_TOKEN"] = secret;
    }

    protected override Action<JsonElement>? ObserveFrames(Noe.Primitives.WorkspaceId workspace, string? accountId, string? secret) =>
        secret is null ? rateLimits?.Observe(workspace, accountId) : null;

    private protected override NativeCliDecoder CreateDecoder(NoeModelRequest request, string home, string? secret, bool functions) =>
        new ClaudeStreamJsonDecoder(DisplayName, secret, allowStructuredOutput: request.Tools.Count > 0 && !functions,
            offeredTools: request.Tools.Select(t => t.Name).ToHashSet(StringComparer.Ordinal), functions);
}

/// <summary>Decodes Claude Code <c>stream-json</c>. Partial deltas are preferred; whole messages are the fallback.</summary>
internal sealed class ClaudeStreamJsonDecoder(string displayName, string? secret, bool allowStructuredOutput = false,
    IReadOnlySet<string>? offeredTools = null, bool functions = false)
    : NativeCliDecoder(displayName, secret)
{
    private const string StructuredOutputToolName = "StructuredOutput";
    private readonly HashSet<string> _allowedToolUseIds = new(StringComparer.Ordinal);
    private bool _initVerifiedStructuredOnly;
    private bool _inAllowedToolBlock;
    private int _rejectedNoeToolCalls;
    private string? _rejectedNoeCall;
    private bool _partial;
    private bool _called;
    private string? _stop;
    private string? _lastError;

    private bool AllowHallucinatedNoeTool(string? name, string? id, bool countAttempt)
    {
        // Only after system/init proves Claude Code has ZERO non-StructuredOutput tools may we let Claude Code
        // immediately reject a hallucinated Noe tool name (e.g. read_file) so the model recovers into StructuredOutput.
        if (!allowStructuredOutput || !_initVerifiedStructuredOnly || name is null || !NativeCliModelClient.IsNoeTool(name))
            return false;
        if (countAttempt && ++_rejectedNoeToolCalls > 3)
            return false;
        if (!string.IsNullOrEmpty(id))
            _allowedToolUseIds.Add(id);
        return true;
    }

    public override void Decode(JsonElement line, List<NoeModelEvent> output)
    {
        switch (Str(line, "type"))
        {
            case "system":
                if (Str(line, "subtype") == "init" && functions)
                {
                    var offered = Obj(line, "tools") is { ValueKind: JsonValueKind.Array } list ? list.EnumerateArray().Select(t => t.GetString()).ToArray() : [];
                    if (offered.Any(t => !IsNoeFunction(t))) throw ToolAttempt();
                    // Without its functions the model writes made-up calls and results as its answer.
                    if (offered.Length == 0)
                        throw new NoeModelException(NoeModelErrorKind.Transient, $"{DisplayName} did not load Noe's tools.");
                }
                else if (Str(line, "subtype") == "init")
                {
                    if (Obj(line, "tools") is { ValueKind: JsonValueKind.Array } tools && tools.GetArrayLength() > 0)
                    {
                        foreach (var t in tools.EnumerateArray())
                        {
                            if (!allowStructuredOutput || t.ValueKind != JsonValueKind.String ||
                                !string.Equals(t.GetString(), StructuredOutputToolName, StringComparison.Ordinal))
                            {
                                throw ToolAttempt();
                            }
                        }

                        _initVerifiedStructuredOnly = true;
                    }
                    else
                    {
                        _initVerifiedStructuredOnly = allowStructuredOutput;
                    }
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
                        case "text" when !allowStructuredOutput && !_partial && Str(block, "text") is { Length: > 0 } text:
                            output.Add(new NoeModelEvent.TextDelta(text));
                            break;
                        case "thinking" when !_partial && Str(block, "thinking") is { Length: > 0 } thought:
                            output.Add(new NoeModelEvent.ReasoningDelta(thought));
                            break;
                        case "tool_use" when IsNoeFunction(Str(block, "name")):
                            _called = true;
                            output.Add(new NoeModelEvent.ToolCall("", Str(block, "name")![CliFunctions.Prefix.Length..],
                                Obj(block, "input") is { ValueKind: JsonValueKind.Object } arguments ? arguments.GetRawText() : "{}"));
                            break;
                        case "tool_use":
                            var toolName = Str(block, "name");
                            var toolId = Str(block, "id");
                            if (allowStructuredOutput &&
                                string.Equals(toolName, StructuredOutputToolName, StringComparison.Ordinal))
                            {
                                if (!string.IsNullOrEmpty(toolId))
                                    _allowedToolUseIds.Add(toolId);
                                break;
                            }

                            if (AllowHallucinatedNoeTool(toolName, toolId, countAttempt: false))
                            {
                                // Kept for Result: the first call the model wanted, in case it never repeats it in JSON.
                                // Plan mode offers fewer tools, and a request over the limit would end up as text in the chat.
                                if (_rejectedNoeCall is null && offeredTools?.Contains(toolName!) == true &&
                                    Obj(block, "input") is { ValueKind: JsonValueKind.Object } input &&
                                    NativeCliModelClient.ToolEnvelope(toolName!, input) is { Length: <= NativeCliModelClient.MaxToolRequestChars } call)
                                {
                                    _rejectedNoeCall = call;
                                }

                                break;
                            }

                            throw ToolAttempt();
                        case "server_tool_use" or "mcp_tool_use":
                            throw ToolAttempt();
                    }
                }

                break;
            case "user" when !_called:
                if (Obj(Obj(line, "message"), "content") is { ValueKind: JsonValueKind.Array } results)
                {
                    foreach (var b in results.EnumerateArray())
                    {
                        if (Str(b, "type") is "tool_result")
                        {
                            if (!allowStructuredOutput || Str(b, "tool_use_id") is not { } id || !_allowedToolUseIds.Contains(id))
                                throw ToolAttempt();
                        }
                    }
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
                var block = Obj(evt, "content_block");
                var blockType = Str(block, "type");
                if (blockType is "tool_use")
                {
                    var toolName = Str(block, "name");
                    var toolId = Str(block, "id");
                    if (IsNoeFunction(toolName))
                    {
                        _inAllowedToolBlock = true;
                        break;
                    }

                    if (allowStructuredOutput &&
                        string.Equals(toolName, StructuredOutputToolName, StringComparison.Ordinal))
                    {
                        _inAllowedToolBlock = true;
                        if (!string.IsNullOrEmpty(toolId))
                            _allowedToolUseIds.Add(toolId);
                        break;
                    }

                    if (AllowHallucinatedNoeTool(toolName, toolId, countAttempt: true))
                    {
                        _inAllowedToolBlock = true;
                        break;
                    }

                    throw ToolAttempt();
                }

                if (blockType is "server_tool_use" or "mcp_tool_use")
                {
                    throw ToolAttempt();
                }

                break;
            case "content_block_stop":
                _inAllowedToolBlock = false;
                break;
            case "content_block_delta":
                var delta = Obj(evt, "delta");
                switch (Str(delta, "type"))
                {
                    case "text_delta" when !allowStructuredOutput && Str(delta, "text") is { Length: > 0 } text:
                        _partial = true;
                        output.Add(new NoeModelEvent.TextDelta(text));
                        break;
                    case "thinking_delta" when Str(delta, "thinking") is { Length: > 0 } thought:
                        _partial = true;
                        output.Add(new NoeModelEvent.ReasoningDelta(thought));
                        break;
                    case "input_json_delta":
                        if (!_inAllowedToolBlock)
                            throw ToolAttempt();
                        break;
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

    private bool IsNoeFunction(string? name) => functions && name?.StartsWith(CliFunctions.Prefix, StringComparison.Ordinal) == true;

    private void Result(JsonElement line, List<NoeModelEvent> output)
    {
        // The CLI reports the one-turn limit as an error. After a call that is the expected end.
        var handedOver = _called && Str(line, "subtype") is "success" or "error_max_turns";
        var isError = line.TryGetProperty("is_error", out var e) && e.ValueKind == JsonValueKind.True;
        if (!handedOver && (isError || Str(line, "subtype") is { } subtype && subtype != "success"))
        {
            var message = Str(line, "result") ?? _lastError ?? Str(line, "subtype") ?? "The turn failed.";
            if (message.Contains("cache_control", StringComparison.Ordinal))
            {
                ClaudeCodeCliModelClient.WeakenCacheMark();
                throw new NoeModelException(NoeModelErrorKind.Transient, $"{DisplayName}: the prompt cache marks were not accepted.");
            }

            var status = (int)Num(line, "api_error_status");
            if (status >= 400)
            {
                var classified = NativeProviderErrors.Create(status, "", message, null);
                throw new NoeModelException(classified.Kind, Failure(message).Message);
            }

            throw Failure(message);
        }

        if (allowStructuredOutput)
        {
            string decoded = "";
            if (line.TryGetProperty("structured_output", out var structured) && structured.ValueKind == JsonValueKind.Object)
            {
                decoded = NativeCliModelClient.UnwrapStructuredToolEnvelope(structured);
            }
            else if (Str(line, "result") is { Length: > 0 } rawResult)
            {
                decoded = NativeCliModelClient.UnwrapStructuredToolEnvelope(rawResult);
            }

            // The model called a Noe tool natively, Claude Code refused it, and the model then answered in text
            // (often "the tool is unavailable"). That answer rests on a false premise, so Noe runs the call instead.
            if (_rejectedNoeCall is not null && !NativeCliModelClient.IsToolEnvelope(decoded))
            {
                decoded = _rejectedNoeCall;
            }

            if (decoded.Length > 0)
            {
                output.Add(new NoeModelEvent.TextDelta(decoded));
            }
        }

        var usage = Obj(line, "usage");
        long cacheRead = Num(usage, "cache_read_input_tokens"), cacheWrite = Num(usage, "cache_creation_input_tokens");
        var cost = Obj(line, "total_cost_usd") is { ValueKind: JsonValueKind.Number } c && c.TryGetDecimal(out var d) ? d : 0m;
        output.Add(new NoeModelEvent.Usage(Num(usage, "input_tokens") + cacheRead + cacheWrite, Num(usage, "output_tokens"),
            cacheRead, cacheWrite, cost));
        _stop = Str(line, "stop_reason") ?? _stop;
        output.Add(new NoeModelEvent.Completed(_called ? NoeStopReason.ToolUse : _stop switch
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
