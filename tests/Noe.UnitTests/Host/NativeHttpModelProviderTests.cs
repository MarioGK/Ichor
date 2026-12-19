using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;
using Noe.Contracts.Ui;
using Noe.Host.Agents;
using Noe.Host.Agents.Providers;

namespace Noe.UnitTests.Host;

/// <summary>Wire-level tests for <see cref="NativeHttpModelProvider"/> against a real loopback Kestrel server.</summary>
public sealed class NativeHttpModelProviderTests
{
    private static readonly JsonElement s_readSchema = JsonDocument.Parse(
        """{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}""").RootElement.Clone();

    private static readonly NativeProviderOptions s_fast = new()
    {
        BaseRetryDelay = TimeSpan.FromMilliseconds(5),
        MaxRetryDelay = TimeSpan.FromMilliseconds(50),
        IdleTimeout = TimeSpan.FromSeconds(10),
    };

    [Fact]
    public async Task ChatCompletions_StreamsTextReasoningToolCallsAndUsage_AndReplaysToolHistory()
    {
        await using var server = await LoopbackServer.StartAsync(async (ctx, _) =>
        {
            await Sse(ctx,
                """{"choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"hmm"}}]}""",
                """{"choices":[{"index":0,"delta":{"content":"Hel"}}]}""",
                """{"choices":[{"index":0,"delta":{"content":"lo"}}]}""",
                """{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"read","arguments":"{\"pa"}}]}}]}""",
                """{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\":\"a.txt\"}"}}]}}]}""",
                """{"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"call_b","type":"function","function":{"name":"read","arguments":"{}"}}]}}]}""",
                """{"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}""",
                """{"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":30,"prompt_tokens_details":{"cached_tokens":100}}}""",
                "[DONE]");
        });
        using var provider = server.Provider();

        var request = Request(server, "openai-chat", TeamSubscriptionKind.ApiKey, messages:
        [
            NoeChatMessage.UserText("read a"),
            new(NoeChatRole.Assistant, [new NoeContentPart.Text("ok"), new NoeContentPart.ToolCall("call_0", "read", """{"path":"x"}""")]),
            new(NoeChatRole.Tool, [new NoeContentPart.ToolResult("call_0", "contents", false)]),
        ]);
        var events = await Collect(provider, request);

        Assert.Equal(
        [
            new NoeModelEvent.ReasoningDelta("hmm"),
            new NoeModelEvent.TextDelta("Hel"),
            new NoeModelEvent.TextDelta("lo"),
            new NoeModelEvent.ToolCall("call_a", "read", """{"path":"a.txt"}"""),
            new NoeModelEvent.ToolCall("call_b", "read", "{}"),
            new NoeModelEvent.Usage(120, 30, 100, 0),
            new NoeModelEvent.Completed(NoeStopReason.ToolUse),
        ], events);

        var seen = Assert.Single(server.Requests);
        Assert.Equal("/v1/chat/completions", seen.Path);
        Assert.Equal("Bearer sk-test", seen.Headers["Authorization"]);
        var body = seen.Json;
        Assert.Equal("gpt-test", body.GetProperty("model").GetString());
        Assert.True(body.GetProperty("stream").GetBoolean());
        Assert.True(body.GetProperty("stream_options").GetProperty("include_usage").GetBoolean());
        Assert.Equal("thread-cache", body.GetProperty("prompt_cache_key").GetString());
        Assert.Equal("high", body.GetProperty("reasoning_effort").GetString());
        var messages = body.GetProperty("messages");
        Assert.Equal("system", messages[0].GetProperty("role").GetString());
        Assert.Equal("You are Noe.", messages[0].GetProperty("content").GetString());
        Assert.Equal("ok", messages[2].GetProperty("content").GetString());
        var replayed = messages[2].GetProperty("tool_calls")[0];
        Assert.Equal("call_0", replayed.GetProperty("id").GetString());
        Assert.Equal("""{"path":"x"}""", replayed.GetProperty("function").GetProperty("arguments").GetString());
        Assert.Equal("tool", messages[3].GetProperty("role").GetString());
        Assert.Equal("call_0", messages[3].GetProperty("tool_call_id").GetString());
        var tool = body.GetProperty("tools")[0];
        Assert.Equal("function", tool.GetProperty("type").GetString());
        Assert.Equal("object", tool.GetProperty("function").GetProperty("parameters").GetProperty("type").GetString());
    }

