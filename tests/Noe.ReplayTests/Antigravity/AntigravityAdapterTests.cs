using System.Collections.Concurrent;
using System.Net;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Provider.Antigravity;
using Noe.Provider.Antigravity.Elicitation;
using Noe.Provider.Antigravity.Mcp;
using Noe.Provider.Antigravity.Network;
using Noe.Provider.Antigravity.Session;
using Noe.Provider.Antigravity.Transport;
using Noe.ReplayTests.Fixtures;

namespace Noe.ReplayTests.Antigravity;

public sealed partial class AntigravityAdapterTests
{
    private const string V15Fixture = "Antigravity/acp_init_and_steer_v1_5_plus.jsonl";
    private const string Pre15Fixture = "Antigravity/acp_init_and_steer_pre_1_5.jsonl";
    private const string ChildWorkFixture = "Antigravity/acp_child_work_and_swarm_events.jsonl";
    private const string ElicitationFixture = "Antigravity/acp_elicitation_form.jsonl";
    private const string McpReadinessFixture = "Antigravity/mcp_readiness_connect_rpc.json";

    private static readonly ProviderInstanceId InstanceId = new("antigravity-test");
    private static readonly ModelProfileRef Profile = new("gemini-4-neon", 1);
    private static readonly string Workspace = Path.Combine(Path.GetTempPath(), "noe-e07", "workspace");
    private static readonly string StateRoot = Path.Combine(Path.GetTempPath(), "noe-e07", "state");
    private static readonly TimeSpan ScenarioBound = TimeSpan.FromSeconds(30);

    private static readonly IReadOnlyDictionary<string, string> AmbientHost = new Dictionary<string, string>(StringComparer.Ordinal)
    {
        ["PATH"] = "/usr/local/bin:/usr/bin",
        ["LANG"] = "C.UTF-8",
        ["HOME"] = "/home/operator",
        ["GEMINI_HOME"] = "/home/operator/.gemini",
        ["ANTIGRAVITY_HOME"] = "/home/operator/.antigravity",
        ["XDG_CONFIG_HOME"] = "/home/operator/.config",
        ["TMPDIR"] = "/tmp",
        ["GEMINI_API_KEY"] = "sk-replay-redacted-gemini",
        ["GOOGLE_API_KEY"] = "sk-replay-redacted-google",
        ["GOOGLE_APPLICATION_CREDENTIALS"] = "/home/operator/adc.json",
        ["GOOGLE_GENAI_USE_VERTEXAI"] = "true",
        ["GH_TOKEN"] = "ghp_replayredacted",
        ["ANTHROPIC_API_KEY"] = "sk-replay-redacted-anthropic",
    };

    // ---------------------------------------------------------------------------------------------------------------
    // T05 fixture 1: agy 1.5.29 handshake + concurrent prompt steering
    // ---------------------------------------------------------------------------------------------------------------

    [Fact]
    public Task Replay_V15Plus_HandshakeEnablesSteer_AndSteerSendsConcurrentPrompt() => Bounded(async () =>
    {
        var fixture = FixtureLoader.LoadByRelativePath(V15Fixture);
        var transport = new ScriptedAcpTransport(fixture, Workspace);
        var factory = new QueueTransportFactory(transport);

        await using var adapter = CreateAdapter(factory, o =>
        {
            o.AuthMethod = AntigravityAuthMethods.OAuthBusiness; // 1.5.29 dropped it: falls back to oauth-personal.
            o.SystemPromptAppend = "Follow Noe repository policy.";
            o.EagerMcpServers = ["noe"];
        });

        var probe = await adapter.ProbeAsync(CancellationToken.None);
        Assert.Equal(ProbeStatus.Ready, probe.Status);
        Assert.True(probe.IsUsable);
        Assert.Equal(HarnessParity.Antigravity, adapter.Generation.Parity);
        Assert.Equal(ProviderKind.Antigravity, adapter.Generation.Kind);
        Assert.Equal("acp", adapter.Generation.Protocol);
        Assert.Equal("1.5.29", adapter.Generation.Version);
        Assert.True(probe.Capabilities.HasAll(
            ProviderCapabilities.Streaming | ProviderCapabilities.Steer | ProviderCapabilities.Interrupt | ProviderCapabilities.ToolCalls
            | ProviderCapabilities.Subagents | ProviderCapabilities.CacheTelemetry | ProviderCapabilities.Mcp | ProviderCapabilities.ResumeBySessionId));
        Assert.False(probe.Capabilities.HasFlag(ProviderCapabilities.Elicitation)); // no handler registered: not claimed.
        Assert.False(probe.Capabilities.HasFlag(ProviderCapabilities.Compact));
        Assert.Equal(probe.Capabilities, adapter.Capabilities);
        Assert.Contains(probe.Diagnostics, d => d.Contains("'oauth-personal'", StringComparison.Ordinal));
        Assert.Null(adapter.PreparedCompaction);

        // The launch spec is `agy acp` with an isolated environment: no ambient credentials, state under StateRoot.
        var spec = Assert.Single(factory.Specs);
        Assert.Equal("agy", spec.BinaryPath);
        Assert.Equal(new[] { "acp" }, spec.Arguments);
        AssertIsolatedEnvironment(spec.Environment);
        Assert.All(spec.StateDirectories, d => Assert.StartsWith(Path.GetFullPath(StateRoot), d, StringComparison.Ordinal));

        var threadId = new ThreadId("thread-agy-v15");
        var epoch = new OwnerEpoch(3);
        var session = await adapter.OpenSessionAsync(OpenRequest(threadId, epoch), CancellationToken.None);
        Assert.Equal("agy-ses-1529-01", session.NativeSessionId.Value);
        Assert.Equal(epoch, session.OwnerEpoch);
        Assert.Equal(threadId, session.ThreadId);

        var runId = new RunId("run-agy-v15");
        var events = new List<ProviderEvent>();
        await foreach (var ev in adapter.RunTurnAsync(session, Turn(runId, "Audit all provider fixtures and summarize."), CancellationToken.None))
        {
            events.Add(ev);
            if (ev is ProviderEvent.ReasoningDelta)
            {
                await adapter.SteerAsync(
                    session,
                    new SteerRequest(new CommandId("cmd-steer-v15"), "Focus only on Antigravity MCP readiness.", DeliveryMode.Steer, []),
                    CancellationToken.None);
            }
        }

        AssertFenced(events, threadId, epoch, runId);
        Assert.Collection(
            events,
            e => Assert.Equal("Starting fixture audit...", Assert.IsType<ProviderEvent.ReasoningDelta>(e).Text),
            e => Assert.Equal("Steered to Antigravity MCP readiness audit.", Assert.IsType<ProviderEvent.TextDelta>(e).Text),
            e =>
            {
                var usage = Assert.IsType<ProviderEvent.UsageUpdated>(e);
                Assert.Equal(6420 - 4096, usage.Usage.Input);
                Assert.Equal(48, usage.Usage.Output);
                Assert.Equal(4096, usage.Usage.CacheRead);
                Assert.Equal(6420 + 48, usage.Usage.Total);
                Assert.Equal(6420 + 48, usage.UsedContextTokens);
            },
            e =>
            {
                var done = Assert.IsType<ProviderEvent.TurnCompleted>(e);
                Assert.Equal(TurnStopReason.EndTurn, done.StopReason);
                Assert.Equal(4096, done.Usage.CacheRead);
            });

        transport.AssertAllEntriesConsumed();
    });

    // ---------------------------------------------------------------------------------------------------------------
    // T05 fixture 2: agy 1.4.12 (pre-1.5) refuses steering; fallback is session/cancel + a fresh session/prompt
    // ---------------------------------------------------------------------------------------------------------------

    [Fact]
    public Task Replay_Pre15_SteerIsRefusedNotFaked_AndInterruptThenNewTurnMatchesWire() => Bounded(async () =>
    {
        var fixture = FixtureLoader.LoadByRelativePath(Pre15Fixture);
        var transport = new ScriptedAcpTransport(fixture, Workspace);

        await using var adapter = CreateAdapter(new QueueTransportFactory(transport), o =>
        {
            o.AuthMethod = AntigravityAuthMethods.OAuthBusiness; // still advertised by 1.4.12.
            o.SystemPromptAppend = "Follow Noe repository policy."; // not advertised by 1.4.12: omitted.
            o.EagerMcpServers = ["noe"]; // < 1.5.26: omitted.
        });

        var probe = await adapter.ProbeAsync(CancellationToken.None);
        Assert.Equal(ProbeStatus.Ready, probe.Status);
        Assert.Equal("1.4.12", adapter.Generation.Version);
        Assert.False(probe.Capabilities.HasFlag(ProviderCapabilities.Steer));
        Assert.False(probe.Capabilities.HasFlag(ProviderCapabilities.Mcp));
        Assert.False(probe.Capabilities.HasFlag(ProviderCapabilities.Subagents));
        Assert.True(probe.Capabilities.HasAll(ProviderCapabilities.Streaming | ProviderCapabilities.Interrupt));
        Assert.Contains(probe.Diagnostics, d => d.Contains("'oauth-business'", StringComparison.Ordinal));

        var threadId = new ThreadId("thread-agy-pre15");
        var epoch = new OwnerEpoch(9);
        var session = await adapter.OpenSessionAsync(OpenRequest(threadId, epoch), CancellationToken.None);
        Assert.Equal("agy-ses-1412-01", session.NativeSessionId.Value);

        var run1 = new RunId("run-agy-pre15-1");
        var turn1 = new List<ProviderEvent>();
        AntigravityCapabilityNotSupportedException? refused = null;
        await foreach (var ev in adapter.RunTurnAsync(session, Turn(run1, "Generate full migration report."), CancellationToken.None))
        {
            turn1.Add(ev);
            if (ev is ProviderEvent.TextDelta)
            {
                refused = await Assert.ThrowsAsync<AntigravityCapabilityNotSupportedException>(() => adapter.SteerAsync(
                    session,
                    new SteerRequest(new CommandId("cmd-steer-pre15"), "Stop report; only list changed files.", DeliveryMode.Steer, []),
                    CancellationToken.None));
                await adapter.InterruptAsync(session, CancellationToken.None);
            }
        }

        Assert.NotNull(refused);
        Assert.Equal(NoeErrorCode.CapabilityNotSupported, refused.Error.Code);
        Assert.Equal(ProviderCapabilities.Steer, refused.Capability);
        Assert.IsAssignableFrom<NotSupportedException>(refused);

        AssertFenced(turn1, threadId, epoch, run1);
        Assert.Collection(
            turn1,
            e => Assert.Equal("Starting full migration report...", Assert.IsType<ProviderEvent.TextDelta>(e).Text),
            e => Assert.Equal(TurnStopReason.Interrupted, Assert.IsType<ProviderEvent.TurnCompleted>(e).StopReason));

        var run2 = new RunId("run-agy-pre15-2");
        var turn2 = await CollectAsync(adapter.RunTurnAsync(session, Turn(run2, "Stop report; only list changed files."), CancellationToken.None));
        AssertFenced(turn2, threadId, epoch, run2);
        Assert.Collection(
            turn2,
            e => Assert.Equal("Changed files: FixtureLoader.cs, FORMAT.md", Assert.IsType<ProviderEvent.TextDelta>(e).Text),
            e => Assert.Equal(TurnStopReason.EndTurn, Assert.IsType<ProviderEvent.TurnCompleted>(e).StopReason));

        transport.AssertAllEntriesConsumed();
    });

