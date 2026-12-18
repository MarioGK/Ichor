using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using NSubstitute;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Primitives;
using Noe.Web.Endpoints;
using Noe.Web.Projections;
using Noe.Web.Sse;
using Noe.Web.Streaming;
using Noe.Web.Tests.Transport;

namespace Noe.Web.Tests.Streaming;

public sealed class StreamingAndPagesEndpointTests
{
    private const string BotThread = "thr-noe-bot";

    // ---- tail coalescer -----------------------------------------------------------------------------------------

    [Fact]
    public async Task TailCoalescer_TenDeltasWithinWindow_EmitOneEscapedAppendFrame()
    {
        var time = new ManualTimeProvider();
        List<TailDeltaFlush> flushes = [];
        await using var coalescer = new TailDeltaCoalescer(Sink(flushes), TimeSpan.FromMilliseconds(40), time);

        for (int i = 0; i < 10; i++)
        {
            coalescer.Add(BotThread, "blk-thr-noe-bot-42", i == 4 ? "<script>alert('x')</script>" : $"t{i} ");
            time.Advance(TimeSpan.FromMilliseconds(3)); // 30 ms in total: still inside the 40 ms window
        }

        Assert.Empty(Snapshot(flushes));

        time.Advance(TimeSpan.FromMilliseconds(15));
        await WaitUntilAsync(() => Snapshot(flushes).Count == 1, "the window flush");

        TailDeltaFlush flush = Assert.Single(Snapshot(flushes));
        Assert.Equal(10, flush.DeltaCount);
        Assert.Equal(TailFlushReason.Window, flush.Reason);

        string frame = Encoding.UTF8.GetString(flush.FormatFrame(7));
        Assert.Equal(1, CountOccurrences(frame, "event: datastar-patch-elements"));
        Assert.Contains("id: 7\n", frame, StringComparison.Ordinal);
        Assert.Contains("data: selector #blk-thr-noe-bot-42\n", frame, StringComparison.Ordinal);
        Assert.Contains("data: mode append\n", frame, StringComparison.Ordinal);
        Assert.Contains("<span>t0 t1 t2 t3 &lt;script&gt;alert(&#x27;x&#x27;)&lt;/script&gt;t5 ", frame, StringComparison.Ordinal);
        Assert.DoesNotContain("<script>", frame, StringComparison.Ordinal);
        Assert.Equal(0, coalescer.PendingCount);
    }

    [Fact]
    public async Task TailCoalescer_BlockFinal_FlushesImmediately()
    {
        var time = new ManualTimeProvider();
        List<TailDeltaFlush> flushes = [];
        await using var coalescer = new TailDeltaCoalescer(Sink(flushes), TimeSpan.FromMilliseconds(40), time);

        coalescer.Add(BotThread, "blk-thr-noe-bot-42", "Hello ");
        coalescer.Add(BotThread, "blk-thr-noe-bot-42", "world");
        coalescer.Add(BotThread, "blk-thr-noe-bot-43", "other block");

        await coalescer.OnStreamEventAsync(NoeStreamKinds.BlockFinal, BotThread, "blk-thr-noe-bot-42");

        TailDeltaFlush flush = Assert.Single(Snapshot(flushes));
        Assert.Equal("Hello world", flush.Text);
        Assert.Equal(TailFlushReason.BlockFinal, flush.Reason);
        Assert.Equal(1, coalescer.PendingCount); // the other block keeps its own window

        await coalescer.OnStreamEventAsync(NoeStreamKinds.TurnCompleted, BotThread, null);
        Assert.Equal(2, Snapshot(flushes).Count);
        Assert.Equal(TailFlushReason.TurnCompleted, Snapshot(flushes)[1].Reason);
    }

    [Fact]
    public void TailCoalescer_RejectsWindowsOutside30To60Ms()
    {
        Assert.Throws<ArgumentOutOfRangeException>(() => new TailDeltaCoalescer((_, _) => default, TimeSpan.FromMilliseconds(10)));
        Assert.Throws<ArgumentOutOfRangeException>(() => new TailDeltaCoalescer((_, _) => default, TimeSpan.FromMilliseconds(100)));
    }

    // ---- badge coalescer ----------------------------------------------------------------------------------------