    [Fact]
    public async Task Responses_StreamsTextAndFunctionCalls_StatelessWithFullHistory()
    {
        await using var server = await LoopbackServer.StartAsync(async (ctx, _) =>
        {
            await Sse(ctx,
                """{"type":"response.created","response":{"id":"r1"}}""",
                """{"type":"response.reasoning_summary_text.delta","delta":"plan"}""",
                """{"type":"response.output_text.delta","delta":"Let me look."}""",
                """{"type":"response.function_call_arguments.delta","item_id":"fc1","delta":"{\"path\""}""",
                """{"type":"response.output_item.done","item":{"type":"function_call","id":"fc1","call_id":"call_9","name":"read","arguments":"{\"path\":\"b\"}"}}""",
                """{"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":50,"output_tokens":7,"input_tokens_details":{"cached_tokens":40}}}}""");
        });
        using var provider = server.Provider();

        var request = Request(server, "openai-responses", TeamSubscriptionKind.ApiKey, messages:
        [
            NoeChatMessage.UserText("hi"),
            new(NoeChatRole.Assistant, [new NoeContentPart.ToolCall("call_1", "read", "")]),
            new(NoeChatRole.Tool, [new NoeContentPart.ToolResult("call_1", "data", true)]),
        ]);
        var events = await Collect(provider, request);

        Assert.Equal(
        [
            new NoeModelEvent.ReasoningDelta("plan"),
            new NoeModelEvent.TextDelta("Let me look."),
            new NoeModelEvent.ToolCall("call_9", "read", """{"path":"b"}"""),
            new NoeModelEvent.Usage(50, 7, 40, 0),
            new NoeModelEvent.Completed(NoeStopReason.ToolUse),
        ], events);

        var seen = Assert.Single(server.Requests);
        Assert.Equal("/v1/responses", seen.Path);
        var body = seen.Json;
        Assert.False(body.GetProperty("store").GetBoolean());
        Assert.Equal("You are Noe.", body.GetProperty("instructions").GetString());
        Assert.Equal(64, body.GetProperty("max_output_tokens").GetInt32());
        Assert.Equal("high", body.GetProperty("reasoning").GetProperty("effort").GetString());
        Assert.Equal("auto", body.GetProperty("reasoning").GetProperty("summary").GetString());
        var input = body.GetProperty("input");
        Assert.Equal("input_text", input[0].GetProperty("content")[0].GetProperty("type").GetString());
        Assert.Equal("function_call", input[1].GetProperty("type").GetString());
        Assert.Equal("{}", input[1].GetProperty("arguments").GetString());
        Assert.Equal("function_call_output", input[2].GetProperty("type").GetString());
        Assert.Equal("call_1", input[2].GetProperty("call_id").GetString());
        Assert.False(body.GetProperty("tools")[0].GetProperty("strict").GetBoolean());
    }

