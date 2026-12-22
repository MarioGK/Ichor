using System.Diagnostics;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Host.Agents.Providers;

/// <summary>Bounds and executables for the subscription CLI clients.</summary>
public sealed record NativeCliOptions
{
    /// <summary>Codex CLI executable: an absolute path, or a name looked up on the host <c>PATH</c>.</summary>
    public string CodexExecutable { get; init; } = "codex";

    /// <summary>Claude Code CLI executable: an absolute path, or a name looked up on the host <c>PATH</c>.</summary>
    public string ClaudeExecutable { get; init; } = "claude";

    public string OpenCodeExecutable { get; init; } = "opencode";

    public string AntigravityExecutable { get; init; } = "agy";

    /// <summary>Longest wait between two output lines. CLIs report whole items, so this is generous.</summary>
    public TimeSpan IdleTimeout { get; init; } = TimeSpan.FromMinutes(10);

    /// <summary>How long a process may take to exit after its output ends before it is killed.</summary>
    public TimeSpan ExitTimeout { get; init; } = TimeSpan.FromSeconds(15);

    public long MaxResponseBytes { get; init; } = 64L * 1024 * 1024;

    public int MaxStderrBytes { get; init; } = 16 * 1024;

    /// <summary>Receives raw output frames of a call. A worker uses it to report plan limits to the coordinator.</summary>
    public Action<JsonElement>? FrameObserver { get; init; }

    /// <summary>Executable names from the environment, or the defaults on <c>PATH</c>.</summary>
    public static NativeCliOptions FromEnvironment() => new()
    {
        OpenCodeExecutable = Setting("NOE_OPENCODE_EXECUTABLE", "opencode"),
        AntigravityExecutable = Setting("NOE_ANTIGRAVITY_EXECUTABLE", "agy"),
        CodexExecutable = Setting("NOE_CODEX_EXECUTABLE", "codex"),
        ClaudeExecutable = Setting("NOE_CLAUDE_EXECUTABLE", "claude"),
    };

    private static string Setting(string name, string fallback) =>
        Environment.GetEnvironmentVariable(name) is { Length: > 0 } value ? value : fallback;

    /// <summary>Codex features turned off for every call (all tool surfaces). Unknown names are a CLI error.</summary>
    public IReadOnlyList<string> CodexDisabledFeatures { get; init; } =
    [
        "shell_tool", "unified_exec", "apps", "plugins", "multi_agent", "image_generation", "browser_use",
        "computer_use", "view_image", "hooks", "goals", "code_mode", "code_mode_only", "code_mode_host",
        "tool_suggest", "sleep_tool",
    ];

    /// <summary>Host variables a CLI may inherit. Nothing else is passed: no API keys, tokens or home paths.</summary>
    public IReadOnlyList<string> InheritedEnvironment { get; init; } =
    [
        "PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
        "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "SYSTEMROOT", "WINDIR",
    ];

    /// <summary>Host environment reader. Tests substitute it.</summary>
    public Func<string, string?> EnvironmentLookup { get; init; } = Environment.GetEnvironmentVariable;
}

/// <summary>
/// Text-only inference through a subscription CLI, scoped to one workspace. The CLI runs non-interactively in a
/// fresh empty directory with every tool surface disabled, a cleared environment and the workspace's own auth
/// home. Native CLI tools remain disabled. An offered Noe tool can be requested as a structured text response and dispatched by Noe.
/// Without a workspace on the endpoint, or without a workspace credential or sign-in, the call fails closed.
/// </summary>
public abstract class NativeCliModelClient : INoeModelClient, IDisposable
{
    /// <summary>Appended to every CLI system prompt.</summary>
    public const string ToolFreeNoticeText = ToolFreeNotice;

    internal const string ToolFreeNotice =
        "No tools are available in this session. Do not attempt tool calls, commands or file access; answer in text only.";

    protected NativeCliModelClient(NativeCliAccountHomes homes, NativeCliOptions? options)
    {
        ArgumentNullException.ThrowIfNull(homes);
        Homes = homes;
        Options = options ?? new NativeCliOptions();
    }

    protected NativeCliAccountHomes Homes { get; }

    protected NativeCliOptions Options { get; }

    public abstract NativeCliKind Cli { get; }

    protected abstract TeamSubscriptionKind Kind { get; }

    protected abstract string ProviderType { get; }

    protected abstract string DisplayName { get; }

    protected abstract string ExecutableSetting { get; }

