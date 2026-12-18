using System.Net;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.ResponseCompression;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Ui;
using Noe.Primitives;
using Noe.Web.Endpoints;
using Noe.Web.Sse;

namespace Noe.Web.Tests.Transport;

public sealed partial class NoeWebTransportTests
{
    private const string Ws = "ws:local";

    [Fact]
    public async Task SseApp_SetsSseHeaders_DisablesBuffering_DoesNotCompress_AndBeatsImmediately()
    {
        await using var host = await SseTestHost.StartAsync();
        using SseClient sse = await host.OpenAsync("/sse/app?cid=tab-headers");

        HttpResponseMessage response = sse.Response;
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("text/event-stream", response.Content.Headers.ContentType?.MediaType);
        Assert.True(response.Headers.CacheControl?.NoCache);
        Assert.True(response.Headers.CacheControl?.NoTransform);
        Assert.Equal("no", response.Headers.GetValues("X-Accel-Buffering").Single());
        Assert.Empty(response.Content.Headers.ContentEncoding); // HTTPS + Accept-Encoding: gzip, br + SSE in MimeTypes
        Assert.False(response.Headers.Contains("Connection"));

        string text = await sse.ReadUntilContainsAsync("data: signals {\"_hb\":");
        Assert.StartsWith(": keepalive\n\nevent: datastar-patch-signals\ndata: signals {\"_hb\":", text, StringComparison.Ordinal);

        Assert.True(host.DisableBufferingCalls >= 1);
        Assert.True(host.DoNotCompressSets >= 1);

        var compression = host.App.Services.GetRequiredService<IOptions<ResponseCompressionOptions>>().Value;
        Assert.DoesNotContain("text/event-stream", compression.MimeTypes);
        Assert.Contains("text/event-stream", compression.ExcludedMimeTypes);
    }

    [Fact]
    public async Task SseApp_RejectsMissingCid_AndUnknownViewer()
    {
        await using (var host = await SseTestHost.StartAsync())
        {
            using HttpResponseMessage noCid = await host.Client.GetAsync("/sse/app");
            Assert.Equal(HttpStatusCode.BadRequest, noCid.StatusCode);
            using HttpResponseMessage badCid = await host.Client.GetAsync("/sse/app?cid=has%20space");
            Assert.Equal(HttpStatusCode.BadRequest, badCid.StatusCode);
        }

        await using (var secure = await SseTestHost.StartAsync(o => o.AllowAnonymousLocalViewer = false))
        {
            using HttpResponseMessage anonymous = await secure.Client.GetAsync("/sse/app?cid=tab-1");
            Assert.Equal(HttpStatusCode.Unauthorized, anonymous.StatusCode);
        }
    }

    [Fact]
    public async Task SseApp_ReplaysAfterLastEventId_ThenStreamsLive()
    {
        await using var host = await SseTestHost.StartAsync();
        for (int i = 1; i <= 5; i++)
            host.Events.Append(Ws);
        host.Events.Append("ws:other-workspace"); // seq 6: not subscribed

        using SseClient sse = await host.OpenAsync("/sse/app?cid=tab-replay&rev=1", lastEventId: "3");
        string text = await sse.ReadUntilContainsAsync("id: 5\n");
        Assert.Contains("event: datastar-patch-signals\nid: 4\ndata: signals {\"_seq\":4}\n\n", text, StringComparison.Ordinal);
        Assert.DoesNotContain("id: 3\n", text, StringComparison.Ordinal);
        Assert.DoesNotContain("id: 1\n", text, StringComparison.Ordinal);

        await SseTestHost.WaitUntilAsync(() => host.Events.WaitingSubscribers == 1, "the subscriber is at the head");
        long live = host.Events.Append(Ws);
        Assert.Equal(7, live);
        text = await sse.ReadUntilContainsAsync("id: 7\n");
        Assert.DoesNotContain("id: 6\n", text, StringComparison.Ordinal);

        Assert.Equal(7, host.Connections.Get("tab-replay")?.CursorSeq);
        Assert.Equal(3, host.Events.Subscriptions.Single().AfterSeq);
    }

    [Fact]
    public async Task SseApp_ResumesFromRev_WhenNoLastEventIdOrServerCursor()
    {
        await using var host = await SseTestHost.StartAsync();
        for (int i = 1; i <= 4; i++)
            host.Events.Append(Ws);

        using SseClient sse = await host.OpenAsync("/sse/app?cid=tab-rev&rev=2");
        string text = await sse.ReadUntilContainsAsync("id: 4\n");
        Assert.Contains("id: 3\n", text, StringComparison.Ordinal);
        Assert.DoesNotContain("id: 2\n", text, StringComparison.Ordinal);
    }

