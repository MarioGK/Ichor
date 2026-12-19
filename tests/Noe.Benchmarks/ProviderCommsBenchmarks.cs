using System.Globalization;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using BenchmarkDotNet.Attributes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Server.Kestrel.Core;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Noe.Primitives;
using Noe.Provider.Antigravity.Protocol;
using Noe.Provider.Antigravity.Transport;
using Noe.Provider.OpenCode.Lifecycle;
using Noe.Provider.OpenCode.Probe;
using Noe.Providers.Claude.Protocol;
using Noe.Providers.Claude.Transport;
using Noe.Providers.Codex.Protocol;
using Noe.Providers.DirectApi;
using Noe.Providers.Profiles;

namespace Noe.Benchmarks;

/// <summary>
/// End-to-end provider communication latency and allocation benchmarks across:
/// Cloud DirectApi SSE, Claude stream-json NDJSON, Codex JSON-RPC 2.0, Antigravity ACP,
/// and OpenCode direct loopback HTTP/1.1 &amp; HTTP/2 keep-alive SSE vs per-request setup.
/// </summary>
[MemoryDiagnoser]
public class ProviderCommsBenchmarks
{
    private const int DeltaCount = 250;
    private const int MaxClaudeLineBytes = 1 * 1024 * 1024;
    private const string CodexApprovalResultJson = "{\"decision\":\"accept\"}";

    // 1. Cloud DirectApi SSE
    private byte[] _directApiSsePayload = null!;
    private DirectApiSseParser _directApiParser = null!;
    private EndpointWireProfile _chatWireProfile = null!;
    private ProviderInstanceId _instanceId;
    private ThreadId _threadId;
    private OwnerEpoch _ownerEpoch;
    private RunId _runId;

    // 2. Claude NDJSON stream
    private byte[][] _claudeChunks = null!;
    private ClaudeLineSplitter _claudeSplitter = null!;
    private List<ClaudeStreamLine> _claudeLines = null!;

    // 3. Codex JSON-RPC 2.0
    private string[] _codexInboundLines = null!;

    // 4. Antigravity ACP multiplexed JSON-RPC 2.0
    private CountingAcpClientHandler _acpHandler = null!;
    private AntigravityAcpConnection _acpConnection = null!;

    // 5. OpenCode direct loopback HTTP/1.1 & HTTP/2 SSE
    private byte[] _openCodeSsePayload = null!;
    private OpenCodeSseOptions _openCodeSseOptions = null!;
    private WebApplication _http1App = null!;
    private WebApplication _http2App = null!;
    private Uri _http1EventUri = null!;
    private Uri _http2EventUri = null!;
    private OpenCodeSseReader _http1KeepAliveReader = null!;
    private OpenCodeSseReader _http2KeepAliveReader = null!;

    [GlobalSetup]
    public async Task Setup()
    {
        SetupDirectApi();
        SetupClaude();
        SetupCodex();
        SetupAntigravityAcp();
        await SetupOpenCodeLoopbackAsync().ConfigureAwait(false);
    }

    [GlobalCleanup]
    public async Task Cleanup()
    {
        _http1KeepAliveReader?.Dispose();
        _http2KeepAliveReader?.Dispose();

        if (_acpConnection is not null)
        {
            await _acpConnection.DisposeAsync().ConfigureAwait(false);
        }

        if (_http1App is not null)
        {
            await _http1App.StopAsync().ConfigureAwait(false);
            await _http1App.DisposeAsync().ConfigureAwait(false);
        }

        if (_http2App is not null)
        {
            await _http2App.StopAsync().ConfigureAwait(false);
            await _http2App.DisposeAsync().ConfigureAwait(false);
        }
    }

    [Benchmark]
    public async Task<int> DirectApi_SseStream_250TokenDeltas()
    {
        using var stream = new MemoryStream(_directApiSsePayload, writable: false);
        var transcript = new DirectApiTurnTranscript();
        var eventCount = 0;

        await foreach (var _ in _directApiParser.ParseStreamAsync(
            stream,
            _chatWireProfile,
            _instanceId,
            _threadId,
            _ownerEpoch,
            _runId,
            transcript,
            contextWindowTokens: 128_000,
            CancellationToken.None).ConfigureAwait(false))
        {
            eventCount++;
        }

        if (!transcript.Completed || eventCount != DeltaCount + 1)
        {
            throw new InvalidOperationException(
                $"Expected {DeltaCount + 1} completed DirectApi events, observed {eventCount} (Completed={transcript.Completed}).");
        }

        return eventCount;
    }