    public bool Supports(NoeModelEndpoint endpoint) =>
        endpoint is { WorkspaceId: not null } && endpoint.Kind == Kind &&
        string.Equals(endpoint.ProviderType, ProviderType, StringComparison.Ordinal) &&
        IsSupportedModelId(endpoint.ModelId) && ResolveExecutable() is not null;

    /// <summary>The executable that would run, or <see langword="null"/> when it cannot be found.</summary>
    public string? ResolveExecutable()
    {
        var name = ExecutableSetting;
        if (string.IsNullOrWhiteSpace(name))
        {
            return null;
        }

        if (Path.IsPathRooted(name))
        {
            return File.Exists(name) ? name : null;
        }

        if (name.Contains(Path.DirectorySeparatorChar) || name.Contains(Path.AltDirectorySeparatorChar))
        {
            return null; // Relative paths would depend on the host's working directory.
        }

        string[] suffixes = OperatingSystem.IsWindows() ? [".exe", ".cmd", ".bat", ""] : [""];
        foreach (var dir in (Options.EnvironmentLookup("PATH") ?? "").Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
        {
            if (!Path.IsPathRooted(dir))
            {
                continue;
            }

            foreach (var suffix in suffixes)
            {
                var candidate = Path.Combine(dir, name + suffix);
                if (File.Exists(candidate))
                {
                    return candidate;
                }
            }
        }

        return null;
    }

    public async IAsyncEnumerable<NoeModelEvent> StreamAsync(NoeModelRequest request, [EnumeratorCancellation] CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);
        var endpoint = request.Endpoint;
        if (endpoint.WorkspaceId is not { } workspace)
        {
            throw new NoeModelException(NoeModelErrorKind.Auth, $"{DisplayName} needs a workspace-scoped endpoint.");
        }

        if (!Supports(endpoint) || ResolveExecutable() is not { } executable)
        {
            throw new NoeModelException(NoeModelErrorKind.ModelUnavailable, $"{DisplayName} is not available on this host.");
        }

        var secret = string.IsNullOrWhiteSpace(request.Credential?.Value) ? null : request.Credential!.Value!.Trim();
        var accountId = endpoint.AccountId;
        if (!CanAuthenticate(executable, workspace, accountId, secret))
        {
            throw new NoeModelException(NoeModelErrorKind.Auth,
                $"No {DisplayName} account is signed in for this workspace.");
        }

        var home = Homes.EnsureHome(workspace, Cli, accountId);
        var observeFrame = Options.FrameObserver ?? ObserveFrames(workspace, accountId, secret);
        var images = SupportsImages ? NativeCliPrompt.ImagesOf(request) : [];
        var prompt = await NativeCliPrompt.RenderAsync(request, IncludeSystemPromptInInput, images, UsesStructuredToolSchema, ct).ConfigureAwait(false);

        string? runDir = null;
        Process? process = null;
        Task<string>? stderr = null;
        try
        {
            runDir = Homes.CreateRunDirectory(workspace);
            var start = new ProcessStartInfo(executable)
            {
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true,
                WorkingDirectory = runDir,
                StandardOutputEncoding = new UTF8Encoding(false),
                StandardErrorEncoding = new UTF8Encoding(false),
                StandardInputEncoding = new UTF8Encoding(false),
            };
            foreach (var arg in BuildArguments(request, runDir))
            {
                start.ArgumentList.Add(arg);
            }

            BuildEnvironment(start.Environment, home, runDir, secret);
            try
            {
                process = Process.Start(start) ?? throw new InvalidOperationException();
            }
            catch (Exception ex) when (ex is System.ComponentModel.Win32Exception or InvalidOperationException or IOException)
            {
                throw new NoeModelException(NoeModelErrorKind.ModelUnavailable, $"{DisplayName} could not be started.", inner: ex);
            }

            stderr = ReadBoundedAsync(process.StandardError, Options.MaxStderrBytes);
            try
            {
                await process.StandardInput.WriteAsync(EncodePrompt(prompt, images).AsMemory(), ct).ConfigureAwait(false);
                await process.StandardInput.FlushAsync(ct).ConfigureAwait(false);
                process.StandardInput.Close();
            }
            catch (IOException)
            {
                // The process exited early; its output and exit code explain why.
            }

            var decoder = CreateDecoder(request, secret);
            var offered = NoeToolOffers(request);
            var response = offered.Length > 0 ? new StringBuilder() : null;
            bool jsonCandidate = false;
            NoeModelEvent.Completed? completed = null;
            await foreach (var evt in ReadEventsAsync(process, decoder, stderr, secret, observeFrame, ct).ConfigureAwait(false))
            {
                if (response is not null && evt is NoeModelEvent.TextDelta text)
                {
                    // Only a complete JSON tool object (or fenced JSON block) can request a tool. Stream ordinary prose immediately.
                    response.Append(text.Text);
                    if (!jsonCandidate && !string.IsNullOrWhiteSpace(text.Text))
                    {
                        var trimmedStart = response.ToString().TrimStart();
                        jsonCandidate = trimmedStart.StartsWith('{') || trimmedStart.StartsWith('`') || trimmedStart.StartsWith('<');
                        if (!jsonCandidate)
                        {
                            yield return new NoeModelEvent.TextDelta(response.ToString());
                            response = null;
                        }
                    }
                }
                else if (response is not null && evt is NoeModelEvent.Completed end)
                    completed = end;
                else
                    yield return evt;
            }
            if (response is not null)
            {
                var answer = response.ToString();
                var calls = completed?.Reason == NoeStopReason.EndTurn ? ParseToolResponses(answer, offered) : [];
                if (calls.Count > 0)
                {
                    foreach (var call in calls)
                        yield return call;
                    yield return new NoeModelEvent.Completed(NoeStopReason.ToolUse);
                }
                else
                {
                    if (answer.Length != 0) yield return new NoeModelEvent.TextDelta(answer);
                    if (completed is not null) yield return completed;
                }
            }
        }
        finally
        {
            if (process is not null)
            {
                Kill(process);
                process.Dispose();
            }

            if (stderr is not null)
            {
                try
                {
                    await stderr.ConfigureAwait(false);
                }
                catch
                {
                    // Already killed.
                }
            }

            if (runDir is not null)
            {
                try
                {
                    Directory.Delete(runDir, recursive: true);
                }
                catch (IOException)
                {
                }
                catch (UnauthorizedAccessException)
                {
                }
            }
        }
    }