    [Fact]
    public async Task SseApp_WithoutAnyPosition_JumpsToTheHead_WithoutReplayOrMorph()
    {
        await using var host = await SseTestHost.StartAsync();
        for (int i = 1; i <= 3; i++)
            host.Events.Append(Ws);

        using SseClient sse = await host.OpenAsync("/sse/app?cid=tab-fresh");
        await sse.ReadUntilContainsAsync("\"_hb\":");
        await SseTestHost.WaitUntilAsync(() => host.Events.WaitingSubscribers == 1, "the subscriber is at the head");
        await SseTestHost.WaitUntilAsync(() => host.Connections.Get("tab-fresh")?.CursorSeq == 3, "the cursor skipped to the head");

        host.Events.Append(Ws);
        string text = await sse.ReadUntilContainsAsync("id: 4\n");
        Assert.DoesNotContain("id: 1\n", text, StringComparison.Ordinal);
        Assert.DoesNotContain("id: 3\n", text, StringComparison.Ordinal);
        Assert.DoesNotContain("_resync", text, StringComparison.Ordinal);
    }

    [Fact]
    public async Task SseApp_BehindRetentionFloor_SendsOneFatMorph_AndAdvancesTheCursor()
    {
        await using var host = await SseTestHost.StartAsync();
        host.Events.RetentionFloor = 10;
        for (long seq = 10; seq <= 12; seq++)
            host.Events.Seed(seq, Ws);

        using SseClient sse = await host.OpenAsync("/sse/app?cid=tab-floor", lastEventId: "2");
        string text = await sse.ReadUntilContainsAsync("_resync");
        Assert.Contains("event: datastar-patch-signals\nid: 12\ndata: signals {\"_resync\":true}\n\n", text, StringComparison.Ordinal);
        Assert.DoesNotContain("id: 10\n", text, StringComparison.Ordinal); // skipped: the morph already reflects them
        Assert.DoesNotContain("id: 11\n", text, StringComparison.Ordinal);
        Assert.Equal(9, host.Events.Subscriptions.Single().AfterSeq);

        await SseTestHost.WaitUntilAsync(() => host.Events.WaitingSubscribers == 1, "the subscriber is at the head");
        Assert.Equal(12, host.Connections.Get("tab-floor")?.CursorSeq);
        host.Events.Append(Ws);
        text = await sse.ReadUntilContainsAsync("id: 13\n");
        Assert.Equal(1, SseClient.Count(text, "_resync"));
    }

    [Fact]
    public async Task SseApp_LagBeyondMaxLagEvents_SkipsAheadToAFatMorph()
    {
        await using var host = await SseTestHost.StartAsync(o =>
        {
            o.ReplayBatchSize = 4;
            o.MaxLagEvents = 6;
        });
        for (int i = 1; i <= 20; i++)
            host.Events.Append(Ws);

        using SseClient sse = await host.OpenAsync("/sse/app?cid=tab-lag", lastEventId: "0");
        string text = await sse.ReadUntilContainsAsync("_resync");

        // Batch 1 (4 events <= MaxLagEvents 6) is written; batch 2 (4+4=8 > 6) trips lag BEFORE writing and morphs at head.
        Assert.Contains("id: 4\n", text, StringComparison.Ordinal);
        Assert.DoesNotContain("id: 5\n", text, StringComparison.Ordinal);
        Assert.Contains("id: 20\ndata: signals {\"_resync\":true}", text, StringComparison.Ordinal);
    }

    [Fact]
    public async Task SseApp_DuplicateCid_ClosesTheOlderConnection_AndKeepsTheCursor()
    {
        await using var host = await SseTestHost.StartAsync();
        host.Events.Append(Ws);
        host.Events.Append(Ws);

        using SseClient first = await host.OpenAsync("/sse/app?cid=tab-dup", lastEventId: "0");
        await first.ReadUntilContainsAsync("id: 2\n");
        await SseTestHost.WaitUntilAsync(() => host.Events.WaitingSubscribers == 1, "the first stream is at the head");

        using SseClient second = await host.OpenAsync("/sse/app?cid=tab-dup");
        await first.ReadToEndAsync(); // the server completed the older response
        Assert.True(first.Ended);

        // The replacement resumed from the live connection's cursor: nothing is replayed twice.
        await SseTestHost.WaitUntilAsync(() => host.Events.WaitingSubscribers == 1, "the second stream is at the head");
        host.Events.Append(Ws);
        string text = await second.ReadUntilContainsAsync("id: 3\n");
        Assert.DoesNotContain("id: 2\n", text, StringComparison.Ordinal);
        Assert.Equal(1, host.Registry.ActiveCount);
        Assert.NotNull(host.Connections.Get("tab-dup")); // the old connection's exit did not unregister the new one
        Assert.Equal(0, host.Connections.Unregistrations);
    }