    // ---------------------------------------------------------------------------------------------------------------
    // T05 fixture 3: child work (invoke_subagent) and swarm workers
    // ---------------------------------------------------------------------------------------------------------------

    [Fact]
    public Task Replay_ChildWorkAndSwarm_EmitsSubagentSpawnedAndCompletions_WithOwnerEpochAndMonotonicSeq() => Bounded(async () =>
    {
        var fixture = FixtureLoader.LoadByRelativePath(ChildWorkFixture);
        var transport = new ScriptedAcpTransport(fixture, Workspace);
        await using var adapter = CreateAdapter(new QueueTransportFactory(transport), o => o.AdvertiseClientCapabilities = false);

        var probe = await adapter.ProbeAsync(CancellationToken.None);
        Assert.Equal(ProbeStatus.Ready, probe.Status);
        Assert.True(probe.Capabilities.HasFlag(ProviderCapabilities.Subagents));

        var threadId = new ThreadId("thread-agy-swarm");
        var staleEpoch = new OwnerEpoch(41);
        var stale = await adapter.OpenSessionAsync(OpenRequest(threadId, staleEpoch), CancellationToken.None);

        // Ownership moves to epoch 42 (thread migration). The old handle is fenced without touching the wire.
        var session = adapter.FenceOwnerEpoch(stale, new OwnerEpoch(42));
        Assert.Equal(new OwnerEpoch(42), session.OwnerEpoch);
        var staleEvents = await CollectAsync(adapter.RunTurnAsync(stale, Turn(new RunId("run-stale"), "ignored"), CancellationToken.None));
        var staleFailure = Assert.IsType<ProviderEvent.TurnFailed>(Assert.Single(staleEvents));
        Assert.Contains("OwnerEpochMismatch", staleFailure.Message, StringComparison.Ordinal);
        Assert.Equal(1, staleFailure.Sequence);
        var staleSteer = await Assert.ThrowsAsync<AntigravityAdapterException>(() => adapter.SteerAsync(
            stale, new SteerRequest(new CommandId("cmd-stale"), "x", DeliveryMode.Steer, []), CancellationToken.None));
        Assert.Equal(NoeErrorCode.StaleEpoch, staleSteer.Error.Code);
        Assert.Throws<AntigravityAdapterException>(() => adapter.FenceOwnerEpoch(session, new OwnerEpoch(42)));

        var runId = new RunId("run-agy-swarm");
        var events = await CollectAsync(adapter.RunTurnAsync(session, Turn(runId, "Spawn a researcher subagent and add a swarm worker."), CancellationToken.None));

        AssertFenced(events, threadId, new OwnerEpoch(42), runId);
        Assert.Collection(
            events,
            e =>
            {
                var started = Assert.IsType<ProviderEvent.ToolCallStarted>(e);
                Assert.Equal("tc_subagent_01", started.ToolCallId);
                Assert.Equal("invoke_subagent", started.ToolName);
                Assert.Contains("\"Role\":\"Fixture Auditor\"", started.ArgumentsJson, StringComparison.Ordinal);
            },
            e =>
            {
                var started = Assert.IsType<ProviderEvent.ToolCallStarted>(e);
                Assert.Equal("tc_swarm_add_01", started.ToolCallId);
                Assert.Equal("swarm", started.ToolName);
            },
            e =>
            {
                var spawned = Assert.IsType<ProviderEvent.SubagentSpawned>(e);
                Assert.Equal("agy-child-conv-01", spawned.ChildSessionId.Value);
                Assert.Equal("worker-1", spawned.Name);
                Assert.Null(spawned.ChildThreadId);
            },
            e =>
            {
                var completed = Assert.IsType<ProviderEvent.ToolCallCompleted>(e);
                Assert.Equal("tc_swarm_add_01", completed.ToolCallId);
                Assert.Equal(ToolCallOutcome.Succeeded, completed.Outcome);
                Assert.Contains("agy-child-conv-01", completed.ResultSummary, StringComparison.Ordinal);
            },
            e =>
            {
                var spawned = Assert.IsType<ProviderEvent.SubagentSpawned>(e);
                Assert.Equal("agy-subagent-conv-02", spawned.ChildSessionId.Value);
                Assert.Equal("Fixture Auditor", spawned.Name);
            },
            e =>
            {
                var completed = Assert.IsType<ProviderEvent.ToolCallCompleted>(e);
                Assert.Equal("tc_subagent_01", completed.ToolCallId);
                Assert.Equal("All probe vectors valid.", completed.ResultSummary);
            },
            e => Assert.StartsWith("Subagent agy-subagent-conv-02", Assert.IsType<ProviderEvent.TextDelta>(e).Text, StringComparison.Ordinal),
            e => Assert.Equal(TurnStopReason.EndTurn, Assert.IsType<ProviderEvent.TurnCompleted>(e).StopReason));

        // Child work is tracked beyond the tool call: the swarm worker outlives it, the subagent completed inside it.
        var children = adapter.GetChildWork(session);
        Assert.Collection(
            children,
            c =>
            {
                Assert.Equal("tc_subagent_01", c.ToolCallId);
                Assert.Equal(AntigravityChildWorkKind.Subagent, c.Kind);
                Assert.Equal(AntigravityChildWorkStatus.Completed, c.Status);
                Assert.Equal("agy-subagent-conv-02", c.ConversationId);
                Assert.False(c.OutlivesToolCall);
            },
            c =>
            {
                Assert.Equal("tc_swarm_add_01", c.ToolCallId);
                Assert.Equal(AntigravityChildWorkKind.SwarmWorker, c.Kind);
                Assert.Equal(AntigravityChildWorkStatus.Running, c.Status);
                Assert.Equal("gemini-4-neon", c.Model);
                Assert.True(c.OutlivesToolCall);
            });
        Assert.Throws<AntigravityAdapterException>(() => adapter.GetChildWork(stale));

        transport.AssertAllEntriesConsumed();
    });

    // ---------------------------------------------------------------------------------------------------------------
    // T05 fixture 4: elicitation form
    // ---------------------------------------------------------------------------------------------------------------

    [Fact]
    public Task Replay_ElicitationForm_RoundTripsStructuredAnswerToNeedsYouHandler() => Bounded(async () =>
    {
        var fixture = FixtureLoader.LoadByRelativePath(ElicitationFixture);
        var transport = new ScriptedAcpTransport(fixture, Workspace);
        var handler = new RecordingElicitationHandler(_ => AntigravityElicitationResponse.Accept(new Dictionary<string, AntigravityElicitationValue>
        {
            ["q1"] = AntigravityElicitationValue.Of("1"),
            ["q10"] = AntigravityElicitationValue.Of(["1", "2"]),
            ["q10_other"] = AntigravityElicitationValue.Of("deterministic sort"),
        }));
        await using var adapter = CreateAdapter(new QueueTransportFactory(transport), o => o.AdvertiseClientCapabilities = false, handler);

        var probe = await adapter.ProbeAsync(CancellationToken.None);
        Assert.True(probe.Capabilities.HasFlag(ProviderCapabilities.Elicitation));

        var threadId = new ThreadId("thread-agy-elicit");
        var epoch = new OwnerEpoch(5);
        var session = await adapter.OpenSessionAsync(OpenRequest(threadId, epoch), CancellationToken.None);
        var runId = new RunId("run-agy-elicit");
        var events = await CollectAsync(adapter.RunTurnAsync(session, Turn(runId, "Ask clarifying questions before scaffolding fixtures."), CancellationToken.None));

        AssertFenced(events, threadId, epoch, runId);
        Assert.Collection(
            events,
            e => Assert.StartsWith("Elicitation accepted", Assert.IsType<ProviderEvent.TextDelta>(e).Text, StringComparison.Ordinal),
            e => Assert.Equal(TurnStopReason.EndTurn, Assert.IsType<ProviderEvent.TurnCompleted>(e).StopReason));

        var request = Assert.Single(handler.Requests);
        Assert.Equal(threadId, request.ThreadId);
        Assert.Equal(epoch, request.OwnerEpoch);
        Assert.Equal(runId, request.RunId);
        Assert.Equal("agy-ses-elicit-01", request.NativeSessionId.Value);
        Assert.Equal("form", request.Mode);
        Assert.Equal("Please answer 2 questions.", request.Message);
        Assert.Equal(new[] { "q1", "q10", "q10_other", "q1_other" }, request.Fields.Select(f => f.Key));

        var q1 = request.Find("q1")!;
        Assert.Equal(AntigravityElicitationFieldKind.SingleSelect, q1.Kind);
        Assert.True(q1.Required);
        Assert.Equal(new[] { "1", "2" }, q1.Options.Select(o => o.Value));
        Assert.Equal("Strict validation (Recommended)", q1.Options[0].Title);
        Assert.Equal("Reject unknown fields and invalid envelopes.", q1.Options[0].Description);
        var q10 = request.Find("q10")!;
        Assert.Equal(AntigravityElicitationFieldKind.MultiSelect, q10.Kind);
        Assert.False(q10.Required);
        Assert.Equal(new[] { "Secret hygiene", "LF line endings" }, q10.Options.Select(o => o.Title));
        Assert.Equal("q1", request.Find("q1_other")!.OtherOf);
        Assert.Equal("q10", request.Find("q10_other")!.OtherOf);
        Assert.All(request.Fields, f => Assert.False(f.IsSecret));

        transport.AssertAllEntriesConsumed();
    });