    private async IAsyncEnumerable<NoeModelEvent> ReadEventsAsync(Process process, NativeCliDecoder decoder,
        Task<string> stderr, string? secret, Action<JsonElement>? observeFrame, [EnumeratorCancellation] CancellationToken ct)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var counted = new CountingReader(process.StandardOutput.BaseStream, Options.MaxResponseBytes, DisplayName);
        using var reader = new StreamReader(counted, new UTF8Encoding(false), false, 16 * 1024, leaveOpen: true);
        var pending = new List<NoeModelEvent>(4);
        while (!decoder.IsComplete)
        {
            timeout.CancelAfter(Options.IdleTimeout);
            string? line;
            try
            {
                line = await reader.ReadLineAsync(timeout.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (OperationCanceledException ex)
            {
                throw new NoeModelException(NoeModelErrorKind.Transient,
                    $"{DisplayName} was silent for more than {Options.IdleTimeout.TotalSeconds:0.#}s.", inner: ex);
            }
            catch (IOException ex)
            {
                throw new NoeModelException(NoeModelErrorKind.Transient, $"{DisplayName} output was interrupted.", inner: ex);
            }

            if (line is null)
            {
                break;
            }

            if (line.Length == 0 || line[0] != '{')
            {
                continue; // Banners and progress text are not events.
            }

            JsonDocument doc;
            try
            {
                doc = JsonDocument.Parse(line);
            }
            catch (JsonException)
            {
                continue;
            }

            using (doc)
            {
                observeFrame?.Invoke(doc.RootElement);
                decoder.Decode(doc.RootElement, pending);
            }

            foreach (var evt in pending)
            {
                yield return evt;
            }

            pending.Clear();
        }

        var exitCode = await WaitForExitAsync(process, ct).ConfigureAwait(false);
        string errorText;
        try
        {
            errorText = await stderr.WaitAsync(TimeSpan.FromSeconds(2), ct).ConfigureAwait(false);
        }
        catch (TimeoutException)
        {
            errorText = "";
        }

        decoder.Finish(exitCode, NativeCliErrors.LastLine(errorText), pending);
        foreach (var evt in pending)
        {
            yield return evt;
        }
    }

    private async Task<int?> WaitForExitAsync(Process process, CancellationToken ct)
    {
        using var wait = CancellationTokenSource.CreateLinkedTokenSource(ct);
        wait.CancelAfter(Options.ExitTimeout);
        try
        {
            await process.WaitForExitAsync(wait.Token).ConfigureAwait(false);
            return process.ExitCode;
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            Kill(process);
            return null;
        }
    }

    /// <summary>Clears the inherited environment and sets only the allowlist, the auth home and the workspace secret.</summary>
    internal void BuildEnvironment(IDictionary<string, string?> env, string home, string runDir, string? secret)
    {
        env.Clear();
        foreach (var name in Options.InheritedEnvironment)
        {
            if (Options.EnvironmentLookup(name) is { Length: > 0 } value)
            {
                env[name] = value;
            }
        }

        env["HOME"] = home;
        env["USERPROFILE"] = home;
        env["XDG_CONFIG_HOME"] = Path.Combine(home, ".config");
        env["XDG_DATA_HOME"] = Path.Combine(home, ".local", "share");
        env["XDG_STATE_HOME"] = Path.Combine(home, ".local", "state");
        env["XDG_CACHE_HOME"] = Path.Combine(home, ".cache");
        env["TMPDIR"] = runDir;
        env["TMP"] = runDir;
        env["TEMP"] = runDir;
        env["NO_COLOR"] = "1";
        env["CI"] = "1";
        ConfigureEnvironment(env, home, secret);
    }

    /// <summary>Whether the system prompt goes into stdin (the CLI has no system prompt flag).</summary>
    protected abstract bool IncludeSystemPromptInInput { get; }

    protected virtual bool UsesStructuredToolSchema => false;

    protected abstract IReadOnlyList<string> BuildArguments(NoeModelRequest request, string runDirectory);

    /// <summary>Points the CLI at <paramref name="home"/> and passes the workspace secret, if any.</summary>
    protected abstract void ConfigureEnvironment(IDictionary<string, string?> env, string home, string? secret);

    protected virtual Action<JsonElement>? ObserveFrames(Noe.Primitives.WorkspaceId workspace, string? accountId, string? secret) =>
        ObserveFrames(workspace, secret);

    protected virtual Action<JsonElement>? ObserveFrames(Noe.Primitives.WorkspaceId workspace, string? secret) => null;

    private protected virtual NativeCliDecoder CreateDecoder(NoeModelRequest request, string? secret) => CreateDecoder(secret);

    private protected abstract NativeCliDecoder CreateDecoder(string? secret);

    protected virtual bool CanAuthenticate(string executable, WorkspaceId workspace, string? accountId, string? secret) =>
        accountId is null
            ? CanAuthenticate(executable, workspace, secret)
            : Cli == NativeCliKind.Antigravity
                ? secret is null && Homes.AntigravitySignedIn(executable, workspace, accountId)
                : secret is not null || Homes.HasLogin(workspace, Cli, accountId);

    protected virtual bool CanAuthenticate(string executable, WorkspaceId workspace, string? secret) =>
        Cli == NativeCliKind.Antigravity
            ? secret is null && Homes.AntigravitySignedIn(executable, workspace)
            : secret is not null || Homes.HasLogin(workspace, Cli);

    protected virtual string EncodePrompt(string prompt, IReadOnlyList<NoeContentPart.File> images) => prompt;

    /// <summary>True when this client hands the images of <see cref="NativeCliPrompt.ImagesOf"/> to its CLI.</summary>
    protected virtual bool SupportsImages => false;

    protected virtual bool IsSupportedModelId(string model) => IsModelId(model);

    internal static bool IsModelId(string? model) =>
        !string.IsNullOrWhiteSpace(model) && model.Length <= 200 && model[0] != '-' &&
        model.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_' or '.' or ':' or '/' or '[' or ']' or '@');

    internal static bool IsNoeTool(string name) => name is
        "search_tool" or "explain_tool" or "execute_tool" or
        "read_file" or "list_files" or "search" or "write_file" or "edit_file" or "delete_file" or
        "repo_status" or "repo_publish";

    private static NoeToolSpec[] NoeToolOffers(NoeModelRequest request) =>
        request.Tools.Where(t => IsNoeTool(t.Name)).ToArray();

    internal const string StructuredToolOutputSchemaJson = """
        {"type":"object","properties":{"mode":{"type":"string","enum":["tool","text"]},"noe_tool":{"type":["string","null"]},"arguments_json":{"type":["string","null"]},"text":{"type":["string","null"]}},"required":["mode","noe_tool","arguments_json","text"],"additionalProperties":false}
        """;

    internal const int MaxToolRequestChars = 64 * 1024;

    /// <summary>The JSON object <see cref="ParseToolResponses"/> reads as one tool request.</summary>
    internal static string ToolEnvelope(string tool, JsonElement arguments) =>
        new System.Text.Json.Nodes.JsonObject
        {
            ["noe_tool"] = tool,
            ["arguments"] = System.Text.Json.Nodes.JsonObject.Create(arguments.Clone()),
        }.ToJsonString();

    internal static bool IsToolEnvelope(string text)
    {
        if (!text.AsSpan().TrimStart().StartsWith("{", StringComparison.Ordinal))
            return false;
        try
        {
            using var doc = JsonDocument.Parse(text);
            return doc.RootElement.TryGetProperty("noe_tool", out _);
        }
        catch (JsonException)
        {
            return false;
        }
    }

    internal static string UnwrapStructuredToolEnvelope(string raw)
    {
        if (!raw.AsSpan().TrimStart().StartsWith("{", StringComparison.Ordinal))
            return raw;

        try
        {
            using var doc = JsonDocument.Parse(raw);
            return UnwrapStructuredToolEnvelope(doc.RootElement, raw);
        }
        catch (JsonException)
        {
            return raw;
        }
    }

    internal static string UnwrapStructuredToolEnvelope(JsonElement root, string fallback = "")
    {
        if (root.ValueKind != JsonValueKind.Object ||
            !root.TryGetProperty("mode", out var modeEl) || modeEl.ValueKind != JsonValueKind.String)
            return fallback;

        string mode = modeEl.GetString()!;
        if (string.Equals(mode, "text", StringComparison.Ordinal))
        {
            return root.TryGetProperty("text", out var textEl) && textEl.ValueKind == JsonValueKind.String
                ? textEl.GetString() ?? ""
                : "";
        }

        if (string.Equals(mode, "tool", StringComparison.Ordinal) &&
            root.TryGetProperty("noe_tool", out var toolEl) && toolEl.ValueKind == JsonValueKind.String &&
            toolEl.GetString() is { Length: > 0 } toolName)
        {
            System.Text.Json.Nodes.JsonNode? argsNode = null;
            if (root.TryGetProperty("arguments_json", out var argsEl) && argsEl.ValueKind == JsonValueKind.String &&
                !string.IsNullOrWhiteSpace(argsEl.GetString()))
            {
                try { argsNode = System.Text.Json.Nodes.JsonNode.Parse(argsEl.GetString()!); }
                catch (JsonException) { argsNode = null; }
            }

            argsNode ??= new System.Text.Json.Nodes.JsonObject();
            if (argsNode is System.Text.Json.Nodes.JsonObject argsObj)
            {
                return new System.Text.Json.Nodes.JsonObject
                {
                    ["noe_tool"] = toolName,
                    ["arguments"] = argsObj,
                }.ToJsonString();
            }
        }

        return fallback;
    }

    internal static NoeModelEvent.ToolCall? ParseToolResponse(string answer, IReadOnlyList<NoeToolSpec> offered) =>
        ParseToolResponses(answer, offered) is [var single] ? single : null;

    internal static IReadOnlyList<NoeModelEvent.ToolCall> ParseToolResponses(string answer, IReadOnlyList<NoeToolSpec> offered)
    {
        if (answer.Length > MaxToolRequestChars || !answer.Contains("\"noe_tool\"", StringComparison.Ordinal))
            return [];

        // Strip common reasoning/tool XML wrappers and markdown fences models emit around JSON tool calls.
        string cleaned = answer;
        foreach (string tag in new[] { "reasoning", "thinking" })
        {
            while (true)
            {
                int open = cleaned.IndexOf($"<{tag}>", StringComparison.OrdinalIgnoreCase);
                if (open < 0) break;
                int close = cleaned.IndexOf($"</{tag}>", open, StringComparison.OrdinalIgnoreCase);
                if (close < 0) break;
                cleaned = string.Concat(cleaned.AsSpan(0, open), cleaned.AsSpan(close + tag.Length + 3));
            }
        }

        cleaned = cleaned
            .Replace("<noe_tool>", "", StringComparison.OrdinalIgnoreCase)
            .Replace("</noe_tool>", "", StringComparison.OrdinalIgnoreCase)
            .Replace("<tool_call>", "", StringComparison.OrdinalIgnoreCase)
            .Replace("</tool_call>", "", StringComparison.OrdinalIgnoreCase)
            .Trim();

        if (cleaned.StartsWith("```", StringComparison.Ordinal) && cleaned.EndsWith("```", StringComparison.Ordinal) && cleaned.Length > 6)
        {
            int newline = cleaned.IndexOf('\n');
            if (newline > 0 && newline < cleaned.Length - 3)
                cleaned = cleaned[(newline + 1)..^3].Trim();
        }

        if (!cleaned.StartsWith("{", StringComparison.Ordinal))
            return [];

        var bytes = Encoding.UTF8.GetBytes(cleaned);
        var reader = new Utf8JsonReader(bytes, new JsonReaderOptions { AllowMultipleValues = true });
        var calls = new List<NoeModelEvent.ToolCall>();
        try
        {
            while (reader.Read())
            {
                if (reader.TokenType != JsonTokenType.StartObject)
                    return [];
                using var json = JsonDocument.ParseValue(ref reader);
                var root = json.RootElement;
                if (root.ValueKind != JsonValueKind.Object || root.EnumerateObject().Count() != 2 ||
                    !root.TryGetProperty("noe_tool", out var tool) || tool.ValueKind != JsonValueKind.String ||
                    !root.TryGetProperty("arguments", out var args) || args.ValueKind != JsonValueKind.Object)
                    return [];
                var name = tool.GetString()!;
                if (!IsNoeTool(name) || !offered.Any(t => t.Name == name))
                    return [];
                calls.Add(new NoeModelEvent.ToolCall("", name, args.GetRawText()));
            }
        }
        catch (JsonException)
        {
            return [];
        }

        return calls;
    }

    internal static string SystemPromptOf(NoeModelRequest request, bool usesStructuredToolSchema = false)
    {
        var offered = NoeToolOffers(request);
        var instruction = offered.Length == 0 ? ToolFreeNotice : usesStructuredToolSchema
            ? """
            Noe executes all tools listed below for you via structured JSON responses (built-in CLI tools such as exec or wait are disabled; never call Noe tool names directly as native CLI tools and never claim Noe tools are unavailable). A "No such tool available" error only means the call was made natively: send the same call again as JSON.
            Respond on EVERY turn using the JSON output schema (if a StructuredOutput tool is provided by the CLI, ALWAYS call StructuredOutput with this exact object):
            - To run a Noe tool (one tool per turn), set "mode" to "tool", "noe_tool" to the tool name from the list below, "arguments_json" to a JSON object string matching that tool's inputSchema, and "text" to null.
              Example: {"mode":"tool","noe_tool":"read_file","arguments_json":"{\"path\":\"README.md\"}","text":null}
            - ONLY set "mode" to "text" (with "text" containing your final reply and "noe_tool"/"arguments_json" set to null) after ALL requested tool actions have been executed and confirmed in the conversation history.
            For project file tools, use paths relative to the project root. Noe executes the tool and returns the result in the next turn.
            Available Noe tools:
            """ + "\n" + JsonSerializer.Serialize(offered)
            : """
            The CLI has no built-in tools. For a Noe tool, respond with exactly one JSON object
            with a "noe_tool" string and an "arguments" object matching one of the schemas below.
            For project file tools, use paths relative to the project root. For large edits, split the work
            into small requests. Each tool request is limited to 65,536 JSON characters.
            Do not wrap the object in Markdown or include prose. Noe will validate the request and
            return the tool result as conversation history. For a normal answer, respond in plain text.
            Available Noe tools:
            """ + "\n" + JsonSerializer.Serialize(offered);
        return string.IsNullOrWhiteSpace(request.SystemPrompt) ? instruction : request.SystemPrompt.TrimEnd() + "\n\n" + instruction;
    }

    private static void Kill(Process process)
    {
        try
        {
            if (!process.HasExited)
            {
                process.Kill(entireProcessTree: true);
            }
        }
        catch (InvalidOperationException)
        {
        }
        catch (System.ComponentModel.Win32Exception)
        {
        }
    }

    private static async Task<string> ReadBoundedAsync(StreamReader reader, int maxChars)
    {
        var text = new StringBuilder();
        var buffer = new char[4096];
        int n;
        while ((n = await reader.ReadAsync(buffer).ConfigureAwait(false)) > 0)
        {
            // Keep the tail: errors are usually printed last.
            text.Append(buffer, 0, n);
            if (text.Length > maxChars)
            {
                text.Remove(0, text.Length - maxChars);
            }
        }

        return text.ToString();
    }

    public void Dispose() => GC.SuppressFinalize(this);

    /// <summary>Counts stdout bytes and fails closed past the cap.</summary>
    private sealed class CountingReader(Stream inner, long maxBytes, string name) : Stream
    {
        private long _read;

        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => _read; set => throw new NotSupportedException(); }

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) =>
            Count(await inner.ReadAsync(buffer, cancellationToken).ConfigureAwait(false));

        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
            ReadAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();

