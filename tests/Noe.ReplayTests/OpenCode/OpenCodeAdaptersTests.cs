using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Provider.OpenCode;
using Noe.Provider.OpenCode.Lifecycle;
using Noe.Provider.OpenCode.Probe;
using Noe.Provider.OpenCode.V1;
using Noe.Provider.OpenCode.V2;
using Noe.ReplayTests.Fixtures;

namespace Noe.ReplayTests.OpenCode;

public sealed class OpenCodeAdaptersTests
{
    private const string BaseUrl = "http://127.0.0.1:4096";
    private const string FixturePassword = "replay-password";

    // -------------------------------------------------------------------------
    // 1. Factory selection & version_probe_v1_v2_and_html_trap.json
    // -------------------------------------------------------------------------

    [Fact]
    public async Task Factory_FixtureDriven_SelectsV1_ForV1ServerAfterSkippingHtmlApiInfoTrap()
    {
        var fixture = FixtureLoader.LoadByRelativePath("OpenCode/version_probe_v1_v2_and_html_trap.json");
        var v1ApiInfoTrap = GetProbeCase(fixture, "v1_api_info_fake_html_200_trap");
        var v1GlobalHealth = GetProbeCase(fixture, "v1_global_health_valid_json");

        var requestedPaths = new ConcurrentQueue<string>();
        var handler = new DelegateHttpMessageHandler((req, _) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            requestedPaths.Enqueue(path);
            return Task.FromResult(path switch
            {
                "/api/info" => CreateProbeResponse(v1ApiInfoTrap.Response),
                "/global/health" => CreateProbeResponse(v1GlobalHealth.Response),
                _ => CreateResponse(HttpStatusCode.NotFound, "text/plain", "not found"),
            });
        });

        var factory = new OpenCodeProviderFactory(() => handler);
        var instanceId = new ProviderInstanceId("opencode-v1-test");
        var adapter = await factory.CreateForInstanceAsync(instanceId, BaseUrl, FixturePassword);

        await using var disposable = Assert.IsAssignableFrom<IAsyncDisposable>(adapter);
        var v1Adapter = Assert.IsType<OpenCodeV1Adapter>(adapter);

        Assert.Equal(instanceId, v1Adapter.InstanceId);
        Assert.Equal(ProviderKind.OpenCode, v1Adapter.Generation.Kind);
        Assert.Equal(HarnessParity.OpenCodeV1, v1Adapter.Generation.Parity);
        Assert.Equal("http-sse", v1Adapter.Generation.Protocol);
        Assert.Equal("1.18.32", v1Adapter.Generation.Version);
        Assert.NotNull(v1Adapter.PreparedCompaction);
        Assert.True(v1Adapter.Capabilities.HasFlag(ProviderCapabilities.PreparedCompaction));
        Assert.False(v1Adapter.Capabilities.HasFlag(ProviderCapabilities.NativeAsyncCompaction));
        Assert.Equal(["/api/info", "/global/health"], requestedPaths.ToArray());

