using System.Collections.Concurrent;
using System.IO.Pipelines;
using System.Net;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using NSubstitute;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Ui;
using Noe.Contracts.Policy;
using Noe.Contracts.Queues;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Endpoints;
using Noe.Web.Middleware;
using Noe.Web.Pages.Host;
using Noe.Web.Pages.Settings;
using Noe.Web.Projections;
using Noe.Web.Pty;
using Noe.Web.Sse;
using Noe.Web.Streaming;
using Noe.Web.Tests.Components;
using Noe.Web.Tests.Transport;

namespace Noe.Web.Tests.Streaming;

/// <summary>
/// FX-U05-STR3 regression suite: SSE drain/cursor semantics (H1–H3), viewer-scoped tab state (H7, M6–M8), the Needs-you
/// mutator seam (M10), UI endpoints (UICSS-H1–H4, UICSS-M3), side-pane/vault actions and PTY workspace binding.
/// </summary>
public sealed class StreamingFinalFixesTests
{
    private const string Ws = "ws:local";
    private static readonly UserId LocalUser = new("local");

    // ---- H1: finite drain target and empty-reset cursor parity -------------------------------------------------

    [Fact]
    public async Task H1_EmptyResetRecordsTheFloor_SoAReconnectDoesNotResetAgain()
    {
        var stream = new SqliteLikeEventStream(floor: 7);
        await using var host = await SseTestHost.StartAsync(services: s => s.AddSingleton<IEventStream>(stream));

        using (SseClient first = await host.OpenAsync("/sse/app?cid=tab-floor", lastEventId: "1"))
        {
            string text = await first.ReadUntilContainsAsync("_resync");
            // The morph covers everything up to the floor itself; the handler must not record floor - 1.
            Assert.Contains("id: 7\ndata: signals {\"_resync\":true}", text, StringComparison.Ordinal);
            await SseTestHost.WaitUntilAsync(() => host.Connections.Get("tab-floor")?.CursorSeq == 7, "the floor was committed");
        }

        await SseTestHost.WaitUntilAsync(() => host.Registry.ActiveCount == 0, "the first stream detached");
        Assert.True(host.Registry.TryGetRetained("tab-floor", LocalUser, out long retained, out _));
        Assert.Equal(7, retained);

        using SseClient second = await host.OpenAsync("/sse/app?cid=tab-floor");
        await SseTestHost.WaitUntilAsync(() => stream.AfterSeqs.Count == 2, "the reconnect subscribed");
        Assert.Equal([6, 7], stream.AfterSeqs.ToArray());

        stream.ReleaseLive(8);
        string resumed = await second.ReadUntilContainsAsync("id: 8\n");
        Assert.DoesNotContain("_resync", resumed, StringComparison.Ordinal);
    }

    [Fact]
    public async Task H1_SkipDrainsThroughTheCapturedHead_EvenWhenTheBacklogArrivesLate()
    {
        // A non-positional stream whose retained backlog (8..10) is not ready when the subscription starts: without a
        // captured head the skip would end at the first wait, morph at 7 and then replay 8..10 after the morph.
        var stream = new DelayedBacklogEventStream(floor: 8, backlog: [8, 9, 10]);
        await using var host = await SseTestHost.StartAsync(services: s =>
        {
            s.AddSingleton<IEventStream>(stream);
            s.AddSingleton<INoeStreamPosition>(new FixedPosition(10));
        });

        using SseClient sse = await host.OpenAsync("/sse/app?cid=tab-drain", lastEventId: "1");
        string text = await sse.ReadUntilContainsAsync("_resync");
        Assert.Contains("id: 10\ndata: signals {\"_resync\":true}", text, StringComparison.Ordinal);
        await SseTestHost.WaitUntilAsync(() => host.Connections.Get("tab-drain")?.CursorSeq == 10, "the morph's head was committed");

        stream.ReleaseBacklog();
        stream.ReleaseLive(11);
        text = await sse.ReadUntilContainsAsync("id: 11\n");
        Assert.DoesNotContain("id: 8\n", text, StringComparison.Ordinal);
        Assert.DoesNotContain("id: 9\n", text, StringComparison.Ordinal);
        Assert.Equal(1, SseClient.Count(text, "id: 10\n"));
        Assert.Equal(1, SseClient.Count(text, "_resync"));
    }

    [Fact]
    public async Task H1_StreamHeads_PreferTheRegisteredPosition_AndAreUnknownForNonPositionalStreams()
    {
        Assert.Null(NoeStreamHeads.TryGet(new FakeEventStream()));
        Assert.Null(NoeStreamHeads.TryGet(events: null));
        Assert.Equal(5, NoeStreamHeads.TryGet(new FakeEventStream(), new FixedPosition(5)));

        await using var host = await AppTestHost.StartAsync();
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        Assert.Equal(HttpStatusCode.Accepted, (await host.PostJsonAsync("/cmd/threads/thr-noe-bot/settle", "{}")).StatusCode);
        Assert.Equal(host.Events.HeadSeq, NoeStreamHeads.TryGet(host.Events));
        Assert.Equal(1, NoeStreamHeads.TryGet(host.Services));
        Assert.Equal(99, NoeStreamHeads.TryGet(host.Events, new FixedPosition(99)));
    }

    // ---- H2: the resume cursor only advances after a successful flush -------------------------------------------

