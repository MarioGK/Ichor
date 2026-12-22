using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO.Pipelines;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using Noe.Contracts.Ui;
using Noe.Host.Agents;
using Noe.Host.Agents.Providers;
using Noe.Host.Agents.Servers;
using Noe.Host.Hosting;
using Noe.Primitives;

namespace Noe.UnitTests.Host;

/// <summary>
/// Work placed on connected servers. The connections are in-memory WebSockets, the CLIs are local scripts and the
/// scripted servers report the load each test needs. No provider or network is used.
/// </summary>
public sealed partial class ServerWorkTests : IAsyncDisposable
{
    private static readonly WorkspaceId Team = new("team-a");
    private readonly string _root = Directory.CreateTempSubdirectory("noe-servers-").FullName;
    private readonly ServerPool _pool = new(new() { SaturatedWait = TimeSpan.FromMinutes(5), NoServerWait = TimeSpan.FromMilliseconds(300), Recheck = TimeSpan.FromMilliseconds(50) });
    private readonly CancellationTokenSource _stop = new();
    private readonly List<Task> _connections = [];
    private static CancellationToken Ct => CancellationToken.None;

    // ---- Placement ----

    [Fact]
    public async Task WorkFillsEveryServerAndTheRestStartsAsSoonAsThereIsRoom()
    {
        var servers = new[] { await ServerAsync("gamma", cores: 20, freeMb: 9_024), await ServerAsync("delta", cores: 10, freeMb: 5_024), await ServerAsync("beta", cores: 5, freeMb: 3_024) };
        // 400 MB each above a reserve of 1,024 MB: 20 + 10 + 5 calls fit.
        var calls = Enumerable.Range(0, 100).Select(i => AskAsync("thread-" + i)).ToArray();
        await UntilAsync(() => servers.Sum(s => s.Running) == 35);
        await Task.Delay(150, Ct);
        Assert.Equal([20, 10, 5], servers.Select(s => s.Running));
        Assert.Equal(65, Assert.Single(_pool.Demand([NativeCliKind.ClaudeCode])).Waiting);
        Assert.Empty(_pool.Demand([NativeCliKind.Codex]));

        foreach (var server in servers) server.AnswerAll();
        Assert.All(await Task.WhenAll(calls), answer => Assert.Equal("answer", answer));
        Assert.All(servers, s => Assert.True(s.Seen.Count >= 5, $"{s.Name} ran {s.Seen.Count}"));
        Assert.Empty(_pool.Demand([NativeCliKind.ClaudeCode]));
    }

    [Fact]
    public async Task AThreadStaysOnItsServerUntilAnotherOneHasClearlyMoreRoom()
    {
        var gamma = await ServerAsync("gamma", cores: 16, freeMb: 9_024);
        gamma.AnswerAll();
        Assert.Equal("answer", await AskAsync("thread"));
        var delta = await ServerAsync("delta", cores: 16, freeMb: 11_024);
        delta.AnswerAll();
        Assert.Equal("answer", await AskAsync("thread"));
        Assert.Equal((2, 0), (gamma.Seen.Count, delta.Seen.Count));
        Assert.Equal("gamma", _pool.ServerOf(new("thread")));

        await gamma.ReportAsync(freeMb: 2_000);
        await UntilAsync(() => _pool.Servers().Single(s => s.Identity.Name == "gamma").Stats!.MemoryAvailableMb == 2_000);
        Assert.Equal("answer", await AskAsync("thread"));
        Assert.Equal((2, 1), (gamma.Seen.Count, delta.Seen.Count));
        Assert.Equal("delta", _pool.ServerOf(new("thread")));
    }

    [Fact]
    public async Task WorkMovesToAnotherServerWhenItsOwnDisappears()
    {
        var gamma = await ServerAsync("gamma", cores: 32, freeMb: 30_000);
        var silent = AskAsync("silent");
        var streaming = AskAsync("streaming");
        await UntilAsync(() => gamma.Running == 2);
        await gamma.SayAsync("streaming", "half an ans");
        var delta = await ServerAsync("delta", cores: 8, freeMb: 8_000);
        delta.AnswerAll();
        await Task.Delay(100, Ct);
        gamma.Disconnect();

        Assert.Equal("answer", await silent);
        Assert.Equal("half an ans\n\n[gamma disconnected. Starting this step again on another server.]\n\nanswer", await streaming);
        Assert.Equal(2, delta.Seen.Count);
    }

