using System.Net;
using System.Net.Http.Headers;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using NSubstitute;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Ui;
using Noe.Contracts.Policy;
using Noe.Contracts.Queues;
using Noe.Data.Journals;
using Noe.Identity.Sessions;
using Noe.Identity.Shares;
using Noe.Primitives;
using Noe.Secrets.Service;
using Noe.Web.Endpoints;
using Noe.Web.Projections;
using Noe.Web.Pty;
using Noe.Web.Push;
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
    public async Task ProductionWorkspace_OffersCreationWithoutDemoReadinessOrProjects()
    {
        await using var host = await AppTestHost.StartAsync(
            WithAuthority(more: s => s.AddSingleton<INoeProjectionReader>(new Noe.Host.Hosting.EmptyNoeProjectionReader())),
            c => SignIn(c), demo: false);
        string home = await host.Client.GetStringAsync("/");
        Assert.Contains("action=\"/cmd/projects\"", home, StringComparison.Ordinal);
        Assert.DoesNotContain("MarioGK/Noe", home, StringComparison.Ordinal);
        string summary = await host.Client.GetStringAsync("/onboarding?step=6");
        Assert.Equal(6, CountOccurrences(summary, ">Not configured<"));
        Assert.DoesNotContain("Launch Project Bot", summary, StringComparison.Ordinal);
    }

    [Fact]
    public async Task ProjectPage_WakeBannerFollowsSandboxState()
    {
        await using var host = await AppTestHost.StartAsync();
        var reader = Assert.IsType<SeededNoeProjectionReader>(host.Services.GetRequiredService<INoeProjectionReader>());
        string running = await host.Client.GetStringAsync("/p/noe");
        Assert.DoesNotContain("noe-wake-banner", running, StringComparison.Ordinal);
        Assert.Contains("aria-controls=\"project-rail workspace-navigation\"", running, StringComparison.Ordinal);
        Assert.Contains("<details class=\"noe-header-overflow\"", running, StringComparison.Ordinal);
        Assert.Contains("data-mobile-nav-backdrop", running, StringComparison.Ordinal);

        Assert.True(reader.SetSandboxState(SeededIds.SandboxUs01, SandboxState.Sleeping));
        string asleep = await host.Client.GetStringAsync("/p/noe");
        Assert.Contains("Sandbox asleep", asleep, StringComparison.Ordinal);
        Assert.Contains("/cmd/sandboxes/sbx-us-01/wake", asleep, StringComparison.Ordinal);
        Assert.DoesNotContain("noe-wake-banner__progress", asleep, StringComparison.Ordinal);
        Assert.DoesNotContain("noe-wake-banner__eta", asleep, StringComparison.Ordinal);

        Assert.True(reader.SetSandboxState(SeededIds.SandboxUs01, SandboxState.Waking));
        string waking = await host.Client.GetStringAsync("/p/noe");
        Assert.Contains("noe-wake-banner__progress", waking, StringComparison.Ordinal);
        Assert.DoesNotContain("~0s", waking, StringComparison.Ordinal);
        Assert.DoesNotContain("/cmd/sandboxes/sbx-us-01/wake", waking, StringComparison.Ordinal);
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

    [Fact]
    public async Task SharedSnapshot_InlinesRclContentStylesheets_WhenPublishedUnderContentNoeWeb()
    {
        string root = Path.Combine(Path.GetTempPath(), "noe-rcl-css-" + Guid.NewGuid().ToString("N"));
        string cssDir = Path.Combine(root, "_content", "Noe.Web", "css");
        Directory.CreateDirectory(cssDir);
        try
        {
            await File.WriteAllTextAsync(Path.Combine(cssDir, "tokens.css"), ":root{--noe-test-token:1;}");
            await File.WriteAllTextAsync(Path.Combine(cssDir, "noe.css"), ".noe-snapshot{color:var(--noe-test-token);}");
            await using var host = await AppTestHost.StartAsync(webRoot: root);
            using HttpResponseMessage response = await host.Client.GetAsync("/s/demo");
            string html = await response.Content.ReadAsStringAsync();

            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.Contains("<style data-href=\"/css/tokens.css\">:root{--noe-test-token:1;}</style>", html, StringComparison.Ordinal);
            Assert.Contains("<style data-href=\"/css/noe.css\">.noe-snapshot{color:var(--noe-test-token);}</style>", html, StringComparison.Ordinal);
            Assert.DoesNotContain("<link rel=\"stylesheet\"", html, StringComparison.OrdinalIgnoreCase);
        }
        finally
        {
            if (Directory.Exists(root))
                Directory.Delete(root, recursive: true);
        }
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
    public async Task Bootstrap_PageCarriesNoCode_AndExchangeRequiresTokenService()
    {
        await using var host = await AppTestHost.StartAsync(s => s.AddSingleton(Substitute.For<IIdentitySessionService>()));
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

    /// <summary>
    /// An identity authority confirming Mario's <paramref name="role"/> in the seeded workspace. Outside the loopback demo
    /// a signed-in request is only granted a role an authority confirmed; claims alone get <c>503</c>.
    /// </summary>
    internal static IIdentitySessionService MembershipAuthority(WorkspaceRole role = WorkspaceRole.Owner)
    {
        var sessions = Substitute.For<IIdentitySessionService>();
        sessions.ListMembersAsync(Arg.Any<Principal>(), SeededIds.Workspace, Arg.Any<CancellationToken>())
            .Returns(_ => ValueTask.FromResult(NoeResult<IReadOnlyList<WorkspaceMember>>.Success(
                [new WorkspaceMember(SeededIds.Workspace, SeededIds.UserMario, role, null, DateTimeOffset.UtcNow)])));
        return sessions;
    }

    private static Action<IServiceCollection> WithAuthority(WorkspaceRole role = WorkspaceRole.Owner, Action<IServiceCollection>? more = null) => s =>
    {
        s.AddSingleton(MembershipAuthority(role));
        more?.Invoke(s);
    };

    private static IPolicyEngine AllowAllPolicy()
    {
        var policy = Substitute.For<IPolicyEngine>();
        policy.AuthorizeAsync(Arg.Any<Principal>(), Arg.Any<Capability>(), Arg.Any<ResourceRef>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(new Decision(Allowed: true, Reason: "test")));
        return policy;
    }

    private static void SignIn(HttpContext context, WorkspaceRole role = WorkspaceRole.Owner,
        bool workspace = true, bool steppedUp = false)
    {
        var claims = new List<Claim>
        {
            new(ClaimTypes.NameIdentifier, SeededIds.UserMario.Value),
            new(ClaimTypes.Role, role.ToString()),
        };
        if (workspace)
            claims.Add(new Claim("noe:workspace", SeededIds.Workspace.Value));
        context.User = new ClaimsPrincipal(new ClaimsIdentity(claims, "test"));
        if (steppedUp)
        {
            DateTimeOffset now = DateTimeOffset.UtcNow;
            context.Items["noe.viewer"] = new DeviceSession(SessionId.New(), SeededIds.UserMario, "test-device",
                now, now, now.AddHours(1), Sha256Digest.Compute("test"), StepUpVerifiedAt: now);
        }
    }

    [Theory]
    [InlineData("http", "noe_session")]
    [InlineData("https", "__Host-noe_session")]
    public async Task Bootstrap_UsesTheIssuedTokenOnlyInTheCorrectCookie(string scheme, string cookie)
    {
        var sessions = Substitute.For<IDeviceSessionTokenService>();
        DateTimeOffset now = DateTimeOffset.UtcNow;
        var device = new DeviceSession(SessionId.New(), SeededIds.UserMario, "my-device", now, now,
            now.AddHours(1), IdentityTokens.ComputeUserAgentDigest("test"));
        var issued = new IssuedDeviceSession(device, "issued-opaque-token", now.AddDays(30), SeededIds.Workspace);
        sessions.ExchangeBootstrapCodeWithTokenAsync(Arg.Any<BootstrapCodeExchange>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(NoeResult<IssuedDeviceSession>.Success(issued)),
                ValueTask.FromResult(NoeResult<IssuedDeviceSession>.Failure(NoeErrorCode.PolicyDenied, issued.Token)));
        await using var host = await AppTestHost.StartAsync(s => s.AddSingleton(sessions));
        string url = $"{scheme}://localhost/auth/bootstrap";
        const string Payload = """{"code":"bootstrap-code","deviceId":"my-device"}""";
        using var response = await host.PostJsonAsync(url, Payload, ("X-Noe-Csrf", "1"));
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        string session = Assert.Single(response.Headers.GetValues("Set-Cookie"), h => h.StartsWith(cookie + "=", StringComparison.Ordinal));
        Assert.StartsWith(cookie + "=" + issued.Token + ";", session, StringComparison.Ordinal);
        Assert.Contains("httponly", session, StringComparison.OrdinalIgnoreCase);
        Assert.Equal(scheme == "https", session.Contains("secure", StringComparison.OrdinalIgnoreCase));
        Assert.Equal("1", Assert.Single(response.Headers.GetValues("X-Noe-Csrf")));
        string body = await response.Content.ReadAsStringAsync();
        Assert.Contains(SeededIds.Workspace.Value, body, StringComparison.Ordinal);
        Assert.DoesNotContain(issued.Token, body, StringComparison.Ordinal);
        using var rejected = await host.PostJsonAsync(url, Payload, ("X-Noe-Csrf", "1"));
        Assert.Equal(HttpStatusCode.Unauthorized, rejected.StatusCode);
        Assert.DoesNotContain(issued.Token, await rejected.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        Assert.False(rejected.Headers.Contains("Set-Cookie"));
    }

    [Fact]
    public async Task MissingWorkspace_AndRemoteAnonymous_CannotUseTheSeededIdentity()
    {
        await using var anonymous = await AppTestHost.StartAsync(prepare: c => c.Connection.RemoteIpAddress = IPAddress.Parse("192.0.2.1"));
        Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.Client.GetAsync("/")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await anonymous.Client.GetAsync("/s/demo")).StatusCode);
        await using var signedIn = await AppTestHost.StartAsync(prepare: c => SignIn(c, workspace: false));
        Assert.Equal(HttpStatusCode.Unauthorized, (await signedIn.Client.GetAsync("/")).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await signedIn.PostJsonAsync("/cmd/settings/theme", "{}", ("X-Noe-Csrf", "1"))).StatusCode);
    }

    [Fact]
    public async Task Membership_IsRecheckedBeforeReplay_AndOverridesTheOwnerClaim()
    {
        var sessions = Substitute.For<IIdentitySessionService>();
        var member = new WorkspaceMember(SeededIds.Workspace, SeededIds.UserMario, WorkspaceRole.Collaborator, null, DateTimeOffset.UtcNow);
        sessions.ListMembersAsync(Arg.Any<Principal>(), SeededIds.Workspace, Arg.Any<CancellationToken>())
            .Returns(_ => ValueTask.FromResult(NoeResult<IReadOnlyList<WorkspaceMember>>.Success([member])));
        await using var host = await AppTestHost.StartAsync(s => s.AddSingleton(sessions), c => SignIn(c), demo: false);
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        const string Path = "/cmd/threads/thr-noe-bot/messages";
        const string Body = """{"text":"Only once","clientCommandId":"retry-id"}""";
        Assert.Equal(HttpStatusCode.Accepted, (await host.PostJsonAsync(Path, Body)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await host.PostJsonAsync("/cmd/secrets/rotate", "{}")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await host.PostJsonAsync("/cmd/share/create", """{"publicRoute":true}""")).StatusCode);
        member = member with { Role = WorkspaceRole.Viewer };
        Assert.Equal(HttpStatusCode.Forbidden, (await host.PostJsonAsync(Path, Body)).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await host.PostJsonAsync("/cmd/settings/theme", """{"theme":"light"}""")).StatusCode);
        member = member with { RemovedAt = DateTimeOffset.UtcNow };
        Assert.Equal(HttpStatusCode.Forbidden, (await host.PostJsonAsync("/cmd/settings/theme", """{"theme":"oled"}""")).StatusCode);
        Assert.Equal(1, host.Events.HeadSeq);
    }

    [Theory]
    [InlineData("/cmd/threads/thr-noe-bot/messages")]
    [InlineData("/cmd/needs-you/req-noe-auth-freeze/approve")]
    [InlineData("/cmd/share/create")]
    [InlineData("/cmd/sandboxes/sbx-us-01/wake")]
    [InlineData("/cmd/secrets/set")]
    [InlineData("/cmd/workspace/invite")]
    [InlineData("/cmd/mesh/revoke")]
    [InlineData("/cmd/policy/freeze")]
    [InlineData("/cmd/onboarding/step-1")]
    [InlineData("/api/uploads")]
    public async Task Viewer_CannotMutateEvenWhenUserIdMatchesSeededOwner(string path)
    {
        await using var host = await AppTestHost.StartAsync(WithAuthority(WorkspaceRole.Viewer), c => SignIn(c, WorkspaceRole.Viewer));
        Assert.Equal(HttpStatusCode.Forbidden, (await host.PostJsonAsync(path, "{}", ("X-Noe-Csrf", "1"))).StatusCode);
        Assert.Equal(0, host.Events.HeadSeq);
    }

    [Fact]
    public async Task Production_UnknownAndUnconfiguredOperationsFailClosed()
    {
        await using var host = await AppTestHost.StartAsync(WithAuthority(), c => SignIn(c), demo: false);
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        Assert.Equal(HttpStatusCode.NotFound, (await host.PostJsonAsync("/cmd/unknown", "{}")).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await host.PostJsonAsync("/cmd/secrets/rotate", "{}")).StatusCode);
        foreach (string path in new[] { "/cmd/secrets/set", "/cmd/skills/sync", "/cmd/backup/create", "/api/uploads", "/cmd/secrets/request-fulfill" })
            Assert.Equal(HttpStatusCode.ServiceUnavailable, (await host.PostJsonAsync(path, "{}")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await host.Client.GetAsync("/s/demo")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await host.Client.GetAsync("/s/shr-noe-demo-snapshot")).StatusCode);
        Assert.Equal(0, host.Events.HeadSeq);
    }

    [Fact]
    public async Task Shares_RequireExplicitThread_AndResolveOnlyLiveSignedCapabilities()
    {
        using var keys = new StaticShareSigningKeyProvider();
        var audit = new InMemoryShareSnapshotAuditSink();
        var store = new InMemoryShareSnapshotStore();
        var source = Substitute.For<IShareSnapshotSourceProvider>();
        source.LoadAsync(Arg.Any<Principal>(), Arg.Is<ShareSnapshotRequest>(r => r.SourceRef == BotThread), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult<ShareSnapshotSourceDocument?>(new() { Title = "Frozen version", SourceRef = BotThread }));
        var shares = new ShareSnapshotService(new(), store, new InMemoryShareSnapshotContentStore(), source,
            keys, new ShareSnapshotFreezer(allowUnredactedForTesting: true), audit);
        await using var host = await AppTestHost.StartAsync(s =>
        {
            s.AddSingleton(MembershipAuthority());
            s.AddSingleton<IShareSnapshotService>(shares);
            s.AddSingleton<IShareSnapshotStore>(store);
            s.Configure<NoeWebStreamingOptions>(o => o.ResolveSurface = c => c.Request.Query.ContainsKey("public")
                ? NoeRequestSurface.Public : NoeRequestSurface.Private);
        }, c => SignIn(c), demo: false);
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        foreach (string body in new[] { """{"projectSlug":"noe"}""", """{"threadId":"unknown"}""",
            """{"projectSlug":"noe","threadId":"thr-terrascale-bot"}""" })
            Assert.Equal(HttpStatusCode.BadRequest, (await host.PostJsonAsync("/cmd/share/create", body)).StatusCode);

        using var response = await host.PostJsonAsync("/cmd/share/create?threadId=" + BotThread, "{}");
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        using var result = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        string url = result.RootElement.GetProperty("url").GetString()!;
        string id = result.RootElement.GetProperty("snapshotId").GetString()!;
        Assert.NotEqual("/s/" + id, url);
        Assert.Equal(HttpStatusCode.NotFound, (await host.Client.GetAsync("/s/" + id)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await host.Client.GetAsync(url + "?public=1")).StatusCode);
        Assert.Contains("Frozen version", await host.Client.GetStringAsync(url), StringComparison.Ordinal);
        Assert.Contains(audit.Snapshot(), e => e.Action == ShareSnapshotAuditAction.Resolved);
        Assert.Equal(HttpStatusCode.Accepted, (await host.PostJsonAsync("/cmd/share/revoke?snapshotId=" + id, "{}")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await host.Client.GetAsync(url)).StatusCode);
    }

    [Fact]
    public async Task Vault_WritesAndRotatesWithoutSendingValuesToTheStreamOrReplay()
    {
        var vault = Substitute.For<IVaultService>();
        const string Secret = "no-plaintext-in-responses";
        string? stored = null;
        vault.WriteAsync(Arg.Any<Principal>(), SecretScope.Global, null, "MY_KEY", Arg.Any<ReadOnlyMemory<byte>>(), Arg.Any<CancellationToken>())
            .Returns(call =>
            {
                stored = Encoding.UTF8.GetString(call.ArgAt<ReadOnlyMemory<byte>>(4).Span);
                return ValueTask.FromResult(NoeResult<SecretMetadata>.Success(
                    new(SecretId.New(), SecretScope.Global, null, "MY_KEY", 1, VaultKeyId.New(), DateTimeOffset.UtcNow)));
            });
        vault.RotateGenerationAsync(Arg.Any<Principal>(), TimeSpan.FromHours(72), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(NoeResult<VaultKeyId>.Success(VaultKeyId.New())));
        await using var host = await AppTestHost.StartAsync(WithAuthority(more: s => s.AddSingleton(vault)), c => SignIn(c, steppedUp: true), demo: false);
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        for (int i = 0; i < 2; i++)
        {
            using var reply = await host.PostJsonAsync("/cmd/secrets/set",
                $$"""{"name":"MY_KEY","value":"{{Secret}}","clientCommandId":"write-1"}""");
            Assert.Equal(HttpStatusCode.Accepted, reply.StatusCode);
            Assert.DoesNotContain(Secret, await reply.Content.ReadAsStringAsync(), StringComparison.Ordinal);
            Assert.DoesNotContain(Secret, reply.Headers.ToString(), StringComparison.Ordinal);
        }
        Assert.Equal(Secret, stored);
        Assert.Equal(HttpStatusCode.Accepted, (await host.PostJsonAsync("/cmd/secrets/rotate", "{}")).StatusCode);
        Assert.Equal(2, host.Events.HeadSeq);
        Assert.DoesNotContain(host.Events.Snapshot(), e => e.PayloadJson.Contains(Secret, StringComparison.Ordinal));
    }

    [Theory]
    [InlineData("queue")]
    [InlineData("queued")]
    public async Task QueuedMessages_ArePromotedOnce_EvenWithConcurrentLongCommandIds(string mode)
    {
        await using var host = await AppTestHost.StartAsync();
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        const string Path = "/cmd/threads/thr-noe-bot/messages";
        string original = new('q', 128);
        using var queued = await host.PostJsonAsync(Path, $$"""{"mode":"{{mode}}","text":"Deferred message","clientCommandId":"{{original}}"}""");
        Assert.Equal(HttpStatusCode.Accepted, queued.StatusCode);
        Assert.Contains("queued", await queued.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        Assert.Equal(0, host.Events.HeadSeq);
        Assert.DoesNotContain("Deferred message", await host.Client.GetStringAsync("/p/noe"), StringComparison.Ordinal);
        string promoted = mode == "queue" ? new string('s', 128) : original;
        string body = $$"""{"mode":"steer","promoteFromCommandId":"{{original}}","clientCommandId":"{{promoted}}"}""";
        var replies = await Task.WhenAll(Enumerable.Range(0, 12).Select(_ => host.PostJsonAsync(Path, body)));
        Assert.All(replies, r => Assert.Equal(HttpStatusCode.Accepted, r.StatusCode));
        var results = await Task.WhenAll(replies.Select(r => r.Content.ReadAsStringAsync()));
        Assert.Single(results.Distinct());
        Assert.Equal(1, host.Events.HeadSeq);
        Assert.Equal(1, CountOccurrences(await host.Client.GetStringAsync("/p/noe"), "Deferred message"));
        using var duplicate = await host.PostJsonAsync(Path, $$"""{"mode":"send","promoteFromCommandId":"{{original}}","text":"duplicate"}""");
        Assert.Equal(HttpStatusCode.Conflict, duplicate.StatusCode);
        Assert.Equal(1, host.Events.HeadSeq);
    }

    [Fact]
    public async Task ConcurrentSleepAndWake_KeepTheirTargetState()
    {
        await using var host = await AppTestHost.StartAsync();
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        foreach (var (action, expected) in new[] { ("sleep", "sleeping"), ("wake", "running") })
        {
            var replies = await Task.WhenAll(Enumerable.Range(0, 12).Select(_ =>
                host.PostJsonAsync($"/cmd/sandboxes/sbx-us-01/{action}", "{}")));
            foreach (var reply in replies)
            {
                Assert.Equal(HttpStatusCode.Accepted, reply.StatusCode);
                Assert.Contains(expected, await reply.Content.ReadAsStringAsync(), StringComparison.Ordinal);
            }
        }
    }

    [Theory]
    [InlineData("/cmd/pty/tickets", "POST")]
    [InlineData("/cmd/push/subscribe", "POST")]
    [InlineData("/cmd/push/unsubscribe", "DELETE")]
    public async Task CookieMutations_RejectMissingCsrfAndCrossOrigin(string route, string method)
    {
        await using var host = await AppTestHost.StartAsync(s =>
        {
            s.AddNoeWebPty();
            s.AddSingleton(Substitute.For<IPushNotificationService>());
            s.AddSingleton(Substitute.For<IVapidKeyProvider>());
        }, mapBrowserEndpoints: true);
        host.Client.DefaultRequestHeaders.Add("Cookie", "noe_session=session");
        using var missing = new HttpRequestMessage(new HttpMethod(method), route);
        Assert.Equal(HttpStatusCode.Forbidden, (await host.Client.SendAsync(missing)).StatusCode);
        using var crossOrigin = new HttpRequestMessage(new HttpMethod(method), route);
        crossOrigin.Headers.Add("X-Noe-Csrf", "1");
        crossOrigin.Headers.Add("Origin", "https://other.invalid");
        Assert.Equal(HttpStatusCode.Forbidden, (await host.Client.SendAsync(crossOrigin)).StatusCode);
    }

    [Fact]
    public async Task FragmentHistory_AndPaneNavigation_AreThreadScoped()
    {
        await using var host = await AppTestHost.StartAsync();
        string history = await host.Client.GetStringAsync($"/frag/threads/{BotThread}/history?before=104&limit=1");
        Assert.Contains("data: selector noe-stream-scroll[thread-id=\"thr-noe-bot\"] #messages", history, StringComparison.Ordinal);
        Assert.Contains("data: mode prepend", history, StringComparison.Ordinal);
        Assert.Contains("blk-noe-103", history, StringComparison.Ordinal);
        Assert.DoesNotContain("blk-noe-102", history, StringComparison.Ordinal);
        Assert.DoesNotContain("blk-noe-104", history, StringComparison.Ordinal);
        Assert.Equal(HttpStatusCode.BadRequest, (await host.Client.GetAsync($"/frag/threads/{BotThread}/history?before=bad")).StatusCode);
        string subagents = await host.Client.GetStringAsync($"/frag/threads/{BotThread}/subagents");
        Assert.Contains("data-active-tab=\"subagents\"", subagents, StringComparison.Ordinal);
        string diff = await host.Client.GetStringAsync("/frag/diff/pow-noe-142-r3");
        Assert.Contains("data-active-tab=\"diffs\"", diff, StringComparison.Ordinal);
        Assert.Equal(HttpStatusCode.NotFound, (await host.Client.GetAsync("/frag/diff/pow-unknown")).StatusCode);
        const string Selected = "/p/noe/pane/thread?threadId=thr-noe-settled-01";
        string page = await host.Client.GetStringAsync(Selected);
        Assert.Contains("pane/thread?open=1&amp;threadId=thr-noe-settled-01", page, StringComparison.Ordinal);
        string pane = await host.Client.GetStringAsync("/frag" + Selected);
        Assert.Contains("blk-set-201", pane, StringComparison.Ordinal);
        Assert.Contains("/frag/p/noe/pane/diffs?threadId=thr-noe-settled-01", pane, StringComparison.Ordinal);
        Assert.Contains("href=\"/p/noe/pane/diffs?threadId=thr-noe-settled-01\"", pane, StringComparison.Ordinal);
        foreach (string prefix in new[] { "", "/frag" })
            Assert.Equal(HttpStatusCode.NotFound, (await host.Client.GetAsync(prefix + "/p/noe/pane/thread?threadId=thr-unknown")).StatusCode);
        string recoverability = await host.Client.GetStringAsync("/recoverability");
        Assert.Contains("uncertain-effects", recoverability, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("req-noe-protected-path", "approve", "answered")] // an Approval (claimed by Elena: the owner releases it first)
    [InlineData("req-noe-auth-freeze", "dismiss", "dismissed")]
    public async Task NeedsYou_ReportsTheActualResolution(string request, string action, string state)
    {
        await using var host = await AppTestHost.StartAsync();
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        if (action == "approve")
            Assert.Equal(HttpStatusCode.Accepted, (await host.PostJsonAsync($"/cmd/needs-you/{request}/release", "{}")).StatusCode);
        long before = host.Events.HeadSeq;
        using var response = await host.PostJsonAsync($"/cmd/needs-you/{request}/{action}", "{}");
        Assert.Equal(HttpStatusCode.Accepted, response.StatusCode);
        Assert.Contains(state, await response.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        Assert.Equal(before + 1, host.Events.HeadSeq);
        Assert.Contains(state, host.Events.Snapshot()[^1].PayloadJson, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Reconcile_WithoutTile_ChangesOnlyUncertainEffects()
    {
        await using var host = await AppTestHost.StartAsync();
        var reader = host.Services.GetRequiredService<INoeProjectionReader>();
        var before = await reader.GetRecoverabilityTilesAsync(SeededIds.Workspace);
        using var response = await host.PostJsonAsync("/cmd/recoverability/reconcile", "{}", ("X-Noe-Csrf", "1"));
        Assert.Equal(HttpStatusCode.Accepted, response.StatusCode);
        Assert.Equal("""{"tiles":["uncertain-effects"]}""", await response.Content.ReadAsStringAsync());
        var after = await reader.GetRecoverabilityTilesAsync(SeededIds.Workspace);
        Assert.Equal(before.Where(t => t.Key != "uncertain-effects"), after.Where(t => t.Key != "uncertain-effects"));
    }

    private static MultipartFormDataContent Upload(string name = "notes.txt")
    {
        var form = new MultipartFormDataContent();
        form.Add(new ByteArrayContent("hello attachment"u8.ToArray()), "file", name);
        form.Add(new StringContent(BotThread), "threadId");
        return form;
    }

    [Theory]
    [InlineData("../notes.txt")]
    [InlineData("dir/notes.txt")]
    [InlineData("dir\\notes.txt")]
    [InlineData(".")]
    [InlineData("..")]
    public async Task Upload_RejectsUnsafeNames(string name)
    {
        await using var host = await AppTestHost.StartAsync();
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        using var form = Upload(name);
        using var response = await host.Client.PostAsync("/api/uploads", form);
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
    }

    private sealed class BodyLimit(long maximum) : IHttpMaxRequestBodySizeFeature
    {
        public bool IsReadOnly => false;
        public long? MaxRequestBodySize { get; set; } = maximum;
    }

    [Theory]
    [InlineData("/cmd/settings/theme")]
    [InlineData("/api/uploads")]
    public async Task ChunkedForms_EnforceAggregateAndPreserveSmallerHostLimit(string route)
    {
        var limit = new BodyLimit(1024);
        await using var host = await AppTestHost.StartAsync(prepare: context =>
        {
            context.Features.Set<IHttpMaxRequestBodySizeFeature>(limit);
            context.Request.ContentLength = null;
        });
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        using var form = Upload();
        form.Add(new StringContent(new string('a', 500)), "a");
        form.Add(new StringContent(new string('b', 500)), "b");
        using var response = await host.Client.PostAsync(route, form);
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, response.StatusCode);
        Assert.Equal(1024, limit.MaxRequestBodySize);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Attachments_RequireAnUploadedDigestAndMatchingName(bool demo)
    {
        string directory = System.IO.Path.Combine(AppContext.BaseDirectory, Guid.NewGuid().ToString("N"));
        try
        {
            var store = new AttachmentCasStore(new JournalStorageOptions { DataDirectory = directory });
            await using var host = await AppTestHost.StartAsync(s =>
            {
                if (!demo)
                {
                    s.AddSingleton(store);
                    s.AddSingleton(MembershipAuthority());
                }
            }, c =>
            {
                if (!demo)
                    SignIn(c);
            }, demo);
            host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
            using var form = Upload();
            using var response = await host.Client.PostAsync("/api/uploads", form);
            Assert.Equal(HttpStatusCode.Created, response.StatusCode);
            using var receipt = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
            string digest = receipt.RootElement.GetProperty("sha256").GetString()!;
            if (!demo)
                Assert.True((await store.VerifyIntegrityAsync(new Sha256Digest(digest))).IsValid);
            const string Path = "/cmd/threads/thr-noe-bot/messages";
            string payload = $$"""{"attachments":[{"name":"notes.txt","sha256":"{{digest}}"}]}""";
            Assert.Equal(HttpStatusCode.BadRequest, (await host.PostJsonAsync(Path, payload.Replace("notes.txt", "other.txt", StringComparison.Ordinal))).StatusCode);
            Assert.Equal(HttpStatusCode.BadRequest, (await host.PostJsonAsync(Path, payload.Replace(digest, new string('0', 64), StringComparison.Ordinal))).StatusCode);
            Assert.Equal(HttpStatusCode.Accepted, (await host.PostJsonAsync(Path, payload)).StatusCode);
            string json = Assert.Single(host.Events.Snapshot()).PayloadJson;
            Assert.Contains(digest, json, StringComparison.Ordinal);
            Assert.Contains("notes.txt", json, StringComparison.Ordinal);
        }
        finally
        {
            if (Directory.Exists(directory))
                Directory.Delete(directory, recursive: true);
        }
    }

    [Fact]
    public async Task Vault_DeletesStoredSecret_AndAnswersWithOnlyTheBoundReference()
    {
        var multiplayer = Substitute.For<IMultiplayerService>();
        var requestId = RequestId.New();
        string? reference = null;
        multiplayer.AnswerAsync(Arg.Any<Principal>(), requestId, 3, Arg.Any<string>(), Arg.Any<CancellationToken>())
            .Returns(call =>
            {
                reference = call.ArgAt<string>(3);
                return ValueTask.FromResult(NoeResult<NeedsYouClaimResult>.Success(
                    new(requestId, NeedsYouState.Answered, 4, SeededIds.UserMario, null, null)));
            });
        var session = SessionId.New();
        var now = DateTimeOffset.UtcNow;
        // The test's own vault calls run as an instance administrator; the HTTP caller is a workspace owner.
        var actor = new Principal(PrincipalKind.User, SeededIds.UserMario, WorkspaceRole.Owner, session, now,
            WorkspaceId: SeededIds.Workspace, IsInstanceAdmin: true);
        await using var host = await AppTestHost.StartAsync(s =>
        {
            s.AddSingleton(MembershipAuthority());
            s.AddSingleton(AllowAllPolicy());
            s.AddNoeVaultService();
            s.AddSingleton(multiplayer);
        }, c =>
        {
            SignIn(c);
            c.Items["noe.viewer"] = new DeviceSession(session,
                SeededIds.UserMario, "test-device", now, now, now.AddHours(1), Sha256Digest.Compute("test"), StepUpVerifiedAt: now);
        }, demo: false);

        var vault = host.Services.GetRequiredService<VaultService>();
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        string project = SeededIds.ProjectNoe.Value;
        // A global secret needs an instance administrator; a workspace owner writes project secrets.
        using var global = await host.PostJsonAsync("/cmd/secrets/set", """{"name":"DEMO_KEY","value":"value-for-vault"}""");
        Assert.Equal(HttpStatusCode.Forbidden, global.StatusCode);
        using var write = await host.PostJsonAsync("/cmd/secrets/set",
            $$"""{"name":"DEMO_KEY","value":"value-for-vault","scope":"project","scopeId":"{{project}}"}""");
        Assert.Equal(HttpStatusCode.Accepted, write.StatusCode);
        var stored = Assert.Single((await vault.ListAsync(actor, SecretScope.Project, project, default)).Value);
        // Delete by id alone: the endpoint resolves the authoritative scope instead of assuming a global row.
        using var delete = await host.PostJsonAsync($"/cmd/secrets/{stored.SecretId.Value}/delete", "{}");
        Assert.Equal(HttpStatusCode.Accepted, delete.StatusCode);
        Assert.Empty((await vault.ListAsync(actor, SecretScope.Project, project, default)).Value);
        using var gone = await host.PostJsonAsync($"/cmd/secrets/{stored.SecretId.Value}/delete", "{}");
        Assert.Equal(HttpStatusCode.NotFound, gone.StatusCode);

        var target = new SecretRequestTarget(requestId, 3, SeededIds.UserMario, session, SeededIds.ProjectNoe,
            "test", SeededIds.ThreadNoeBot, RunId.New(), PeerId.New(), now.AddMinutes(5));
        Assert.True((await vault.CreateSecretRequestBindingAsync(actor, target, CancellationToken.None)).IsSuccess);
        using var reply = await host.PostJsonAsync("/cmd/secrets/request-fulfill?requestId=" + requestId.Value,
            """{"secretValue":"ephemeral-answer","expectedVersion":3}""");
        Assert.Equal(HttpStatusCode.Accepted, reply.StatusCode);
        Assert.StartsWith("secret_ref:", reference, StringComparison.Ordinal);
        Assert.DoesNotContain("ephemeral-answer", reference, StringComparison.Ordinal);
        string body = await reply.Content.ReadAsStringAsync();
        Assert.DoesNotContain("ephemeral-answer", body, StringComparison.Ordinal);
        Assert.DoesNotContain("secret_ref:", body, StringComparison.Ordinal);
        Assert.DoesNotContain(host.Events.Snapshot(), e => e.PayloadJson.Contains("ephemeral-answer", StringComparison.Ordinal)
            || e.PayloadJson.Contains("secret_ref:", StringComparison.Ordinal));
    }

    [Fact]
    public async Task CommandFailure_ReleasesReservationForRetry_AndDoesNotLeakServiceErrors()
    {
        var vault = Substitute.For<IVaultService>();
        vault.RotateGenerationAsync(Arg.Any<Principal>(), Arg.Any<TimeSpan>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(NoeResult<VaultKeyId>.Failure(NoeErrorCode.AuthorityUnavailable, "sensitive")),
                ValueTask.FromResult(NoeResult<VaultKeyId>.Success(VaultKeyId.New())));
        await using var host = await AppTestHost.StartAsync(WithAuthority(more: s => s.AddSingleton(vault)), c => SignIn(c, steppedUp: true), demo: false);
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        host.Client.DefaultRequestHeaders.Add("Idempotency-Key", "retry");
        using var first = await host.PostJsonAsync("/cmd/secrets/rotate", "{}");
        Assert.Equal(HttpStatusCode.ServiceUnavailable, first.StatusCode);
        Assert.DoesNotContain("sensitive", await first.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        using var retry = await host.PostJsonAsync("/cmd/secrets/rotate", "{}");
        Assert.Equal(HttpStatusCode.Accepted, retry.StatusCode);
        Assert.Equal(1, host.Events.HeadSeq);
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

    public static async Task<AppTestHost> StartAsync(
        Action<IServiceCollection>? configure = null, Action<HttpContext>? prepare = null,
        bool demo = true, bool mapBrowserEndpoints = false, string? webRoot = null)
    {
        WebApplicationBuilder builder = webRoot is null
            ? WebApplication.CreateBuilder()
            : WebApplication.CreateBuilder(new WebApplicationOptions { WebRootPath = webRoot });
        builder.WebHost.UseTestServer();
        builder.Logging.ClearProviders();
        builder.Services.AddRazorComponents();
        builder.Services.AddNoeWebCore(o =>
        {
            o.AllowAnonymousLocalViewer = demo;
            o.RendererPoolSize = 2;
            o.KeepaliveInterval = TimeSpan.FromSeconds(30);
        });
        builder.Services.AddNoeSeededProjections();
        builder.Services.AddNoeInMemoryEventStream();
        builder.Services.AddNoeWebStreaming();

        configure?.Invoke(builder.Services);
        WebApplication app = builder.Build();
        app.Use((context, next) =>
        {
            context.Connection.RemoteIpAddress = IPAddress.Loopback;
            prepare?.Invoke(context);
            return next(context);
        });
        app.MapNoeWebCore();
        app.MapNoeAppPagesAndCommands();
        if (mapBrowserEndpoints)
        {
            app.MapNoePushEndpoints();
            app.MapNoePtyEndpoints();
        }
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