        public override int Read(byte[] buffer, int offset, int count) => Count(inner.Read(buffer, offset, count));

        public override void Flush()
        {
        }

        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        private int Count(int n)
        {
            _read += n;
            return _read > maxBytes
                ? throw new NoeModelException(NoeModelErrorKind.Other, $"{name} output exceeded {maxBytes / (1024 * 1024)} MB.")
                : n;
        }
    }
}

/// <summary>Turns one CLI's JSON lines into model events. Throws <see cref="NoeModelException"/> to end the call.</summary>
internal abstract class NativeCliDecoder(string displayName, string? secret)
{
    protected string DisplayName { get; } = displayName;

    public bool IsComplete { get; protected set; }

    public abstract void Decode(JsonElement line, List<NoeModelEvent> output);

    /// <param name="exitCode">Exit code, or <see langword="null"/> when the process had to be killed.</param>
    /// <param name="stderrTail">Last stderr line, for a failure that reported nothing structured.</param>
    public abstract void Finish(int? exitCode, string stderrTail, List<NoeModelEvent> output);

    protected NoeModelException Failure(string message) => NativeCliErrors.Classify(DisplayName, message, secret);

    protected NoeModelException ToolAttempt() => new(NoeModelErrorKind.Other,
        $"{DisplayName} tried to use a tool. Workspace CLI inference is text-only, so the call was stopped.");