    [Fact]
    public async Task Anthropic_StreamsTextToolUseAndCacheUsage_WithAlternatingHistoryAndCacheBreakpoints()
    {
        await using var server = await LoopbackServer.StartAsync(async (ctx, _) =>
        {
            await Sse(ctx,
                """{"type":"message_start","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":900,"cache_creation_input_tokens":50,"output_tokens":1}}}""",
                """{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}""",
                """{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"think"}}""",
                """{"type":"content_block_stop","index":0}""",
                """{"type":"ping"}""",
                """{"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}""",
                """{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Reading."}}""",
                """{"type":"content_block_stop","index":1}""",
                """{"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_1","name":"read","input":{}}}""",
                """{"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\"path\":"}}""",
                """{"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"\"c\"}"}}""",
                """{"type":"content_block_stop","index":2}""",
                """{"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":42}}""",
                """{"type":"message_stop"}""");
        });
        using var provider = server.Provider();

        // Base without /v1 (Anthropic SDK convention) must still reach /v1/messages.
        var request = Request(server, "anthropic", TeamSubscriptionKind.ApiKey, baseUrl: server.BaseUrl, messages:
        [
            NoeChatMessage.UserText("go"),
            new(NoeChatRole.Assistant, [new NoeContentPart.Text("calling"), new NoeContentPart.ToolCall("toolu_0", "read", """{"path":"a"}""")]),
            new(NoeChatRole.Tool, [new NoeContentPart.ToolResult("toolu_0", "boom", true)]),
            NoeChatMessage.UserText("and then?"),
        ]);
        var events = await Collect(provider, request);

        Assert.Equal(
        [
            new NoeModelEvent.ReasoningDelta("think"),
            new NoeModelEvent.TextDelta("Reading."),
            new NoeModelEvent.ToolCall("toolu_1", "read", """{"path":"c"}"""),
            new NoeModelEvent.Usage(960, 42, 900, 50),
            new NoeModelEvent.Completed(NoeStopReason.ToolUse),
        ], events);

        var seen = Assert.Single(server.Requests);
        Assert.Equal("/v1/messages", seen.Path);
        Assert.Equal("sk-test", seen.Headers["x-api-key"]);
        Assert.Equal("2023-06-01", seen.Headers["anthropic-version"]);
        Assert.False(seen.Headers.ContainsKey("Authorization"));
        var body = seen.Json;
        Assert.Equal(64, body.GetProperty("max_tokens").GetInt32());
        Assert.False(body.TryGetProperty("thinking", out _));
        Assert.False(body.TryGetProperty("reasoning_effort", out _));
        Assert.Equal("ephemeral", body.GetProperty("system")[0].GetProperty("cache_control").GetProperty("type").GetString());
        Assert.Equal("ephemeral", body.GetProperty("tools")[0].GetProperty("cache_control").GetProperty("type").GetString());
        Assert.Equal("object", body.GetProperty("tools")[0].GetProperty("input_schema").GetProperty("type").GetString());

        var messages = body.GetProperty("messages");
        Assert.Equal(3, messages.GetArrayLength()); // user, assistant, user(tool_result + text)
        Assert.Equal(["user", "assistant", "user"], messages.EnumerateArray().Select(m => m.GetProperty("role").GetString()));
        var toolUse = messages[1].GetProperty("content")[1];
        Assert.Equal("tool_use", toolUse.GetProperty("type").GetString());
        Assert.Equal("a", toolUse.GetProperty("input").GetProperty("path").GetString());
        var merged = messages[2].GetProperty("content");
        Assert.Equal("tool_result", merged[0].GetProperty("type").GetString());
        Assert.Equal("toolu_0", merged[0].GetProperty("tool_use_id").GetString());
        Assert.True(merged[0].GetProperty("is_error").GetBoolean());
        Assert.Equal("and then?", merged[1].GetProperty("text").GetString());
        Assert.True(merged[1].TryGetProperty("cache_control", out _));
    }

    [Fact]
    public async Task CompatibleEndpoint_NoKeyNoCacheKey_UsesFullUrlAsIs_AndEndTurn()
    {
        await using var server = await LoopbackServer.StartAsync(async (ctx, _) =>
        {
            await Sse(ctx,
                """{"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1}}""",
                "[DONE]");
        });
        using var provider = server.Provider();

        var request = Request(server, "openai-chat", TeamSubscriptionKind.OpenAiCompatibleEndpoint,
            baseUrl: server.BaseUrl + "/v1/chat/completions", credential: NoeModelCredential.None);
        var events = await Collect(provider, request);

        Assert.Equal(
            [new NoeModelEvent.TextDelta("hi"), new NoeModelEvent.Usage(3, 1, 0, 0), new NoeModelEvent.Completed(NoeStopReason.EndTurn)],
            events);
        var seen = Assert.Single(server.Requests);
        Assert.Equal("/v1/chat/completions", seen.Path);
        Assert.False(seen.Headers.ContainsKey("Authorization"));
        Assert.False(seen.Json.TryGetProperty("prompt_cache_key", out _));
    }

