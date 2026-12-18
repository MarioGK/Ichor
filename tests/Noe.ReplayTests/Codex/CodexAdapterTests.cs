using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Threading.Channels;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Providers.Codex;
using Noe.Providers.Codex.Protocol;
using Noe.Providers.Codex.Transport;
using Noe.ReplayTests.Fixtures;

namespace Noe.ReplayTests.Codex;

public sealed class CodexAdapterTests
{
    private static readonly ProviderInstanceId DefaultInstanceId = new("codex-test-instance");
    private static readonly ModelProfileRef DefaultProfile = new("gpt-6.3-astra", 1);
    private const string TestWorkspace = "/tmp/noe-codex-replay-workspace";

    [Fact]
    public async Task Replay_AppServerThreadStartAndTurnSteer_MatchesAllWireFrames()
    {
        var fixture = FixtureLoader.LoadByRelativePath("Codex/app_server_thread_start_and_turn_steer.jsonl");
        var transport = new FixtureScriptCodexTransport(fixture, TestWorkspace);
        var factory = new SingleTransportFactory(transport);
        var versionRunner = new FakeVersionRunner("codex-cli 0.163.5\n");

        var options = new CodexProviderOptions
        {
            InstanceId = DefaultInstanceId,
            DefaultModel = "gpt-6.3-astra",
            OptOutNotificationMethods = ["turn/diff/updated"],
            EnableAsyncCompaction = false,
            EnableUpdatePlanTool = true,
            McpOptionalStartupGraceMs = 10000,
            EnableConcurrentReasoningSummaries = true,
            TurnSummaryMode = "auto",
            ApprovalPolicy = "never",
            SandboxPolicyType = "dangerFullAccess",
        };

        await using var adapter = new CodexProviderAdapter(options, factory, versionRunner);

        var probe = await adapter.ProbeAsync(CancellationToken.None);
        Assert.Equal(ProbeStatus.Ready, probe.Status);
        Assert.Equal(ProviderKind.Codex, adapter.Generation.Kind);
        Assert.Equal(HarnessParity.Codex, adapter.Generation.Parity);
        Assert.Equal("0.163.5", adapter.Generation.Version);
        Assert.Null(adapter.PreparedCompaction);

        var threadId = new ThreadId("thread-codex-steer-01");
        var ownerEpoch = new OwnerEpoch(3);
        var session = await adapter.OpenSessionAsync(CreateOpenRequest(threadId, ownerEpoch, TestWorkspace), CancellationToken.None);
        Assert.Equal("01a0d5ed-65ea-7d42-b8e9-d06f045cfa86", session.NativeSessionId.Value);

        var runId = new RunId("run-codex-steer-1");
        var turnRequest = new TurnRequest(
            RunId: runId,
            ClientCommandId: new CommandId("cmd-codex-turn-1"),
            Prompt: "Respond with exactly: steering fixture initial response",
            Attachments: [],
            Delivery: DeliveryMode.Steer,
            Profile: DefaultProfile,
            Budget: TurnBudget.Unbounded,
            Foreground: true);

        var steerSent = false;
        var events = new List<ProviderEvent>();
        await foreach (var ev in adapter.RunTurnAsync(session, turnRequest, CancellationToken.None))
        {
            events.Add(ev);
            if (!steerSent && ev is ProviderEvent.TextDelta { MessageId: "msg_codex_01" })
            {
                steerSent = true;
                await adapter.SteerAsync(
                    session,
                    new SteerRequest(
                        ClientCommandId: new CommandId("message:thread:replay-codex-steer:ordinal:2"),
                        Message: "Actually, respond with exactly: steering fixture observed",
                        Delivery: DeliveryMode.Steer,
                        Attachments: []),
                    CancellationToken.None);
            }
        }

        Assert.True(steerSent);
        transport.AssertTranscriptCompleted();
        AssertMonotonicAndFenced(events, DefaultInstanceId, threadId, ownerEpoch, runId);

        Assert.Contains(events, e => e is ProviderEvent.TextDelta { MessageId: "msg_codex_01", Text: "steering fixture " });
        Assert.Contains(events, e => e is ProviderEvent.TextDelta { MessageId: "msg_codex_02", Text: "steering fixture observed" });
        var completed = Assert.IsType<ProviderEvent.TurnCompleted>(events[^1]);
        Assert.Equal(TurnStopReason.EndTurn, completed.StopReason);
    }

    [Fact]
    public async Task Replay_AsyncCompactionBooleanLegacy_UsesBooleanConfigAndResumes()
    {
        var fixture = FixtureLoader.LoadByRelativePath("Codex/async_compaction_boolean_legacy.jsonl");
        var transport = new FixtureScriptCodexTransport(fixture, TestWorkspace);
        var factory = new SingleTransportFactory(transport);
        var versionRunner = new FakeVersionRunner("codex-cli 0.162.0\n");

        var options = new CodexProviderOptions
        {
            InstanceId = DefaultInstanceId,
            DefaultModel = "gpt-6.3-astra",
            EnableAsyncCompaction = true,
            SuppressUnstableFeaturesWarning = true,
        };

        await using var adapter = new CodexProviderAdapter(options, factory, versionRunner);
        var compactionObservedTcs = new TaskCompletionSource<CodexNativeCompactionEvent>(TaskCreationOptions.RunContinuationsAsynchronously);
        adapter.CompactionObserver.CompactionObserved += ev => compactionObservedTcs.TrySetResult(ev);

        var probe = await adapter.ProbeAsync(CancellationToken.None);
        Assert.Equal(ProbeStatus.Ready, probe.Status);
        Assert.Equal(CodexAsyncCompactionSchema.BooleanLegacy, adapter.VersionInfo.AsyncCompactionSchema);
        Assert.True(probe.Capabilities.HasFlag(ProviderCapabilities.NativeAsyncCompaction));

        var threadId = new ThreadId("thread-codex-bool-01");
        var ownerEpoch = new OwnerEpoch(1);
        var session = await adapter.OpenSessionAsync(CreateOpenRequest(threadId, ownerEpoch, TestWorkspace), CancellationToken.None);
        Assert.Equal("01a0d5ed-0162-7000-a001-000000000001", session.NativeSessionId.Value);

        var resumed = await adapter.ResumeThreadAsync(session, CancellationToken.None);
        Assert.Equal("01a0d5ed-0162-7000-a001-000000000001", resumed.NativeSessionId.Value);

        var observed = await compactionObservedTcs.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(threadId, observed.ThreadId);
        Assert.Equal(ownerEpoch, observed.OwnerEpoch);
        Assert.Equal("cmp_bool_01", observed.CompactionItemId);
        Assert.Equal("completed", observed.Status);

        transport.AssertTranscriptCompleted();
    }

