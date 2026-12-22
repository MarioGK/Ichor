using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;
using Noe.Contracts.Ui;

namespace Noe.Host.Agents.Providers;

/// <summary>
/// Text-only inference through <c>codex exec --json</c> for a workspace's Codex CLI subscription
/// (<see cref="TeamSubscriptionKind.CodexCli"/>, provider type <c>codex-cli</c>). <c>CODEX_HOME</c> is the
/// workspace's own home; the workspace secret, if any, is passed as <c>CODEX_API_KEY</c>. The user config, rules,
/// subagents, MCP servers, web search and every tool feature are off, the sandbox is read-only and the working
/// directory is a fresh empty folder. Noe's own tools are offered as functions; any other tool item ends the call.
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

    protected override IReadOnlyList<string> BuildArguments(NoeModelRequest request, string runDirectory, bool functions)
    {
        bool useToolSchema = request.Tools.Count > 0 && !functions;
        List<string> args =
        [
            "exec", "--json", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules",
            "--no-subagents", "--sandbox", "read-only", "--color", "never", "--cd", runDirectory,
            "-c", "approval_policy=\"never\"",
            "-c", "web_search=\"disabled\"",
        ];
        if (functions)
        {
            var server = Options.ToolServer!;
            args.AddRange([
                "-c", $"model_catalog_json={Toml(CatalogFile(runDirectory))}",
                "-c", $"mcp_servers.noe.command={Toml(server.Command)}",
                "-c", $"mcp_servers.noe.args=[{string.Join(',', ToolServerArguments(runDirectory).Select(Toml))}]",
                "-c", $"mcp_servers.noe.env={{{string.Join(',', server.Environment.Select(e => e.Key + "=" + Toml(e.Value)))}}}",
                "-c", "mcp_servers.noe.required=true",
                "-c", "mcp_servers.noe.default_tools_approval_mode=\"approve\"",
            ]);
        }
        else
        {
            args.AddRange(["-c", "mcp_servers={}", "-c", useToolSchema ? DeveloperNoeToolOverride : DeveloperToolFreeOverride]);
        }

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

    private static string Toml(string value) => JsonSerializer.Serialize(value);

    private static string CatalogFile(string runDirectory) => Path.Combine(runDirectory, "models.json");

    /// <summary>
    /// Current Codex models reach functions only through Codex's own code runner, which Noe keeps off. Codex reads that
    /// choice from its model catalog, so give this call a copy of the catalog that lets the model call functions directly.
    /// </summary>
    protected override async Task<bool> PrepareFunctionsAsync(NoeModelRequest request, string executable, string home,
        string runDirectory, string? secret, CancellationToken ct)
    {
        if (!_catalogs.TryGetValue(home, out var catalog) || catalog.ReadAt < DateTimeOffset.UtcNow.AddMinutes(-10))
        {
            if (await ReadCatalogAsync(executable, home, runDirectory, secret, ct).ConfigureAwait(false) is not { } json) return false;
            _catalogs[home] = catalog = (DateTimeOffset.UtcNow, json);
        }

        try
        {
            var root = JsonNode.Parse(catalog.Json)!;
            var models = root["models"]!.AsArray();
            var model = request.Endpoint.ModelId;
            var kept = models.Where(m => model == "auto" || (string?)m?["slug"] == model).Select(m => m!.DeepClone().AsObject()).ToArray();
            if (kept.Length == 0) return false;
            foreach (var entry in kept)
            {
                entry["tool_mode"] = null;
                entry["supports_search_tool"] = false; // Otherwise the functions hide behind a search the model may skip.
            }

            await File.WriteAllTextAsync(CatalogFile(runDirectory), new JsonObject { ["models"] = new JsonArray(kept) }.ToJsonString(), ct).ConfigureAwait(false);
            return true;
        }
        catch (Exception ex) when (ex is JsonException or InvalidOperationException or NullReferenceException)
        {
            return false; // An unknown catalog format: the model writes tool requests as text instead.
        }
    }

    private readonly ConcurrentDictionary<string, (DateTimeOffset ReadAt, string Json)> _catalogs = new(StringComparer.Ordinal);

    private async Task<string?> ReadCatalogAsync(string executable, string home, string runDirectory, string? secret, CancellationToken ct)
    {
        var start = new ProcessStartInfo(executable, ["debug", "models"])
        {
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = runDirectory
        };
        BuildEnvironment(start.Environment, home, runDirectory, secret);
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
        limit.CancelAfter(TimeSpan.FromSeconds(15));
        using var process = new Process { StartInfo = start };
        try
        {
            process.Start();
            process.StandardInput.Close();
            var errors = process.StandardError.ReadToEndAsync(limit.Token);
            var output = await process.StandardOutput.ReadToEndAsync(limit.Token).ConfigureAwait(false);
            await errors.ConfigureAwait(false);
            await process.WaitForExitAsync(limit.Token).ConfigureAwait(false);
            return process.ExitCode == 0 ? output : null;
        }
        catch (Exception ex) when (!ct.IsCancellationRequested &&
            ex is System.ComponentModel.Win32Exception or InvalidOperationException or IOException or OperationCanceledException)
        {
            return null;
        }
        finally
        {
            try { if (!process.HasExited) process.Kill(entireProcessTree: true); }
            catch (InvalidOperationException) { }
        }
    }

    protected override void ConfigureEnvironment(IDictionary<string, string?> env, string home, string? secret)
    {
        env["CODEX_HOME"] = home;
        if (secret is not null)
        {
            env["CODEX_API_KEY"] = secret;
        }
    }

    private protected override NativeCliDecoder CreateDecoder(NoeModelRequest request, string? secret, bool functions) =>
        new CodexExecDecoder(DisplayName, secret, structuredOutput: request.Tools.Count > 0 && !functions, functions);
}

/// <summary>Decodes <c>codex exec --json</c> JSONL. Only message and reasoning items are allowed.</summary>
internal sealed class CodexExecDecoder(string displayName, string? secret, bool structuredOutput = false, bool functions = false)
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
                    case "agent_message" or "assistant_message" when Str(item, "phase") == "commentary":
                        // A progress note before the answer. As answer text it would hide a tool request that follows.
                        if (completed && Str(item, "text") is { Length: > 0 } note) output.Add(new NoeModelEvent.ReasoningDelta(note));
                        break;
                    case "agent_message" or "assistant_message":
                        if (completed && Str(item, "text") is { Length: > 0 } raw)
                        {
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
                    case "mcp_tool_call" when functions && Str(item, "server") == CliFunctions.Server && Str(item, "tool") is { } tool:
                        // The call is complete here. Stop the CLI: Noe runs the tool and starts the next call with its result.
                        var arguments = Obj(item, "arguments") is { ValueKind: JsonValueKind.Object } a ? a.GetRawText() : "{}";
                        output.Add(new NoeModelEvent.ToolCall("", tool, arguments));
                        output.Add(new NoeModelEvent.Usage(PromptChars / 4, arguments.Length / 4, 0, 0));
                        output.Add(new NoeModelEvent.Completed(NoeStopReason.ToolUse));
                        IsComplete = StopNow = true;
                        break;
                    case "mcp_tool_call" when functions && Str(item, "server") == "codex":
                        break; // Codex's own lookup of the tool servers above.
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