    [Fact]
    public async Task TransientFailures_AreRetriedBeforeTheFirstEvent()
    {
        await using var server = await LoopbackServer.StartAsync(async (ctx, attempt) =>
        {
            if (attempt == 1)
            {
                ctx.Response.StatusCode = 529;
                await ctx.Response.WriteAsync("""{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}""");
                return;
            }

            if (attempt == 2)
            {
                ctx.Response.StatusCode = 429;
                ctx.Response.Headers.RetryAfter = "0";
                await ctx.Response.WriteAsync("""{"error":{"type":"rate_limit_error","message":"slow down"}}""");
                return;
            }

            await Sse(ctx, """{"type":"message_start","message":{"usage":{"input_tokens":1}}}""", """{"type":"message_stop"}""");
        });
        using var provider = server.Provider();

        var events = await Collect(provider, Request(server, "anthropic", TeamSubscriptionKind.ApiKey));

        Assert.Equal(NoeStopReason.EndTurn, Assert.IsType<NoeModelEvent.Completed>(events[^1]).Reason);
        Assert.Equal(3, server.Requests.Count);
    }

    [Theory]
    [InlineData(401, """{"error":{"type":"authentication_error","message":"invalid x-api-key"}}""", NoeModelErrorKind.Auth)]
    [InlineData(400, """{"error":{"code":"context_length_exceeded","message":"This model's maximum context length is 8192 tokens"}}""", NoeModelErrorKind.ContextOverflow)]
    [InlineData(400, """{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 210000 tokens > 200000 maximum"}}""", NoeModelErrorKind.ContextOverflow)]
    [InlineData(429, """{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}""", NoeModelErrorKind.QuotaExhausted)]
    [InlineData(404, """{"error":{"message":"The model `nope` does not exist"}}""", NoeModelErrorKind.ModelUnavailable)]
    [InlineData(400, """{"error":{"type":"invalid_request_error","message":"tools.0: bad schema"}}""", NoeModelErrorKind.InvalidRequest)]
    [InlineData(500, "not json", NoeModelErrorKind.Transient)]
    public async Task HttpFailures_AreClassified_AndOnlyTransientOnesRetry(int status, string body, NoeModelErrorKind expected)
    {
        await using var server = await LoopbackServer.StartAsync(async (ctx, _) =>
        {
            ctx.Response.StatusCode = status;
            await ctx.Response.WriteAsync(body);
        });
        using var provider = server.Provider();

        var ex = await Assert.ThrowsAsync<NoeModelException>(() => Collect(provider, Request(server, "openai-chat", TeamSubscriptionKind.ApiKey)));

        Assert.Equal(expected, ex.Kind);
        Assert.Contains($"HTTP {status}", ex.Message);
        Assert.DoesNotContain("sk-test", ex.Message);
        Assert.Equal(expected == NoeModelErrorKind.Transient ? s_fast.MaxAttempts : 1, server.Requests.Count);
    }

    [Fact]
    public async Task StreamErrorAfterOutput_IsThrownWithoutRetry()
    {
        await using var server = await LoopbackServer.StartAsync(async (ctx, _) =>
        {
            await Sse(ctx,
                """{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}""",
                """{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}""");
        });
        using var provider = server.Provider();
        var seen = new List<NoeModelEvent>();

        var ex = await Assert.ThrowsAsync<NoeModelException>(async () =>
        {
            await foreach (var e in provider.StreamAsync(Request(server, "anthropic", TeamSubscriptionKind.ApiKey), CancellationToken.None))
            {
                seen.Add(e);
            }
        });

        Assert.Equal(NoeModelErrorKind.Transient, ex.Kind);
        Assert.Equal([new NoeModelEvent.TextDelta("partial")], seen);
        Assert.Single(server.Requests);
    }

