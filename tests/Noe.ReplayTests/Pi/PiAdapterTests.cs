using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Threading.Channels;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Provider.Pi;
using Noe.Provider.Pi.Compaction;
using Noe.Provider.Pi.Mcp;
using Noe.Provider.Pi.Protocol;
using Noe.Provider.Pi.Transport;
using Noe.ReplayTests.Fixtures;

namespace Noe.ReplayTests.Pi;

public sealed class PiAdapterTests
{
    private static readonly ProviderInstanceId DefaultInstanceId = new("pi-test-instance");
    private static readonly ModelProfileRef FlashProfile = new("deepseek-v4.1-flash", 1);

    [Fact]
    public async Task Replay_RpcTurnToolAndCancellation_MatchesAllWireFramesAndPreservesOwnerEpoch()
    {
        var fixture = FixtureLoader.LoadByRelativePath("Pi/rpc_turn_tool_and_cancellation.jsonl");
        var transport = new FixtureScriptPiRpcTransport(fixture, requestIdPrefix: "noe-");
        var factory = new QueueTransportFactory(transport);
        var versionRunner = new FakeVersionRunner("pi 1.4.0\n");

        await using var adapter = new PiProviderAdapter(
            new PiProviderOptions
            {
                InstanceId = DefaultInstanceId,
                RequestIdPrefix = "noe-",
            },
            factory,
            versionRunner);

        var probe = await adapter.ProbeAsync(CancellationToken.None);
        Assert.Equal(ProbeStatus.Ready, probe.Status);
        Assert.Equal(HarnessParity.Pi, adapter.Generation.Parity);
        Assert.Equal("1.4.0", adapter.Generation.Version);

        var threadId = new ThreadId("thread-pi-turn-01");
        var ownerEpoch = new OwnerEpoch(7);
        var openReq = CreateOpenRequest(threadId, ownerEpoch, "/workspace/noe");

        var session = await adapter.OpenSessionAsync(openReq, CancellationToken.None);
        Assert.Equal(DefaultInstanceId, session.InstanceId);
        Assert.Equal(threadId, session.ThreadId);
        Assert.Equal(ownerEpoch, session.OwnerEpoch);
        Assert.Equal("00000000-0000-4000-8000-000000000010", session.NativeSessionId.Value);
        Assert.Equal("/pi-sessions/session-turn-01.jsonl", session.ResumeToken);

        // Turn 1: thinking delta, tool execution start/update/end, text delta, usage, turn completed.
        var run1 = new RunId("run-pi-turn-1");
        var turn1 = new TurnRequest(
            RunId: run1,
            ClientCommandId: new CommandId("cmd-turn-1"),
            Prompt: "Read global.json and report the SDK version.",
            Attachments: [],
            Delivery: DeliveryMode.Steer,
            Profile: FlashProfile,
            Budget: TurnBudget.Unbounded,
            Foreground: true);

        var turn1Events = new List<ProviderEvent>();
        await foreach (var ev in adapter.RunTurnAsync(session, turn1, CancellationToken.None))
        {
            turn1Events.Add(ev);
        }

        Assert.Equal(6, turn1Events.Count);
        AssertMonotonicAndFenced(turn1Events, DefaultInstanceId, threadId, ownerEpoch, run1);

        var reasoning = Assert.IsType<ProviderEvent.ReasoningDelta>(turn1Events[0]);
        Assert.Equal("I will read global.json.", reasoning.Text);

        var toolStarted = Assert.IsType<ProviderEvent.ToolCallStarted>(turn1Events[1]);
        Assert.Equal("call_pi_read_01", toolStarted.ToolCallId);
        Assert.Equal("read", toolStarted.ToolName);
        Assert.Equal("""{"path":"global.json"}""", toolStarted.ArgumentsJson);

        var toolCompleted = Assert.IsType<ProviderEvent.ToolCallCompleted>(turn1Events[2]);
        Assert.Equal("call_pi_read_01", toolCompleted.ToolCallId);
        Assert.Equal(ToolCallOutcome.Succeeded, toolCompleted.Outcome);
        Assert.Equal("""{"sdk":{"version":"11.0.100"}}""", toolCompleted.ResultSummary);

        var textDelta = Assert.IsType<ProviderEvent.TextDelta>(turn1Events[3]);
        Assert.Equal("SDK version is 11.0.100.", textDelta.Text);

        var usageUpdated = Assert.IsType<ProviderEvent.UsageUpdated>(turn1Events[4]);
        Assert.Equal(1840, usageUpdated.Usage.Input);
        Assert.Equal(24, usageUpdated.Usage.Output);
        Assert.Equal(1024, usageUpdated.Usage.CacheRead);
        Assert.Equal(0, usageUpdated.Usage.CacheWrite);
        Assert.Equal(1864, usageUpdated.UsedContextTokens);
        Assert.Equal(1048576, usageUpdated.ContextWindowTokens);

        var completed1 = Assert.IsType<ProviderEvent.TurnCompleted>(turn1Events[5]);
        Assert.Equal(TurnStopReason.EndTurn, completed1.StopReason);
        Assert.Equal(1840, completed1.Usage.Input);

        // Turn 2: partial delta followed by InterruptAsync sending abort and settling as Interrupted.
        var run2 = new RunId("run-pi-turn-2");
        var turn2 = new TurnRequest(
            RunId: run2,
            ClientCommandId: new CommandId("cmd-turn-2"),
            Prompt: "Run a full exhaustive repository analysis.",
            Attachments: [],
            Delivery: DeliveryMode.Steer,
            Profile: FlashProfile,
            Budget: TurnBudget.Unbounded,
            Foreground: true);

        var turn2Events = new List<ProviderEvent>();
        await foreach (var ev in adapter.RunTurnAsync(session, turn2, CancellationToken.None))
        {
            turn2Events.Add(ev);
            if (ev is ProviderEvent.TextDelta { Text: "Scanning..." })
            {
                await adapter.InterruptAsync(session, CancellationToken.None);
            }
        }

        Assert.Equal(2, turn2Events.Count);
        AssertMonotonicAndFenced(turn2Events, DefaultInstanceId, threadId, ownerEpoch, run2);

        var partial = Assert.IsType<ProviderEvent.TextDelta>(turn2Events[0]);
        Assert.Equal("Scanning...", partial.Text);

        var completed2 = Assert.IsType<ProviderEvent.TurnCompleted>(turn2Events[1]);
        Assert.Equal(TurnStopReason.Interrupted, completed2.StopReason);

        transport.AssertAllEntriesConsumed();
    }