    protected NoeModelException Incomplete(int? exitCode, string stderrTail, string? lastError) =>
        lastError is { Length: > 0 }
            ? Failure(lastError)
            : stderrTail.Length > 0
                ? Failure(stderrTail)
                : new NoeModelException(NoeModelErrorKind.Transient, exitCode is { } code
                    ? $"{DisplayName} exited with code {code} before finishing."
                    : $"{DisplayName} did not exit after its output ended.");

    protected static string? Str(JsonElement obj, string name) =>
        obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String
            ? v.GetString()
            : null;

    protected static JsonElement Obj(JsonElement obj, string name) =>
        obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(name, out var v) ? v : default;

    protected static long Num(JsonElement obj, string name) =>
        obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number &&
        v.TryGetInt64(out var n) ? n : 0;
}

internal static class NativeCliErrors
{
    private static readonly string[] s_auth =
    [
        "not logged in", "not signed in", "/login", "log in", "login", "sign in", "unauthorized", "authentication",
        "invalid api key", "invalid_api_key", "invalid x-api-key", "oauth", "token has expired", "expired token",
        "refresh token", "401", "403", "forbidden", "credentials",
    ];

    private static readonly string[] s_rate = ["rate limit", "rate_limit", "ratelimit", "429", "too many requests"];