        var probeResult = await v1Adapter.ProbeAsync(CancellationToken.None);
        Assert.True(probeResult.IsUsable);
        Assert.Equal(ProbeStatus.Ready, probeResult.Status);
        Assert.Equal(HarnessParity.OpenCodeV1, probeResult.Generation!.Parity);
    }

    [Fact]
    public async Task Factory_FixtureDriven_SelectsV2_AndRejectsHtmlTrapUnauthorizedAndMissingPid()
    {
        var fixture = FixtureLoader.LoadByRelativePath("OpenCode/version_probe_v1_v2_and_html_trap.json");
        var v2Valid = GetProbeCase(fixture, "v2_api_info_valid_json");
        var v2HtmlTrap = GetProbeCase(fixture, "v2_global_health_fake_html_200_trap");
        var v1HtmlTrap = GetProbeCase(fixture, "v1_api_info_fake_html_200_trap");
        var v2Unauth = GetProbeCase(fixture, "v2_unauthorized_json_401");
        var v2MissingPid = GetProbeCase(fixture, "v2_api_info_missing_pid_rejected");

        // Valid v2 2.0.18 -> selects OpenCodeV2Adapter with SupportsV2NativeBackgroundCompaction = false.
        var v2Handler = new DelegateHttpMessageHandler((req, _) => Task.FromResult(
            req.RequestUri!.AbsolutePath == "/api/info"
                ? CreateProbeResponse(v2Valid.Response)
                : CreateProbeResponse(v2HtmlTrap.Response)));

        var v2Factory = new OpenCodeProviderFactory(() => v2Handler);
        var adapter = await v2Factory.CreateForInstanceAsync(new ProviderInstanceId("opencode-v2-2018"), BaseUrl, FixturePassword);
        await using (Assert.IsAssignableFrom<IAsyncDisposable>(adapter))
        {
            var v2Adapter = Assert.IsType<OpenCodeV2Adapter>(adapter);
            Assert.Equal(HarnessParity.OpenCodeV2, v2Adapter.Generation.Parity);
            Assert.Equal("http-sse", v2Adapter.Generation.Protocol);
            Assert.Equal("2.0.18", v2Adapter.Generation.Version);
            Assert.False(v2Adapter.SupportsV2NativeBackgroundCompaction);
            Assert.False(v2Adapter.Capabilities.HasFlag(ProviderCapabilities.NativeAsyncCompaction));
            Assert.False(v2Adapter.Capabilities.HasFlag(ProviderCapabilities.PreparedCompaction));
            Assert.Null(v2Adapter.PreparedCompaction);
        }

        // SPA HTML 200 trap on both endpoints -> fails closed!
        var htmlTrapHandler = new DelegateHttpMessageHandler((req, _) => Task.FromResult(
            req.RequestUri!.AbsolutePath == "/api/info"
                ? CreateProbeResponse(v1HtmlTrap.Response)
                : CreateProbeResponse(v2HtmlTrap.Response)));

        var htmlFactory = new OpenCodeProviderFactory(() => htmlTrapHandler);
        var htmlEx = await Assert.ThrowsAsync<OpenCodeServerException>(() =>
            htmlFactory.CreateForInstanceAsync(new ProviderInstanceId("opencode-html-trap"), BaseUrl, FixturePassword));
        Assert.Equal(OpenCodeProbeStatus.NotOpenCode, htmlEx.ProbeStatus);

        var probeHtml = await htmlFactory.ProbeInstanceAsync(new ProviderInstanceId("opencode-html-trap"), BaseUrl, FixturePassword);
        Assert.False(probeHtml.IsUsable);
        Assert.Equal(ProbeStatus.NotThisProvider, probeHtml.Status);

        // 401 Unauthorized -> fails closed!
        var unauthHandler = new DelegateHttpMessageHandler((_, _) => Task.FromResult(CreateProbeResponse(v2Unauth.Response)));
        var unauthFactory = new OpenCodeProviderFactory(() => unauthHandler);
        var unauthEx = await Assert.ThrowsAsync<OpenCodeServerException>(() =>
            unauthFactory.CreateForInstanceAsync(new ProviderInstanceId("opencode-unauth"), BaseUrl, "wrong-password"));
        Assert.Equal(OpenCodeProbeStatus.Unauthorized, unauthEx.ProbeStatus);

        // Missing pid JSON -> fails closed!
        var missingPidHandler = new DelegateHttpMessageHandler((req, _) => Task.FromResult(
            req.RequestUri!.AbsolutePath == "/api/info"
                ? CreateProbeResponse(v2MissingPid.Response)
                : CreateResponse(HttpStatusCode.NotFound, "text/plain", "not found")));
        var missingPidFactory = new OpenCodeProviderFactory(() => missingPidHandler);
        var pidEx = await Assert.ThrowsAsync<OpenCodeServerException>(() =>
            missingPidFactory.CreateForInstanceAsync(new ProviderInstanceId("opencode-no-pid"), BaseUrl));
        Assert.Equal(OpenCodeProbeStatus.NotOpenCode, pidEx.ProbeStatus);
    }

    [Theory]
    [InlineData("2.2.0", false)]
    [InlineData("2.3.0", false)]
    [InlineData("2.3.1", true)]
    [InlineData("2.6.4", true)]
    public async Task Factory_V2NativeBackgroundCompactionCapability_GatedAt231(
        string version,
        bool expectedNativeBackgroundCompaction)
    {
        var handler = new DelegateHttpMessageHandler((req, _) => Task.FromResult(
            req.RequestUri!.AbsolutePath == "/api/info"
                ? CreateResponse(HttpStatusCode.OK, "application/json", $$"""{"version":"{{version}}","pid":9001}""")
                : CreateResponse(HttpStatusCode.NotFound, "text/plain", "not found")));

        var factory = new OpenCodeProviderFactory(() => handler);
        var adapter = await factory.CreateForInstanceAsync(new ProviderInstanceId($"opencode-v2-{version}"), BaseUrl);
        await using var _ = Assert.IsAssignableFrom<IAsyncDisposable>(adapter);

        var v2 = Assert.IsType<OpenCodeV2Adapter>(adapter);
        Assert.Equal(HarnessParity.OpenCodeV2, v2.Generation.Parity);
        Assert.Equal(version, v2.Generation.Version);
        Assert.Equal(expectedNativeBackgroundCompaction, v2.SupportsV2NativeBackgroundCompaction);
        Assert.Equal(expectedNativeBackgroundCompaction, v2.Capabilities.HasFlag(ProviderCapabilities.NativeAsyncCompaction));
        Assert.Equal(expectedNativeBackgroundCompaction, v2.CompactionCoordinator.NativeBackgroundCompactionEnabled);
        Assert.False(v2.Capabilities.HasFlag(ProviderCapabilities.PreparedCompaction));
        Assert.Null(v2.PreparedCompaction);

        var probe = await v2.ProbeAsync(CancellationToken.None);
        Assert.True(probe.IsUsable);
        Assert.Equal(expectedNativeBackgroundCompaction, probe.Capabilities.HasFlag(ProviderCapabilities.NativeAsyncCompaction));
    }

    [Fact]
    public void ServiceCollectionExtensions_RegistersOpenCodeProviderServices()
    {
        var services = new ServiceCollection();
        services.AddNoeOpenCodeProvider(opts =>
        {
            opts.InstanceId = new ProviderInstanceId("opencode-di");
            opts.BaseUrl = BaseUrl;
        });

        using var provider = services.BuildServiceProvider();
        var options = provider.GetRequiredService<OpenCodeProviderOptions>();
        var factory = provider.GetRequiredService<OpenCodeProviderFactory>();
        Assert.Equal("opencode-di", options.InstanceId.Value);
        Assert.NotNull(factory);
    }

    // -------------------------------------------------------------------------
    // 2. OpenCode v1 SSE stream + subscribe-before-dispatch + reconnect recovery
    //    Fixture: v1_sse_stream_and_recovery.jsonl
    // -------------------------------------------------------------------------

    [Fact]
    public async Task V1Adapter_SseStreamAndRecoveryFixture_SubscribeBeforeDispatch_ReconnectAndCatchup()
    {
        var fixture = FixtureLoader.LoadByRelativePath("OpenCode/v1_sse_stream_and_recovery.jsonl");

        var serverConnected = GetEntryFrame(fixture, "server.connected").GetProperty("event");
        var promptExpect = GetEntryFrame(fixture, "session.promptAsync").GetProperty("input");
        var toolPending = GetEntryFrame(fixture, "tool.pending").GetProperty("event");
        var toolRunning = GetEntryFrame(fixture, "tool.running").GetProperty("event");
        var serverReconnected = GetEntryFrame(fixture, "server.reconnected").GetProperty("event");
        var catchupData = GetEntryFrame(fixture, "session.messages.catchup.response").GetProperty("data");
        var sessionIdle = GetEntryFrame(fixture, "session.idle").GetProperty("event");

        var sessionId = promptExpect.GetProperty("sessionID").GetString()!;
        var messageId = promptExpect.GetProperty("messageID").GetString()!;
        var promptText = promptExpect.GetProperty("parts")[0].GetProperty("text").GetString()!;

        var requestOrder = new ConcurrentQueue<string>();
        string? observedReconnectLastEventId = null;
        var sseConnectionCount = 0;

        var handler = new DelegateHttpMessageHandler((req, _) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            requestOrder.Enqueue($"{req.Method} {path}");

            if (path == "/api/info")
            {
                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "text/html", "<!doctype html><html></html>"));
            }

            if (path == "/global/health")
            {
                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"healthy":true,"version":"1.18.32"}"""));
            }

            if (path == $"/session/{sessionId}" && req.Method == HttpMethod.Get)
            {
                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", $$"""{"id":"{{sessionId}}","title":"stream-test"}"""));
            }

            if (path == "/event" && req.Method == HttpMethod.Get)
            {
                var attempt = Interlocked.Increment(ref sseConnectionCount);
                if (attempt == 1)
                {
                    // Initial stream: server.connected, tool.pending, tool.running, then unexpected EOF (stream drop).
                    var sseBody = BuildSsePayload(serverConnected, toolPending, toolRunning);
                    return Task.FromResult(CreateResponse(HttpStatusCode.OK, "text/event-stream; charset=utf-8", sseBody));
                }

                // Reconnect stream: capture Last-Event-ID, send server.connected then session.idle.
                if (req.Headers.TryGetValues("Last-Event-ID", out var vals))
                {
                    observedReconnectLastEventId = vals.FirstOrDefault();
                }

                var reconnectBody = BuildSsePayload(serverReconnected, sessionIdle);
                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "text/event-stream; charset=utf-8", reconnectBody));
            }

            if (path == $"/session/{sessionId}/prompt_async" && req.Method == HttpMethod.Post)
            {
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.NoContent));
            }

            if (path == $"/session/{sessionId}/message" && req.Method == HttpMethod.Get)
            {
                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", catchupData.GetRawText()));
            }

            return Task.FromResult(CreateResponse(HttpStatusCode.NotFound, "text/plain", $"Unexpected {req.Method} {path}"));
        });

        var factory = new OpenCodeProviderFactory(() => handler);
        var options = new OpenCodeProviderOptions
        {
            InstanceId = new ProviderInstanceId("opencode-v1-stream"),
            BaseUrl = BaseUrl,
            SseReconnectDelay = TimeSpan.Zero,
            SseMaxReconnectAttempts = 2,
        };

        var adapter = await factory.CreateForInstanceAsync(options);
        await using var _ = Assert.IsAssignableFrom<IAsyncDisposable>(adapter);

        var threadId = ThreadId.New();
        var ownerEpoch = new OwnerEpoch(7);
        var session = await adapter.OpenSessionAsync(
            new OpenSessionRequest(
                ThreadId: threadId,
                OwnerEpoch: ownerEpoch,
                ProjectId: ProjectId.New(),
                WorkspacePath: "/repo",
                Profile: new ModelProfileRef("opencode-v1", 1),
                SandboxId: null,
                EnvironmentRef: null,
                GrantRef: null,
                McpServers: [],
                Skills: [],
                ResumeToken: sessionId),
            CancellationToken.None);

        var runId = RunId.New();
        var turn = new TurnRequest(
            RunId: runId,
            ClientCommandId: new CommandId(messageId),
            Prompt: promptText,
            Attachments: [],
            Delivery: DeliveryMode.Steer,
            Profile: new ModelProfileRef("opencode-v1", 1),
            Budget: TurnBudget.Unbounded,
            Foreground: true);

        var events = new List<ProviderEvent>();
        await foreach (var evt in adapter.RunTurnAsync(session, turn, CancellationToken.None))
        {
            events.Add(evt);
        }

        // Verify subscribe-before-dispatch ordering: GET /event happens strictly BEFORE POST /prompt_async.
        var ordered = requestOrder.ToArray();
        var firstSubscribeIdx = Array.FindIndex(ordered, r => r == "GET /event");
        var promptIdx = Array.FindIndex(ordered, r => r == $"POST /session/{sessionId}/prompt_async");
        var reconnectIdx = Array.FindLastIndex(ordered, r => r == "GET /event");
        var catchupIdx = Array.FindIndex(ordered, r => r == $"GET /session/{sessionId}/message");

        Assert.True(firstSubscribeIdx >= 0 && promptIdx > firstSubscribeIdx, "SSE subscribe must precede prompt_async.");
        Assert.True(reconnectIdx > promptIdx, "SSE reconnect must occur after initial stream drop.");
        Assert.True(catchupIdx > reconnectIdx, "session.messages catch-up must run after SSE reconnect.");
        Assert.Equal("evt_v1_s_03", observedReconnectLastEventId);

        // Verify exact normalized ProviderEvent sequence without duplicates.
        var toolStarted = Assert.Single(events.OfType<ProviderEvent.ToolCallStarted>());
        Assert.Equal("call_v1_bash_1", toolStarted.ToolCallId);
        Assert.Equal("bash", toolStarted.ToolName);
        Assert.Contains("git status -sb", toolStarted.ArgumentsJson ?? string.Empty);

        var toolCompleted = Assert.Single(events.OfType<ProviderEvent.ToolCallCompleted>());
        Assert.Equal("call_v1_bash_1", toolCompleted.ToolCallId);
        Assert.Equal(ToolCallOutcome.Succeeded, toolCompleted.Outcome);
        Assert.Equal("## main\n", toolCompleted.ResultSummary);

        var textDelta = Assert.Single(events.OfType<ProviderEvent.TextDelta>());
        Assert.Equal("Working tree is clean on main.", textDelta.Text);
        Assert.Equal("msg_v1_stream_a1", textDelta.MessageId);

        var completed = Assert.Single(events.OfType<ProviderEvent.TurnCompleted>());
        Assert.Equal(TurnStopReason.EndTurn, completed.StopReason);

        AssertOwnerEpochAndMonotonicSequence(events, adapter.InstanceId, threadId, ownerEpoch, runId);
    }

    // -------------------------------------------------------------------------
    // 3. OpenCode v1 K04a Fork / Summarize / Snapshot / Validated Tail Compaction
    //    Fixture: v1_fork_summarize_tail_compaction.jsonl
    // -------------------------------------------------------------------------

    [Fact]
    public async Task V1PreparedCompaction_FixtureDriven_ForkSummarizeTailValidationAndAdoptionGating()
    {
        var fixture = FixtureLoader.LoadByRelativePath("OpenCode/v1_fork_summarize_tail_compaction.jsonl");

        var serverConnected = GetEntryFrame(fixture, "server.connected").GetProperty("event");
        var sourceMessagesJson = GetEntryFrame(fixture, "session.messages.source.response").GetProperty("data").GetRawText();
        var forkResponseJson = GetEntryFrame(fixture, "session.fork.response").GetProperty("data").GetRawText();
        var forkVerifyMessagesJson = GetEntryFrame(fixture, "session.messages.fork_verify.response").GetProperty("data").GetRawText();
        var compReqEvent = GetEntryFrame(fixture, "compaction.request.part").GetProperty("event");
        var compSummaryUpdated = GetEntryFrame(fixture, "compaction.summary.updated").GetProperty("event");
        var compSummaryPart = GetEntryFrame(fixture, "compaction.summary.part").GetProperty("event");
        var tailValidateMessagesJson = GetEntryFrame(fixture, "session.messages.tail_validate.response").GetProperty("data").GetRawText();

        string? forkRequestBody = null;
        string? summarizeRequestBody = null;
        var forkMessagesRequestCount = 0;
        var deletedSessions = new ConcurrentQueue<string>();
        var currentSourceMessagesJson = sourceMessagesJson;

        var handler = new DelegateHttpMessageHandler(async (req, ct) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            if (path == "/api/info")
            {
                return CreateResponse(HttpStatusCode.OK, "text/html", "<!doctype html><html></html>");
            }

            if (path == "/global/health")
            {
                return CreateResponse(HttpStatusCode.OK, "application/json", """{"healthy":true,"version":"1.18.32"}""");
            }

            if (path == "/event" && req.Method == HttpMethod.Get)
            {
                var sseBody = BuildSsePayload(serverConnected, compReqEvent, compSummaryUpdated, compSummaryPart);
                return CreateResponse(HttpStatusCode.OK, "text/event-stream; charset=utf-8", sseBody);
            }

            if (path == "/session/ses_v1_source_01" && req.Method == HttpMethod.Get)
            {
                return CreateResponse(HttpStatusCode.OK, "application/json", """{"id":"ses_v1_source_01"}""");
            }

            if (path == "/session/ses_v1_source_01/message" && req.Method == HttpMethod.Get)
            {
                return CreateResponse(HttpStatusCode.OK, "application/json", currentSourceMessagesJson);
            }

            if (path == "/session/ses_v1_source_01/fork" && req.Method == HttpMethod.Post)
            {
                forkRequestBody = await req.Content!.ReadAsStringAsync(ct);
                return CreateResponse(HttpStatusCode.OK, "application/json", forkResponseJson);
            }

            if (path == "/session/ses_v1_fork_01/message" && req.Method == HttpMethod.Get)
            {
                var count = Interlocked.Increment(ref forkMessagesRequestCount);
                return CreateResponse(
                    HttpStatusCode.OK,
                    "application/json",
                    count == 1 ? forkVerifyMessagesJson : tailValidateMessagesJson);
            }

            if (path == "/session/ses_v1_fork_01/summarize" && req.Method == HttpMethod.Post)
            {
                summarizeRequestBody = await req.Content!.ReadAsStringAsync(ct);
                return CreateResponse(HttpStatusCode.OK, "application/json", "true");
            }

            if (path.StartsWith("/session/", StringComparison.Ordinal) && req.Method == HttpMethod.Delete)
            {
                deletedSessions.Enqueue(path["/session/".Length..]);
                return new HttpResponseMessage(HttpStatusCode.NoContent);
            }

            return CreateResponse(HttpStatusCode.NotFound, "text/plain", $"Unexpected {req.Method} {path}");
        });

        var factory = new OpenCodeProviderFactory(() => handler);
        var adapter = Assert.IsType<OpenCodeV1Adapter>(
            await factory.CreateForInstanceAsync(new ProviderInstanceId("opencode-v1-k04a"), BaseUrl));
        await using var _ = adapter;

        var threadId = ThreadId.New();
        var epoch = new OwnerEpoch(3);
        var session = await adapter.OpenSessionAsync(
            new OpenSessionRequest(
                ThreadId: threadId,
                OwnerEpoch: epoch,
                ProjectId: ProjectId.New(),
                WorkspacePath: "/repo",
                Profile: new ModelProfileRef("opencode-v1", 1),
                SandboxId: null,
                EnvironmentRef: null,
                GrantRef: null,
                McpServers: [],
                Skills: [],
                ResumeToken: "ses_v1_source_01"),
            CancellationToken.None);

        var preparedSupport = Assert.IsType<OpenCodeV1PreparedCompaction>(adapter.PreparedCompaction);
        var prepareResult = await preparedSupport.PrepareAsync(
            session,
            new CompactionRequest(CompactionMode.SpeculativeBackground, CompactionTrigger.Threshold, CommandId.New(), null, null),
            CancellationToken.None);

        Assert.True(prepareResult.IsSuccess, prepareResult.Error?.Message);
        var handle = prepareResult.Value;

        Assert.Equal("ses_v1_source_01", handle.SourceSessionId.Value);
        Assert.Equal("ses_v1_fork_01", handle.CopySessionId.Value);
        Assert.Equal(1, handle.CutIndex);
        Assert.Equal(3, handle.SourceCursor);
        Assert.Equal(PreparedCompactionState.Ready, handle.State);
        Assert.NotEqual(handle.SourceDigest, handle.CopyDigest);
        Assert.Contains("MAPLE-19", preparedSupport.GetPreparedSummaryText(handle.CopySessionId) ?? string.Empty);
        Assert.Equal(["msg_v1_u2"], preparedSupport.GetPreparedTailMessageIds(handle.CopySessionId));

        // Verify fork & summarize request payloads matched fixture expectations.
        Assert.NotNull(forkRequestBody);
        using (var forkDoc = JsonDocument.Parse(forkRequestBody!))
        {
            Assert.Equal("msg_v1_u2", forkDoc.RootElement.GetProperty("messageID").GetString());
        }

        Assert.NotNull(summarizeRequestBody);
        using (var sumDoc = JsonDocument.Parse(summarizeRequestBody!))
        {
            Assert.Equal("deepseek", sumDoc.RootElement.GetProperty("providerID").GetString());
            Assert.Equal("deepseek-v4.1-flash", sumDoc.RootElement.GetProperty("modelID").GetString());
        }

        // Validity gating checks:
        Assert.Equal(
            PreparedCompactionValidity.Valid,
            await preparedSupport.CheckValidityAsync(handle, currentCursor: 3, currentEpoch: epoch, CancellationToken.None));
        Assert.Equal(
            PreparedCompactionValidity.StaleEpoch,
            await preparedSupport.CheckValidityAsync(handle, currentCursor: 3, currentEpoch: epoch.Next(), CancellationToken.None));
        Assert.Equal(
            PreparedCompactionValidity.CursorRegressed,
            await preparedSupport.CheckValidityAsync(handle, currentCursor: 2, currentEpoch: epoch, CancellationToken.None));

        // Mutating source prefix invalidates with SourceChanged.
        currentSourceMessagesJson = sourceMessagesJson.Replace("MAPLE-19", "TAMPERED-99", StringComparison.Ordinal);
        Assert.Equal(
            PreparedCompactionValidity.SourceChanged,
            await preparedSupport.CheckValidityAsync(handle, currentCursor: 3, currentEpoch: epoch, CancellationToken.None));
        currentSourceMessagesJson = sourceMessagesJson;

        // AdoptAsync rejects non-Adopting intent.
        var badIntent = new CompactionAdoptionIntent(
            handle.SourceSessionId,
            handle.CopySessionId,
            handle.SourceDigest,
            handle.CopyDigest,
            threadId,
            epoch,
            CompactionAdoptionState.Adopted,
            DateTimeOffset.UtcNow,
            null);
        var badAdopt = await preparedSupport.AdoptAsync(session, handle, badIntent, CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Failed, badAdopt.Kind);

        // AdoptAsync succeeds with persisted Adopting intent and swaps active session pointer.
        var validIntent = badIntent with { State = CompactionAdoptionState.Adopting };
        var adopted = await preparedSupport.AdoptAsync(session, handle, validIntent, CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Compacted, adopted.Kind);
        Assert.Equal(142_000, adopted.TokensBefore);
        Assert.Equal(210, adopted.TokensAfter);
        Assert.Equal(1, adopted.ContextBoundaryOrdinal);
        Assert.Equal(handle.SourceSessionId, adopted.RetiredProviderThreadId);
        Assert.Equal(handle.CopySessionId, adapter.GetActiveSessionId(threadId));

        // DiscardAsync MUST NOT delete an already adopted session!
        await preparedSupport.DiscardAsync(handle, CancellationToken.None);
        Assert.Empty(deletedSessions);
    }

    // -------------------------------------------------------------------------
    // 4. OpenCode v2 Native Compaction, SSE Consumption, 409 + Mutual Exclusion,
    //    and v2.1 omitted 'recent' compatibility
    //    Fixture: v2_native_compaction_and_sse.jsonl
    // -------------------------------------------------------------------------

    [Fact]
    public async Task V2Adapter_NativeCompactionFixture_ConsumesEvents_EnforcesMutualExclusion_AndSupportsV21MessageList()
    {
        var fixture = FixtureLoader.LoadByRelativePath("OpenCode/v2_native_compaction_and_sse.jsonl");

        var serverConnected = GetEntryFrame(fixture, "server.connected").GetProperty("event");
        var sessionCreateResponse = GetEntryFrame(fixture, "session.create.response").GetProperty("data").GetRawText();
        var sessionCreatedEvent = GetEntryFrame(fixture, "session.created").GetProperty("event");
        var promptExpect = GetEntryFrame(fixture, "session.prompt").GetProperty("input");
        var promptResponse = GetEntryFrame(fixture, "session.prompt.response").GetProperty("data").GetRawText();
        var execStart1 = GetEntryFrame(fixture, "session.execution.started.1").GetProperty("event");
        var execSucc1 = GetEntryFrame(fixture, "session.execution.succeeded.1").GetProperty("event");
        var compactResponse = GetEntryFrame(fixture, "session.compact.response").GetProperty("data").GetRawText();
        var inboxEnqueued = GetEntryFrame(fixture, "session.inbox.enqueued").GetProperty("event");
        var execStart2 = GetEntryFrame(fixture, "session.execution.started.2").GetProperty("event");
        var compactionStarted = GetEntryFrame(fixture, "session.compaction.started").GetProperty("event");
        var conflict409Body = GetEntryFrame(fixture, "session.compact.conflict_409").GetProperty("data").GetProperty("body").GetRawText();
        var compactionDelta = GetEntryFrame(fixture, "session.compaction.delta").GetProperty("event");
        var compactionEnded = GetEntryFrame(fixture, "session.compaction.ended").GetProperty("event");
        var execSucc2 = GetEntryFrame(fixture, "session.execution.succeeded.2").GetProperty("event");
        var messageListResponse = GetEntryFrame(fixture, "message.list.response").GetProperty("data").GetRawText();

        var sessionId = promptExpect.GetProperty("sessionID").GetString()!;
        var promptText = promptExpect.GetProperty("text").GetString()!;

        // Use a channel-backed stream for the second SSE subscription so we can assert live mutual exclusion
        // right between session.compaction.started and session.compaction.ended!
        var compactionSseChannel = Channel.CreateUnbounded<string>();
        var sseSubCount = 0;
        var compactPostCount = 0;
        var requestLog = new ConcurrentQueue<string>();

        var handler = new DelegateHttpMessageHandler((req, _) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            requestLog.Enqueue($"{req.Method} {path}{req.RequestUri.Query}");

            if (path == "/api/info")
            {
                // Run on 2.3.1 so native background compaction capability is enabled (K04b).
                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"version":"2.3.1","pid":2393556}"""));
            }

            if (path == "/api/session" && req.Method == HttpMethod.Post)
            {
                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", sessionCreateResponse));
            }

            if (path == $"/api/session/{sessionId}/prompt" && req.Method == HttpMethod.Post)
            {
                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", promptResponse));
            }

            if (path == $"/api/session/{sessionId}/compact" && req.Method == HttpMethod.Post)
            {
                var n = Interlocked.Increment(ref compactPostCount);
                if (n == 1)
                {
                    return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", compactResponse));
                }

                // Simulate server 409 CompactionAlreadyRunningError from fixture.
                return Task.FromResult(CreateResponse(HttpStatusCode.Conflict, "application/json", conflict409Body));
            }

            if (path == $"/api/session/{sessionId}/message" && req.Method == HttpMethod.Get)
            {
                Assert.Equal("?order=asc", req.RequestUri.Query);
                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", messageListResponse));
            }

            if (path == "/api/event" && req.Method == HttpMethod.Get)
            {
                var n = Interlocked.Increment(ref sseSubCount);
                if (n == 1)
                {
                    var turn1Sse = BuildSsePayload(serverConnected, sessionCreatedEvent, execStart1, execSucc1);
                    return Task.FromResult(CreateResponse(HttpStatusCode.OK, "text/event-stream; charset=utf-8", turn1Sse));
                }

                var stream = new ChannelReadableStream(compactionSseChannel.Reader);
                var response = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StreamContent(stream),
                };
                response.Content.Headers.ContentType = new MediaTypeHeaderValue("text/event-stream");
                return Task.FromResult(response);
            }

            return Task.FromResult(CreateResponse(HttpStatusCode.NotFound, "text/plain", $"Unexpected {req.Method} {path}"));
        });

        var factory = new OpenCodeProviderFactory(() => handler);
        var adapter = Assert.IsType<OpenCodeV2Adapter>(
            await factory.CreateForInstanceAsync(new ProviderInstanceId("opencode-v2-k04b"), BaseUrl));
        await using var _ = adapter;

        Assert.True(adapter.SupportsV2NativeBackgroundCompaction);
        Assert.True(adapter.Capabilities.HasFlag(ProviderCapabilities.NativeAsyncCompaction));

        var threadId = ThreadId.New();
        var ownerEpoch = new OwnerEpoch(11);
        var session = await adapter.OpenSessionAsync(
            new OpenSessionRequest(
                ThreadId: threadId,
                OwnerEpoch: ownerEpoch,
                ProjectId: ProjectId.New(),
                WorkspacePath: "/workspace",
                Profile: new ModelProfileRef("opencode-v2", 1),
                SandboxId: null,
                EnvironmentRef: null,
                GrantRef: null,
                McpServers: [],
                Skills: [],
                ResumeToken: null),
            CancellationToken.None);

        Assert.Equal(sessionId, session.NativeSessionId.Value);

        // Turn 1: subscribe-before-dispatch -> prompt -> execution.succeeded.
        var run1 = RunId.New();
        var turn1Events = new List<ProviderEvent>();
        await foreach (var evt in adapter.RunTurnAsync(
                           session,
                           new TurnRequest(run1, CommandId.New(), promptText, [], DeliveryMode.Steer, new ModelProfileRef("opencode-v2", 1), TurnBudget.Unbounded, true),
                           CancellationToken.None))
        {
            turn1Events.Add(evt);
        }

        Assert.Single(turn1Events.OfType<ProviderEvent.TurnCompleted>());
        AssertOwnerEpochAndMonotonicSequence(turn1Events, adapter.InstanceId, threadId, ownerEpoch, run1);

        var logged = requestLog.ToArray();
        Assert.True(
            Array.IndexOf(logged, "GET /api/event") < Array.IndexOf(logged, $"POST /api/session/{sessionId}/prompt"),
            "OpenCode v2 must subscribe to /api/event before dispatching /prompt.");

        // First CompactAsync succeeds (enqueues async native compaction, returns 0/0, marks native active).
        var compact1 = await adapter.CompactAsync(
            session,
            new CompactionRequest(CompactionMode.Manual, CompactionTrigger.Manual, CommandId.New(), null, null),
            CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Compacted, compact1.Kind);
        Assert.Equal(0, compact1.TokensBefore);
        Assert.Equal(0, compact1.TokensAfter);
        Assert.Contains("msg_v2_cmp_1", compact1.Reason ?? string.Empty);
        Assert.True(adapter.CompactionCoordinator.IsNativeCompactionActive(sessionId));

        // Immediate concurrent/back-to-back CompactAsync is rejected locally before SSE started arrives.
        var postCountBeforePendingBlock = compactPostCount;
        var pendingBlocked = await adapter.CompactAsync(
            session,
            new CompactionRequest(CompactionMode.Manual, CompactionTrigger.Manual, CommandId.New(), null, null),
            CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Skipped, pendingBlocked.Kind);
        Assert.Equal("compaction_already_in_progress_native", pendingBlocked.Reason);
        Assert.Equal(postCountBeforePendingBlock, compactPostCount);

        // Clear local state to simulate a server-side race returning 409 Conflict -> gracefully skipped and marks native compaction active!
        adapter.CompactionCoordinator.ClearNativeCompaction(sessionId, ownerEpoch);
        var compact409 = await adapter.CompactAsync(
            session,
            new CompactionRequest(CompactionMode.Manual, CompactionTrigger.Manual, CommandId.New(), null, null),
            CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Skipped, compact409.Kind);
        Assert.Contains("CompactionAlreadyRunningError", compact409.Reason ?? string.Empty);
        Assert.True(adapter.CompactionCoordinator.IsNativeCompactionActive(sessionId));

        // Reset to observe live SSE start -> local mutual exclusion rejection -> SSE end -> release.
        adapter.CompactionCoordinator.ClearNativeCompaction(sessionId, ownerEpoch);
        Assert.False(adapter.CompactionCoordinator.IsCompactionInFlight(sessionId));

        var run2 = RunId.New();
        var compactionEvents = new List<ProviderEvent>();
        var compactionStartedTcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        var observeTask = Task.Run(async () =>
        {
            await foreach (var evt in adapter.ObserveSessionEventsAsync(session, run2, CancellationToken.None))
            {
                compactionEvents.Add(evt);
                if (evt is ProviderEvent.CompactionTriggered)
                {
                    compactionStartedTcs.TrySetResult();
                }
            }
        });

        await compactionSseChannel.Writer.WriteAsync(BuildSsePayload(serverConnected, inboxEnqueued, execStart2, compactionStarted));
        await compactionStartedTcs.Task.WaitAsync(TimeSpan.FromSeconds(5));

        // While native compaction is in-flight on SSE, CompactAsync MUST be rejected locally without hitting HTTP!
        Assert.True(adapter.CompactionCoordinator.IsNativeCompactionActive(sessionId));
        var postCountBeforeBlocked = compactPostCount;
        var blockedOutcome = await adapter.CompactAsync(
            session,
            new CompactionRequest(CompactionMode.Manual, CompactionTrigger.Manual, CommandId.New(), null, null),
            CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Skipped, blockedOutcome.Kind);
        Assert.Equal("compaction_already_in_progress_native", blockedOutcome.Reason);
        Assert.Equal(postCountBeforeBlocked, compactPostCount);

        // Emit compaction delta, ended, and execution succeeded.
        await compactionSseChannel.Writer.WriteAsync(BuildSsePayload(compactionDelta, compactionEnded, execSucc2));
        compactionSseChannel.Writer.Complete();
        await observeTask.WaitAsync(TimeSpan.FromSeconds(5));

        // Native compaction lock is now released and summary telemetry was recorded!
        Assert.False(adapter.CompactionCoordinator.IsCompactionInFlight(sessionId));
        var summary = adapter.CompactionCoordinator.GetLastCompletedSummary(sessionId);
        Assert.NotNull(summary);
        Assert.Contains("PAPAYA-42", summary!.SummaryText);
        Assert.Equal(566, summary.Usage.Input);
        Assert.Equal(42, summary.Usage.Output);
        Assert.Equal(9322, summary.Usage.CacheRead);

        var triggered = Assert.Single(compactionEvents.OfType<ProviderEvent.CompactionTriggered>());
        Assert.Equal(CompactionMode.Manual, triggered.Mode);
        Assert.Equal(CompactionTrigger.Manual, triggered.Trigger);

        var usageEvt = Assert.Single(compactionEvents.OfType<ProviderEvent.UsageUpdated>());
        Assert.Equal(566, usageEvt.Usage.Input);
        Assert.Equal(9322, usageEvt.Usage.CacheRead);

        Assert.Single(compactionEvents.OfType<ProviderEvent.TurnCompleted>());
        AssertOwnerEpochAndMonotonicSequence(compactionEvents, adapter.InstanceId, threadId, ownerEpoch, run2);

        // Verify v2.1 omitted-recent compatibility in message.list?order=asc.
        var listed = await adapter.ListMessagesAsync(session, CancellationToken.None);
        Assert.Equal(2, listed.Count);
        var compMsg = Assert.Single(listed, m => m.Type == "compaction");
        Assert.Equal("msg_v2_cmp_1", compMsg.Id);
        Assert.Equal("completed", compMsg.Status);
        Assert.Null(compMsg.Recent); // v2.1 omitted field!
        Assert.Equal("msg_v2_u1", compMsg.KeepMessageId);
        Assert.Contains("PAPAYA-42", compMsg.Summary ?? string.Empty);
    }

    // -------------------------------------------------------------------------
    // 5. OpenCode v2 Silent Stall Reconnect + message.list Recovery +
    //    Unreadable Future Terminal Execution Event
    //    Fixture: v2_sse_stream_recovery_and_unreadable_event.jsonl
    // -------------------------------------------------------------------------

    [Fact]
    public async Task V2Adapter_RecoveryAndUnreadableEventFixture_ReconnectsAfterStall_RecoversMessages_AndFailsClosed()
    {
        var fixture = FixtureLoader.LoadByRelativePath("OpenCode/v2_sse_stream_recovery_and_unreadable_event.jsonl");

        var serverConnected = GetEntryFrame(fixture, "server.connected").GetProperty("event");
        var execStarted = GetEntryFrame(fixture, "session.execution.started").GetProperty("event");
        var serverReconnected = GetEntryFrame(fixture, "server.reconnected").GetProperty("event");
        var recoveryListResponse = GetEntryFrame(fixture, "message.list.recovery.response").GetProperty("data").GetRawText();
        var unreadableExecFailed = GetEntryFrame(fixture, "unreadable.future_execution_end").GetProperty("event");

        const string sessionId = "ses_v2_rec_01";
        string? observedLastEventId = null;
        var sseAttempt = 0;

        var handler = new DelegateHttpMessageHandler((req, _) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            if (path == "/api/info")
            {
                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"version":"2.6.4","pid":7777}"""));
            }

            if (path == $"/api/session/{sessionId}" && req.Method == HttpMethod.Get)
            {
                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", $$$"""{"data":{"id":"{{{sessionId}}}"}}"""));
            }

            if (path == $"/api/session/{sessionId}/prompt" && req.Method == HttpMethod.Post)
            {
                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"data":{"id":"msg_v2_u_rec"}}"""));
            }

            if (path == $"/api/session/{sessionId}/message" && req.Method == HttpMethod.Get)
            {
                // Include the mocked user prompt message ahead of the fixture's recovered assistant message.
                using var doc = JsonDocument.Parse(recoveryListResponse);
                var items = doc.RootElement.GetProperty("data");
                var combined = $$$"""{"data":[{"id":"msg_v2_u_rec","type":"user","text":"Recover after stall","time":{"created":1790658000000}},{{{items[0].GetRawText()}}}],"cursor":{}}""";
                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", combined));
            }

            if (path == "/api/event" && req.Method == HttpMethod.Get)
            {
                var n = Interlocked.Increment(ref sseAttempt);
                if (n == 1)
                {
                    // Stream emits server.connected + session.execution.started, then stalls silently forever!
                    var stallStream = new SilentStallAfterPayloadStream(BuildSsePayload(serverConnected, execStarted));
                    var resp = new HttpResponseMessage(HttpStatusCode.OK)
                    {
                        Content = new StreamContent(stallStream),
                    };
                    resp.Content.Headers.ContentType = new MediaTypeHeaderValue("text/event-stream");
                    return Task.FromResult(resp);
                }

                if (req.Headers.TryGetValues("Last-Event-ID", out var vals))
                {
                    observedLastEventId = vals.FirstOrDefault();
                }

                var reconnectPayload = BuildSsePayload(serverReconnected, unreadableExecFailed);
                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "text/event-stream; charset=utf-8", reconnectPayload));
            }

            return Task.FromResult(CreateResponse(HttpStatusCode.NotFound, "text/plain", $"Unexpected {req.Method} {path}"));
        });

        var factory = new OpenCodeProviderFactory(() => handler);
        var options = new OpenCodeProviderOptions
        {
            InstanceId = new ProviderInstanceId("opencode-v2-rec"),
            BaseUrl = BaseUrl,
            SseStallTimeout = TimeSpan.FromMilliseconds(80),
            SseReconnectDelay = TimeSpan.Zero,
            SseMaxReconnectAttempts = 2,
        };

        var adapter = Assert.IsType<OpenCodeV2Adapter>(await factory.CreateForInstanceAsync(options));
        await using var _ = adapter;

        var threadId = ThreadId.New();
        var ownerEpoch = new OwnerEpoch(19);
        var session = await adapter.OpenSessionAsync(
            new OpenSessionRequest(
                ThreadId: threadId,
                OwnerEpoch: ownerEpoch,
                ProjectId: ProjectId.New(),
                WorkspacePath: "/repo",
                Profile: new ModelProfileRef("opencode-v2", 1),
                SandboxId: null,
                EnvironmentRef: null,
                GrantRef: null,
                McpServers: [],
                Skills: [],
                ResumeToken: sessionId),
            CancellationToken.None);

        var runId = RunId.New();
        var events = new List<ProviderEvent>();
        await foreach (var evt in adapter.RunTurnAsync(
                           session,
                           new TurnRequest(runId, CommandId.New(), "Recover after stall", [], DeliveryMode.Steer, new ModelProfileRef("opencode-v2", 1), TurnBudget.Unbounded, true),
                           CancellationToken.None))
        {
            events.Add(evt);
        }

        // Verify reconnect sent Last-Event-ID from the last received frame before stall.
        Assert.Equal(2, sseAttempt);
        Assert.Equal("evt_v2_r_02", observedLastEventId);

        // Verify durable message.list recovery emitted the assistant message.
        var recoveredText = Assert.Single(events.OfType<ProviderEvent.TextDelta>());
        Assert.Equal("Recovered response after silent stream reconnect.", recoveredText.Text);
        Assert.Equal("msg_v2_rec_01", recoveredText.MessageId);

        // Verify unreadable/future terminal execution event emitted RawDiagnostic + TurnFailed cleanly!
        var diagnostic = Assert.Single(events.OfType<ProviderEvent.RawDiagnostic>());
        Assert.Equal("opencode-v2.sse.unreadable", diagnostic.Source);
        Assert.Contains("unknownFutureField", diagnostic.Payload);

        var failed = Assert.Single(events.OfType<ProviderEvent.TurnFailed>());
        Assert.Equal(ProviderFailureKind.Protocol, failed.Failure);
        Assert.False(failed.Retryable);
        Assert.False(adapter.CompactionCoordinator.IsCompactionInFlight(sessionId));

        AssertOwnerEpochAndMonotonicSequence(events, adapter.InstanceId, threadId, ownerEpoch, runId);
    }

    [Fact]
    public async Task V2Adapter_MalformedJsonSseFrame_FailsClosedAndClearsCompactionState()
    {
        const string sessionId = "ses_v2_malformed_01";
        var handler = new DelegateHttpMessageHandler((req, _) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            return Task.FromResult(path switch
            {
                "/api/info" => CreateResponse(HttpStatusCode.OK, "application/json", """{"version":"2.3.1","pid":1234}"""),
                $"/api/session/{sessionId}" => CreateResponse(HttpStatusCode.OK, "application/json", $$$"""{"data":{"id":"{{{sessionId}}}"}}"""),
                $"/api/session/{sessionId}/prompt" => CreateResponse(HttpStatusCode.OK, "application/json", """{"data":{"id":"msg_1"}}"""),
                "/api/event" => CreateResponse(
                    HttpStatusCode.OK,
                    "text/event-stream; charset=utf-8",
                    "id: e1\ndata: {\"type\":\"server.connected\",\"data\":{}}\n\n" +
                    "id: e2\ndata: {corrupt-json-frame\n\n"),
                _ => CreateResponse(HttpStatusCode.NotFound, "text/plain", "not found"),
            });
        });

        var factory = new OpenCodeProviderFactory(() => handler);
        var adapter = Assert.IsType<OpenCodeV2Adapter>(
            await factory.CreateForInstanceAsync(new ProviderInstanceId("opencode-v2-malformed"), BaseUrl));
        await using var _ = adapter;

        adapter.CompactionCoordinator.MarkNativeCompactionStarted(sessionId, "auto");
        var threadId = ThreadId.New();
        var epoch = new OwnerEpoch(2);
        var session = await adapter.OpenSessionAsync(
            new OpenSessionRequest(threadId, epoch, ProjectId.New(), "/repo", new ModelProfileRef("opencode-v2", 1), null, null, null, [], [], sessionId),
            CancellationToken.None);

        var runId = RunId.New();
        var events = new List<ProviderEvent>();
        await foreach (var evt in adapter.RunTurnAsync(
                           session,
                           new TurnRequest(runId, CommandId.New(), "test", [], DeliveryMode.Steer, new ModelProfileRef("opencode-v2", 1), TurnBudget.Unbounded, true),
                           CancellationToken.None))
        {
            events.Add(evt);
        }

        Assert.Single(events.OfType<ProviderEvent.RawDiagnostic>());
        var failed = Assert.Single(events.OfType<ProviderEvent.TurnFailed>());
        Assert.Equal(ProviderFailureKind.Protocol, failed.Failure);
        Assert.False(adapter.CompactionCoordinator.IsCompactionInFlight(sessionId));
        AssertOwnerEpochAndMonotonicSequence(events, adapter.InstanceId, threadId, epoch, runId);
    }

    // -------------------------------------------------------------------------
    // 6. Security: Path Traversal Rejection, SPA HTML Trap Rejection, Steer/Interrupt/Fork
    // -------------------------------------------------------------------------

    [Theory]
    [InlineData("../admin")]
    [InlineData("ses/../../etc")]
    [InlineData("ses\\bad")]
    [InlineData("ses?x=1")]
    [InlineData("ses#frag")]
    [InlineData("ses%2fbad")]
    public async Task Adapters_RejectPathTraversalSessionIdsBeforeSendingHttp(string maliciousId)
    {
        var anySessionCallMade = false;
        var handler = new DelegateHttpMessageHandler((req, _) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            if (path == "/api/info")
            {
                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"version":"2.6.4","pid":333}"""));
            }

            anySessionCallMade = true;
            return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", "{}"));
        });

        var factory = new OpenCodeProviderFactory(() => handler);
        var adapter = await factory.CreateForInstanceAsync(new ProviderInstanceId("opencode-sec"), BaseUrl);
        await using var _ = Assert.IsAssignableFrom<IAsyncDisposable>(adapter);

        await Assert.ThrowsAsync<ArgumentException>(() => adapter.OpenSessionAsync(
            new OpenSessionRequest(
                ThreadId.New(),
                OwnerEpoch.New(),
                ProjectId.New(),
                "/repo",
                new ModelProfileRef("opencode-v2", 1),
                null,
                null,
                null,
                [],
                [],
                ResumeToken: maliciousId),
            CancellationToken.None));

        Assert.False(anySessionCallMade);
    }

    [Fact]
    public async Task V1AndV2Adapters_SteerInterruptFork_AndHtmlTrapOnRestRejected()
    {
        var calls = new ConcurrentQueue<string>();
        var handler = new DelegateHttpMessageHandler((req, _) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            calls.Enqueue($"{req.Method} {path}");
            return Task.FromResult(path switch
            {
                "/api/info" => CreateResponse(HttpStatusCode.OK, "application/json", """{"version":"2.3.1","pid":444}"""),
                "/api/session" => CreateResponse(HttpStatusCode.OK, "application/json", """{"data":{"id":"ses_v2_ops"}}"""),
                "/api/session/ses_v2_ops/abort" => new HttpResponseMessage(HttpStatusCode.NoContent),
                "/api/session/ses_v2_ops/prompt" => CreateResponse(HttpStatusCode.OK, "application/json", """{"data":{"id":"msg_steer_1"}}"""),
                "/api/session/ses_v2_ops/fork" => CreateResponse(HttpStatusCode.OK, "application/json", """{"data":{"id":"ses_v2_forked"}}"""),
                "/api/session/ses_html_trap" => CreateResponse(HttpStatusCode.OK, "text/html", "<!doctype html><html>SPA</html>"),
                _ => CreateResponse(HttpStatusCode.NotFound, "text/plain", "not found"),
            });
        });

        var factory = new OpenCodeProviderFactory(() => handler);
        var adapter = await factory.CreateForInstanceAsync(new ProviderInstanceId("opencode-v2-ops"), BaseUrl);
        await using var _ = Assert.IsAssignableFrom<IAsyncDisposable>(adapter);

        var session = await adapter.OpenSessionAsync(
            new OpenSessionRequest(ThreadId.New(), OwnerEpoch.New(), ProjectId.New(), "/repo", new ModelProfileRef("opencode-v2", 1), null, null, null, [], [], null),
            CancellationToken.None);

        await adapter.SteerAsync(session, new SteerRequest(CommandId.New(), "Change approach", DeliveryMode.Interrupt, []), CancellationToken.None);
        await adapter.InterruptAsync(session, CancellationToken.None);
        var fork = await adapter.ForkAsync(session, new ForkRequest(CommandId.New(), ThreadId.New(), 5, "msg_steer_1", false), CancellationToken.None);

        Assert.Equal("ses_v2_forked", fork.ForkedSessionId.Value);
        Assert.Contains("POST /api/session/ses_v2_ops/abort", calls);
        Assert.Contains("POST /api/session/ses_v2_ops/prompt", calls);
        Assert.Contains("POST /api/session/ses_v2_ops/fork", calls);

        // HTML 200 trap on REST endpoint must fail closed with OpenCodeProtocolException!
        await Assert.ThrowsAsync<OpenCodeProtocolException>(() => adapter.OpenSessionAsync(
            new OpenSessionRequest(ThreadId.New(), OwnerEpoch.New(), ProjectId.New(), "/repo", new ModelProfileRef("opencode-v2", 1), null, null, null, [], [], ResumeToken: "ses_html_trap"),
            CancellationToken.None));
    }

    // -------------------------------------------------------------------------
    // 7. Regression tests for R-OPENCODE defects (B1-B3, H1-H7, M2-M4, L3)
    // -------------------------------------------------------------------------

    [Fact]
    public async Task ROC_B1_V1PrematureEofAfterFinishStop_EmitsTurnFailedNotCompleted()
    {
        const string sessionId = "ses_v1_b1";
        var handler = new DelegateHttpMessageHandler((req, _) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            return Task.FromResult(path switch
            {
                "/api/info" => CreateResponse(HttpStatusCode.OK, "text/html", "<html></html>"),
                "/global/health" => CreateResponse(HttpStatusCode.OK, "application/json", """{"healthy":true,"version":"1.18.32"}"""),
                $"/session/{sessionId}" => CreateResponse(HttpStatusCode.OK, "application/json", $$$"""{"id":"{{{sessionId}}}"}"""),
                $"/session/{sessionId}/prompt_async" => new HttpResponseMessage(HttpStatusCode.NoContent),
                "/event" => CreateResponse(
                    HttpStatusCode.OK,
                    "text/event-stream",
                    "id: e1\ndata: {\"type\":\"server.connected\",\"properties\":{}}\n\n" +
                    "id: e2\ndata: {\"type\":\"message.updated\",\"properties\":{\"sessionID\":\"ses_v1_b1\",\"info\":{\"id\":\"msg_a1\",\"sessionID\":\"ses_v1_b1\",\"role\":\"assistant\",\"finish\":\"stop\",\"tokens\":{\"input\":10,\"output\":5,\"reasoning\":0,\"cache\":{\"read\":0,\"write\":0}}}}}\n\n"),
                _ => CreateResponse(HttpStatusCode.NotFound, "text/plain", "not found"),
            });
        });

        var factory = new OpenCodeProviderFactory(() => handler);
        var adapter = await factory.CreateForInstanceAsync(new OpenCodeProviderOptions
        {
            InstanceId = new ProviderInstanceId("v1-b1"),
            BaseUrl = BaseUrl,
            SseMaxReconnectAttempts = 0,
        });
        await using var _ = Assert.IsAssignableFrom<IAsyncDisposable>(adapter);

        var session = await adapter.OpenSessionAsync(
            new OpenSessionRequest(ThreadId.New(), new OwnerEpoch(1), ProjectId.New(), "/repo", new ModelProfileRef("opencode-v1", 1), null, null, null, [], [], sessionId),
            CancellationToken.None);

        var events = new List<ProviderEvent>();
        await foreach (var evt in adapter.RunTurnAsync(
                           session,
                           new TurnRequest(RunId.New(), new CommandId("msg_u1"), "hello", [], DeliveryMode.Steer, new ModelProfileRef("opencode-v1", 1), TurnBudget.Unbounded, true),
                           CancellationToken.None))
        {
            events.Add(evt);
        }

        Assert.Empty(events.OfType<ProviderEvent.TurnCompleted>());
        var failed = Assert.Single(events.OfType<ProviderEvent.TurnFailed>());
        Assert.Equal(ProviderFailureKind.Transport, failed.Failure);
        Assert.True(failed.Retryable);
    }

    [Fact]
    public async Task ROC_B2_V1AdoptAsync_FencesIdentityHandleAndLiveSession()
    {
        var fixture = FixtureLoader.LoadByRelativePath("OpenCode/v1_fork_summarize_tail_compaction.jsonl");
        var serverConnected = GetEntryFrame(fixture, "server.connected").GetProperty("event");
        var sourceMessagesJson = GetEntryFrame(fixture, "session.messages.source.response").GetProperty("data").GetRawText();
        var forkResponseJson = GetEntryFrame(fixture, "session.fork.response").GetProperty("data").GetRawText();
        var forkVerifyMessagesJson = GetEntryFrame(fixture, "session.messages.fork_verify.response").GetProperty("data").GetRawText();
        var compReqEvent = GetEntryFrame(fixture, "compaction.request.part").GetProperty("event");
        var compSummaryUpdated = GetEntryFrame(fixture, "compaction.summary.updated").GetProperty("event");
        var compSummaryPart = GetEntryFrame(fixture, "compaction.summary.part").GetProperty("event");
        var tailValidateMessagesJson = GetEntryFrame(fixture, "session.messages.tail_validate.response").GetProperty("data").GetRawText();

        var forkMsgCount = 0;
        var sourceListCalls = 0;
        var handler = new DelegateHttpMessageHandler((req, _) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            if (path == "/session/ses_v1_source_01/message")
            {
                Interlocked.Increment(ref sourceListCalls);
                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", sourceMessagesJson));
            }

            return Task.FromResult(path switch
            {
                "/api/info" => CreateResponse(HttpStatusCode.OK, "text/html", "<html></html>"),
                "/global/health" => CreateResponse(HttpStatusCode.OK, "application/json", """{"healthy":true,"version":"1.18.32"}"""),
                "/event" => CreateResponse(HttpStatusCode.OK, "text/event-stream", BuildSsePayload(serverConnected, compReqEvent, compSummaryUpdated, compSummaryPart)),
                "/session/ses_v1_source_01" => CreateResponse(HttpStatusCode.OK, "application/json", """{"id":"ses_v1_source_01"}"""),
                "/session/ses_v1_source_01/fork" => CreateResponse(HttpStatusCode.OK, "application/json", forkResponseJson),
                "/session/ses_v1_fork_01/message" => CreateResponse(
                    HttpStatusCode.OK,
                    "application/json",
                    Interlocked.Increment(ref forkMsgCount) == 1 ? forkVerifyMessagesJson : tailValidateMessagesJson),
                "/session/ses_v1_fork_01/summarize" => CreateResponse(HttpStatusCode.OK, "application/json", "true"),
                _ => CreateResponse(HttpStatusCode.NotFound, "text/plain", "not found"),
            });
        });

        var factory = new OpenCodeProviderFactory(() => handler);
        var adapter = Assert.IsType<OpenCodeV1Adapter>(
            await factory.CreateForInstanceAsync(new ProviderInstanceId("v1-b2"), BaseUrl));
        await using var _ = adapter;

        var threadId = ThreadId.New();
        var epoch = new OwnerEpoch(5);
        var session = await adapter.OpenSessionAsync(
            new OpenSessionRequest(threadId, epoch, ProjectId.New(), "/repo", new ModelProfileRef("opencode-v1", 1), null, null, null, [], [], "ses_v1_source_01"),
            CancellationToken.None);

        var prep = Assert.IsType<OpenCodeV1PreparedCompaction>(adapter.PreparedCompaction);
        var prepared = await prep.PrepareAsync(
            session,
            new CompactionRequest(CompactionMode.SpeculativeBackground, CompactionTrigger.Threshold, CommandId.New(), null, null),
            CancellationToken.None);
        Assert.True(prepared.IsSuccess);
        var handle = prepared.Value;
        var intent = new CompactionAdoptionIntent(
            handle.SourceSessionId,
            handle.CopySessionId,
            handle.SourceDigest,
            handle.CopyDigest,
            threadId,
            epoch,
            CompactionAdoptionState.Adopting,
            DateTimeOffset.UtcNow,
            null);

        // Wrong InstanceId rejected.
        var badInstance = await prep.AdoptAsync(session, handle with { InstanceId = new ProviderInstanceId("other") }, intent, CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Failed, badInstance.Kind);

        // Wrong SourceSessionId on session rejected.
        var wrongSession = session with { NativeSessionId = new ProviderThreadId("ses_other") };
        var badSrc = await prep.AdoptAsync(wrongSession, handle, intent, CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Failed, badSrc.Kind);

        // Mutated handle CutIndex (overflow / mismatch) rejected.
        var badCut = await prep.AdoptAsync(session, handle with { CutIndex = int.MaxValue }, intent, CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Failed, badCut.Kind);
        var mismatchedHandle = await prep.AdoptAsync(session, handle with { SourceCursor = handle.SourceCursor + 1 }, intent, CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Failed, mismatchedHandle.Kind);

        // Single ListMessagesAsync fetch during valid adoption (ROC-H1).
        var beforeAdoptCalls = sourceListCalls;
        var ok = await prep.AdoptAsync(session, handle, intent, CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Compacted, ok.Kind);
        Assert.Equal(beforeAdoptCalls + 1, sourceListCalls);

        // Stale session referencing retired source is now rejected by ValidateSessionOwnership (ROC-B3).
        await Assert.ThrowsAsync<InvalidOperationException>(() => adapter.InterruptAsync(session, CancellationToken.None));
    }

    [Fact]
    public async Task ROC_B3_V1AndV2_EnforceOwnerEpochMonotonicityAndLiveSessionCheck()
    {
        var v1Handler = new DelegateHttpMessageHandler((req, _) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            return Task.FromResult(path switch
            {
                "/api/info" => CreateResponse(HttpStatusCode.OK, "text/html", "<html></html>"),
                "/global/health" => CreateResponse(HttpStatusCode.OK, "application/json", """{"healthy":true,"version":"1.18.32"}"""),
                "/session/s1" => CreateResponse(HttpStatusCode.OK, "application/json", """{"id":"s1"}"""),
                "/session/s1/abort" => new HttpResponseMessage(HttpStatusCode.NoContent),
                _ => CreateResponse(HttpStatusCode.NotFound, "text/plain", "not found"),
            });
        });

        var v1Factory = new OpenCodeProviderFactory(() => v1Handler);
        var v1 = await v1Factory.CreateForInstanceAsync(new ProviderInstanceId("v1-b3"), BaseUrl);
        await using (Assert.IsAssignableFrom<IAsyncDisposable>(v1))
        {
            var tid = ThreadId.New();
            var sEpoch5 = await v1.OpenSessionAsync(
                new OpenSessionRequest(tid, new OwnerEpoch(5), ProjectId.New(), "/repo", new ModelProfileRef("opencode-v1", 1), null, null, null, [], [], "s1"),
                CancellationToken.None);

            // Reject stale epoch on resume.
            await Assert.ThrowsAsync<InvalidOperationException>(() => v1.OpenSessionAsync(
                new OpenSessionRequest(tid, new OwnerEpoch(4), ProjectId.New(), "/repo", new ModelProfileRef("opencode-v1", 1), null, null, null, [], [], "s1"),
                CancellationToken.None));

            // Upgrade epoch on resume -> old session is rejected.
            var sEpoch6 = await v1.OpenSessionAsync(
                new OpenSessionRequest(tid, new OwnerEpoch(6), ProjectId.New(), "/repo", new ModelProfileRef("opencode-v1", 1), null, null, null, [], [], "s1"),
                CancellationToken.None);
            await Assert.ThrowsAsync<InvalidOperationException>(() => v1.InterruptAsync(sEpoch5, CancellationToken.None));
            await v1.InterruptAsync(sEpoch6, CancellationToken.None);
        }

        var v2Handler = new DelegateHttpMessageHandler((req, _) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            return Task.FromResult(path switch
            {
                "/api/info" => CreateResponse(HttpStatusCode.OK, "application/json", """{"version":"2.3.1","pid":123}"""),
                "/api/session/s2" => CreateResponse(HttpStatusCode.OK, "application/json", """{"data":{"id":"s2"}}"""),
                "/api/session/s2/abort" => new HttpResponseMessage(HttpStatusCode.NoContent),
                _ => CreateResponse(HttpStatusCode.NotFound, "text/plain", "not found"),
            });
        });

        var v2Factory = new OpenCodeProviderFactory(() => v2Handler);
        var v2 = await v2Factory.CreateForInstanceAsync(new ProviderInstanceId("v2-b3"), BaseUrl);
        await using (Assert.IsAssignableFrom<IAsyncDisposable>(v2))
        {
            var tid = ThreadId.New();
            var sEpoch5 = await v2.OpenSessionAsync(
                new OpenSessionRequest(tid, new OwnerEpoch(5), ProjectId.New(), "/repo", new ModelProfileRef("opencode-v2", 1), null, null, null, [], [], "s2"),
                CancellationToken.None);

            await Assert.ThrowsAsync<InvalidOperationException>(() => v2.OpenSessionAsync(
                new OpenSessionRequest(tid, new OwnerEpoch(4), ProjectId.New(), "/repo", new ModelProfileRef("opencode-v2", 1), null, null, null, [], [], "s2"),
                CancellationToken.None));

            var sEpoch6 = await v2.OpenSessionAsync(
                new OpenSessionRequest(tid, new OwnerEpoch(6), ProjectId.New(), "/repo", new ModelProfileRef("opencode-v2", 1), null, null, null, [], [], "s2"),
                CancellationToken.None);
            await Assert.ThrowsAsync<InvalidOperationException>(() => v2.InterruptAsync(sEpoch5, CancellationToken.None));
            await v2.InterruptAsync(sEpoch6, CancellationToken.None);
        }
    }

    [Fact]
    public async Task ROC_H1_L3_V1PrepareDeletesForkOnException_AndDiscardRetriesAfterCancellation()
    {
        var fixture = FixtureLoader.LoadByRelativePath("OpenCode/v1_fork_summarize_tail_compaction.jsonl");
        var serverConnected = GetEntryFrame(fixture, "server.connected").GetProperty("event");
        var sourceMessagesJson = GetEntryFrame(fixture, "session.messages.source.response").GetProperty("data").GetRawText();
        var forkResponseJson = GetEntryFrame(fixture, "session.fork.response").GetProperty("data").GetRawText();
        var forkVerifyMessagesJson = GetEntryFrame(fixture, "session.messages.fork_verify.response").GetProperty("data").GetRawText();
        var compReqEvent = GetEntryFrame(fixture, "compaction.request.part").GetProperty("event");
        var compSummaryUpdated = GetEntryFrame(fixture, "compaction.summary.updated").GetProperty("event");
        var compSummaryPart = GetEntryFrame(fixture, "compaction.summary.part").GetProperty("event");
        var tailValidateMessagesJson = GetEntryFrame(fixture, "session.messages.tail_validate.response").GetProperty("data").GetRawText();

        var deletedForks = new ConcurrentQueue<string>();
        var failSummarize = true;
        var cancelFirstDelete = true;
        var forkMsgCount = 0;

        var handler = new DelegateHttpMessageHandler((req, ct) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            if (path == "/api/info") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "text/html", "<html></html>"));
            if (path == "/global/health") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"healthy":true,"version":"1.18.32"}"""));
            if (path == "/event") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "text/event-stream", BuildSsePayload(serverConnected, compReqEvent, compSummaryUpdated, compSummaryPart)));
            if (path == "/session/ses_v1_source_01" && req.Method == HttpMethod.Get) return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"id":"ses_v1_source_01"}"""));
            if (path == "/session/ses_v1_source_01/message") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", sourceMessagesJson));
            if (path == "/session/ses_v1_source_01/fork") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", forkResponseJson));
            if (path == "/session/ses_v1_fork_01/message")
            {
                var n = Interlocked.Increment(ref forkMsgCount);
                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", n % 2 == 1 ? forkVerifyMessagesJson : tailValidateMessagesJson));
            }
            if (path == "/session/ses_v1_fork_01/summarize")
            {
                if (failSummarize)
                {
                    return Task.FromResult(CreateResponse(HttpStatusCode.InternalServerError, "application/json", "{}"));
                }

                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", "true"));
            }
            if (path == "/session/ses_v1_fork_01" && req.Method == HttpMethod.Delete)
            {
                if (cancelFirstDelete && ct.IsCancellationRequested)
                {
                    cancelFirstDelete = false;
                    return Task.FromException<HttpResponseMessage>(new OperationCanceledException(ct));
                }

                deletedForks.Enqueue("ses_v1_fork_01");
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.NoContent));
            }

            return Task.FromResult(CreateResponse(HttpStatusCode.NotFound, "text/plain", "not found"));
        });

        var factory = new OpenCodeProviderFactory(() => handler);
        var adapter = Assert.IsType<OpenCodeV1Adapter>(
            await factory.CreateForInstanceAsync(new ProviderInstanceId("v1-h1"), BaseUrl));
        await using var _ = adapter;

        var threadId = ThreadId.New();
        var epoch = new OwnerEpoch(1);
        var session = await adapter.OpenSessionAsync(
            new OpenSessionRequest(threadId, epoch, ProjectId.New(), "/repo", new ModelProfileRef("opencode-v1", 1), null, null, null, [], [], "ses_v1_source_01"),
            CancellationToken.None);
        var prep = Assert.IsType<OpenCodeV1PreparedCompaction>(adapter.PreparedCompaction);

        // Post-fork exception cleans up leaked fork.
        await Assert.ThrowsAsync<OpenCodeProtocolException>(() => prep.PrepareAsync(
            session,
            new CompactionRequest(CompactionMode.SpeculativeBackground, CompactionTrigger.Threshold, CommandId.New(), null, null),
            CancellationToken.None));
        Assert.Single(deletedForks);

        // Prepare succeeds now; DiscardAsync cancelled keeps state Discarded & non-adoptable and retains entry for retry.
        failSummarize = false;
        forkMsgCount = 0;
        var prepared = await prep.PrepareAsync(
            session,
            new CompactionRequest(CompactionMode.SpeculativeBackground, CompactionTrigger.Threshold, CommandId.New(), null, null),
            CancellationToken.None);
        var handle = prepared.Value;

        using var cancelledCts = new CancellationTokenSource();
        cancelledCts.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => prep.DiscardAsync(handle, cancelledCts.Token));

        // Still tracked and non-adoptable!
        Assert.NotNull(prep.GetPreparedSummaryText(handle.CopySessionId));
        var intent = new CompactionAdoptionIntent(handle.SourceSessionId, handle.CopySessionId, handle.SourceDigest, handle.CopyDigest, threadId, epoch, CompactionAdoptionState.Adopting, DateTimeOffset.UtcNow, null);
        var adoptAfterDiscard = await prep.AdoptAsync(session, handle, intent, CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Failed, adoptAfterDiscard.Kind);

        // Retry DiscardAsync completes DELETE and removes entry.
        await prep.DiscardAsync(handle, CancellationToken.None);
        Assert.Null(prep.GetPreparedSummaryText(handle.CopySessionId));
        Assert.Equal(2, deletedForks.Count);
    }

    [Fact]
    public async Task ROC_H2_V2CompactionCoordinator_LeaseTtlEpochFencingAndBackgroundRetention()
    {
        var clock = new ManualTimeProvider(new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero));
        var coordinator = new OpenCodeV2CompactionCoordinator(
            nativeBackgroundCompactionEnabled: true,
            timeProvider: clock,
            activeLeaseTimeout: TimeSpan.FromMinutes(2));

        var epoch2 = new OwnerEpoch(2);
        var epoch1 = new OwnerEpoch(1);

        coordinator.MarkNativeCompactionStarted("ses_ttl", "conflict_409", ownerEpoch: epoch2);
        Assert.True(coordinator.IsNativeCompactionActive("ses_ttl"));

        // Stale epoch cannot clear active compaction.
        coordinator.ClearNativeCompaction("ses_ttl", epoch1);
        Assert.True(coordinator.IsNativeCompactionActive("ses_ttl"));

        // Advancing past TTL automatically clears wedged conflict_409 lease.
        clock.Advance(TimeSpan.FromMinutes(2));
        Assert.False(coordinator.IsNativeCompactionActive("ses_ttl"));
        Assert.True(coordinator.TryBeginExternalCompaction("ses_ttl", epoch2));
        coordinator.EndExternalCompaction("ses_ttl", epoch2);

        // When SupportsV2NativeBackgroundCompaction is true, session.execution.succeeded MUST NOT clear native compaction.
        var handler = new DelegateHttpMessageHandler((req, _) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            return Task.FromResult(path switch
            {
                "/api/info" => CreateResponse(HttpStatusCode.OK, "application/json", """{"version":"2.3.1","pid":42}"""),
                "/api/session/ses_bg" => CreateResponse(HttpStatusCode.OK, "application/json", """{"data":{"id":"ses_bg"}}"""),
                "/api/session/ses_bg/prompt" => CreateResponse(HttpStatusCode.OK, "application/json", """{"data":{"id":"msg_u"}}"""),
                "/api/event" => CreateResponse(
                    HttpStatusCode.OK,
                    "text/event-stream",
                    "data: {\"type\":\"server.connected\",\"data\":{}}\n\n" +
                    "data: {\"type\":\"session.compaction.started\",\"data\":{\"sessionID\":\"ses_bg\",\"reason\":\"auto\"}}\n\n" +
                    "data: {\"type\":\"session.execution.succeeded\",\"data\":{\"sessionID\":\"ses_bg\"}}\n\n"),
                _ => CreateResponse(HttpStatusCode.NotFound, "text/plain", "not found"),
            });
        });

        var factory = new OpenCodeProviderFactory(() => handler, timeProvider: clock);
        var adapter = Assert.IsType<OpenCodeV2Adapter>(
            await factory.CreateForInstanceAsync(new ProviderInstanceId("v2-h2"), BaseUrl));
        await using var _ = adapter;

        var session = await adapter.OpenSessionAsync(
            new OpenSessionRequest(ThreadId.New(), epoch2, ProjectId.New(), "/repo", new ModelProfileRef("opencode-v2", 1), null, null, null, [], [], "ses_bg"),
            CancellationToken.None);

        await foreach (var __ in adapter.RunTurnAsync(
                           session,
                           new TurnRequest(RunId.New(), CommandId.New(), "hi", [], DeliveryMode.Steer, new ModelProfileRef("opencode-v2", 1), TurnBudget.Unbounded, true),
                           CancellationToken.None))
        {
        }

        Assert.True(adapter.CompactionCoordinator.IsNativeCompactionActive("ses_bg"));
    }

    [Fact]
    public async Task ROC_H3_DeadInitialStreamDoesNotDispatchPrompt_AndObserveEmitsTurnFailedOnEof()
    {
        var promptDispatched = false;
        var sseCalls = 0;
        var handler = new DelegateHttpMessageHandler((req, _) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            if (path == "/api/info") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"version":"2.3.1","pid":9}"""));
            if (path == "/api/session/s_dead") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"data":{"id":"s_dead"}}"""));
            if (path == "/api/session/s_dead/prompt")
            {
                promptDispatched = true;
                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"data":{"id":"m1"}}"""));
            }
            if (path == "/api/event")
            {
                Interlocked.Increment(ref sseCalls);
                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "text/event-stream", string.Empty));
            }
            return Task.FromResult(CreateResponse(HttpStatusCode.NotFound, "text/plain", "not found"));
        });

        var factory = new OpenCodeProviderFactory(() => handler);
        var adapter = Assert.IsType<OpenCodeV2Adapter>(
            await factory.CreateForInstanceAsync(new ProviderInstanceId("v2-h3"), BaseUrl));
        await using var _ = adapter;

        var session = await adapter.OpenSessionAsync(
            new OpenSessionRequest(ThreadId.New(), new OwnerEpoch(1), ProjectId.New(), "/repo", new ModelProfileRef("opencode-v2", 1), null, null, null, [], [], "s_dead"),
            CancellationToken.None);

        var runEvents = new List<ProviderEvent>();
        await foreach (var evt in adapter.RunTurnAsync(
                           session,
                           new TurnRequest(RunId.New(), CommandId.New(), "hi", [], DeliveryMode.Steer, new ModelProfileRef("opencode-v2", 1), TurnBudget.Unbounded, true),
                           CancellationToken.None))
        {
            runEvents.Add(evt);
        }

        Assert.False(promptDispatched);
        var runFail = Assert.Single(runEvents.OfType<ProviderEvent.TurnFailed>());
        Assert.Equal(ProviderFailureKind.Transport, runFail.Failure);
        Assert.True(runFail.Retryable);

        var obsEvents = new List<ProviderEvent>();
        await foreach (var evt in adapter.ObserveSessionEventsAsync(session, RunId.New(), CancellationToken.None))
        {
            obsEvents.Add(evt);
        }

        var obsFail = Assert.Single(obsEvents.OfType<ProviderEvent.TurnFailed>());
        Assert.Equal(ProviderFailureKind.Transport, obsFail.Failure);
        Assert.True(obsFail.Retryable);
    }

    [Fact]
    public async Task ROC_H4_H5_SessionFiltering_PerStreamDurableSeq_UnrecognizedTerminal_AndPartialRecovery()
    {
        var sseAttempt = 0;
        var handler = new DelegateHttpMessageHandler((req, _) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            if (path == "/api/info") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"version":"2.3.1","pid":9}"""));
            if (path == "/api/session/s_f") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"data":{"id":"s_f"}}"""));
            if (path == "/api/session/s_f/prompt") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"data":{"id":"msg_u2"}}"""));
            if (path == "/api/session/s_f/message")
            {
                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """
                    {"data":[
                      {"id":"msg_a_old","type":"assistant","text":"OLD TURN","time":{"created":1}},
                      {"id":"msg_u2","type":"user","text":"prompt","time":{"created":2}},
                      {"id":"msg_a2","type":"assistant","text":"Hello world!","time":{"created":999999999999999999}}
                    ]}
                    """));
            }
            if (path == "/api/event")
            {
                var n = Interlocked.Increment(ref sseAttempt);
                if (n == 1)
                {
                    // Includes: missing sessionID (ignored), wrong sessionID (ignored), partial text "Hello ", then EOF.
                    return Task.FromResult(CreateResponse(
                        HttpStatusCode.OK,
                        "text/event-stream",
                        "id: 1\ndata: {\"type\":\"server.connected\",\"data\":{}}\n\n" +
                        "id: 2\ndata: {\"type\":\"session.text.delta\",\"data\":{\"text\":\"NO_SID\"},\"durable\":{\"aggregateID\":\"s_f\",\"seq\":99}}\n\n" +
                        "id: 3\ndata: {\"type\":\"session.text.delta\",\"data\":{\"sessionID\":\"other\",\"text\":\"WRONG_SID\"},\"durable\":{\"aggregateID\":\"s_f\",\"seq\":99}}\n\n" +
                        "id: 4\ndata: {\"type\":\"session.text.delta\",\"data\":{\"sessionID\":\"s_f\",\"messageID\":\"msg_a2\",\"text\":\"Hello \"},\"durable\":{\"aggregateID\":\"s_f\",\"seq\":1}}\n\n"));
                }

                // Reconnect stream emits unrecognized session.execution.* terminal event -> fail closed!
                return Task.FromResult(CreateResponse(
                    HttpStatusCode.OK,
                    "text/event-stream",
                    "id: 5\ndata: {\"type\":\"server.connected\",\"data\":{}}\n\n" +
                    "id: 6\ndata: {\"type\":\"session.execution.future_cancelled\",\"data\":{\"sessionID\":\"s_f\"}}\n\n"));
            }
            return Task.FromResult(CreateResponse(HttpStatusCode.NotFound, "text/plain", "not found"));
        });

        var factory = new OpenCodeProviderFactory(() => handler);
        var adapter = Assert.IsType<OpenCodeV2Adapter>(
            await factory.CreateForInstanceAsync(new OpenCodeProviderOptions
            {
                InstanceId = new ProviderInstanceId("v2-h4-h5"),
                BaseUrl = BaseUrl,
                SseReconnectDelay = TimeSpan.Zero,
                SseMaxReconnectAttempts = 1,
            }));
        await using var _ = adapter;

        var session = await adapter.OpenSessionAsync(
            new OpenSessionRequest(ThreadId.New(), new OwnerEpoch(1), ProjectId.New(), "/repo", new ModelProfileRef("opencode-v2", 1), null, null, null, [], [], "s_f"),
            CancellationToken.None);

        var events = new List<ProviderEvent>();
        await foreach (var evt in adapter.RunTurnAsync(
                           session,
                           new TurnRequest(RunId.New(), CommandId.New(), "go", [], DeliveryMode.Steer, new ModelProfileRef("opencode-v2", 1), TurnBudget.Unbounded, true),
                           CancellationToken.None))
        {
            events.Add(evt);
        }

        // Only "Hello " + resumed suffix "world!" emitted; OLD TURN, NO_SID, WRONG_SID excluded!
        var deltas = events.OfType<ProviderEvent.TextDelta>().Select(d => d.Text).ToArray();
        Assert.Equal(["Hello ", "world!"], deltas);

        var failed = Assert.Single(events.OfType<ProviderEvent.TurnFailed>());
        Assert.Equal(ProviderFailureKind.Protocol, failed.Failure);
        Assert.False(failed.Retryable);
    }

    [Fact]
    public async Task ROC_H6_H7_M2_M3_M4_BoundedReads_Tokens_Redaction_OptionsAndBackoff()
    {
        // ROC-M2: ServerPassword JsonIgnore + ToString redaction + UserInfo rejected.
        const string secret = "super-secret-password";
        var opts = new OpenCodeProviderOptions { ServerPassword = secret, BaseUrl = BaseUrl };
        var serialized = JsonSerializer.Serialize(opts);
        Assert.DoesNotContain(secret, serialized, StringComparison.Ordinal);
        Assert.DoesNotContain(secret, opts.ToString(), StringComparison.Ordinal);

        var credHandler = new DelegateHttpMessageHandler((req, _) => Task.FromResult(
            req.RequestUri!.AbsolutePath == "/api/info"
                ? CreateResponse(HttpStatusCode.OK, "application/json", """{"version":"2.3.1","pid":10}""")
                : CreateResponse(HttpStatusCode.NotFound, "text/plain", "not found")));
        var credFactory = new OpenCodeProviderFactory(() => credHandler);
        await Assert.ThrowsAsync<ArgumentException>(() => credFactory.CreateForInstanceAsync(
            new OpenCodeProviderOptions { InstanceId = new ProviderInstanceId("v2-cred"), BaseUrl = "http://user:pass@127.0.0.1:4096" }));

        // ROC-H6 (oversized > 1 MiB control payload) + ROC-M2 (secret/Basic redaction in TurnFailed)
        // + ROC-H7 (V1 inclusive normalization, negative clamping, overflow saturation, ContextTokens)
        // + ROC-M3 (body-read timeout -> TimeoutException).
        var basicToken = Convert.ToBase64String(Encoding.UTF8.GetBytes($"opencode:{secret}"));
        var returnOversizedControl = false;
        var v1Handler = new DelegateHttpMessageHandler((req, _) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            if (path == "/api/info") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "text/html", "<html></html>"));
            if (path == "/global/health") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"healthy":true,"version":"1.18.32"}"""));
            if (path == "/session/s_big")
            {
                if (returnOversizedControl)
                {
                    var oversized = new string('a', (1 * 1024 * 1024) + 128);
                    return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", oversized));
                }

                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"id":"s_big"}"""));
            }
            if (path == "/session/s_big/prompt_async") return Task.FromResult(new HttpResponseMessage(HttpStatusCode.NoContent));
            if (path == "/event")
            {
                var sse =
                    "id: e1\ndata: {\"type\":\"server.connected\",\"properties\":{}}\n\n" +
                    "id: e2\ndata: {\"type\":\"message.updated\",\"properties\":{\"sessionID\":\"s_big\",\"info\":{\"id\":\"a1\",\"sessionID\":\"s_big\",\"role\":\"assistant\",\"cost\":-3.5,\"tokens\":{\"input\":142000,\"output\":420,\"reasoning\":80,\"cache\":{\"read\":90000,\"write\":1000}}}}}\n\n" +
                    "id: e3\ndata: {\"type\":\"message.updated\",\"properties\":{\"sessionID\":\"s_big\",\"info\":{\"id\":\"a1\",\"sessionID\":\"s_big\",\"role\":\"assistant\",\"cost\":-3.5,\"tokens\":{\"input\":142000,\"output\":420,\"reasoning\":80,\"cache\":{\"read\":90000,\"write\":1000}}}}}\n\n" +
                    "id: e4\ndata: {\"type\":\"session.error\",\"properties\":{\"sessionID\":\"s_big\",\"message\":\"leaked Basic " + basicToken + " and " + secret + "\"}}\n\n";
                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "text/event-stream", sse));
            }
            return Task.FromResult(CreateResponse(HttpStatusCode.NotFound, "text/plain", "not found"));
        });

        var v1Factory = new OpenCodeProviderFactory(() => v1Handler);
        var v1 = Assert.IsType<OpenCodeV1Adapter>(
            await v1Factory.CreateForInstanceAsync(new OpenCodeProviderOptions
            {
                InstanceId = new ProviderInstanceId("v1-h6-h7"),
                BaseUrl = BaseUrl,
                ServerPassword = secret,
                SseMaxReconnectAttempts = 0,
            }));
        await using (v1)
        {
            var session = await v1.OpenSessionAsync(
                new OpenSessionRequest(ThreadId.New(), new OwnerEpoch(1), ProjectId.New(), "/repo", new ModelProfileRef("opencode-v1", 1), null, null, null, [], [], "s_big"),
                CancellationToken.None);

            var events = new List<ProviderEvent>();
            await foreach (var evt in v1.RunTurnAsync(
                               session,
                               new TurnRequest(RunId.New(), new CommandId("u1"), "go", [], DeliveryMode.Steer, new ModelProfileRef("opencode-v1", 1), TurnBudget.Unbounded, true),
                               CancellationToken.None))
            {
                events.Add(evt);
            }

            // Duplicate UsageUpdated deduplicated; V1 inclusive tokens normalized; ContextTokens = Input + CacheRead + CacheWrite.
            var usageEvt = Assert.Single(events.OfType<ProviderEvent.UsageUpdated>());
            Assert.Equal(51_000, usageEvt.Usage.Input);
            Assert.Equal(340, usageEvt.Usage.Output);
            Assert.Equal(90_000, usageEvt.Usage.CacheRead);
            Assert.Equal(1_000, usageEvt.Usage.CacheWrite);
            Assert.Equal(80, usageEvt.Usage.Reasoning);
            Assert.Equal(0m, usageEvt.Usage.CostUsd);
            Assert.Equal(142_000, usageEvt.UsedContextTokens);

            // TurnFailed redacted both Basic token and raw password.
            var failed = Assert.Single(events.OfType<ProviderEvent.TurnFailed>());
            Assert.DoesNotContain(secret, failed.Message, StringComparison.Ordinal);
            Assert.DoesNotContain(basicToken, failed.Message, StringComparison.Ordinal);
            Assert.Contains("<redacted>", failed.Message, StringComparison.Ordinal);

            // Oversized control payload rejected with OpenCodeProtocolException.
            returnOversizedControl = true;
            await Assert.ThrowsAsync<OpenCodeProtocolException>(() => v1.OpenSessionAsync(
                new OpenSessionRequest(ThreadId.New(), new OwnerEpoch(1), ProjectId.New(), "/repo", new ModelProfileRef("opencode-v1", 1), null, null, null, [], [], "s_big"),
                CancellationToken.None));
        }
    }

    [Fact]
    public async Task ROC_H3_H4_H5_V1ReconnectRetries_ProtocolFailClosed_AndStrictCatchupDedup()
    {
        var sseCalls = 0;
        var handler = new DelegateHttpMessageHandler((req, _) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            if (path == "/api/info") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "text/html", "<html></html>"));
            if (path == "/global/health") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"healthy":true,"version":"1.18.32"}"""));
            if (path == "/session/s_v1_r") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"id":"s_v1_r"}"""));
            if (path == "/session/s_v1_r/prompt_async") return Task.FromResult(new HttpResponseMessage(HttpStatusCode.NoContent));
            if (path == "/session/s_v1_r/message")
            {
                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """
                    [
                      {"info":{"id":"a_orphan","sessionID":"s_v1_r","role":"assistant"},"parts":[{"id":"p_o","messageID":"a_orphan","sessionID":"s_v1_r","type":"text","text":"ORPHAN"}]},
                      {"info":{"id":"a_old","parentID":"u_old","sessionID":"s_v1_r","role":"assistant"},"parts":[{"id":"p_old","messageID":"a_old","sessionID":"s_v1_r","type":"text","text":"OLD"}]},
                      {"info":{"id":"a_cur","parentID":"u_cur","sessionID":"s_v1_r","role":"assistant","error":"boom"},"parts":[{"id":"p_cur","messageID":"a_cur","sessionID":"s_v1_r","type":"text","text":"CUR"}]}
                    ]
                    """));
            }
            if (path == "/event")
            {
                var n = Interlocked.Increment(ref sseCalls);
                if (n == 1)
                {
                    return Task.FromResult(CreateResponse(
                        HttpStatusCode.OK,
                        "text/event-stream",
                        "retry: 1\nid: e1\ndata: {\"type\":\"server.connected\",\"properties\":{}}\n\n" +
                        "id: e2\ndata: {\"type\":\"message.part.updated\",\"properties\":{\"delta\":\"IGNORED_NO_SID\",\"part\":{\"id\":\"px\",\"messageID\":\"ax\",\"type\":\"text\",\"text\":\"IGNORED_NO_SID\"}}}\n\n"));
                }

                if (n == 2)
                {
                    // First reconnect fails transport -> retry loop should try attempt #2!
                    return Task.FromException<HttpResponseMessage>(new HttpRequestException("transient"));
                }

                return Task.FromResult(CreateResponse(
                    HttpStatusCode.OK,
                    "text/event-stream",
                    "id: e3\ndata: {\"type\":\"server.connected\",\"properties\":{}}\n\n"));
            }

            return Task.FromResult(CreateResponse(HttpStatusCode.NotFound, "text/plain", "not found"));
        });

        var factory = new OpenCodeProviderFactory(() => handler);
        var v1 = Assert.IsType<OpenCodeV1Adapter>(
            await factory.CreateForInstanceAsync(new OpenCodeProviderOptions
            {
                InstanceId = new ProviderInstanceId("v1-h3-h5"),
                BaseUrl = BaseUrl,
                SseReconnectDelay = TimeSpan.FromMilliseconds(1),
                SseMaxReconnectDelay = TimeSpan.FromMilliseconds(5),
                SseMaxReconnectAttempts = 2,
            }));
        await using (v1)
        {
            var session = await v1.OpenSessionAsync(
                new OpenSessionRequest(ThreadId.New(), new OwnerEpoch(1), ProjectId.New(), "/repo", new ModelProfileRef("opencode-v1", 1), null, null, null, [], [], "s_v1_r"),
                CancellationToken.None);

            var events = new List<ProviderEvent>();
            await foreach (var evt in v1.RunTurnAsync(
                               session,
                               new TurnRequest(RunId.New(), new CommandId("u_cur"), "go", [], DeliveryMode.Steer, new ModelProfileRef("opencode-v1", 1), TurnBudget.Unbounded, true),
                               CancellationToken.None))
            {
                events.Add(evt);
            }

            Assert.Equal(3, sseCalls);
            var text = Assert.Single(events.OfType<ProviderEvent.TextDelta>());
            Assert.Equal("CUR", text.Text);
            var failed = Assert.Single(events.OfType<ProviderEvent.TurnFailed>());
            Assert.Equal("boom", failed.Message);
        }
    }

    [Fact]
    public async Task ROC_M3_HttpBodyReadTimeout_ThrowsTimeoutException()
    {
        var handler = new DelegateHttpMessageHandler((req, _) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            if (path == "/api/info") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"version":"2.3.1","pid":12}"""));
            if (path == "/api/session/s_to")
            {
                var resp = new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StreamContent(new SilentStallAfterPayloadStream("""{"data":{"id":""")),
                };
                resp.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
                return Task.FromResult(resp);
            }
            return Task.FromResult(CreateResponse(HttpStatusCode.NotFound, "text/plain", "not found"));
        });

        var factory = new OpenCodeProviderFactory(() => handler);
        var v2 = await factory.CreateForInstanceAsync(new OpenCodeProviderOptions
        {
            InstanceId = new ProviderInstanceId("v2-m3"),
            BaseUrl = BaseUrl,
            RequestTimeout = TimeSpan.FromMilliseconds(80),
        });
        await using (Assert.IsAssignableFrom<IAsyncDisposable>(v2))
        {
            await Assert.ThrowsAsync<TimeoutException>(() => v2.OpenSessionAsync(
                new OpenSessionRequest(ThreadId.New(), new OwnerEpoch(1), ProjectId.New(), "/repo", new ModelProfileRef("opencode-v2", 1), null, null, null, [], [], "s_to"),
                CancellationToken.None));
        }
    }

    [Fact]
    public async Task Recheck_Med1_V1AndV2_SseProtocolException_FailsClosedWithoutRetryOnInitialMidStreamReconnectAndObserve()
    {
        const string secret = "proto-secret-42";
        var oversizedLine = "data: " + new string('x', OpenCodeSseReader.MaxLineChars + 32) + "\n\n";

        // 1. V1: Initial oversized frame fails closed with Protocol (non-retryable) and does NOT dispatch prompt or retry.
        var v1InitialPrompts = 0;
        var v1InitialSseCalls = 0;
        var v1InitialHandler = new DelegateHttpMessageHandler((req, _) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            if (path == "/api/info") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "text/html", "<html></html>"));
            if (path == "/global/health") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"healthy":true,"version":"1.18.32"}"""));
            if (path == "/session/s_v1_proto") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"id":"s_v1_proto"}"""));
            if (path == "/session/s_v1_proto/prompt_async")
            {
                Interlocked.Increment(ref v1InitialPrompts);
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.NoContent));
            }

            if (path == "/event")
            {
                Interlocked.Increment(ref v1InitialSseCalls);
                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "text/event-stream", oversizedLine));
            }

            return Task.FromResult(CreateResponse(HttpStatusCode.NotFound, "text/plain", "not found"));
        });

        await using (var v1 = Assert.IsType<OpenCodeV1Adapter>(
            await new OpenCodeProviderFactory(() => v1InitialHandler).CreateForInstanceAsync(new OpenCodeProviderOptions
            {
                InstanceId = new ProviderInstanceId("v1-proto-init"),
                BaseUrl = BaseUrl,
                ServerPassword = secret,
                SseReconnectDelay = TimeSpan.Zero,
                SseMaxReconnectAttempts = 3,
            })))
        {
            var session = await v1.OpenSessionAsync(
                new OpenSessionRequest(ThreadId.New(), new OwnerEpoch(1), ProjectId.New(), "/repo", new ModelProfileRef("opencode-v1", 1), null, null, null, [], [], "s_v1_proto"),
                CancellationToken.None);

            var events = new List<ProviderEvent>();
            await foreach (var evt in v1.RunTurnAsync(
                               session,
                               new TurnRequest(RunId.New(), new CommandId("u_init"), "hi", [], DeliveryMode.Steer, new ModelProfileRef("opencode-v1", 1), TurnBudget.Unbounded, true),
                               CancellationToken.None))
            {
                events.Add(evt);
            }

            Assert.Equal(0, v1InitialPrompts);
            Assert.Equal(1, v1InitialSseCalls);
            var failed = Assert.Single(events.OfType<ProviderEvent.TurnFailed>());
            Assert.Equal(ProviderFailureKind.Protocol, failed.Failure);
            Assert.False(failed.Retryable);
        }

        // 2. V1: Mid-stream oversized frame and reconnect non-SSE response never retry.
        var v1MidSseCalls = 0;
        var v1MidHandler = new DelegateHttpMessageHandler((req, _) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            if (path == "/api/info") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "text/html", "<html></html>"));
            if (path == "/global/health") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"healthy":true,"version":"1.18.32"}"""));
            if (path == "/session/s_v1_mid") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"id":"s_v1_mid"}"""));
            if (path == "/session/s_v1_mid/prompt_async") return Task.FromResult(new HttpResponseMessage(HttpStatusCode.NoContent));
            if (path == "/event")
            {
                Interlocked.Increment(ref v1MidSseCalls);
                var payload = "id: e1\ndata: {\"type\":\"server.connected\",\"properties\":{}}\n\n" + oversizedLine;
                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "text/event-stream", payload));
            }

            return Task.FromResult(CreateResponse(HttpStatusCode.NotFound, "text/plain", "not found"));
        });

        await using (var v1 = Assert.IsType<OpenCodeV1Adapter>(
            await new OpenCodeProviderFactory(() => v1MidHandler).CreateForInstanceAsync(new OpenCodeProviderOptions
            {
                InstanceId = new ProviderInstanceId("v1-proto-mid"),
                BaseUrl = BaseUrl,
                SseReconnectDelay = TimeSpan.Zero,
                SseMaxReconnectAttempts = 3,
            })))
        {
            var session = await v1.OpenSessionAsync(
                new OpenSessionRequest(ThreadId.New(), new OwnerEpoch(1), ProjectId.New(), "/repo", new ModelProfileRef("opencode-v1", 1), null, null, null, [], [], "s_v1_mid"),
                CancellationToken.None);

            var events = new List<ProviderEvent>();
            await foreach (var evt in v1.RunTurnAsync(
                               session,
                               new TurnRequest(RunId.New(), new CommandId("u_mid"), "hi", [], DeliveryMode.Steer, new ModelProfileRef("opencode-v1", 1), TurnBudget.Unbounded, true),
                               CancellationToken.None))
            {
                events.Add(evt);
            }

            Assert.Equal(1, v1MidSseCalls);
            var failed = Assert.Single(events.OfType<ProviderEvent.TurnFailed>());
            Assert.Equal(ProviderFailureKind.Protocol, failed.Failure);
            Assert.False(failed.Retryable);
        }

        // 3. V2: Initial oversized line, mid-stream oversized line, reconnect non-SSE HTML, and ObserveSessionEventsAsync
        // all map to Protocol, Retryable: false without retrying.
        var mode = 0; // 0=initial oversized, 1=mid-stream oversized, 2=reconnect non-SSE, 3=observe oversized
        var v2SseCalls = 0;
        var v2Prompts = 0;
        var v2Handler = new DelegateHttpMessageHandler((req, _) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            if (path == "/api/info") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"version":"2.3.1","pid":42}"""));
            if (path == "/api/session/s_v2_proto") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"data":{"id":"s_v2_proto"}}"""));
            if (path == "/api/session/s_v2_proto/prompt")
            {
                Interlocked.Increment(ref v2Prompts);
                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"data":{"id":"u_v2"}}"""));
            }

            if (path == "/api/event")
            {
                var call = Interlocked.Increment(ref v2SseCalls);
                return mode switch
                {
                    0 => Task.FromResult(CreateResponse(HttpStatusCode.OK, "text/event-stream", oversizedLine)),
                    1 => Task.FromResult(CreateResponse(HttpStatusCode.OK, "text/event-stream", "id: 1\ndata: {\"type\":\"server.connected\",\"data\":{}}\n\n" + oversizedLine)),
                    2 when call == 1 => Task.FromResult(CreateResponse(HttpStatusCode.OK, "text/event-stream", "id: 1\ndata: {\"type\":\"server.connected\",\"data\":{}}\n\n")),
                    2 => Task.FromResult(CreateResponse(HttpStatusCode.OK, "text/html", "<html>not sse</html>")),
                    _ => Task.FromResult(CreateResponse(HttpStatusCode.OK, "text/event-stream", oversizedLine)),
                };
            }

            return Task.FromResult(CreateResponse(HttpStatusCode.NotFound, "text/plain", "not found"));
        });

        await using (var v2 = Assert.IsType<OpenCodeV2Adapter>(
            await new OpenCodeProviderFactory(() => v2Handler).CreateForInstanceAsync(new OpenCodeProviderOptions
            {
                InstanceId = new ProviderInstanceId("v2-proto"),
                BaseUrl = BaseUrl,
                SseReconnectDelay = TimeSpan.Zero,
                SseMaxReconnectAttempts = 3,
            })))
        {
            var session = await v2.OpenSessionAsync(
                new OpenSessionRequest(ThreadId.New(), new OwnerEpoch(1), ProjectId.New(), "/repo", new ModelProfileRef("opencode-v2", 1), null, null, null, [], [], "s_v2_proto"),
                CancellationToken.None);

            // Initial read
            mode = 0;
            v2SseCalls = 0;
            v2Prompts = 0;
            var initEvents = new List<ProviderEvent>();
            await foreach (var evt in v2.RunTurnAsync(session, new TurnRequest(RunId.New(), CommandId.New(), "hi", [], DeliveryMode.Steer, new ModelProfileRef("opencode-v2", 1), TurnBudget.Unbounded, true), CancellationToken.None))
            {
                initEvents.Add(evt);
            }

            Assert.Equal(0, v2Prompts);
            Assert.Equal(1, v2SseCalls);
            var initFailed = Assert.Single(initEvents.OfType<ProviderEvent.TurnFailed>());
            Assert.Equal(ProviderFailureKind.Protocol, initFailed.Failure);
            Assert.False(initFailed.Retryable);

            // Mid-stream read
            mode = 1;
            v2SseCalls = 0;
            var midEvents = new List<ProviderEvent>();
            await foreach (var evt in v2.RunTurnAsync(session, new TurnRequest(RunId.New(), CommandId.New(), "hi", [], DeliveryMode.Steer, new ModelProfileRef("opencode-v2", 1), TurnBudget.Unbounded, true), CancellationToken.None))
            {
                midEvents.Add(evt);
            }

            Assert.Equal(1, v2SseCalls);
            var midFailed = Assert.Single(midEvents.OfType<ProviderEvent.TurnFailed>());
            Assert.Equal(ProviderFailureKind.Protocol, midFailed.Failure);
            Assert.False(midFailed.Retryable);

            // Reconnect returns non-SSE HTML -> stops immediately after first reconnect attempt (call #2), does NOT retry 3 times!
            mode = 2;
            v2SseCalls = 0;
            var recEvents = new List<ProviderEvent>();
            await foreach (var evt in v2.RunTurnAsync(session, new TurnRequest(RunId.New(), CommandId.New(), "hi", [], DeliveryMode.Steer, new ModelProfileRef("opencode-v2", 1), TurnBudget.Unbounded, true), CancellationToken.None))
            {
                recEvents.Add(evt);
            }

            Assert.Equal(2, v2SseCalls);
            var recFailed = Assert.Single(recEvents.OfType<ProviderEvent.TurnFailed>());
            Assert.Equal(ProviderFailureKind.Protocol, recFailed.Failure);
            Assert.False(recFailed.Retryable);

            // ObserveSessionEventsAsync -> Protocol, Retryable: false
            mode = 3;
            var obsEvents = new List<ProviderEvent>();
            await foreach (var evt in v2.ObserveSessionEventsAsync(session, RunId.New(), CancellationToken.None))
            {
                obsEvents.Add(evt);
            }

            var obsFailed = Assert.Single(obsEvents.OfType<ProviderEvent.TurnFailed>());
            Assert.Equal(ProviderFailureKind.Protocol, obsFailed.Failure);
            Assert.False(obsFailed.Retryable);
        }
    }

    [Fact]
    public async Task Recheck_Med2_V2ReconcileRecoveredMessages_NeverReplaysPriorTurnsWhenPromptIdMissingOrNull()
    {
        var promptReturnsId = true;
        var sseAttempt = 0;
        var handler = new DelegateHttpMessageHandler((req, _) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            if (path == "/api/info") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"version":"2.3.1","pid":55}"""));
            if (path == "/api/session/s_v2_m2") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"data":{"id":"s_v2_m2"}}"""));
            if (path == "/api/session/s_v2_m2/prompt")
            {
                return Task.FromResult(promptReturnsId
                    ? CreateResponse(HttpStatusCode.OK, "application/json", """{"data":{"id":"msg_u_pending"}}""")
                    : new HttpResponseMessage(HttpStatusCode.NoContent));
            }

            if (path == "/api/session/s_v2_m2/message")
            {
                // Contains prior turn messages; msg_u_pending is NOT yet visible.
                // When promptReturnsId is false, msg_a_current was partially streamed on SSE before drop.
                var json = promptReturnsId
                    ? """{"data":[{"id":"msg_u_old","type":"user","text":"old"},{"id":"msg_a_old","type":"assistant","text":"PRIOR TURN SECRET"}]}"""
                    : """{"data":[{"id":"msg_u_old","type":"user","text":"old"},{"id":"msg_a_old","type":"assistant","text":"PRIOR TURN SECRET"},{"id":"msg_a_cur","type":"assistant","text":"Part1-Part2"}]}""";
                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", json));
            }

            if (path == "/api/event")
            {
                var n = Interlocked.Increment(ref sseAttempt);
                if (n == 1)
                {
                    var initial = promptReturnsId
                        ? "id: 1\ndata: {\"type\":\"server.connected\",\"data\":{}}\n\n"
                        : "id: 1\ndata: {\"type\":\"server.connected\",\"data\":{}}\n\n" +
                          "id: 2\ndata: {\"type\":\"session.text.delta\",\"data\":{\"sessionID\":\"s_v2_m2\",\"messageID\":\"msg_a_cur\",\"text\":\"Part1-\"}}\n\n";
                    return Task.FromResult(CreateResponse(HttpStatusCode.OK, "text/event-stream", initial));
                }

                return Task.FromResult(CreateResponse(
                    HttpStatusCode.OK,
                    "text/event-stream",
                    "id: 3\ndata: {\"type\":\"server.connected\",\"data\":{}}\n\n" +
                    "id: 4\ndata: {\"type\":\"session.execution.succeeded\",\"data\":{\"sessionID\":\"s_v2_m2\"}}\n\n"));
            }

            return Task.FromResult(CreateResponse(HttpStatusCode.NotFound, "text/plain", "not found"));
        });

        await using var v2 = Assert.IsType<OpenCodeV2Adapter>(
            await new OpenCodeProviderFactory(() => handler).CreateForInstanceAsync(new OpenCodeProviderOptions
            {
                InstanceId = new ProviderInstanceId("v2-med2"),
                BaseUrl = BaseUrl,
                SseReconnectDelay = TimeSpan.Zero,
                SseMaxReconnectAttempts = 1,
            }));

        var session = await v2.OpenSessionAsync(
            new OpenSessionRequest(ThreadId.New(), new OwnerEpoch(1), ProjectId.New(), "/repo", new ModelProfileRef("opencode-v2", 1), null, null, null, [], [], "s_v2_m2"),
            CancellationToken.None);

        // Case 1: promptUserMessageId non-empty but not yet in message.list -> must emit NO prior assistant text.
        promptReturnsId = true;
        sseAttempt = 0;
        var case1Events = new List<ProviderEvent>();
        await foreach (var evt in v2.RunTurnAsync(session, new TurnRequest(RunId.New(), CommandId.New(), "turn 2", [], DeliveryMode.Steer, new ModelProfileRef("opencode-v2", 1), TurnBudget.Unbounded, true), CancellationToken.None))
        {
            case1Events.Add(evt);
        }

        Assert.Empty(case1Events.OfType<ProviderEvent.TextDelta>());
        Assert.Single(case1Events.OfType<ProviderEvent.TurnCompleted>());

        // Case 2: promptUserMessageId omitted (204 No Content) -> must NOT replay PRIOR TURN SECRET,
        // while still resuming remaining suffix of msg_a_cur already seen on SSE.
        promptReturnsId = false;
        sseAttempt = 0;
        var case2Events = new List<ProviderEvent>();
        await foreach (var evt in v2.RunTurnAsync(session, new TurnRequest(RunId.New(), CommandId.New(), "turn 3", [], DeliveryMode.Steer, new ModelProfileRef("opencode-v2", 1), TurnBudget.Unbounded, true), CancellationToken.None))
        {
            case2Events.Add(evt);
        }

        var deltas = case2Events.OfType<ProviderEvent.TextDelta>().Select(d => d.Text).ToArray();
        Assert.Equal(["Part1-", "Part2"], deltas);
        Assert.Single(case2Events.OfType<ProviderEvent.TurnCompleted>());
    }

    [Fact]
    public async Task Recheck_Low3_V2ExhaustedSseReconnect_DoesNotClearActiveNativeCompaction()
    {
        const string sessionId = "s_v2_low3";
        var handler = new DelegateHttpMessageHandler((req, _) =>
        {
            var path = req.RequestUri!.AbsolutePath;
            if (path == "/api/info") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"version":"2.3.1","pid":66}"""));
            if (path == $"/api/session/{sessionId}") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", $$$"""{"data":{"id":"{{{sessionId}}}"}}"""));
            if (path == $"/api/session/{sessionId}/prompt") return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", """{"data":{"id":"msg_u1"}}"""));
            if (path == "/api/event")
            {
                return Task.FromResult(CreateResponse(
                    HttpStatusCode.OK,
                    "text/event-stream",
                    "id: 1\ndata: {\"type\":\"server.connected\",\"data\":{}}\n\n" +
                    $"id: 2\ndata: {{\"type\":\"session.compaction.started\",\"data\":{{\"sessionID\":\"{sessionId}\",\"reason\":\"auto\"}}}}\n\n"));
            }

            return Task.FromResult(CreateResponse(HttpStatusCode.NotFound, "text/plain", "not found"));
        });

        await using var v2 = Assert.IsType<OpenCodeV2Adapter>(
            await new OpenCodeProviderFactory(() => handler).CreateForInstanceAsync(new OpenCodeProviderOptions
            {
                InstanceId = new ProviderInstanceId("v2-low3"),
                BaseUrl = BaseUrl,
                SseReconnectDelay = TimeSpan.Zero,
                SseMaxReconnectAttempts = 0, // Immediately exhaust reconnects on SSE EOF.
            }));

        var session = await v2.OpenSessionAsync(
            new OpenSessionRequest(ThreadId.New(), new OwnerEpoch(4), ProjectId.New(), "/repo", new ModelProfileRef("opencode-v2", 1), null, null, null, [], [], sessionId),
            CancellationToken.None);

        var events = new List<ProviderEvent>();
        await foreach (var evt in v2.RunTurnAsync(session, new TurnRequest(RunId.New(), CommandId.New(), "go", [], DeliveryMode.Steer, new ModelProfileRef("opencode-v2", 1), TurnBudget.Unbounded, true), CancellationToken.None))
        {
            events.Add(evt);
        }

        Assert.Single(events.OfType<ProviderEvent.CompactionTriggered>());
        var failed = Assert.Single(events.OfType<ProviderEvent.TurnFailed>());
        Assert.Equal(ProviderFailureKind.Transport, failed.Failure);
        Assert.True(failed.Retryable);
        // Active native compaction must remain tracked until compaction.ended/failed or lease TTL.
        Assert.True(v2.CompactionCoordinator.IsNativeCompactionActive(sessionId));
    }

    private sealed class ManualTimeProvider(DateTimeOffset start) : TimeProvider
    {
        private DateTimeOffset _now = start;
        public override DateTimeOffset GetUtcNow() => _now;
        public void Advance(TimeSpan delta) => _now += delta;
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    private static ReplayHttpProbeCase GetProbeCase(ReplayFixture fixture, string name) =>
        fixture.ProbeCases.Single(c => string.Equals(c.Name, name, StringComparison.Ordinal));

    private static JsonElement GetEntryFrame(ReplayFixture fixture, string label) =>
        fixture.Entries.Single(e => string.Equals(e.Label, label, StringComparison.Ordinal)).Frame!.Value;

    private static HttpResponseMessage CreateProbeResponse(ReplayHttpResponse resp)
    {
        var body = resp.Body is { ValueKind: JsonValueKind.String } s
            ? s.GetString()!
            : resp.Body?.GetRawText() ?? string.Empty;
        return CreateResponse((HttpStatusCode)resp.Status, resp.ContentType, body);
    }

    private static HttpResponseMessage CreateResponse(HttpStatusCode status, string? contentType, string body)
    {
        var response = new HttpResponseMessage(status);
        if (contentType is null)
        {
            response.Content = new ByteArrayContent(Encoding.UTF8.GetBytes(body));
        }
        else
        {
            var mediaType = contentType.Split(';')[0].Trim();
            response.Content = new StringContent(body, Encoding.UTF8, mediaType);
        }

        return response;
    }

    private static string BuildSsePayload(params JsonElement[] events)
    {
        var sb = new StringBuilder();
        foreach (var evt in events)
        {
            if (evt.TryGetProperty("id", out var idEl) && idEl.ValueKind == JsonValueKind.String)
            {
                sb.Append("id: ").Append(idEl.GetString()).Append('\n');
            }

            sb.Append("data: ").Append(evt.GetRawText()).Append("\n\n");
        }

        return sb.ToString();
    }

    private static void AssertOwnerEpochAndMonotonicSequence(
        IReadOnlyList<ProviderEvent> events,
        ProviderInstanceId expectedInstanceId,
        ThreadId expectedThreadId,
        OwnerEpoch expectedEpoch,
        RunId expectedRunId)
    {
        Assert.NotEmpty(events);
        long prevSeq = 0;
        foreach (var evt in events)
        {
            Assert.Equal(expectedInstanceId, evt.InstanceId);
            Assert.Equal(expectedThreadId, evt.ThreadId);
            Assert.Equal(expectedEpoch, evt.OwnerEpoch);
            Assert.Equal(expectedRunId, evt.RunId);
            Assert.True(evt.IsOwnedBy(expectedThreadId, expectedEpoch));
            Assert.True(evt.Sequence > prevSeq, $"Expected strictly monotonic sequence > {prevSeq}, got {evt.Sequence}.");
            prevSeq = evt.Sequence;
        }
    }

    private sealed class DelegateHttpMessageHandler(
        Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> handler) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            handler(request, cancellationToken);
    }

    private sealed class ChannelReadableStream(ChannelReader<string> reader) : Stream
    {
        private byte[] _buffer = [];
        private int _offset;

        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => ReadAsync(buffer, offset, count, CancellationToken.None).GetAwaiter().GetResult();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        public override async ValueTask<int> ReadAsync(Memory<byte> destination, CancellationToken cancellationToken = default)
        {
            while (_offset >= _buffer.Length)
            {
                if (!await reader.WaitToReadAsync(cancellationToken).ConfigureAwait(false))
                {
                    return 0;
                }

                if (reader.TryRead(out var chunk))
                {
                    _buffer = Encoding.UTF8.GetBytes(chunk);
                    _offset = 0;
                }
            }

            var toCopy = Math.Min(destination.Length, _buffer.Length - _offset);
            _buffer.AsSpan(_offset, toCopy).CopyTo(destination.Span);
            _offset += toCopy;
            return toCopy;
        }
    }

    private sealed class SilentStallAfterPayloadStream(string initialPayload) : Stream
    {
        private readonly byte[] _bytes = Encoding.UTF8.GetBytes(initialPayload);
        private int _offset;

        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => _bytes.Length;
        public override long Position { get => _offset; set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        public override async ValueTask<int> ReadAsync(Memory<byte> destination, CancellationToken cancellationToken = default)
        {
            if (_offset < _bytes.Length)
            {
                var toCopy = Math.Min(destination.Length, _bytes.Length - _offset);
                _bytes.AsSpan(_offset, toCopy).CopyTo(destination.Span);
                _offset += toCopy;
                return toCopy;
            }

            // Hang silently until stall timeout cancels this read!
            await Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken).ConfigureAwait(false);
            return 0;
        }
    }
}