    [Fact]
    public Task Replay_ElicitationForm_WithoutHandler_DeclinesByDefault() => Bounded(async () =>
    {
        var fixture = FixtureLoader.LoadByRelativePath(ElicitationFixture);
        var transport = new ScriptedAcpTransport(
            fixture,
            Workspace,
            outboundOverrides: new Dictionary<string, string>
            {
                ["elicitation.create.response"] = """{"kind":"response","method":"elicitation/create","result":{"action":"decline"}}""",
            });
        await using var adapter = CreateAdapter(new QueueTransportFactory(transport), o => o.AdvertiseClientCapabilities = false);

        var probe = await adapter.ProbeAsync(CancellationToken.None);
        Assert.False(probe.Capabilities.HasFlag(ProviderCapabilities.Elicitation));

        var session = await adapter.OpenSessionAsync(OpenRequest(new ThreadId("thread-agy-decline"), new OwnerEpoch(1)), CancellationToken.None);
        var events = await CollectAsync(adapter.RunTurnAsync(session, Turn(new RunId("run-decline"), "Ask clarifying questions before scaffolding fixtures."), CancellationToken.None));
        Assert.IsType<ProviderEvent.TurnCompleted>(events[^1]);
        transport.AssertAllEntriesConsumed();
    });

    [Fact]
    public Task Replay_ElicitationForm_InvalidAnswerIsCancelledNotForwarded() => Bounded(async () =>
    {
        var fixture = FixtureLoader.LoadByRelativePath(ElicitationFixture);
        var transport = new ScriptedAcpTransport(
            fixture,
            Workspace,
            outboundOverrides: new Dictionary<string, string>
            {
                ["elicitation.create.response"] = """{"kind":"response","method":"elicitation/create","result":{"action":"cancel"}}""",
            });
        // "3" is not a choice of q1 and q10 omits nothing required, but the answer must still be rejected as a whole.
        var handler = new RecordingElicitationHandler(_ => AntigravityElicitationResponse.Accept(new Dictionary<string, AntigravityElicitationValue>
        {
            ["q1"] = AntigravityElicitationValue.Of("3"),
        }));
        await using var adapter = CreateAdapter(new QueueTransportFactory(transport), o => o.AdvertiseClientCapabilities = false, handler);
        await adapter.ProbeAsync(CancellationToken.None);
        var session = await adapter.OpenSessionAsync(OpenRequest(new ThreadId("thread-agy-invalid"), new OwnerEpoch(1)), CancellationToken.None);
        var events = await CollectAsync(adapter.RunTurnAsync(session, Turn(new RunId("run-invalid"), "Ask clarifying questions before scaffolding fixtures."), CancellationToken.None));
        Assert.IsType<ProviderEvent.TurnCompleted>(events[^1]);
        transport.AssertAllEntriesConsumed();
    });

    [Fact]
    public Task Replay_ElicitationForm_SecretFieldValuesAreNeverLogged() => Bounded(async () =>
    {
        const string secret = "sk-replay-redacted-elicitation-0123456789";
        var fixture = FixtureLoader.LoadByRelativePath(ElicitationFixture);
        var form = fixture.Entries.Single(e => e.Label == "elicitation.create.form").Frame!.Value.GetRawText();
        var withSecret = JsonNode.Parse(form)!.AsObject();
        withSecret["params"]!["requestedSchema"]!["properties"]!["api_token"] = new JsonObject { ["type"] = "string", ["title"] = "Registry token", ["format"] = "password" };
        var expected = JsonNode.Parse(fixture.Entries.Single(e => e.Label == "elicitation.create.response").Frame!.Value.GetRawText())!.AsObject();
        expected["result"]!["content"]!["api_token"] = secret;

        var transport = new ScriptedAcpTransport(
            fixture,
            Workspace,
            inboundOverrides: new Dictionary<string, string> { ["elicitation.create.form"] = withSecret.ToJsonString() },
            outboundOverrides: new Dictionary<string, string> { ["elicitation.create.response"] = expected.ToJsonString() });
        var logger = new CapturingLogger();
        AntigravityElicitationResponse? answered = null;
        var handler = new RecordingElicitationHandler(_ => answered = AntigravityElicitationResponse.Accept(new Dictionary<string, AntigravityElicitationValue>
        {
            ["q1"] = AntigravityElicitationValue.Of("1"),
            ["q10"] = AntigravityElicitationValue.Of(["1", "2"]),
            ["q10_other"] = AntigravityElicitationValue.Of("deterministic sort"),
            ["api_token"] = AntigravityElicitationValue.Of(secret),
        }));
        await using var adapter = CreateAdapter(new QueueTransportFactory(transport), o => o.AdvertiseClientCapabilities = false, handler, logger);
        await adapter.ProbeAsync(CancellationToken.None);
        var session = await adapter.OpenSessionAsync(OpenRequest(new ThreadId("thread-agy-secret"), new OwnerEpoch(2)), CancellationToken.None);
        var events = await CollectAsync(adapter.RunTurnAsync(session, Turn(new RunId("run-secret"), "Ask clarifying questions before scaffolding fixtures."), CancellationToken.None));
        Assert.IsType<ProviderEvent.TurnCompleted>(events[^1]);
        transport.AssertAllEntriesConsumed();

        var request = Assert.Single(handler.Requests);
        Assert.True(request.Find("api_token")!.IsSecret);
        Assert.NotNull(answered);

        var logs = logger.Text;
        Assert.Contains("api_token=***", logs, StringComparison.Ordinal);
        Assert.Contains("q1=1", logs, StringComparison.Ordinal);
        Assert.Contains("q10_other=<text:18>", logs, StringComparison.Ordinal);
        Assert.DoesNotContain(secret, logs, StringComparison.Ordinal);
        Assert.DoesNotContain("deterministic sort", logs, StringComparison.Ordinal);
        Assert.DoesNotContain(secret, answered.ToString(), StringComparison.Ordinal);
        Assert.DoesNotContain(secret, AntigravityElicitationSchema.DescribeRedacted(request, answered), StringComparison.Ordinal);
        Assert.Equal("<redacted>", answered.Content!["api_token"].ToString());
    });

    // ---------------------------------------------------------------------------------------------------------------
    // T05 fixture 5: MCP readiness over Connect-RPC
    // ---------------------------------------------------------------------------------------------------------------

    [Fact]
    public async Task McpReadiness_EveryFixtureCase_SendsConnectRpcRequestAndClassifiesStates()
    {
        var fixture = FixtureLoader.LoadByRelativePath(McpReadinessFixture);
        Assert.Equal(ReplayFixtureKind.HttpProbe, fixture.Kind);
        var names = ConfiguredMcpNames(fixture);
        Assert.Equal(new[] { "noe", "myplugin_docs", "admin_disabled" }, names);
        AntigravityEndpointHelper.TryParseLanguageServerPort(LogLineSample(fixture), out var port);
        var baseUri = AntigravityEndpointHelper.BuildHttpBaseUri(IPAddress.IPv6Loopback, port);

        foreach (var probeCase in fixture.ProbeCases)
        {
            var handler = new FixtureHttpHandler(probeCase.Response);
            using var client = new AntigravityMcpReadinessClient(new AntigravityMcpReadinessOptions(), handler);
            var snapshot = await client.ProbeOnceAsync(baseUri, names, CancellationToken.None);

            var sent = Assert.Single(handler.Requests);
            Assert.Equal(probeCase.Request.Method, sent.Method);
            Assert.Equal(new Uri($"http://[::1]:{port}{probeCase.Request.Path}"), sent.Uri);
            foreach (var (header, value) in probeCase.Request.Headers)
                Assert.Equal(value, sent.Headers[header.ToLowerInvariant()]);
            Assert.Equal(NoeJson(probeCase.Request.Body!.Value.GetRawText()), NoeJson(sent.Body));

            var expected = probeCase.Expected;
            Assert.Equal(expected.GetProperty("settled").GetBoolean(), snapshot.Settled);
            Assert.Equal(expected.GetProperty("pendingServers").EnumerateArray().Select(e => e.GetString()!), snapshot.PendingServers);
            Assert.Equal(200, snapshot.HttpStatus);
        }

        // Terminal states are distinguished: READY vs ERROR (failed) vs DISABLED_BY_ADMIN.
        var settledCase = fixture.ProbeCases.Single(c => c.Name == "poll_3_all_terminal_settled");
        var settled = AntigravityMcpReadinessClient.Evaluate(Encoding.UTF8.GetBytes(settledCase.Response.Body!.Value.GetRawText()), names);
        Assert.Equal(AntigravityMcpReadinessOutcome.Settled, settled.Outcome);
        Assert.Equal(new[] { "noe" }, settled.ReadyServers);
        Assert.Equal(new[] { "myplugin_docs" }, settled.FailedServers);
        Assert.Equal(new[] { "admin_disabled" }, settled.DisabledServers);
    }