    private static readonly string[] s_quota =
        ["usage limit", "quota", "credit balance", "insufficient", "billing", "payment required", "plan limit"];

    private static readonly string[] s_transient =
        ["timed out", "timeout", "connection", "network", "overloaded", "unavailable", "502", "503", "504", "500", "stream disconnected"];

    public static NoeModelException Classify(string name, string message, string? secret)
    {
        message = Redact(message, secret).Trim();
        var probe = NativeProviderErrors.Create(null, "", message, null);
        var kind = probe.Kind switch
        {
            NoeModelErrorKind.ContextOverflow or NoeModelErrorKind.QuotaExhausted or NoeModelErrorKind.ModelUnavailable => probe.Kind,
            _ when Has(message, s_quota) => NoeModelErrorKind.QuotaExhausted,
            _ when Has(message, s_rate) => NoeModelErrorKind.RateLimited,
            _ when Has(message, s_auth) => NoeModelErrorKind.Auth,
            _ when Has(message, s_transient) => NoeModelErrorKind.Transient,
            _ => probe.Kind,
        };
        if (message.Length > 400)
        {
            message = message[..400] + "…";
        }

        return new NoeModelException(kind, message.Length > 0 ? $"{name}: {message}" : $"{name} failed.");
    }

    public static string Redact(string text, string? secret) =>
        string.IsNullOrEmpty(secret) || secret.Length < 4 ? text : text.Replace(secret, "***", StringComparison.Ordinal);