    [Fact]
    public async Task SseApp_ReconnectWithoutLastEventId_ResumesFromRetainedServerCursor()
    {
        await using var host = await SseTestHost.StartAsync();
        host.Events.Append(Ws);
        host.Events.Append(Ws);

        using (SseClient first = await host.OpenAsync("/sse/app?cid=tab-cursor", lastEventId: "0"))
            await first.ReadUntilContainsAsync("id: 2\n");

        await SseTestHost.WaitUntilAsync(() => host.Registry.ActiveCount == 0, "the first stream detached");
        Assert.Equal(1, host.Registry.RetainedCount);
        Assert.Null(host.Connections.Get("tab-cursor"));

        host.Events.Append(Ws); // seq 3 committed while the tab was away
        using SseClient second = await host.OpenAsync("/sse/app?cid=tab-cursor&rev=0");
        string text = await second.ReadUntilContainsAsync("id: 3\n");
        Assert.DoesNotContain("id: 1\n", text, StringComparison.Ordinal);
        Assert.DoesNotContain("id: 2\n", text, StringComparison.Ordinal);
    }

    [Fact]
    public async Task SseApp_EmitsKeepaliveAndHeartbeatPeriodically()
    {
        await using var host = await SseTestHost.StartAsync(o => o.KeepaliveInterval = TimeSpan.FromMilliseconds(50));
        using SseClient sse = await host.OpenAsync("/sse/app?cid=tab-hb");

        string text = await sse.ReadUntilAsync(t => SseClient.Count(t, "\"_hb\":") >= 3, "three heartbeats");
        Assert.True(SseClient.Count(text, ": keepalive\n\n") >= 3);
        Assert.Matches("data: signals \\{\"_hb\":\\d{13}\\}\n\n", text);
    }

    [Fact]
    public async Task Focus_RequiresAntiForgeryHeader_ThenRetargetsTopics()
    {
        await using var host = await SseTestHost.StartAsync();
        using SseClient sse = await host.OpenAsync("/sse/app?cid=tab-focus");
        await sse.ReadUntilContainsAsync("\"_hb\":");
        await SseTestHost.WaitUntilAsync(() => host.Events.WaitingSubscribers == 1, "the stream is at the head");

        const string body = """{"cid":"tab-focus","path":"/p/acme/t/t-1","projectSlug":"acme","projectId":"p-1","threadId":"t-1","clientCommandId":"c1"}""";

        using (HttpResponseMessage forbidden = await host.PostJsonAsync("/cmd/ui/focus", body))
            Assert.Equal(HttpStatusCode.Forbidden, forbidden.StatusCode);
        using (HttpResponseMessage wrongDatastar = await host.PostJsonAsync("/cmd/ui/focus", body, ("Datastar-Request", "false")))
            Assert.Equal(HttpStatusCode.Forbidden, wrongDatastar.StatusCode);

        using (HttpResponseMessage accepted = await host.PostJsonAsync("/cmd/ui/focus", body, ("X-Noe-Csrf", "1")))
            Assert.Equal(HttpStatusCode.NoContent, accepted.StatusCode);

        var state = host.Connections.Get("tab-focus");
        Assert.NotNull(state);
        Assert.True(state.Topics.Contains(new TopicKey("thread:t-1")));
        Assert.True(state.Topics.Contains(new TopicKey("project:p-1")));
        Assert.True(state.Topics.Contains(new TopicKey(Ws)));
        Assert.Equal(new ThreadId("t-1"), state.FocusedThreadId);

        // The stream re-subscribed with the new topics and delivers thread events.
        await SseTestHost.WaitUntilAsync(
            () => host.Events.Subscriptions.Count == 2 && host.Events.WaitingSubscribers == 1,
            "the stream re-subscribed");
        Assert.True(host.Events.Subscriptions.Last().Topics.Contains(new TopicKey("thread:t-1")));
        host.Events.Append("thread:t-1");
        await sse.ReadUntilContainsAsync("id: 1\n");

        using (HttpResponseMessage viaDatastar = await host.PostJsonAsync("/cmd/ui/focus", """{"cid":"tab-focus"}""", ("Datastar-Request", "true")))
            Assert.Equal(HttpStatusCode.NoContent, viaDatastar.StatusCode);
        using (HttpResponseMessage unknown = await host.PostJsonAsync("/cmd/ui/focus", """{"cid":"tab-nope"}""", ("X-Noe-Csrf", "1")))
            Assert.Equal(HttpStatusCode.NotFound, unknown.StatusCode);
        using (HttpResponseMessage badJson = await host.PostJsonAsync("/cmd/ui/focus", "{not json", ("X-Noe-Csrf", "1")))
            Assert.Equal(HttpStatusCode.BadRequest, badJson.StatusCode);
        using (HttpResponseMessage noCid = await host.PostJsonAsync("/cmd/ui/focus", "{}", ("X-Noe-Csrf", "1")))
            Assert.Equal(HttpStatusCode.BadRequest, noCid.StatusCode);
    }