    [Fact]
    public async Task H2_FailedFlush_RetainsTheLastFlushedCursor_NotTheScannedOne()
    {
        var gate = new FlushGate();
        await using var host = await SseTestHost.StartAsync(services: s =>
            s.AddSingleton<IDatastarStreamFactory>(sp => new GatedStreamFactory(ActivatorUtilities.CreateInstance<DatastarStreamFactory>(sp), gate)));
        host.Events.Append(Ws);
        host.Events.Append(Ws);

        using SseClient sse = await host.OpenAsync("/sse/app?cid=tab-flush&rev=0");
        await sse.ReadUntilContainsAsync("id: 2\n");
        await SseTestHost.WaitUntilAsync(() => host.Connections.Get("tab-flush")?.CursorSeq == 2, "the flushed cursor was committed");

        gate.Fail = true;
        host.Events.Append(Ws); // scanned and written, but its flush times out

        await SseTestHost.WaitUntilAsync(() => host.Registry.ActiveCount == 0, "the timed-out stream detached");
        Assert.True(host.Registry.TryGetRetained("tab-flush", LocalUser, out long retained, out _));
        Assert.Equal(2, retained);
    }

    // ---- H3: the SSR revision is nullable; an unknown head never becomes rev=0 ----------------------------------

    [Fact]
    public async Task H3_UnknownHead_OmitsRevFromTheStreamUrl()
    {
        await using var host = await AppTestHost.StartAsync(s => s.AddSingleton<IEventStream>(new FakeEventStream()));
        string html = await host.Client.GetStringAsync("/");

        string cid = Attr(html, "noe-sse", "data-cid");
        Assert.Equal($"@get('/sse/app?cid={cid}')", Attr(html, "noe-sse", "data-init"));
        Assert.DoesNotContain("rev=", Attr(html, "noe-sse", "data-init"), StringComparison.Ordinal);
        Assert.DoesNotContain("data-rev=", html, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData(42L)]
    [InlineData(0L)]
    public async Task H3_KnownHead_IsTheStreamRevision_IncludingAnExplicitZero(long head)
    {
        await using var host = await AppTestHost.StartAsync(s => s.AddSingleton<INoeStreamPosition>(new FixedPosition(head)));
        string html = await host.Client.GetStringAsync("/");

        string cid = Attr(html, "noe-sse", "data-cid");
        Assert.Equal($"@get('/sse/app?cid={cid}&rev={head}')", Attr(html, "noe-sse", "data-init"));
        Assert.Equal(head.ToString(System.Globalization.CultureInfo.InvariantCulture), Attr(html, "noe-sse", "data-rev"));
    }

    // ---- H7: tab state is always scoped to the viewer ------------------------------------------------------------

    [Fact]
    public void H7_TabRegistry_RefusesWritesWithoutAViewer_AndNeverFallsBackAcrossViewers()
    {
        var registry = new NoeTabRouteRegistry(new ManualTimeProvider(), Options.Create(new NoeWebStreamingOptions()));
        Assert.True(NoeAppRoute.TryParse("/sandboxes", "?tab=recoverability", out NoeAppRoute route));

        Assert.False(registry.Record(default, "tab-1", route, null, null));
        Assert.False(registry.Record(SeededIds.UserMario, "bad cid!", route, null, null));
        Assert.False(registry.SetNeedsYouFilter("tab-1", "mine", default));
        Assert.False(registry.MarkConnected("tab-1", default));
        Assert.Equal(0, registry.Count);

        Assert.True(registry.Record(SeededIds.UserMario, "tab-1", route, null, null));
        Assert.True(registry.TryGet(SeededIds.UserMario, "tab-1", out NoeTabFocus focus));
        Assert.Equal("/sandboxes?tab=recoverability", focus.Route.PathAndQuery);
        Assert.False(registry.TryGet(SeededIds.UserElena, "tab-1", out _));
        Assert.False(registry.TryGet(default, "tab-1", out _));

        Assert.True(registry.SetNeedsYouFilter("tab-1", "mine", SeededIds.UserMario));
        Assert.Null(registry.GetNeedsYouFilter(SeededIds.UserElena, "tab-1"));
        Assert.Null(registry.GetNeedsYouFilter(default, "tab-1"));
        Assert.Equal("mine", registry.GetNeedsYouFilter(SeededIds.UserMario, "tab-1"));
    }

    [Fact]
    public async Task H7_PagesAndFragments_RecordTheTabForTheRequestingViewerOnly()
    {
        await using var host = await AppTestHost.StartAsync();
        NoeTabRouteRegistry tabs = host.Services.GetRequiredService<NoeTabRouteRegistry>();

        string html = await host.Client.GetStringAsync("/sandboxes?tab=recoverability");
        string pageCid = Attr(html, "noe-sse", "data-cid");
        Assert.True(tabs.TryGet(SeededIds.UserMario, pageCid, out NoeTabFocus page));
        Assert.Equal("/sandboxes?tab=recoverability", page.Route.PathAndQuery);
        Assert.False(tabs.TryGet(SeededIds.UserElena, pageCid, out _));

        string fragCid = NoeConnectionIds.New();
        using (HttpResponseMessage frag = await host.Client.GetAsync($"/frag/p/noe?cid={fragCid}"))
            Assert.Equal(HttpStatusCode.OK, frag.StatusCode);
        Assert.True(tabs.TryGet(SeededIds.UserMario, fragCid, out NoeTabFocus fragment));
        Assert.Equal(SeededIds.ThreadNoeBot, fragment.ThreadId);
        Assert.False(tabs.TryGet(SeededIds.UserElena, fragCid, out _));
    }

    // ---- M6: one lifecycle for route + filter; only disconnected tabs age out or are evicted --------------------

    [Fact]
    public void M6_Eviction_SkipsConnectedTabs_AndRemovesTheOldestDisconnectedFirst()
    {
        var time = new ManualTimeProvider();
        var registry = new NoeTabRouteRegistry(time, Options.Create(new NoeWebStreamingOptions
        {
            MaxTrackedTabs = 2,
            TabRouteTtl = TimeSpan.FromMinutes(30),
        }));
        Assert.True(NoeAppRoute.TryParse("/sandboxes", null, out NoeAppRoute route));

        Assert.True(registry.MarkConnected("tab-live", SeededIds.UserMario));
        Assert.True(registry.Record(SeededIds.UserMario, "tab-live", route, null, null));
        time.Advance(TimeSpan.FromSeconds(1));
        Assert.True(registry.Record(SeededIds.UserMario, "tab-old", route, null, null));
        time.Advance(TimeSpan.FromSeconds(1));
        Assert.True(registry.Record(SeededIds.UserMario, "tab-new", route, null, null));

        Assert.True(registry.TryGet(SeededIds.UserMario, "tab-live", out _));
        Assert.False(registry.TryGet(SeededIds.UserMario, "tab-old", out _));
        Assert.True(registry.TryGet(SeededIds.UserMario, "tab-new", out _));

        // The connected tab is the oldest entry but is still never evicted.
        time.Advance(TimeSpan.FromSeconds(1));
        Assert.True(registry.Record(SeededIds.UserMario, "tab-newer", route, null, null));
        Assert.True(registry.TryGet(SeededIds.UserMario, "tab-live", out _));
        Assert.False(registry.TryGet(SeededIds.UserMario, "tab-new", out _));
        Assert.Equal(2, registry.Count);
    }

    [Fact]
    public void M6_FilterState_SharesTheTabLifecycle_ExpiringOnlyOnceDisconnected()
    {
        var time = new ManualTimeProvider();
        var registry = new NoeTabRouteRegistry(time, Options.Create(new NoeWebStreamingOptions
        {
            MaxTrackedTabs = 64,
            TabRouteTtl = TimeSpan.FromMinutes(30),
        }));

        Assert.True(registry.SetNeedsYouFilter("tab-idle", "mine", SeededIds.UserMario));
        Assert.True(registry.MarkConnected("tab-open", SeededIds.UserMario));
        Assert.True(registry.SetNeedsYouFilter("tab-open", "resolved", SeededIds.UserMario));

        time.Advance(TimeSpan.FromHours(2));
        Assert.Null(registry.GetNeedsYouFilter(SeededIds.UserMario, "tab-idle"));
        Assert.Equal("resolved", registry.GetNeedsYouFilter(SeededIds.UserMario, "tab-open"));

        Assert.True(registry.MarkDisconnected("tab-open", SeededIds.UserMario));
        time.Advance(TimeSpan.FromMinutes(31));
        Assert.Null(registry.GetNeedsYouFilter(SeededIds.UserMario, "tab-open"));
    }

    // ---- M7: focus reports carry path + search; unknown routes clear the tab --------------------------------------

    [Fact]
    public async Task M7_Focus_KeepsTheSearch_AndClearsUnknownLocationsInsteadOfRecordingHome()
    {
        await using var host = await AppTestHost.StartAsync();
        INoeSseViewerResolver resolver = host.Services.GetRequiredService<INoeSseViewerResolver>();
        NoeTabRouteRegistry tabs = host.Services.GetRequiredService<NoeTabRouteRegistry>();
        var viewer = new NoeSseViewer(SeededIds.Workspace, SeededIds.UserMario, TopicSet.All);
        string cid = NoeConnectionIds.New();

        await resolver.ResolveFocusAsync(viewer, new UiFocusCommand(Cid: cid, Path: "/sandboxes?tab=recoverability#top"), CancellationToken.None);
        Assert.True(tabs.TryGet(SeededIds.UserMario, cid, out NoeTabFocus focus));
        Assert.Equal("/sandboxes?tab=recoverability", focus.Route.PathAndQuery);

        await resolver.ResolveFocusAsync(viewer, new UiFocusCommand(Cid: cid, Path: "/definitely/not/a/route"), CancellationToken.None);
        Assert.False(tabs.TryGet(SeededIds.UserMario, cid, out _));

        await resolver.ResolveFocusAsync(viewer, new UiFocusCommand(Cid: cid, Path: "/sandboxes"), CancellationToken.None);
        Assert.True(tabs.TryGet(SeededIds.UserMario, cid, out _));
        await resolver.ResolveFocusAsync(viewer, new UiFocusCommand(Cid: cid, Path: "//evil.example/sandboxes"), CancellationToken.None);
        Assert.False(tabs.TryGet(SeededIds.UserMario, cid, out _));
    }

    // ---- M8: drawer filter clicks carry the cid and are recorded for the viewer's tab ----------------------------

    [Fact]
    public async Task M8_DrawerFilterClick_RecordsTheFilterForTheViewersTab_AndKeepsTheCidOnFilterLinks()
    {
        await using var host = await AppTestHost.StartAsync();
        NoeTabRouteRegistry tabs = host.Services.GetRequiredService<NoeTabRouteRegistry>();
        string cid = NoeConnectionIds.New();

        string frame = WebUtility.HtmlDecode(await host.Client.GetStringAsync($"/frag/needs-you?filter=mine&cid={cid}"));
        Assert.Equal("mine", tabs.GetNeedsYouFilter(SeededIds.UserMario, cid));
        Assert.Null(tabs.GetNeedsYouFilter(SeededIds.UserElena, cid));
        foreach (string filter in new[] { "all", "unclaimed", "mine", "resolved" })
            Assert.Contains($"/frag/needs-you?filter={filter}&cid={cid}'", frame, StringComparison.Ordinal);

        // No (or an invalid) cid: nothing recorded and the links stay unqualified.
        int before = tabs.Count;
        string bare = WebUtility.HtmlDecode(await host.Client.GetStringAsync("/frag/needs-you?filter=mine&cid=bad%20cid"));
        Assert.Equal(before, tabs.Count);
        Assert.Contains("/frag/needs-you?filter=mine'", bare, StringComparison.Ordinal);
        Assert.DoesNotContain("&cid=", bare, StringComparison.Ordinal);

        // The full page qualifies its drawer with the cid it minted.
        string html = await host.Client.GetStringAsync("/");
        string pageCid = Attr(html, "noe-sse", "data-cid");
        Assert.Contains($"/frag/needs-you?filter=unclaimed&cid={pageCid}'", WebUtility.HtmlDecode(html), StringComparison.Ordinal);
    }

    [Fact]
    public async Task M8_LiveNeedsYouFrame_RendersTheDrawerWithTheTabsCid()
    {
        await using var host = await AppTestHost.StartAsync();
        NoeTabRouteRegistry tabs = host.Services.GetRequiredService<NoeTabRouteRegistry>();
        NoeSseFrameWriter writer = host.Services.GetRequiredService<NoeSseFrameWriter>();
        var viewer = new NoeSseViewer(SeededIds.Workspace, SeededIds.UserMario, TopicSet.All);
        string cid = NoeConnectionIds.New();
        Assert.True(tabs.SetNeedsYouFilter(cid, "unclaimed", SeededIds.UserMario));

        var payload = new NeedsYouPayload(SeededIds.NeedsYouOpenDecision.Value, "open", OpenCount: 3, ProjectSlug: "noe", ThreadId: SeededIds.ThreadNoeBot.Value);
        var entry = new StreamEntry(300, NoeTopics.Workspace(SeededIds.Workspace), SeededIds.Workspace, NoeStreamKinds.NeedsYou,
            JsonSerializer.Serialize(payload, NoeStreamingJsonContext.Default.NeedsYouPayload), DateTimeOffset.UnixEpoch);
        string frame = WebUtility.HtmlDecode(await CaptureFrameAsync(host.Services, writer, entry, new NoeSseFrameContext(cid, viewer)));

        Assert.Contains("id=\"tab-ny-unclaimed\" type=\"button\" class=\"noe-tab is-active\"", frame, StringComparison.Ordinal);
        Assert.Contains($"/frag/needs-you?filter=resolved&cid={cid}'", frame, StringComparison.Ordinal);
    }

    [Fact]
    public async Task L3_TokenDelta_MismatchedThreadMetadataFallsBackToCursorSignal_AndNullMetadataStillRenders()
    {
        await using var host = await AppTestHost.StartAsync();
        NoeTabRouteRegistry tabs = host.Services.GetRequiredService<NoeTabRouteRegistry>();
        NoeSseFrameWriter writer = host.Services.GetRequiredService<NoeSseFrameWriter>();
        var viewer = new NoeSseViewer(SeededIds.Workspace, SeededIds.UserMario, TopicSet.All);
        string cid = NoeConnectionIds.New();
        Assert.True(NoeAppRoute.TryParse("/p/noe", null, out NoeAppRoute route));
        Assert.True(tabs.Record(SeededIds.UserMario, cid, route, null, new ThreadId("thr-a")));

        var mismatched = new StreamEntry(
            401,
            NoeTopics.Workspace(SeededIds.Workspace),
            SeededIds.Workspace,
            NoeStreamKinds.TokenDelta,
            JsonSerializer.Serialize(new TokenDeltaPayload("thr-b", null, "leak"), NoeStreamingJsonContext.Default.TokenDeltaPayload),
            DateTimeOffset.UnixEpoch,
            ThreadId: new ThreadId("thr-a"));
        string mismatchedFrame = await CaptureFrameAsync(host.Services, writer, mismatched, new NoeSseFrameContext(cid, viewer));
        Assert.DoesNotContain("thr-b", mismatchedFrame, StringComparison.Ordinal);
        Assert.DoesNotContain("leak", mismatchedFrame, StringComparison.Ordinal);
        Assert.Contains("datastar-patch-signals", mismatchedFrame, StringComparison.Ordinal);

        // Untracked tab with null StreamEntry.ThreadId still renders normally (no null dereference).
        string untrackedCid = NoeConnectionIds.New();
        var nullMeta = new StreamEntry(
            402,
            NoeTopics.Workspace(SeededIds.Workspace),
            SeededIds.Workspace,
            NoeStreamKinds.TokenDelta,
            JsonSerializer.Serialize(new TokenDeltaPayload("thr-a", null, "hello"), NoeStreamingJsonContext.Default.TokenDeltaPayload),
            DateTimeOffset.UnixEpoch,
            ThreadId: null);
        string nullMetaFrame = await CaptureFrameAsync(host.Services, writer, nullMeta, new NoeSseFrameContext(untrackedCid, viewer));
        Assert.Contains("hello", nullMetaFrame, StringComparison.Ordinal);
    }

    // ---- M10: DismissNeedsYou is part of the mutator seam ---------------------------------------------------------

    [Fact]
    public async Task M10_Dismiss_GoesThroughTheMutatorInterface_UnderTheRequestGate()
    {
        var reader = new SeededNoeProjectionReader();
        SidebarProjection sidebar = await reader.GetSidebarAsync(SeededIds.Workspace, CancellationToken.None);
        NeedsYouSummary current = sidebar.NeedsYou.Single(n => n.RequestId == SeededIds.NeedsYouOpenDecision);

        var mutator = Substitute.For<ISeededDemoMutator>();
        mutator.DismissNeedsYou(default, default, out _, out _).ReturnsForAnyArgs(call =>
        {
            call[2] = current with { State = NeedsYouState.Dismissed, Revision = current.Revision + 1 };
            call[3] = null;
            return true;
        });

        await using var host = await AppTestHost.StartAsync(s => s.AddSingleton(mutator));
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        using HttpResponseMessage response = await host.PostJsonAsync($"/cmd/needs-you/{current.RequestId.Value}/dismiss", "{}");
        Assert.Equal(HttpStatusCode.Accepted, response.StatusCode);
        Assert.Contains("\"state\":\"dismissed\"", await response.Content.ReadAsStringAsync(), StringComparison.Ordinal);

        var dismiss = Assert.Single(mutator.ReceivedCalls(), c => c.GetMethodInfo().Name == nameof(ISeededDemoMutator.DismissNeedsYou));
        Assert.Equal(current.RequestId, dismiss.GetArguments()[0]);
        Assert.Equal(SeededIds.UserMario, dismiss.GetArguments()[1]);
        Assert.DoesNotContain(mutator.ReceivedCalls(), c => c.GetMethodInfo().Name == nameof(ISeededDemoMutator.TryAnswerNeedsYou));
    }

    [Fact]
    public async Task M10_SecondDismiss_IsAConflict()
    {
        await using var host = await AppTestHost.StartAsync();
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        string path = $"/cmd/needs-you/{SeededIds.NeedsYouOpenDecision.Value}/dismiss";
        using (HttpResponseMessage first = await host.PostJsonAsync(path, "{}"))
            Assert.Equal(HttpStatusCode.Accepted, first.StatusCode);
        using HttpResponseMessage second = await host.PostJsonAsync(path, "{}");
        Assert.Equal(HttpStatusCode.Conflict, second.StatusCode);
        Assert.Contains("already_resolved", await second.Content.ReadAsStringAsync(), StringComparison.Ordinal);
    }

    // ---- UICSS-H1: analytics exports -------------------------------------------------------------------------------

    [Fact]
    public async Task UicssH1_AnalyticsExports_AreServedAsAttachments()
    {
        await using var host = await AppTestHost.StartAsync();

        using HttpResponseMessage csv = await host.Client.GetAsync("/api/analytics/export.csv");
        Assert.Equal(HttpStatusCode.OK, csv.StatusCode);
        Assert.Equal("text/csv", csv.Content.Headers.ContentType?.MediaType);
        Assert.Equal("attachment", csv.Content.Headers.ContentDisposition?.DispositionType);
        Assert.Contains("noe-analytics.csv", csv.Content.Headers.ContentDisposition?.FileName, StringComparison.Ordinal);
        Assert.Equal("nosniff", Assert.Single(csv.Headers.GetValues("X-Content-Type-Options")));
        Assert.Contains("no-store", csv.Headers.CacheControl?.ToString(), StringComparison.Ordinal);
        string csvBody = await csv.Content.ReadAsStringAsync();
        Assert.StartsWith("section,metric,value\r\nsummary,window_start,", csvBody, StringComparison.Ordinal);
        Assert.Contains("\r\nsummary,total_runs,", csvBody, StringComparison.Ordinal);

        using HttpResponseMessage jsonl = await host.Client.GetAsync("/api/analytics/export.jsonl");
        Assert.Equal(HttpStatusCode.OK, jsonl.StatusCode);
        Assert.Equal(NoeAppEndpoints.NdjsonContentType, jsonl.Content.Headers.ContentType?.MediaType);
        Assert.Contains("noe-analytics.jsonl", jsonl.Content.Headers.ContentDisposition?.FileName, StringComparison.Ordinal);
        string[] lines = (await jsonl.Content.ReadAsStringAsync()).Split('\n', StringSplitOptions.RemoveEmptyEntries);
        using (JsonDocument summary = JsonDocument.Parse(lines[0]))
            Assert.Equal("summary", summary.RootElement.GetProperty("type").GetString());
        foreach (string line in lines.Skip(1))
        {
            using JsonDocument point = JsonDocument.Parse(line);
            Assert.Equal("cost", point.RootElement.GetProperty("type").GetString());
        }

        await using var remote = await AppTestHost.StartAsync(prepare: c => c.Connection.RemoteIpAddress = IPAddress.Parse("192.0.2.1"));
        Assert.Equal(HttpStatusCode.Unauthorized, (await remote.Client.GetAsync("/api/analytics/export.csv")).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await remote.Client.GetAsync("/api/analytics/export.jsonl")).StatusCode);
    }

