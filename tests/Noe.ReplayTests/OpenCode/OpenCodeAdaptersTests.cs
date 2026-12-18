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

        // First CompactAsync succeeds.
        var compact1 = await adapter.CompactAsync(
            session,
            new CompactionRequest(CompactionMode.Manual, CompactionTrigger.Manual, CommandId.New(), null, null),
            CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Compacted, compact1.Kind);
        Assert.Contains("msg_v2_cmp_1", compact1.Reason ?? string.Empty);

        // Second CompactAsync when server returns 409 Conflict -> gracefully skipped and marks native compaction active!
        var compact409 = await adapter.CompactAsync(
            session,
            new CompactionRequest(CompactionMode.Manual, CompactionTrigger.Manual, CommandId.New(), null, null),
            CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Skipped, compact409.Kind);
        Assert.Contains("CompactionAlreadyRunningError", compact409.Reason ?? string.Empty);
        Assert.True(adapter.CompactionCoordinator.IsNativeCompactionActive(sessionId));

        // Reset to observe live SSE start -> local mutual exclusion rejection -> SSE end -> release.
        adapter.CompactionCoordinator.ClearNativeCompaction(sessionId);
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
                return Task.FromResult(CreateResponse(HttpStatusCode.OK, "application/json", recoveryListResponse));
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
