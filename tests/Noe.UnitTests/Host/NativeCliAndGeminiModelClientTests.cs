using System.Diagnostics;
using System.Net;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Noe.Contracts.Ui;
using Noe.Host.Agents;
using Noe.Host.Agents.Providers;
using Noe.Primitives;

namespace Noe.UnitTests.Host;

/// <summary>
/// Codex CLI, Claude Code CLI and Gemini clients against local fixtures only: fake CLI scripts that record their
/// argv, stdin and environment, and an in-process HTTP handler. No real CLI or network is used.
/// </summary>
public sealed class NativeCliAndGeminiModelClientTests : IDisposable
{
    private static readonly JsonElement s_schema = JsonDocument.Parse(
        """{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}""").RootElement.Clone();

    private static readonly WorkspaceId s_teamA = new("team-a");
    private static readonly WorkspaceId s_teamB = new("team-b");

    private readonly string _root = Directory.CreateTempSubdirectory("noe-cli-tests-").FullName;

    [Fact]
    public void AntigravityReadsSingleResultAndRejectsNativeToolSteps()
    {
        var decoder = new AntigravityStreamDecoder("Antigravity CLI");
        var events = new List<NoeModelEvent>();
        using var delta = JsonDocument.Parse("""
            {"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"answer"}}
            """);
        decoder.Decode(delta.RootElement, events);
        Assert.Empty(events);

        using var result = JsonDocument.Parse("""
            {"event":"result","result":{"status":"SUCCESS","response":"answer","usage":{"input_tokens":5,"output_tokens":1}}}
            """);
        decoder.Decode(result.RootElement, events);
        Assert.Single(events.OfType<NoeModelEvent.TextDelta>());
        Assert.True(decoder.IsComplete);

        using var tool = JsonDocument.Parse("""
            {"event":"step_update","step_update":{"step_type":"run_command"}}
            """);
        Assert.Throws<NoeModelException>(() => new AntigravityStreamDecoder("Antigravity CLI")
            .Decode(tool.RootElement, []));
    }

    [Fact]
    public void OpenCodeDecodesOfficialEventsAndChecksExit()
    {
        var decoder = new OpenCodeStreamDecoder();
        var events = new List<NoeModelEvent>();
        using var answer = JsonDocument.Parse("""{"type":"text","part":{"text":"NOE_OK"}}""");
        using var finish = JsonDocument.Parse("""
            {"type":"step_finish","part":{"reason":"stop","cost":0,"tokens":{"input":10,"output":1}}}
            """);

        decoder.Decode(answer.RootElement, events);
        decoder.Decode(finish.RootElement, events);
        Assert.Single(events.OfType<NoeModelEvent.TextDelta>());
        Assert.Empty(events.OfType<NoeModelEvent.Completed>());
        Assert.Throws<NoeModelException>(() => decoder.Finish(1, "", events));
        decoder.Finish(0, "", events);
        Assert.Equal(NoeStopReason.EndTurn, Assert.Single(events.OfType<NoeModelEvent.Completed>()).Reason);
    }

    [Fact]
    public void OpenCodeRejectsNativeToolsAndClassifiesFreeLimit()
    {
        var decoder = new OpenCodeStreamDecoder();
        using var tool = JsonDocument.Parse("""{"type":"tool_use","part":{"tool":"read"}}""");
        Assert.Throws<NoeModelException>(() => decoder.Decode(tool.RootElement, []));
        using var limited = JsonDocument.Parse("""
            {"type":"error","error":{"type":"provider.free-limit","status":429,"message":"Provider payload"}}
            """);
        var error = Assert.Throws<NoeModelException>(() => decoder.Decode(limited.RootElement, []));
        Assert.Equal(NoeModelErrorKind.QuotaExhausted, error.Kind);
        Assert.DoesNotContain("Provider payload", error.Message);
    }

    public void Dispose()
    {
        try
        {
            Directory.Delete(_root, recursive: true);
        }
        catch (IOException)
        {
        }
    }

    private NativeCliAccountHomes Homes() => new(ws => Path.Combine(_root, "agents", NoeAgentSessionStore.Folder(ws.Value)));

    private static NativeCliOptions Options(string? codex = null, string? claude = null) => new()
    {
        CodexExecutable = codex ?? "/nonexistent/codex",
        ClaudeExecutable = claude ?? "/nonexistent/claude",
        IdleTimeout = TimeSpan.FromSeconds(20),
        ExitTimeout = TimeSpan.FromSeconds(5),
        // A host API key and LANG are visible to the lookup; only the allowlisted LANG may reach the child.
        EnvironmentLookup = name => name switch
        {
            "PATH" => Environment.GetEnvironmentVariable("PATH"),
            "LANG" => "C.UTF-8",
            "OPENAI_API_KEY" or "ANTHROPIC_API_KEY" or "GEMINI_API_KEY" => "host-secret-must-not-leak",
            _ => null,
        },
    };

