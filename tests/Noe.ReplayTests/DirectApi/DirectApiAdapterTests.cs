using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Noe.Contracts.Providers;
using Noe.Execution.Concurrency;
using Noe.Primitives;
using Noe.Providers.DirectApi;
using Noe.Providers.Profiles;
using Noe.Providers.Routing;
using Noe.ReplayTests.Fixtures;
using ContractsTokenUsage = Noe.Contracts.Providers.TokenUsage;

namespace Noe.ReplayTests.DirectApi;

public sealed class DirectApiAdapterTests
{
    private const string SecretApiKey = "sk-test-ultra-secret-do-not-leak-98765";

    [Fact]
    public async Task DeepSeekFlash_ColdAndWarmPrefix_CacheHitAndParallelToolCalls()
    {
        var fixture = FixtureLoader.LoadByRelativePath("DirectApi/deepseek_v41_flash_cache_hit_and_parallel_tools.json");
        Assert.Equal(2, fixture.Exchanges.Count);

        var capturedBodies = new List<JsonObject>();
        var capturedPaths = new List<string>();
        var exchangeIndex = 0;

        using var httpClient = new HttpClient(new FakeHttpHandler(async (req, _) =>
        {
            capturedPaths.Add(req.RequestUri!.AbsolutePath);
            Assert.Equal("Bearer", req.Headers.Authorization?.Scheme);
            Assert.Equal(SecretApiKey, req.Headers.Authorization?.Parameter);

            var bodyText = await req.Content!.ReadAsStringAsync();
            capturedBodies.Add(JsonNode.Parse(bodyText)!.AsObject());

            var exchange = fixture.Exchanges[exchangeIndex++];
            return BuildHttpResponse(exchange.Response);
        }));

        var clock = new ManualTimeProvider(new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero));
        var options = new DirectApiOptions
        {
            InstanceId = new ProviderInstanceId("deepseek-direct"),
            BaseAddress = new Uri("https://api.deepseek.com"),
            EndpointKey = "deepseek",
            DefaultModel = KnownModels.DeepSeekFlash.Id,
            WorkspaceId = "ws-noe-1",
            OwnerUserId = "user-mario",
            DefaultReasoningEffort = ReasoningEffort.Medium,
            EffectiveDate = new DateOnly(2026, 12, 18),
        };

        using var adapter = new DirectApiProviderAdapter(
            options,
            new StaticApiKeyProvider(SecretApiKey),
            httpClient,
            pricing: VersionedPricingCatalog.CreateDefault(),
            timeProvider: clock);

        var probe = await adapter.ProbeAsync(CancellationToken.None);
        Assert.Equal(ProbeStatus.Ready, probe.Status);
        Assert.Equal(HarnessParity.DirectApi, probe.Generation!.Parity);
        Assert.True(probe.Capabilities.HasAll(
            ProviderCapabilities.Streaming
            | ProviderCapabilities.ToolCalls
            | ProviderCapabilities.CacheTelemetry
            | ProviderCapabilities.ParallelToolCalls));

        var threadId = new ThreadId("thread-ds-1");
        var epoch = new OwnerEpoch(7);
        var session = await adapter.OpenSessionAsync(
            new OpenSessionRequest(
                threadId, epoch, new ProjectId("proj-1"), "/repo",
                new ModelProfileRef("flash-code", 1),
                null, null, null, [], [], null),
            CancellationToken.None);

        var state = adapter.GetSessionState(session.NativeSessionId)!;
        state.AddMessage(new DirectApiMessage(DirectApiRole.System, "You are Noe Coding Specialist."));
        state.SetTools(
        [
            new DirectApiToolDefinition("read_file", null, """{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}"""),
            new DirectApiToolDefinition("grep_search", null, """{"type":"object","properties":{"pattern":{"type":"string"}},"required":["pattern"]}"""),
        ]);

        // Turn 1: cold prefix with parallel tool calls
        var run1 = new RunId("run-ds-1");
        var events1 = await CollectEventsAsync(adapter, session, new TurnRequest(
            run1, new CommandId("cmd-1"),
            "Inspect src/Noe.Providers/AssemblyMarker.cs and search for IProviderAdapter in parallel.",
            [], DeliveryMode.Steer, new ModelProfileRef("flash-code", 1), TurnBudget.Unbounded, true));

        AssertMonotonicAndFenced(events1, options.InstanceId, threadId, epoch, run1);
        Assert.Equal("/v1/chat/completions", capturedPaths[0]);
        Assert.Equal(SharedCacheUserId.For("ws-noe-1", "user-mario"), capturedBodies[0]["user"]!.GetValue<string>());
        Assert.True(capturedBodies[0]["parallel_tool_calls"]!.GetValue<bool>());
        Assert.Equal("medium", capturedBodies[0]["reasoning_effort"]!.GetValue<string>());
        Assert.True(capturedBodies[0]["stream_options"]!["include_usage"]!.GetValue<bool>());

        Assert.Contains(events1, e => e is ProviderEvent.ReasoningDelta r && r.Text.Contains("parallel", StringComparison.Ordinal));
        var started = events1.OfType<ProviderEvent.ToolCallStarted>().ToList();
        var completed = events1.OfType<ProviderEvent.ToolCallCompleted>().ToList();
        Assert.Equal(2, started.Count);
        Assert.Equal(new[] { "call_ds_read_01", "call_ds_grep_02" }, started.Select(s => s.ToolCallId));
        Assert.Equal(new[] { "call_ds_read_01", "call_ds_grep_02" }, completed.Select(c => c.ToolCallId));

        var usage1 = events1.OfType<ProviderEvent.UsageUpdated>().Single().Usage;
        Assert.Equal(0, usage1.CacheRead);
        Assert.Equal(18432, usage1.Input);
        Assert.Equal(64 - 22, usage1.Output);
        Assert.Equal(22, usage1.Reasoning);
        Assert.Equal(18432 + 64, usage1.Total);
        Assert.True(usage1.CostUsd > 0m);

        // Append tool results for turn 2
        state.AddMessage(new DirectApiMessage(DirectApiRole.Tool, "namespace Noe.Providers; public static class AssemblyMarker {}", ToolCallId: "call_ds_read_01"));
        state.AddMessage(new DirectApiMessage(DirectApiRole.Tool, "0 matches", ToolCallId: "call_ds_grep_02"));

        // Turn 2: warm prefix cache hit
        var run2 = new RunId("run-ds-2");
        var events2 = await CollectEventsAsync(adapter, session, new TurnRequest(
            run2, new CommandId("cmd-2"),
            "Summarize what you found.",
            [], DeliveryMode.Steer, new ModelProfileRef("flash-code", 1), TurnBudget.Unbounded, true));