    [Fact]
    public async Task McpReadiness_PendingThenReady_SettlesOnBoundedTimeProviderSchedule()
    {
        var fixture = FixtureLoader.LoadByRelativePath(McpReadinessFixture);
        var handler = new FixtureHttpHandler([.. fixture.ProbeCases.Select(c => c.Response)]);
        var time = new AutoAdvancingTimeProvider();
        using var client = new AntigravityMcpReadinessClient(new AntigravityMcpReadinessOptions(), handler, time);

        var result = await client.WaitUntilSettledAsync(new Uri("http://127.0.0.1:43210/"), ConfiguredMcpNames(fixture), CancellationToken.None);

        Assert.Equal(AntigravityMcpReadinessOutcome.Settled, result.Outcome);
        Assert.Equal(3, result.Attempts);
        Assert.Equal(3, handler.Requests.Count);
        Assert.Equal(TimeSpan.FromMilliseconds(25 + 50), result.Elapsed); // immediate, +25 ms, +50 ms.
        Assert.Equal(new[] { "noe" }, result.LastSnapshot.ReadyServers);
    }

    [Fact]
    public async Task McpReadiness_StillPendingAtDeadline_TimesOutWithinBound()
    {
        var fixture = FixtureLoader.LoadByRelativePath(McpReadinessFixture);
        var pending = fixture.ProbeCases.Single(c => c.Name == "poll_1_initializing_not_settled").Response;
        var handler = new FixtureHttpHandler(pending) { RepeatLast = true };
        var time = new AutoAdvancingTimeProvider();
        var options = new AntigravityMcpReadinessOptions { Timeout = TimeSpan.FromSeconds(1) };
        using var client = new AntigravityMcpReadinessClient(options, handler, time);

        var result = await client.WaitUntilSettledAsync(new Uri("http://127.0.0.1:43210/"), ConfiguredMcpNames(fixture), CancellationToken.None);

        Assert.Equal(AntigravityMcpReadinessOutcome.TimedOut, result.Outcome);
        Assert.Equal(new[] { "myplugin_docs" }, result.LastSnapshot.PendingServers);
        Assert.True(result.Elapsed <= options.Timeout, $"elapsed {result.Elapsed}");
        // 1 immediate + 6 early polls (500 ms) + 2 steady polls (250 ms each) fit in 1 s.
        Assert.Equal(9, result.Attempts);
    }

    [Fact]
    public async Task McpReadiness_ProbeFailures_AreFailedNotSettled()
    {
        var names = ConfiguredMcpNames(FixtureLoader.LoadByRelativePath(McpReadinessFixture));
        var baseUri = new Uri("http://127.0.0.1:43210/");

        // HTML 200 means "not the agy language server": failed, not retryable.
        var html = new FixtureHttpHandler(HttpStatusCode.OK, "text/html", "<html>login</html>");
        using (var client = new AntigravityMcpReadinessClient(null, html, new AutoAdvancingTimeProvider()))
        {
            var result = await client.WaitUntilSettledAsync(baseUri, names, CancellationToken.None);
            Assert.Equal(AntigravityMcpReadinessOutcome.Failed, result.Outcome);
            Assert.False(result.LastSnapshot.Retryable);
            Assert.Equal(1, result.Attempts);
        }

        // Connect error (HTTP 503) is retried within the bound, then reported as failed.
        var unavailable = new FixtureHttpHandler(HttpStatusCode.ServiceUnavailable, "application/json", """{"code":"unavailable","message":"starting"}""") { RepeatLast = true };
        using (var client = new AntigravityMcpReadinessClient(new AntigravityMcpReadinessOptions { Timeout = TimeSpan.FromMilliseconds(200) }, unavailable, new AutoAdvancingTimeProvider()))
        {
            var result = await client.WaitUntilSettledAsync(baseUri, names, CancellationToken.None);
            Assert.Equal(AntigravityMcpReadinessOutcome.Failed, result.Outcome);
            Assert.Equal(503, result.LastSnapshot.HttpStatus);
            Assert.True(result.Attempts > 1);
        }

        // Malformed JSON body.
        var malformed = new FixtureHttpHandler(HttpStatusCode.OK, "application/json", """{"states":[{"spec":{}}]}""");
        using (var client = new AntigravityMcpReadinessClient(null, malformed))
        {
            var snapshot = await client.ProbeOnceAsync(baseUri, names, CancellationToken.None);
            Assert.Equal(AntigravityMcpReadinessOutcome.Failed, snapshot.Outcome);
            Assert.False(snapshot.Settled);
        }
    }

    [Fact]
    public async Task McpReadiness_RedirectIsBlockedAndNeverFollowed()
    {
        var names = ConfiguredMcpNames(FixtureLoader.LoadByRelativePath(McpReadinessFixture));
        var redirect = new FixtureHttpHandler(HttpStatusCode.TemporaryRedirect, "application/json", "{}")
        {
            Location = new Uri("http://[::1]:43211/exa.language_server_pb.LanguageServerService/GetMcpServerStates"),
        };
        using var client = new AntigravityMcpReadinessClient(null, redirect, new AutoAdvancingTimeProvider());

        var result = await client.WaitUntilSettledAsync(new Uri("http://[::1]:43210/"), names, CancellationToken.None);

        Assert.Equal(AntigravityMcpReadinessOutcome.Failed, result.Outcome);
        Assert.False(result.LastSnapshot.Retryable);
        Assert.Contains("Redirect blocked", result.LastSnapshot.Error, StringComparison.Ordinal);
        Assert.Single(redirect.Requests);

        // A handler that silently followed a redirect is detected by the changed request URI.
        var followed = new FixtureHttpHandler(HttpStatusCode.OK, "application/json", """{"states":[]}""")
        {
            RewriteRequestUri = new Uri("http://[::1]:43211/elsewhere"),
        };
        using var followingClient = new AntigravityMcpReadinessClient(null, followed);
        var snapshot = await followingClient.ProbeOnceAsync(new Uri("http://[::1]:43210/"), names, CancellationToken.None);
        Assert.Equal(AntigravityMcpReadinessOutcome.Failed, snapshot.Outcome);
        Assert.Contains("Redirect blocked", snapshot.Error, StringComparison.Ordinal);

        // Plain HTTP to a non-loopback address is refused before any request is sent.
        var never = new FixtureHttpHandler(HttpStatusCode.OK, "application/json", "{}");
        using var guarded = new AntigravityMcpReadinessClient(null, never);
        await Assert.ThrowsAsync<ArgumentException>(() => guarded.ProbeOnceAsync(new Uri("http://10.0.0.5:43210/"), names, CancellationToken.None));
        await Assert.ThrowsAsync<ArgumentException>(() => guarded.ProbeOnceAsync(new Uri("http://localhost:43210/"), names, CancellationToken.None));
        Assert.Empty(never.Requests);
    }

    // ---------------------------------------------------------------------------------------------------------------
    // Loopback endpoints, auth/state isolation, fail-closed framing, version gates, DI
    // ---------------------------------------------------------------------------------------------------------------

    [Fact]
    public void EndpointHelper_BracketsIPv6_AndRejectsNonLoopbackPlainHttpUnlessAllowed()
    {
        Assert.Equal("http://[::1]:43210/", AntigravityEndpointHelper.BuildHttpBaseUri(IPAddress.IPv6Loopback, 43210).AbsoluteUri);
        Assert.Equal("http://[::1]:43210/", AntigravityEndpointHelper.BuildHttpBaseUri("::1", 43210).AbsoluteUri);
        Assert.Equal("http://[::1]:43210/", AntigravityEndpointHelper.BuildHttpBaseUri("[::1]", 43210).AbsoluteUri);
        Assert.Equal("http://127.0.0.1:43210/", AntigravityEndpointHelper.BuildHttpBaseUri("127.0.0.1", 43210).AbsoluteUri);
        Assert.Equal("http://127.0.0.1:43210/", AntigravityEndpointHelper.BuildHttpBaseUri("::ffff:127.0.0.1", 43210).AbsoluteUri);

        var ipv6 = AntigravityEndpointHelper.BuildHttpBaseUri(IPAddress.IPv6Loopback, 43210);
        Assert.Equal(UriHostNameType.IPv6, ipv6.HostNameType);
        Assert.Equal(
            "http://[::1]:43210/exa.language_server_pb.LanguageServerService/GetMcpServerStates",
            AntigravityEndpointHelper.GetMcpServerStatesUri(ipv6).AbsoluteUri);

        Assert.Throws<ArgumentException>(() => AntigravityEndpointHelper.BuildHttpBaseUri("fd00::1", 8080));
        Assert.Equal("http://[fd00::1]:8080/", AntigravityEndpointHelper.BuildHttpBaseUri("fd00::1", 8080, allowNonLoopbackHttp: true).AbsoluteUri);
        Assert.Throws<ArgumentException>(() => AntigravityEndpointHelper.BuildHttpBaseUri("10.1.2.3", 8080));
        Assert.Throws<ArgumentException>(() => AntigravityEndpointHelper.BuildHttpBaseUri("localhost", 8080));
        Assert.Throws<ArgumentOutOfRangeException>(() => AntigravityEndpointHelper.BuildHttpBaseUri(IPAddress.Loopback, 0));
        Assert.Throws<ArgumentOutOfRangeException>(() => AntigravityEndpointHelper.BuildHttpBaseUri(IPAddress.Loopback, 65_536));

        Assert.Equal(IPAddress.IPv6Loopback, AntigravityEndpointHelper.ResolveLoopback(preferIPv6: true, osSupportsIPv6: true));
        Assert.Equal(IPAddress.Loopback, AntigravityEndpointHelper.ResolveLoopback(preferIPv6: true, osSupportsIPv6: false));
        Assert.Equal(IPAddress.Loopback, AntigravityEndpointHelper.ResolveLoopback(preferIPv6: false, osSupportsIPv6: true));
        Assert.True(AntigravityEndpointHelper.IsRedirect(HttpStatusCode.PermanentRedirect));
        Assert.False(AntigravityEndpointHelper.IsRedirect(HttpStatusCode.OK));

        var fixture = FixtureLoader.LoadByRelativePath(McpReadinessFixture);
        Assert.True(AntigravityEndpointHelper.TryParseLanguageServerPort(LogLineSample(fixture), out var port));
        Assert.Equal(43210, port);
        Assert.False(AntigravityEndpointHelper.TryParseLanguageServerPort("listening on random port at 99999 for HTTP", out _));
    }