    [Fact]
    public async Task ADrainingServerFinishesItsWorkButGetsNoMore()
    {
        var gamma = await ServerAsync("gamma", cores: 32, freeMb: 30_000);
        var running = AskAsync("old");
        await UntilAsync(() => gamma.Running == 1);
        await gamma.Link.SendAsync(ServerProtocol.Draining);
        await UntilAsync(() => !_pool.Servers().Single().Online);
        var delta = await ServerAsync("delta", cores: 4, freeMb: 4_000);
        delta.AnswerAll();
        Assert.Equal("answer", await AskAsync("new"));
        Assert.Single(delta.Seen);
        gamma.AnswerAll();
        Assert.Equal("answer", await running);
    }

    [Fact]
    public async Task WithoutAServerWorkFailsInsteadOfRunningOnTheCoordinator()
    {
        await ServerAsync("other-team", cores: 32, freeMb: 30_000, workspace: new("team-b"));
        var codexOnly = await ServerAsync("codex-only", cores: 32, freeMb: 30_000, workspace: new("team-c"), clis: [NativeCliKind.Codex]);
        var client = Client();

        var error = await Assert.ThrowsAsync<NoeModelException>(() => ReadAsync(client, Request("thread")));
        Assert.Equal(NoeModelErrorKind.ModelUnavailable, error.Kind);
        Assert.Contains("No server is connected", error.Message);
        error = await Assert.ThrowsAsync<NoeModelException>(() => ReadAsync(client, Request("thread", workspace: new("team-c"))));
        Assert.Contains("Claude Code CLI installed", error.Message);
        Assert.Empty(codexOnly.Seen);
    }