    [Fact]
    public async Task Replay_AsyncCompactionTableThreshold_UsesTableThresholdConfigAndEmitsCompactionEvent()
    {
        var fixture = FixtureLoader.LoadByRelativePath("Codex/async_compaction_table_threshold.jsonl");
        var transport = new FixtureScriptCodexTransport(fixture, TestWorkspace);
        var factory = new SingleTransportFactory(transport);
        var versionRunner = new FakeVersionRunner("codex-cli 0.163.5\n");

        var options = new CodexProviderOptions
        {
            InstanceId = DefaultInstanceId,
            DefaultModel = "gpt-6.3-astra",
            EnableAsyncCompaction = true,
            AsyncCompactionThresholdPercent = 85,
            SuppressUnstableFeaturesWarning = true,
            ApprovalPolicy = "never",
            SandboxPolicyType = "dangerFullAccess",
        };

        await using var adapter = new CodexProviderAdapter(options, factory, versionRunner);

        var probe = await adapter.ProbeAsync(CancellationToken.None);
        Assert.Equal(ProbeStatus.Ready, probe.Status);
        Assert.Equal(CodexAsyncCompactionSchema.TableThreshold, adapter.VersionInfo.AsyncCompactionSchema);
        Assert.True(probe.Capabilities.HasFlag(ProviderCapabilities.NativeAsyncCompaction));

        var threadId = new ThreadId("thread-codex-tbl-01");
        var ownerEpoch = new OwnerEpoch(5);
        var session = await adapter.OpenSessionAsync(CreateOpenRequest(threadId, ownerEpoch, TestWorkspace), CancellationToken.None);

        var runId = new RunId("run-codex-tbl-1");
        var turn = new TurnRequest(
            RunId: runId,
            ClientCommandId: new CommandId("cmd-codex-tbl-1"),
            Prompt: "Continue work after background compaction threshold config.",
            Attachments: [],
            Delivery: DeliveryMode.Steer,
            Profile: DefaultProfile,
            Budget: TurnBudget.Unbounded,
            Foreground: true);

        var events = new List<ProviderEvent>();
        await foreach (var ev in adapter.RunTurnAsync(session, turn, CancellationToken.None))
        {
            events.Add(ev);
        }

        transport.AssertTranscriptCompleted();
        AssertMonotonicAndFenced(events, DefaultInstanceId, threadId, ownerEpoch, runId);

        Assert.Contains(events, e => e is ProviderEvent.CompactionTriggered { Mode: CompactionMode.Native });
        Assert.Contains(events, e => e is ProviderEvent.TextDelta { MessageId: "msg_codex_tbl_01", Text: "Table async_compaction threshold 85% applied cleanly." });
        var completed = Assert.IsType<ProviderEvent.TurnCompleted>(events[^1]);
        Assert.Equal(TurnStopReason.EndTurn, completed.StopReason);
    }

    [Theory]
    [InlineData("")]
    [InlineData("not a version")]
    [InlineData("codex-cli unknown")]
    public async Task VersionProbe_UnknownOrMalformedVersion_FailsClosedAndDisablesAsyncCompaction(string versionOutput)
    {
        var runner = new FakeVersionRunner(versionOutput);
        var options = new CodexProviderOptions
        {
            InstanceId = DefaultInstanceId,
            EnableAsyncCompaction = true,
        };

        await using var adapter = new CodexProviderAdapter(options, new SingleTransportFactory(new FakeInteractiveTransport()), runner);
        var probe = await adapter.ProbeAsync(CancellationToken.None);

        Assert.Equal(ProbeStatus.UnsupportedVersion, probe.Status);
        Assert.False(probe.Capabilities.HasFlag(ProviderCapabilities.NativeAsyncCompaction));
        Assert.Equal(CodexAsyncCompactionSchema.Unsupported, adapter.VersionInfo.AsyncCompactionSchema);

        var entries = CodexCompactionConfigBuilder.BuildThreadConfigEntries(adapter.VersionInfo, null, options);
        Assert.Empty(entries);
        Assert.Equal(string.Empty, CodexCompactionConfigBuilder.BuildTomlFragment(adapter.VersionInfo, null));
    }

    [Fact]
    public void CompactionConfigBuilder_DistinguishesLegacyPrereleaseAndTokenLimit()
    {
        var pre0162 = CodexVersionProbe.ParseVersion("codex-cli 0.161.9");
        Assert.Equal(CodexAsyncCompactionSchema.Unsupported, pre0162.AsyncCompactionSchema);
        Assert.Equal(string.Empty, CodexCompactionConfigBuilder.BuildTomlFragment(pre0162, null));

        var v0162 = CodexVersionProbe.ParseVersion("codex-cli 0.162.0");
        Assert.Equal(CodexAsyncCompactionSchema.BooleanLegacy, v0162.AsyncCompactionSchema);
        var legacyToml = CodexCompactionConfigBuilder.BuildTomlFragment(v0162, null);
        Assert.Contains("async_compaction = true", legacyToml, StringComparison.Ordinal);

        var pre0163 = CodexVersionProbe.ParseVersion("codex-cli 0.163.5-alpha.1");
        Assert.Equal(CodexAsyncCompactionSchema.BooleanLegacy, pre0163.AsyncCompactionSchema);

        var v01635 = CodexVersionProbe.ParseVersion("codex-cli 0.163.5");
        Assert.Equal(CodexAsyncCompactionSchema.TableThreshold, v01635.AsyncCompactionSchema);
        var tableToml = CodexCompactionConfigBuilder.BuildTomlFragment(v01635, null, thresholdPercent: 80);
        Assert.Contains("[features.async_compaction]", tableToml, StringComparison.Ordinal);
        Assert.Contains("model_async_compact_threshold_percent = 80", tableToml, StringComparison.Ordinal);

        // Explicit model_auto_compact_token_limit falls back to boolean schema safely.
        Assert.Equal(
            CodexAsyncCompactionSchema.BooleanLegacy,
            CodexCompactionConfigBuilder.ResolveSchema(v01635, modelAutoCompactTokenLimit: 180000));

        Assert.Throws<ArgumentOutOfRangeException>(() => CodexCompactionConfigBuilder.ValidateThresholdPercent(0));
        Assert.Throws<ArgumentOutOfRangeException>(() => CodexCompactionConfigBuilder.ValidateThresholdPercent(101));
    }