    [Benchmark]
    public int Claude_NdjsonSplitAndParse_250Chunks()
    {
        _claudeLines.Clear();

        for (var i = 0; i < _claudeChunks.Length; i++)
        {
            _claudeSplitter.Push(_claudeChunks[i], _claudeLines);
        }

        _claudeSplitter.Finish(_claudeLines);

        var parsed = 0;
        for (var i = 0; i < _claudeLines.Count; i++)
        {
            var frame = ClaudeStreamFrame.Parse(_claudeLines[i], MaxClaudeLineBytes);
            if (frame.Kind == ClaudeFrameKind.Json)
            {
                parsed++;
            }
        }

        if (parsed != DeltaCount)
        {
            throw new InvalidOperationException($"Expected {DeltaCount} Claude stream frames, observed {parsed}.");
        }

        return parsed;
    }

    [Benchmark]
    public int Codex_JsonRpcEncodeDecode_250Messages()
    {
        var totalChars = 0;
        var parsed = 0;

        for (var i = 0; i < _codexInboundLines.Length; i++)
        {
            if (!CodexJsonRpcProtocol.TryParseInboundLine(_codexInboundLines[i], out var frame, out var error))
            {
                throw new InvalidOperationException($"Failed to parse Codex JSON-RPC frame {i}: {error}");
            }

            parsed++;

            string encoded = frame.Kind == CodexRpcFrameKind.ServerRequest
                ? CodexJsonRpcProtocol.BuildServerRequestResult(frame, CodexApprovalResultJson)
                : CodexJsonRpcProtocol.BuildTurnSteer(
                    id: i + 1,
                    threadId: "thr-bench",
                    expectedTurnId: "turn-1",
                    clientUserMessageId: "msg-bench",
                    messageText: "continue");

            totalChars += encoded.Length;
        }

        if (parsed != DeltaCount)
        {
            throw new InvalidOperationException($"Expected {DeltaCount} Codex JSON-RPC frames, observed {parsed}.");
        }

        return totalChars;
    }

    [Benchmark]
    public async Task<int> Antigravity_AcpStream_250Notifications()
    {
        _acpHandler.Reset();

        var parameters = new JsonObject
        {
            ["sessionId"] = "agy-ses-bench",
            ["prompt"] = "Stream 250 benchmark tokens.",
        };

        var response = await _acpConnection
            .RequestAsync("session/prompt", parameters, CancellationToken.None, bounded: false)
            .ConfigureAwait(false);

        var notifications = _acpHandler.NotificationCount;
        if (!response.IsSuccess || notifications != DeltaCount)
        {
            throw new InvalidOperationException(
                $"Expected {DeltaCount} ACP notifications with success response, observed {notifications} (IsSuccess={response.IsSuccess}).");
        }

        return notifications;
    }

    [Benchmark(Baseline = true)]
    public async Task<int> OpenCode_Loopback_Http1_PerRequestSetup_250SseDeltas()
    {
        using var handler = new HttpVersionDelegatingHandler(
            new SocketsHttpHandler
            {
                AllowAutoRedirect = false,
                UseCookies = false,
                PooledConnectionLifetime = TimeSpan.Zero,
            },
            HttpVersion.Version11,
            HttpVersionPolicy.RequestVersionExact,
            connectionClose: true);

        using var reader = new OpenCodeSseReader(handler, disposeHandler: false);
        return await DrainOpenCodeSseAsync(reader, _http1EventUri).ConfigureAwait(false);
    }

    [Benchmark]
    public Task<int> OpenCode_Loopback_Http1_KeepAlive_250SseDeltas() =>
        DrainOpenCodeSseAsync(_http1KeepAliveReader, _http1EventUri);