    [Fact]
    public void EnvironmentBuilder_StripsAmbientCredentials_AndConfinesStateToStateRoot()
    {
        var isolated = AntigravityEnvironmentBuilder.Build(InstanceId, StateRoot, hostEnvironment: AmbientHost);
        AssertIsolatedEnvironment(isolated.Variables);
        Assert.Equal("/usr/local/bin:/usr/bin", isolated.Variables["PATH"]);
        Assert.Equal(InstanceId.Value, isolated.Variables["NOE_PROVIDER_INSTANCE_ID"]);
        Assert.All(isolated.StateDirectories, d => Assert.StartsWith(isolated.InstanceRoot, d, StringComparison.Ordinal));

        // A hostile instance id cannot escape the root.
        var escaped = AntigravityEnvironmentBuilder.Build(new ProviderInstanceId("../../escape"), StateRoot, hostEnvironment: AmbientHost);
        Assert.Equal(Path.Combine(Path.GetFullPath(StateRoot), "escape"), escaped.InstanceRoot);

        // Separate instances never share auth state.
        var other = AntigravityEnvironmentBuilder.Build(new ProviderInstanceId("antigravity-work"), StateRoot, hostEnvironment: AmbientHost);
        Assert.NotEqual(isolated.Variables["GEMINI_HOME"], other.Variables["GEMINI_HOME"]);

        Assert.Throws<ArgumentException>(() => AntigravityEnvironmentBuilder.Build(InstanceId, null, hostEnvironment: AmbientHost));
        Assert.Throws<ArgumentException>(() => AntigravityEnvironmentBuilder.Build(InstanceId, "relative/state", hostEnvironment: AmbientHost));
        Assert.Throws<ArgumentException>(() => AntigravityEnvironmentBuilder.Build(
            InstanceId, StateRoot, new Dictionary<string, string> { ["GEMINI_HOME"] = "/home/operator/.gemini" }, AmbientHost));
        var withOverride = AntigravityEnvironmentBuilder.Build(
            InstanceId, StateRoot, new Dictionary<string, string> { ["NO_COLOR"] = "1" }, AmbientHost);
        Assert.Equal("1", withOverride.Variables["NO_COLOR"]);

        // The OS process never inherits the host environment.
        const string ambientKey = "NOE_E07_AMBIENT_TOKEN_PROBE";
        Environment.SetEnvironmentVariable(ambientKey, "sk-replay-redacted-ambient");
        try
        {
            var startInfo = ProcessAntigravityAcpTransport.BuildStartInfo(new AntigravityAcpLaunchSpec(
                "agy", ["acp"], isolated.InstanceRoot, isolated.Variables, isolated.StateDirectories, TimeSpan.FromSeconds(1)));
            Assert.Equal("agy", startInfo.FileName);
            Assert.Equal(new[] { "acp" }, startInfo.ArgumentList);
            Assert.False(startInfo.UseShellExecute);
            Assert.False(startInfo.Environment.ContainsKey(ambientKey));
            Assert.Equal(isolated.Variables.Count, startInfo.Environment.Count);
            AssertIsolatedEnvironment(startInfo.Environment!);
        }
        finally
        {
            Environment.SetEnvironmentVariable(ambientKey, null);
        }

        Assert.Throws<ArgumentException>(() => ProcessAntigravityAcpTransport.BuildStartInfo(new AntigravityAcpLaunchSpec(
            "-agy", ["acp"], isolated.InstanceRoot, isolated.Variables, [], TimeSpan.Zero)));
    }

    [Fact]
    public async Task Probe_WithoutStateRoot_FailsClosedWithoutLaunching()
    {
        var factory = new QueueTransportFactory();
        await using var adapter = new AntigravityProviderAdapter(
            new AntigravityProviderOptions { InstanceId = InstanceId },
            factory,
            hostEnvironment: AmbientHost);

        var probe = await adapter.ProbeAsync(CancellationToken.None);

        Assert.Equal(ProbeStatus.Unreachable, probe.Status);
        Assert.Equal(ProviderCapabilities.None, probe.Capabilities);
        Assert.Empty(factory.Specs);
        await Assert.ThrowsAsync<AntigravityAdapterException>(() => adapter.OpenSessionAsync(OpenRequest(new ThreadId("t"), new OwnerEpoch(1)), CancellationToken.None));
    }

    [Theory]
    [InlineData("{not json")]
    [InlineData("[]")]
    [InlineData("""{"id":1,"result":{}}""")]
    [InlineData("""{"jsonrpc":"1.0","id":1,"result":{}}""")]
    [InlineData("""{"jsonrpc":"2.0","id":1}""")]
    public async Task MalformedInitializeFrame_FailsClosed(string line)
    {
        var transport = new ManualAcpTransport(_ => [line]);
        await using var adapter = CreateAdapter(new QueueTransportFactory(transport));

        var probe = await adapter.ProbeAsync(CancellationToken.None).WaitAsync(ScenarioBound);

        Assert.Equal(ProbeStatus.Unreachable, probe.Status);
        Assert.Equal(ProviderCapabilities.None, probe.Capabilities);
        Assert.Contains(probe.Diagnostics, d => d.Contains("failed closed", StringComparison.Ordinal) || d.Contains("ACP initialize failed", StringComparison.Ordinal));
        Assert.True(transport.IsClosed);
    }

    [Fact]
    public Task MalformedLineMidTurn_FailsTheTurnClosedAndClosesTransport() => Bounded(async () =>
    {
        var fixture = FixtureLoader.LoadByRelativePath(ChildWorkFixture);
        var transport = new ScriptedAcpTransport(
            fixture,
            Workspace,
            inboundOverrides: new Dictionary<string, string> { ["swarm.add.tool_call"] = """{"jsonrpc":"2.0","method":"session/update","params":""" });
        await using var adapter = CreateAdapter(new QueueTransportFactory(transport), o => o.AdvertiseClientCapabilities = false);
        await adapter.ProbeAsync(CancellationToken.None);
        var session = await adapter.OpenSessionAsync(OpenRequest(new ThreadId("thread-agy-malformed"), new OwnerEpoch(4)), CancellationToken.None);

        var events = await CollectAsync(adapter.RunTurnAsync(session, Turn(new RunId("run-malformed"), "Spawn a researcher subagent and add a swarm worker."), CancellationToken.None));

        Assert.Collection(
            events,
            e => Assert.Equal("tc_subagent_01", Assert.IsType<ProviderEvent.ToolCallStarted>(e).ToolCallId),
            e =>
            {
                var failed = Assert.IsType<ProviderEvent.TurnFailed>(e);
                Assert.Equal(ProviderFailureKind.Protocol, failed.Failure);
                Assert.False(failed.Retryable);
                Assert.Contains("failed closed", failed.Message, StringComparison.Ordinal);
            });
        AssertFenced(events, new ThreadId("thread-agy-malformed"), new OwnerEpoch(4), new RunId("run-malformed"));
        Assert.True(transport.IsClosed);

        // Nothing more is written to a faulted stream.
        var after = await CollectAsync(adapter.RunTurnAsync(session, Turn(new RunId("run-after"), "again"), CancellationToken.None));
        Assert.Equal(ProviderFailureKind.Protocol, Assert.IsType<ProviderEvent.TurnFailed>(Assert.Single(after)).Failure);
    });

    [Theory]
    [InlineData("1.5.0", ProbeStatus.Ready, true)]
    [InlineData("1.5.29", ProbeStatus.Ready, true)]
    [InlineData("v2.0.1", ProbeStatus.Ready, true)]
    [InlineData("1.5.0-rc.1", ProbeStatus.Ready, false)]
    [InlineData("1.4.99", ProbeStatus.Ready, false)]
    [InlineData("1.4.12", ProbeStatus.Ready, false)]
    [InlineData("nightly", ProbeStatus.Degraded, false)]
    [InlineData("1.5", ProbeStatus.Degraded, false)]
    [InlineData("1.3.9", ProbeStatus.UnsupportedVersion, false)]
    public async Task Probe_GatesSteerStrictlyOnSemver150(string version, ProbeStatus expectedStatus, bool steer)
    {
        var transport = new ManualAcpTransport(frame => frame["method"]?.GetValue<string>() == "initialize"
            ? [InitializeResult(frame["id"]!.GetValue<long>(), version)]
            : []);
        await using var adapter = CreateAdapter(new QueueTransportFactory(transport));

        var probe = await adapter.ProbeAsync(CancellationToken.None).WaitAsync(ScenarioBound);

        Assert.Equal(expectedStatus, probe.Status);
        Assert.Equal(steer, probe.Capabilities.HasFlag(ProviderCapabilities.Steer));
        Assert.Equal(steer, adapter.Capabilities.HasFlag(ProviderCapabilities.Steer));
        if (expectedStatus == ProbeStatus.UnsupportedVersion)
            Assert.Equal(ProviderCapabilities.None, probe.Capabilities);
        Assert.Equal(steer, AntigravityVersion.IsAtLeast(version, AntigravityFeatureGates.PromptSteering));
    }

    [Fact]
    public async Task Probe_RejectsNonAntigravityAgentsAndUnofferedAuth()
    {
        var other = new ManualAcpTransport(frame => [InitializeResult(frame["id"]!.GetValue<long>(), "1.5.29", agentName: "some-other-agent")]);
        await using (var adapter = CreateAdapter(new QueueTransportFactory(other)))
            Assert.Equal(ProbeStatus.NotThisProvider, (await adapter.ProbeAsync(CancellationToken.None).WaitAsync(ScenarioBound)).Status);

        var unoffered = new ManualAcpTransport(frame => [InitializeResult(frame["id"]!.GetValue<long>(), "1.5.29", authMethods: ["oauth-personal"])]);
        await using (var adapter = CreateAdapter(new QueueTransportFactory(unoffered), o => o.AuthMethod = "api-key"))
        {
            var probe = await adapter.ProbeAsync(CancellationToken.None).WaitAsync(ScenarioBound);
            Assert.Equal(ProbeStatus.Unauthenticated, probe.Status);
            Assert.DoesNotContain(unoffered.Sent, l => l.Contains("\"authenticate\"", StringComparison.Ordinal));
        }

        var rejected = new ManualAcpTransport(frame => frame["method"]?.GetValue<string>() switch
        {
            "initialize" => [InitializeResult(frame["id"]!.GetValue<long>(), "1.5.29", authMethods: ["oauth-personal"])],
            "authenticate" => [$$$"""{"jsonrpc":"2.0","id":{{{frame["id"]!.GetValue<long>()}}},"error":{"code":-32000,"message":"Authentication required"}}"""],
            _ => [],
        });
        await using (var adapter = CreateAdapter(new QueueTransportFactory(rejected)))
            Assert.Equal(ProbeStatus.Unauthenticated, (await adapter.ProbeAsync(CancellationToken.None).WaitAsync(ScenarioBound)).Status);
    }