    [Fact]
    public void UicssH1_CsvCells_NeutralizeFormulas_AndQuoteSeparators()
    {
        Assert.Equal("plain", NoeAppEndpoints.CsvCell("plain"));
        Assert.Equal("'=HYPERLINK(1)", NoeAppEndpoints.CsvCell("=HYPERLINK(1)"));
        Assert.Equal("'@SUM(A1)", NoeAppEndpoints.CsvCell("@SUM(A1)"));
        Assert.Equal("\"'-1,2\"", NoeAppEndpoints.CsvCell("-1,2"));
        Assert.Equal("\"say \"\"hi\"\"\"", NoeAppEndpoints.CsvCell("say \"hi\""));
        Assert.Equal(string.Empty, NoeAppEndpoints.CsvCell(null));

        var analytics = new AnalyticsPageProjection(DateTimeOffset.UnixEpoch, DateTimeOffset.UnixEpoch.AddDays(14), 3, 2, 1, 10, 20, 1.5m, 4.25,
            [new AnalyticsSeriesPoint("+cmd|' /C calc'!A0", 1.5m)], Revision: 1);
        string csv = Encoding.UTF8.GetString(NoeAppEndpoints.AnalyticsCsv(analytics));
        Assert.Contains("\r\ncost_usd,'+cmd|' /C calc'!A0,1.5\r\n", csv, StringComparison.Ordinal);
    }