    [Benchmark]
    public Task<int> OpenCode_Loopback_Http2_KeepAlive_250SseDeltas() =>
        DrainOpenCodeSseAsync(_http2KeepAliveReader, _http2EventUri);

    private async Task<int> DrainOpenCodeSseAsync(OpenCodeSseReader reader, Uri eventUri)
    {
        var count = 0;
        var chars = 0;

        await foreach (var frame in reader.ReadAsync(eventUri, _openCodeSseOptions, CancellationToken.None).ConfigureAwait(false))
        {
            count++;
            chars += frame.Data.Length;
        }

        if (count != DeltaCount)
        {
            throw new InvalidOperationException($"Expected {DeltaCount} OpenCode SSE frames from {eventUri}, observed {count}.");
        }

        return chars;
    }

    private void SetupDirectApi()
    {
        var sb = new StringBuilder(DeltaCount * 140);
        for (var i = 0; i < DeltaCount; i++)
        {
            sb.Append("data: {\"id\":\"chatcmpl-bench\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"tok \"},\"finish_reason\":null}]}\n\n");
        }

        sb.Append("data: {\"id\":\"chatcmpl-bench\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n");
        sb.Append("data: [DONE]\n\n");
        _directApiSsePayload = Encoding.UTF8.GetBytes(sb.ToString());

        _directApiParser = new DirectApiSseParser();
        _chatWireProfile = EndpointWireCatalog.CreateDefault()
            .Resolve(KnownModels.DeepSeekFlash, "deepseek", new DateOnly(2026, 12, 18));
        _instanceId = new ProviderInstanceId("bench-direct");
        _threadId = new ThreadId("bench-thread");
        _ownerEpoch = new OwnerEpoch(1);
        _runId = new RunId("bench-run");
    }

    private void SetupClaude()
    {
        var sb = new StringBuilder(DeltaCount * 200);
        for (var i = 0; i < DeltaCount; i++)
        {
            sb.Append(CultureInfo.InvariantCulture,
                $"{{\"type\":\"stream_event\",\"session_id\":\"ses-bench\",\"uuid\":\"u-{i:D4}\",\"parent_tool_use_id\":null,\"event\":{{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{{\"type\":\"text_delta\",\"text\":\"tok \"}}}}}}\n");
        }

        var allBytes = Encoding.UTF8.GetBytes(sb.ToString());

        // Partition into 250 pipe-read chunks with mid-line boundaries to exercise ClaudeLineSplitter reassembly.
        _claudeChunks = new byte[DeltaCount][];
        var firstChunkLength = Math.Min(113, allBytes.Length);
        _claudeChunks[0] = allBytes[..firstChunkLength];

        var offset = firstChunkLength;
        var remainingChunks = DeltaCount - 1;
        var step = (allBytes.Length - offset) / remainingChunks;

        for (var i = 1; i < DeltaCount - 1; i++)
        {
            var len = Math.Min(step, allBytes.Length - offset);
            _claudeChunks[i] = allBytes[offset..(offset + len)];
            offset += len;
        }

        _claudeChunks[DeltaCount - 1] = allBytes[offset..];
        _claudeSplitter = new ClaudeLineSplitter(MaxClaudeLineBytes);
        _claudeLines = new List<ClaudeStreamLine>(DeltaCount);
    }

    private void SetupCodex()
    {
        _codexInboundLines = new string[DeltaCount];
        for (var i = 0; i < DeltaCount; i++)
        {
            _codexInboundLines[i] = (i % 5) == 0
                ? string.Create(
                    CultureInfo.InvariantCulture,
                    $"{{\"jsonrpc\":\"2.0\",\"id\":{1000 + i},\"method\":\"item/commandExecution/requestApproval\",\"params\":{{\"threadId\":\"thr-bench\",\"turnId\":\"turn-1\",\"itemId\":\"cmd-{i}\",\"command\":\"dotnet test\"}}}}")
                : string.Create(
                    CultureInfo.InvariantCulture,
                    $"{{\"jsonrpc\":\"2.0\",\"method\":\"item/agentMessage/delta\",\"params\":{{\"threadId\":\"thr-bench\",\"turnId\":\"turn-1\",\"itemId\":\"item-{i}\",\"delta\":\"tok \"}}}}");
        }
    }