    private static NoeModelRequest Request(string type, TeamSubscriptionKind kind, WorkspaceId? workspace, string? secret,
        IReadOnlyList<NoeChatMessage>? messages = null, string model = "test-model") =>
        new(new NoeModelEndpoint("sub", type, kind, null, model, workspace), new NoeModelCredential(secret),
            "You are Noe.", messages ?? [NoeChatMessage.UserText("hello")], [],
            ReasoningEffort: "high");

    /// <summary>A fake CLI: records argv (one per line), stdin and env, then prints <paramref name="output"/>.</summary>
    private string FakeCli(string name, string output, string tail = "")
    {
        var dir = Directory.CreateDirectory(Path.Combine(_root, "fixtures", name)).FullName;
        var script = Path.Combine(dir, name);
        File.WriteAllText(Path.Combine(dir, "out.jsonl"), output);
        File.WriteAllText(script, $"""
            #!/bin/sh
            for a in "$@"; do printf '%s\n' "$a"; done > '{dir}/args'
            cat > '{dir}/stdin'
            env > '{dir}/env'
            pwd > '{dir}/cwd'
            cat '{dir}/out.jsonl'
            {tail}
            """.Replace("\r\n", "\n"));
        Noe.TestSupport.TestScript.MakeExecutable(script);
        return script;
    }

    private static string[] Args(string script) => File.ReadAllLines(Path.Combine(Path.GetDirectoryName(script)!, "args"));

    private static Dictionary<string, string> Env(string script) => File.ReadAllLines(Path.Combine(Path.GetDirectoryName(script)!, "env"))
        .Where(l => l.Contains('=')).Select(l => l.Split('=', 2)).GroupBy(p => p[0]).ToDictionary(g => g.Key, g => g.First()[1]);

    private static string Fixture(string script, string file) => File.ReadAllText(Path.Combine(Path.GetDirectoryName(script)!, file));

    private static async Task<List<NoeModelEvent>> Collect(INoeModelClient client, NoeModelRequest request)
    {
        var events = new List<NoeModelEvent>();
        await foreach (var e in client.StreamAsync(request, CancellationToken.None))
        {
            events.Add(e);
        }

        return events;
    }

    [Fact]
    public async Task CodexDiscovery_ReadsAllPagesThroughTheSignedInWorkspace()
    {
        if (OperatingSystem.IsWindows()) return;

        var homes = Homes();
        var home = Directory.CreateDirectory(homes.Home(s_teamA, NativeCliKind.Codex)).FullName;
        File.WriteAllText(Path.Combine(home, "auth.json"), "{}");
        var executable = Path.Combine(_root, "catalog-codex");
        File.WriteAllText(executable, """
            #!/bin/sh
            set -eu
            test "$1" = app-server
            test "$CODEX_HOME" = "$HOME"
            test -f "$CODEX_HOME/auth.json"
            test "${OPENAI_API_KEY-}${CODEX_API_KEY-}" = ""
            IFS= read -r hello
            case "$hello" in *'"method":"initialize"'*) ;; *) exit 1;; esac
            printf '%s\n' '{"id":1,"result":{}}'
            IFS= read -r initialized
            case "$initialized" in *'"method":"initialized"'*) ;; *) exit 1;; esac
            IFS= read -r first
            case "$first" in *'"method":"model/list"'*'"includeHidden":true'*) ;; *) exit 1;; esac
            printf '%s\n' '{"method":"ignored"}' '{"id":2,"result":{"data":[{"model":"first"},{"model":"--invalid"}],"nextCursor":"second-page"}}'
            IFS= read -r second
            case "$second" in *'"cursor":"second-page"'*) ;; *) exit 1;; esac
            printf '%s\n' '{"id":3,"result":{"data":[{"model":"later","isDefault":true},{"model":"first"}],"nextCursor":null}}'
            """.Replace("\r\n", "\n"));
        Noe.TestSupport.TestScript.MakeExecutable(executable);
        var discovery = new CodexModelDiscovery(homes, Options(executable));

        Assert.Equal(new[] { "later", "first" }, await discovery.DiscoverAsync(s_teamA, default));
        await Assert.ThrowsAsync<InvalidOperationException>(() => discovery.DiscoverAsync(s_teamB, default));
    }