    [Fact]
    public async Task Replay_HelperCompactSnapshot_AndLiveExtensionCompactionAck_EndToEnd()
    {
        var helperFixture = FixtureLoader.LoadByRelativePath("Pi/helper_compact_snapshot.jsonl");
        var liveFixture = FixtureLoader.LoadByRelativePath("Pi/live_extension_compaction_ack.jsonl");

        var liveTransport = new FixtureScriptPiRpcTransport(liveFixture, requestIdPrefix: "noe-ext-");
        var helperTransport = new FixtureScriptPiRpcTransport(helperFixture, requestIdPrefix: "noe-h-");
        var factory = new QueueTransportFactory(liveTransport, helperTransport);
        var versionRunner = new FakeVersionRunner("pi 1.4.0\n");

        await using var adapter = new PiProviderAdapter(
            new PiProviderOptions
            {
                InstanceId = DefaultInstanceId,
                RequestIdPrefix = "noe-ext-",
                HelperRequestIdPrefix = "noe-h-",
                QueryStateOnOpen = false, // live_extension_compaction_ack begins directly with /t3-compaction-point.
            },
            factory,
            versionRunner);

        var probe = await adapter.ProbeAsync(CancellationToken.None);
        Assert.Equal(ProbeStatus.Ready, probe.Status);
        Assert.True(probe.Capabilities.HasFlag(ProviderCapabilities.PreparedCompaction));
        var preparedSupport = Assert.IsType<PiPreparedCompactionSupport>(adapter.PreparedCompaction);

        var threadId = new ThreadId("thread-pi-compact-01");
        var ownerEpoch = new OwnerEpoch(12);
        var openReq = CreateOpenRequest(
            threadId,
            ownerEpoch,
            "/workspace/noe",
            resumeToken: "/pi-sessions/session-live-01.jsonl");

        var session = await adapter.OpenSessionAsync(openReq, CancellationToken.None);

        // 1. Enable live extension compaction-point reporting (/t3-compaction-point -> disposition=handled + setStatus).
        await adapter.EnableCompactionPointAsync(session, CancellationToken.None);
        var compactionPoint = await adapter.WaitForCompactionPointAsync(session, CancellationToken.None);
        Assert.Equal("openrouter/deepseek/deepseek-v4.1-flash", compactionPoint.Model);
        Assert.Equal(1032192, compactionPoint.Tokens);

        // 2. Run background helper snapshot compaction using Pi/helper_compact_snapshot.jsonl.
        var prepareReq = new CompactionRequest(
            Mode: CompactionMode.SpeculativeBackground,
            Trigger: CompactionTrigger.Threshold,
            CommandId: new CommandId("cmd-prepare-01"),
            TargetTokens: 32_000,
            Prepared: null);

        var prepareResult = await preparedSupport.PrepareAsync(session, prepareReq, CancellationToken.None);
        Assert.True(prepareResult.IsSuccess, prepareResult.Error?.Message);
        var handle = prepareResult.Value;

        Assert.Equal(DefaultInstanceId, handle.InstanceId);
        Assert.Equal(threadId, handle.ThreadId);
        Assert.Equal(ownerEpoch, handle.OwnerEpoch);
        Assert.Equal("00000000-0000-4000-8000-000000000011", handle.CopySessionId.Value);
        Assert.Equal(2, handle.CutIndex); // entry_003 is index 2 in [entry_001, entry_002, entry_003, entry_004]
        Assert.Equal(4, handle.SourceCursor);
        Assert.Equal(PreparedCompactionState.Ready, handle.State);

        var payload = preparedSupport.TryGetPayload(handle.CopySessionId);
        Assert.NotNull(payload);
        Assert.Equal("/pi-sessions/session-live-01.jsonl", payload.SessionFile);
        Assert.Equal("openrouter/deepseek/deepseek-v4.1-flash", payload.Model);
        Assert.Equal("entry_004", payload.LeafId);
        Assert.Equal("entry_003", payload.FirstKeptEntryId);
        Assert.Equal(182000, payload.TokensBefore);
        Assert.Equal(3400, payload.EstimatedTokensAfter);

        // Verify helper launch spec passed --mode rpc --fork --session /pi-sessions/session-live-01.jsonl.
        var helperSpec = factory.RecordedSpecs[1];
        Assert.Equal(PiRpcProcessRole.CompactionHelper, helperSpec.Role);
        Assert.Contains("--mode", helperSpec.Arguments);
        Assert.Contains("rpc", helperSpec.Arguments);
        Assert.Contains("--fork", helperSpec.Arguments);
        Assert.Contains("--session", helperSpec.Arguments);
        Assert.Contains("/pi-sessions/session-live-01.jsonl", helperSpec.Arguments);
        helperTransport.AssertAllEntriesConsumed();

        // 3. Check validity: linear growth valid, cursor regression & stale epoch rejected.
        Assert.Equal(
            PreparedCompactionValidity.Valid,
            await preparedSupport.CheckValidityAsync(handle, currentCursor: 5, currentEpoch: ownerEpoch, CancellationToken.None));
        Assert.Equal(
            PreparedCompactionValidity.CursorRegressed,
            await preparedSupport.CheckValidityAsync(handle, currentCursor: 3, currentEpoch: ownerEpoch, CancellationToken.None));
        Assert.Equal(
            PreparedCompactionValidity.StaleEpoch,
            await preparedSupport.CheckValidityAsync(handle, currentCursor: 4, currentEpoch: ownerEpoch.Next(), CancellationToken.None));

        // 4. Adopt prepared compaction on live session:
        //    - Sends /t3-prepared-compaction <exact base64> and verifies disposition=handled
        //    - Sends compact and waits on compaction_end
        //    - While compacting, a concurrent prompt ("Ping during compaction") is rejected cleanly with retryable TurnFailed
        //    - Compaction finishes with Compacted outcome (182000 -> 3400).
        var intent = new CompactionAdoptionIntent(
            ProviderThreadId: session.NativeSessionId,
            CopyId: handle.CopySessionId,
            SourceDigest: handle.SourceDigest,
            CopyDigest: handle.CopyDigest,
            ThreadId: threadId,
            OwnerEpoch: ownerEpoch,
            State: CompactionAdoptionState.Adopting,
            CreatedAt: DateTimeOffset.UtcNow,
            CompletionReceipt: null);

        var adoptTask = preparedSupport.AdoptAsync(session, handle, intent, CancellationToken.None);

        // Wait until the live fixture has delivered compaction_start and expects prompt.while_compacting.
        await liveTransport.WaitForExpectedOutboundLabelAsync("prompt.while_compacting", TimeSpan.FromSeconds(5));

        // While live compaction is active, starting a second compaction must not collide.
        var collidingCompact = await adapter.CompactAsync(
            session,
            new CompactionRequest(CompactionMode.Manual, CompactionTrigger.Manual, null, null, null),
            CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Skipped, collidingCompact.Kind);

        var collidingPrepare = await preparedSupport.PrepareAsync(session, prepareReq, CancellationToken.None);
        Assert.False(collidingPrepare.IsSuccess);
        Assert.Equal(NoeErrorCode.Conflict, collidingPrepare.Error!.Code);

        // Submit prompt while compacting -> Pi rejects with success=false, adapter emits retryable TurnFailed.
        var pingRun = new RunId("run-ping-compacting");
        var pingTurn = new TurnRequest(
            RunId: pingRun,
            ClientCommandId: new CommandId("cmd-ping"),
            Prompt: "Ping during compaction",
            Attachments: [],
            Delivery: DeliveryMode.Steer,
            Profile: FlashProfile,
            Budget: TurnBudget.Unbounded,
            Foreground: true);

        var pingEvents = new List<ProviderEvent>();
        await foreach (var ev in adapter.RunTurnAsync(session, pingTurn, CancellationToken.None))
        {
            pingEvents.Add(ev);
        }

        var failed = Assert.IsType<ProviderEvent.TurnFailed>(Assert.Single(pingEvents));
        AssertMonotonicAndFenced(pingEvents, DefaultInstanceId, threadId, ownerEpoch, pingRun);
        Assert.Equal(ProviderFailureKind.Protocol, failed.Failure);
        Assert.True(failed.Retryable);
        Assert.Contains("compaction is in progress", failed.Message, StringComparison.OrdinalIgnoreCase);

        var adoptOutcome = await adoptTask;
        Assert.Equal(CompactionOutcomeKind.Compacted, adoptOutcome.Kind);
        Assert.Equal(182000, adoptOutcome.TokensBefore);
        Assert.Equal(3400, adoptOutcome.TokensAfter);
        Assert.Equal(2, adoptOutcome.ContextBoundaryOrdinal);
        Assert.Equal("Preserved codeword PINE-88 and test plan.", adoptOutcome.Reason);

        // Handle is now consumed and no longer valid.
        Assert.Equal(
            PreparedCompactionValidity.NotReady,
            await preparedSupport.CheckValidityAsync(handle, currentCursor: 4, currentEpoch: ownerEpoch, CancellationToken.None));

        liveTransport.AssertAllEntriesConsumed();
    }

    [Fact]
    public async Task ProbeAsync_DetectsVersionsAndGatesCapabilitiesTruthfully()
    {
        // 1. Modern Pi 1.4.0 -> full capabilities including Steer, Fork, Mcp, PreparedCompaction.
        await using (var modern = new PiProviderAdapter(
            new PiProviderOptions { InstanceId = DefaultInstanceId },
            new QueueTransportFactory(),
            new FakeVersionRunner("pi v1.4.0\n")))
        {
            Assert.Equal(ProviderCapabilities.None, modern.Capabilities);
            Assert.Null(modern.PreparedCompaction);

            var res = await modern.ProbeAsync(CancellationToken.None);
            Assert.Equal(ProbeStatus.Ready, res.Status);
            Assert.Equal(HarnessParity.Pi, res.Generation!.Parity);
            Assert.Equal("1.4.0", res.Generation.Version);
            Assert.True(res.Capabilities.HasAll(
                ProviderCapabilities.Streaming
                | ProviderCapabilities.Steer
                | ProviderCapabilities.Interrupt
                | ProviderCapabilities.Compact
                | ProviderCapabilities.PreparedCompaction
                | ProviderCapabilities.Fork
                | ProviderCapabilities.Mcp
                | ProviderCapabilities.ToolCalls
                | ProviderCapabilities.CacheTelemetry));
            Assert.NotNull(modern.PreparedCompaction);
        }

        // 2. Older Pi 1.1.0 -> base RPC only; Steer, Fork, Mcp, PreparedCompaction MUST NOT be faked!
        await using (var legacy = new PiProviderAdapter(
            new PiProviderOptions { InstanceId = DefaultInstanceId },
            new QueueTransportFactory(),
            new FakeVersionRunner("1.1.0")))
        {
            var res = await legacy.ProbeAsync(CancellationToken.None);
            Assert.Equal(ProbeStatus.Ready, res.Status);
            Assert.Equal("1.1.0", res.Generation!.Version);
            Assert.True(res.Capabilities.HasFlag(ProviderCapabilities.Streaming));
            Assert.True(res.Capabilities.HasFlag(ProviderCapabilities.Compact));
            Assert.False(res.Capabilities.HasFlag(ProviderCapabilities.Steer));
            Assert.False(res.Capabilities.HasFlag(ProviderCapabilities.Fork));
            Assert.False(res.Capabilities.HasFlag(ProviderCapabilities.PreparedCompaction));
            Assert.Null(legacy.PreparedCompaction);

            var dummySession = new ProviderSession(
                DefaultInstanceId,
                legacy.Generation,
                new ThreadId("t1"),
                new OwnerEpoch(1),
                new ProviderThreadId("s1"),
                null,
                DateTimeOffset.UtcNow);

            await Assert.ThrowsAsync<NotSupportedException>(() => legacy.SteerAsync(
                dummySession,
                new SteerRequest(new CommandId("c1"), "steer", DeliveryMode.Steer, []),
                CancellationToken.None));

            await Assert.ThrowsAsync<NotSupportedException>(() => legacy.ForkAsync(
                dummySession,
                new ForkRequest(new CommandId("c2"), new ThreadId("t2"), null, null, RequireSettled: true),
                CancellationToken.None));
        }

        // 3. Below minimum 1.0.0 -> UnsupportedVersion with zero capabilities.
        await using (var tooOld = new PiProviderAdapter(
            new PiProviderOptions { InstanceId = DefaultInstanceId },
            new QueueTransportFactory(),
            new FakeVersionRunner("0.9.4")))
        {
            var res = await tooOld.ProbeAsync(CancellationToken.None);
            Assert.Equal(ProbeStatus.UnsupportedVersion, res.Status);
            Assert.Equal(ProviderCapabilities.None, res.Capabilities);
            Assert.Null(tooOld.PreparedCompaction);
        }

        // 4. Non-semver output -> NotThisProvider.
        await using (var notPi = new PiProviderAdapter(
            new PiProviderOptions { InstanceId = DefaultInstanceId },
            new QueueTransportFactory(),
            new FakeVersionRunner("not-a-pi-binary")))
        {
            var res = await notPi.ProbeAsync(CancellationToken.None);
            Assert.Equal(ProbeStatus.NotThisProvider, res.Status);
            Assert.Equal(ProviderCapabilities.None, res.Capabilities);
        }

        // 5. Auth error -> Unauthenticated; binary failure -> Unreachable.
        await using (var unauth = new PiProviderAdapter(
            new PiProviderOptions { InstanceId = DefaultInstanceId },
            new QueueTransportFactory(),
            new FakeVersionRunner("", exitCode: 1, stderr: "Authentication required: invalid API key")))
        {
            var res = await unauth.ProbeAsync(CancellationToken.None);
            Assert.Equal(ProbeStatus.Unauthenticated, res.Status);
            Assert.Equal(ProviderCapabilities.None, res.Capabilities);
        }

        await using (var unreachable = new PiProviderAdapter(
            new PiProviderOptions { InstanceId = DefaultInstanceId },
            new QueueTransportFactory(),
            new FakeVersionRunner("", exitCode: 127, stderr: "pi: command not found")))
        {
            var res = await unreachable.ProbeAsync(CancellationToken.None);
            Assert.Equal(ProbeStatus.Unreachable, res.Status);
            Assert.Equal(ProviderCapabilities.None, res.Capabilities);
        }
    }

