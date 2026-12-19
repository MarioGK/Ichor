using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Noe.Provider.Antigravity.Protocol;
using Noe.Provider.Antigravity.Transport;
using Noe.Providers.Claude.Transport;
using Noe.Providers.Codex.Protocol;
using Noe.Providers.Codex.Transport;

namespace Noe.UnitTests.Providers;

public sealed class ProviderTransportPerfTests
{
    private const int Count = 5_000;
    private static readonly TimeSpan Timeout = TimeSpan.FromSeconds(30);

    private static string Text(int index) => $"olá 世界 🛰️ {index}";

    [Fact]
    public void Claude_ChunkedUtf8MatchesWholeLinesIncludingUnterminatedTail()
    {
        var expected = Enumerable.Range(0, Count)
            .Select(i => ClaudeStreamLine.Of($$"""{"type":"assistant","text":"{{Text(i)}}"}"""))
            .ToArray();
        var bytes = Encoding.UTF8.GetBytes(string.Join("\r\n\n", expected.Select(line => line.Text)));
        foreach (int size in new[] { 1, 37, 64 * 1024 })
        {
            var splitter = new ClaudeLineSplitter(128);
            var actual = new List<ClaudeStreamLine>();
            for (int offset = 0; offset < bytes.Length; offset += size)
                splitter.Push(bytes.AsSpan(offset, Math.Min(size, bytes.Length - offset)), actual);
            splitter.Finish(actual);
            Assert.Equal(expected, actual);
        }
    }

    [Fact]
    public void Claude_OversizeCountsBytesAndRecoversOnNextLine()
    {
        var splitter = new ClaudeLineSplitter(4);
        var lines = new List<ClaudeStreamLine>();
        splitter.Push("🛰\n🛰\r\nabc"u8, lines);
        splitter.Push("世界"u8, lines);
        splitter.Push("!\nok\n"u8, lines);
        Assert.Equal([ClaudeStreamLine.Of("🛰"), ClaudeStreamLine.TooLong(5),
            ClaudeStreamLine.TooLong(10), ClaudeStreamLine.Of("ok")], lines);
    }

    [Fact]
    public async Task Codex_NotificationsAndSerializedResponsesRoundTripInOrder()
    {
        using var deadline = new CancellationTokenSource(Timeout);
        var ct = deadline.Token;
        await using var rpc = new CodexJsonRpcConnection(new EchoTransport(), Timeout);
        using var events = rpc.Subscribe();
        for (int i = 0; i < Count; i++)
        {
            var line = Notification(i);
            await rpc.SendNotificationAsync(line, ct);
            string request = CodexJsonRpcProtocol.BuildTurnSteer(i, "thread", "turn", "message", Text(i));
            Assert.True(CodexJsonRpcProtocol.TryParseInboundLine(request, out var parsed, out var error), error);
            var result = parsed.Params!.Value.GetProperty("input")[0].GetRawText();
            string response = CodexJsonRpcProtocol.BuildServerRequestResult(parsed, result);
            var received = await rpc.SendRequestAsync(i, response, ct);
            Assert.Equal(response, received.RawJson);
            Assert.Equal(Text(i), received.Result!.Value.GetProperty("text").GetString());
        }

        for (int i = 0; i < Count; i++)
        {
            var item = await events.Reader.ReadAsync(ct);
            Assert.Equal(Notification(i), item.Frame!.RawJson);
            Assert.Equal(Text(i), item.Frame.Params!.Value.GetProperty("text").GetString());
        }
        Assert.False(events.Reader.TryRead(out _));
    }

    [Fact]
    public async Task Codex_StalledSubscriberGetsExplicitFailureWithoutBlockingResponse()
    {
        using var deadline = new CancellationTokenSource(Timeout);
        var ct = deadline.Token;
        await using var rpc = new CodexJsonRpcConnection(new EchoTransport(), Timeout);
        using var stalled = rpc.Subscribe();
        for (int i = 0; i < 10_000; i++)
            await rpc.SendNotificationAsync(Notification(i), ct);
        var response = await rpc.SendRequestAsync(42, """{"jsonrpc":"2.0","id":42,"result":true}""", ct);
        Assert.True(response.Result!.Value.GetBoolean());

        int seen = 0;
        while (stalled.Reader.TryRead(out var item))
            Assert.Equal(Notification(seen++), item.Frame!.RawJson);
        Assert.InRange(seen, 1, 9_999);
        await Assert.ThrowsAsync<CodexProtocolException>(() => stalled.Reader.Completion.WaitAsync(ct));
        Assert.Null(rpc.Fault);
    }