    [Theory]
    [InlineData("openai-chat", """{"choices":[{"delta":{"content":"x"}}]}""")]
    [InlineData("openai-responses", """{"type":"response.output_text.delta","delta":"x"}""")]
    [InlineData("anthropic", """{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"x"}}""")]
    public async Task TruncatedStream_FailsAsTransient(string providerType, string onlyEvent)
    {
        await using var server = await LoopbackServer.StartAsync((ctx, _) => Sse(ctx, onlyEvent));
        using var provider = server.Provider();

        var ex = await Assert.ThrowsAsync<NoeModelException>(() => Collect(provider, Request(server, providerType, TeamSubscriptionKind.ApiKey)));

        Assert.Equal(NoeModelErrorKind.Transient, ex.Kind);
    }

    [Fact]
    public async Task IdleStream_TimesOutAsTransient()
    {
        await using var server = await LoopbackServer.StartAsync(async (ctx, _) =>
        {
            await Sse(ctx, """{"choices":[{"delta":{"content":"x"}}]}""");
            await Task.Delay(Timeout.Infinite, ctx.RequestAborted);
        });
        using var provider = server.Provider(s_fast with { IdleTimeout = TimeSpan.FromMilliseconds(300) });

        var sw = Stopwatch.StartNew();
        var ex = await Assert.ThrowsAsync<NoeModelException>(() => Collect(provider, Request(server, "openai-chat", TeamSubscriptionKind.ApiKey)));

        Assert.Equal(NoeModelErrorKind.Transient, ex.Kind);
        Assert.Contains("idle", ex.Message);
        Assert.True(sw.Elapsed < TimeSpan.FromSeconds(5), $"took {sw.Elapsed}");
    }

    [Fact]
    public async Task Cancellation_MidStream_ThrowsOperationCanceled_AndAbortsTheResponse()
    {
        var aborted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var server = await LoopbackServer.StartAsync(async (ctx, _) =>
        {
            ctx.RequestAborted.Register(() => aborted.TrySetResult());
            await Sse(ctx, """{"choices":[{"delta":{"content":"first"}}]}""");
            await Task.Delay(Timeout.Infinite, ctx.RequestAborted);
        });
        using var provider = server.Provider();
        using var cts = new CancellationTokenSource();

        var sw = Stopwatch.StartNew();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () =>
        {
            await foreach (var e in provider.StreamAsync(Request(server, "openai-chat", TeamSubscriptionKind.ApiKey), cts.Token))
            {
                Assert.Equal(new NoeModelEvent.TextDelta("first"), e);
                cts.Cancel();
            }
        });