    [Fact]
    public void EnvironmentIsolation_StripsAmbientCredentials_AndArgumentGuardRejectsLeadingDash()
    {
        var ambient = new Dictionary<string, string>
        {
            ["PATH"] = "/usr/bin:/bin",
            ["LANG"] = "C.UTF-8",
            ["TZ"] = "UTC",
            ["OPENAI_API_KEY"] = "sk-proj-ambient-openai-secret",
            ["ANTHROPIC_API_KEY"] = "sk-ant-ambient-anthropic-secret",
            ["OPENROUTER_API_KEY"] = "sk-or-v1-ambient-openrouter-secret",
            ["GEMINI_API_KEY"] = "ambient-gemini-secret",
            ["PI_API_KEY"] = "ambient-pi-secret",
            ["GH_TOKEN"] = "ghp_ambientgithubtokensecret1234567890",
            ["AWS_SECRET_ACCESS_KEY"] = "ambient-aws-secret",
        };

        var grant = new GrantId("grant-scoped-01");
        var env = PiEnvironmentBuilder.BuildIsolatedEnvironment(
            providerInstanceId: new ProviderInstanceId("pi-acct-alpha"),
            instanceStateDirectory: "/tmp/noe-pi-state",
            grantRef: grant,
            environmentRef: "env-prod-sandbox",
            explicitOverrides: new Dictionary<string, string> { ["NOE_CUSTOM_FLAG"] = "1" },
            hostEnvironment: ambient);

        Assert.Equal("/usr/bin:/bin", env["PATH"]);
        Assert.Equal("C.UTF-8", env["LANG"]);
        Assert.Equal("UTC", env["TZ"]);
        Assert.Equal("pi-acct-alpha", env["NOE_PROVIDER_INSTANCE_ID"]);
        Assert.Equal("grant-scoped-01", env["NOE_GRANT_REF"]);
        Assert.Equal("env-prod-sandbox", env["NOE_ENVIRONMENT_REF"]);
        Assert.Equal("1", env["NOE_CUSTOM_FLAG"]);
        Assert.Contains("pi-acct-alpha", env["HOME"]);
        Assert.Contains("pi-acct-alpha", env["PI_CONFIG_DIR"]);

        // Ambient secrets must NEVER leak.
        Assert.False(env.ContainsKey("OPENAI_API_KEY"));
        Assert.False(env.ContainsKey("ANTHROPIC_API_KEY"));
        Assert.False(env.ContainsKey("OPENROUTER_API_KEY"));
        Assert.False(env.ContainsKey("GEMINI_API_KEY"));
        Assert.False(env.ContainsKey("PI_API_KEY"));
        Assert.False(env.ContainsKey("GH_TOKEN"));
        Assert.False(env.ContainsKey("AWS_SECRET_ACCESS_KEY"));

        // Leading-dash guard prevents CLI flag injection.
        Assert.Throws<ArgumentException>(() => PiArgumentGuard.RequireSafePath("-malicious-path", "path"));
        Assert.Throws<ArgumentException>(() => PiArgumentGuard.RequireSafeValue("--inject", "val"));
        Assert.Throws<ArgumentException>(() => PiArgumentGuard.RequireSafeBinary("-pi", "bin"));
        Assert.Throws<ArgumentException>(() => PiArgumentGuard.RequireSafeToken("bad\nline", "tok"));

        // BuildStartInfo sets UseShellExecute=false and clears inherited env.
        var spec = new PiRpcLaunchSpec(
            PiRpcProcessRole.LiveSession,
            "pi",
            ["--mode", "rpc"],
            "/tmp",
            env,
            TimeSpan.FromSeconds(2));

        var startInfo = ProcessPiRpcTransport.BuildStartInfo(spec);
        Assert.False(startInfo.UseShellExecute);
        Assert.Equal(["--mode", "rpc"], startInfo.ArgumentList);
        Assert.False(startInfo.Environment.ContainsKey("OPENAI_API_KEY"));
        Assert.Equal("grant-scoped-01", startInfo.Environment["NOE_GRANT_REF"]);
    }

    [Fact]
    public void McpExtensionConfig_SerializesToolBridgeAndPinsWithoutPlaintextSecrets()
    {
        var req = new OpenSessionRequest(
            ThreadId: new ThreadId("thread-mcp"),
            OwnerEpoch: new OwnerEpoch(3),
            ProjectId: new ProjectId("proj-noe"),
            WorkspacePath: "/workspace/noe",
            Profile: FlashProfile,
            SandboxId: null,
            EnvironmentRef: "env-sandbox-1",
            GrantRef: new GrantId("grant-mcp-42"),
            McpServers:
            [
                new McpServerPin(new McpServerId("github-mcp"), "2.1.0", Sha256Digest.Compute("github-cfg")),
                new McpServerPin(new McpServerId("docs-mcp"), "1.0.3", Sha256Digest.Compute("docs-cfg")),
            ],
            Skills: [],
            ResumeToken: null);

        var config = PiMcpExtensionConfig.FromOpenSessionRequest(req);
        var json = config.SerializeManifestJson();

        using (var doc = JsonDocument.Parse(json))
        {
            var root = doc.RootElement;
            Assert.True(root.GetProperty("bridge").GetProperty("enabled").GetBoolean());
            Assert.Equal("tool_search", root.GetProperty("bridge").GetProperty("toolSearch").GetString());
            Assert.Equal("tool_call", root.GetProperty("bridge").GetProperty("toolCall").GetString());
            Assert.Equal("grant-mcp-42", root.GetProperty("grantRef").GetString());
            Assert.Equal("env-sandbox-1", root.GetProperty("environmentRef").GetString());

            var servers = root.GetProperty("servers");
            Assert.Equal(2, servers.GetArrayLength());
            Assert.Equal("github-mcp", servers[0].GetProperty("serverId").GetString());
            Assert.Equal("NOE_GRANT_REF", servers[0].GetProperty("credentialEnvVarRefs")[0].GetString());
        }

        // Extension args never contain raw JSON or secrets, and enforce leading-dash guard.
        var extArgs = config.ToExtensionArguments("/opt/noe/pi-mcp-extension.js");
        Assert.Equal(["--extension", "/opt/noe/pi-mcp-extension.js"], extArgs);
        Assert.Throws<ArgumentException>(() => config.ToExtensionArguments("-evil-flag"));

        // Plaintext secrets anywhere in config must fail validation!
        var secretConfig = new PiMcpExtensionConfig(
            new PiMcpToolBridgeConfig(),
            GrantRef: "sk-ant-live-secret-token-12345",
            EnvironmentRef: null,
            Servers: []);
        Assert.Throws<ArgumentException>(() => secretConfig.SerializeManifestJson());

        var rawCredRef = new PiMcpExtensionConfig(
            new PiMcpToolBridgeConfig(),
            GrantRef: "grant-ok",
            EnvironmentRef: null,
            Servers:
            [
                new PiMcpServerManifestEntry(
                    "srv",
                    "1.0.0",
                    Sha256Digest.Compute("x").Value,
                    CredentialEnvVarRefs: ["API_KEY=raw-secret-value"]),
            ]);
        Assert.Throws<ArgumentException>(() => rawCredRef.SerializeManifestJson());
    }