    [Fact]
    public async Task Stdio_AllThreeTransportsEchoIdenticalUtf8Lines()
    {
        if (!OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS())
            return;

        using var deadline = new CancellationTokenSource(Timeout);
        var ct = deadline.Token;
        var cwd = Path.GetTempPath();
        var env = new Dictionary<string, string>();
        var grace = TimeSpan.FromSeconds(1);
        await using var claude = ProcessClaudeStreamTransport.Start(new ClaudeStreamLaunchSpec(
            ClaudeStreamProcessRole.LiveSession, "cat", [], cwd, env, grace, 1024 * 1024, 1024));
        await using var codex = ProcessCodexAppServerTransport.Start(new CodexAppServerLaunchSpec(
            CodexProcessRole.LiveSession, "cat", [], cwd, env, grace));
        await using var acp = ProcessAntigravityAcpTransport.Start(new AntigravityAcpLaunchSpec(
            "cat", [], cwd, env, [], grace));

        async Task VerifyAsync()
        {
            await using var a = claude.ReadLinesAsync(ct).GetAsyncEnumerator();
            await using var b = codex.ReadLinesAsync(ct).GetAsyncEnumerator();
            await using var c = acp.ReadLinesAsync(ct).GetAsyncEnumerator();
            for (int i = 0; i < Count; i++)
            {
                Assert.True(await a.MoveNextAsync());
                Assert.True(await b.MoveNextAsync());
                Assert.True(await c.MoveNextAsync());
                string expected = Notification(i);
                Assert.Equal(ClaudeStreamLine.Of(expected), a.Current);
                Assert.Equal(expected, b.Current);
                Assert.Equal(expected, c.Current);
            }
        }

        var verify = VerifyAsync();
        for (int i = 0; i < Count; i++)
        {
            string line = Notification(i);
            await claude.SendLineAsync(line, ct);
            await codex.SendLineAsync(line, ct);
            await acp.SendLineAsync(line, ct);
        }
        await verify;
    }

    [Fact]
    public async Task Antigravity_AcceptsExactCharacterLimitEvenWhenUtf8IsLonger()
    {
        if (!OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS())
            return;

        using var deadline = new CancellationTokenSource(Timeout);
        var ct = deadline.Token;
        await using var transport = ProcessAntigravityAcpTransport.Start(new AntigravityAcpLaunchSpec(
            "cat", [], Path.GetTempPath(), new Dictionary<string, string>(), [], TimeSpan.FromSeconds(1)));
        await using var reader = transport.ReadLinesAsync(ct).GetAsyncEnumerator();
        var line = new string('a', AntigravityAcpConnection.MaxLineChars - 3) + "界🛰";
        var read = reader.MoveNextAsync().AsTask();
        await transport.SendLineAsync(line, ct);
        Assert.True(await read);
        Assert.Equal(line, reader.Current);
    }

    [Fact]
    public async Task Antigravity_StdioRoundTripsFramesAcrossBufferReuseAndPartialUtf8()
    {
        if (!OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS())
            return;

        using var deadline = new CancellationTokenSource(Timeout);
        var ct = deadline.Token;
        var handler = new RecordingHandler();
        var transport = ProcessAntigravityAcpTransport.Start(new AntigravityAcpLaunchSpec(
            "cat", [], Path.GetTempPath(), new Dictionary<string, string>(), [], TimeSpan.FromSeconds(1)));
        await using var rpc = new AntigravityAcpConnection(transport, Timeout, TimeProvider.System, handler);
        rpc.Start();

        // Raw UTF-8 spanning multiple pipe reads, then the connection's direct JSON writer.
        var large = new string('界', 70_000) + "🛰";
        await transport.SendLineAsync($$$"""{"jsonrpc":"2.0","method":"delta","params":{"text":"{{{large}}}"}}""", ct);
        for (int i = 0; i < Count; i++)
            await rpc.NotifyAsync("delta", new JsonObject { ["text"] = Text(i) }, ct);

        await handler.Received.Task.WaitAsync(ct);
        Assert.Null(rpc.Fault);
        Assert.Equal(large, handler.Payloads[0].GetProperty("text").GetString());
        for (int i = 0; i < Count; i++)
            Assert.Equal(Text(i), handler.Payloads[i + 1].GetProperty("text").GetString());
    }

    private static string Notification(int i) =>
        $$$"""{"jsonrpc":"2.0","method":"delta","params":{"text":"{{{Text(i)}}}"}}""";

    private sealed class RecordingHandler : IAcpClientHandler
    {
        public List<JsonElement> Payloads { get; } = [];
        public TaskCompletionSource Received { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public void OnNotification(string method, JsonElement parameters)
        {
            if (method != "delta")
                Received.TrySetException(new InvalidDataException(method));
            Payloads.Add(parameters);
            if (Payloads.Count == Count + 1)
                Received.TrySetResult();
        }

        public Task<JsonNode?> OnRequestAsync(string method, JsonElement parameters, CancellationToken ct) =>
            throw new InvalidOperationException(method);

        public void OnClosed(Exception? fault) => Received.TrySetException(fault ?? new EndOfStreamException());
    }

    private sealed class EchoTransport : ICodexAppServerTransport
    {
        private readonly Channel<string> _lines = Channel.CreateBounded<string>(128);

        public bool IsClosed => _lines.Reader.Completion.IsCompleted;
        public string StderrDiagnostics => string.Empty;
        public ValueTask SendLineAsync(string jsonLine, CancellationToken ct) => _lines.Writer.WriteAsync(jsonLine, ct);
        public IAsyncEnumerable<string> ReadLinesAsync(CancellationToken ct) => _lines.Reader.ReadAllAsync(ct);
        public Task CloseAsync(CancellationToken ct = default)
        {
            _lines.Writer.TryComplete();
            return Task.CompletedTask;
        }

        public ValueTask DisposeAsync() => new(CloseAsync());
    }
}