    [Fact]
    public async Task BadgeCoalescer_FiveHundredMsWindow_EmitsOneSignalsFrame()
    {
        var time = new ManualTimeProvider();
        List<BadgeSignalFlush> flushes = [];
        var gate = new Lock();
        await using var coalescer = new BadgeSignalCoalescer(
            (flush, _) =>
            {
                lock (gate)
                    flushes.Add(flush);
                return default;
            },
            TimeSpan.FromMilliseconds(500),
            time);

        for (int i = 1; i <= 20; i++)
        {
            coalescer.Update("thr-swarm-a", new SwarmBadge(i, 20 - i, 0, i * 1000L, i * 0.01m));
            coalescer.Update("thr-swarm-b", new SwarmBadge(1, 2, 1, 500, 0.002m));
            time.Advance(TimeSpan.FromMilliseconds(20)); // 400 ms in total
        }

        lock (gate)
            Assert.Empty(flushes);

        time.Advance(TimeSpan.FromMilliseconds(150));
        await WaitUntilAsync(() =>
        {
            lock (gate)
                return flushes.Count == 1;
        }, "the badge window flush");

        BadgeSignalFlush flush;
        lock (gate)
            flush = Assert.Single(flushes);

        Assert.Equal(40, flush.UpdateCount);
        string frame = Encoding.UTF8.GetString(flush.FormatFrame());
        Assert.Equal(1, CountOccurrences(frame, "event: datastar-patch-signals"));
        Assert.Contains("{\"_swarm\":{", frame, StringComparison.Ordinal);
        Assert.Contains("\"thr-swarm-a\":{\"done\":20,\"running\":0,\"failed\":0,\"tok\":20000,\"usd\":0.2}", frame, StringComparison.Ordinal);
        Assert.Contains("\"thr-swarm-b\":{\"done\":1,\"running\":2,\"failed\":1,\"tok\":500,\"usd\":0.002}", frame, StringComparison.Ordinal);
    }

    // ---- shared frame cache -------------------------------------------------------------------------------------

    [Fact]
    public async Task FrameCache_RendersOnceForFiveConcurrentViewers()
    {
        var cache = new SharedSseFrameCache();
        int renders = 0;
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var key = new SseFrameKey(42, "tail");

        Task<ReadOnlyMemory<byte>>[] viewers = Enumerable.Range(0, 5)
            .Select(_ => cache.GetOrRenderAsync(key, async _ =>
            {
                Interlocked.Increment(ref renders);
                await release.Task;
                return (ReadOnlyMemory<byte>)"event: datastar-patch-elements\ndata: elements <span>x</span>\n\n"u8.ToArray();
            }, CancellationToken.None).AsTask())
            .ToArray();

        release.SetResult();
        ReadOnlyMemory<byte>[] frames = await Task.WhenAll(viewers);

        Assert.Equal(1, renders);
        Assert.Equal(1, cache.Renders);
        Assert.Equal(4, cache.Hits);
        Assert.All(frames, f => Assert.True(f.Span.SequenceEqual(frames[0].Span)));
    }

    [Fact]
    public async Task FrameWriter_MessageCreated_RendersOnceAndFansOutTheSameBytesToFiveViewers()
    {
        await using var host = await AppTestHost.StartAsync();
        NoeSseFrameWriter writer = host.Services.GetRequiredService<NoeSseFrameWriter>();
        SharedSseFrameCache cache = host.Services.GetRequiredService<SharedSseFrameCache>();
        long rendersBefore = cache.Renders;

        var payload = new MessageCreatedPayload(BotThread, "blk-thr-noe-bot-900", 900, "user", "Mario", "Ship <b>it</b>", DateTimeOffset.UnixEpoch, "noe");
        var entry = new StreamEntry(
            1_000_001,
            NoeTopics.Thread(new ThreadId(BotThread)),
            SeededIds.Workspace,
            NoeStreamKinds.MessageCreated,
            JsonSerializer.Serialize(payload, NoeStreamingJsonContext.Default.MessageCreatedPayload),
            DateTimeOffset.UnixEpoch,
            SeededIds.ProjectNoe,
            new ThreadId(BotThread));

        var streams = new List<(IDatastarFrameStream Stream, List<byte[]> Frames)>();
        for (int i = 0; i < 5; i++)
        {
            var frames = new List<byte[]>();
            IDatastarFrameStream stream = Substitute.For<IDatastarFrameStream>();
            stream.WriteRawFrameAsync(Arg.Any<ReadOnlyMemory<byte>>(), Arg.Any<long?>(), Arg.Any<CancellationToken>())
                .Returns(call =>
                {
                    lock (frames)
                        frames.Add(call.Arg<ReadOnlyMemory<byte>>().ToArray());
                    return ValueTask.CompletedTask;
                });
            streams.Add((stream, frames));
        }

        var viewer = new NoeSseViewer(SeededIds.Workspace, SeededIds.UserMario, TopicSet.All);
        await Task.WhenAll(streams.Select(s =>
            writer.WriteAsync(entry, s.Stream, new NoeSseFrameContext(NoeConnectionIds.New(), viewer), CancellationToken.None).AsTask()));

        Assert.Equal(1, cache.Renders - rendersBefore);
        byte[] first = Assert.Single(streams[0].Frames);
        string frame = Encoding.UTF8.GetString(first);
        Assert.Contains("id: 1000001\n", frame, StringComparison.Ordinal);
        Assert.Contains("data: selector #blk-thr-noe-bot-tail\n", frame, StringComparison.Ordinal);
        Assert.Contains("data: mode before\n", frame, StringComparison.Ordinal);
        Assert.DoesNotContain("<b>it</b>", frame, StringComparison.Ordinal);
        Assert.All(streams, s => Assert.Equal(first, Assert.Single(s.Frames)));
    }