    [Fact]
    public async Task CodexLimits_ReadsSharedPoolsAndStopsReportingAfterWorkspaceSignout()
    {
        if (OperatingSystem.IsWindows()) return;

        var homes = Homes();
        var home = Directory.CreateDirectory(homes.Home(s_teamA, NativeCliKind.Codex)).FullName;
        var login = Path.Combine(home, "auth.json");
        File.WriteAllText(login, "{}");
        var executable = Path.Combine(_root, "limits-codex");
        File.WriteAllText(executable, """
            #!/bin/sh
            set -eu
            test "$1" = app-server
            echo read >> "$CODEX_HOME/reads"
            test -f "$CODEX_HOME/auth.json"
            test "${OPENAI_API_KEY-}${CODEX_API_KEY-}" = ""
            IFS= read -r hello
            case "$hello" in *'"method":"initialize"'*) ;; *) exit 1;; esac
            printf '%s\n' '{"id":1,"result":{}}'
            IFS= read -r initialized
            IFS= read -r query
            case "$query" in *'"method":"account/rateLimits/read"'*) ;; *) exit 1;; esac
            printf '%s\n' '{"id":2,"result":{"rateLimitsByLimitId":{"codex":{"limitId":"codex","primary":{"usedPercent":25,"windowDurationMins":300,"resetsAt":4102444800},"secondary":{"usedPercent":70,"windowDurationMins":10080}},"spark":{"primary":{"usedPercent":1}}},"rateLimits":{"limitId":"codex","primary":{"usedPercent":25}}}}'
            """.Replace("\r\n", "\n"));
        Noe.TestSupport.TestScript.MakeExecutable(executable);
        var limits = new CodexWorkspaceRateLimits(homes, new(homes, Options(executable)));

        var reads = await Task.WhenAll(Enumerable.Range(0, 6)
            .Select(_ => limits.ReadAsync(s_teamA, refresh: false, default)));
        var windows = reads[0];
        Assert.All(reads, result => Assert.Same(windows, result));
        Assert.Single(File.ReadAllLines(Path.Combine(home, "reads")));
        Assert.Equal(3, windows.Count);
        var primary = Assert.Single(windows, w => w.Window == "5 h");
        Assert.Equal("codex", primary.ProviderKey);
        Assert.Equal(25d, primary.UsedPercent);
        Assert.Equal(DateTimeOffset.FromUnixTimeSeconds(4102444800), primary.ResetsAt);
        Assert.Equal(TimeSpan.FromHours(5), primary.Period);
        Assert.Contains(windows, w => w.Pool == "codex" && w.Window == "7 d" && w.Period == TimeSpan.FromDays(7));
        Assert.Contains(windows, w => w.Pool == "spark" && w.UsedPercent == 1 && w.Period == null);
        Assert.Empty(await limits.ReadAsync(s_teamB, refresh: false, default));

        File.Delete(executable);
        Assert.Same(windows, await limits.ReadAsync(s_teamA, refresh: false, default));
        File.Delete(login);
        Assert.Empty(await limits.ReadAsync(s_teamA, refresh: false, default));
    }