    public static string LastLine(string text)
    {
        var lines = text.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        for (var i = lines.Length - 1; i >= 0; i--)
        {
            if (lines[i].Length > 0)
            {
                return lines[i];
            }
        }

        return "";
    }

    private static bool Has(string text, string[] markers)
    {
        foreach (var marker in markers)
        {
            if (text.Contains(marker, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        return false;
    }
}

/// <summary>Renders the provider-neutral history as one text prompt for a CLI.</summary>
internal static class NativeCliPrompt
{
    private const int MaxImages = 8;

    /// <summary>The newest images of the conversation in reading order. Older ones are only named.</summary>
    public static IReadOnlyList<NoeContentPart.File> ImagesOf(NoeModelRequest request) =>
        request.Messages.SelectMany(m => m.Parts).OfType<NoeContentPart.File>()
            .Where(f => NativeMedia.IsImage(f) && new FileInfo(f.Path) is { Exists: true, Length: > 0 and <= NativeMedia.MaxFileBytes })
            .TakeLast(MaxImages).ToArray();

    public static async Task<string> RenderAsync(NoeModelRequest request, bool includeSystem,
        IReadOnlyList<NoeContentPart.File> images, bool usesStructuredToolSchema, CancellationToken ct)
    {
        var sb = new StringBuilder();
        if (includeSystem)
        {
            sb.Append("<system>\n").Append(NativeCliModelClient.SystemPromptOf(request, usesStructuredToolSchema)).Append("\n</system>\n\n");
        }

        var messages = request.Messages;
        if (!includeSystem && messages.Count == 1 && messages[0].Role == NoeChatRole.User &&
            messages[0].Parts.All(p => p is NoeContentPart.Text))
        {
            return string.Concat(messages[0].Parts.Cast<NoeContentPart.Text>().Select(t => t.Value));
        }

        sb.Append("<conversation>\n");
        foreach (var message in messages)
        {
            var role = message.Role switch
            {
                NoeChatRole.User => "user",
                NoeChatRole.Assistant => "assistant",
                _ => "tool",
            };
            sb.Append('<').Append(role).Append(">\n");
            foreach (var part in message.Parts)
            {
                switch (part)
                {
                    case NoeContentPart.Text text:
                        sb.Append(text.Value).Append('\n');
                        break;
                    case NoeContentPart.ToolCall call:
                        sb.Append("[called tool ").Append(call.Name).Append(" with ").Append(call.ArgumentsJson)
                            .Append(" as ").Append(call.Id).Append("]\n");
                        break;
                    case NoeContentPart.ToolResult result:
                        sb.Append("[result of ").Append(result.CallId).Append(result.IsError ? " (error)" : "").Append("]\n")
                            .Append(result.Content).Append('\n');
                        break;
                    case NoeContentPart.File file:
                        var image = images.TakeWhile(i => !ReferenceEquals(i, file)).Count();
                        sb.Append(image < images.Count ? $"[attached image {image + 1}: '{file.Name}']"
                            : await FileTextAsync(file, ct).ConfigureAwait(false)).Append('\n');
                        break;
                }
            }

            sb.Append("</").Append(role).Append(">\n");
        }

        sb.Append("</conversation>\n\nReply as the assistant using the response format in the system instructions.\n");
        return sb.ToString();
    }

    private static async Task<string> FileTextAsync(NoeContentPart.File file, CancellationToken ct)
    {
        if (!NativeMedia.IsText(file))
        {
            return $"[attachment '{file.Name}' ({file.MediaType}) is not available to this model]";
        }

        try
        {
            var info = new FileInfo(file.Path);
            if (info.Length > NativeMedia.MaxFileBytes)
            {
                throw new NoeModelException(NoeModelErrorKind.InvalidRequest,
                    $"'{file.Name}' is larger than {NativeMedia.MaxFileBytes / (1024 * 1024)} MB.");
            }

            var text = await File.ReadAllTextAsync(file.Path, ct).ConfigureAwait(false);
            return $"<file name=\"{file.Name}\">\n{text}\n</file>";
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            throw new NoeModelException(NoeModelErrorKind.InvalidRequest, $"'{file.Name}' could not be read.", inner: ex);
        }
    }
}
