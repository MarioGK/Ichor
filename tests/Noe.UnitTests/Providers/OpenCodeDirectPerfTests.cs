using System.Globalization;
using System.Net;
using System.Text;
using Noe.Provider.OpenCode.Lifecycle;
using Noe.Provider.OpenCode.Probe;

namespace Noe.UnitTests.Providers;

public sealed class OpenCodeDirectPerfTests
{
    [Fact]
    public void DirectHandler_BypassesProxiesAndPreservesTransportRestrictions()
    {
        using var handler = OpenCodeVersionProbe.CreateDefaultHandler();

        Assert.False(handler.UseProxy);
        Assert.False(handler.AllowAutoRedirect);
        Assert.False(handler.UseCookies);
        Assert.True(handler.EnableMultipleHttp2Connections);
        Assert.Equal(TimeSpan.FromMinutes(15), handler.PooledConnectionLifetime);
        Assert.Equal(TimeSpan.FromMinutes(2), handler.PooledConnectionIdleTimeout);
        Assert.Equal(TimeSpan.FromSeconds(5), handler.ConnectTimeout);
        Assert.Equal(DecompressionMethods.None, handler.AutomaticDecompression);
    }

    [Fact]
    public async Task LoopbackAttachment_RetriesTransientConnectionFailures()
    {
        using var handler = new StartingServerHandler();
        using var probe = new OpenCodeVersionProbe(handler);
        await using var owner = new OpenCodeServerOwner(new OpenCodeServerOwnerOptions
        {
            ProviderInstanceId = "opencode-local",
            ExternalServerUrl = "http://127.0.0.1:4096",
        }, probe);

        await using var lease = await owner.AcquireAsync();

        Assert.Equal(3, handler.Attempts);
        Assert.Equal(OpenCodeGeneration.V2, lease.Generation);
    }

    [Theory]
    [InlineData(1)]
    [InlineData(2)]
    [InlineData(7)]
    [InlineData(4096)]
    public async Task Sse_SplitUtf8AndMixedNewlines_PreserveFieldsAndSkipHeartbeats(int chunkSize)
    {
        const string payload =
            "\uFEFF: heartbeat\r\n\r\n" +
            "id: α🌍\r\nevent: 更新\nretry: 23\r\ndata: café 🌍\r\n: ping\ndata:\ndata:  尾\r\n\r\n" +
            "id: ignored\0id\n: heartbeat\n\nevent: discarded\r\n\r\n" +
            "data:次\n\ndata\r\rid:\ndata: last\n\ndata: incomplete";
        using var stream = new ChunkStream(Encoding.UTF8.GetBytes(payload), chunkSize);
        using var reader = new OpenCodeSseReader();
        var frames = new List<OpenCodeSseFrame>();

        await foreach (var frame in reader.ReadStreamAsync(stream, TimeSpan.FromSeconds(5)))
        {
            frames.Add(frame);
        }

        Assert.Equal(
            [
                new OpenCodeSseFrame("更新", "café 🌍\n\n 尾", "α🌍", TimeSpan.FromMilliseconds(23)),
                new OpenCodeSseFrame(null, "次", "α🌍", null),
                new OpenCodeSseFrame(null, "", "α🌍", null),
                new OpenCodeSseFrame(null, "last", "", null),
            ], frames);
        Assert.True(stream.CanRead);
    }

    [Fact]
    public async Task Sse_TenThousandEvents_ArriveOnceInOrder()
    {
        const int count = 10_000;
        var payload = new StringBuilder();
        for (var i = 0; i < count; i++)
        {
            payload.Append(": ping\ndata: ").Append(i.ToString(CultureInfo.InvariantCulture))
                .Append(i % 2 == 0 ? "\n\n" : "\r\n\r\n");
        }

        using var stream = new MemoryStream(Encoding.UTF8.GetBytes(payload.ToString()));
        using var reader = new OpenCodeSseReader();
        var received = 0;
        await foreach (var frame in reader.ReadStreamAsync(stream, TimeSpan.FromSeconds(5)))
        {
            Assert.Equal(received.ToString(CultureInfo.InvariantCulture), frame.Data);
            received++;
        }

        Assert.Equal(count, received);
    }

    [Fact]
    public async Task Sse_CancellationStopsBufferedFrames()
    {
        using var stream = new MemoryStream("data: first\n\ndata: second\n\n"u8.ToArray());
        using var reader = new OpenCodeSseReader();
        using var cancellation = new CancellationTokenSource();
        await using var frames = reader.ReadStreamAsync(stream, TimeSpan.FromSeconds(5))
            .GetAsyncEnumerator(cancellation.Token);

        Assert.True(await frames.MoveNextAsync());
        cancellation.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => frames.MoveNextAsync().AsTask());
    }

    private sealed class ChunkStream(byte[] bytes, int chunkSize) : MemoryStream(bytes)
    {
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) =>
            base.ReadAsync(buffer[..Math.Min(chunkSize, buffer.Length)], cancellationToken);
    }

    private sealed class StartingServerHandler : HttpMessageHandler
    {
        public int Attempts { get; private set; }

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            if (++Attempts < 3)
            {
                throw new HttpRequestException("Listener is starting");
            }

            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("""{"version":"2.3.1","pid":42}""", Encoding.UTF8, "application/json"),
            });
        }
    }
}