    [Fact]
    public async Task Codex_StreamsTextOnly_InWorkspaceHome_WithToolsDisabledAndClearedEnvironment()
    {
        if (OperatingSystem.IsWindows())
        {
            return;
        }

        var script = FakeCli("codex", """
            {"type":"thread.started","thread_id":"t1"}
            {"type":"turn.started"}
            {"type":"item.completed","item":{"id":"i0","type":"reasoning","text":"thinking"}}
            {"type":"error","message":"Reconnecting... 1/5"}
            {"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"Hello there"}}
            {"type":"turn.completed","usage":{"input_tokens":50,"cached_input_tokens":20,"output_tokens":7}}

            """);
        var homes = Homes();
        using var client = new CodexCliModelClient(homes, Options(codex: script));
        var events = await Collect(client, Request("codex-cli", TeamSubscriptionKind.CodexCli, s_teamA, "codex-key-a",
        [
            NoeChatMessage.UserText("read a"),
            new(NoeChatRole.Assistant, [new NoeContentPart.ToolCall("c1", "read_file", """{"path":"a"}""")]),
            new(NoeChatRole.Tool, [new NoeContentPart.ToolResult("c1", "contents of a", false)]),
            NoeChatMessage.UserText("summarize"),
        ]));

        Assert.Equal(
        [
            new NoeModelEvent.ReasoningDelta("thinking"),
            new NoeModelEvent.TextDelta("Hello there"),
            new NoeModelEvent.Usage(50, 7, 20, 0),
            new NoeModelEvent.Completed(NoeStopReason.EndTurn),
        ], events);

        var args = Args(script);
        Assert.Equal("exec", args[0]);
        foreach (var flag in new[] { "--json", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--no-subagents", "--skip-git-repo-check" })
        {
            Assert.Contains(flag, args);
        }

        Assert.Equal("read-only", args[Array.IndexOf(args, "--sandbox") + 1]);
        Assert.Equal("test-model", args[Array.IndexOf(args, "--model") + 1]);
        Assert.Contains("shell_tool", args);
        Assert.Contains("approval_policy=\"never\"", args);
        Assert.Contains("model_reasoning_effort=\"high\"", args);
        Assert.Equal("-", args[^1]);
        Assert.DoesNotContain(args, a => a.Contains("codex-key-a", StringComparison.Ordinal));

        var home = homes.Home(s_teamA, NativeCliKind.Codex);
        var env = Env(script);
        Assert.Equal(home, env["CODEX_HOME"]);
        Assert.Equal(home, env["HOME"]);
        Assert.Equal("codex-key-a", env["CODEX_API_KEY"]);
        Assert.Equal("C.UTF-8", env["LANG"]);
        Assert.DoesNotContain("OPENAI_API_KEY", env.Keys);
        Assert.DoesNotContain(env.Values, v => v.Contains("host-secret-must-not-leak", StringComparison.Ordinal));
        Assert.StartsWith(Path.Combine(homes.AccountsRoot(s_teamA), "runs"), Fixture(script, "cwd").Trim());
        Assert.Empty(Directory.GetDirectories(Path.Combine(homes.AccountsRoot(s_teamA), "runs"))); // Run dir removed.

        var stdin = Fixture(script, "stdin");
        Assert.Contains("You are Noe.", stdin);
        Assert.Contains(NativeCliModelClient.ToolFreeNoticeText, stdin);
        Assert.Contains("contents of a", stdin);
        Assert.Contains("summarize", stdin);
    }

    [Fact]
    public async Task PastedImagesReachCodexAndClaude()
    {
        if (OperatingSystem.IsWindows())
        {
            return;
        }

        var image = Path.Combine(_root, "0123abcd");
        await File.WriteAllBytesAsync(image, [137, 80, 78, 71]);
        NoeChatMessage[] messages = [new(NoeChatRole.User, [new NoeContentPart.Text("what is this?"),
            new NoeContentPart.File(image, "image/png", "shot.png")])];

        var codex = FakeCli("codex", """
            {"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"a cat"}}
            {"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}

            """);
        using var codexClient = new CodexCliModelClient(Homes(), Options(codex: codex));
        await Collect(codexClient, Request("codex-cli", TeamSubscriptionKind.CodexCli, s_teamA, "key", messages));
        Assert.Equal("--image=" + image, Args(codex)[^2]);
        Assert.Contains("[attached image 1: 'shot.png']", Fixture(codex, "stdin"));

        var claude = FakeCli("claude", """
            {"type":"system","subtype":"init","tools":[],"mcp_servers":[],"model":"test-model"}
            {"type":"result","subtype":"success","is_error":false,"result":"a cat","usage":{"input_tokens":1,"output_tokens":1}}

            """);
        using var claudeClient = new ClaudeCodeCliModelClient(Homes(), Options(claude: claude));
        await Collect(claudeClient, Request("claude-code", TeamSubscriptionKind.ClaudeCodeCli, s_teamA, "sk-ant-oat01-a", messages));
        var args = Args(claude);
        Assert.Equal("stream-json", args[Array.IndexOf(args, "--input-format") + 1]);
        using var line = JsonDocument.Parse(Fixture(claude, "stdin"));
        var content = line.RootElement.GetProperty("message").GetProperty("content");
        Assert.Equal("iVBORw==", content[0].GetProperty("source").GetProperty("data").GetString());
        Assert.Contains("what is this?", content[1].GetProperty("text").GetString());
    }

    [Theory]
    [InlineData("{\"noe_tool\":\"search_tool\",\"arguments\":{\"query\":\"audit\"}}", true)]
    [InlineData("{\"noe_tool\":\"execute_tool\",\"arguments\":{}}", false)]
    [InlineData("{\"noe_tool\":\"read_file\",\"arguments\":{\"path\":\"README.md\"}}", true)]
    [InlineData("{\"noe_tool\":\"edit_file\",\"arguments\":{\"path\":\"README.md\"}}", false)]
    [InlineData("{\"noe_tool\":\"shell\",\"arguments\":{}}", false)]
    [InlineData("{\"noe_tool\":\"search_tool\",\"arguments\":[]}", false)]
    [InlineData("Here is JSON: {\"noe_tool\":\"search_tool\",\"arguments\":{}}", false)]
    public void CliGateway_OnlyParsesAnOfferedToolFromACompleteResponse(string answer, bool accepted)
    {
        using var schema = System.Text.Json.JsonDocument.Parse("{}");
        var offered = new NoeToolSpec[]
        {
            new("search_tool", "Search", schema.RootElement),
            new("read_file", "Read", schema.RootElement),
            new("shell", "Shell", schema.RootElement),
        };
        Assert.Equal(accepted, NativeCliModelClient.ParseToolResponse(answer, offered) is not null);
    }

    [Fact]
    public void CliGateway_AdvertisesOnlyOfferedFileToolsWithTheirActualSchemas()
    {
        using var schema = JsonDocument.Parse("""{"type":"object","required":["path"]}""");
        var request = Request("codex-cli", TeamSubscriptionKind.CodexCli, s_teamA, null) with
        {
            Tools = [new("read_file", "Read a file.", schema.RootElement), new("shell", "Run a command.", s_schema)]
        };
        var prompt = NativeCliModelClient.SystemPromptOf(request);
        Assert.Contains("\"read_file\"", prompt);
        Assert.Contains("\"required\":[\"path\"]", prompt);
        Assert.DoesNotContain("\"shell\"", prompt);
        Assert.DoesNotContain("\"write_file\"", prompt);
    }

    [Fact]
    public async Task Codex_FailsClosed_WithoutAccount_OrWorkspace_AndNeverStartsTheCli()
    {
        if (OperatingSystem.IsWindows())
        {
            return;
        }

        var script = FakeCli("codex", "");
        var homes = Homes();
        using var client = new CodexCliModelClient(homes, Options(codex: script));

        // No workspace secret and no sign-in in this workspace's home.
        var noAccount = await Assert.ThrowsAsync<NoeModelException>(() =>
            Collect(client, Request("codex-cli", TeamSubscriptionKind.CodexCli, s_teamA, null)));
        Assert.Equal(NoeModelErrorKind.Auth, noAccount.Kind);

        // Another workspace's sign-in does not count.
        Directory.CreateDirectory(homes.Home(s_teamB, NativeCliKind.Codex));
        File.WriteAllText(Path.Combine(homes.Home(s_teamB, NativeCliKind.Codex), "auth.json"), "{}");
        Assert.Equal(NoeModelErrorKind.Auth, (await Assert.ThrowsAsync<NoeModelException>(() =>
            Collect(client, Request("codex-cli", TeamSubscriptionKind.CodexCli, s_teamA, null)))).Kind);

        // No workspace on the endpoint: unsupported and refused.
        var unscoped = Request("codex-cli", TeamSubscriptionKind.CodexCli, null, "codex-key");
        Assert.False(client.Supports(unscoped.Endpoint));
        Assert.Equal(NoeModelErrorKind.Auth, (await Assert.ThrowsAsync<NoeModelException>(() => Collect(client, unscoped))).Kind);

        Assert.False(File.Exists(Path.Combine(Path.GetDirectoryName(script)!, "args")));
    }

    [Fact]
    public async Task Codex_UsesWorkspaceLogin_WhenNoSecret_AndMapsNotLoggedInToAuth()
    {
        if (OperatingSystem.IsWindows())
        {
            return;
        }

        var script = FakeCli("codex", "", "echo 'Error: Not logged in. Run `codex login` or set CODEX_API_KEY.' >&2; exit 1");
        var homes = Homes();
        Directory.CreateDirectory(homes.Home(s_teamA, NativeCliKind.Codex));
        File.WriteAllText(Path.Combine(homes.Home(s_teamA, NativeCliKind.Codex), "auth.json"), """{"tokens":{}}""");
        using var client = new CodexCliModelClient(homes, Options(codex: script));

        var failure = await Assert.ThrowsAsync<NoeModelException>(() =>
            Collect(client, Request("codex-cli", TeamSubscriptionKind.CodexCli, s_teamA, null)));
        Assert.Equal(NoeModelErrorKind.Auth, failure.Kind);
        Assert.DoesNotContain("CODEX_API_KEY", Env(script).Keys);
    }

    [Fact]
    public async Task Codex_ToolItem_StopsTheCallAndKillsTheProcess()
    {
        if (OperatingSystem.IsWindows())
        {
            return;
        }

        var script = FakeCli("codex", """
            {"type":"item.started","item":{"id":"i0","type":"command_execution","command":"ls","status":"in_progress"}}

            """, "sleep 30");
        using var client = new CodexCliModelClient(Homes(), Options(codex: script));
        var watch = Stopwatch.StartNew();
        var failure = await Assert.ThrowsAsync<NoeModelException>(() =>
            Collect(client, Request("codex-cli", TeamSubscriptionKind.CodexCli, s_teamA, "k")));
        Assert.Equal(NoeModelErrorKind.Other, failure.Kind);
        Assert.Contains("tool", failure.Message, StringComparison.OrdinalIgnoreCase);
        Assert.True(watch.Elapsed < TimeSpan.FromSeconds(15));
    }

    [Fact]
    public async Task Claude_StreamsPartialDeltas_WithNoToolsAndPrivateConfigDir()
    {
        if (OperatingSystem.IsWindows())
        {
            return;
        }

        var script = FakeCli("claude", """
            {"type":"system","subtype":"init","tools":[],"mcp_servers":[],"model":"test-model"}
            {"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hmm"}}}
            {"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hel"}}}
            {"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"lo"}}}
            {"type":"assistant","message":{"model":"test-model","content":[{"type":"thinking","thinking":"hmm"},{"type":"text","text":"Hello"}],"stop_reason":"end_turn"}}
            {"type":"result","subtype":"success","is_error":false,"result":"Hello","total_cost_usd":0.25,"usage":{"input_tokens":10,"cache_read_input_tokens":100,"cache_creation_input_tokens":5,"output_tokens":3}}

            """);
        var homes = Homes();
        using var client = new ClaudeCodeCliModelClient(homes, Options(claude: script));
        var events = await Collect(client, Request("claude-code", TeamSubscriptionKind.ClaudeCodeCli, s_teamB, "sk-ant-oat01-team-b"));

        Assert.Equal(
        [
            new NoeModelEvent.ReasoningDelta("hmm"),
            new NoeModelEvent.TextDelta("Hel"),
            new NoeModelEvent.TextDelta("lo"),
            new NoeModelEvent.Usage(115, 3, 100, 5, 0.25m),
            new NoeModelEvent.Completed(NoeStopReason.EndTurn),
        ], events);

        var args = Args(script);
        Assert.Equal("-p", args[0]);
        Assert.Equal("", args[Array.IndexOf(args, "--tools") + 1]);
        Assert.Equal("""{"mcpServers":{}}""", args[Array.IndexOf(args, "--mcp-config") + 1]);
        Assert.Equal("dontAsk", args[Array.IndexOf(args, "--permission-mode") + 1]);
        Assert.Equal("high", args[Array.IndexOf(args, "--effort") + 1]);
        foreach (var flag in new[] { "--strict-mcp-config", "--safe-mode", "--no-session-persistence", "--disable-slash-commands" })
        {
            Assert.Contains(flag, args);
        }

        Assert.DoesNotContain("--dangerously-skip-permissions", args);
        Assert.DoesNotContain(args, a => a.Contains("sk-ant-oat01", StringComparison.Ordinal));
        Assert.Equal("hello", Fixture(script, "stdin"));

        var env = Env(script);
        var home = homes.Home(s_teamB, NativeCliKind.ClaudeCode);
        Assert.Equal(home, env["CLAUDE_CONFIG_DIR"]);
        Assert.Equal(home, env["HOME"]);
        Assert.Equal("sk-ant-oat01-team-b", env["CLAUDE_CODE_OAUTH_TOKEN"]);
        Assert.DoesNotContain("ANTHROPIC_API_KEY", env.Keys);
        Assert.DoesNotContain(env.Values, v => v.Contains("host-secret-must-not-leak", StringComparison.Ordinal));
        Assert.NotEqual(homes.Home(s_teamA, NativeCliKind.ClaudeCode), home);
    }

    [Fact]
    public async Task Claude_NotLoggedIn_IsAuth_AndSyntheticNoticeIsNotModelText()
    {
        if (OperatingSystem.IsWindows())
        {
            return;
        }

        var script = FakeCli("claude", """
            {"type":"system","subtype":"init","tools":[],"mcp_servers":[]}
            {"type":"assistant","message":{"model":"<synthetic>","content":[{"type":"text","text":"Not logged in · Please run /login"}]}}
            {"type":"result","subtype":"success","is_error":true,"result":"Not logged in · Please run /login","usage":{}}

            """, "exit 1");
        var homes = Homes();
        Directory.CreateDirectory(homes.Home(s_teamA, NativeCliKind.ClaudeCode));
        File.WriteAllText(Path.Combine(homes.Home(s_teamA, NativeCliKind.ClaudeCode), ".credentials.json"), "{}");
        using var client = new ClaudeCodeCliModelClient(homes, Options(claude: script));

        var events = new List<NoeModelEvent>();
        var failure = await Assert.ThrowsAsync<NoeModelException>(async () =>
        {
            await foreach (var e in client.StreamAsync(Request("claude-code", TeamSubscriptionKind.ClaudeCodeCli, s_teamA, null), default))
            {
                events.Add(e);
            }
        });
        Assert.Equal(NoeModelErrorKind.Auth, failure.Kind);
        Assert.Empty(events);
        Assert.DoesNotContain("CLAUDE_CODE_OAUTH_TOKEN", Env(script).Keys);
    }

    [Fact]
    public async Task Claude_InitWithTools_OrToolUse_FailsClosed()
    {
        if (OperatingSystem.IsWindows())
        {
            return;
        }

        var withTools = FakeCli("claude-tools", """
            {"type":"system","subtype":"init","tools":["Bash"],"mcp_servers":[]}

            """, "sleep 30");
        using (var client = new ClaudeCodeCliModelClient(Homes(), Options(claude: withTools)))
        {
            var failure = await Assert.ThrowsAsync<NoeModelException>(() =>
                Collect(client, Request("claude-code", TeamSubscriptionKind.ClaudeCodeCli, s_teamA, "tok")));
            Assert.Contains("tool", failure.Message, StringComparison.OrdinalIgnoreCase);
        }

        var toolUse = FakeCli("claude-tooluse", """
            {"type":"system","subtype":"init","tools":[],"mcp_servers":[]}
            {"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t","name":"Bash","input":{}}}}

            """, "sleep 30");
        using (var client = new ClaudeCodeCliModelClient(Homes(), Options(claude: toolUse)))
        {
            var failure = await Assert.ThrowsAsync<NoeModelException>(() =>
                Collect(client, Request("claude-code", TeamSubscriptionKind.ClaudeCodeCli, s_teamA, "tok")));
            Assert.Equal(NoeModelErrorKind.Other, failure.Kind);
        }
    }

    [Fact]
    public async Task Gemini_StreamsTextThoughtsToolCallsAndUsage_WithWorkspaceKeyOnly()
    {
        var handler = new FixtureHandler(_ => Sse(
            """{"candidates":[{"content":{"role":"model","parts":[{"text":"plan","thought":true}]}}]}""",
            """{"candidates":[{"content":{"role":"model","parts":[{"text":"Reading"}]}}]}""",
            """{"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"name":"read_file","args":{"path":"a.txt"}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":40,"candidatesTokenCount":6,"thoughtsTokenCount":4,"cachedContentTokenCount":10}}"""));
        using var client = new GeminiModelClient(new NativeProviderOptions { MaxAttempts = 1 }, handler);
        var request = Request("google-genai", TeamSubscriptionKind.ApiKey, s_teamA, "gemini-key-a",
        [
            NoeChatMessage.UserText("read a"),
            new(NoeChatRole.Assistant, [new NoeContentPart.ToolCall("c1", "read_file", """{"path":"x"}""")]),
            new(NoeChatRole.Tool, [new NoeContentPart.ToolResult("c1", "x contents", false)]),
        ], model: "gemini-3-pro-preview") with
        {
            Tools = [new("read_file", "Read a file.", s_schema)]
        };

        var events = await Collect(client, request);

        Assert.Equal(5, events.Count);
        Assert.Equal(new NoeModelEvent.ReasoningDelta("plan"), events[0]);
        Assert.Equal(new NoeModelEvent.TextDelta("Reading"), events[1]);
        var call = Assert.IsType<NoeModelEvent.ToolCall>(events[2]);
        Assert.Equal("read_file", call.Name);
        Assert.Equal("""{"path":"a.txt"}""", call.ArgumentsJson);
        Assert.False(string.IsNullOrEmpty(call.Id));
        Assert.Equal(new NoeModelEvent.Usage(40, 10, 10, 0), events[3]);
        Assert.Equal(new NoeModelEvent.Completed(NoeStopReason.ToolUse), events[4]);

        var seen = Assert.Single(handler.Requests);
        Assert.Equal("https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro-preview:streamGenerateContent?alt=sse",
            seen.Uri.ToString());
        Assert.Equal("gemini-key-a", seen.ApiKey);
        Assert.DoesNotContain("gemini-key-a", seen.Uri.ToString());
        var body = seen.Body;
        Assert.Equal("You are Noe.", body.GetProperty("systemInstruction").GetProperty("parts")[0].GetProperty("text").GetString());
        var contents = body.GetProperty("contents");
        Assert.Equal("model", contents[1].GetProperty("role").GetString());
        Assert.Equal(GeminiModelClient.SkipThoughtSignature, contents[1].GetProperty("parts")[0].GetProperty("thoughtSignature").GetString());
        var response = contents[2].GetProperty("parts")[0].GetProperty("functionResponse");
        Assert.Equal("read_file", response.GetProperty("name").GetString());
        Assert.Equal("x contents", response.GetProperty("response").GetProperty("output").GetString());
        Assert.Equal("read_file", body.GetProperty("tools")[0].GetProperty("functionDeclarations")[0].GetProperty("name").GetString());
        Assert.Equal("high", body.GetProperty("generationConfig").GetProperty("thinkingConfig").GetProperty("thinkingLevel").GetString());
    }

    [Fact]
    public async Task Gemini_FailsClosedWithoutKey_AndClassifiesErrors()
    {
        var handler = new FixtureHandler(_ => new HttpResponseMessage(HttpStatusCode.TooManyRequests)
        {
            Content = new StringContent("""{"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}"""),
        });
        using var client = new GeminiModelClient(new NativeProviderOptions { MaxAttempts = 1 }, handler);

        var noKey = await Assert.ThrowsAsync<NoeModelException>(() =>
            Collect(client, Request("google-genai", TeamSubscriptionKind.ApiKey, s_teamA, null)));
        Assert.Equal(NoeModelErrorKind.Auth, noKey.Kind);
        Assert.Empty(handler.Requests);

        var quota = await Assert.ThrowsAsync<NoeModelException>(() =>
            Collect(client, Request("google-genai", TeamSubscriptionKind.ApiKey, s_teamA, "k-123456")));
        Assert.Equal(NoeModelErrorKind.QuotaExhausted, quota.Kind);
        Assert.DoesNotContain("k-123456", quota.Message);
    }

    [Fact]
    public void AddNoeModelClients_RoutesEveryProviderFamily_AndOmitsCliWithoutAgentStore()
    {
        var withStore = new ServiceCollection()
            .AddSingleton(new NoeAgentSessionStore(Path.Combine(_root, "agents")))
            .AddSingleton(Options(codex: "/bin/sh", claude: "/bin/sh"))
            .AddNoeModelClients()
            .BuildServiceProvider();
        var client = Assert.IsType<NoeCompositeModelClient>(withStore.GetRequiredService<INoeModelClient>());
        Assert.Collection(client.Clients,
            c => Assert.IsType<NativeHttpModelProvider>(c),
            c => Assert.IsType<GeminiModelClient>(c),
            c => Assert.IsType<CodexCliModelClient>(c),
            c => Assert.IsType<ClaudeCodeCliModelClient>(c),
            c => Assert.IsType<AntigravityCliModelClient>(c),
            c => Assert.IsType<OpenCodeCliModelClient>(c));

        Assert.True(client.Supports(new("o", "openai-chat", TeamSubscriptionKind.ApiKey, null, "gpt-test", s_teamA)));
        Assert.True(client.Supports(new("g", "google-genai", TeamSubscriptionKind.ApiKey, null, "gemini-2.5-pro", s_teamA)));
        Assert.True(client.Supports(new("c", "codex-cli", TeamSubscriptionKind.CodexCli, null, "gpt-5.5", s_teamA)));
        Assert.True(client.Supports(new("a", "claude-code", TeamSubscriptionKind.ClaudeCodeCli, null, "claude-opus-5-5", s_teamA)));
        Assert.False(client.Supports(new("a", "claude-code", TeamSubscriptionKind.ClaudeCodeCli, null, "claude-opus-5-5")));
        Assert.False(client.Supports(new("a", "claude-code", TeamSubscriptionKind.ClaudeCodeCli, null, "--dangerously-skip-permissions", s_teamA)));

        var withoutStore = new ServiceCollection().AddNoeModelClients().BuildServiceProvider();
        var bare = Assert.IsType<NoeCompositeModelClient>(withoutStore.GetRequiredService<INoeModelClient>());
        Assert.Equal(2, bare.Clients.Count);
        Assert.False(bare.Supports(new("c", "codex-cli", TeamSubscriptionKind.CodexCli, null, "gpt-5.5", s_teamA)));
    }

    private static HttpResponseMessage Sse(params string[] data)
    {
        var text = new StringBuilder();
        foreach (var d in data)
        {
            text.Append("data: ").Append(d).Append("\n\n");
        }

        return new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(text.ToString(), Encoding.UTF8, "text/event-stream"),
        };
    }

    private sealed record SeenRequest(Uri Uri, string? ApiKey, JsonElement Body);

    private sealed class FixtureHandler(Func<HttpRequestMessage, HttpResponseMessage> respond) : HttpMessageHandler
    {
        public List<SeenRequest> Requests { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            using var doc = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(cancellationToken));
            Requests.Add(new(request.RequestUri!,
                request.Headers.TryGetValues("x-goog-api-key", out var keys) ? keys.Single() : null, doc.RootElement.Clone()));
            return respond(request);
        }
    }
}