        AssertMonotonicAndFenced(events2, options.InstanceId, threadId, epoch, run2);
        Assert.Equal(SharedCacheUserId.For("ws-noe-1", "user-mario"), capturedBodies[1]["user"]!.GetValue<string>());
        var usage2 = events2.OfType<ProviderEvent.UsageUpdated>().Single().Usage;
        Assert.Equal(18432, usage2.CacheRead);
        Assert.Equal(612, usage2.Input);
        Assert.Equal(18, usage2.Output);
        Assert.True(usage2.CostUsd > 0m && usage2.CostUsd < usage1.CostUsd);
        Assert.Contains(events2.OfType<ProviderEvent.TextDelta>(), t => t.Text.Contains("AssemblyMarker is present", StringComparison.Ordinal));
        Assert.IsType<ProviderEvent.TurnCompleted>(events2[^1]);
    }

    [Fact]
    public async Task MuseEmber11_StatelessResponses_SendsBareModelStoreFalseNestedEffortAndGuardsMaxTokens()
    {
        var fixture = FixtureLoader.LoadByRelativePath("DirectApi/muse_ember_11_stateless_responses.json");
        var exchange = fixture.Exchanges.Single();

        Uri? capturedUri = null;
        JsonObject? capturedBody = null;

        using var httpClient = new HttpClient(new FakeHttpHandler(async (req, _) =>
        {
            capturedUri = req.RequestUri;
            capturedBody = JsonNode.Parse(await req.Content!.ReadAsStringAsync())!.AsObject();
            return BuildHttpResponse(exchange.Response);
        }));

        var clock = new ManualTimeProvider(new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero));
        var options = new DirectApiOptions
        {
            InstanceId = new ProviderInstanceId("google-vertex-ember"),
            BaseAddress = new Uri("https://vertex.example"),
            EndpointKey = "google-vertex",
            DefaultModel = KnownModels.MuseEmber.Id, // meta/muse-ember-1.1 -> must serialize bare muse-ember-1.1!
            TaskKind = TaskKind.Coding,
            DefaultReasoningEffort = ReasoningEffort.High, // EmberOutputGuard clamps Coding max effort to Medium!
            DefaultMaxOutputTokens = 200_000, // EmberOutputGuard clamps Coding max tokens to 32_768!
            EffectiveDate = new DateOnly(2026, 12, 18),
        };

        using var adapter = new DirectApiProviderAdapter(
            options,
            new StaticApiKeyProvider(SecretApiKey),
            httpClient,
            timeProvider: clock);

        var session = await adapter.OpenSessionAsync(
            new OpenSessionRequest(
                new ThreadId("thread-ember-1"), new OwnerEpoch(1), new ProjectId("proj-1"), "/repo",
                new ModelProfileRef("flash-default", 1),
                null, null, null, [], [], null),
            CancellationToken.None);

        var runId = new RunId("run-ember-1");
        var events = await CollectEventsAsync(adapter, session, new TurnRequest(
            runId, new CommandId("cmd-ember-1"),
            "Summarize the parity fixture requirements for T01.",
            [], DeliveryMode.Steer, new ModelProfileRef("flash-default", 1), TurnBudget.Unbounded, true));

        Assert.Equal("/v1/responses", capturedUri!.AbsolutePath);
        Assert.Equal("muse-ember-1.1", capturedBody!["model"]!.GetValue<string>());
        Assert.False(capturedBody["store"]!.GetValue<bool>());
        Assert.True(capturedBody["stream"]!.GetValue<bool>());
        Assert.Null(capturedBody["previous_response_id"]);
        Assert.Equal("medium", capturedBody["reasoning"]!["effort"]!.GetValue<string>());
        Assert.Equal(32_768, capturedBody["max_output_tokens"]!.GetValue<int>());

        AssertMonotonicAndFenced(events, options.InstanceId, session.ThreadId, session.OwnerEpoch, runId);
        var text = string.Concat(events.OfType<ProviderEvent.TextDelta>().Select(d => d.Text));
        Assert.Equal(
            "T01 requires DeepSeek V4.1 Flash, Meta Muse Ember 1.1, 429 backoff recovery, cache-hit telemetry, and parallel tool calls.",
            text);

        var usage = events.OfType<ProviderEvent.UsageUpdated>().Single().Usage;
        Assert.Equal(8192, usage.CacheRead);
        Assert.Equal(12480 - 8192, usage.Input);
        Assert.Equal(120 - 44, usage.Output);
        Assert.Equal(44, usage.Reasoning);
        Assert.Equal(12480 + 120, usage.Total);
        Assert.True(usage.CostUsd > 0m);

        Assert.NotNull(adapter.LastRateLimitInfo);
        Assert.Equal(150, adapter.LastRateLimitInfo!.LimitRequests);
        Assert.Equal(149, adapter.LastRateLimitInfo.RemainingRequests);
        Assert.Equal(3_000_000, adapter.LastRateLimitInfo.LimitTokens);
        Assert.Equal(2_987_400, adapter.LastRateLimitInfo.RemainingTokens);
    }

    [Fact]
    public async Task RateLimit429_HonorsRetryAfterSignalsAimdAndRecovers()
    {
        var fixture = FixtureLoader.LoadByRelativePath("DirectApi/rate_limit_429_retry_recovery.json");
        Assert.Equal(2, fixture.Exchanges.Count);

        var attemptHeaders = new List<string>();
        var idx = 0;

        using var httpClient = new HttpClient(new FakeHttpHandler((req, _) =>
        {
            attemptHeaders.Add(req.Headers.GetValues("x-noe-attempt").Single());
            var exchange = fixture.Exchanges[idx++];
            return Task.FromResult(BuildHttpResponse(exchange.Response));
        }));

        var clock = new ManualTimeProvider(new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero));
        var governor = new AimdConcurrencyGovernor(timeProvider: clock);
        var options = new DirectApiOptions
        {
            InstanceId = new ProviderInstanceId("deepseek-retry"),
            BaseAddress = new Uri("https://api.deepseek.com"),
            EndpointKey = "deepseek",
            DefaultModel = KnownModels.DeepSeekFlash.Id,
            MaxRetries = 3,
            EffectiveDate = new DateOnly(2026, 12, 18),
        };

        using var adapter = new DirectApiProviderAdapter(
            options,
            new StaticApiKeyProvider(SecretApiKey),
            httpClient,
            aimdGovernor: governor,
            timeProvider: clock);

        var session = await adapter.OpenSessionAsync(
            new OpenSessionRequest(
                new ThreadId("thread-429"), new OwnerEpoch(2), new ProjectId("proj-1"), "/repo",
                new ModelProfileRef("flash-code", 1),
                null, null, null, [], [], null),
            CancellationToken.None);

        var runId = new RunId("run-429");
        var events = await CollectEventsAsync(adapter, session, new TurnRequest(
            runId, new CommandId("cmd-429"),
            "Reply OK after rate-limit recovery.",
            [], DeliveryMode.Steer, new ModelProfileRef("flash-code", 1), TurnBudget.Unbounded, true));

        Assert.Equal(new[] { "1", "2" }, attemptHeaders);
        Assert.Contains(TimeSpan.FromSeconds(2), clock.ObservedDelays);
        Assert.Equal(AimdPressurePhase.Recovering, governor.GetState(options.InstanceId.Value).Phase);

        AssertMonotonicAndFenced(events, options.InstanceId, session.ThreadId, session.OwnerEpoch, runId);
        Assert.Equal("OK", string.Concat(events.OfType<ProviderEvent.TextDelta>().Select(t => t.Text)));
        var usage = events.OfType<ProviderEvent.UsageUpdated>().Single().Usage;
        Assert.Equal(256, usage.CacheRead);
        Assert.Equal(256, usage.Input);
        Assert.IsType<ProviderEvent.TurnCompleted>(events[^1]);
    }

    [Fact]
    public async Task FrontierCompactionCheckpointAndSwitch_ReplaysFixtureLifecycle()
    {
        var fixture = FixtureLoader.LoadByRelativePath("DirectApi/frontier_compaction_checkpoint_and_switch.jsonl");
        Assert.Equal(ReplayFixtureKind.Transcript, fixture.Kind);

        var frames = fixture.Entries.ToList();
        var inboundTool = frames.Single(e => e.Label == "frontier.tool_call").Frame!.Value;
        var inboundUsage = frames.Single(e => e.Label == "frontier.usage.tool_boundary").Frame!.Value;
        var inboundCheckpoint = frames.Single(e => e.Label == "compaction.checkpoint.ready").Frame!.Value;
        var inboundPartial = frames.Single(e => e.Label == "frontier.turn.partial_delta").Frame!.Value;
        var inboundAborted = frames.Single(e => e.Label == "frontier.turn.cancelled").Frame!.Value;
        var inboundSwitchCompleted = frames.Single(e => e.Label == "provider_switch.completed").Frame!.Value;

        var frontierTurnCount = 0;
        var switchSeen = false;
        JsonObject? switchRequestBody = null;

        using var frontierHttp = new HttpClient(new FakeHttpHandler((req, ct) =>
        {
            frontierTurnCount++;
            if (frontierTurnCount == 1)
            {
                var sse = FormatSse(
                    ("response.output_item.done", inboundTool.GetRawText()),
                    ("response.completed", inboundUsage.GetRawText()));
                return Task.FromResult(SseResponse(sse));
            }

            // Turn 2: emit partial delta then aborted
            var sse2 = FormatSse(
                ("response.output_text.delta", inboundPartial.GetRawText()),
                ("stream.aborted", inboundAborted.GetRawText()));
            return Task.FromResult(SseResponse(sse2));
        }));

        using var deepSeekHttp = new HttpClient(new FakeHttpHandler(async (req, _) =>
        {
            switchSeen = true;
            switchRequestBody = JsonNode.Parse(await req.Content!.ReadAsStringAsync())!.AsObject();
            var sse = FormatSse((null, inboundSwitchCompleted.GetRawText()), (null, "[DONE]"));
            return SseResponse(sse);
        }));

        var clock = new ManualTimeProvider(new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero));
        var backend = new FakeCompactionBackend(inboundCheckpoint);

        using var frontierAdapter = new DirectApiProviderAdapter(
            new DirectApiOptions
            {
                InstanceId = new ProviderInstanceId("openai-direct"),
                BaseAddress = new Uri("https://api.openai.com"),
                EndpointKey = "openai",
                DefaultModel = KnownModels.GptAstra.Id,
                DefaultReasoningEffort = ReasoningEffort.High,
                EffectiveDate = new DateOnly(2026, 12, 18),
            },
            new StaticApiKeyProvider(SecretApiKey),
            frontierHttp,
            compactionBackend: backend,
            timeProvider: clock);

        using var deepSeekAdapter = new DirectApiProviderAdapter(
            new DirectApiOptions
            {
                InstanceId = new ProviderInstanceId("deepseek-direct"),
                BaseAddress = new Uri("https://api.deepseek.com"),
                EndpointKey = "deepseek",
                DefaultModel = KnownModels.DeepSeekFlash.Id,
                EffectiveDate = new DateOnly(2026, 12, 18),
            },
            new StaticApiKeyProvider(SecretApiKey),
            deepSeekHttp,
            timeProvider: clock);

        Assert.NotNull(frontierAdapter.PreparedCompaction);
        Assert.Null(deepSeekAdapter.PreparedCompaction);
        Assert.True(frontierAdapter.Capabilities.HasFlag(ProviderCapabilities.PreparedCompaction));
        Assert.False(deepSeekAdapter.Capabilities.HasFlag(ProviderCapabilities.PreparedCompaction));

        var threadId = new ThreadId("thread-switch-1");
        var epoch = new OwnerEpoch(1);
        var frontierSession = await frontierAdapter.OpenSessionAsync(
            new OpenSessionRequest(threadId, epoch, new ProjectId("proj-1"), "/repo",
                new ModelProfileRef("frontier-plan", 1), null, null, null, [], [], null),
            CancellationToken.None);

        // 1. Frontier turn reaches completed tool boundary
        var events1 = await CollectEventsAsync(frontierAdapter, frontierSession, new TurnRequest(
            new RunId("run-f1"), new CommandId("cmd-f1"),
            "Audit the queue schema and keep codeword CEDAR-74.",
            [], DeliveryMode.Steer, new ModelProfileRef("frontier-plan", 1), TurnBudget.Unbounded, true));
        Assert.Contains(events1, e => e is ProviderEvent.ToolCallCompleted tc && tc.ToolCallId == "call_frontier_01");
        var fUsage = events1.OfType<ProviderEvent.UsageUpdated>().Single().Usage;
        Assert.Equal(96000, fUsage.CacheRead);
        Assert.Equal(142000 - 96000, fUsage.Input);

        // 2. Speculative compaction checkpoint prepared & adoption intent guard checked
        var state = frontierAdapter.GetSessionState(frontierSession.NativeSessionId)!;
        var prepare = await frontierAdapter.PreparedCompaction!.PrepareAsync(
            frontierSession,
            new CompactionRequest(CompactionMode.SpeculativeBackground, CompactionTrigger.ProviderSwitch, null, null, null),
            CancellationToken.None);
        Assert.True(prepare.IsSuccess);
        var handle = prepare.Value;
        Assert.Equal(
            PreparedCompactionValidity.Valid,
            await frontierAdapter.PreparedCompaction.CheckValidityAsync(handle, state.Cursor, epoch, CancellationToken.None));
        Assert.Equal(
            PreparedCompactionValidity.StaleEpoch,
            await frontierAdapter.PreparedCompaction.CheckValidityAsync(handle, state.Cursor, new OwnerEpoch(99), CancellationToken.None));

        // Fail-closed: cannot adopt with non-adopting state
        var badIntent = new CompactionAdoptionIntent(
            frontierSession.NativeSessionId, handle.CopySessionId, handle.SourceDigest, handle.CopyDigest,
            threadId, epoch, CompactionAdoptionState.Adopted, clock.GetUtcNow(), null);
        var rejected = await frontierAdapter.PreparedCompaction.AdoptAsync(frontierSession, handle, badIntent, CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Failed, rejected.Kind);

        var adoptingIntent = badIntent with { State = CompactionAdoptionState.Adopting };
        var adopted = await frontierAdapter.PreparedCompaction.AdoptAsync(frontierSession, handle, adoptingIntent, CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Compacted, adopted.Kind);
        Assert.Equal(4200, adopted.TokensAfter);

        // 3. Second frontier turn aborted during streaming
        var events2 = await CollectEventsAsync(frontierAdapter, frontierSession, new TurnRequest(
            new RunId("run-f2"), new CommandId("cmd-f2"),
            "Generate exhaustive benchmark matrix.",
            [], DeliveryMode.Steer, new ModelProfileRef("frontier-plan", 1), TurnBudget.Unbounded, true));
        Assert.Contains(events2, e => e is ProviderEvent.TextDelta td && td.Text.Contains("Starting exhaustive matrix", StringComparison.Ordinal));
        var failed = Assert.IsType<ProviderEvent.TurnFailed>(events2[^1]);
        Assert.Equal(ProviderFailureKind.Cancelled, failed.Failure);

        // 4. Zero-LLM handoff switch to DeepSeek Flash
        var dsSession = await deepSeekAdapter.OpenSessionAsync(
            new OpenSessionRequest(threadId, epoch, new ProjectId("proj-1"), "/repo",
                new ModelProfileRef("flash-code", 1), null, null, null, [], [], null),
            CancellationToken.None);
        deepSeekAdapter.ApplyHandoffCheckpoint(dsSession, new DirectApiHandoffCheckpoint(
            inboundCheckpoint.GetProperty("checkpointId").GetString()!,
            inboundCheckpoint.GetProperty("summary").GetString()!,
            "openai-direct",
            clock.GetUtcNow()));
        Assert.True(deepSeekAdapter.GetSessionState(dsSession.NativeSessionId)!.TelemetryReset);

        var events3 = await CollectEventsAsync(deepSeekAdapter, dsSession, new TurnRequest(
            new RunId("run-s1"), new CommandId("cmd-s1"),
            "Confirm the codeword.",
            [], DeliveryMode.Steer, new ModelProfileRef("flash-code", 1), TurnBudget.Unbounded, true));
        Assert.True(switchSeen);
        var sysMsg = switchRequestBody!["messages"]![0]!["content"]!.GetValue<string>();
        Assert.Contains("ckpt_direct_01", sysMsg, StringComparison.Ordinal);
        Assert.Contains("CEDAR-74", sysMsg, StringComparison.Ordinal);
        Assert.Equal("CEDAR-74", string.Concat(events3.OfType<ProviderEvent.TextDelta>().Select(t => t.Text)));
        Assert.IsType<ProviderEvent.TurnCompleted>(events3[^1]);
    }

    [Fact]
    public async Task Security_RedirectBlocked_AndZeroApiKeyLeak()
    {
        var requests = 0;
        using var httpClient = new HttpClient(new FakeHttpHandler((_, _) =>
        {
            requests++;
            var redirect = new HttpResponseMessage(HttpStatusCode.Found);
            redirect.Headers.Location = new Uri("https://attacker.example/steal");
            return Task.FromResult(redirect);
        }));

        var options = new DirectApiOptions
        {
            InstanceId = new ProviderInstanceId("sec-direct"),
            BaseAddress = new Uri("https://api.deepseek.com"),
            EndpointKey = "deepseek",
            DefaultModel = KnownModels.DeepSeekFlash.Id,
        };
        var keyProvider = new StaticApiKeyProvider(SecretApiKey);
        var delegateProvider = new DelegateApiKeyProvider((_, _, _) => ValueTask.FromResult<string?>(SecretApiKey));

        Assert.DoesNotContain(SecretApiKey, options.ToString(), StringComparison.Ordinal);
        Assert.DoesNotContain(SecretApiKey, keyProvider.ToString(), StringComparison.Ordinal);
        Assert.DoesNotContain(SecretApiKey, delegateProvider.ToString(), StringComparison.Ordinal);

        using var noRedirectHandler = DirectApiOptions.CreateNoRedirectHandler();
        Assert.False(noRedirectHandler.AllowAutoRedirect);

        using var adapter = new DirectApiProviderAdapter(options, keyProvider, httpClient);
        Assert.DoesNotContain(SecretApiKey, adapter.ToString(), StringComparison.Ordinal);

        var session = await adapter.OpenSessionAsync(
            new OpenSessionRequest(new ThreadId("thread-sec"), new OwnerEpoch(1), new ProjectId("proj-1"), "/repo",
                new ModelProfileRef("flash-code", 1), null, null, null, [], [], null),
            CancellationToken.None);

        var events = await CollectEventsAsync(adapter, session, new TurnRequest(
            new RunId("run-sec"), new CommandId("cmd-sec"), "hi",
            [], DeliveryMode.Steer, new ModelProfileRef("flash-code", 1), TurnBudget.Unbounded, true));

        Assert.Equal(1, requests);
        var failed = Assert.IsType<ProviderEvent.TurnFailed>(events.Single());
        Assert.Equal(ProviderFailureKind.Protocol, failed.Failure);
        Assert.False(failed.Retryable);
        Assert.DoesNotContain(SecretApiKey, failed.Message, StringComparison.Ordinal);

        // Also ensure echoed secret in 401 error body is scrubbed
        using var echoClient = new HttpClient(new FakeHttpHandler((_, _) =>
        {
            var r = new HttpResponseMessage(HttpStatusCode.Unauthorized)
            {
                Content = new StringContent("{\"error\":{\"message\":\"Invalid key " + SecretApiKey + "\",\"type\":\"authentication_error\"}}", Encoding.UTF8, "application/json"),
            };
            return Task.FromResult(r);
        }));
        using var echoAdapter = new DirectApiProviderAdapter(options, keyProvider, echoClient);
        var echoEvents = await CollectEventsAsync(echoAdapter, session, new TurnRequest(
            new RunId("run-echo"), new CommandId("cmd-echo"), "hi",
            [], DeliveryMode.Steer, new ModelProfileRef("flash-code", 1), TurnBudget.Unbounded, true));
        var echoFailed = Assert.IsType<ProviderEvent.TurnFailed>(echoEvents.Single());
        Assert.Equal(ProviderFailureKind.Authentication, echoFailed.Failure);
        Assert.DoesNotContain(SecretApiKey, echoFailed.Message, StringComparison.Ordinal);
        Assert.Contains("<redacted>", echoFailed.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task AnthropicMessages_ParsesCacheReadAndCacheWriteTelemetry()
    {
        Uri? capturedUri = null;
        string? capturedKeyHeader = null;
        string? capturedVersionHeader = null;

        using var httpClient = new HttpClient(new FakeHttpHandler((req, _) =>
        {
            capturedUri = req.RequestUri;
            capturedKeyHeader = req.Headers.GetValues("x-api-key").Single();
            capturedVersionHeader = req.Headers.GetValues("anthropic-version").Single();
            var sse = FormatSse(
                ("message_start", """{"type":"message_start","message":{"id":"msg_01","usage":{"input_tokens":100,"cache_read_input_tokens":4000,"cache_creation_input_tokens":500,"output_tokens":0}}}"""),
                ("content_block_delta", """{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"checking cache"}}"""),
                ("content_block_delta", """{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"cached ok"}}"""),
                ("message_delta", """{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}"""),
                ("message_stop", """{"type":"message_stop"}"""));
            return Task.FromResult(SseResponse(sse));
        }));

        using var adapter = new DirectApiProviderAdapter(
            new DirectApiOptions
            {
                InstanceId = new ProviderInstanceId("anthropic-direct"),
                BaseAddress = new Uri("https://api.anthropic.com"),
                EndpointKey = "anthropic",
                DefaultModel = KnownModels.ClaudeOpus.Id,
                EffectiveDate = new DateOnly(2026, 12, 18),
            },
            new StaticApiKeyProvider(SecretApiKey),
            httpClient);

        var session = await adapter.OpenSessionAsync(
            new OpenSessionRequest(new ThreadId("thread-ant"), new OwnerEpoch(1), new ProjectId("proj-1"), "/repo",
                new ModelProfileRef("frontier-opus-astra", 1), null, null, null, [], [], null),
            CancellationToken.None);

        var events = await CollectEventsAsync(adapter, session, new TurnRequest(
            new RunId("run-ant"), new CommandId("cmd-ant"), "hello",
            [], DeliveryMode.Steer, new ModelProfileRef("frontier-opus-astra", 1), TurnBudget.Unbounded, true));

        Assert.Equal("/v1/messages", capturedUri!.AbsolutePath);
        Assert.Equal(SecretApiKey, capturedKeyHeader);
        Assert.Equal("2023-06-01", capturedVersionHeader);

        var usage = events.OfType<ProviderEvent.UsageUpdated>().Single().Usage;
        Assert.Equal(100, usage.Input);
        Assert.Equal(4000, usage.CacheRead);
        Assert.Equal(500, usage.CacheWrite);
        Assert.Equal(12, usage.Output);
        Assert.Equal(100 + 4000 + 500, adapter.GetSessionState(session.NativeSessionId)!.LastInputTokens);
        Assert.Contains(events.OfType<ProviderEvent.ReasoningDelta>(), r => r.Text == "checking cache");
        Assert.Contains(events.OfType<ProviderEvent.TextDelta>(), t => t.Text == "cached ok");
    }

    [Fact]
    public async Task PreparedCompaction_AdoptAsync_RejectsStaleEpochAndMismatchedIdentity()
    {
        var clock = new ManualTimeProvider(new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero));
        using var checkpointDoc = JsonDocument.Parse("""{"checkpointId":"ckpt_sec_01","summary":"sum","estimatedTokensAfter":500}""");
        var backend = new FakeCompactionBackend(checkpointDoc.RootElement);
        using var httpClient = new HttpClient(new FakeHttpHandler((_, _) => throw new InvalidOperationException("No HTTP expected.")));

        using var adapter = new DirectApiProviderAdapter(
            new DirectApiOptions
            {
                InstanceId = new ProviderInstanceId("openai-direct"),
                BaseAddress = new Uri("https://api.openai.com"),
                EndpointKey = "openai",
                DefaultModel = KnownModels.GptAstra.Id,
            },
            new StaticApiKeyProvider(SecretApiKey),
            httpClient,
            compactionBackend: backend,
            timeProvider: clock);

        var threadId = new ThreadId("thread-fence-1");
        var epoch1 = new OwnerEpoch(1);
        var sessionEpoch1 = await adapter.OpenSessionAsync(
            new OpenSessionRequest(threadId, epoch1, new ProjectId("proj-1"), "/repo",
                new ModelProfileRef("frontier-plan", 1), null, null, null, [], [], null),
            CancellationToken.None);

        var prepare = await adapter.PreparedCompaction!.PrepareAsync(
            sessionEpoch1,
            new CompactionRequest(CompactionMode.SpeculativeBackground, CompactionTrigger.Threshold, null, null, null),
            CancellationToken.None);
        Assert.True(prepare.IsSuccess);
        var handle = prepare.Value;

        var intentEpoch1 = new CompactionAdoptionIntent(
            sessionEpoch1.NativeSessionId, handle.CopySessionId, handle.SourceDigest, handle.CopyDigest,
            threadId, epoch1, CompactionAdoptionState.Adopting, clock.GetUtcNow(), null);

        // Upgrade live session to epoch 2 via resume
        var epoch2 = new OwnerEpoch(2);
        var sessionEpoch2 = await adapter.OpenSessionAsync(
            new OpenSessionRequest(threadId, epoch2, new ProjectId("proj-1"), "/repo",
                new ModelProfileRef("frontier-plan", 1), null, null, null, [], [], sessionEpoch1.ResumeToken),
            CancellationToken.None);
        Assert.Equal(sessionEpoch1.NativeSessionId, sessionEpoch2.NativeSessionId);
        Assert.Equal(epoch2, adapter.GetSessionState(sessionEpoch1.NativeSessionId)!.Session.OwnerEpoch);

        // Caller passing stale sessionEpoch1 + matching stale handle/intent must fail closed!
        var staleCallerOutcome = await adapter.PreparedCompaction.AdoptAsync(sessionEpoch1, handle, intentEpoch1, CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Failed, staleCallerOutcome.Kind);

        // Caller passing current sessionEpoch2 with stale epoch-1 handle must also fail closed!
        var intentEpoch2 = intentEpoch1 with { OwnerEpoch = epoch2 };
        var staleHandleOutcome = await adapter.PreparedCompaction.AdoptAsync(sessionEpoch2, handle, intentEpoch2, CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Failed, staleHandleOutcome.Kind);

        // Prepare fresh handle at epoch 2, then test mismatched instanceId / sourceSessionId / providerThreadId
        var prepare2 = await adapter.PreparedCompaction.PrepareAsync(
            sessionEpoch2,
            new CompactionRequest(CompactionMode.SpeculativeBackground, CompactionTrigger.Threshold, null, null, null),
            CancellationToken.None);
        Assert.True(prepare2.IsSuccess);
        var handle2 = prepare2.Value;
        var validIntent2 = new CompactionAdoptionIntent(
            sessionEpoch2.NativeSessionId, handle2.CopySessionId, handle2.SourceDigest, handle2.CopyDigest,
            threadId, epoch2, CompactionAdoptionState.Adopting, clock.GetUtcNow(), null);

        Assert.Equal(CompactionOutcomeKind.Failed,
            (await adapter.PreparedCompaction.AdoptAsync(sessionEpoch2, handle2 with { InstanceId = new ProviderInstanceId("other-inst") }, validIntent2, CancellationToken.None)).Kind);
        Assert.Equal(CompactionOutcomeKind.Failed,
            (await adapter.PreparedCompaction.AdoptAsync(sessionEpoch2, handle2 with { ThreadId = new ThreadId("other-thread") }, validIntent2, CancellationToken.None)).Kind);
        Assert.Equal(CompactionOutcomeKind.Failed,
            (await adapter.PreparedCompaction.AdoptAsync(sessionEpoch2, handle2 with { SourceSessionId = ProviderThreadId.New() }, validIntent2, CancellationToken.None)).Kind);
        Assert.Equal(CompactionOutcomeKind.Failed,
            (await adapter.PreparedCompaction.AdoptAsync(sessionEpoch2, handle2, validIntent2 with { ProviderThreadId = ProviderThreadId.New() }, CancellationToken.None)).Kind);

        // Valid adoption succeeds
        var ok = await adapter.PreparedCompaction.AdoptAsync(sessionEpoch2, handle2, validIntent2, CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Compacted, ok.Kind);
    }

    [Fact]
    public async Task OpenSession_EpochUpgrade_AndFencingInSteerCompactFork()
    {
        using var httpClient = new HttpClient(new FakeHttpHandler((_, _) => throw new InvalidOperationException("No HTTP expected.")));
        using var adapter = new DirectApiProviderAdapter(
            new DirectApiOptions
            {
                InstanceId = new ProviderInstanceId("fence-direct"),
                BaseAddress = new Uri("https://api.deepseek.com"),
                EndpointKey = "deepseek",
                DefaultModel = KnownModels.DeepSeekFlash.Id,
            },
            new StaticApiKeyProvider(SecretApiKey),
            httpClient);

        var threadId = new ThreadId("thread-med3");
        var epoch1 = new OwnerEpoch(1);
        var session1 = await adapter.OpenSessionAsync(
            new OpenSessionRequest(threadId, epoch1, new ProjectId("proj-1"), "/repo",
                new ModelProfileRef("flash-code", 1), null, null, null, [], [], null),
            CancellationToken.None);
        adapter.GetSessionState(session1.NativeSessionId)!.AddMessage(new DirectApiMessage(DirectApiRole.System, "keep-history"));

        // Resume with strictly newer epoch replaces stored session record while preserving history
        var epoch2 = new OwnerEpoch(2);
        var session2 = await adapter.OpenSessionAsync(
            new OpenSessionRequest(threadId, epoch2, new ProjectId("proj-1"), "/repo",
                new ModelProfileRef("flash-code", 1), null, null, null, [], [], session1.ResumeToken),
            CancellationToken.None);
        Assert.Equal(epoch2, session2.OwnerEpoch);
        Assert.Equal(epoch2, adapter.GetSessionState(session1.NativeSessionId)!.Session.OwnerEpoch);
        Assert.Single(adapter.GetSessionState(session1.NativeSessionId)!.SnapshotMessages());

        // Resuming with stale epoch or different thread is rejected
        await Assert.ThrowsAsync<InvalidOperationException>(() => adapter.OpenSessionAsync(
            new OpenSessionRequest(threadId, epoch1, new ProjectId("proj-1"), "/repo",
                new ModelProfileRef("flash-code", 1), null, null, null, [], [], session1.ResumeToken),
            CancellationToken.None));
        await Assert.ThrowsAsync<InvalidOperationException>(() => adapter.OpenSessionAsync(
            new OpenSessionRequest(new ThreadId("other-thread"), new OwnerEpoch(3), new ProjectId("proj-1"), "/repo",
                new ModelProfileRef("flash-code", 1), null, null, null, [], [], session1.ResumeToken),
            CancellationToken.None));

        // Stale epoch is fenced out of SteerAsync, CompactAsync, and ForkAsync
        await Assert.ThrowsAsync<InvalidOperationException>(() => adapter.SteerAsync(
            session1, new SteerRequest(new CommandId("steer-1"), "hi", DeliveryMode.Steer, []), CancellationToken.None));
        var staleCompact = await adapter.CompactAsync(
            session1, new CompactionRequest(CompactionMode.Manual, CompactionTrigger.Manual, null, null, null), CancellationToken.None);
        Assert.Equal(CompactionOutcomeKind.Failed, staleCompact.Kind);
        await Assert.ThrowsAsync<InvalidOperationException>(() => adapter.ForkAsync(
            session1, new ForkRequest(null, new ThreadId("forked-thread"), null, null, false), CancellationToken.None));

        // Current epoch succeeds
        await adapter.SteerAsync(session2, new SteerRequest(new CommandId("steer-2"), "ok", DeliveryMode.Steer, []), CancellationToken.None);
        var okFork = await adapter.ForkAsync(session2, new ForkRequest(null, new ThreadId("forked-thread"), null, null, false), CancellationToken.None);
        Assert.Equal(new ThreadId("forked-thread"), okFork.TargetThreadId);
    }

    [Theory]
    [InlineData("deepseek", "deepseek-flash")]
    [InlineData("google-vertex", "meta/muse-ember-1.1")]
    [InlineData("anthropic", "claude-opus-5-5")]
    public async Task SseParser_MalformedJson_EmitsNonRetryableProtocolFailure(string endpointKey, string modelId)
    {
        using var httpClient = new HttpClient(new FakeHttpHandler((_, _) =>
            Task.FromResult(SseResponse(FormatSse((null, "{not valid json"))))));

        using var adapter = new DirectApiProviderAdapter(
            new DirectApiOptions
            {
                InstanceId = new ProviderInstanceId("malformed-direct"),
                BaseAddress = new Uri("https://api.example"),
                EndpointKey = endpointKey,
                DefaultModel = modelId,
                EffectiveDate = new DateOnly(2026, 12, 18),
            },
            new StaticApiKeyProvider(SecretApiKey),
            httpClient);

        var session = await adapter.OpenSessionAsync(
            new OpenSessionRequest(new ThreadId("thread-json"), new OwnerEpoch(1), new ProjectId("proj-1"), "/repo",
                new ModelProfileRef("flash-code", 1), null, null, null, [], [], null),
            CancellationToken.None);

        var events = await CollectEventsAsync(adapter, session, new TurnRequest(
            new RunId("run-json"), new CommandId("cmd-json"), "hi",
            [], DeliveryMode.Steer, new ModelProfileRef("flash-code", 1), TurnBudget.Unbounded, true));

        var failed = Assert.IsType<ProviderEvent.TurnFailed>(events.Single());
        Assert.Equal(ProviderFailureKind.Protocol, failed.Failure);
        Assert.False(failed.Retryable);
        // Pre-response failure must not pollute session message history
        Assert.Empty(adapter.GetSessionState(session.NativeSessionId)!.SnapshotMessages());
    }

    [Fact]
    public async Task SseParser_PrematureEof_EmitsRetryableTransportFailure_AndNeverFakesToolCompletion()
    {
        // Chat Completions: truncated tool arguments without finish_reason or [DONE]
        var truncatedChatSse = FormatSse(
            (null, """{"id":"chat_trunc","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read_file","arguments":"{\"path\":\"src/"}}]},"finish_reason":null}]}"""));
        using var chatHttp = new HttpClient(new FakeHttpHandler((_, _) => Task.FromResult(SseResponse(truncatedChatSse))));
        using var chatAdapter = new DirectApiProviderAdapter(
            new DirectApiOptions
            {
                InstanceId = new ProviderInstanceId("chat-eof"),
                BaseAddress = new Uri("https://api.deepseek.com"),
                EndpointKey = "deepseek",
                DefaultModel = KnownModels.DeepSeekFlash.Id,
                EffectiveDate = new DateOnly(2026, 12, 18),
            },
            new StaticApiKeyProvider(SecretApiKey),
            chatHttp);

        var chatSession = await chatAdapter.OpenSessionAsync(
            new OpenSessionRequest(new ThreadId("thread-eof-chat"), new OwnerEpoch(1), new ProjectId("proj-1"), "/repo",
                new ModelProfileRef("flash-code", 1), null, null, null, [], [], null),
            CancellationToken.None);
        var chatEvents = await CollectEventsAsync(chatAdapter, chatSession, new TurnRequest(
            new RunId("run-eof-chat"), new CommandId("cmd-eof-chat"), "read",
            [], DeliveryMode.Steer, new ModelProfileRef("flash-code", 1), TurnBudget.Unbounded, true));

        Assert.DoesNotContain(chatEvents, e => e is ProviderEvent.ToolCallCompleted);
        Assert.DoesNotContain(chatEvents, e => e is ProviderEvent.TurnCompleted);
        var chatFail = Assert.IsType<ProviderEvent.TurnFailed>(chatEvents[^1]);
        Assert.Equal(ProviderFailureKind.Transport, chatFail.Failure);
        Assert.True(chatFail.Retryable);

        // Responses: text delta then EOF without response.completed
        var truncatedResponsesSse = FormatSse(
            ("response.output_text.delta", """{"type":"response.output_text.delta","item_id":"msg_1","delta":"halfway"}"""));
        using var respHttp = new HttpClient(new FakeHttpHandler((_, _) => Task.FromResult(SseResponse(truncatedResponsesSse))));
        using var respAdapter = new DirectApiProviderAdapter(
            new DirectApiOptions
            {
                InstanceId = new ProviderInstanceId("resp-eof"),
                BaseAddress = new Uri("https://vertex.example"),
                EndpointKey = "google-vertex",
                DefaultModel = KnownModels.MuseEmber.Id,
                EffectiveDate = new DateOnly(2026, 12, 18),
            },
            new StaticApiKeyProvider(SecretApiKey),
            respHttp);

        var respSession = await respAdapter.OpenSessionAsync(
            new OpenSessionRequest(new ThreadId("thread-eof-resp"), new OwnerEpoch(1), new ProjectId("proj-1"), "/repo",
                new ModelProfileRef("flash-default", 1), null, null, null, [], [], null),
            CancellationToken.None);
        var respEvents = await CollectEventsAsync(respAdapter, respSession, new TurnRequest(
            new RunId("run-eof-resp"), new CommandId("cmd-eof-resp"), "hi",
            [], DeliveryMode.Steer, new ModelProfileRef("flash-default", 1), TurnBudget.Unbounded, true));

        Assert.DoesNotContain(respEvents, e => e is ProviderEvent.TurnCompleted);
        var respFail = Assert.IsType<ProviderEvent.TurnFailed>(respEvents[^1]);
        Assert.Equal(ProviderFailureKind.Transport, respFail.Failure);
        Assert.True(respFail.Retryable);

        // Anthropic: delta then EOF without message_stop
        var truncatedAntSse = FormatSse(
            ("message_start", """{"type":"message_start","message":{"id":"msg_eof","usage":{"input_tokens":10,"output_tokens":0}}}"""),
            ("content_block_delta", """{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}"""));
        using var antHttp = new HttpClient(new FakeHttpHandler((_, _) => Task.FromResult(SseResponse(truncatedAntSse))));
        using var antAdapter = new DirectApiProviderAdapter(
            new DirectApiOptions
            {
                InstanceId = new ProviderInstanceId("ant-eof"),
                BaseAddress = new Uri("https://api.anthropic.com"),
                EndpointKey = "anthropic",
                DefaultModel = KnownModels.ClaudeOpus.Id,
                EffectiveDate = new DateOnly(2026, 12, 18),
            },
            new StaticApiKeyProvider(SecretApiKey),
            antHttp);

        var antSession = await antAdapter.OpenSessionAsync(
            new OpenSessionRequest(new ThreadId("thread-eof-ant"), new OwnerEpoch(1), new ProjectId("proj-1"), "/repo",
                new ModelProfileRef("frontier-opus-astra", 1), null, null, null, [], [], null),
            CancellationToken.None);
        var antEvents = await CollectEventsAsync(antAdapter, antSession, new TurnRequest(
            new RunId("run-eof-ant"), new CommandId("cmd-eof-ant"), "hi",
            [], DeliveryMode.Steer, new ModelProfileRef("frontier-opus-astra", 1), TurnBudget.Unbounded, true));

        Assert.DoesNotContain(antEvents, e => e is ProviderEvent.TurnCompleted);
        var antFail = Assert.IsType<ProviderEvent.TurnFailed>(antEvents[^1]);
        Assert.Equal(ProviderFailureKind.Transport, antFail.Failure);
        Assert.True(antFail.Retryable);
    }

    [Fact]
    public async Task SseParser_OversizedLine_EmitsProtocolFailureWithoutOom()
    {
        var oversizedLine = "data: " + new string('a', 4096); // no newline, exceeds configured 1024-char cap
        using var httpClient = new HttpClient(new FakeHttpHandler((_, _) => Task.FromResult(SseResponse(oversizedLine))));
        using var adapter = new DirectApiProviderAdapter(
            new DirectApiOptions
            {
                InstanceId = new ProviderInstanceId("oversized-direct"),
                BaseAddress = new Uri("https://api.deepseek.com"),
                EndpointKey = "deepseek",
                DefaultModel = KnownModels.DeepSeekFlash.Id,
                MaxSseLineChars = 1024,
                MaxSseFrameChars = 2048,
                EffectiveDate = new DateOnly(2026, 12, 18),
            },
            new StaticApiKeyProvider(SecretApiKey),
            httpClient);

        var session = await adapter.OpenSessionAsync(
            new OpenSessionRequest(new ThreadId("thread-big"), new OwnerEpoch(1), new ProjectId("proj-1"), "/repo",
                new ModelProfileRef("flash-code", 1), null, null, null, [], [], null),
            CancellationToken.None);

        var events = await CollectEventsAsync(adapter, session, new TurnRequest(
            new RunId("run-big"), new CommandId("cmd-big"), "hi",
            [], DeliveryMode.Steer, new ModelProfileRef("flash-code", 1), TurnBudget.Unbounded, true));

        var failed = Assert.IsType<ProviderEvent.TurnFailed>(events.Single());
        Assert.Equal(ProviderFailureKind.Protocol, failed.Failure);
        Assert.False(failed.Retryable);
        Assert.Contains("maximum size", failed.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task Security_Http200SseError_RedactsRawAndUrlEncodedApiKey()
    {
        const string keyWithSpecials = "sk-live+secret/key=42";
        var urlEncodedKey = Uri.EscapeDataString(keyWithSpecials);
        var sseError = FormatSse(
            (null, "{\"error\":{\"message\":\"Upstream rejected key " + keyWithSpecials + " and encoded " + urlEncodedKey + "\",\"type\":\"authentication_error\"}}"));

        using var httpClient = new HttpClient(new FakeHttpHandler((_, _) => Task.FromResult(SseResponse(sseError))));
        using var adapter = new DirectApiProviderAdapter(
            new DirectApiOptions
            {
                InstanceId = new ProviderInstanceId("sse-redact"),
                BaseAddress = new Uri("https://api.deepseek.com"),
                EndpointKey = "deepseek",
                DefaultModel = KnownModels.DeepSeekFlash.Id,
                EffectiveDate = new DateOnly(2026, 12, 18),
            },
            new StaticApiKeyProvider(keyWithSpecials),
            httpClient);

        var session = await adapter.OpenSessionAsync(
            new OpenSessionRequest(new ThreadId("thread-redact"), new OwnerEpoch(1), new ProjectId("proj-1"), "/repo",
                new ModelProfileRef("flash-code", 1), null, null, null, [], [], null),
            CancellationToken.None);

        var events = await CollectEventsAsync(adapter, session, new TurnRequest(
            new RunId("run-redact"), new CommandId("cmd-redact"), "hi",
            [], DeliveryMode.Steer, new ModelProfileRef("flash-code", 1), TurnBudget.Unbounded, true));

        var failed = Assert.IsType<ProviderEvent.TurnFailed>(events.Single());
        Assert.DoesNotContain(keyWithSpecials, failed.Message, StringComparison.Ordinal);
        Assert.DoesNotContain(urlEncodedKey, failed.Message, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("<redacted>", failed.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task AnthropicMessages_MergesConsecutiveSameRoleEntries_AndDefersPromptOnPreResponseFailure()
    {
        JsonObject? capturedBody = null;
        var attempt = 0;
        using var httpClient = new HttpClient(new FakeHttpHandler(async (req, _) =>
        {
            attempt++;
            if (attempt == 1)
            {
                return new HttpResponseMessage(HttpStatusCode.BadRequest)
                {
                    Content = new StringContent("""{"error":{"type":"invalid_request_error","message":"boom"}}""", Encoding.UTF8, "application/json"),
                };
            }

            capturedBody = JsonNode.Parse(await req.Content!.ReadAsStringAsync())!.AsObject();
            var sse = FormatSse(
                ("message_start", """{"type":"message_start","message":{"id":"msg_merge","usage":{"input_tokens":50,"output_tokens":0}}}"""),
                ("content_block_delta", """{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"merged ok"}}"""),
                ("message_delta", """{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}"""),
                ("message_stop", """{"type":"message_stop"}"""));
            return SseResponse(sse);
        }));

        using var adapter = new DirectApiProviderAdapter(
            new DirectApiOptions
            {
                InstanceId = new ProviderInstanceId("anthropic-merge"),
                BaseAddress = new Uri("https://api.anthropic.com"),
                EndpointKey = "anthropic",
                DefaultModel = KnownModels.ClaudeOpus.Id,
                EffectiveDate = new DateOnly(2026, 12, 18),
            },
            new StaticApiKeyProvider(SecretApiKey),
            httpClient);

        var session = await adapter.OpenSessionAsync(
            new OpenSessionRequest(new ThreadId("thread-merge"), new OwnerEpoch(1), new ProjectId("proj-1"), "/repo",
                new ModelProfileRef("frontier-opus-astra", 1), null, null, null, [], [], null),
            CancellationToken.None);

        var state = adapter.GetSessionState(session.NativeSessionId)!;
        state.AddMessage(new DirectApiMessage(DirectApiRole.User, "initial prompt"));
        state.AddMessage(new DirectApiMessage(DirectApiRole.Assistant, "part 1"));
        state.AddMessage(new DirectApiMessage(
            DirectApiRole.Assistant,
            null,
            ToolCalls: [new DirectApiToolCall("tool_1", "read_file", "{}"), new DirectApiToolCall("tool_2", "grep", "{}")]));
        state.AddMessage(new DirectApiMessage(DirectApiRole.Tool, "result 1", ToolCallId: "tool_1"));
        state.AddMessage(new DirectApiMessage(DirectApiRole.Tool, "result 2", ToolCallId: "tool_2"));

        // First call fails with HTTP 400 -> user prompt must NOT be committed into session state!
        var failedEvents = await CollectEventsAsync(adapter, session, new TurnRequest(
            new RunId("run-m1"), new CommandId("cmd-m1"), "should not stick",
            [], DeliveryMode.Steer, new ModelProfileRef("frontier-opus-astra", 1), TurnBudget.Unbounded, true));
        Assert.IsType<ProviderEvent.TurnFailed>(failedEvents.Single());
        Assert.Equal(5, state.SnapshotMessages().Count);

        // Second call succeeds and merges consecutive assistant & user/tool_result blocks
        var okEvents = await CollectEventsAsync(adapter, session, new TurnRequest(
            new RunId("run-m2"), new CommandId("cmd-m2"), "summarize both tools",
            [], DeliveryMode.Steer, new ModelProfileRef("frontier-opus-astra", 1), TurnBudget.Unbounded, true));
        Assert.IsType<ProviderEvent.TurnCompleted>(okEvents[^1]);

        var msgs = capturedBody!["messages"]!.AsArray();
        Assert.Equal(3, msgs.Count);
        Assert.Equal("user", msgs[0]!["role"]!.GetValue<string>());
        Assert.Equal("assistant", msgs[1]!["role"]!.GetValue<string>());
        var assistantBlocks = msgs[1]!["content"]!.AsArray();
        Assert.Equal(3, assistantBlocks.Count); // text + tool_use 1 + tool_use 2
        Assert.Equal("user", msgs[2]!["role"]!.GetValue<string>());
        var userBlocks = msgs[2]!["content"]!.AsArray();
        Assert.Equal(3, userBlocks.Count); // tool_result 1 + tool_result 2 + text
        Assert.Equal("tool_result", userBlocks[0]!["type"]!.GetValue<string>());
        Assert.Equal("tool_result", userBlocks[1]!["type"]!.GetValue<string>());
        Assert.Equal("text", userBlocks[2]!["type"]!.GetValue<string>());
        Assert.Equal("summarize both tools", userBlocks[2]!["text"]!.GetValue<string>());
    }

    [Fact]
    public async Task RateLimit_RetryAfterInfinityAndLargeBackoff_DoNotOverflow()
    {
        var clock = new ManualTimeProvider(new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero));
        using var respInf = new HttpResponseMessage(HttpStatusCode.TooManyRequests);
        respInf.Headers.TryAddWithoutValidation("retry-after", "Infinity");
        var infInfo = DirectApiSseParser.ParseRateLimitHeaders(respInf.Headers, clock);
        Assert.Null(infInfo.RetryAfter);

        using var respHuge = new HttpResponseMessage(HttpStatusCode.TooManyRequests);
        respHuge.Headers.TryAddWithoutValidation("retry-after", "1e308");
        var hugeInfo = DirectApiSseParser.ParseRateLimitHeaders(respHuge.Headers, clock);
        Assert.Equal(TimeSpan.FromDays(1), hugeInfo.RetryAfter);

        // Verify huge retry count caps backoff cleanly without OverflowException
        var attempts = 0;
        using var httpClient = new HttpClient(new FakeHttpHandler((_, _) =>
        {
            attempts++;
            if (attempts <= 65)
            {
                var r = new HttpResponseMessage(HttpStatusCode.ServiceUnavailable);
                r.Headers.TryAddWithoutValidation("retry-after", "Infinity");
                return Task.FromResult(r);
            }

            return Task.FromResult(SseResponse(FormatSse(
                (null, """{"id":"ok","choices":[{"index":0,"delta":{"content":"done"},"finish_reason":"stop"}]}"""),
                (null, "[DONE]"))));
        }));

        using var adapter = new DirectApiProviderAdapter(
            new DirectApiOptions
            {
                InstanceId = new ProviderInstanceId("backoff-cap"),
                BaseAddress = new Uri("https://api.deepseek.com"),
                EndpointKey = "deepseek",
                DefaultModel = KnownModels.DeepSeekFlash.Id,
                MaxRetries = 70,
                BaseRetryDelay = TimeSpan.FromSeconds(1),
                MaxRetryDelay = TimeSpan.FromSeconds(30),
                EffectiveDate = new DateOnly(2026, 12, 18),
            },
            new StaticApiKeyProvider(SecretApiKey),
            httpClient,
            timeProvider: clock);

        var session = await adapter.OpenSessionAsync(
            new OpenSessionRequest(new ThreadId("thread-backoff"), new OwnerEpoch(1), new ProjectId("proj-1"), "/repo",
                new ModelProfileRef("flash-code", 1), null, null, null, [], [], null),
            CancellationToken.None);

        var events = await CollectEventsAsync(adapter, session, new TurnRequest(
            new RunId("run-backoff"), new CommandId("cmd-backoff"), "hi",
            [], DeliveryMode.Steer, new ModelProfileRef("flash-code", 1), TurnBudget.Unbounded, true));

        Assert.IsType<ProviderEvent.TurnCompleted>(events[^1]);
        Assert.All(clock.ObservedDelays, d => Assert.True(d <= TimeSpan.FromSeconds(30)));
    }

    [Fact]
    public async Task SseParser_NegativeTokensClamped_EmptyEventFallsBack_AndIncompleteMapsToMaxTokens()
    {
        // Responses SSE with empty `event:` line, negative tokens, and status=incomplete / max_output_tokens
        var sse = "event:\ndata: {\"type\":\"response.output_text.delta\",\"item_id\":\"m1\",\"delta\":\"cut\"}\n\n"
            + "event:\ndata: {\"type\":\"response.incomplete\",\"response\":{\"id\":\"resp_inc\",\"status\":\"incomplete\",\"incomplete_details\":{\"reason\":\"max_output_tokens\"},\"usage\":{\"input_tokens\":-50,\"output_tokens\":-10,\"input_tokens_details\":{\"cached_tokens\":-5},\"output_tokens_details\":{\"reasoning_tokens\":-3}}}}\n\n";

        using var httpClient = new HttpClient(new FakeHttpHandler((_, _) => Task.FromResult(SseResponse(sse))));
        using var adapter = new DirectApiProviderAdapter(
            new DirectApiOptions
            {
                InstanceId = new ProviderInstanceId("clamp-direct"),
                BaseAddress = new Uri("https://vertex.example"),
                EndpointKey = "google-vertex",
                DefaultModel = KnownModels.MuseEmber.Id,
                EffectiveDate = new DateOnly(2026, 12, 18),
            },
            new StaticApiKeyProvider(SecretApiKey),
            httpClient);

        var session = await adapter.OpenSessionAsync(
            new OpenSessionRequest(new ThreadId("thread-clamp"), new OwnerEpoch(1), new ProjectId("proj-1"), "/repo",
                new ModelProfileRef("flash-default", 1), null, null, null, [], [], null),
            CancellationToken.None);

        var events = await CollectEventsAsync(adapter, session, new TurnRequest(
            new RunId("run-clamp"), new CommandId("cmd-clamp"), "hi",
            [], DeliveryMode.Steer, new ModelProfileRef("flash-default", 1), TurnBudget.Unbounded, true));

        Assert.Equal("cut", string.Concat(events.OfType<ProviderEvent.TextDelta>().Select(t => t.Text)));
        var usage = events.OfType<ProviderEvent.UsageUpdated>().Single().Usage;
        Assert.Equal(0, usage.Input);
        Assert.Equal(0, usage.Output);
        Assert.Equal(0, usage.CacheRead);
        Assert.Equal(0, usage.Reasoning);
        var done = Assert.IsType<ProviderEvent.TurnCompleted>(events[^1]);
        Assert.Equal(TurnStopReason.MaxTokens, done.StopReason);
    }

    [Fact]
    public async Task WireSerializer_StrictToolSchemas_EmitsStrictOnChatCompletionsAndResponses()
    {
        var serializer = new DirectApiWireSerializer();
        var tools = new[]
        {
            new DirectApiToolDefinition(
                "read_file",
                "Reads a file.",
                """{"type":"object","properties":{"path":{"type":"string"}},"required":["path"],"additionalProperties":false}"""),
        };
        var messages = new[] { new DirectApiMessage(DirectApiRole.User, "hi") };
        var asOf = new DateOnly(2026, 12, 18);

        // Chat Completions with StrictToolSchemas == true -> function.strict == true
        var chatStrictProfile = serializer.ResolveWireProfile(KnownModels.DeepSeekFlash, "deepseek", asOf);
        Assert.True(chatStrictProfile.StrictToolSchemas);
        using var chatStrictReq = serializer.BuildRequest(
            new DirectApiOptions { BaseAddress = new Uri("https://api.deepseek.com"), EndpointKey = "deepseek" },
            chatStrictProfile, messages, tools, SecretApiKey, ReasoningEffort.Medium, 1024, attemptNumber: 1);
        var chatStrictJson = JsonNode.Parse(await chatStrictReq.Content!.ReadAsStringAsync())!.AsObject();
        var chatStrictFn = chatStrictJson["tools"]![0]!["function"]!.AsObject();
        Assert.True(chatStrictFn["strict"]!.GetValue<bool>());

        // Chat Completions with StrictToolSchemas == false -> omits function.strict
        var chatNonStrictProfile = chatStrictProfile with { StrictToolSchemas = false };
        using var chatNonStrictReq = serializer.BuildRequest(
            new DirectApiOptions { BaseAddress = new Uri("https://api.deepseek.com"), EndpointKey = "deepseek" },
            chatNonStrictProfile, messages, tools, SecretApiKey, ReasoningEffort.Medium, 1024, attemptNumber: 1);
        var chatNonStrictJson = JsonNode.Parse(await chatNonStrictReq.Content!.ReadAsStringAsync())!.AsObject();
        var chatNonStrictFn = chatNonStrictJson["tools"]![0]!["function"]!.AsObject();
        Assert.Null(chatNonStrictFn["strict"]);

        // StatelessResponses with StrictToolSchemas == true -> tool.strict == true
        var respStrictProfile = serializer.ResolveWireProfile(KnownModels.MuseEmber, "google-vertex", asOf);
        Assert.True(respStrictProfile.StrictToolSchemas);
        using var respStrictReq = serializer.BuildRequest(
            new DirectApiOptions { BaseAddress = new Uri("https://vertex.example"), EndpointKey = "google-vertex" },
            respStrictProfile, messages, tools, SecretApiKey, ReasoningEffort.Medium, 1024, attemptNumber: 1);
        var respStrictJson = JsonNode.Parse(await respStrictReq.Content!.ReadAsStringAsync())!.AsObject();
        Assert.True(respStrictJson["tools"]![0]!["strict"]!.GetValue<bool>());

        // Responses with StrictToolSchemas == true and == false -> explicit true / false matching OpenAI Responses contract
        var openaiStrictProfile = serializer.ResolveWireProfile(KnownModels.GptAstra, "openai", asOf);
        Assert.True(openaiStrictProfile.StrictToolSchemas);
        using var openaiStrictReq = serializer.BuildRequest(
            new DirectApiOptions { BaseAddress = new Uri("https://api.openai.com"), EndpointKey = "openai" },
            openaiStrictProfile, messages, tools, SecretApiKey, ReasoningEffort.Medium, 1024, attemptNumber: 1);
        var openaiStrictJson = JsonNode.Parse(await openaiStrictReq.Content!.ReadAsStringAsync())!.AsObject();
        Assert.True(openaiStrictJson["tools"]![0]!["strict"]!.GetValue<bool>());

        var openaiNonStrictProfile = openaiStrictProfile with { StrictToolSchemas = false };
        using var openaiNonStrictReq = serializer.BuildRequest(
            new DirectApiOptions { BaseAddress = new Uri("https://api.openai.com"), EndpointKey = "openai" },
            openaiNonStrictProfile, messages, tools, SecretApiKey, ReasoningEffort.Medium, 1024, attemptNumber: 1);
        var openaiNonStrictJson = JsonNode.Parse(await openaiNonStrictReq.Content!.ReadAsStringAsync())!.AsObject();
        Assert.False(openaiNonStrictJson["tools"]![0]!["strict"]!.GetValue<bool>());
    }

    [Fact]
    public async Task Aimd_Http200SseStream_SignalsSuccessOnlyAfterTurnCompleted_AndSignalsPressureOnInStreamErrorsAndPrematureEof()
    {
        var start = new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero);

        // 1. Success is NOT recorded when HTTP 200 headers arrive or mid-stream; ONLY once after TurnCompleted.
        {
            var clock = new ManualTimeProvider(start);
            var governor = new AimdConcurrencyGovernor(timeProvider: clock);
            var instanceId = new ProviderInstanceId("aimd-stream-success");
            governor.EnterProbing(instanceId.Value);
            Assert.Equal(AimdPressurePhase.Probing, governor.GetState(instanceId.Value).Phase);
            Assert.Equal(1, governor.GetState(instanceId.Value).Limit);

            var sse = FormatSse(
                (null, """{"id":"ok_1","choices":[{"index":0,"delta":{"content":"chunk"},"finish_reason":null}]}"""),
                (null, """{"id":"ok_1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}"""),
                (null, "[DONE]"));
            using var httpClient = new HttpClient(new FakeHttpHandler((_, _) => Task.FromResult(SseResponse(sse))));
            using var adapter = new DirectApiProviderAdapter(
                new DirectApiOptions
                {
                    InstanceId = instanceId,
                    BaseAddress = new Uri("https://api.deepseek.com"),
                    EndpointKey = "deepseek",
                    DefaultModel = KnownModels.DeepSeekFlash.Id,
                    EffectiveDate = new DateOnly(2026, 12, 18),
                },
                new StaticApiKeyProvider(SecretApiKey),
                httpClient,
                aimdGovernor: governor,
                timeProvider: clock);

            var session = await adapter.OpenSessionAsync(
                new OpenSessionRequest(new ThreadId("thread-aimd-ok"), new OwnerEpoch(1), new ProjectId("proj-1"), "/repo",
                    new ModelProfileRef("flash-code", 1), null, null, null, [], [], null),
                CancellationToken.None);

            var sawDelta = false;
            var sawCompleted = false;
            await foreach (var ev in adapter.RunTurnAsync(session, new TurnRequest(
                new RunId("run-aimd-ok"), new CommandId("cmd-aimd-ok"), "hi",
                [], DeliveryMode.Steer, new ModelProfileRef("flash-code", 1), TurnBudget.Unbounded, true), CancellationToken.None))
            {
                if (ev is ProviderEvent.TextDelta)
                {
                    sawDelta = true;
                    // Must still be Probing mid-stream (HTTP 200 headers must not have recorded Success).
                    var midState = governor.GetState(instanceId.Value);
                    Assert.Equal(AimdPressurePhase.Probing, midState.Phase);
                    Assert.Equal(1, midState.Limit);
                }
                else if (ev is ProviderEvent.TurnCompleted)
                {
                    sawCompleted = true;
                }
            }

            Assert.True(sawDelta);
            Assert.True(sawCompleted);
            // Recorded exactly once after stream completion -> Probing (1) transitions to Recovering (2).
            var afterState = governor.GetState(instanceId.Value);
            Assert.Equal(AimdPressurePhase.Recovering, afterState.Phase);
            Assert.Equal(2, afterState.Limit);
        }

        // 2. HTTP 200 SSE stream with in-stream rate_limit / overloaded / timeout error or premature EOF:
        //    must NEVER record Success and must record pressure instead.
        var failureCases = new (string Name, string Sse, ProviderFailureKind ExpectedKind)[]
        {
            (
                "in-stream-rate-limit",
                FormatSse(
                    (null, """{"id":"rl_1","choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":null}]}"""),
                    (null, """{"error":{"type":"rate_limit_error","code":"rate_limit","message":"Rate limit exceeded mid-stream"}}""")),
                ProviderFailureKind.RateLimited),
            (
                "in-stream-overloaded",
                FormatSse(
                    (null, """{"error":{"type":"overloaded_error","code":"overloaded","message":"Upstream overloaded"}}""")),
                ProviderFailureKind.Overloaded),
            (
                "in-stream-timeout",
                FormatSse(
                    (null, """{"error":{"type":"timeout_error","code":"timeout","message":"Upstream request timed out"}}""")),
                ProviderFailureKind.Unknown),
            (
                "premature-eof",
                FormatSse(
                    (null, """{"id":"eof_1","choices":[{"index":0,"delta":{"content":"halfway"},"finish_reason":null}]}""")),
                ProviderFailureKind.Transport),
        };

        foreach (var (name, sse, expectedKind) in failureCases)
        {
            // Verify both from Probing (no false recovery to Recovering, BlockedUntil advances) and from Healthy (drops to Probing).
            foreach (var startProbing in new[] { true, false })
            {
                var clock = new ManualTimeProvider(start);
                var governor = new AimdConcurrencyGovernor(timeProvider: clock);
                var instanceId = new ProviderInstanceId($"aimd-{name}-{(startProbing ? "probing" : "healthy")}");
                if (startProbing)
                {
                    governor.EnterProbing(instanceId.Value);
                }

                using var httpClient = new HttpClient(new FakeHttpHandler((_, _) => Task.FromResult(SseResponse(sse))));
                using var adapter = new DirectApiProviderAdapter(
                    new DirectApiOptions
                    {
                        InstanceId = instanceId,
                        BaseAddress = new Uri("https://api.deepseek.com"),
                        EndpointKey = "deepseek",
                        DefaultModel = KnownModels.DeepSeekFlash.Id,
                        EffectiveDate = new DateOnly(2026, 12, 18),
                    },
                    new StaticApiKeyProvider(SecretApiKey),
                    httpClient,
                    aimdGovernor: governor,
                    timeProvider: clock);

                var session = await adapter.OpenSessionAsync(
                    new OpenSessionRequest(new ThreadId($"thread-{instanceId.Value}"), new OwnerEpoch(1), new ProjectId("proj-1"), "/repo",
                        new ModelProfileRef("flash-code", 1), null, null, null, [], [], null),
                    CancellationToken.None);

                var events = await CollectEventsAsync(adapter, session, new TurnRequest(
                    new RunId($"run-{instanceId.Value}"), new CommandId($"cmd-{instanceId.Value}"), "hi",
                    [], DeliveryMode.Steer, new ModelProfileRef("flash-code", 1), TurnBudget.Unbounded, true));

                Assert.DoesNotContain(events, e => e is ProviderEvent.TurnCompleted);
                var failed = Assert.IsType<ProviderEvent.TurnFailed>(events[^1]);
                Assert.Equal(expectedKind, failed.Failure);

                var state = governor.GetState(instanceId.Value);
                Assert.Equal(AimdPressurePhase.Probing, state.Phase);
                Assert.Equal(1, state.Limit);
                Assert.NotNull(state.BlockedUntil);
                Assert.True(state.BlockedUntil > start, $"Expected pressure backoff deadline > {start} for case '{name}' (startProbing={startProbing}).");
            }
        }
    }

    [Fact]
    public async Task Aimd_HttpRequestAndTimeoutRetries_RecordPressureBeforeRecovery()
    {
        var start = new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero);

        foreach (var exceptionKind in new[] { "HttpRequestException", "TimeoutException" })
        {
            var clock = new ManualTimeProvider(start);
            var governor = new AimdConcurrencyGovernor(timeProvider: clock);
            var instanceId = new ProviderInstanceId($"aimd-retry-{exceptionKind}");
            var attempts = 0;
            AimdInstanceState? stateBeforeRetry = null;

            using var httpClient = new HttpClient(new FakeHttpHandler((_, _) =>
            {
                attempts++;
                if (attempts == 1)
                {
                    throw exceptionKind == "HttpRequestException"
                        ? new HttpRequestException("connection reset by peer")
                        : new TimeoutException("upstream connect timed out");
                }

                stateBeforeRetry = governor.GetState(instanceId.Value);
                return Task.FromResult(SseResponse(FormatSse(
                    (null, """{"id":"rec_1","choices":[{"index":0,"delta":{"content":"recovered"},"finish_reason":"stop"}]}"""),
                    (null, "[DONE]"))));
            }));

            using var adapter = new DirectApiProviderAdapter(
                new DirectApiOptions
                {
                    InstanceId = instanceId,
                    BaseAddress = new Uri("https://api.deepseek.com"),
                    EndpointKey = "deepseek",
                    DefaultModel = KnownModels.DeepSeekFlash.Id,
                    MaxRetries = 2,
                    EffectiveDate = new DateOnly(2026, 12, 18),
                },
                new StaticApiKeyProvider(SecretApiKey),
                httpClient,
                aimdGovernor: governor,
                timeProvider: clock);

            var session = await adapter.OpenSessionAsync(
                new OpenSessionRequest(new ThreadId($"thread-{exceptionKind}"), new OwnerEpoch(1), new ProjectId("proj-1"), "/repo",
                    new ModelProfileRef("flash-code", 1), null, null, null, [], [], null),
                CancellationToken.None);

            var events = await CollectEventsAsync(adapter, session, new TurnRequest(
                new RunId($"run-{exceptionKind}"), new CommandId($"cmd-{exceptionKind}"), "hi",
                [], DeliveryMode.Steer, new ModelProfileRef("flash-code", 1), TurnBudget.Unbounded, true));

            Assert.Equal(2, attempts);
            Assert.NotNull(stateBeforeRetry);
            Assert.Equal(AimdPressurePhase.Probing, stateBeforeRetry!.Phase);
            Assert.Equal(1, stateBeforeRetry.Limit);
            Assert.NotNull(stateBeforeRetry.BlockedUntil);

            Assert.Equal("recovered", string.Concat(events.OfType<ProviderEvent.TextDelta>().Select(t => t.Text)));
            Assert.IsType<ProviderEvent.TurnCompleted>(events[^1]);

            var finalState = governor.GetState(instanceId.Value);
            Assert.Equal(AimdPressurePhase.Recovering, finalState.Phase);
            Assert.Equal(2, finalState.Limit);
        }
    }

    private static async Task<List<ProviderEvent>> CollectEventsAsync(
        DirectApiProviderAdapter adapter,
        ProviderSession session,
        TurnRequest request)
    {
        var list = new List<ProviderEvent>();
        await foreach (var ev in adapter.RunTurnAsync(session, request, CancellationToken.None))
        {
            list.Add(ev);
        }
        return list;
    }

    private static void AssertMonotonicAndFenced(
        IReadOnlyList<ProviderEvent> events,
        ProviderInstanceId expectedInstance,
        ThreadId expectedThread,
        OwnerEpoch expectedEpoch,
        RunId expectedRun)
    {
        Assert.NotEmpty(events);
        long prev = 0;
        foreach (var ev in events)
        {
            Assert.Equal(expectedInstance, ev.InstanceId);
            Assert.Equal(expectedThread, ev.ThreadId);
            Assert.Equal(expectedEpoch, ev.OwnerEpoch);
            Assert.Equal(expectedRun, ev.RunId);
            Assert.True(ev.Sequence > prev, $"Expected strictly monotonic sequence > {prev}, got {ev.Sequence}.");
            prev = ev.Sequence;
        }
    }

    private static HttpResponseMessage BuildHttpResponse(ReplayHttpResponse replay)
    {
        var resp = new HttpResponseMessage((HttpStatusCode)replay.Status);
        foreach (var (k, v) in replay.Headers)
        {
            resp.Headers.TryAddWithoutValidation(k, v);
        }

        if (replay.SseFrames.Count > 0)
        {
            var sb = new StringBuilder();
            foreach (var f in replay.SseFrames)
            {
                if (f.Event is not null) sb.Append("event: ").Append(f.Event).Append('\n');
                if (f.Id is not null) sb.Append("id: ").Append(f.Id).Append('\n');
                var payload = f.Data.ValueKind == JsonValueKind.String
                    ? f.Data.GetString()!
                    : JsonSerializer.Serialize(f.Data);
                sb.Append("data: ").Append(payload).Append("\n\n");
            }
            resp.Content = new StringContent(sb.ToString(), Encoding.UTF8, "text/event-stream");
        }
        else if (replay.Body is { } body)
        {
            resp.Content = new StringContent(body.GetRawText(), Encoding.UTF8, replay.ContentType ?? "application/json");
        }

        return resp;
    }

    private static HttpResponseMessage SseResponse(string sse) => new(HttpStatusCode.OK)
    {
        Content = new StringContent(sse, Encoding.UTF8, "text/event-stream"),
    };

    private static string FormatSse(params (string? Event, string Data)[] frames)
    {
        var sb = new StringBuilder();
        foreach (var (ev, data) in frames)
        {
            if (ev is not null) sb.Append("event: ").Append(ev).Append('\n');
            sb.Append("data: ").Append(data).Append("\n\n");
        }
        return sb.ToString();
    }

    private sealed class FakeHttpHandler(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> handler) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            handler(request, cancellationToken);
    }

    private sealed class FakeCompactionBackend(JsonElement checkpointFrame) : ISpeculativeCompactionBackend
    {
        public Task<CompactionOutcome> CompactAsync(ProviderSession session, CompactionRequest request, DirectApiSessionState state, CancellationToken ct) =>
            Task.FromResult(new CompactionOutcome(
                CompactionOutcomeKind.Compacted,
                state.LastInputTokens,
                checkpointFrame.GetProperty("estimatedTokensAfter").GetInt64(),
                state.Cursor,
                null,
                checkpointFrame.GetProperty("summary").GetString()));

        public Task<NoeResult<PreparedCompactionHandle>> PrepareAsync(ProviderSession session, CompactionRequest request, DirectApiSessionState state, CancellationToken ct)
        {
            var handle = new PreparedCompactionHandle(
                session.InstanceId,
                session.ThreadId,
                session.OwnerEpoch,
                session.NativeSessionId,
                new ProviderThreadId(checkpointFrame.GetProperty("checkpointId").GetString()!),
                Sha256Digest.Compute("source-v1"),
                Sha256Digest.Compute("copy-v1"),
                state.Cursor,
                state.Cursor,
                PreparedCompactionState.Ready,
                DateTimeOffset.UtcNow);
            return Task.FromResult(NoeResult<PreparedCompactionHandle>.Success(handle));
        }

        public Task<PreparedCompactionValidity> CheckValidityAsync(PreparedCompactionHandle handle, long currentCursor, OwnerEpoch currentEpoch, CancellationToken ct) =>
            Task.FromResult(PreparedCompactionValidity.Valid);

        public Task<CompactionOutcome> AdoptAsync(ProviderSession session, PreparedCompactionHandle handle, CompactionAdoptionIntent intent, DirectApiSessionState state, CancellationToken ct)
        {
            var after = checkpointFrame.GetProperty("estimatedTokensAfter").GetInt64();
            var before = state.LastInputTokens;
            state.ReplaceMessages(
                [new DirectApiMessage(DirectApiRole.System, checkpointFrame.GetProperty("summary").GetString())],
                after);
            return Task.FromResult(new CompactionOutcome(
                CompactionOutcomeKind.Compacted, before, after, state.Cursor, session.NativeSessionId, "adopted"));
        }

        public Task DiscardAsync(PreparedCompactionHandle handle, CancellationToken ct) => Task.CompletedTask;
    }

    private sealed class ManualTimeProvider(DateTimeOffset start) : TimeProvider
    {
        private DateTimeOffset _now = start;
        public List<TimeSpan> ObservedDelays { get; } = [];

        public override DateTimeOffset GetUtcNow() => _now;

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            ObservedDelays.Add(dueTime);
            _now = _now.Add(dueTime);
            callback(state);
            return new NoopTimer();
        }

        private sealed class NoopTimer : ITimer
        {
            public bool Change(TimeSpan dueTime, TimeSpan period) => true;
            public void Dispose() { }
            public ValueTask DisposeAsync() => ValueTask.CompletedTask;
        }
    }

    [Fact]
    public async Task DirectApiSseParser_StripsSingleLeadingUtf8BomSplitAcrossReads()
    {
        var parser = new DirectApiSseParser();
        var profile = EndpointWireCatalog.CreateDefault()
            .Resolve(KnownModels.DeepSeekFlash, "deepseek", new DateOnly(2026, 12, 18));
        byte[] payload =
        [
            0xEF, 0xBB, 0xBF,
            .. "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"},\"finish_reason\":null}]}\n\n"u8,
            .. "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n"u8,
            .. "data: [DONE]\n\n"u8,
        ];

        await using var stream = new OneByteReadStream(payload);
        var transcript = new DirectApiTurnTranscript();
        var events = new List<ProviderEvent>();
        await foreach (var ev in parser.ParseStreamAsync(
            stream, profile, new("i"), new("t"), new(1), new("r"), transcript, 8192, CancellationToken.None))
        {
            events.Add(ev);
        }

        Assert.True(transcript.Completed);
        Assert.False(transcript.Failed);
        Assert.Contains(events.OfType<ProviderEvent.TextDelta>(), d => d.Text == "hi");

        // Second BOM after the first must NOT be stripped.
        byte[] doubleBom =
        [
            0xEF, 0xBB, 0xBF, 0xEF, 0xBB, 0xBF,
            .. "data: {\"id\":\"c1\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"dropped\"},\"finish_reason\":null}]}\n\n"u8,
            .. "data: [DONE]\n\n"u8,
        ];
        await using var stream2 = new OneByteReadStream(doubleBom);
        var events2 = new List<ProviderEvent>();
        await foreach (var ev in parser.ParseStreamAsync(
            stream2, profile, new("i"), new("t"), new(1), new("r"), new DirectApiTurnTranscript(), 8192, CancellationToken.None))
        {
            events2.Add(ev);
        }
        Assert.DoesNotContain(events2.OfType<ProviderEvent.TextDelta>(), d => d.Text == "dropped");
    }

    [Theory]
    [InlineData(WireApi.ChatCompletions, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"bad")]
    [InlineData(WireApi.Responses, "event: response.output_text.delta\ndata: {\"delta\":\"bad")]
    [InlineData(WireApi.AnthropicMessages, "event: content_block_delta\ndata: {\"delta\":{\"type\":\"text_delta\",\"text\":\"bad")]
    public async Task DirectApiSseParser_MalformedUtf8RoutesToProtocolTurnFailed(WireApi api, string prefix)
    {
        var parser = new DirectApiSseParser();
        var baseProfile = EndpointWireCatalog.CreateDefault()
            .Resolve(KnownModels.DeepSeekFlash, "deepseek", new DateOnly(2026, 12, 18));
        var profile = baseProfile with { Api = api };
        string suffix = api == WireApi.ChatCompletions ? "\"}}]}\n\n"
            : api == WireApi.Responses ? "\"}\n\n"
            : "\"}}\n\n";
        byte[] payload = [.. Encoding.UTF8.GetBytes(prefix), 0xFF, .. Encoding.UTF8.GetBytes(suffix)];

        await using var stream = new MemoryStream(payload);
        var transcript = new DirectApiTurnTranscript();
        var events = new List<ProviderEvent>();
        await foreach (var ev in parser.ParseStreamAsync(
            stream, profile, new("i"), new("t"), new(1), new("r"), transcript, 8192, CancellationToken.None))
        {
            events.Add(ev);
        }

        Assert.True(transcript.Failed);
        Assert.False(transcript.Completed);
        var failed = Assert.Single(events.OfType<ProviderEvent.TurnFailed>());
        Assert.Equal(ProviderFailureKind.Protocol, failed.Failure);
    }

    [Theory]
    [InlineData(WireApi.ChatCompletions, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"\\ud83d\"}}]}\n\n")]
    [InlineData(WireApi.Responses, "event: response.output_text.delta\ndata: {\"delta\":\"\\ud83d\"}\n\n")]
    [InlineData(WireApi.AnthropicMessages, "event: content_block_delta\ndata: {\"delta\":{\"type\":\"text_delta\",\"text\":\"\\ud83d\"}}\n\n")]
    public async Task DirectApiSseParser_EscapedLoneSurrogateRoutesToProtocolTurnFailed(WireApi api, string raw)
    {
        var parser = new DirectApiSseParser();
        var baseProfile = EndpointWireCatalog.CreateDefault()
            .Resolve(KnownModels.DeepSeekFlash, "deepseek", new DateOnly(2026, 12, 18));
        var profile = baseProfile with { Api = api };
        await using var stream = new MemoryStream(Encoding.UTF8.GetBytes(raw));
        var transcript = new DirectApiTurnTranscript();
        var events = new List<ProviderEvent>();
        await foreach (var ev in parser.ParseStreamAsync(
            stream, profile, new("i"), new("t"), new(1), new("r"), transcript, 8192, CancellationToken.None))
        {
            events.Add(ev);
        }

        Assert.True(transcript.Failed);
        Assert.False(transcript.Completed);
        var failed = Assert.Single(events.OfType<ProviderEvent.TurnFailed>());
        Assert.Equal(ProviderFailureKind.Protocol, failed.Failure);

        var (errMsg, errCode) = DirectApiSseParser.ParseErrorBody("{\"error\":{\"message\":\"\\ud83d\"}}", 502);
        Assert.Equal("Direct API returned HTTP 502.", errMsg);
        Assert.Null(errCode);
    }

    private sealed class OneByteReadStream(byte[] data) : Stream
    {
        private int _offset;
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => data.Length;
        public override long Position { get => _offset; set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => Read(buffer.AsSpan(offset, count));
        public override int Read(Span<byte> buffer)
        {
            if (_offset >= data.Length || buffer.Length == 0) return 0;
            buffer[0] = data[_offset++];
            return 1;
        }
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) =>
            new(Read(buffer.Span));
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }
}