    [Fact]
    public async Task ClientFileReads_AreConfinedToTheSessionWorkspace()
    {
        var root = Directory.CreateTempSubdirectory("noe-e07-fs-");
        try
        {
            var workspace = Directory.CreateDirectory(Path.Combine(root.FullName, "ws")).FullName;
            var outside = Path.Combine(root.FullName, "outside.txt");
            await File.WriteAllTextAsync(outside, "sk-replay-redacted-outside");
            await File.WriteAllTextAsync(Path.Combine(workspace, "notes.txt"), "one\ntwo\nthree");
            File.CreateSymbolicLink(Path.Combine(workspace, "escape.txt"), outside);

            var transport = new ManualAcpTransport(frame => frame["method"]?.GetValue<string>() switch
            {
                "initialize" => [InitializeResult(frame["id"]!.GetValue<long>(), "1.5.29")],
                "session/new" => [$$$"""{"jsonrpc":"2.0","id":{{{frame["id"]!.GetValue<long>()}}},"result":{"sessionId":"agy-ses-fs"}}"""],
                _ => [],
            });
            await using var adapter = CreateAdapter(new QueueTransportFactory(transport));
            await adapter.ProbeAsync(CancellationToken.None);
            await adapter.OpenSessionAsync(OpenRequest(new ThreadId("thread-fs"), new OwnerEpoch(1), workspace), CancellationToken.None);

            async Task<JsonObject> ReadAsync(string id, string path, string extra = "")
            {
                transport.Inject($$$"""{"jsonrpc":"2.0","id":"{{{id}}}","method":"fs/read_text_file","params":{"sessionId":"agy-ses-fs","path":{{{JsonSerializer.Serialize(path)}}}{{{extra}}}}}""");
                return await transport.WaitForResponseAsync(id).WaitAsync(ScenarioBound);
            }

            var ok = await ReadAsync("r1", Path.Combine(workspace, "notes.txt"), ""","line":2,"limit":1""");
            Assert.Equal("two", ok["result"]!["content"]!.GetValue<string>());

            var traversal = await ReadAsync("r2", Path.Combine(workspace, "..", "outside.txt"));
            Assert.Equal(-32602, traversal["error"]!["code"]!.GetValue<int>());

            var link = await ReadAsync("r3", Path.Combine(workspace, "escape.txt"));
            Assert.Equal(-32602, link["error"]!["code"]!.GetValue<int>());
            Assert.DoesNotContain("sk-replay-redacted-outside", link.ToJsonString(), StringComparison.Ordinal);

            transport.Inject("""{"jsonrpc":"2.0","id":"r4","method":"terminal/create","params":{"sessionId":"agy-ses-fs","command":"sh"}}""");
            var terminal = await transport.WaitForResponseAsync("r4").WaitAsync(ScenarioBound);
            Assert.Equal(-32601, terminal["error"]!["code"]!.GetValue<int>());

            transport.Inject("""{"jsonrpc":"2.0","id":"r5","method":"session/request_permission","params":{"sessionId":"agy-ses-fs","toolCall":{"toolCallId":"t1"},"options":[]}}""");
            var permission = await transport.WaitForResponseAsync("r5").WaitAsync(ScenarioBound);
            Assert.Equal("cancelled", permission["result"]!["outcome"]!["outcome"]!.GetValue<string>());

            transport.Inject("""{"jsonrpc":"2.0","id":"r6","method":"session/request_permission","params":{"sessionId":"agy-ses-fs","toolCall":{"toolCallId":"t2"},"options":[{"optionId":"allow","name":"Allow","kind":"allow_once"},{"optionId":"deny","name":"Deny","kind":"reject_once"}]}}""");
            var rejected = await transport.WaitForResponseAsync("r6").WaitAsync(ScenarioBound);
            Assert.Equal("selected", rejected["result"]!["outcome"]!["outcome"]!.GetValue<string>());
            Assert.Equal("deny", rejected["result"]!["outcome"]!["optionId"]!.GetValue<string>());
        }
        finally
        {
            root.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task UnsupportedOperations_AreExplicitCapabilityRefusals()
    {
        await using var adapter = CreateAdapter(new QueueTransportFactory());
        var session = new ProviderSession(InstanceId, adapter.Generation, new ThreadId("t"), new OwnerEpoch(1), new ProviderThreadId("s"), null, DateTimeOffset.UnixEpoch);

        var compact = await Assert.ThrowsAsync<AntigravityCapabilityNotSupportedException>(() =>
            adapter.CompactAsync(session, new CompactionRequest(CompactionMode.Native, CompactionTrigger.Manual, null, null, null), CancellationToken.None));
        Assert.Equal(ProviderCapabilities.Compact, compact.Capability);
        var fork = await Assert.ThrowsAsync<AntigravityCapabilityNotSupportedException>(() =>
            adapter.ForkAsync(session, new ForkRequest(null, new ThreadId("t2"), null, null, true), CancellationToken.None));
        Assert.Equal(ProviderCapabilities.Fork, fork.Capability);
        // Unprobed adapter claims nothing and refuses steering.
        Assert.Equal(ProviderCapabilities.None, adapter.Capabilities);
        await Assert.ThrowsAsync<AntigravityCapabilityNotSupportedException>(() =>
            adapter.SteerAsync(session, new SteerRequest(new CommandId("c"), "m", DeliveryMode.Steer, []), CancellationToken.None));
    }

    [Fact]
    public async Task AddNoeAntigravityProvider_RegistersKeyedAndDefaultAdapter()
    {
        var services = new ServiceCollection();
        services.AddNoeAntigravityProvider(o =>
        {
            o.InstanceId = new ProviderInstanceId("antigravity-di");
            o.StateRoot = StateRoot;
        });
        await using var provider = services.BuildServiceProvider();

        var adapter = provider.GetRequiredService<AntigravityProviderAdapter>();
        Assert.Equal("antigravity-di", adapter.InstanceId.Value);
        Assert.Same(adapter, provider.GetRequiredKeyedService<INoeProviderAdapter>(NoeAntigravityProviderServiceCollectionExtensions.ServiceKey));
        Assert.Same(adapter, provider.GetRequiredService<INoeProviderAdapter>());
        Assert.IsType<AntigravityMcpReadinessClient>(provider.GetRequiredService<IMcpReadinessClient>());
        Assert.IsType<ProcessAntigravityAcpTransportFactory>(provider.GetRequiredService<IAntigravityAcpTransportFactory>());
    }

    [Fact]
    public void AntigravityVersion_ParsesStrictSemverWithPreReleasePrecedence()
    {
        Assert.Equal(new AntigravityVersion(1, 5, 29, null), AntigravityVersion.Parse("1.5.29"));
        Assert.Equal(new AntigravityVersion(1, 5, 0, "rc.1"), AntigravityVersion.Parse("v1.5.0-rc.1+build.7"));
        Assert.True(AntigravityVersion.Parse("1.5.0-rc.1") < AntigravityVersion.Parse("1.5.0"));
        Assert.True(AntigravityVersion.Parse("1.10.0") > AntigravityVersion.Parse("1.9.9"));
        Assert.False(AntigravityVersion.TryParse("1.5", out _));
        Assert.False(AntigravityVersion.TryParse("01.5.0", out _));
        Assert.False(AntigravityVersion.TryParse("1.5.x", out _));
        Assert.False(AntigravityVersion.TryParse(null, out _));
    }

    // ---------------------------------------------------------------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------------------------------------------------------------

    private static AntigravityProviderAdapter CreateAdapter(
        IAntigravityAcpTransportFactory factory,
        Action<AntigravityProviderOptions>? configure = null,
        IAntigravityElicitationHandler? elicitationHandler = null,
        ILogger<AntigravityProviderAdapter>? logger = null)
    {
        var options = new AntigravityProviderOptions
        {
            InstanceId = InstanceId,
            StateRoot = StateRoot,
            RpcResponseTimeout = TimeSpan.FromSeconds(10),
            AwaitMcpReadinessOnOpen = false,
        };
        configure?.Invoke(options);
        return new AntigravityProviderAdapter(options, factory, mcpReadinessClient: null, elicitationHandler, TimeProvider.System, logger, AmbientHost);
    }

    private static OpenSessionRequest OpenRequest(ThreadId threadId, OwnerEpoch epoch, string? workspace = null) => new(
        threadId,
        epoch,
        new ProjectId("project-noe"),
        workspace ?? Workspace,
        Profile,
        SandboxId: null,
        EnvironmentRef: null,
        GrantRef: null,
        McpServers: [],
        Skills: [],
        ResumeToken: null);

    private static TurnRequest Turn(RunId runId, string prompt) => new(
        runId,
        new CommandId($"cmd-{runId.Value}"),
        prompt,
        Attachments: [],
        Delivery: DeliveryMode.Steer,
        Profile: Profile,
        Budget: TurnBudget.Unbounded,
        Foreground: true);

    private static async Task<List<ProviderEvent>> CollectAsync(IAsyncEnumerable<ProviderEvent> events)
    {
        var list = new List<ProviderEvent>();
        await foreach (var ev in events)
            list.Add(ev);
        return list;
    }

    private static async Task Bounded(Func<Task> scenario) => await scenario().WaitAsync(ScenarioBound);

    private static void AssertFenced(IReadOnlyList<ProviderEvent> events, ThreadId threadId, OwnerEpoch epoch, RunId runId)
    {
        Assert.NotEmpty(events);
        long previous = 0;
        foreach (var ev in events)
        {
            Assert.Equal(InstanceId, ev.InstanceId);
            Assert.True(ev.IsOwnedBy(threadId, epoch), $"{ev.GetType().Name} not owned by ({threadId}, {epoch})");
            Assert.Equal(runId, ev.RunId);
            Assert.Equal(previous + 1, ev.Sequence);
            previous = ev.Sequence;
        }
    }

    private static void AssertIsolatedEnvironment(IEnumerable<KeyValuePair<string, string?>> environment)
    {
        var env = environment.ToDictionary(kv => kv.Key, kv => kv.Value ?? string.Empty, StringComparer.Ordinal);
        foreach (var key in new[] { "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_GENAI_USE_VERTEXAI", "GH_TOKEN", "ANTHROPIC_API_KEY" })
            Assert.False(env.ContainsKey(key), $"ambient '{key}' leaked into the agy environment");
        Assert.DoesNotContain(env.Values, v => v.Contains("sk-replay-redacted", StringComparison.Ordinal) || v.Contains("/home/operator", StringComparison.Ordinal));

        var root = Path.GetFullPath(StateRoot);
        foreach (var key in new[] { "HOME", "GEMINI_HOME", "ANTIGRAVITY_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "TMPDIR" })
            Assert.StartsWith(root + Path.DirectorySeparatorChar, env[key], StringComparison.Ordinal);
    }

    private static void AssertIsolatedEnvironment(IReadOnlyDictionary<string, string> environment) =>
        AssertIsolatedEnvironment(environment.Select(kv => new KeyValuePair<string, string?>(kv.Key, kv.Value)));

    private static IReadOnlyList<string> ConfiguredMcpNames(ReplayFixture fixture) =>
        [.. fixture.Metadata!.Value.GetProperty("configuredMcpNames").EnumerateArray().Select(e => e.GetString()!)];

    private static string LogLineSample(ReplayFixture fixture) =>
        fixture.Metadata!.Value.GetProperty("logLineSample").GetString()!;

    private static string NoeJson(string json) => Noe.Primitives.Serialization.NoeJsonConventions.Canonicalize(json);

    private static string InitializeResult(long id, string version, string agentName = "antigravity", string[]? authMethods = null)
    {
        var result = new JsonObject
        {
            ["protocolVersion"] = 2,
            ["agentInfo"] = new JsonObject { ["name"] = agentName, ["version"] = version },
            ["agentCapabilities"] = new JsonObject { ["loadSession"] = true },
        };
        if (authMethods is not null)
        {
            var methods = new JsonArray();
            foreach (var method in authMethods)
                methods.Add((JsonNode?)new JsonObject { ["id"] = method, ["name"] = method });
            result["authMethods"] = methods;
        }

        return new JsonObject { ["jsonrpc"] = "2.0", ["id"] = id, ["result"] = result }.ToJsonString();
    }

    /// <summary>
    /// Replays a T05 ACP transcript. Fixture frames are abstract (<c>kind</c> + <c>method</c>, no ids); this fake maps
    /// them to and from real JSON-RPC 2.0 lines: outbound requests are remembered by id, inbound responses are bound to
    /// the most recent outstanding request of the same method (so a 1.5 steer answer resolves before the initial
    /// prompt), and agent requests get synthetic ids whose answers are mapped back for comparison. Placeholders
    /// <c>&lt;workspace&gt;</c>, <c>&lt;any&gt;</c> and <c>&lt;string&gt;</c> are honoured.
    /// </summary>
    private sealed class ScriptedAcpTransport : IAntigravityAcpTransport
    {
        private readonly ReplayFixture _fixture;
        private readonly string _workspace;
        private readonly IReadOnlyDictionary<string, string> _inboundOverrides;
        private readonly IReadOnlyDictionary<string, string> _outboundOverrides;
        private readonly Channel<string> _inbound = Channel.CreateUnbounded<string>();
        private readonly Lock _gate = new();
        private readonly List<(long Id, string Method)> _clientRequests = [];
        private readonly Dictionary<long, string> _agentRequests = [];
        private long _nextAgentId = 1000;
        private int _index;
        private string? _mismatch;

        public ScriptedAcpTransport(
            ReplayFixture fixture,
            string workspace,
            IReadOnlyDictionary<string, string>? inboundOverrides = null,
            IReadOnlyDictionary<string, string>? outboundOverrides = null)
        {
            Assert.Equal("antigravity", fixture.Harness);
            Assert.Equal("acp.ndjson-jsonrpc", fixture.Protocol);
            _fixture = fixture;
            _workspace = Path.GetFullPath(workspace);
            _inboundOverrides = inboundOverrides ?? new Dictionary<string, string>();
            _outboundOverrides = outboundOverrides ?? new Dictionary<string, string>();
            lock (_gate)
                EmitLeadingLocked();
        }

        public bool IsClosed { get; private set; }

        public string StderrDiagnostics => string.Empty;

        public ValueTask SendLineAsync(string jsonLine, CancellationToken ct)
        {
            ct.ThrowIfCancellationRequested();
            lock (_gate)
            {
                if (IsClosed)
                    throw new IOException("Replay transport is closed.");
                var wire = JsonNode.Parse(jsonLine)!.AsObject();
                Assert.Equal("2.0", wire["jsonrpc"]!.GetValue<string>());
                var actual = ToAbstract(wire);

                if (_index >= _fixture.Entries.Count || _fixture.Entries[_index].Type != ReplayEntryType.ExpectOutbound)
                    return Fail($"Unexpected outbound frame at entry {_index}: {actual.ToJsonString()}");

                var entry = _fixture.Entries[_index];
                var expectedText = entry.Label is { } label && _outboundOverrides.TryGetValue(label, out var overridden)
                    ? overridden
                    : entry.Frame!.Value.GetRawText();
                using var expected = JsonDocument.Parse(expectedText);
                using var actualDoc = JsonDocument.Parse(actual.ToJsonString());
                if (!Matches(expected.RootElement, actualDoc.RootElement, "$", out var where))
                    return Fail($"Outbound mismatch at '{entry.Label}' ({where}).\nExpected: {expectedText}\nActual:   {actual.ToJsonString()}");

                _index++;
                EmitLeadingLocked();
            }

            return ValueTask.CompletedTask;
        }

        public async IAsyncEnumerable<string> ReadLinesAsync([EnumeratorCancellation] CancellationToken ct)
        {
            await foreach (var line in _inbound.Reader.ReadAllAsync(ct))
                yield return line;
        }

        public Task CloseAsync(CancellationToken ct = default)
        {
            IsClosed = true;
            _inbound.Writer.TryComplete();
            return Task.CompletedTask;
        }

        public ValueTask DisposeAsync()
        {
            IsClosed = true;
            _inbound.Writer.TryComplete();
            return ValueTask.CompletedTask;
        }

        public void AssertAllEntriesConsumed()
        {
            lock (_gate)
            {
                Assert.Null(_mismatch);
                Assert.Equal(_fixture.Entries.Count, _index);
            }
        }

        private ValueTask Fail(string message)
        {
            _mismatch = $"[{_fixture.RelativePath}] {message}";
            IsClosed = true;
            _inbound.Writer.TryComplete();
            throw new Xunit.Sdk.XunitException(_mismatch);
        }

        private JsonObject ToAbstract(JsonObject wire)
        {
            if (wire["method"] is { } method)
            {
                var name = method.GetValue<string>();
                var frame = new JsonObject { ["kind"] = wire["id"] is null ? "notification" : "request", ["method"] = name };
                if (wire["params"] is { } p)
                    frame["params"] = p.DeepClone();
                if (wire["id"] is { } id)
                    _clientRequests.Add((id.GetValue<long>(), name));
                return frame;
            }

            var answeredId = wire["id"]!.GetValue<long>();
            Assert.True(_agentRequests.Remove(answeredId, out var answeredMethod), $"Response to unknown agent request {answeredId}.");
            var response = new JsonObject { ["kind"] = "response", ["method"] = answeredMethod };
            if (wire["result"] is { } result)
                response["result"] = result.DeepClone();
            if (wire["error"] is { } error)
                response["error"] = error.DeepClone();
            return response;
        }

        private void EmitLeadingLocked()
        {
            while (_index < _fixture.Entries.Count)
            {
                var entry = _fixture.Entries[_index];
                if (entry.Type == ReplayEntryType.RuntimeExit)
                {
                    _index++;
                    IsClosed = true;
                    _inbound.Writer.TryComplete();
                    continue;
                }

                if (entry.Type != ReplayEntryType.EmitInbound)
                    return;

                _index++;
                var text = entry.Label is { } label && _inboundOverrides.TryGetValue(label, out var overridden)
                    ? overridden
                    : entry.Frame!.Value.GetRawText();
                JsonObject? frame = null;
                try
                {
                    frame = JsonNode.Parse(text) as JsonObject;
                }
                catch (JsonException)
                {
                }

                if (frame?["kind"] is null)
                {
                    _inbound.Writer.TryWrite(text); // raw (possibly malformed) line injected by a test.
                    continue;
                }

                _inbound.Writer.TryWrite(ToWire(frame).ToJsonString());
            }
        }

        private JsonObject ToWire(JsonObject frame)
        {
            var kind = frame["kind"]!.GetValue<string>();
            var method = frame["method"]!.GetValue<string>();
            var wire = new JsonObject { ["jsonrpc"] = "2.0" };
            switch (kind)
            {
                case "request":
                    var id = _nextAgentId++;
                    _agentRequests[id] = method;
                    wire["id"] = id;
                    wire["method"] = method;
                    wire["params"] = frame["params"]?.DeepClone();
                    break;
                case "notification":
                    wire["method"] = method;
                    wire["params"] = frame["params"]?.DeepClone();
                    break;
                case "response":
                    int at = _clientRequests.FindLastIndex(r => r.Method == method);
                    Assert.True(at >= 0, $"Inbound response for '{method}' without an outstanding request.");
                    wire["id"] = _clientRequests[at].Id;
                    _clientRequests.RemoveAt(at);
                    if (frame["result"] is { } result)
                        wire["result"] = result.DeepClone();
                    if (frame["error"] is { } error)
                        wire["error"] = error.DeepClone();
                    break;
                default:
                    throw new Xunit.Sdk.XunitException($"Unknown fixture frame kind '{kind}'.");
            }

            return wire;
        }

        private bool Matches(JsonElement expected, JsonElement actual, string path, out string? where)
        {
            where = null;
            if (expected.ValueKind == JsonValueKind.String)
            {
                var text = expected.GetString();
                switch (text)
                {
                    case "<any>":
                        return true;
                    case "<string>":
                        if (actual.ValueKind == JsonValueKind.String && actual.GetString()!.Length > 0)
                            return true;
                        break;
                    case "<workspace>" or "<work>":
                        if (actual.ValueKind == JsonValueKind.String && actual.GetString() == _workspace)
                            return true;
                        break;
                    default:
                        if (actual.ValueKind == JsonValueKind.String && actual.GetString() == text)
                            return true;
                        break;
                }

                where = path;
                return false;
            }

            if (expected.ValueKind != actual.ValueKind)
            {
                where = $"{path} kind {expected.ValueKind} != {actual.ValueKind}";
                return false;
            }

            switch (expected.ValueKind)
            {
                case JsonValueKind.Object:
                    var expectedNames = expected.EnumerateObject().Select(p => p.Name).Order(StringComparer.Ordinal).ToArray();
                    var actualNames = actual.EnumerateObject().Select(p => p.Name).Order(StringComparer.Ordinal).ToArray();
                    if (!expectedNames.SequenceEqual(actualNames))
                    {
                        where = $"{path} keys [{string.Join(',', expectedNames)}] != [{string.Join(',', actualNames)}]";
                        return false;
                    }

                    foreach (var property in expected.EnumerateObject())
                    {
                        if (!Matches(property.Value, actual.GetProperty(property.Name), $"{path}.{property.Name}", out where))
                            return false;
                    }

                    return true;
                case JsonValueKind.Array:
                    if (expected.GetArrayLength() != actual.GetArrayLength())
                    {
                        where = $"{path} length";
                        return false;
                    }

                    for (int i = 0; i < expected.GetArrayLength(); i++)
                    {
                        if (!Matches(expected[i], actual[i], $"{path}[{i}]", out where))
                            return false;
                    }

                    return true;
                case JsonValueKind.Number:
                    if (expected.GetDecimal() == actual.GetDecimal())
                        return true;
                    where = path;
                    return false;
                default:
                    return true; // true/false/null with equal kinds.
            }
        }
    }

    /// <summary>A hand-driven agent for edge cases (malformed frames, version matrix, agent → client requests).</summary>
    private sealed class ManualAcpTransport(Func<JsonObject, IEnumerable<string>> respond) : IAntigravityAcpTransport
    {
        private readonly Channel<string> _inbound = Channel.CreateUnbounded<string>();
        private readonly ConcurrentDictionary<string, TaskCompletionSource<JsonObject>> _responses = new(StringComparer.Ordinal);

        public ConcurrentQueue<string> Sent { get; } = new();

        public bool IsClosed { get; private set; }

        public string StderrDiagnostics { get; init; } = string.Empty;

        public void Inject(string line) => _inbound.Writer.TryWrite(line);

        public Task<JsonObject> WaitForResponseAsync(string id) =>
            _responses.GetOrAdd(id, _ => new TaskCompletionSource<JsonObject>(TaskCreationOptions.RunContinuationsAsynchronously)).Task;

        public ValueTask SendLineAsync(string jsonLine, CancellationToken ct)
        {
            if (IsClosed)
                throw new IOException("closed");
            Sent.Enqueue(jsonLine);
            var frame = JsonNode.Parse(jsonLine)!.AsObject();
            if (frame["method"] is null)
            {
                var id = frame["id"]!.ToJsonString().Trim('"');
                _responses.GetOrAdd(id, _ => new TaskCompletionSource<JsonObject>(TaskCreationOptions.RunContinuationsAsynchronously)).TrySetResult(frame);
                return ValueTask.CompletedTask;
            }

            foreach (var reply in respond(frame))
                _inbound.Writer.TryWrite(reply);
            return ValueTask.CompletedTask;
        }

        public async IAsyncEnumerable<string> ReadLinesAsync([EnumeratorCancellation] CancellationToken ct)
        {
            await foreach (var line in _inbound.Reader.ReadAllAsync(ct))
                yield return line;
        }

        public Task CloseAsync(CancellationToken ct = default)
        {
            IsClosed = true;
            _inbound.Writer.TryComplete();
            return Task.CompletedTask;
        }

        public ValueTask DisposeAsync()
        {
            IsClosed = true;
            _inbound.Writer.TryComplete();
            return ValueTask.CompletedTask;
        }
    }

    private sealed class QueueTransportFactory(params IAntigravityAcpTransport[] transports) : IAntigravityAcpTransportFactory
    {
        private readonly Queue<IAntigravityAcpTransport> _transports = new(transports);

        public List<AntigravityAcpLaunchSpec> Specs { get; } = [];

        public Task<IAntigravityAcpTransport> StartAsync(AntigravityAcpLaunchSpec spec, CancellationToken ct)
        {
            Specs.Add(spec);
            return _transports.TryDequeue(out var transport)
                ? Task.FromResult(transport)
                : throw new InvalidOperationException("No scripted transport left.");
        }
    }

    private sealed class RecordingElicitationHandler(Func<AntigravityElicitationRequest, AntigravityElicitationResponse> answer) : IAntigravityElicitationHandler
    {
        public ConcurrentQueue<AntigravityElicitationRequest> Requests { get; } = new();

        public Task<AntigravityElicitationResponse> HandleAsync(AntigravityElicitationRequest request, CancellationToken ct)
        {
            Requests.Enqueue(request);
            return Task.FromResult(answer(request));
        }
    }

    private sealed class CapturingLogger : ILogger<AntigravityProviderAdapter>
    {
        private readonly ConcurrentQueue<string> _lines = new();

        public string Text => string.Join('\n', _lines);

        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(LogLevel logLevel, Microsoft.Extensions.Logging.EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
        {
            var structured = state is IEnumerable<KeyValuePair<string, object?>> pairs
                ? string.Join(';', pairs.Select(p => $"{p.Key}={p.Value}"))
                : string.Empty;
            _lines.Enqueue($"{logLevel}: {formatter(state, exception)} | {structured}");
        }
    }

    /// <summary>Serves recorded http_probe responses in order and records every request it receives.</summary>
    private sealed class FixtureHttpHandler : HttpMessageHandler
    {
        private readonly Queue<(HttpStatusCode Status, string ContentType, string Body)> _responses = new();
        private (HttpStatusCode Status, string ContentType, string Body) _last;

        public FixtureHttpHandler(params ReplayHttpResponse[] responses)
        {
            foreach (var response in responses)
            {
                var body = response.Body is { ValueKind: JsonValueKind.String } s ? s.GetString()! : response.Body?.GetRawText() ?? string.Empty;
                _responses.Enqueue(((HttpStatusCode)response.Status, response.ContentType ?? "application/json", body));
            }
        }

        public FixtureHttpHandler(HttpStatusCode status, string contentType, string body) =>
            _responses.Enqueue((status, contentType, body));

        public bool RepeatLast { get; init; }

        public Uri? Location { get; init; }

        public Uri? RewriteRequestUri { get; init; }

        public List<(string Method, Uri Uri, Dictionary<string, string> Headers, string Body)> Requests { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var headers = request.Headers.Concat(request.Content?.Headers ?? Enumerable.Empty<KeyValuePair<string, IEnumerable<string>>>())
                .ToDictionary(h => h.Key.ToLowerInvariant(), h => string.Join(",", h.Value), StringComparer.Ordinal);
            if (headers.TryGetValue("content-type", out var contentType))
                headers["content-type"] = contentType.Split(';')[0].Trim();
            var body = request.Content is null ? string.Empty : await request.Content.ReadAsStringAsync(cancellationToken);
            lock (Requests)
                Requests.Add((request.Method.Method, request.RequestUri!, headers, body));

            (HttpStatusCode Status, string ContentType, string Body) next;
            lock (_responses)
            {
                if (_responses.TryDequeue(out var dequeued))
                    _last = dequeued;
                else if (!RepeatLast)
                    throw new Xunit.Sdk.XunitException("No recorded HTTP response left.");
                next = _last;
            }

            var response = new HttpResponseMessage(next.Status)
            {
                Content = new StringContent(next.Body, Encoding.UTF8, next.ContentType),
                RequestMessage = RewriteRequestUri is null ? request : new HttpRequestMessage(request.Method, RewriteRequestUri),
            };
            if (Location is not null)
                response.Headers.Location = Location;
            return response;
        }
    }

    /// <summary>Virtual clock: every timer fires immediately after advancing time by its due time.</summary>
    private sealed class AutoAdvancingTimeProvider : TimeProvider
    {
        private long _ticks;

        public override long TimestampFrequency => TimeSpan.TicksPerSecond;

        public override long GetTimestamp() => Interlocked.Read(ref _ticks);

        public override DateTimeOffset GetUtcNow() => DateTimeOffset.UnixEpoch.AddTicks(Interlocked.Read(ref _ticks));

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            if (dueTime != Timeout.InfiniteTimeSpan)
            {
                Interlocked.Add(ref _ticks, Math.Max(0, dueTime.Ticks));
                ThreadPool.QueueUserWorkItem(_ => callback(state));
            }

            return new NoopTimer();
        }

        private sealed class NoopTimer : ITimer
        {
            public bool Change(TimeSpan dueTime, TimeSpan period) => true;

            public void Dispose()
            {
            }

            public ValueTask DisposeAsync() => ValueTask.CompletedTask;
        }
    }
}