    [Fact]
    public async Task VersionProbe_UnreachableAndUnauthenticated_FailClosed()
    {
        var options = new CodexProviderOptions { InstanceId = DefaultInstanceId };

        var unreachable = await CodexVersionProbe.ProbeAsync(
            options,
            new FakeVersionRunner(succeeded: false, exitCode: 127, stdout: "", stderr: "command not found"),
            TestWorkspace,
            hostEnvironment: new Dictionary<string, string>(),
            TimeProvider.System,
            CancellationToken.None);
        Assert.Equal(ProbeStatus.Unreachable, unreachable.Result.Status);
        Assert.Equal(ProviderCapabilities.None, unreachable.Result.Capabilities);

        var unauth = await CodexVersionProbe.ProbeAsync(
            options,
            new FakeVersionRunner(succeeded: false, exitCode: 1, stdout: "", stderr: "Unauthorized: invalid API key"),
            TestWorkspace,
            hostEnvironment: new Dictionary<string, string>(),
            TimeProvider.System,
            CancellationToken.None);
        Assert.Equal(ProbeStatus.Unauthenticated, unauth.Result.Status);
        Assert.Equal(ProviderCapabilities.None, unauth.Result.Capabilities);
    }

    [Fact]
    public void EnvironmentBuilder_IsolatesCodexHomeAndStripsAmbientSecrets()
    {
        var ambient = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["PATH"] = "/usr/bin:/bin",
            ["OPENAI_API_KEY"] = "sk-secret-openai",
            ["CODEX_API_KEY"] = "sk-secret-codex",
            ["ANTHROPIC_API_KEY"] = "sk-ant-secret",
            ["GH_TOKEN"] = "ghp_secret",
            ["AWS_SECRET_ACCESS_KEY"] = "aws_secret",
            ["CUSTOM_ALLOWED_VAR"] = "safe-value",
        };

        var envWs1 = CodexEnvironmentBuilder.BuildIsolatedEnvironment(
            DefaultInstanceId,
            codexHomeRoot: "/tmp/codex-homes",
            workspacePath: "/tmp/workspace-a",
            hostEnvironment: ambient);

        Assert.Equal("/usr/bin:/bin", envWs1["PATH"]);
        Assert.False(envWs1.ContainsKey("OPENAI_API_KEY"));
        Assert.False(envWs1.ContainsKey("CODEX_API_KEY"));
        Assert.False(envWs1.ContainsKey("ANTHROPIC_API_KEY"));
        Assert.False(envWs1.ContainsKey("GH_TOKEN"));
        Assert.False(envWs1.ContainsKey("AWS_SECRET_ACCESS_KEY"));
        Assert.False(envWs1.ContainsKey("CUSTOM_ALLOWED_VAR"));
        Assert.StartsWith("/tmp/codex-homes/codex-test-instance/workspaces/", envWs1["CODEX_HOME"], StringComparison.Ordinal);

        var envWs2 = CodexEnvironmentBuilder.BuildIsolatedEnvironment(
            DefaultInstanceId,
            codexHomeRoot: "/tmp/codex-homes",
            workspacePath: "/tmp/workspace-b",
            hostEnvironment: ambient);
        Assert.NotEqual(envWs1["CODEX_HOME"], envWs2["CODEX_HOME"]);

        var envSandbox = CodexEnvironmentBuilder.BuildIsolatedEnvironment(
            DefaultInstanceId,
            codexHomeRoot: "/tmp/codex-homes",
            workspacePath: "/tmp/workspace-a",
            sandboxId: new SandboxId("sbx-42"),
            allowedAmbientKeys: ["CUSTOM_ALLOWED_VAR"],
            hostEnvironment: ambient);
        Assert.Equal("/tmp/codex-homes/codex-test-instance/sandboxes/sbx-42", envSandbox["CODEX_HOME"]);
        Assert.Equal("safe-value", envSandbox["CUSTOM_ALLOWED_VAR"]);
        Assert.False(envSandbox.ContainsKey("OPENAI_API_KEY"));

        // Process StartInfo clears ambient env and uses ArgumentList without shell.
        var spec = new CodexAppServerLaunchSpec(
            CodexProcessRole.LiveSession,
            "codex",
            ["app-server"],
            TestWorkspace,
            envSandbox,
            TimeSpan.FromSeconds(2));
        var startInfo = ProcessCodexAppServerTransport.BuildStartInfo(spec);
        Assert.False(startInfo.UseShellExecute);
        Assert.Equal(["app-server"], startInfo.ArgumentList);
        Assert.Equal(envSandbox["CODEX_HOME"], startInfo.Environment["CODEX_HOME"]);
        Assert.False(startInfo.Environment.ContainsKey("OPENAI_API_KEY"));