    private void SetupAntigravityAcp()
    {
        const string notificationLine =
            """{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-ses-bench","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"tok "}}}}""";

        var notifications = new string[DeltaCount];
        Array.Fill(notifications, notificationLine);

        var transport = new LoopbackAcpTransport(notifications);
        _acpHandler = new CountingAcpClientHandler();
        _acpConnection = new AntigravityAcpConnection(
            transport,
            TimeSpan.FromSeconds(30),
            TimeProvider.System,
            _acpHandler);
        _acpConnection.Start();
    }

    private async Task SetupOpenCodeLoopbackAsync()
    {
        var sb = new StringBuilder(DeltaCount * 170);
        for (var i = 0; i < DeltaCount; i++)
        {
            sb.Append("event: message.part.updated\n");
            sb.Append(CultureInfo.InvariantCulture, $"id: evt-{i:D4}\n");
            sb.Append(CultureInfo.InvariantCulture,
                $"data: {{\"type\":\"message.part.updated\",\"properties\":{{\"sessionID\":\"ses-bench\",\"part\":{{\"id\":\"prt-{i}\",\"type\":\"text\",\"delta\":\"tok \"}}}}}}\n\n");
        }

        _openCodeSsePayload = Encoding.UTF8.GetBytes(sb.ToString());
        _openCodeSseOptions = new OpenCodeSseOptions
        {
            StallTimeout = TimeSpan.FromSeconds(45),
            ConnectTimeout = TimeSpan.FromSeconds(10),
            MaxReconnectAttempts = 0,
        };

        (_http1App, _http1EventUri) = await StartLoopbackSseServerAsync(HttpProtocols.Http1, _openCodeSsePayload)
            .ConfigureAwait(false);
        (_http2App, _http2EventUri) = await StartLoopbackSseServerAsync(HttpProtocols.Http2, _openCodeSsePayload)
            .ConfigureAwait(false);

        var http1Handler = new HttpVersionDelegatingHandler(
            OpenCodeVersionProbe.CreateDefaultHandler(),
            HttpVersion.Version11,
            HttpVersionPolicy.RequestVersionExact,
            connectionClose: false);
        _http1KeepAliveReader = new OpenCodeSseReader(http1Handler, disposeHandler: true);

        var http2SocketsHandler = new SocketsHttpHandler
        {
            AllowAutoRedirect = false,
            UseCookies = false,
            PooledConnectionLifetime = TimeSpan.FromMinutes(2),
            EnableMultipleHttp2Connections = true,
        };
        var http2Handler = new HttpVersionDelegatingHandler(
            http2SocketsHandler,
            HttpVersion.Version20,
            HttpVersionPolicy.RequestVersionExact,
            connectionClose: false);
        _http2KeepAliveReader = new OpenCodeSseReader(http2Handler, disposeHandler: true);

        // Warm both keep-alive connections and verify HTTP/1.1 + HTTP/2 (h2c) negotiation prior to measurement.
        await DrainOpenCodeSseAsync(_http1KeepAliveReader, _http1EventUri).ConfigureAwait(false);
        await DrainOpenCodeSseAsync(_http2KeepAliveReader, _http2EventUri).ConfigureAwait(false);
    }

    private static async Task<(WebApplication App, Uri EventUri)> StartLoopbackSseServerAsync(
        HttpProtocols protocols,
        byte[] ssePayload)
    {
        var builder = WebApplication.CreateSlimBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseSetting(WebHostDefaults.PreferHostingUrlsKey, "false");
        builder.WebHost.UseSetting(WebHostDefaults.ServerUrlsKey, string.Empty);
        builder.WebHost.UseSetting(WebHostDefaults.HttpPortsKey, string.Empty);
        builder.WebHost.UseSetting(WebHostDefaults.HttpsPortsKey, string.Empty);
        builder.WebHost.ConfigureKestrel(kestrel =>
        {
            kestrel.AddServerHeader = false;
            kestrel.Listen(IPAddress.Loopback, 0, listen => listen.Protocols = protocols);
        });

        var app = builder.Build();
        RequestDelegate sseEndpoint = async context =>
        {
            context.Response.StatusCode = StatusCodes.Status200OK;
            context.Response.ContentType = "text/event-stream; charset=utf-8";
            context.Response.ContentLength = ssePayload.Length;
            await context.Response.Body.WriteAsync(ssePayload.AsMemory(), context.RequestAborted).ConfigureAwait(false);
            await context.Response.Body.FlushAsync(context.RequestAborted).ConfigureAwait(false);
        };
        app.MapGet("/api/event", sseEndpoint);

        await app.StartAsync().ConfigureAwait(false);

        var addresses = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()
            ?? throw new InvalidOperationException("Loopback Kestrel server did not expose IServerAddressesFeature.");
        var baseUri = new Uri(addresses.Addresses.Single(), UriKind.Absolute);
        return (app, new Uri(baseUri, "/api/event"));
    }