    [Fact]
    public async Task MalformedJsonLine_FailsClosedAndFaultsTurn()
    {
        var manualTransport = new ManualPiRpcTransport(requestIdPrefix: "noe-");
        var factory = new QueueTransportFactory(manualTransport);

        await using var adapter = new PiProviderAdapter(
            new PiProviderOptions { InstanceId = DefaultInstanceId, QueryStateOnOpen = false },
            factory,
            new FakeVersionRunner("1.4.0"));

        await adapter.ProbeAsync(CancellationToken.None);

        var threadId = new ThreadId("thread-malformed");
        var epoch = new OwnerEpoch(5);
        var session = await adapter.OpenSessionAsync(CreateOpenRequest(threadId, epoch, "/workspace"), CancellationToken.None);

        manualTransport.OnOutbound = (_, id) =>
        {
            manualTransport.EnqueueInbound($$"""{"type":"response","id":"{{id}}","command":"prompt","success":true}""");
            manualTransport.EnqueueInbound("""{"type":"agent_start"}""");
            manualTransport.EnqueueInbound("""{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"ok"}}""");
            // Inject corrupted non-JSON line on stdout -> must fail closed!
            manualTransport.EnqueueInbound("{corrupted json without closing brace");
        };

        var runId = new RunId("run-malformed");
        var turn = new TurnRequest(
            runId,
            new CommandId("cmd-malformed"),
            "hello",
            [],
            DeliveryMode.Steer,
            FlashProfile,
            TurnBudget.Unbounded,
            Foreground: true);

        var events = new List<ProviderEvent>();
        await foreach (var ev in adapter.RunTurnAsync(session, turn, CancellationToken.None))
        {
            events.Add(ev);
        }

        Assert.Equal(2, events.Count);
        AssertMonotonicAndFenced(events, DefaultInstanceId, threadId, epoch, runId);
        Assert.IsType<ProviderEvent.TextDelta>(events[0]);

        var failed = Assert.IsType<ProviderEvent.TurnFailed>(events[1]);
        Assert.Equal(ProviderFailureKind.Protocol, failed.Failure);
        Assert.False(failed.Retryable);
        Assert.Contains("Malformed JSON-RPC frame", failed.Message, StringComparison.Ordinal);
        Assert.True(manualTransport.IsClosed);
    }

    [Fact]
    public async Task StaleOwnerEpoch_IsRejectedAcrossOperations_AndUnackedPreparedCompactionFailsClosed()
    {
        var manualTransport = new ManualPiRpcTransport(requestIdPrefix: "noe-");
        var helperFixture = FixtureLoader.LoadByRelativePath("Pi/helper_compact_snapshot.jsonl");
        var helperTransport = new FixtureScriptPiRpcTransport(helperFixture, requestIdPrefix: "noe-h-");
        var factory = new QueueTransportFactory(manualTransport, helperTransport);

        await using var adapter = new PiProviderAdapter(
            new PiProviderOptions { InstanceId = DefaultInstanceId, QueryStateOnOpen = false },
            factory,
            new FakeVersionRunner("1.4.0"));

        await adapter.ProbeAsync(CancellationToken.None);

        var threadId = new ThreadId("thread-fencing");
        var validEpoch = new OwnerEpoch(10);
        var session = await adapter.OpenSessionAsync(
            CreateOpenRequest(threadId, validEpoch, "/workspace", resumeToken: "/pi-sessions/session-live-01.jsonl"),
            CancellationToken.None);

        var staleSession = session with { OwnerEpoch = new OwnerEpoch(9) };

        // RunTurnAsync with stale epoch emits immediate non-retryable TurnFailed without touching transport.
        var staleRun = new RunId("run-stale");
        var staleEvents = new List<ProviderEvent>();
        await foreach (var ev in adapter.RunTurnAsync(
            staleSession,
            new TurnRequest(staleRun, new CommandId("c-stale"), "hi", [], DeliveryMode.Steer, FlashProfile, TurnBudget.Unbounded, true),
            CancellationToken.None))
        {
            staleEvents.Add(ev);
        }

        var staleFail = Assert.IsType<ProviderEvent.TurnFailed>(Assert.Single(staleEvents));
        Assert.Equal(new OwnerEpoch(9), staleFail.OwnerEpoch);
        Assert.Contains("OwnerEpochMismatch", staleFail.Message, StringComparison.Ordinal);
        Assert.Empty(manualTransport.SentLines);

        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            adapter.InterruptAsync(staleSession, CancellationToken.None));

        // Prepare compaction via helper, then test unacknowledged live extension response (disposition != "handled").
        var preparedSupport = Assert.IsType<PiPreparedCompactionSupport>(adapter.PreparedCompaction);
        var prepRes = await preparedSupport.PrepareAsync(
            session,
            new CompactionRequest(CompactionMode.SpeculativeBackground, CompactionTrigger.Threshold, null, null, null),
            CancellationToken.None);
        Assert.True(prepRes.IsSuccess);
        var handle = prepRes.Value;

        manualTransport.OnOutbound = (_, id) =>
        {
            // Simulate extension NOT handling the slash command (missing disposition=handled).
            manualTransport.EnqueueInbound($$$"""{"type":"response","id":"{{{id}}}","command":"prompt","success":true,"data":{"disposition":"ignored"}}""");
        };

        var intent = new CompactionAdoptionIntent(
            session.NativeSessionId,
            handle.CopySessionId,
            handle.SourceDigest,
            handle.CopyDigest,
            threadId,
            validEpoch,
            CompactionAdoptionState.Adopting,
            DateTimeOffset.UtcNow,
            null);

        var outcome = await preparedSupport.AdoptAsync(session, handle, intent, CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Failed, outcome.Kind);
        Assert.Contains("disposition=handled", outcome.Reason!, StringComparison.Ordinal);