        Assert.True(sw.Elapsed < TimeSpan.FromSeconds(5), $"took {sw.Elapsed}");
        await aborted.Task.WaitAsync(TimeSpan.FromSeconds(5));
    }

    [Fact]
    public async Task OversizedStream_FailsClosed()
    {
        var chunk = "{\"choices\":[{\"delta\":{\"content\":\"" + new string('x', 4096) + "\"}}]}";
        await using var server = await LoopbackServer.StartAsync((ctx, _) => Sse(ctx, [.. Enumerable.Repeat(chunk, 64)]));
        using var provider = server.Provider(s_fast with { MaxResponseBytes = 32 * 1024 });

        var ex = await Assert.ThrowsAsync<NoeModelException>(() => Collect(provider, Request(server, "openai-chat", TeamSubscriptionKind.ApiKey)));

        Assert.Equal(NoeModelErrorKind.Other, ex.Kind);
        Assert.Contains("exceeded", ex.Message);
    }

    [Fact]
    public async Task UnsupportedAudio_FailsBeforeAnyRequest_AndImagesAreInlined()
    {
        var dir = Directory.CreateTempSubdirectory("noe-native-provider-");
        try
        {
            var audio = Path.Combine(dir.FullName, "a.ogg");
            var image = Path.Combine(dir.FullName, "p.png");
            await File.WriteAllBytesAsync(audio, [1, 2, 3]);
            await File.WriteAllBytesAsync(image, [137, 80, 78, 71]);
            await using var server = await LoopbackServer.StartAsync(async (ctx, _) =>
                await Sse(ctx, """{"choices":[{"delta":{},"finish_reason":"stop"}]}""", "[DONE]"));
            using var provider = server.Provider();

            var withAudio = Request(server, "anthropic", TeamSubscriptionKind.ApiKey, messages:
                [new(NoeChatRole.User, [new NoeContentPart.Text("listen"), new NoeContentPart.File(audio, "audio/ogg", "a.ogg")])]);
            var ex = await Assert.ThrowsAsync<NoeModelException>(() => Collect(provider, withAudio));
            Assert.Equal(NoeModelErrorKind.InvalidRequest, ex.Kind);
            Assert.Equal("Audio input is not supported by this model.", ex.Message);
            Assert.Empty(server.Requests);

            var withImage = Request(server, "openai-chat", TeamSubscriptionKind.ApiKey, messages:
                [new(NoeChatRole.User, [new NoeContentPart.Text("look"), new NoeContentPart.File(image, "image/png", "p.png")])]);
            await Collect(provider, withImage);
            var content = Assert.Single(server.Requests).Json.GetProperty("messages")[1].GetProperty("content");
            Assert.Equal("text", content[0].GetProperty("type").GetString());
            Assert.Equal("data:image/png;base64,iVBORw==", content[1].GetProperty("image_url").GetProperty("url").GetString());
        }
        finally
        {
            dir.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task SharedPooledHandler_ReusesConnectionsAcrossInstances()
    {
        await using var server = await LoopbackServer.StartAsync(async (ctx, _) =>
            await Sse(ctx, """{"choices":[{"delta":{"content":"x"},"finish_reason":"stop"}]}""", "[DONE]"));

        for (var i = 0; i < 4; i++)
        {
            using var provider = new NativeHttpModelProvider(); // process-wide pooled handler
            await Collect(provider, Request(server, "openai-chat", TeamSubscriptionKind.ApiKey));
        }

        Assert.Equal(4, server.Requests.Count);
        Assert.Single(server.Requests.Select(r => r.ConnectionId).Distinct());
    }

    [Theory]
    [InlineData("anthropic", TeamSubscriptionKind.ApiKey, null, true)]
    [InlineData("openai-chat", TeamSubscriptionKind.ApiKey, null, true)]
    [InlineData("openai-responses", TeamSubscriptionKind.ApiKey, null, true)]
    [InlineData("mistral", TeamSubscriptionKind.ApiKey, null, true)]
    [InlineData("xai", TeamSubscriptionKind.ApiKey, null, true)]
    [InlineData("openai-chat", TeamSubscriptionKind.OpenAiCompatibleEndpoint, "http://10.0.0.5:8000/v1", true)]
    [InlineData("openai-responses", TeamSubscriptionKind.OpenAiCompatibleEndpoint, "https://llm.lan/v1", true)]
    [InlineData("google-genai", TeamSubscriptionKind.ApiKey, null, false)]
    [InlineData("codex-cli", TeamSubscriptionKind.CodexCli, null, false)]
    [InlineData("claude-code", TeamSubscriptionKind.ClaudeCodeCli, null, false)]
    [InlineData("openai-chat", TeamSubscriptionKind.OpenAiCompatibleEndpoint, "ftp://bad", false)]
    public void Supports_CoversHttpWiresOnly(string type, TeamSubscriptionKind kind, string? url, bool expected)
    {
        using var provider = new NativeHttpModelProvider();
        Assert.Equal(expected, provider.Supports(new NoeModelEndpoint("p", type, kind, url, "m")));
    }

    [Fact]
    public void AddNoeModelClients_RegistersSingletonBeforeEngineFallback()
    {
        var services = new ServiceCollection().AddNoeModelClients();
        services.TryAddSingleton<INoeModelClient, UnavailableModelClient>(); // the engine's fallback, added later
        using var sp = services.BuildServiceProvider();

        var client = sp.GetRequiredService<INoeModelClient>();
        var composite = Assert.IsType<NoeCompositeModelClient>(client);
        Assert.Contains(composite.Clients, implementation => implementation is NativeHttpModelProvider);
        Assert.Contains(composite.Clients, implementation => implementation is GeminiModelClient);
        Assert.Same(client, sp.GetRequiredService<INoeModelClient>());
    }

    private static NoeModelRequest Request(
        LoopbackServer server,
        string providerType,
        TeamSubscriptionKind kind,
        string? baseUrl = null,
        NoeModelCredential? credential = null,
        IReadOnlyList<NoeChatMessage>? messages = null,
        string? effort = "high") =>
        new(
            new NoeModelEndpoint("test", providerType, kind, baseUrl ?? server.BaseUrl + "/v1", providerType == "anthropic" ? "claude-test" : "gpt-test"),
            credential ?? new NoeModelCredential("sk-test"),
            "You are Noe.",
            messages ?? [NoeChatMessage.UserText("hello")],
            [new NoeToolSpec("read", "Read a file.", s_readSchema)],
            MaxOutputTokens: 64,
            CacheKey: "thread-cache",
            ReasoningEffort: effort);

    private static async Task<List<NoeModelEvent>> Collect(INoeModelClient provider, NoeModelRequest request)
    {
        var events = new List<NoeModelEvent>();
        await foreach (var e in provider.StreamAsync(request, CancellationToken.None))
        {
            events.Add(e);
        }

        return events;
    }

    private static async Task Sse(HttpContext ctx, params string[] data)
    {
        ctx.Response.ContentType = "text/event-stream";
        foreach (var d in data)
        {
            await ctx.Response.WriteAsync($"data: {d}\n\n", ctx.RequestAborted);
            await ctx.Response.Body.FlushAsync(ctx.RequestAborted);
        }
    }

    private sealed record SeenRequest(string Path, Dictionary<string, string> Headers, JsonElement Json, string ConnectionId);

    private sealed class LoopbackServer : IAsyncDisposable
    {
        private readonly WebApplication _app;
        private readonly SocketsHttpHandler _handler = new() { PooledConnectionLifetime = TimeSpan.FromMinutes(1) };

        private LoopbackServer(WebApplication app) => _app = app;

        public ConcurrentQueue<SeenRequest> Requests { get; } = new();

        public string BaseUrl { get; private set; } = "";

        public static async Task<LoopbackServer> StartAsync(Func<HttpContext, int, Task> respond)
        {
            var builder = WebApplication.CreateSlimBuilder();
            builder.Logging.ClearProviders();
            builder.WebHost.UseUrls("http://127.0.0.1:0");
            var app = builder.Build();
            var server = new LoopbackServer(app);
            var attempts = 0;
            app.Run(async ctx =>
            {
                using var doc = await JsonDocument.ParseAsync(ctx.Request.Body);
                server.Requests.Enqueue(new SeenRequest(
                    ctx.Request.Path,
                    ctx.Request.Headers.ToDictionary(h => h.Key, h => h.Value.ToString(), StringComparer.OrdinalIgnoreCase),
                    doc.RootElement.Clone(),
                    ctx.Connection.Id));
                await respond(ctx, Interlocked.Increment(ref attempts));
            });
            await app.StartAsync();
            server.BaseUrl = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!
                .Addresses.Single().TrimEnd('/');
            return server;
        }

        public NativeHttpModelProvider Provider(NativeProviderOptions? options = null) =>
            new(options ?? s_fast, _handler);

        public async ValueTask DisposeAsync()
        {
            _handler.Dispose();
            using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(2));
            await _app.StopAsync(stop.Token);
            await _app.DisposeAsync();
        }
    }
}