    [Fact]
    public async Task Focus_SurvivesReconnect_ThroughTheRetainedState()
    {
        await using var host = await SseTestHost.StartAsync();
        using (SseClient first = await host.OpenAsync("/sse/app?cid=tab-refocus"))
        {
            await first.ReadUntilContainsAsync("\"_hb\":");
            using HttpResponseMessage focus = await host.PostJsonAsync(
                "/cmd/ui/focus", """{"cid":"tab-refocus","threadId":"t-9"}""", ("X-Noe-Csrf", "1"));
            Assert.Equal(HttpStatusCode.NoContent, focus.StatusCode);
        }

        await SseTestHost.WaitUntilAsync(() => host.Registry.ActiveCount == 0, "the first stream detached");
        using SseClient second = await host.OpenAsync("/sse/app?cid=tab-refocus");
        await second.ReadUntilContainsAsync("\"_hb\":");
        await SseTestHost.WaitUntilAsync(() => host.Events.WaitingSubscribers == 1, "the stream is at the head");
        Assert.True(host.Events.Subscriptions.Last().Topics.Contains(new TopicKey("thread:t-9")));
        Assert.Equal(new ThreadId("t-9"), host.Connections.Get("tab-refocus")?.FocusedThreadId);
    }

    [Fact]
    public async Task Heartbeat_RequiresAntiForgeryHeader_AndTouchesTheConnection()
    {
        await using var host = await SseTestHost.StartAsync();
        using SseClient sse = await host.OpenAsync("/sse/app?cid=tab-beat");
        await sse.ReadUntilContainsAsync("\"_hb\":");

        const string body = """{"cid":"tab-beat","focused":true,"idleMs":1234,"clientCommandId":"c2"}""";
        using (HttpResponseMessage forbidden = await host.PostJsonAsync("/cmd/ui/heartbeat", body))
            Assert.Equal(HttpStatusCode.Forbidden, forbidden.StatusCode);
        using (HttpResponseMessage accepted = await host.PostJsonAsync("/cmd/ui/heartbeat", body, ("X-Noe-Csrf", "1")))
            Assert.Equal(HttpStatusCode.NoContent, accepted.StatusCode);

        NoeSseConnection? connection = host.Registry.GetActive("tab-beat");
        Assert.NotNull(connection);
        Assert.True(connection.ClientFocused);
        Assert.Equal(1234, connection.ClientIdleMs);

        using HttpResponseMessage beforeStream = await host.PostJsonAsync(
            "/cmd/ui/heartbeat", """{"cid":"tab-not-yet-connected"}""", ("X-Noe-Csrf", "1"));
        Assert.Equal(HttpStatusCode.NoContent, beforeStream.StatusCode);
    }

    [Fact]
    public async Task Health_LivezAndReadyz()
    {
        await using var host = await SseTestHost.StartAsync();
        using HttpResponseMessage live = await host.Client.GetAsync("/_noe/livez");
        Assert.Equal(HttpStatusCode.OK, live.StatusCode);
        Assert.Equal("ok", await live.Content.ReadAsStringAsync());
        using HttpResponseMessage ready = await host.Client.GetAsync("/_noe/readyz");
        Assert.Equal(HttpStatusCode.OK, ready.StatusCode);
        Assert.Equal("ready", await ready.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task Health_SkippedWhenMapHealthEndpointsIsFalse()
    {
        WebApplicationBuilder builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Logging.ClearProviders();
        builder.Services.AddRazorComponents();
        builder.Services.AddSingleton<IEventStream>(new FakeEventStream());
        builder.Services.AddSingleton<ITopicConnectionManager>(new FakeTopicConnectionManager());
        builder.Services.AddNoeWebCore(o => o.AllowAnonymousLocalViewer = true);

        await using WebApplication app = builder.Build();
        app.MapNoeWebCore(mapHealthEndpoints: false);
        await app.StartAsync();

        HttpClient client = app.GetTestClient();
        using HttpResponseMessage live = await client.GetAsync("/_noe/livez");
        Assert.Equal(HttpStatusCode.NotFound, live.StatusCode);
        using HttpResponseMessage ready = await client.GetAsync("/_noe/readyz");
        Assert.Equal(HttpStatusCode.NotFound, ready.StatusCode);
    }
}