        // Discard marks handle unusable.
        await preparedSupport.DiscardAsync(handle, CancellationToken.None);
        Assert.Equal(
            PreparedCompactionValidity.NotReady,
            await preparedSupport.CheckValidityAsync(handle, currentCursor: 4, currentEpoch: validEpoch, CancellationToken.None));
    }

    [Fact]
    public async Task RunTurnAsync_CancellationTokenTriggersAbortAndCompletesAsInterrupted()
    {
        var manualTransport = new ManualPiRpcTransport(requestIdPrefix: "noe-");
        var factory = new QueueTransportFactory(manualTransport);

        await using var adapter = new PiProviderAdapter(
            new PiProviderOptions { InstanceId = DefaultInstanceId, QueryStateOnOpen = false },
            factory,
            new FakeVersionRunner("1.4.0"));

        await adapter.ProbeAsync(CancellationToken.None);

        var threadId = new ThreadId("thread-ct-cancel");
        var epoch = new OwnerEpoch(4);
        var session = await adapter.OpenSessionAsync(CreateOpenRequest(threadId, epoch, "/workspace"), CancellationToken.None);

        manualTransport.OnOutbound = (type, id) =>
        {
            if (type == "prompt")
            {
                manualTransport.EnqueueInbound($$"""{"type":"response","id":"{{id}}","command":"prompt","success":true}""");
                manualTransport.EnqueueInbound("""{"type":"agent_start"}""");
                manualTransport.EnqueueInbound("""{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"working"}}""");
            }
            else if (type == "abort")
            {
                manualTransport.EnqueueInbound($$"""{"type":"response","id":"{{id}}","command":"abort","success":true}""");
                manualTransport.EnqueueInbound("""{"type":"agent_end","messages":[],"willRetry":false}""");
                manualTransport.EnqueueInbound("""{"type":"agent_settled","aborted":true}""");
            }
        };

        using var cts = new CancellationTokenSource();
        var runId = new RunId("run-ct-cancel");
        var events = new List<ProviderEvent>();

        await foreach (var ev in adapter.RunTurnAsync(
            session,
            new TurnRequest(runId, new CommandId("c-cancel"), "work", [], DeliveryMode.Steer, FlashProfile, TurnBudget.Unbounded, true),
            cts.Token))
        {
            events.Add(ev);
            if (ev is ProviderEvent.TextDelta { Text: "working" })
            {
                await cts.CancelAsync();
            }
        }

        Assert.Equal(2, events.Count);
        AssertMonotonicAndFenced(events, DefaultInstanceId, threadId, epoch, runId);
        var completed = Assert.IsType<ProviderEvent.TurnCompleted>(events[1]);
        Assert.Equal(TurnStopReason.Interrupted, completed.StopReason);
        Assert.Contains(manualTransport.SentLines, line => line.Contains("\"type\":\"abort\"", StringComparison.Ordinal));
    }

    [Fact]
    public async Task SteerAsync_AndForkAsync_WorkOnSupportedVersion_AndRespectSettledCheck()
    {
        var manualTransport = new ManualPiRpcTransport(requestIdPrefix: "noe-");
        var factory = new QueueTransportFactory(manualTransport);

        await using var adapter = new PiProviderAdapter(
            new PiProviderOptions { InstanceId = DefaultInstanceId, QueryStateOnOpen = false },
            factory,
            new FakeVersionRunner("1.4.0"));

        await adapter.ProbeAsync(CancellationToken.None);

        var threadId = new ThreadId("thread-steer-fork");
        var epoch = new OwnerEpoch(2);
        var session = await adapter.OpenSessionAsync(CreateOpenRequest(threadId, epoch, "/workspace"), CancellationToken.None);

        manualTransport.OnOutbound = (type, id) =>
        {
            if (type == "prompt")
            {
                manualTransport.EnqueueInbound($$"""{"type":"response","id":"{{id}}","command":"prompt","success":true}""");
            }
            else if (type == "fork")
            {
                manualTransport.EnqueueInbound($$$"""{"type":"response","id":"{{{id}}}","command":"fork","success":true,"data":{"sessionId":"fork-session-99","sessionFile":"/pi-sessions/fork-99.jsonl"}}""");
            }
        };

        await adapter.SteerAsync(
            session,
            new SteerRequest(new CommandId("c-steer"), "focus on tests", DeliveryMode.Steer, []),
            CancellationToken.None);
        await adapter.SteerAsync(
            session,
            new SteerRequest(new CommandId("c-queue"), "then summarize", DeliveryMode.Queue, []),
            CancellationToken.None);

        Assert.Contains("\"streamingBehavior\":\"steer\"", manualTransport.SentLines[0], StringComparison.Ordinal);
        Assert.Contains("\"streamingBehavior\":\"followUp\"", manualTransport.SentLines[1], StringComparison.Ordinal);

        var targetThread = new ThreadId("thread-forked-child");
        var forkOutcome = await adapter.ForkAsync(
            session,
            new ForkRequest(new CommandId("c-fork"), targetThread, AtCursor: 4, AtMessageId: "entry_004", RequireSettled: true),
            CancellationToken.None);

        Assert.Equal("fork-session-99", forkOutcome.ForkedSessionId.Value);
        Assert.Equal(targetThread, forkOutcome.TargetThreadId);
        Assert.Equal(4, forkOutcome.ForkedAtCursor);
        Assert.Equal("/pi-sessions/fork-99.jsonl", forkOutcome.ResumeToken);
        Assert.Contains("\"entryId\":\"entry_004\"", manualTransport.SentLines[2], StringComparison.Ordinal);
    }

    [Fact]
    public async Task ServiceCollectionExtensions_RegistersPiProviderAdapter()
    {
        var services = new ServiceCollection();
        services.AddNoePiProvider(opt =>
        {
            opt.InstanceId = new ProviderInstanceId("pi-di-instance");
            opt.BinaryPath = "/usr/local/bin/pi";
            opt.RequestIdPrefix = "noe-di-";
        });

        await using var sp = services.BuildServiceProvider();
        var adapter = sp.GetRequiredService<INoeProviderAdapter>();
        var keyed = sp.GetRequiredKeyedService<INoeProviderAdapter>("pi");
        var factory = sp.GetRequiredService<IPiRpcTransportFactory>();
        var options = sp.GetRequiredService<PiProviderOptions>();

        Assert.IsType<PiProviderAdapter>(adapter);
        Assert.Same(adapter, keyed);
        Assert.IsType<ProcessPiRpcTransportFactory>(factory);
        Assert.Equal("pi-di-instance", adapter.InstanceId.Value);
        Assert.Equal(HarnessParity.Pi, adapter.Generation.Parity);
        Assert.Equal("/usr/local/bin/pi", options.BinaryPath);
        Assert.Equal("noe-di-", options.RequestIdPrefix);
    }

    [Fact]
    public async Task ServiceCollectionExtensions_MultiProviderContainer_ResolvesBothCodexAndPi()
    {
        var services = new ServiceCollection();
        Noe.Providers.Codex.CodexServiceCollectionExtensions.AddNoeCodexProvider(
            services,
            opt => opt.InstanceId = new ProviderInstanceId("codex-multi"));
        services.AddNoePiProvider(opt => opt.InstanceId = new ProviderInstanceId("pi-multi"));
        // Calling twice must remain idempotent.
        Noe.Providers.Codex.CodexServiceCollectionExtensions.AddNoeCodexProvider(services);
        services.AddNoePiProvider();

        await using var sp = services.BuildServiceProvider();
        var adapters = sp.GetServices<INoeProviderAdapter>().ToList();
        Assert.Equal(2, adapters.Count);
        Assert.Contains(adapters, a => a.InstanceId.Value == "codex-multi");
        Assert.Contains(adapters, a => a.InstanceId.Value == "pi-multi");
        Assert.Same(
            sp.GetRequiredKeyedService<INoeProviderAdapter>("codex"),
            adapters.Single(a => a.InstanceId.Value == "codex-multi"));
        Assert.Same(
            sp.GetRequiredKeyedService<INoeProviderAdapter>("pi"),
            adapters.Single(a => a.InstanceId.Value == "pi-multi"));
    }

    [Theory]
    [InlineData("<!doctype html><html><body>1.4.0</body></html>")]
    [InlineData("<span>pi 1.4.0</span>")]
    [InlineData("node 22.1.0")]
    [InlineData("pi 1.4.0\nextra")]
    public async Task VersionProbe_RejectsHtmlAndNonPiVersionStrings(string versionOutput)
    {
        await using var adapter = new PiProviderAdapter(
            new PiProviderOptions { InstanceId = DefaultInstanceId },
            new QueueTransportFactory(),
            new FakeVersionRunner(versionOutput));

        var probe = await adapter.ProbeAsync(CancellationToken.None);
        Assert.Equal(ProbeStatus.NotThisProvider, probe.Status);
        Assert.Equal(ProviderCapabilities.None, probe.Capabilities);
    }

    [Fact]
    public async Task PreparedCompaction_AdoptAsync_ValidatesIdentityAndCursorAndDiscardsOnPostHandledFailure()
    {
        var liveTransport = new ManualPiRpcTransport("live-");
        var helperTransport = new ManualPiRpcTransport("helper-");

        liveTransport.OnOutbound = (type, id) =>
        {
            if (type == "get_state")
            {
                liveTransport.EnqueueInbound($$$"""{"type":"response","id":"{{{id}}}","command":"get_state","success":true,"data":{"sessionId":"pi-src-1","sessionFile":"/tmp/src.jsonl","messageCount":1,"isStreaming":false,"isCompacting":false}}""");
            }
            else if (type == "prompt")
            {
                liveTransport.EnqueueInbound($$$"""{"type":"response","id":"{{{id}}}","command":"prompt","success":true,"data":{"disposition":"handled"}}""");
            }
            else if (type == "compact")
            {
                liveTransport.EnqueueInbound($$$"""{"type":"response","id":"{{{id}}}","command":"compact","success":false,"error":"compact boom"}""");
            }
        };

        helperTransport.OnOutbound = (type, id) =>
        {
            if (type == "get_entries")
            {
                helperTransport.EnqueueInbound($$$"""{"type":"response","id":"{{{id}}}","command":"get_entries","success":true,"data":{"leafId":"e2","entries":[{"id":"e1","type":"message"},{"id":"e2","type":"message"}]}}""");
            }
            else if (type == "compact")
            {
                helperTransport.EnqueueInbound($$$"""{"type":"response","id":"{{{id}}}","command":"compact","success":true}""");
                helperTransport.EnqueueInbound("""{"type":"compaction_end","aborted":false,"result":{"firstKeptEntryId":"e2","summary":"sum","tokensBefore":1000,"estimatedTokensAfter":200}}""");
            }
            else if (type == "get_state")
            {
                helperTransport.EnqueueInbound($$$"""{"type":"response","id":"{{{id}}}","command":"get_state","success":true,"data":{"sessionId":"pi-copy-1","sessionFile":"/tmp/copy.jsonl","messageCount":2,"isStreaming":false,"isCompacting":false}}""");
            }
        };

        await using var adapter = new PiProviderAdapter(
            new PiProviderOptions
            {
                InstanceId = DefaultInstanceId,
                RequestIdPrefix = "live-",
                HelperRequestIdPrefix = "helper-",
                RpcResponseTimeout = TimeSpan.FromSeconds(5),
            },
            new QueueTransportFactory(liveTransport, helperTransport),
            new FakeVersionRunner("pi 1.4.0\n"));

        var probe = await adapter.ProbeAsync(CancellationToken.None);
        Assert.Equal(ProbeStatus.Ready, probe.Status);

        var threadId = new ThreadId("t-adopt-sec");
        var epoch = new OwnerEpoch(3);
        var session = await adapter.OpenSessionAsync(CreateOpenRequest(threadId, epoch, "/workspace"), CancellationToken.None);
        var preparedSupport = Assert.IsType<PiPreparedCompactionSupport>(adapter.PreparedCompaction);

        var prep = await preparedSupport.PrepareAsync(
            session,
            new CompactionRequest(CompactionMode.SpeculativeBackground, CompactionTrigger.Threshold, new CommandId("c-prep"), 500, null),
            CancellationToken.None);
        Assert.True(prep.IsSuccess, prep.Error?.Message);
        var handle = prep.Value;

        var intent = new CompactionAdoptionIntent(
            session.NativeSessionId,
            handle.CopySessionId,
            handle.SourceDigest,
            handle.CopyDigest,
            session.ThreadId,
            session.OwnerEpoch,
            CompactionAdoptionState.Adopting,
            DateTimeOffset.UtcNow,
            null);

        // Wrong instance id -> Failed.
        var wrongInstance = await preparedSupport.AdoptAsync(session, handle with { InstanceId = new ProviderInstanceId("other") }, intent, CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Failed, wrongInstance.Kind);

        // Wrong source session id -> Failed.
        var wrongSource = await preparedSupport.AdoptAsync(session, handle with { SourceSessionId = new ProviderThreadId("other-src") }, intent, CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Failed, wrongSource.Kind);

        // Wrong intent provider thread id -> Failed.
        var wrongIntent = await preparedSupport.AdoptAsync(session, handle, intent with { ProviderThreadId = new ProviderThreadId("other-src") }, CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Failed, wrongIntent.Kind);

        // Cursor regressed (handle SourceCursor ahead of live cursor) -> Skipped!
        var regressed = await preparedSupport.AdoptAsync(session, handle with { SourceCursor = handle.SourceCursor + 1 }, intent, CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Skipped, regressed.Kind);

        // Advance cursor to match via a new handle where SourceCursor=1, then fail compact after handled ack -> discarded.
        var liveTransport2 = new ManualPiRpcTransport("live2-");
        liveTransport2.OnOutbound = (type, id) =>
        {
            if (type == "get_state")
            {
                liveTransport2.EnqueueInbound($$$"""{"type":"response","id":"{{{id}}}","command":"get_state","success":true,"data":{"sessionId":"pi-src-2","sessionFile":"/tmp/src2.jsonl","messageCount":1,"isStreaming":false,"isCompacting":false}}""");
            }
            else if (type == "prompt")
            {
                liveTransport2.EnqueueInbound($$$"""{"type":"response","id":"{{{id}}}","command":"prompt","success":true,"data":{"disposition":"handled"}}""");
            }
            else if (type == "compact")
            {
                liveTransport2.EnqueueInbound($$$"""{"type":"response","id":"{{{id}}}","command":"compact","success":false,"error":"compact boom"}""");
            }
        };

        var helperTransport2 = new ManualPiRpcTransport("helper2-");
        helperTransport2.OnOutbound = (type, id) =>
        {
            if (type == "get_entries")
            {
                helperTransport2.EnqueueInbound($$$"""{"type":"response","id":"{{{id}}}","command":"get_entries","success":true,"data":{"leafId":"e1","entries":[{"id":"e1","type":"message"}]}}""");
            }
            else if (type == "compact")
            {
                helperTransport2.EnqueueInbound($$$"""{"type":"response","id":"{{{id}}}","command":"compact","success":true}""");
                helperTransport2.EnqueueInbound("""{"type":"compaction_end","aborted":false,"result":{"firstKeptEntryId":"e1","summary":"sum2","tokensBefore":1000,"estimatedTokensAfter":200}}""");
            }
            else if (type == "get_state")
            {
                helperTransport2.EnqueueInbound($$$"""{"type":"response","id":"{{{id}}}","command":"get_state","success":true,"data":{"sessionId":"pi-copy-2","sessionFile":"/tmp/copy2.jsonl","messageCount":1,"isStreaming":false,"isCompacting":false}}""");
            }
        };

        await using var adapter2 = new PiProviderAdapter(
            new PiProviderOptions
            {
                InstanceId = DefaultInstanceId,
                RequestIdPrefix = "live2-",
                HelperRequestIdPrefix = "helper2-",
                RpcResponseTimeout = TimeSpan.FromSeconds(5),
            },
            new QueueTransportFactory(liveTransport2, helperTransport2),
            new FakeVersionRunner("pi 1.4.0\n"));

        var probe2 = await adapter2.ProbeAsync(CancellationToken.None);
        Assert.Equal(ProbeStatus.Ready, probe2.Status);

        var session2 = await adapter2.OpenSessionAsync(CreateOpenRequest(threadId, epoch, "/workspace"), CancellationToken.None);
        var prepared2 = Assert.IsType<PiPreparedCompactionSupport>(adapter2.PreparedCompaction);
        var prep2 = await prepared2.PrepareAsync(
            session2,
            new CompactionRequest(CompactionMode.SpeculativeBackground, CompactionTrigger.Threshold, new CommandId("c-prep-2"), 500, null),
            CancellationToken.None);
        Assert.True(prep2.IsSuccess, prep2.Error?.Message);
        var handle2 = prep2.Value;
        var intent2 = new CompactionAdoptionIntent(
            session2.NativeSessionId,
            handle2.CopySessionId,
            handle2.SourceDigest,
            handle2.CopyDigest,
            session2.ThreadId,
            session2.OwnerEpoch,
            CompactionAdoptionState.Adopting,
            DateTimeOffset.UtcNow,
            null);

        var failedOutcome = await prepared2.AdoptAsync(session2, handle2, intent2, CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Failed, failedOutcome.Kind);

        var validityAfterFail = await prepared2.CheckValidityAsync(handle2, 1, epoch, CancellationToken.None);
        Assert.Equal(PreparedCompactionValidity.NotReady, validityAfterFail);
    }

    [Fact]
    public async Task PreparedCompaction_AdoptAsync_TimesOutWaitingForCompactionEndAndDiscards()
    {
        var liveTransport = new ManualPiRpcTransport("live-to-");
        liveTransport.OnOutbound = (type, id) =>
        {
            if (type == "get_state")
            {
                liveTransport.EnqueueInbound($$$"""{"type":"response","id":"{{{id}}}","command":"get_state","success":true,"data":{"sessionId":"pi-src-to","sessionFile":"/tmp/src-to.jsonl","messageCount":1,"isStreaming":false,"isCompacting":false}}""");
            }
            else if (type == "prompt")
            {
                liveTransport.EnqueueInbound($$$"""{"type":"response","id":"{{{id}}}","command":"prompt","success":true,"data":{"disposition":"handled"}}""");
            }
            else if (type == "compact")
            {
                // Intentionally never emit compaction_end.
                liveTransport.EnqueueInbound($$$"""{"type":"response","id":"{{{id}}}","command":"compact","success":true}""");
            }
        };

        var helperTransport = new ManualPiRpcTransport("helper-to-");
        helperTransport.OnOutbound = (type, id) =>
        {
            if (type == "get_entries")
            {
                helperTransport.EnqueueInbound($$$"""{"type":"response","id":"{{{id}}}","command":"get_entries","success":true,"data":{"leafId":"e1","entries":[{"id":"e1","type":"message"}]}}""");
            }
            else if (type == "compact")
            {
                helperTransport.EnqueueInbound($$$"""{"type":"response","id":"{{{id}}}","command":"compact","success":true}""");
                helperTransport.EnqueueInbound("""{"type":"compaction_end","aborted":false,"result":{"firstKeptEntryId":"e1","summary":"sum-to","tokensBefore":1000,"estimatedTokensAfter":200}}""");
            }
            else if (type == "get_state")
            {
                helperTransport.EnqueueInbound($$$"""{"type":"response","id":"{{{id}}}","command":"get_state","success":true,"data":{"sessionId":"pi-copy-to","sessionFile":"/tmp/copy-to.jsonl","messageCount":1,"isStreaming":false,"isCompacting":false}}""");
            }
        };

        await using var adapter = new PiProviderAdapter(
            new PiProviderOptions
            {
                InstanceId = DefaultInstanceId,
                RequestIdPrefix = "live-to-",
                HelperRequestIdPrefix = "helper-to-",
                RpcResponseTimeout = TimeSpan.FromMilliseconds(150),
            },
            new QueueTransportFactory(liveTransport, helperTransport),
            new FakeVersionRunner("pi 1.4.0\n"));

        var probeTo = await adapter.ProbeAsync(CancellationToken.None);
        Assert.Equal(ProbeStatus.Ready, probeTo.Status);

        var session = await adapter.OpenSessionAsync(CreateOpenRequest(new ThreadId("t-to"), new OwnerEpoch(1), "/workspace"), CancellationToken.None);
        var prepared = Assert.IsType<PiPreparedCompactionSupport>(adapter.PreparedCompaction);
        var prep = await prepared.PrepareAsync(
            session,
            new CompactionRequest(CompactionMode.SpeculativeBackground, CompactionTrigger.Threshold, new CommandId("c-prep-to"), 500, null),
            CancellationToken.None);
        Assert.True(prep.IsSuccess, prep.Error?.Message);
        var handle = prep.Value;
        var intent = new CompactionAdoptionIntent(
            session.NativeSessionId,
            handle.CopySessionId,
            handle.SourceDigest,
            handle.CopyDigest,
            session.ThreadId,
            session.OwnerEpoch,
            CompactionAdoptionState.Adopting,
            DateTimeOffset.UtcNow,
            null);

        var outcome = await prepared.AdoptAsync(session, handle, intent, CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Failed, outcome.Kind);
        Assert.Contains("Timed out", outcome.Reason, StringComparison.OrdinalIgnoreCase);
        Assert.Equal(PreparedCompactionValidity.NotReady, await prepared.CheckValidityAsync(handle, 1, new OwnerEpoch(1), CancellationToken.None));
    }

    [Fact]
    public async Task PiRpcConnection_RoutesDuplicateAndUnexpectedResponsesToDiagnosticNotSubscribers()
    {
        var transport = new ManualPiRpcTransport("pi-");
        var diagnostics = new List<string>();
        await using var connection = new PiRpcConnection(
            transport,
            TimeSpan.FromSeconds(5),
            TimeProvider.System,
            onDiagnostic: (msg, _) => diagnostics.Add(msg));

        using var sub = connection.SubscribeEvents();
        var reqId = connection.NextRequestId();
        var req = connection.SendCommandAsync(reqId, PiRpcJson.SerializeGetState(reqId), CancellationToken.None);

        transport.EnqueueInbound($$$"""{"type":"response","id":"{{{reqId}}}","command":"get_state","success":true,"data":{}}""");
        await req;

        transport.EnqueueInbound($$$"""{"type":"response","id":"{{{reqId}}}","command":"get_state","success":true,"data":{}}""");
        transport.EnqueueInbound("""{"type":"response","id":"pi-unknown","command":"get_state","success":true,"data":{}}""");
        transport.EnqueueInbound("""{"type":"agent_end"}""");

        var nextEvent = await sub.Reader.ReadAsync(CancellationToken.None).AsTask().WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal("agent_end", nextEvent.Type);
        Assert.Equal(2, diagnostics.Count);
        Assert.Contains(diagnostics, d => d.Contains("Duplicate", StringComparison.OrdinalIgnoreCase));
        Assert.Contains(diagnostics, d => d.Contains("Unexpected", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public async Task ProcessPiCliVersionRunner_CancelsAndTerminatesHangingProcess()
    {
        if (OperatingSystem.IsWindows())
        {
            return;
        }

        var tempScript = Path.Combine(Path.GetTempPath(), $"noe-pi-hang-{Guid.NewGuid():N}.sh");
        await File.WriteAllTextAsync(tempScript, "#!/bin/sh\nexec sleep 30\n");
        File.SetUnixFileMode(tempScript, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        try
        {
            var runner = new ProcessPiCliVersionRunner();
            var env = new Dictionary<string, string>
            {
                ["PATH"] = Environment.GetEnvironmentVariable("PATH") ?? "/usr/bin:/bin",
            };
            using var cts = new CancellationTokenSource(TimeSpan.FromMilliseconds(200));
            var sw = System.Diagnostics.Stopwatch.StartNew();

            await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
                runner.GetVersionAsync(tempScript, Path.GetTempPath(), env, cts.Token));

            sw.Stop();
            Assert.True(sw.Elapsed < TimeSpan.FromSeconds(5), $"Cancellation took too long: {sw.Elapsed}");
        }
        finally
        {
            try { File.Delete(tempScript); } catch { }
        }
    }

    [Fact]
    public void PiEnvironmentBuilder_RejectsInvalidExplicitOverrideKeysAndValues()
    {
        Assert.Throws<ArgumentException>(() => PiEnvironmentBuilder.BuildIsolatedEnvironment(
            DefaultInstanceId,
            explicitOverrides: new Dictionary<string, string> { ["BAD=KEY"] = "val" },
            hostEnvironment: new Dictionary<string, string>()));
        Assert.Throws<ArgumentException>(() => PiEnvironmentBuilder.BuildIsolatedEnvironment(
            DefaultInstanceId,
            explicitOverrides: new Dictionary<string, string> { ["BAD\nKEY"] = "val" },
            hostEnvironment: new Dictionary<string, string>()));
        Assert.Throws<ArgumentException>(() => PiEnvironmentBuilder.BuildIsolatedEnvironment(
            DefaultInstanceId,
            explicitOverrides: new Dictionary<string, string> { ["GOOD_KEY"] = "bad\0val" },
            hostEnvironment: new Dictionary<string, string>()));
    }

    [Fact]
    public async Task Recheck_Med3_PreparedCompaction_VerifiesHandleSessionFileAndGuardsAdoptDiscardStateTransitions()
    {
        var liveTransport = new ManualPiRpcTransport("live-m3-");
        var helperTransport = new ManualPiRpcTransport("helper-m3-");
        var promptReceived = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);

        liveTransport.OnOutbound = (type, id) =>
        {
            if (type == "get_state")
            {
                liveTransport.EnqueueInbound($$$"""{"type":"response","id":"{{{id}}}","command":"get_state","success":true,"data":{"sessionId":"pi-src-m3","sessionFile":"/tmp/src-m3.jsonl","messageCount":2,"isStreaming":false,"isCompacting":false}}""");
            }
            else if (type == "prompt")
            {
                // Hold prompt response so we can race DiscardAsync and a second AdoptAsync while Adopting.
                promptReceived.TrySetResult(id);
            }
            else if (type == "compact")
            {
                liveTransport.EnqueueInbound($$$"""{"type":"response","id":"{{{id}}}","command":"compact","success":true}""");
                liveTransport.EnqueueInbound("""{"type":"compaction_end","aborted":false,"result":{"firstKeptEntryId":"e2","summary":"adopted","tokensBefore":1000,"estimatedTokensAfter":250}}""");
            }
        };

        helperTransport.OnOutbound = (type, id) =>
        {
            if (type == "get_entries")
            {
                helperTransport.EnqueueInbound($$$"""{"type":"response","id":"{{{id}}}","command":"get_entries","success":true,"data":{"leafId":"e2","entries":[{"id":"e1","type":"message"},{"id":"e2","type":"message"}]}}""");
            }
            else if (type == "compact")
            {
                helperTransport.EnqueueInbound($$$"""{"type":"response","id":"{{{id}}}","command":"compact","success":true}""");
                helperTransport.EnqueueInbound("""{"type":"compaction_end","aborted":false,"result":{"firstKeptEntryId":"e2","summary":"prepared","tokensBefore":1000,"estimatedTokensAfter":250}}""");
            }
            else if (type == "get_state")
            {
                helperTransport.EnqueueInbound($$$"""{"type":"response","id":"{{{id}}}","command":"get_state","success":true,"data":{"sessionId":"pi-copy-m3","sessionFile":"/tmp/copy-m3.jsonl","messageCount":2,"isStreaming":false,"isCompacting":false}}""");
            }
        };

        await using var adapter = new PiProviderAdapter(
            new PiProviderOptions
            {
                InstanceId = DefaultInstanceId,
                RequestIdPrefix = "live-m3-",
                HelperRequestIdPrefix = "helper-m3-",
                RpcResponseTimeout = TimeSpan.FromSeconds(5),
            },
            new QueueTransportFactory(liveTransport, helperTransport),
            new FakeVersionRunner("pi 1.4.0\n"));

        Assert.Equal(ProbeStatus.Ready, (await adapter.ProbeAsync(CancellationToken.None)).Status);
        var session = await adapter.OpenSessionAsync(
            CreateOpenRequest(new ThreadId("t-med3"), new OwnerEpoch(5), "/workspace"),
            CancellationToken.None);
        var prepared = Assert.IsType<PiPreparedCompactionSupport>(adapter.PreparedCompaction);

        var prepResult = await prepared.PrepareAsync(
            session,
            new CompactionRequest(CompactionMode.SpeculativeBackground, CompactionTrigger.Threshold, new CommandId("c-m3"), 500, null),
            CancellationToken.None);
        Assert.True(prepResult.IsSuccess, prepResult.Error?.Message);
        var handle = prepResult.Value;

        var intent = new CompactionAdoptionIntent(
            session.NativeSessionId,
            handle.CopySessionId,
            handle.SourceDigest,
            handle.CopyDigest,
            session.ThreadId,
            session.OwnerEpoch,
            CompactionAdoptionState.Adopting,
            DateTimeOffset.UtcNow,
            null);

        // 1. Mismatched handle field (e.g., altered CutIndex) -> Failed without touching live transport.
        var tamperedHandle = handle with { CutIndex = handle.CutIndex + 1 };
        var tamperedOutcome = await prepared.AdoptAsync(session, tamperedHandle, intent, CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Failed, tamperedOutcome.Kind);

        // 2. Changed liveSession.SessionFile -> Skipped without touching live transport.
        adapter.UpdateSessionMetadata(session, "/tmp/other-session-file.jsonl");
        var wrongFileOutcome = await prepared.AdoptAsync(session, handle, intent, CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Skipped, wrongFileOutcome.Kind);
        Assert.Contains("session file", wrongFileOutcome.Reason!, StringComparison.OrdinalIgnoreCase);

        // Restore original session file so adoption can proceed.
        adapter.UpdateSessionMetadata(session, "/tmp/src-m3.jsonl");

        // 3. Start AdoptAsync and pause while in Adopting state; concurrent DiscardAsync and AdoptAsync are refused.
        var adoptTask = prepared.AdoptAsync(session, handle, intent, CancellationToken.None);
        var promptReqId = await promptReceived.Task.WaitAsync(TimeSpan.FromSeconds(5));

        Assert.Equal(
            PreparedCompactionValidity.NotReady,
            await prepared.CheckValidityAsync(handle, currentCursor: 2, currentEpoch: session.OwnerEpoch, CancellationToken.None));

        var concurrentAdopt = await prepared.AdoptAsync(session, handle, intent, CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Skipped, concurrentAdopt.Kind);

        // Concurrent DiscardAsync while Adopting must be a no-op and must not abort or corrupt AdoptAsync.
        await prepared.DiscardAsync(handle, CancellationToken.None);

        // Unblock prompt response -> AdoptAsync completes as Compacted (Consumed).
        liveTransport.EnqueueInbound($$$"""{"type":"response","id":"{{{promptReqId}}}","command":"prompt","success":true,"data":{"disposition":"handled"}}""");
        var adopted = await adoptTask.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(CompactionOutcomeKind.Compacted, adopted.Kind);

        // Post-Consumed DiscardAsync and AdoptAsync are cleanly ignored / skipped.
        await prepared.DiscardAsync(handle, CancellationToken.None);
        var reAdopt = await prepared.AdoptAsync(session, handle, intent, CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Skipped, reAdopt.Kind);
    }

    private static OpenSessionRequest CreateOpenRequest(
        ThreadId threadId,
        OwnerEpoch ownerEpoch,
        string workspacePath,
        string? resumeToken = null) =>
        new(
            ThreadId: threadId,
            OwnerEpoch: ownerEpoch,
            ProjectId: new ProjectId("proj-noe"),
            WorkspacePath: workspacePath,
            Profile: FlashProfile,
            SandboxId: null,
            EnvironmentRef: "env-replay",
            GrantRef: new GrantId("grant-replay"),
            McpServers: [],
            Skills: [],
            ResumeToken: resumeToken);

    private static void AssertMonotonicAndFenced(
        IReadOnlyList<ProviderEvent> events,
        ProviderInstanceId expectedInstance,
        ThreadId expectedThread,
        OwnerEpoch expectedEpoch,
        RunId expectedRun)
    {
        long lastSeq = 0;
        foreach (var ev in events)
        {
            Assert.Equal(expectedInstance, ev.InstanceId);
            Assert.Equal(expectedThread, ev.ThreadId);
            Assert.Equal(expectedEpoch, ev.OwnerEpoch);
            Assert.Equal(expectedRun, ev.RunId);
            Assert.True(ev.IsOwnedBy(expectedThread, expectedEpoch));
            Assert.True(ev.Sequence > lastSeq, $"Expected strictly monotonic sequence > {lastSeq}, got {ev.Sequence}.");
            lastSeq = ev.Sequence;
        }
    }

    private sealed class FakeVersionRunner(string stdout, int exitCode = 0, string stderr = "") : IPiCliVersionRunner
    {
        public Task<PiVersionCommandResult> GetVersionAsync(
            string binaryPath,
            string workingDirectory,
            IReadOnlyDictionary<string, string> environment,
            CancellationToken ct)
        {
            ct.ThrowIfCancellationRequested();
            return Task.FromResult(new PiVersionCommandResult(exitCode == 0, exitCode, stdout, stderr));
        }
    }

    private sealed class QueueTransportFactory(params IPiRpcTransport[] transports) : IPiRpcTransportFactory
    {
        private readonly Queue<IPiRpcTransport> _queue = new(transports);
        public List<PiRpcLaunchSpec> RecordedSpecs { get; } = [];

        public Task<IPiRpcTransport> StartAsync(PiRpcLaunchSpec spec, CancellationToken ct)
        {
            ct.ThrowIfCancellationRequested();
            RecordedSpecs.Add(spec);
            if (_queue.Count == 0)
            {
                throw new InvalidOperationException($"No fake transport queued for launch role '{spec.Role}'.");
            }

            return Task.FromResult(_queue.Dequeue());
        }
    }

    /// <summary>
    /// Deterministic offline <see cref="IPiRpcTransport"/> driven directly by a merged T06 <see cref="ReplayFixture"/>.
    /// Verifies every outbound JSON frame matches <c>expect_outbound</c> canonically and emits subsequent <c>emit_inbound</c> frames.
    /// </summary>
    private sealed class FixtureScriptPiRpcTransport : IPiRpcTransport
    {
        private readonly ReplayFixture _fixture;
        private readonly Channel<string> _inbound = Channel.CreateUnbounded<string>();
        private readonly Lock _cursorLock = new();
        private readonly Dictionary<string, TaskCompletionSource> _labelWaiters = new(StringComparer.Ordinal);
        private int _index;
        private bool _closed;

        public FixtureScriptPiRpcTransport(ReplayFixture fixture, string requestIdPrefix)
        {
            _fixture = fixture;
            RequestIdPrefix = requestIdPrefix;
            EmitLeadingInboundLocked();
        }

        public string RequestIdPrefix { get; }
        public bool IsClosed => _closed;
        public string StderrDiagnostics => string.Empty;

        public Task WaitForExpectedOutboundLabelAsync(string label, TimeSpan timeout)
        {
            TaskCompletionSource tcs;
            lock (_cursorLock)
            {
                if (_index < _fixture.Entries.Count
                    && _fixture.Entries[_index].Type == ReplayEntryType.ExpectOutbound
                    && string.Equals(_fixture.Entries[_index].Label, label, StringComparison.Ordinal))
                {
                    return Task.CompletedTask;
                }

                if (!_labelWaiters.TryGetValue(label, out tcs!))
                {
                    tcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                    _labelWaiters[label] = tcs;
                }
            }

            return tcs.Task.WaitAsync(timeout);
        }

        public ValueTask SendLineAsync(string jsonLine, CancellationToken ct)
        {
            ct.ThrowIfCancellationRequested();

            lock (_cursorLock)
            {
                if (_index >= _fixture.Entries.Count)
                {
                    throw new Xunit.Sdk.XunitException(
                        $"[{_fixture.RelativePath}] Unexpected outbound frame after fixture ended: {jsonLine}");
                }

                var expected = _fixture.Entries[_index];
                if (expected.Type != ReplayEntryType.ExpectOutbound || expected.Frame is null)
                {
                    throw new Xunit.Sdk.XunitException(
                        $"[{_fixture.RelativePath}] Expected entry[{_index}] to be expect_outbound, found {expected.Type}. Sent: {jsonLine}");
                }

                var actualCanonical = NoeJsonConventions.Canonicalize(jsonLine);
                var expectedCanonical = NoeJsonConventions.Canonicalize(expected.Frame.Value.GetRawText());
                if (!string.Equals(actualCanonical, expectedCanonical, StringComparison.Ordinal))
                {
                    throw new Xunit.Sdk.XunitException(
                        $"[{_fixture.RelativePath}] Outbound mismatch at '{expected.Label ?? _index.ToString()}'.\nExpected: {expectedCanonical}\nActual:   {actualCanonical}");
                }

                _index++;
                EmitLeadingInboundLocked();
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
            _closed = true;
            _inbound.Writer.TryComplete();
            return Task.CompletedTask;
        }

        public ValueTask DisposeAsync()
        {
            _closed = true;
            _inbound.Writer.TryComplete();
            return ValueTask.CompletedTask;
        }

        public void AssertAllEntriesConsumed()
        {
            lock (_cursorLock)
            {
                Assert.Equal(_fixture.Entries.Count, _index);
            }
        }

        private void EmitLeadingInboundLocked()
        {
            while (_index < _fixture.Entries.Count)
            {
                var entry = _fixture.Entries[_index];
                if (entry.Type == ReplayEntryType.EmitInbound)
                {
                    _inbound.Writer.TryWrite(entry.Frame!.Value.GetRawText());
                    _index++;
                    continue;
                }

                if (entry.Type == ReplayEntryType.RuntimeExit)
                {
                    _index++;
                    _closed = true;
                    _inbound.Writer.TryComplete();
                    continue;
                }

                if (entry.Type == ReplayEntryType.ExpectOutbound
                    && entry.Label is { } label
                    && _labelWaiters.TryGetValue(label, out var tcs))
                {
                    tcs.TrySetResult();
                }

                break;
            }
        }
    }

    private sealed class ManualPiRpcTransport(string requestIdPrefix) : IPiRpcTransport
    {
        private readonly Channel<string> _inbound = Channel.CreateUnbounded<string>();
        private bool _closed;

        public string RequestIdPrefix { get; } = requestIdPrefix;
        public bool IsClosed => _closed;
        public string StderrDiagnostics => string.Empty;
        public List<string> SentLines { get; } = [];
        public Action<string, string>? OnOutbound { get; set; }

        public void EnqueueInbound(string rawLine) => _inbound.Writer.TryWrite(rawLine);

        public ValueTask SendLineAsync(string jsonLine, CancellationToken ct)
        {
            ct.ThrowIfCancellationRequested();
            SentLines.Add(jsonLine);

            using var doc = JsonDocument.Parse(jsonLine);
            var type = doc.RootElement.GetProperty("type").GetString()!;
            var id = doc.RootElement.GetProperty("id").GetString()!;
            OnOutbound?.Invoke(type, id);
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
            _closed = true;
            _inbound.Writer.TryComplete();
            return Task.CompletedTask;
        }

        public ValueTask DisposeAsync()
        {
            _closed = true;
            _inbound.Writer.TryComplete();
            return ValueTask.CompletedTask;
        }
    }
}