    private sealed class HttpVersionDelegatingHandler(
        HttpMessageHandler innerHandler,
        Version version,
        HttpVersionPolicy versionPolicy,
        bool connectionClose) : DelegatingHandler(innerHandler)
    {
        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken)
        {
            request.Version = version;
            request.VersionPolicy = versionPolicy;
            if (connectionClose)
            {
                request.Headers.ConnectionClose = true;
            }

            return base.SendAsync(request, cancellationToken);
        }
    }

    private sealed class LoopbackAcpTransport(string[] notifications) : IAntigravityAcpTransport
    {
        private readonly Channel<string> _inbound = Channel.CreateUnbounded<string>(new UnboundedChannelOptions
        {
            SingleReader = true,
            SingleWriter = false,
        });
        private int _closed;

        public bool IsClosed => Volatile.Read(ref _closed) != 0;

        public string StderrDiagnostics => string.Empty;

        public ValueTask SendLineAsync(string jsonLine, CancellationToken ct)
        {
            ct.ThrowIfCancellationRequested();
            ObjectDisposedException.ThrowIf(IsClosed, this);

            var id = ExtractNumericId(jsonLine);
            var writer = _inbound.Writer;
            for (var i = 0; i < notifications.Length; i++)
            {
                writer.TryWrite(notifications[i]);
            }

            writer.TryWrite(string.Create(
                CultureInfo.InvariantCulture,
                $"{{\"jsonrpc\":\"2.0\",\"id\":{id},\"result\":{{\"stopReason\":\"end_turn\"}}}}"));
            return ValueTask.CompletedTask;
        }

        public IAsyncEnumerable<string> ReadLinesAsync(CancellationToken ct) =>
            _inbound.Reader.ReadAllAsync(ct);

        public Task CloseAsync(CancellationToken ct = default)
        {
            if (Interlocked.Exchange(ref _closed, 1) == 0)
            {
                _inbound.Writer.TryComplete();
            }

            return Task.CompletedTask;
        }

        public ValueTask DisposeAsync()
        {
            _ = CloseAsync();
            return ValueTask.CompletedTask;
        }

        private static long ExtractNumericId(string jsonLine)
        {
            const string marker = "\"id\":";
            var idx = jsonLine.IndexOf(marker, StringComparison.Ordinal);
            if (idx < 0)
            {
                throw new InvalidOperationException("ACP outbound request is missing numeric 'id'.");
            }

            var span = jsonLine.AsSpan(idx + marker.Length).TrimStart();
            var end = 0;
            while (end < span.Length && char.IsAsciiDigit(span[end]))
            {
                end++;
            }

            return long.Parse(span[..end], CultureInfo.InvariantCulture);
        }
    }

    private sealed class CountingAcpClientHandler : IAcpClientHandler
    {
        private int _notificationCount;

        public int NotificationCount => Volatile.Read(ref _notificationCount);

        public void Reset() => Volatile.Write(ref _notificationCount, 0);

        public void OnNotification(string method, JsonElement parameters)
        {
            Interlocked.Increment(ref _notificationCount);
        }

        public Task<JsonNode?> OnRequestAsync(string method, JsonElement parameters, CancellationToken ct) =>
            Task.FromResult<JsonNode?>(new JsonObject());

        public void OnClosed(Exception? fault)
        {
        }
    }
}