        Assert.Throws<ArgumentException>(() => CodexArgumentGuard.RequireSafeBinary("-malicious"));
        Assert.Throws<ArgumentException>(() => CodexArgumentGuard.RequireSafePath("-flag-dir", "cwd"));
    }

    [Fact]
    public void OptionsToString_RedactsSecretsAndSensitiveArguments()
    {
        var options = new CodexProviderOptions
        {
            InstanceId = DefaultInstanceId,
            EnvironmentOverrides = new Dictionary<string, string>(StringComparer.Ordinal)
            {
                ["OPENAI_API_KEY"] = "sk-live-super-secret",
                ["CUSTOM_TOKEN"] = "tok-super-secret",
            },
            AdditionalArguments = ["--api-key=sk-arg-secret", "--safe-flag"],
        };

        var text = options.ToString();
        Assert.DoesNotContain("sk-live-super-secret", text, StringComparison.Ordinal);
        Assert.DoesNotContain("tok-super-secret", text, StringComparison.Ordinal);
        Assert.DoesNotContain("sk-arg-secret", text, StringComparison.Ordinal);
        Assert.Contains("OPENAI_API_KEY = <redacted>", text, StringComparison.Ordinal);
        Assert.Contains("--safe-flag", text, StringComparison.Ordinal);
    }

    [Fact]
    public async Task JsonRpcConnection_HandlesMalformedLinesAndDuplicateAndOutOfOrderResponseIds()
    {
        var transport = new FakeInteractiveTransport();
        var diagnostics = new List<CodexRpcDiagnostic>();
        await using var connection = new CodexJsonRpcConnection(
            transport,
            TimeSpan.FromSeconds(5),
            TimeProvider.System,
            onDiagnostic: diagnostics.Add);

        var id1 = connection.NextRequestId();
        var id2 = connection.NextRequestId();
        var req1 = connection.SendRequestAsync(id1, CodexJsonRpcProtocol.BuildConfigRead(id1, TestWorkspace), CancellationToken.None);
        var req2 = connection.SendRequestAsync(id2, CodexJsonRpcProtocol.BuildConfigRead(id2, TestWorkspace), CancellationToken.None);

        await transport.WaitForOutboundCountAsync(2);

        // Emit malformed/truncated line, out-of-order response for id2, duplicate response for id2, unknown id99, then id1.
        transport.EmitInbound("{truncated json");
        transport.EmitInbound("""{"jsonrpc":"2.0","id":2,"result":{"order":"second-arrived-first"}}""");
        transport.EmitInbound("""{"jsonrpc":"2.0","id":2,"result":{"order":"duplicate"}}""");
        transport.EmitInbound("""{"jsonrpc":"2.0","id":99,"result":{"order":"unknown"}}""");
        transport.EmitInbound("""{"jsonrpc":"2.0","id":1,"result":{"order":"first-arrived-last"}}""");

        var r1 = await req1;
        var r2 = await req2;
        Assert.Equal("first-arrived-last", r1.Result!.Value.GetProperty("order").GetString());
        Assert.Equal("second-arrived-first", r2.Result!.Value.GetProperty("order").GetString());

        Assert.Contains(diagnostics, d => d.Kind == CodexRpcDiagnosticKind.MalformedLine);
        Assert.Contains(diagnostics, d => d.Kind == CodexRpcDiagnosticKind.DuplicateResponseId);
        Assert.Contains(diagnostics, d => d.Kind == CodexRpcDiagnosticKind.UnexpectedResponseId);
    }

    [Fact]
    public async Task Adapter_HandlesUnexpectedExitCancellationUsageToolCallsAndServerRequests()
    {
        var transport = new FakeInteractiveTransport();
        var handler = new RecordingInteractionHandler();
        var options = new CodexProviderOptions
        {
            InstanceId = DefaultInstanceId,
            DefaultModel = "gpt-6.3-astra",
            EnableAsyncCompaction = false,
        };

        await using var adapter = new CodexProviderAdapter(
            options,
            new SingleTransportFactory(transport),
            new FakeVersionRunner("codex-cli 0.163.5\n"),
            handler);

        var sessionTask = adapter.OpenSessionAsync(CreateOpenRequest(new ThreadId("t-life"), new OwnerEpoch(1), TestWorkspace), CancellationToken.None);
        await transport.WaitForOutboundCountAsync(1); // initialize
        transport.EmitInbound("""{"jsonrpc":"2.0","id":1,"result":{"userAgent":"codex/0.163.5 (Linux; x86_64)"}}""");
        await transport.WaitForOutboundCountAsync(3); // initialized + config/read
        transport.EmitInbound("""{"jsonrpc":"2.0","id":2,"result":{"config":{"model_auto_compact_token_limit":null}}}""");
        await transport.WaitForOutboundCountAsync(4); // thread/start
        transport.EmitInbound("""{"jsonrpc":"2.0","id":3,"result":{"thread":{"id":"thr_life"}}}""");
        var session = await sessionTask;

        // Turn 1: server-initiated approval + user input + tool call + usage (with cachedInputTokens) + completion.
        var turn1Events = new List<ProviderEvent>();
        var turn1Task = Task.Run(async () =>
        {
            await foreach (var ev in adapter.RunTurnAsync(session, CreateTurnRequest("r1", "run tool"), CancellationToken.None))
            {
                turn1Events.Add(ev);
            }
        });

        await transport.WaitForOutboundCountAsync(5); // turn/start
        transport.EmitInbound("""{"jsonrpc":"2.0","id":4,"result":{"turn":{"id":"turn_1","status":"inProgress"}}}""");
        transport.EmitInbound("""{"jsonrpc":"2.0","id":50,"method":"item/commandExecution/requestApproval","params":{"threadId":"thr_life","turnId":"turn_1","itemId":"cmd_1","reason":"run ls"}}""");
        transport.EmitInbound("""{"jsonrpc":"2.0","id":51,"method":"item/tool/requestUserInput","params":{"threadId":"thr_life","turnId":"turn_1","itemId":"ask_1"}}""");
        await transport.WaitForOutboundCountAsync(7); // both server-request replies

        var approvalReply = transport.OutboundLines[5];
        var inputReply = transport.OutboundLines[6];
        Assert.Contains("\"decision\":\"accept\"", approvalReply, StringComparison.Ordinal);
        Assert.Contains("\"answers\":{\"choice\":\"yes\"}", inputReply, StringComparison.Ordinal);

        transport.EmitInbound("""{"jsonrpc":"2.0","method":"item/started","params":{"item":{"type":"commandExecution","id":"cmd_1","command":"ls -la"}}}""");
        transport.EmitInbound("""{"jsonrpc":"2.0","method":"item/completed","params":{"item":{"type":"commandExecution","id":"cmd_1","status":"completed","aggregatedOutput":"file.txt"}}}""");
        transport.EmitInbound("""{"jsonrpc":"2.0","method":"thread/tokenUsage/updated","params":{"tokenUsage":{"modelContextWindow":200000,"total":{"inputTokens":1200,"cachedInputTokens":800,"outputTokens":150,"reasoningOutputTokens":50,"costUsd":0.02}}}}""");
        transport.EmitInbound("""{"jsonrpc":"2.0","method":"turn/completed","params":{"turn":{"id":"turn_1","status":"completed","items":[]}}}""");
        await turn1Task;

        Assert.Contains(turn1Events, e => e is ProviderEvent.ToolCallStarted { ToolCallId: "cmd_1" });
        Assert.Contains(turn1Events, e => e is ProviderEvent.ToolCallCompleted { ToolCallId: "cmd_1", Outcome: ToolCallOutcome.Succeeded });
        var usage = Assert.IsType<ProviderEvent.UsageUpdated>(Assert.Single(turn1Events, e => e is ProviderEvent.UsageUpdated));
        Assert.Equal(400, usage.Usage.Input);
        Assert.Equal(800, usage.Usage.CacheRead);
        Assert.Equal(100, usage.Usage.Output);
        Assert.Equal(50, usage.Usage.Reasoning);
        Assert.Equal(1350, usage.Usage.Total);
        Assert.Equal(1200, usage.UsedContextTokens);
        Assert.Equal(0.02m, usage.Usage.CostUsd);
        Assert.Equal(200000, usage.ContextWindowTokens);

        // Turn 2: cancellation sends turn/interrupt and returns Cancelled.
        using var cancelCts = new CancellationTokenSource();
        var turn2StartedTcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var turn2Events = new List<ProviderEvent>();
        var turn2Task = Task.Run(async () =>
        {
            await foreach (var ev in adapter.RunTurnAsync(session, CreateTurnRequest("r2", "long task"), cancelCts.Token))
            {
                turn2Events.Add(ev);
                if (ev is ProviderEvent.TextDelta)
                {
                    turn2StartedTcs.TrySetResult();
                }
            }
        });

        await transport.WaitForOutboundCountAsync(8); // turn/start (id 5)
        transport.EmitInbound("""{"jsonrpc":"2.0","id":5,"result":{"turn":{"id":"turn_2","status":"inProgress"}}}""");
        transport.EmitInbound("""{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"itemId":"msg_2","delta":"working..."}}""");
        await turn2StartedTcs.Task.WaitAsync(TimeSpan.FromSeconds(5));
        cancelCts.Cancel();
        await transport.WaitForOutboundCountAsync(9); // turn/interrupt (id 6)
        Assert.Contains("\"method\":\"turn/interrupt\"", transport.OutboundLines[8], StringComparison.Ordinal);
        transport.EmitInbound("""{"jsonrpc":"2.0","id":6,"result":{}}""");
        await turn2Task;
        Assert.Contains(turn2Events, e => e is ProviderEvent.TurnFailed { Failure: ProviderFailureKind.Cancelled });

        // Turn 3: unexpected process exit surfaces Transport failure without hanging.
        var turn3Events = new List<ProviderEvent>();
        var turn3Task = Task.Run(async () =>
        {
            await foreach (var ev in adapter.RunTurnAsync(session, CreateTurnRequest("r3", "crash mid-turn"), CancellationToken.None))
            {
                turn3Events.Add(ev);
            }
        });

        await transport.WaitForOutboundCountAsync(10); // turn/start (id 7)
        transport.EmitInbound("""{"jsonrpc":"2.0","id":7,"result":{"turn":{"id":"turn_3","status":"inProgress"}}}""");
        transport.CloseInbound();
        await turn3Task;
        Assert.Contains(turn3Events, e => e is ProviderEvent.TurnFailed { Failure: ProviderFailureKind.Transport });

        await adapter.DisposeAsync();
        Assert.True(transport.IsClosed);
    }

    [Fact]
    public async Task BackgroundCompactionService_AndDiRegistration_WorkCleanly()
    {
        var transport = new FakeInteractiveTransport();
        var services = new ServiceCollection();
        services.AddSingleton<ICodexAppServerTransportFactory>(new SingleTransportFactory(transport));
        services.AddSingleton<ICodexCliVersionRunner>(new FakeVersionRunner("codex-cli 0.163.5\n"));
        services.AddNoeCodexProvider(opts =>
        {
            opts.InstanceId = DefaultInstanceId;
            opts.DefaultModel = "gpt-6.3-astra";
        });

        await using var sp = services.BuildServiceProvider();
        var adapter = sp.GetRequiredService<CodexProviderAdapter>();
        var keyedAdapter = sp.GetRequiredKeyedService<INoeProviderAdapter>(CodexServiceCollectionExtensions.ProviderKey);
        var bg = sp.GetRequiredKeyedService<IBackgroundCompactionService>(CodexServiceCollectionExtensions.ProviderKey);

        Assert.Same(adapter, keyedAdapter);
        Assert.Null(await bg.GetPreparedAsync(new ThreadId("t1"), CancellationToken.None));
        Assert.Equal(0, await bg.ScavengeAsync(CancellationToken.None));

        var intent = new CompactionAdoptionIntent(
            new ProviderThreadId("src"),
            new ProviderThreadId("copy"),
            Sha256Digest.Compute("src"u8),
            Sha256Digest.Compute("copy"u8),
            new ThreadId("t1"),
            new OwnerEpoch(1),
            CompactionAdoptionState.Adopting,
            DateTimeOffset.UtcNow,
            null);
        var intentResult = await bg.RecordAdoptionIntentAsync(intent, CancellationToken.None);
        Assert.False(intentResult.IsSuccess);
        Assert.Equal(NoeErrorCode.CapabilityNotSupported, intentResult.Error.Code);

        var recovered = new List<(CompactionAdoptionIntent, AdoptionRecoveryAction)>();
        await foreach (var item in bg.RecoverAsync(CancellationToken.None))
        {
            recovered.Add(item);
        }

        Assert.Empty(recovered);
    }

    [Theory]
    [InlineData("<!doctype html><html><body>1.2.3</body></html>")]
    [InlineData("<div>codex-cli 0.163.5</div>")]
    [InlineData("curl 8.5.0")]
    [InlineData("codex-cli 0.163.5\nextra line")]
    public async Task VersionProbe_RejectsHtmlAndNonCodexVersionStrings_WithNoCapabilities(string versionOutput)
    {
        var parsed = CodexVersionProbe.ParseVersion(versionOutput);
        Assert.Null(parsed.ParsedVersion);
        Assert.Equal(ProviderCapabilities.None, CodexVersionProbe.BuildCapabilities(parsed, enableAsyncCompaction: true));

        var (result, _) = await CodexVersionProbe.ProbeAsync(
            new CodexProviderOptions { InstanceId = DefaultInstanceId, EnableAsyncCompaction = true },
            new FakeVersionRunner(versionOutput),
            TestWorkspace,
            hostEnvironment: new Dictionary<string, string>(),
            TimeProvider.System,
            CancellationToken.None);

        Assert.Equal(ProbeStatus.UnsupportedVersion, result.Status);
        Assert.Equal(ProviderCapabilities.None, result.Capabilities);
    }

    [Fact]
    public void JsonRpcProtocol_TreatsNullErrorAsNonError()
    {
        var parsed = CodexJsonRpcProtocol.TryParseInboundLine(
            """{"jsonrpc":"2.0","id":7,"result":{"ok":true},"error":null}""",
            out var frame,
            out var error);

        Assert.True(parsed, error);
        Assert.Equal(CodexRpcFrameKind.Response, frame.Kind);
        Assert.Null(frame.Error);
        Assert.False(frame.IsError);
    }

    [Fact]
    public async Task CompactAsync_RecordsAcceptedRatherThanCompleted()
    {
        var transport = new FakeInteractiveTransport();
        var recorded = new List<CodexNativeCompactionEvent>();
        await using var adapter = new CodexProviderAdapter(
            new CodexProviderOptions { InstanceId = DefaultInstanceId, EnableAsyncCompaction = false },
            new SingleTransportFactory(transport),
            new FakeVersionRunner("codex-cli 0.163.5\n"));
        adapter.CompactionObserver.CompactionObserved += recorded.Add;

        var sessionTask = adapter.OpenSessionAsync(CreateOpenRequest(new ThreadId("t-cmp"), new OwnerEpoch(1), TestWorkspace), CancellationToken.None);
        await transport.WaitForOutboundCountAsync(1);
        transport.EmitInbound("""{"jsonrpc":"2.0","id":1,"result":{"userAgent":"codex/0.163.5"}}""");
        await transport.WaitForOutboundCountAsync(3);
        transport.EmitInbound("""{"jsonrpc":"2.0","id":2,"result":{"config":{}}}""");
        await transport.WaitForOutboundCountAsync(4);
        transport.EmitInbound("""{"jsonrpc":"2.0","id":3,"result":{"thread":{"id":"thr_cmp"}}}""");
        var session = await sessionTask;

        var compactTask = adapter.CompactAsync(
            session,
            new CompactionRequest(CompactionMode.Native, CompactionTrigger.Manual, new CommandId("cmd-cmp"), TargetTokens: null, Prepared: null),
            CancellationToken.None);
        await transport.WaitForOutboundCountAsync(5);
        transport.EmitInbound("""{"jsonrpc":"2.0","id":4,"result":{}}""");
        var outcome = await compactTask;

        Assert.Equal(CompactionOutcomeKind.Compacted, outcome.Kind);
        var ev = Assert.Single(recorded);
        Assert.Equal("accepted", ev.Status);
    }

    [Fact]
    public async Task JsonRpcConnection_BoundsCompletedResponseIdHistory()
    {
        var transport = new FakeInteractiveTransport();
        var diagnostics = new List<CodexRpcDiagnostic>();
        await using var connection = new CodexJsonRpcConnection(
            transport,
            TimeSpan.FromSeconds(5),
            TimeProvider.System,
            onDiagnostic: diagnostics.Add);

        const int total = 4100;
        for (var i = 1; i <= total; i++)
        {
            var req = connection.SendRequestAsync(i, $$$"""{"jsonrpc":"2.0","id":{{{i}}},"method":"ping"}""", CancellationToken.None);
            transport.EmitInbound($$$"""{"jsonrpc":"2.0","id":{{{i}}},"result":{}}""");
            await req;
        }

        // Oldest id (1) should have been evicted from the 4096-entry FIFO set; newest (4100) stays tracked.
        transport.EmitInbound("""{"jsonrpc":"2.0","id":1,"result":{}}""");
        transport.EmitInbound($$$"""{"jsonrpc":"2.0","id":{{{total}}},"result":{}}""");

        var deadline = DateTime.UtcNow.AddSeconds(2);
        while (diagnostics.Count < 2 && DateTime.UtcNow < deadline)
        {
            await Task.Delay(5);
        }

        Assert.Contains(diagnostics, d => d.Kind == CodexRpcDiagnosticKind.UnexpectedResponseId && d.Message.Contains("'1'", StringComparison.Ordinal));
        Assert.Contains(diagnostics, d => d.Kind == CodexRpcDiagnosticKind.DuplicateResponseId && d.Message.Contains($"'{total}'", StringComparison.Ordinal));
    }

    [Fact]
    public async Task Recheck_Low2_UsageParsing_ClampsNegativesAndSaturatesExtremeInputSideWithoutOverflow()
    {
        var transport = new FakeInteractiveTransport();
        var options = new CodexProviderOptions
        {
            InstanceId = DefaultInstanceId,
            DefaultModel = "gpt-6.3-astra",
            EnableAsyncCompaction = false,
        };

        await using var adapter = new CodexProviderAdapter(
            options,
            new SingleTransportFactory(transport),
            new FakeVersionRunner("codex-cli 0.163.5\n"));

        var openTask = adapter.OpenSessionAsync(
            CreateOpenRequest(new ThreadId("thread-codex-usage-clamp"), new OwnerEpoch(1), TestWorkspace),
            CancellationToken.None);

        await transport.WaitForOutboundCountAsync(1);
        transport.EmitInbound("""{"id":1,"result":{"userAgent":"codex-cli/0.163.5"}}""");
        await transport.WaitForOutboundCountAsync(3);
        transport.EmitInbound("""{"id":2,"result":{"config":{}}}""");
        await transport.WaitForOutboundCountAsync(4);
        transport.EmitInbound("""{"id":3,"result":{"thread":{"id":"thr-usage-clamp"}}}""");

        var session = await openTask;

        var events = new List<ProviderEvent>();
        var turnTask = Task.Run(async () =>
        {
            await foreach (var ev in adapter.RunTurnAsync(session, CreateTurnRequest("run-usage-clamp", "hi"), CancellationToken.None))
            {
                events.Add(ev);
            }
        });

        await transport.WaitForOutboundCountAsync(5);
        transport.EmitInbound("""{"id":4,"result":{"turn":{"id":"turn-usage-clamp"}}}""");

        // 1. Negative raw counts must clamp to 0 before subtraction (so cached=-50 does NOT inflate Input to 150).
        transport.EmitInbound("""{"method":"thread/tokenUsage/updated","params":{"tokenUsage":{"modelContextWindow":200000,"total":{"inputTokens":100,"cachedInputTokens":-50,"cacheWriteTokens":-10,"outputTokens":40,"reasoningOutputTokens":-20,"costUsd":-2.5}}}}""");

        // 2. Extreme wire values must saturate UsedContextTokens to long.MaxValue without throwing OverflowException.
        transport.EmitInbound("""{"method":"thread/tokenUsage/updated","params":{"tokenUsage":{"modelContextWindow":200000,"total":{"inputTokens":9223372036854775807,"cachedInputTokens":0,"cacheWriteTokens":500,"outputTokens":10,"reasoningOutputTokens":0,"costUsd":0.01}}}}""");

        transport.EmitInbound("""{"method":"turn/completed","params":{"turn":{"id":"turn-usage-clamp","status":"completed"}}}""");

        await turnTask.WaitAsync(TimeSpan.FromSeconds(5));

        var usageEvents = events.OfType<ProviderEvent.UsageUpdated>().ToList();
        Assert.Equal(2, usageEvents.Count);

        Assert.Equal(100, usageEvents[0].Usage.Input);
        Assert.Equal(0, usageEvents[0].Usage.CacheRead);
        Assert.Equal(0, usageEvents[0].Usage.CacheWrite);
        Assert.Equal(40, usageEvents[0].Usage.Output);
        Assert.Equal(0, usageEvents[0].Usage.Reasoning);
        Assert.Equal(0m, usageEvents[0].Usage.CostUsd);
        Assert.Equal(100, usageEvents[0].UsedContextTokens);

        Assert.Equal(long.MaxValue, usageEvents[1].Usage.Input);
        Assert.Equal(500, usageEvents[1].Usage.CacheWrite);
        Assert.Equal(long.MaxValue, usageEvents[1].UsedContextTokens);
        Assert.IsType<ProviderEvent.TurnCompleted>(events[^1]);
    }

    private static OpenSessionRequest CreateOpenRequest(ThreadId threadId, OwnerEpoch epoch, string workspace) =>
        new(
            ThreadId: threadId,
            OwnerEpoch: epoch,
            ProjectId: new ProjectId("proj-codex"),
            WorkspacePath: workspace,
            Profile: DefaultProfile,
            SandboxId: null,
            EnvironmentRef: null,
            GrantRef: null,
            McpServers: [],
            Skills: [],
            ResumeToken: null);

    private static TurnRequest CreateTurnRequest(string runId, string prompt) =>
        new(
            RunId: new RunId(runId),
            ClientCommandId: new CommandId($"cmd-{runId}"),
            Prompt: prompt,
            Attachments: [],
            Delivery: DeliveryMode.Steer,
            Profile: DefaultProfile,
            Budget: TurnBudget.Unbounded,
            Foreground: true);

    private static void AssertMonotonicAndFenced(
        IReadOnlyList<ProviderEvent> events,
        ProviderInstanceId instanceId,
        ThreadId threadId,
        OwnerEpoch epoch,
        RunId runId)
    {
        Assert.NotEmpty(events);
        long prevSeq = 0;
        foreach (var ev in events)
        {
            Assert.Equal(instanceId, ev.InstanceId);
            Assert.True(ev.IsOwnedBy(threadId, epoch));
            Assert.Equal(runId, ev.RunId);
            Assert.True(ev.Sequence > prevSeq, $"Sequence {ev.Sequence} must exceed {prevSeq}.");
            prevSeq = ev.Sequence;
        }
    }

    private sealed class SingleTransportFactory(ICodexAppServerTransport transport) : ICodexAppServerTransportFactory
    {
        public Task<ICodexAppServerTransport> StartAsync(CodexAppServerLaunchSpec spec, CancellationToken ct) =>
            Task.FromResult(transport);
    }

    private sealed class FakeVersionRunner : ICodexCliVersionRunner
    {
        private readonly CodexVersionCommandResult _result;

        public FakeVersionRunner(string stdout)
            : this(true, 0, stdout, string.Empty)
        {
        }

        public FakeVersionRunner(bool succeeded, int exitCode, string stdout, string stderr)
        {
            _result = new CodexVersionCommandResult(succeeded, exitCode, stdout, stderr);
        }

        public Task<CodexVersionCommandResult> GetVersionAsync(
            string binaryPath,
            string workingDirectory,
            IReadOnlyDictionary<string, string> environment,
            CancellationToken ct) =>
            Task.FromResult(_result);
    }

    private sealed class RecordingInteractionHandler : ICodexInteractionHandler
    {
        public Task<CodexApprovalDecision> HandleApprovalAsync(CodexApprovalRequest request, CancellationToken ct) =>
            Task.FromResult(CodexApprovalDecision.Accept);

        public Task<CodexUserInputResponse> HandleUserInputAsync(CodexUserInputRequest request, CancellationToken ct) =>
            Task.FromResult(CodexUserInputResponse.Answer("{\"choice\":\"yes\"}"));
    }

    private sealed class FakeInteractiveTransport : ICodexAppServerTransport
    {
        private readonly Channel<string> _inbound = Channel.CreateUnbounded<string>();
        private readonly Lock _outboundLock = new();
        private readonly List<string> _outbound = [];
        private readonly List<(int TargetCount, TaskCompletionSource Tcs)> _waiters = [];
        private int _closed;

        public bool IsClosed => Volatile.Read(ref _closed) != 0;
        public string StderrDiagnostics => string.Empty;

        public IReadOnlyList<string> OutboundLines
        {
            get
            {
                lock (_outboundLock)
                {
                    return _outbound.ToArray();
                }
            }
        }

        public ValueTask SendLineAsync(string jsonLine, CancellationToken ct)
        {
            lock (_outboundLock)
            {
                _outbound.Add(jsonLine);
                var count = _outbound.Count;
                for (var i = _waiters.Count - 1; i >= 0; i--)
                {
                    if (count >= _waiters[i].TargetCount)
                    {
                        _waiters[i].Tcs.TrySetResult();
                        _waiters.RemoveAt(i);
                    }
                }
            }

            return ValueTask.CompletedTask;
        }

        public Task WaitForOutboundCountAsync(int expectedCount)
        {
            lock (_outboundLock)
            {
                if (_outbound.Count >= expectedCount)
                {
                    return Task.CompletedTask;
                }

                var tcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                _waiters.Add((expectedCount, tcs));
                return tcs.Task.WaitAsync(TimeSpan.FromSeconds(5));
            }
        }

        public void EmitInbound(string line) => _inbound.Writer.TryWrite(line);

        public void CloseInbound() => _inbound.Writer.TryComplete();

        public async IAsyncEnumerable<string> ReadLinesAsync([EnumeratorCancellation] CancellationToken ct)
        {
            await foreach (var line in _inbound.Reader.ReadAllAsync(ct).ConfigureAwait(false))
            {
                yield return line;
            }
        }

        public Task CloseAsync(CancellationToken ct = default)
        {
            Interlocked.Exchange(ref _closed, 1);
            _inbound.Writer.TryComplete();
            return Task.CompletedTask;
        }

        public ValueTask DisposeAsync() => new(CloseAsync());
    }

    private sealed class FixtureScriptCodexTransport : ICodexAppServerTransport
    {
        private readonly ReplayFixture _fixture;
        private readonly string _workspace;
        private readonly Channel<string> _inbound = Channel.CreateUnbounded<string>();
        private readonly Lock _lock = new();
        private int _entryIndex;
        private int _closed;

        public FixtureScriptCodexTransport(ReplayFixture fixture, string workspace)
        {
            _fixture = fixture;
            _workspace = workspace;
        }

        public bool IsClosed => Volatile.Read(ref _closed) != 0;
        public string StderrDiagnostics => string.Empty;

        public ValueTask SendLineAsync(string jsonLine, CancellationToken ct)
        {
            lock (_lock)
            {
                if (_entryIndex >= _fixture.Entries.Count)
                {
                    throw new Xunit.Sdk.XunitException($"Unexpected extra outbound frame after fixture end: {jsonLine}");
                }

                var expected = _fixture.Entries[_entryIndex];
                if (expected.Type != ReplayEntryType.ExpectOutbound)
                {
                    throw new Xunit.Sdk.XunitException(
                        $"Expected fixture entry {_entryIndex} ({expected.Type} '{expected.Label}'), but adapter sent: {jsonLine}");
                }

                var expectedJson = expected.Frame!.Value.GetRawText().Replace("<workspace>", _workspace, StringComparison.Ordinal);
                AssertJsonEqual(expectedJson, jsonLine, expected.Label ?? $"entry[{_entryIndex}]");
                _entryIndex++;

                FlushPendingInbound();
            }

            return ValueTask.CompletedTask;
        }

        public async IAsyncEnumerable<string> ReadLinesAsync([EnumeratorCancellation] CancellationToken ct)
        {
            await foreach (var line in _inbound.Reader.ReadAllAsync(ct).ConfigureAwait(false))
            {
                yield return line;
            }
        }

        public Task CloseAsync(CancellationToken ct = default)
        {
            Interlocked.Exchange(ref _closed, 1);
            _inbound.Writer.TryComplete();
            return Task.CompletedTask;
        }

        public ValueTask DisposeAsync() => new(CloseAsync());

        public void AssertTranscriptCompleted()
        {
            lock (_lock)
            {
                if (_entryIndex != _fixture.Entries.Count)
                {
                    var next = _fixture.Entries[_entryIndex];
                    throw new Xunit.Sdk.XunitException(
                        $"Fixture '{_fixture.RelativePath}' ended early at entry {_entryIndex}/{_fixture.Entries.Count} ({next.Type} '{next.Label}').");
                }
            }
        }

        private void FlushPendingInbound()
        {
            while (_entryIndex < _fixture.Entries.Count)
            {
                var entry = _fixture.Entries[_entryIndex];
                if (entry.Type == ReplayEntryType.EmitInbound)
                {
                    var json = entry.Frame!.Value.GetRawText().Replace("<workspace>", _workspace, StringComparison.Ordinal);
                    _inbound.Writer.TryWrite(json);
                    _entryIndex++;
                }
                else if (entry.Type == ReplayEntryType.RuntimeExit)
                {
                    _entryIndex++;
                    _inbound.Writer.TryComplete();
                }
                else
                {
                    break;
                }
            }
        }

        private static void AssertJsonEqual(string expectedJson, string actualJson, string label)
        {
            using var expectedDoc = JsonDocument.Parse(expectedJson);
            using var actualDoc = JsonDocument.Parse(actualJson);
            if (!JsonElement.DeepEquals(expectedDoc.RootElement, actualDoc.RootElement))
            {
                throw new Xunit.Sdk.XunitException(
                    $"Outbound frame mismatch for '{label}'.\nExpected: {expectedJson}\nActual:   {actualJson}");
            }
        }
    }
}