    // ---- full SSR pages -----------------------------------------------------------------------------------------

    public static TheoryData<string> PageRoutes =>
    [
        "/",
        "/p/noe",
        "/p/terrascale-core",
        "/p/noe/t/thr-noe-settled-01",
        "/sandboxes",
        "/recoverability",
        "/events",
        "/events/debugger",
        "/settings",
        "/settings/vault",
        "/settings/mcp",
        "/settings/skills",
        "/settings/policy",
        "/settings/members",
        "/settings/general",
        "/analytics",
        "/audit",
        "/onboarding",
        "/onboarding?step=3",
        "/needs-you",
        "/p/noe/pane/files",
        "/?theme=light",
    ];

    [Theory]
    [MemberData(nameof(PageRoutes))]
    public async Task Pages_RenderFullStaticShell(string route)
    {
        await using var host = await AppTestHost.StartAsync();

        using HttpResponseMessage response = await host.Client.GetAsync(route);
        string html = await response.Content.ReadAsStringAsync();

        Assert.True(response.StatusCode == HttpStatusCode.OK, $"{route} returned {(int)response.StatusCode}:\n{Head(html)}");
        Assert.Equal("text/html", response.Content.Headers.ContentType?.MediaType);
        Assert.StartsWith("<!DOCTYPE html>", html, StringComparison.Ordinal);
        Assert.Contains("tokens.css", html, StringComparison.Ordinal);
        Assert.Contains("noe.css", html, StringComparison.Ordinal);
        Assert.Contains("datastar-1.0.5.js", html, StringComparison.Ordinal);
        Assert.DoesNotContain("blazor.web.js", html, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("<main id=\"main\"", html, StringComparison.Ordinal);
        Assert.Contains("/sse/app?cid=", html, StringComparison.Ordinal);
        Assert.Contains("id=\"needs-you-drawer\"", html, StringComparison.Ordinal);
        Assert.Contains("id=\"noe-palette\"", html, StringComparison.Ordinal);
        Assert.True(CountOccurrences(html, "<noe-composer") <= 1, $"{route} renders more than one composer.");
    }

    [Fact]
    public async Task ProjectPage_DocksExactlyOneComposer()
    {
        await using var host = await AppTestHost.StartAsync();
        string html = await host.Client.GetStringAsync("/p/noe");
        Assert.Equal(1, CountOccurrences(html, "<noe-composer"));
        Assert.Contains("id=\"blk-thr-noe-bot-tail\"", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task ThemeQuery_RendersLightAndPersistsTheCookie()
    {
        await using var host = await AppTestHost.StartAsync();
        using HttpResponseMessage response = await host.Client.GetAsync("/?theme=light");
        string html = await response.Content.ReadAsStringAsync();

        Assert.Contains("data-theme=\"light\"", html, StringComparison.Ordinal);
        Assert.Contains(response.Headers.GetValues("Set-Cookie"), c => c.StartsWith("noe_theme=light", StringComparison.Ordinal));

        string oled = await host.Client.GetStringAsync("/");
        Assert.Contains("data-theme=\"oled\"", oled, StringComparison.Ordinal);
    }

    [Fact]
    public async Task UnknownProject_Renders404InsideTheShell()
    {
        await using var host = await AppTestHost.StartAsync();
        using HttpResponseMessage response = await host.Client.GetAsync("/p/does-not-exist");
        string html = await response.Content.ReadAsStringAsync();

        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
        Assert.Contains("data-not-found", html, StringComparison.Ordinal);
        Assert.Contains("datastar-1.0.5.js", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task SharedSnapshot_IsStandaloneWithStrictHeaders()
    {
        await using var host = await AppTestHost.StartAsync();
        using HttpResponseMessage response = await host.Client.GetAsync("/s/demo");
        string html = await response.Content.ReadAsStringAsync();

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        string csp = string.Join(";", response.Headers.GetValues("Content-Security-Policy"));
        Assert.Contains("default-src 'none'", csp, StringComparison.Ordinal);
        Assert.Contains("frame-ancestors 'none'", csp, StringComparison.Ordinal);
        Assert.Equal("nosniff", string.Join(",", response.Headers.GetValues("X-Content-Type-Options")));
        Assert.Equal("no-referrer", string.Join(",", response.Headers.GetValues("Referrer-Policy")));

        Assert.Contains("tokens.css", html, StringComparison.Ordinal);
        Assert.Contains("noe.css", html, StringComparison.Ordinal);
        Assert.DoesNotContain("<noe-composer", html, StringComparison.Ordinal);
        Assert.DoesNotContain("<script", html, StringComparison.OrdinalIgnoreCase); // the CSP forbids scripts: no Datastar, no SSE
        Assert.DoesNotContain("/sse/app", html, StringComparison.Ordinal);
        Assert.DoesNotContain("noe-sidebar", html, StringComparison.Ordinal);
        Assert.DoesNotContain("id=\"noe-palette\"", html, StringComparison.Ordinal);

        using HttpResponseMessage missing = await host.Client.GetAsync("/s/shr-does-not-exist");
        Assert.Equal(HttpStatusCode.NotFound, missing.StatusCode);
        Assert.Contains("default-src 'none'", string.Join(";", missing.Headers.GetValues("Content-Security-Policy")), StringComparison.Ordinal);
    }

    // ---- /frag/* ------------------------------------------------------------------------------------------------

    [Theory]
    [InlineData("/frag/home", "#main")]
    [InlineData("/frag/p/noe", "#main")]
    [InlineData("/frag/p/noe/t/thr-noe-settled-01", "#main")]
    [InlineData("/frag/sandboxes", "#main")]
    [InlineData("/frag/recoverability", "#main")]
    [InlineData("/frag/events", "#main")]
    [InlineData("/frag/events/debugger", "#main")]
    [InlineData("/frag/settings", "#main")]
    [InlineData("/frag/settings/vault", "#main")]
    [InlineData("/frag/analytics", "#main")]
    [InlineData("/frag/audit", "#main")]
    [InlineData("/frag/onboarding?step=2", "#main")]
    [InlineData("/frag/p/noe/pane/files", "#pane")]
    [InlineData("/frag/needs-you", "#needs-you-drawer")]
    [InlineData("/frag/palette?q=noe", "#noe-palette")]
    public async Task Fragments_StreamDatastarPatches(string url, string selector)
    {
        await using var host = await AppTestHost.StartAsync();
        using HttpResponseMessage response = await host.Client.GetAsync(url);
        string body = await response.Content.ReadAsStringAsync();

        Assert.True(response.StatusCode == HttpStatusCode.OK, $"{url} returned {(int)response.StatusCode}:\n{Head(body)}");
        Assert.Equal("text/event-stream", response.Content.Headers.ContentType?.MediaType);
        Assert.Contains("event: datastar-patch-elements", body, StringComparison.Ordinal);
        Assert.Contains($"data: selector {selector}\n", body, StringComparison.Ordinal);
        Assert.DoesNotContain("<!DOCTYPE", body, StringComparison.OrdinalIgnoreCase);
        if (selector == "#main")
            Assert.Contains("data: mode replace\n", body, StringComparison.Ordinal);
    }

    // ---- /cmd/* -------------------------------------------------------------------------------------------------

    [Fact]
    public async Task PostMessage_RequiresCsrf_ThenAppearsOnTheNextRender()
    {
        await using var host = await AppTestHost.StartAsync();
        const string Text = "U05 streaming check — <b>bold</b> & co";
        string body = JsonSerializer.Serialize(new Dictionary<string, object> { ["text"] = Text, ["clientCommandId"] = "cmd-u05-0001" });

        using HttpResponseMessage forbidden = await host.PostJsonAsync($"/cmd/threads/{BotThread}/messages", body);
        Assert.Equal(HttpStatusCode.Forbidden, forbidden.StatusCode);
        Assert.DoesNotContain("U05 streaming check", await host.Client.GetStringAsync("/p/noe"), StringComparison.Ordinal);

        long headBefore = host.Events.HeadSeq;
        using HttpResponseMessage accepted = await host.PostJsonAsync($"/cmd/threads/{BotThread}/messages", body, ("X-Noe-Csrf", "1"));
        Assert.Equal(HttpStatusCode.Accepted, accepted.StatusCode);
        using (JsonDocument receipt = JsonDocument.Parse(await accepted.Content.ReadAsStringAsync()))
            Assert.StartsWith("blk-thr-noe-bot-", receipt.RootElement.GetProperty("blockId").GetString(), StringComparison.Ordinal);

        Assert.Equal(headBefore + 1, host.Events.HeadSeq);

        // A retry with the same client command id replays the outcome instead of posting twice.
        using HttpResponseMessage retry = await host.PostJsonAsync($"/cmd/threads/{BotThread}/messages", body, ("X-Noe-Csrf", "1"));
        Assert.Equal(HttpStatusCode.Accepted, retry.StatusCode);
        Assert.Equal(headBefore + 1, host.Events.HeadSeq);

        string html = await host.Client.GetStringAsync("/p/noe");
        Assert.Equal(1, CountOccurrences(html, "U05 streaming check"));
        Assert.DoesNotContain("<b>bold</b>", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task PostMessage_StreamsMessageCreatedToTheFocusedTab()
    {
        await using var host = await AppTestHost.StartAsync();

        // Give the page a real position (rev >= 1) so the tab resumes exactly there instead of jumping to the head.
        await host.Events.AppendAsync(
            new StreamAppend(NoeTopics.Workspace(SeededIds.Workspace), SeededIds.Workspace, "test.seed", "{}", DateTimeOffset.UnixEpoch),
            CancellationToken.None);
        string page = await host.Client.GetStringAsync("/p/noe");
        string cid = ExtractQueryValue(page, "/sse/app?cid=");
        string rev = ExtractQueryValue(page, "&amp;rev=");
        Assert.Equal("1", rev);

        using SseClient sse = await host.OpenSseAsync($"/sse/app?cid={cid}&rev={rev}");
        await sse.ReadUntilContainsAsync("event: datastar-patch-signals"); // the first heartbeat

        using HttpResponseMessage accepted = await host.PostJsonAsync(
            $"/cmd/threads/{BotThread}/messages", "{\"text\":\"live over SSE\"}", ("X-Noe-Csrf", "1"));
        Assert.Equal(HttpStatusCode.Accepted, accepted.StatusCode);

        string text = await sse.ReadUntilContainsAsync("live over SSE");
        Assert.Contains("data: selector #blk-thr-noe-bot-tail\n", text, StringComparison.Ordinal);
        Assert.Contains("data: mode before\n", text, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Commands_ClaimNeedsYou_AndDatastarRequestsGetPatches()
    {
        await using var host = await AppTestHost.StartAsync();

        using HttpResponseMessage noCsrf = await host.PostJsonAsync("/cmd/needs-you/req-noe-auth-freeze/claim", "{}");
        Assert.Equal(HttpStatusCode.Forbidden, noCsrf.StatusCode);

        using var request = new HttpRequestMessage(HttpMethod.Post, "/cmd/needs-you/req-noe-auth-freeze/claim")
        {
            Content = new StringContent("{}", Encoding.UTF8, "application/json"),
        };
        request.Headers.TryAddWithoutValidation("Datastar-Request", "true");
        request.Headers.Referrer = new Uri("http://localhost/p/noe");
        using HttpResponseMessage response = await host.Client.SendAsync(request);
        string body = await response.Content.ReadAsStringAsync();

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("text/event-stream", response.Content.Headers.ContentType?.MediaType);
        Assert.Contains("data: selector #main\n", body, StringComparison.Ordinal);
        Assert.Contains("data: selector #needs-you-drawer\n", body, StringComparison.Ordinal);
        Assert.DoesNotContain("data: mode replace\n", body, StringComparison.Ordinal); // refreshes morph (outer, the default)

        using HttpResponseMessage unknown = await host.PostJsonAsync("/cmd/needs-you/req-unknown/claim", "{}", ("X-Noe-Csrf", "1"));
        Assert.Equal(HttpStatusCode.NotFound, unknown.StatusCode);
    }

    [Fact]
    public async Task Commands_TriageFinding_AndFallbackAccepts()
    {
        await using var host = await AppTestHost.StartAsync();

        using HttpResponseMessage triage = await host.PostJsonAsync(
            "/cmd/findings/fnd-sse-flush-timeout/triage", "{\"status\":\"resolved\"}", ("X-Noe-Csrf", "1"));
        Assert.Equal(HttpStatusCode.Accepted, triage.StatusCode);

        using HttpResponseMessage bad = await host.PostJsonAsync(
            "/cmd/findings/fnd-sse-flush-timeout/triage", "{\"status\":\"maybe\"}", ("X-Noe-Csrf", "1"));
        Assert.Equal(HttpStatusCode.BadRequest, bad.StatusCode);

        using HttpResponseMessage fallback = await host.PostJsonAsync("/cmd/skills/sync", "{}", ("X-Noe-Csrf", "1"));
        Assert.Equal(HttpStatusCode.Accepted, fallback.StatusCode);

        using HttpResponseMessage fallbackNoCsrf = await host.PostJsonAsync("/cmd/skills/sync", "{}");
        Assert.Equal(HttpStatusCode.Forbidden, fallbackNoCsrf.StatusCode);
    }

    [Fact]
    public async Task Commands_SecretValues_AreNeverEchoed()
    {
        await using var host = await AppTestHost.StartAsync();
        const string Secret = "sk-live-U05-never-echo-this";

        using HttpResponseMessage response = await host.PostJsonAsync(
            "/cmd/secrets/set", $"{{\"name\":\"OPENAI_API_KEY\",\"value\":\"{Secret}\"}}", ("X-Noe-Csrf", "1"));
        string body = await response.Content.ReadAsStringAsync();

        Assert.Equal(HttpStatusCode.Accepted, response.StatusCode);
        Assert.Contains("OPENAI_API_KEY", body, StringComparison.Ordinal);
        Assert.DoesNotContain(Secret, body, StringComparison.Ordinal);
        Assert.DoesNotContain(host.Events.Snapshot(), e => e.PayloadJson.Contains(Secret, StringComparison.Ordinal));
    }

    // ---- utilities ----------------------------------------------------------------------------------------------

    [Fact]
    public async Task AuditExport_StreamsNdjson()
    {
        await using var host = await AppTestHost.StartAsync();
        using HttpResponseMessage response = await host.Client.GetAsync(NoeAppEndpoints.AuditExportPattern);
        string body = await response.Content.ReadAsStringAsync();

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal(NoeAppEndpoints.NdjsonContentType, response.Content.Headers.ContentType?.MediaType);
        string[] lines = body.Split('\n', StringSplitOptions.RemoveEmptyEntries);
        Assert.NotEmpty(lines);
        foreach (string line in lines)
        {
            using JsonDocument entry = JsonDocument.Parse(line);
            Assert.False(string.IsNullOrEmpty(entry.RootElement.GetProperty("action").GetString()));
        }
    }

    [Fact]
    public async Task Upload_HashesTheFileAndAnswersTheComposerReceipt()
    {
        await using var host = await AppTestHost.StartAsync();
        byte[] bytes = Encoding.UTF8.GetBytes("hello attachment");

        using var form = new MultipartFormDataContent();
        var file = new ByteArrayContent(bytes);
        file.Headers.ContentType = new MediaTypeHeaderValue("text/plain");
        form.Add(file, "file", "notes.txt");
        form.Add(new StringContent(BotThread), "threadId");

        using var forbidden = new HttpRequestMessage(HttpMethod.Post, "/api/uploads") { Content = form };
        using HttpResponseMessage noCsrf = await host.Client.SendAsync(forbidden);
        Assert.Equal(HttpStatusCode.Forbidden, noCsrf.StatusCode);

        using var form2 = new MultipartFormDataContent();
        var file2 = new ByteArrayContent(bytes);
        file2.Headers.ContentType = new MediaTypeHeaderValue("text/plain");
        form2.Add(file2, "file", "notes.txt");
        form2.Add(new StringContent(BotThread), "threadId");
        using var request = new HttpRequestMessage(HttpMethod.Post, "/api/uploads") { Content = form2 };
        request.Headers.TryAddWithoutValidation("X-Noe-Csrf", "1");
        using HttpResponseMessage response = await host.Client.SendAsync(request);

        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        using JsonDocument receipt = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        string sha = Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(bytes));
        Assert.Equal(sha, receipt.RootElement.GetProperty("sha256").GetString());
        Assert.Equal("att-" + sha[..24], receipt.RootElement.GetProperty("attachmentId").GetString());
        Assert.Equal("notes.txt", receipt.RootElement.GetProperty("name").GetString());
        Assert.Equal(bytes.Length, receipt.RootElement.GetProperty("size").GetInt64());
        Assert.Equal("text/plain", receipt.RootElement.GetProperty("contentType").GetString());
        Assert.Equal(BotThread, receipt.RootElement.GetProperty("threadId").GetString());
    }

    [Fact]
    public async Task Bootstrap_PageCarriesNoCode_AndExchangeFailsClosedWithoutIdentity()
    {
        await using var host = await AppTestHost.StartAsync();
        using HttpResponseMessage page = await host.Client.GetAsync("/auth/bootstrap");
        string html = await page.Content.ReadAsStringAsync();

        Assert.Equal(HttpStatusCode.OK, page.StatusCode);
        Assert.Contains("history.replaceState", html, StringComparison.Ordinal);
        Assert.Contains("location.hash", html, StringComparison.Ordinal);
        string csp = string.Join(";", page.Headers.GetValues("Content-Security-Policy"));
        Assert.Contains("script-src 'sha256-", csp, StringComparison.Ordinal);
        Assert.Equal("no-store", page.Headers.CacheControl?.ToString());

        using HttpResponseMessage noCsrf = await host.PostJsonAsync("/auth/bootstrap", "{\"code\":\"abcdefgh12345678\"}");
        Assert.Equal(HttpStatusCode.Forbidden, noCsrf.StatusCode);

        using HttpResponseMessage unavailable = await host.PostJsonAsync("/auth/bootstrap", "{\"code\":\"abcdefgh12345678\"}", ("X-Noe-Csrf", "1"));
        Assert.Equal(HttpStatusCode.ServiceUnavailable, unavailable.StatusCode);
        Assert.DoesNotContain("abcdefgh12345678", await unavailable.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        Assert.False(unavailable.Headers.Contains("Set-Cookie"));
    }

    [Fact]
    public async Task StreamingRegistration_ReplacesTheU01bDefaults()
    {
        await using var host = await AppTestHost.StartAsync();
        Assert.IsType<NoeSseFrameWriter>(host.Services.GetRequiredService<INoeSseFrameWriter>());
        Assert.IsType<NoeFatMorphProvider>(host.Services.GetRequiredService<IFatMorphProvider>());
        Assert.IsType<NoeSseViewerResolver>(host.Services.GetRequiredService<INoeSseViewerResolver>());
        Assert.IsType<InMemoryNoeEventStream>(host.Services.GetRequiredService<IEventStream>());
    }

    // ---- helpers ------------------------------------------------------------------------------------------------

    private static Func<TailDeltaFlush, CancellationToken, ValueTask> Sink(List<TailDeltaFlush> flushes) => (flush, _) =>
    {
        lock (flushes)
            flushes.Add(flush);
        return default;
    };

    private static List<T> Snapshot<T>(List<T> items)
    {
        lock (items)
            return [.. items];
    }

    private static Task WaitUntilAsync(Func<bool> condition, string because) => AppTestHost.WaitUntilAsync(condition, because);

    private static int CountOccurrences(string text, string value)
    {
        int count = 0;
        for (int i = text.IndexOf(value, StringComparison.Ordinal); i >= 0; i = text.IndexOf(value, i + value.Length, StringComparison.Ordinal))
            count++;
        return count;
    }

    private static string ExtractQueryValue(string html, string marker)
    {
        int start = html.IndexOf(marker, StringComparison.Ordinal);
        Assert.True(start >= 0, $"The page has no '{marker}'.");
        start += marker.Length;
        int end = start;
        while (end < html.Length && char.IsAsciiLetterOrDigit(html[end]))
            end++;
        return html[start..end];
    }

    private static string Head(string text) => text.Length <= 2000 ? text : text[..2000];
}

/// <summary>A WebApplication on TestServer wired exactly like a demo host: core transport + seeded data + U05.</summary>
internal sealed class AppTestHost : IAsyncDisposable
{
    private AppTestHost(WebApplication app) => App = app;

    public WebApplication App { get; }
    public HttpClient Client { get; private set; } = null!;
    public IServiceProvider Services => App.Services;
    public InMemoryNoeEventStream Events => App.Services.GetRequiredService<InMemoryNoeEventStream>();
    public NoeSseConnectionRegistry Registry => App.Services.GetRequiredService<NoeSseConnectionRegistry>();

    public static async Task<AppTestHost> StartAsync()
    {
        WebApplicationBuilder builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Logging.ClearProviders();
        builder.Services.AddRazorComponents();
        builder.Services.AddNoeWebCore(o =>
        {
            o.AllowAnonymousLocalViewer = true;
            o.RendererPoolSize = 2;
            o.KeepaliveInterval = TimeSpan.FromSeconds(30);
        });
        builder.Services.AddNoeSeededProjections();
        builder.Services.AddNoeInMemoryEventStream();
        builder.Services.AddNoeWebStreaming();

        WebApplication app = builder.Build();
        app.MapNoeWebCore();
        app.MapNoeAppPagesAndCommands();
        await app.StartAsync();

        var host = new AppTestHost(app);
        host.Client = app.GetTestClient();
        return host;
    }

    public Task<HttpResponseMessage> PostJsonAsync(string url, string json, params (string Name, string Value)[] headers)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, url)
        {
            Content = new StringContent(json, Encoding.UTF8, "application/json"),
        };
        foreach (var (name, value) in headers)
            request.Headers.TryAddWithoutValidation(name, value);
        return Client.SendAsync(request);
    }

    public async Task<SseClient> OpenSseAsync(string url)
    {
        var request = new HttpRequestMessage(HttpMethod.Get, url);
        request.Headers.TryAddWithoutValidation("Accept", "text/event-stream");
        request.Headers.TryAddWithoutValidation("Datastar-Request", "true");
        HttpResponseMessage response = await Client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead);
        Stream body = await response.Content.ReadAsStreamAsync();
        return new SseClient(request, response, body);
    }

    public static async Task WaitUntilAsync(Func<bool> condition, string because, TimeSpan? timeout = null)
    {
        DateTime deadline = DateTime.UtcNow + (timeout ?? TimeSpan.FromSeconds(10));
        while (!condition())
        {
            if (DateTime.UtcNow > deadline)
                Assert.Fail($"Timed out waiting until {because}.");
            await Task.Delay(10);
        }
    }

    public async ValueTask DisposeAsync()
    {
        Client.Dispose();
        await App.StopAsync();
        await App.DisposeAsync();
    }
}

/// <summary>Deterministic <see cref="TimeProvider"/>: time moves only on <see cref="Advance"/>, which fires due timers.</summary>
internal sealed class ManualTimeProvider : TimeProvider
{
    private readonly Lock _gate = new();
    private readonly List<ManualTimer> _timers = [];
    private DateTimeOffset _now = new(2026, 12, 18, 9, 0, 0, TimeSpan.Zero);

    public override DateTimeOffset GetUtcNow()
    {
        lock (_gate)
            return _now;
    }

    public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
    {
        var timer = new ManualTimer(this, callback, state);
        lock (_gate)
            _timers.Add(timer);
        timer.Change(dueTime, period);
        return timer;
    }

    public void Advance(TimeSpan by)
    {
        DateTimeOffset target;
        lock (_gate)
        {
            _now += by;
            target = _now;
        }

        // Fire until no timer is due (a callback may re-arm its timer).
        for (int guard = 0; guard < 1000; guard++)
        {
            ManualTimer? due;
            lock (_gate)
                due = _timers.Where(t => t.DueAt is { } at && at <= target).OrderBy(t => t.DueAt).FirstOrDefault();

            if (due is null)
                return;

            due.Fire();
        }
    }

    private sealed class ManualTimer(ManualTimeProvider owner, TimerCallback callback, object? state) : ITimer
    {
        private TimeSpan _period = Timeout.InfiniteTimeSpan;

        public DateTimeOffset? DueAt { get; private set; }

        public bool Change(TimeSpan dueTime, TimeSpan period)
        {
            lock (owner._gate)
            {
                _period = period;
                DueAt = dueTime == Timeout.InfiniteTimeSpan ? null : owner._now + (dueTime < TimeSpan.Zero ? TimeSpan.Zero : dueTime);
            }

            return true;
        }

        public void Fire()
        {
            lock (owner._gate)
                DueAt = _period == Timeout.InfiniteTimeSpan || _period <= TimeSpan.Zero ? null : DueAt + _period;

            callback(state);
        }

        public void Dispose()
        {
            lock (owner._gate)
            {
                DueAt = null;
                owner._timers.Remove(this);
            }
        }

        public ValueTask DisposeAsync()
        {
            Dispose();
            return ValueTask.CompletedTask;
        }
    }
}