    // ---- UICSS-H2/H3: settle and snapshot rebuild commands ---------------------------------------------------------

    [Fact]
    public async Task UicssH2H3_SettleAndRebuild_AreSimulatedInTheDemo()
    {
        await using var host = await AppTestHost.StartAsync();
        Assert.Equal(HttpStatusCode.Forbidden, (await host.PostJsonAsync("/cmd/threads/thr-noe-bot/settle", "{}")).StatusCode);
        Assert.Equal(0, host.Events.HeadSeq);

        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        using (HttpResponseMessage settle = await host.PostJsonAsync("/cmd/threads/thr-noe-bot/settle", "{}"))
        {
            Assert.Equal(HttpStatusCode.Accepted, settle.StatusCode);
            Assert.Contains("simulated", await settle.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        }

        Assert.Contains("thread.settle", host.Events.Snapshot()[^1].PayloadJson, StringComparison.Ordinal);
        Assert.Equal(HttpStatusCode.NotFound, (await host.PostJsonAsync("/cmd/threads/thr-unknown/settle", "{}")).StatusCode);

        using (HttpResponseMessage rebuild = await host.PostJsonAsync("/cmd/snapshots/sandbox-default/rebuild", "{}"))
            Assert.Equal(HttpStatusCode.Accepted, rebuild.StatusCode);
        Assert.Contains("snapshot.rebuild", host.Events.Snapshot()[^1].PayloadJson, StringComparison.Ordinal);
        foreach (string bad in new[] { "Upper", "-leading", "has%20space", new string('a', 65) })
            Assert.Equal(HttpStatusCode.BadRequest, (await host.PostJsonAsync($"/cmd/snapshots/{bad}/rebuild", "{}")).StatusCode);
    }

    [Fact]
    public async Task UicssH2H3_SettleAndRebuild_AreUnavailableWithoutABackend()
    {
        await using var host = await AppTestHost.StartAsync(
            s => s.AddSingleton(StreamingAndPagesEndpointTests.MembershipAuthority()), SignIn, demo: false);
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await host.PostJsonAsync("/cmd/threads/thr-noe-bot/settle", "{}")).StatusCode);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await host.PostJsonAsync("/cmd/snapshots/sandbox-default/rebuild", "{}")).StatusCode);
        Assert.Equal(0, host.Events.HeadSeq);
    }

    // ---- UICSS-H4, UICSS-M3, #3: crew/subagent threads and the side-pane thread tab ------------------------------

    [Fact]
    public async Task UicssH4_CrewAndSubagentThreads_OpenInThePane()
    {
        await using var host = await AppTestHost.StartAsync();
        string[] threads = ["thr-crew-pm", "thr-crew-coding", "thr-crew-qa", "thr-crew-review", "agt-01", "agt-02", "agt-03", "agt-04"];
        foreach (string thread in threads)
        {
            using HttpResponseMessage pane = await host.Client.GetAsync($"/frag/p/noe/pane/thread?threadId={thread}");
            Assert.True(pane.StatusCode == HttpStatusCode.OK, $"{thread}: {(int)pane.StatusCode}");
        }

        using HttpResponseMessage diff = await host.Client.GetAsync("/frag/diff/pow-noe-142-r3-review");
        Assert.Equal(HttpStatusCode.OK, diff.StatusCode);
    }

    [Fact]
    public async Task PaneThreadTab_PrefixesMessageIds_AndLoadsEarlierIntoThePane()
    {
        await using var host = await AppTestHost.StartAsync();

        string pane = WebUtility.HtmlDecode(await host.Client.GetStringAsync("/frag/p/noe/pane/thread?threadId=thr-noe-bot"));
        Assert.Contains("id=\"pane-msg-", pane, StringComparison.Ordinal);
        Assert.DoesNotContain("id=\"msg-", pane, StringComparison.Ordinal);
        // The pane's "load earlier" action (target=pane) is covered by SidePanePagesTests' PaneThreadTab render.

        string earlier = await host.Client.GetStringAsync("/frag/threads/thr-noe-bot/history?before=104&target=pane");
        Assert.Contains("data: selector #pane [role=\"feed\"]", earlier, StringComparison.Ordinal);
        Assert.Contains("id=\"pane-msg-", earlier, StringComparison.Ordinal);

        string main = await host.Client.GetStringAsync("/frag/threads/thr-noe-bot/history?before=104");
        Assert.DoesNotContain("pane-msg-", main, StringComparison.Ordinal);
    }

    // ---- #4: vault deletes carry scope + scopeId -----------------------------------------------------------------

    [Fact]
    public async Task VaultTab_DeleteCarriesTheScopeAndQualifiedScopeId()
    {
        var rows = new[]
        {
            new SecretRowView("sec-openai", "OPENAI_KEY", SecretScope.Provider, "openai", "vk-1", 1, 1, false, "1d ago", "router"),
            new SecretRowView("sec-mcp", "MCP_KEY", SecretScope.Mcp, "mcp github/x", "vk-1", 1, 1, false, "1d ago", "mcp"),
            new SecretRowView("sec-global", "GLOBAL_KEY", SecretScope.Global, null, "vk-1", 1, 1, true, "1d ago", "anchor"),
        };
        string html = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<VaultTab>(new Dictionary<string, object?>
        {
            ["Secrets"] = rows,
            ["ViewerRole"] = WorkspaceRole.Owner,
            ["IsOwner"] = true,
        }));

        Assert.Contains("@post('/cmd/secrets/sec-openai/delete?scope=provider&scopeId=openai')", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/secrets/sec-mcp/delete?scope=mcp&scopeId=mcp%20github%2Fx')", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/secrets/sec-global/delete?scope=global')", html, StringComparison.Ordinal);
    }

    // ---- #5: PTY refuses a principal bound to another workspace --------------------------------------------------

    [Fact]
    public async Task Pty_HostPrincipalBoundToAnotherWorkspace_IsRefusedUnlessInstanceAdmin()
    {
        object principalKey = typeof(NoeHostGuards)
            .GetField("PrincipalKey", BindingFlags.Static | BindingFlags.NonPublic)!
            .GetValue(null)!;
        var bound = new WorkspaceId("ws-a");
        var user = new UserId("user-a");

        DefaultHttpContext Context(string? claimedWorkspace, bool instanceAdmin)
        {
            var context = new DefaultHttpContext();
            Claim[] claims = claimedWorkspace is null ? [] : [new Claim("noe:workspace", claimedWorkspace)];
            context.User = new ClaimsPrincipal(new ClaimsIdentity(claims, "NoeSession"));
            context.Items[principalKey] = new Principal(
                PrincipalKind.User, UserId: user, WorkspaceRole: WorkspaceRole.Owner, WorkspaceId: bound, IsInstanceAdmin: instanceAdmin);
            return context;
        }

        var authorizer = new DefaultPtyAccessAuthorizer(new PtyTicketOptions(), identitySessions: null);
        Task<PtyAccessDecision> Authorize(DefaultHttpContext context) =>
            authorizer.AuthorizeAsync(new PtyAccessRequest(context, "sb-1", "pty-1", RequestedReadOnly: false)).AsTask();

        // An Owner of ws-a claiming ws-b: the ws-a role never authorizes ws-b.
        PtyAccessDecision cross = await Authorize(Context("ws-b", instanceAdmin: false));
        Assert.False(cross.Allowed);
        Assert.Equal(StatusCodes.Status403Forbidden, cross.FailureStatusCode);

        PtyAccessDecision same = await Authorize(Context("ws-a", instanceAdmin: false));
        Assert.True(same.Allowed);
        Assert.False(same.ReadOnly);
        Assert.Equal(bound, same.WorkspaceId);

        // No claim: the bound workspace (not "local").
        PtyAccessDecision unclaimed = await Authorize(Context(null, instanceAdmin: false));
        Assert.True(unclaimed.Allowed);
        Assert.Equal(bound, unclaimed.WorkspaceId);

        // An instance admin may cross, but its ws-a role is not carried over — even when mirrored in role claims.
        DefaultHttpContext adminCtx = Context("ws-b", instanceAdmin: true);
        ((ClaimsIdentity)adminCtx.User.Identity!).AddClaim(new Claim("noe:role", "Owner"));
        PtyAccessDecision admin = await Authorize(adminCtx);
        Assert.True(admin.Allowed);
        Assert.True(admin.ReadOnly);
        Assert.Equal(new WorkspaceId("ws-b"), admin.WorkspaceId);
    }

    // ---- helpers -------------------------------------------------------------------------------------------------

    private static void SignIn(HttpContext context)
    {
        context.User = new ClaimsPrincipal(new ClaimsIdentity(
        [
            new Claim(ClaimTypes.NameIdentifier, SeededIds.UserMario.Value),
            new Claim(ClaimTypes.Role, nameof(WorkspaceRole.Owner)),
            new Claim("noe:workspace", SeededIds.Workspace.Value),
        ], "test"));
    }

    private static string Attr(string html, string elementId, string attribute)
    {
        Match element = Regex.Match(html, $"<[a-z]+ id=\"{Regex.Escape(elementId)}\"[^>]*>", RegexOptions.CultureInvariant);
        Assert.True(element.Success, $"#{elementId} not found");
        Match value = Regex.Match(element.Value, $"\\s{Regex.Escape(attribute)}=\"([^\"]*)\"", RegexOptions.CultureInvariant);
        Assert.True(value.Success, $"{attribute} not found on #{elementId}: {element.Value}");
        return WebUtility.HtmlDecode(value.Groups[1].Value);
    }

    private static async Task<string> CaptureFrameAsync(IServiceProvider services, NoeSseFrameWriter writer, StreamEntry entry, NoeSseFrameContext context)
    {
        var pipe = new Pipe();
        IDatastarStreamFactory factory = services.GetRequiredService<IDatastarStreamFactory>();
        await using (IDatastarFrameStream stream = factory.Create(pipe.Writer))
        {
            await writer.WriteAsync(entry, stream, context, CancellationToken.None);
            await stream.FlushAsync(CancellationToken.None);
        }

        await pipe.Writer.CompleteAsync();
        ReadResult read = await pipe.Reader.ReadAsync();
        string text = Encoding.UTF8.GetString(read.Buffer);
        pipe.Reader.AdvanceTo(read.Buffer.End);
        return text;
    }

    private static StreamEntry Entry(long seq) =>
        new(seq, new TopicKey(Ws), new WorkspaceId("local"), "status", "{}", DateTimeOffset.UnixEpoch);

    private sealed class FixedPosition(long head) : INoeStreamPosition
    {
        public long HeadSeq => head;
    }

    /// <summary>
    /// Mimics SqliteEventStream's floor semantics: a cursor below <c>floor</c> is behind and gets one empty reset batch
    /// with <c>NextSeq = floor</c>; then the subscription waits for a live commit.
    /// </summary>
    private sealed class SqliteLikeEventStream(long floor) : IEventStream
    {
        private readonly TaskCompletionSource<long> _live = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public ConcurrentQueue<long> AfterSeqs { get; } = new();

        public long RetentionFloor => floor;

        public void ReleaseLive(long seq) => _live.TrySetResult(seq);

        public void Append(IStreamWriteUnit unit, StreamAppend append) => throw new NotSupportedException();

        public ValueTask<long> AppendAsync(StreamAppend append, CancellationToken ct) => throw new NotSupportedException();

        public async IAsyncEnumerable<StreamBatch> SubscribeAsync(
            StreamSubscription subscription, long afterSeq, [EnumeratorCancellation] CancellationToken ct)
        {
            AfterSeqs.Enqueue(afterSeq);
            if (afterSeq < floor)
                yield return new StreamBatch([], NextSeq: floor, BehindRetentionFloor: true, RetentionFloor: floor);

            long live = await _live.Task.WaitAsync(ct).ConfigureAwait(false);
            yield return new StreamBatch([Entry(live)], NextSeq: live, BehindRetentionFloor: false, RetentionFloor: floor);
        }
    }

    /// <summary>A non-positional stream whose retained backlog is only handed out once released, then one live entry.</summary>
    private sealed class DelayedBacklogEventStream(long floor, long[] backlog) : IEventStream
    {
        private readonly TaskCompletionSource _backlog = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly TaskCompletionSource<long> _live = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public long RetentionFloor => floor;

        public void ReleaseBacklog() => _backlog.TrySetResult();

        public void ReleaseLive(long seq) => _live.TrySetResult(seq);

        public void Append(IStreamWriteUnit unit, StreamAppend append) => throw new NotSupportedException();

        public ValueTask<long> AppendAsync(StreamAppend append, CancellationToken ct) => throw new NotSupportedException();

        public async IAsyncEnumerable<StreamBatch> SubscribeAsync(
            StreamSubscription subscription, long afterSeq, [EnumeratorCancellation] CancellationToken ct)
        {
            await _backlog.Task.WaitAsync(ct).ConfigureAwait(false);
            StreamEntry[] retained = [.. backlog.Where(seq => seq > afterSeq).Select(Entry)];
            if (retained.Length > 0)
                yield return new StreamBatch(retained, NextSeq: retained[^1].Seq + 1, BehindRetentionFloor: false, RetentionFloor: floor);

            long live = await _live.Task.WaitAsync(ct).ConfigureAwait(false);
            yield return new StreamBatch([Entry(live)], NextSeq: live + 1, BehindRetentionFloor: false, RetentionFloor: floor);
        }
    }

    private sealed class FlushGate
    {
        private int _fail;

        public bool Fail
        {
            get => Volatile.Read(ref _fail) == 1;
            set => Volatile.Write(ref _fail, value ? 1 : 0);
        }
    }

    private sealed class GatedStreamFactory(IDatastarStreamFactory inner, FlushGate gate) : IDatastarStreamFactory
    {
        public IDatastarFrameStream Create(PipeWriter output, long initialEventId = 0) =>
            new GatedStream(inner.Create(output, initialEventId), gate);
    }

    /// <summary>Delegates to the real emitter; once the gate is set every flush fails like a blocked socket.</summary>
    private sealed class GatedStream(IDatastarFrameStream inner, FlushGate gate) : IDatastarFrameStream
    {
        public bool AutoFlush
        {
            get => inner.AutoFlush;
            set => inner.AutoFlush = value;
        }

        public long LastEventId => inner.LastEventId;

        public ValueTask WriteRawFrameAsync(ReadOnlyMemory<byte> preRenderedFrame, long? eventId, CancellationToken ct) =>
            inner.WriteRawFrameAsync(preRenderedFrame, eventId, ct);

        public ValueTask PatchElementsAsync(PatchElements patch, long? eventId, CancellationToken ct) =>
            inner.PatchElementsAsync(patch, eventId, ct);

        public ValueTask PatchElementsAsync<TComponent>(string? selector, PatchMode mode, ParameterView parameters, long? eventId, CancellationToken ct)
            where TComponent : IComponent =>
            inner.PatchElementsAsync<TComponent>(selector, mode, parameters, eventId, ct);

        public ValueTask PatchSignalsAsync(ReadOnlyMemory<byte> signalsJson, bool onlyIfMissing, long? eventId, CancellationToken ct) =>
            inner.PatchSignalsAsync(signalsJson, onlyIfMissing, eventId, ct);

        public ValueTask CommentAsync(string text, CancellationToken ct) => inner.CommentAsync(text, ct);

        public ValueTask FlushAsync(CancellationToken ct) =>
            gate.Fail ? ValueTask.FromException(new SseFlushTimeoutException(TimeSpan.FromMilliseconds(1))) : inner.FlushAsync(ct);

        public ValueTask DisposeAsync() => inner.DisposeAsync();
    }
}