    [Fact]
    public async Task CancellingACallStopsItOnTheServer()
    {
        var gamma = await ServerAsync("gamma", cores: 32, freeMb: 30_000);
        using var cancel = CancellationTokenSource.CreateLinkedTokenSource(Ct);
        var call = ReadAsync(Client(), Request("thread") with { Credential = new("workspace-secret") }, cancel.Token);
        await UntilAsync(() => gamma.Running == 1);
        await cancel.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => call);
        await UntilAsync(() => gamma.Cancelled == 1);
        Assert.Equal(0, _pool.Servers().Single().Calls);
    }

    // ---- A real worker ----

    [Fact]
    public async Task AWorkerRunsTheCliWithAnAccessTokenAndKeepsNothing()
    {
        var log = Path.Combine(_root, "claude.log");
        var claude = Script("claude", $$$"""
            printf '%s|%s' "$CLAUDE_CODE_OAUTH_TOKEN" "$(cat)" > {{{log}}}
            echo '{"type":"system","subtype":"init","tools":[]}'
            echo '{"type":"rate_limit_event","rate_limit_info":{"rateLimitType":"five_hour","utilization":0.5}}'
            echo '{"type":"assistant","message":{"content":[{"type":"text","text":"done"}]}}'
            echo '{"type":"result","subtype":"success","usage":{"input_tokens":3,"output_tokens":2}}'
            """);
        var state = await WorkerAsync("delta", new() { ClaudeExecutable = claude });
        var homes = Homes();
        var login = WriteLogin(homes, NativeCliKind.ClaudeCode, """
            {"claudeAiOauth":{"accessToken":"access-token-0123456789","refreshToken":"refresh-secret","expiresAt":4102444800000}}
            """);
        var limits = new ClaudeWorkspaceRateLimits(homes);
        var before = await File.ReadAllTextAsync(login, Ct);

        var events = await EventsAsync(new ServerModelClient(_pool, new(homes), limits), Request("thread"), Ct);

        Assert.Equal("done", Assert.Single(events.OfType<NoeModelEvent.TextDelta>()).Text);
        Assert.Equal(2, Assert.Single(events.OfType<NoeModelEvent.Usage>()).OutputTokens);
        Assert.Equal("access-token-0123456789|hello", await File.ReadAllTextAsync(log, Ct));
        Assert.Equal(50, Assert.Single(await limits.ReadAsync(Team, false, Ct)).UsedPercent);
        Assert.Empty(Directory.EnumerateFileSystemEntries(Path.Combine(state, "calls")));
        Assert.DoesNotContain(Directory.EnumerateFiles(state, "*", SearchOption.AllDirectories),
            f => File.ReadAllText(f).Contains("access-token", StringComparison.Ordinal));
        Assert.Equal(before, await File.ReadAllTextAsync(login, Ct));
    }

    [Fact]
    public async Task CodexGetsASignInWithoutItsRefreshToken()
    {
        var log = Path.Combine(_root, "codex.log");
        var codex = Script("codex", $$$"""
            cat > /dev/null
            cp "$CODEX_HOME/auth.json" {{{log}}}
            echo '{"type":"item.completed","item":{"type":"agent_message","text":"hi"}}'
            echo '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}'
            """);
        await WorkerAsync("delta", new() { CodexExecutable = codex });
        var homes = Homes();
        WriteLogin(homes, NativeCliKind.Codex, """
            {"auth_mode":"chatgpt","OPENAI_API_KEY":null,"tokens":{"id_token":"id","access_token":"access","refresh_token":"refresh-secret","account_id":"acct"},"last_refresh":"2020-01-01T00:00:00Z"}
            """);

        await EventsAsync(new ServerModelClient(_pool, new(homes)), Request("thread", TeamSubscriptionKind.CodexCli, "codex-cli", "gpt-test"), Ct);

        using var sent = JsonDocument.Parse(await File.ReadAllTextAsync(log, Ct));
        var tokens = sent.RootElement.GetProperty("tokens");
        Assert.Equal("access", tokens.GetProperty("access_token").GetString());
        Assert.Equal("", tokens.GetProperty("refresh_token").GetString());
        Assert.True(sent.RootElement.GetProperty("last_refresh").GetDateTimeOffset() > DateTimeOffset.UtcNow.AddMinutes(-5));
    }

    [Fact]
    public async Task ARefusedOrExpiringTokenIsRenewedOnceForAllCalls()
    {
        var claude = Script("claude", """
            cat > /dev/null
            if [ "$CLAUDE_CODE_OAUTH_TOKEN" != "token-new-0123456789" ]; then
              echo '{"type":"result","subtype":"error","is_error":true,"api_error_status":401,"result":"OAuth token has expired"}'; exit 1
            fi
            echo '{"type":"assistant","message":{"content":[{"type":"text","text":"ok"}]}}'
            echo '{"type":"result","subtype":"success"}'
            """);
        await WorkerAsync("delta", new() { ClaudeExecutable = claude });
        var homes = Homes();
        static string Login(string token, DateTimeOffset at) => $$$"""{"claudeAiOauth":{"accessToken":"{{{token}}}","expiresAt":{{{at.ToUnixTimeMilliseconds()}}}}}""";
        WriteLogin(homes, NativeCliKind.ClaudeCode, Login("token-old-0123456789", DateTimeOffset.UtcNow.AddHours(5)));
        var renewals = 0;
        var client = new ServerModelClient(_pool, new(homes, async (_, ct) =>
        {
            Interlocked.Increment(ref renewals);
            await Task.Delay(50, ct);
            WriteLogin(homes, NativeCliKind.ClaudeCode, Login("token-new-0123456789", DateTimeOffset.UtcNow.AddHours(5)));
        }));

        Assert.All(await Task.WhenAll(Enumerable.Range(0, 6).Select(i => ReadAsync(client, Request("t" + i)))), text => Assert.Equal("ok", text));
        Assert.Equal(1, renewals);

        WriteLogin(homes, NativeCliKind.ClaudeCode, Login("token-old-0123456789", DateTimeOffset.UtcNow.AddMinutes(1)));
        Assert.Equal("ok", await ReadAsync(client, Request("later")));
        Assert.Equal(2, renewals);
    }

    [Fact]
    public async Task AttachmentsAreSentByContent()
    {
        var log = Path.Combine(_root, "stdin.log");
        await WorkerAsync("delta", new()
        {
            ClaudeExecutable = Script("claude", $$$"""
                cat > {{{log}}}
                echo '{"type":"result","subtype":"success"}'
                """)
        });
        var file = Path.Combine(_root, "notes.txt");
        await File.WriteAllTextAsync(file, "attached words", Ct);
        var request = Request("thread") with
        {
            Credential = new("workspace-secret"),
            Messages = [new(NoeChatRole.User, [new NoeContentPart.Text("see"), new NoeContentPart.File(file, "text/plain", "notes.txt")])],
        };
        await EventsAsync(Client(), request, Ct);
        Assert.Contains("<file name=\"notes.txt\">\nattached words\n</file>", await File.ReadAllTextAsync(log, Ct));
    }

    [Fact]
    public async Task ImagesReachTheCliOnTheServer()
    {
        var log = Path.Combine(_root, "stdin.log");
        await WorkerAsync("delta", new()
        {
            ClaudeExecutable = Script("claude", $$$"""
                cat > {{{log}}}
                echo '{"type":"result","subtype":"success"}'
                """)
        });
        var image = Path.Combine(_root, "shot.png");
        byte[] pixels = [0x89, 0x50, 0x4E, 0x47, 1, 2, 3];
        await File.WriteAllBytesAsync(image, pixels, Ct);
        await EventsAsync(Client(), Request("thread") with
        {
            Credential = new("workspace-secret"),
            Messages = [new(NoeChatRole.User, [new NoeContentPart.Text("see"), new NoeContentPart.File(image, "image/png", "shot.png")])],
        }, Ct);
        var sent = await File.ReadAllTextAsync(log, Ct);
        Assert.Contains(Convert.ToBase64String(pixels), sent);
        Assert.Contains("image/png", sent);
    }

    // ---- Project files ----

    [Fact]
    public async Task FileToolsRunOnServersAndUnfinishedEditsFollowTheThread()
    {
        var repo = await RepoAsync(("src/a.txt", "one\ntwo\n"), ("src/deep/b.txt", "needle\n"), (".gitignore", "secret.env\nout/\n"));
        await File.WriteAllTextAsync(Path.Combine(repo, "secret.env"), "PASSWORD", Ct);
        await File.WriteAllTextAsync(Path.Combine(repo, "draft.md"), "untracked", Ct);
        File.CreateSymbolicLink(Path.Combine(repo, "link"), _root);
        var gamma = await WorkerAsync("gamma");
        var tools = new NoeAgentTools(UnconfiguredSecretRedactor.Instance, null, new ServerFileTools(_pool));
        var fences = 0;
        var authority = new NoeToolAuthority(repo, true, _ => { fences++; return Task.CompletedTask; }, []) { Workspace = Team, Thread = new("thread") };
        async Task<NoeToolResult> Run(string name, object arguments) => await tools.ExecuteAsync(authority, name, JsonSerializer.Serialize(arguments), Ct);

        Assert.Equal("1\tone\n2\ttwo\n", (await Run("read_file", new { path = Path.Combine(repo, "src/a.txt") })).Content);
        Assert.Contains("src/deep/b.txt:1: needle", (await Run("search", new { pattern = "needle" })).Content);
        var listing = (await Run("list_files", new { })).Content;
        Assert.Contains("draft.md", listing);
        Assert.DoesNotContain("secret.env", listing);
        Assert.DoesNotContain("link", listing);
        Assert.True((await Run("read_file", new { path = "secret.env" })).IsError);
        Assert.DoesNotContain(Directory.EnumerateFiles(gamma, "*", SearchOption.AllDirectories), f => File.ReadAllText(f).Contains("PASSWORD", StringComparison.Ordinal));

        Assert.False((await Run("edit_file", new { path = "src/a.txt", old_text = "two", new_text = "three" })).IsError);
        Assert.False((await Run("write_file", new { path = "out/new.txt", content = "made here" })).IsError);
        Assert.True(fences >= 2);
        Assert.Equal("one\nthree\n", await File.ReadAllTextAsync(Path.Combine(repo, "src/a.txt"), Ct));
        Assert.Equal("made here", await File.ReadAllTextAsync(Path.Combine(repo, "out/new.txt"), Ct));

        // The first server goes away. The next step sees the uncommitted edit on another machine.
        await _workers["gamma"].CancelAsync();
        await UntilAsync(() => _pool.Servers().Count == 0);
        await WorkerAsync("delta");
        Assert.Equal("1\tone\n2\tthree\n", (await Run("read_file", new { path = "src/a.txt" })).Content);
        Assert.Equal("1\tmade here\n", (await Run("read_file", new { path = "out/new.txt" })).Content);
        File.Delete(Path.Combine(repo, "src/deep/b.txt"));
        Assert.Equal("No matches.", (await Run("search", new { pattern = "needle" })).Content);
    }

    [Fact]
    public async Task FilesAreDeletedAndSeveralEditsApplyAtOnce()
    {
        var repo = await RepoAsync(("a.txt", "one\ntwo\n"), ("gone/b.txt", "b"), ("keep.txt", "keep"));
        var large = Path.Combine(repo, "large.bin");
        await using (var file = File.Create(large)) file.SetLength(ServerProtocol.MaxSyncedFileBytes + 1);
        await WorkerAsync("gamma");
        var tools = new NoeAgentTools(UnconfiguredSecretRedactor.Instance, null, new ServerFileTools(_pool));
        var authority = new NoeToolAuthority(repo, true, _ => Task.CompletedTask, []) { Workspace = Team, Thread = new("thread") };
        async Task<NoeToolResult> Run(string name, object arguments) => await tools.ExecuteAsync(authority, name, JsonSerializer.Serialize(arguments), Ct);

        var edited = await Run("edit_file", new
        {
            path = "a.txt", edits = new[] { new { old_text = "one", new_text = "1" }, new { old_text = "two", new_text = "2" } }
        });
        Assert.False(edited.IsError, edited.Content);
        Assert.Equal("1\n2\n", await File.ReadAllTextAsync(Path.Combine(repo, "a.txt"), Ct));

        Assert.All(new[] { await Run("delete_file", new { path = "gone/b.txt" }), await Run("delete_file", new { path = "large.bin" }) },
            r => Assert.False(r.IsError, r.Content));
        Assert.False(File.Exists(Path.Combine(repo, "gone/b.txt")));
        Assert.False(File.Exists(large));
        Assert.True((await Run("delete_file", new { path = "gone/b.txt" })).IsError);
        Assert.True((await Run("read_file", new { path = "gone/b.txt" })).IsError);
        Assert.Equal("1\tkeep\n", (await Run("read_file", new { path = "keep.txt" })).Content);
    }

    [Fact]
    public async Task FilesGitStoresDifferentlyCanBeEdited()
    {
        var repo = await RepoAsync((".gitattributes", "*.cmd eol=crlf\n"), ("run.cmd", "one\r\ntwo\r\n"));
        await WorkerAsync("gamma");
        var result = await new NoeAgentTools(UnconfiguredSecretRedactor.Instance, null, new ServerFileTools(_pool)).ExecuteAsync(
            new(repo, true, _ => Task.CompletedTask, []) { Workspace = Team }, "edit_file",
            JsonSerializer.Serialize(new { path = "run.cmd", old_text = "two", new_text = "three" }), Ct);
        Assert.False(result.IsError, result.Content);
        Assert.Equal("one\r\nthree\r\n", await File.ReadAllTextAsync(Path.Combine(repo, "run.cmd"), Ct));
    }

    [Fact]
    public async Task AFileChangedAfterTheSnapshotIsNotSentUnderItsOldId()
    {
        var repo = await RepoAsync(("a.txt", "old"));
        var snapshot = await ProjectSnapshot.CaptureAsync(repo, Ct);
        await File.WriteAllTextAsync(Path.Combine(repo, "a.txt"), "newer", Ct);
        Assert.Null(await snapshot.ReadAsync(ServerProtocol.Hash("old"u8), Ct));
        Assert.True(snapshot.Outdated);
        Assert.NotEqual(snapshot.Id, (await ProjectSnapshot.CaptureAsync(repo, Ct)).Id);
    }

    [Fact]
    public async Task AnEditMadeOnAnOldCopyIsDoneAgain()
    {
        var repo = await RepoAsync(("a.txt", "one\ntwo\n"));
        var path = Path.Combine(repo, "a.txt");
        await WorkerAsync("gamma");
        var checks = 0;
        // The second check runs after the server made its change and before it is stored.
        var authority = new NoeToolAuthority(repo, true, async ct =>
        {
            if (++checks == 2) await File.WriteAllTextAsync(path, "zero\none\ntwo\n", ct);
        }, []) { Workspace = Team, Thread = new("thread") };
        var result = await new NoeAgentTools(UnconfiguredSecretRedactor.Instance, null, new ServerFileTools(_pool)).ExecuteAsync(authority,
            "edit_file", JsonSerializer.Serialize(new { path = "a.txt", old_text = "two", new_text = "three" }), Ct);
        Assert.False(result.IsError, result.Content);
        Assert.Equal("zero\none\nthree\n", await File.ReadAllTextAsync(path, Ct));
    }

    [Theory]
    [InlineData("../outside.txt", "inside the working directory")]
    [InlineData(".github/workflows/ci.yml", "protected path")]
    [InlineData(".git/config", "inside .git")]
    [InlineData("link/x.txt", "Symbolic links")]
    public async Task ServersCannotWriteOutsideTheRules(string path, string refusal)
    {
        var repo = await RepoAsync(("a.txt", "a"));
        Directory.CreateSymbolicLink(Path.Combine(repo, "link"), _root);
        await WorkerAsync("gamma");
        var tools = new NoeAgentTools(UnconfiguredSecretRedactor.Instance, null, new ServerFileTools(_pool));
        var result = await tools.ExecuteAsync(new(repo, true, _ => Task.CompletedTask, []) { Workspace = Team }, "write_file",
            JsonSerializer.Serialize(new { path, content = "x" }), Ct);
        Assert.True(result.IsError);
        Assert.Contains(refusal, result.Content);
        Assert.False(File.Exists(Path.Combine(_root, "x.txt")));
    }

    [Fact]
    public async Task ParallelEditsToOneFileAreAllKept()
    {
        var repo = await RepoAsync(("list.txt", string.Concat(Enumerable.Range(0, 12).Select(i => $"item{i:00}\n"))));
        await WorkerAsync("gamma");
        await WorkerAsync("delta");
        var tools = new NoeAgentTools(UnconfiguredSecretRedactor.Instance, null, new ServerFileTools(_pool));
        for (var i = 0; i < 12; i += 2)
        {
            var results = await Task.WhenAll(new[] { i, i + 1 }.Select(n => tools.ExecuteAsync(
                new(repo, true, _ => Task.CompletedTask, []) { Workspace = Team, Thread = new("t" + n) }, "edit_file",
                JsonSerializer.Serialize(new { path = "list.txt", old_text = $"item{n:00}", new_text = $"done{n:00}" }), Ct)));
            Assert.All(results, r => Assert.False(r.IsError, r.Content));
        }
        Assert.Equal(string.Concat(Enumerable.Range(0, 12).Select(i => $"done{i:00}\n")), await File.ReadAllTextAsync(Path.Combine(repo, "list.txt"), Ct));
    }

    [Fact]
    public void MacMemoryCountsReclaimablePages() => Assert.Equal(16384L * (100 + 200 + 30 + 4) / 1024 / 1024, WorkerMachine.MacAvailableMb("""
        Mach Virtual Memory Statistics: (page size of 16384 bytes)
        Pages free:                                  100.
        Pages active:                               9999.
        Pages inactive:                              200.
        Pages speculative:                            30.
        Pages purgeable:                               4.
        """));

    // ---- Helpers ----

    private readonly Dictionary<string, CancellationTokenSource> _workers = [];

    private async Task<string> WorkerAsync(string name, NativeCliOptions? options = null)
    {
        var state = Path.Combine(_root, "worker-" + name);
        var none = Path.Combine(_root, "none");
        var runtime = new WorkerRuntime(state, options ?? new() { ClaudeExecutable = none, CodexExecutable = none, OpenCodeExecutable = none },
            statsInterval: TimeSpan.FromMilliseconds(100));
        var (mine, theirs) = Sockets();
        var stop = _workers[name] = CancellationTokenSource.CreateLinkedTokenSource(_stop.Token);
        _connections.Add(runtime.ServeAsync(theirs, stop.Token));
        _connections.Add(_pool.RunAsync(new(Team, name, name), mine, _stop.Token));
        await UntilAsync(() => _pool.Servers().Any(s => s.Identity.Name == name && s.Stats is not null));
        return state;
    }

    private async Task<ScriptedServer> ServerAsync(string name, int cores, long freeMb, WorkspaceId? workspace = null, NativeCliKind[]? clis = null)
    {
        var (mine, theirs) = Sockets();
        var server = new ScriptedServer(name, theirs, cores);
        _connections.Add(_pool.RunAsync(new(workspace ?? Team, name, name), mine, _stop.Token));
        await server.Link.SendAsync(ServerProtocol.Hello, 0, new WorkerHello(ServerProtocol.Version, "test", "linux", "x64", cores,
            clis ?? [NativeCliKind.ClaudeCode, NativeCliKind.Codex]));
        await server.ReportAsync(freeMb);
        _connections.Add(server.RunAsync(_stop.Token));
        await UntilAsync(() => _pool.Servers().Any(s => s.Identity.Name == name && s.Stats is not null));
        return server;
    }

    private sealed class ScriptedServer(string name, WebSocket socket, int cores)
    {
        private readonly ConcurrentDictionary<long, string> _open = new();
        private volatile bool _answer;
        public string Name => name;
        public ServerLink Link { get; } = new(socket);
        public ConcurrentQueue<string> Seen { get; } = new();
        public int Running => _open.Count;
        public int Cancelled;

        public Task ReportAsync(long freeMb) => Link.SendAsync(ServerProtocol.Stats, 0, new WorkerStats(0, 0, 8_000, freeMb, 1, 100, cores));

        public async Task RunAsync(CancellationToken ct)
        {
            await foreach (var frame in Link.ReadAsync(ct))
            {
                if (frame.Type == ServerProtocol.Cancel && _open.TryRemove(frame.Call, out _)) Interlocked.Increment(ref Cancelled);
                if (frame.Type != ServerProtocol.Model) continue;
                var thread = frame.Read<ModelCall>().CacheKey!;
                Seen.Enqueue(thread);
                _open[frame.Call] = thread;
                if (_answer) await AnswerAsync(frame.Call);
            }
        }

        public void AnswerAll()
        {
            _answer = true;
            foreach (var call in _open.Keys) _ = AnswerAsync(call);
        }

        private async Task AnswerAsync(long call)
        {
            if (!_open.TryRemove(call, out _)) return;
            await Link.SendAsync(ServerProtocol.Event, call, new EventBox(new NoeModelEvent.TextDelta("answer")));
            await Link.SendAsync(ServerProtocol.Done, call);
        }

        public Task SayAsync(string thread, string text) => Link.SendAsync(ServerProtocol.Event, _open.Single(c => c.Value == thread).Key,
            new EventBox(new NoeModelEvent.TextDelta(text)));

        public void Disconnect() => Link.Close();
    }

    private static (WebSocket, WebSocket) Sockets()
    {
        Pipe up = new(new(pauseWriterThreshold: 0)), down = new(new(pauseWriterThreshold: 0));
        return (WebSocket.CreateFromStream(new Duplex(up.Reader.AsStream(), down.Writer.AsStream()), new() { IsServer = true }),
            WebSocket.CreateFromStream(new Duplex(down.Reader.AsStream(), up.Writer.AsStream()), new() { IsServer = false }));
    }

    private sealed class Duplex(Stream input, Stream output) : Stream
    {
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() => output.Flush();
        public override Task FlushAsync(CancellationToken cancellationToken) => output.FlushAsync(cancellationToken);
        public override int Read(byte[] buffer, int offset, int count) => input.Read(buffer, offset, count);
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) => input.ReadAsync(buffer, cancellationToken);
        public override void Write(byte[] buffer, int offset, int count) => output.Write(buffer, offset, count);
        public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default) => output.WriteAsync(buffer, cancellationToken);
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        protected override void Dispose(bool disposing) { input.Dispose(); output.Dispose(); }
    }

    private NativeCliAccountHomes Homes() => new(w => Path.Combine(_root, "brain", w.Value));

    private static string WriteLogin(NativeCliAccountHomes homes, NativeCliKind cli, string json)
    {
        var path = Path.Combine(homes.EnsureHome(Team, cli), NativeCliAccountHomes.LoginFileName(cli));
        var temporary = path + Guid.NewGuid().ToString("N");
        File.WriteAllText(temporary, json);
        File.Move(temporary, path, true);
        return path;
    }

    private ServerModelClient Client() => new(_pool, new(Homes()));

    private static NoeModelRequest Request(string thread, TeamSubscriptionKind kind = TeamSubscriptionKind.ClaudeCodeCli,
        string type = "claude-code", string model = "test-model", WorkspaceId? workspace = null) =>
        new(new("key", type, kind, null, model, workspace ?? Team), NoeModelCredential.None, "system",
            [NoeChatMessage.UserText("hello")], [], CacheKey: thread) { Thread = new(thread) };

    private Task<string> AskAsync(string thread) =>
        ReadAsync(Client(), Request(thread) with { Credential = new("workspace-secret") });

    private static async Task<string> ReadAsync(INoeModelClient client, NoeModelRequest request, CancellationToken ct = default) =>
        string.Concat((await EventsAsync(client, request, ct == default ? Ct : ct)).OfType<NoeModelEvent.TextDelta>().Select(t => t.Text));

    private static async Task<List<NoeModelEvent>> EventsAsync(INoeModelClient client, NoeModelRequest request, CancellationToken ct)
    {
        var events = new List<NoeModelEvent>();
        await foreach (var item in client.StreamAsync(request, ct)) events.Add(item);
        return events;
    }

    private string Script(string name, string body)
    {
        var path = Path.Combine(_root, $"{name}-{Guid.NewGuid():N}");
        File.WriteAllText(path, "#!/bin/sh\n" + body.ReplaceLineEndings("\n") + "\n");
        if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        return path;
    }

    private async Task<string> RepoAsync(params (string Path, string Content)[] files)
    {
        var repo = Directory.CreateDirectory(Path.Combine(_root, "repo")).FullName;
        foreach (var (path, content) in files)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(Path.Combine(repo, path))!);
            await File.WriteAllTextAsync(Path.Combine(repo, path), content, Ct);
        }
        foreach (var arguments in new string[][] { ["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "start"] })
        {
            using var git = Process.Start(new ProcessStartInfo("git", arguments) { WorkingDirectory = repo })!;
            await git.WaitForExitAsync(Ct);
            Assert.Equal(0, git.ExitCode);
        }
        return repo;
    }

    private static async Task UntilAsync(Func<bool> condition)
    {
        var deadline = Stopwatch.StartNew();
        while (!condition())
        {
            Assert.True(deadline.Elapsed < TimeSpan.FromSeconds(20), "Timed out waiting for a condition.");
            await Task.Delay(10, Ct);
        }
    }

    public async ValueTask DisposeAsync()
    {
        await _stop.CancelAsync();
        await Task.WhenAll(_connections).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        foreach (var stop in _workers.Values) stop.Dispose();
        _stop.Dispose();
        Directory.Delete(_root, recursive: true);
    }
}
