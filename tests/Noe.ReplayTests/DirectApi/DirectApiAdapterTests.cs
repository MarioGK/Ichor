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
        Assert.Equal(64, usage1.Output);
        Assert.Equal(22, usage1.Reasoning);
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
        Assert.Equal(120, usage.Output);
        Assert.Equal(44, usage.Reasoning);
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
        Assert.Contains(events.OfType<ProviderEvent.ReasoningDelta>(), r => r.Text == "checking cache");
        Assert.Contains(events.OfType<ProviderEvent.TextDelta>(), t => t.Text == "cached ok");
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
}
