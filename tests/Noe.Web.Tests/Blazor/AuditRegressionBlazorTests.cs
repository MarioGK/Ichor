using System.Collections.Concurrent;
using System.Text.Json;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Web;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.JSInterop;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor;
using Noe.Web.Blazor.Adapters;
using Noe.Web.Blazor.Components;
using Noe.Web.Blazor.State;
using Noe.Web.Projections;
using Noe.Web.Projections.Live;
using Noe.Web.Realtime;
using Noe.Web.Streaming;
using NSubstitute;

namespace Noe.Web.Tests.Blazor;

/// <summary>
/// Regression tests for Track B audit findings (H2, H3, H6 client/Monaco, M1, M2, M4).
/// </summary>
public sealed class AuditRegressionBlazorTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 19, 14, 0, 0, TimeSpan.Zero);
    private static readonly WorkspaceId Ws = new("ws-audit");
    private static readonly ProjectId Project = new("prj-audit");
    private static readonly ThreadId BotThread = new("thr-audit-bot");
    private static readonly ViewerContext Owner = new(new("usr-owner"), "Ada Owner", "ada", Ws, WorkspaceRole.Owner);
    private static readonly ViewerContext ViewerOnly = new(new("usr-viewer"), "Linus Viewer", "linus", Ws, WorkspaceRole.Viewer);

    private sealed class FixedViewer(ViewerContext? viewer) : INoeBlazorViewerAccessor
    {
        public ValueTask<ViewerContext?> GetViewerAsync(CancellationToken ct = default) => ValueTask.FromResult(viewer);
    }

    // ------------------------------------------------------------------ H2: Soul capture BEFORE dispatch + auto mission triage

    [Fact]
    public async Task H2_SendMessage_CapturesBotSoulBeforeDispatchAndRunsAutomaticMissionTriage_InLiveSqliteFlow()
    {
        using var dir = new TempDir("noe-audit-h2-");
        var dbPath = Path.Combine(dir.Path, "live.db");

        var events = new ConcurrentQueue<string>();
        var botTurnDispatched = new TaskCompletionSource<LiveChatTurnRequest>(TaskCreationOptions.RunContinuationsAsynchronously);
        List<BotSoulRule>? soulRulesAtDispatch = null;
        int workItemsAtDispatch = -1;

        var dispatcher = Substitute.For<INoeLiveChatDispatcher>();
        dispatcher.IsConfigured.Returns(true);

        var services = new ServiceCollection();
        services.AddLogging();
        services.AddNoeLiveProjections(dbPath);
        services.AddSingleton(dispatcher);
        services.AddSingleton<INoeBlazorViewerAccessor>(new FixedViewer(Owner));
        services.AddNoeBlazorUi().AddBlueprintTestServices();

        await using var provider = services.BuildServiceProvider();
        var store = provider.GetRequiredService<SqliteLiveWorkspaceStore>();
        SeedLiveWorkspace(dbPath);

        var intel = provider.GetRequiredService<BotIntelligenceService>();
        var workboard = provider.GetRequiredService<WorkboardOrchestrationService>();

        dispatcher.DispatchUserMessageAsync(Arg.Any<LiveChatTurnRequest>(), Arg.Any<CancellationToken>())
            .Returns(async call =>
            {
                var req = call.Arg<LiveChatTurnRequest>();
                if (req.ThreadId == BotThread.Value)
                {
                    events.Enqueue("dispatch:bot");
                    var soul = await intel.GetSoulAsync(Owner, Project);
                    soulRulesAtDispatch = [.. soul.Rules];
                    var wb = await workboard.GetWorkboardAsync(Owner, Project);
                    workItemsAtDispatch = wb?.Items.Count ?? 0;
                    botTurnDispatched.TrySetResult(req);
                }
                else
                {
                    events.Enqueue("dispatch:worker:" + req.ThreadId);
                }
                return new LiveChatDispatchResult(true);
            });

        await using var scope = provider.CreateAsyncScope();
        var state = scope.ServiceProvider.GetRequiredService<NoeAppState>();
        Assert.True(await state.FocusProjectAsync("audit"));

        const string prompt = """
            Always run dotnet test before opening a PR.
            Ship passkey login:
            1. Build WebAuthn challenge endpoint
            2. Add passkey login tests
            """;

        var result = await state.SendMessageAsync(prompt);

        Assert.True(result.Accepted);
        Assert.NotNull(result.Captures);
        Assert.True(result.Captures!.HasCaptures);
        var capturedRule = Assert.Single(result.Captures.CapturedRules);
        Assert.Equal("always", capturedRule.TriggerPhrase);

        var botTurn = await botTurnDispatched.Task.WaitAsync(TimeSpan.FromSeconds(5));

        // H2a: The captured Bot Soul rule MUST already exist in SQLite when the bot turn is dispatched.
        Assert.NotNull(soulRulesAtDispatch);
        Assert.Contains(soulRulesAtDispatch!, r => r.RuleId == capturedRule.RuleId);

        // H2b: Automatic triage and subsequent bot planning share one durable mission.
        Assert.Equal(2, workItemsAtDispatch);
        Assert.NotNull(state.Workboard);
        var planned = state.Workboard!.Items.OrderBy(item => item.StepOrder).ToArray();
        Assert.Equal(2, planned.Length);
        Assert.Equal([1, 2], planned.Select(item => item.StepOrder));
        Assert.All(planned, item => Assert.Equal("mission-chat-" + botTurn.MessageId, item.MissionId));
        Assert.Equal(2, state.Checklist.ActiveWorkers);
        Assert.All(planned, item => Assert.NotNull(item.WorkerThreadId));
        Assert.NotEqual(planned[0].WorkerThreadId, planned[1].WorkerThreadId);

        var retry = await workboard.EnsureChatMissionAsync(Owner, Project, BotThread,
            botTurn.MessageId, "Ship passkey login:\n1. Build WebAuthn challenge endpoint\n2. Add passkey login tests", default);
        Assert.Equal(planned.Select(item => item.WorkItemId), retry.Select(item => item.WorkItemId));
        Assert.Equal(2, events.Count(entry => entry.StartsWith("dispatch:worker:", StringComparison.Ordinal)));
        Assert.Contains(state.Stream, e => e.Kind == NoeStreamEntryKind.SoulCapture && e.Rule?.RuleId == capturedRule.RuleId);
        // No duplicate rule rows from double capture.
        Assert.Single((await intel.GetSoulAsync(Owner, Project)).Rules);
    }

    [Fact]
    public async Task H2_SendMessage_CallsSoulCaptureAndTriageStrictlyBeforeDispatch_AndSkipsAsideOrQueuedTurns()
    {
        var order = new List<string>();
        var reader = CreateProjectionReader();
        var intel = Substitute.For<INoeBotIntelligenceService>();
        var workboard = Substitute.For<INoeWorkboardService>();
        var dispatcher = Substitute.For<INoeLiveChatDispatcher>();
        dispatcher.IsConfigured.Returns(true);

        var rule = new BotSoulRule("rule-h2", Project, "never", "Never force-push main.", BotRuleSource.AutoCaptured, false, true, Now, Now);
        intel.GetSoulAsync(Owner, Project, Arg.Any<CancellationToken>())
            .Returns(new BotSoulSnapshot(Project, "", "", [rule], 1, Now));
        intel.ListRoutinesAsync(Owner, Project, Arg.Any<CancellationToken>()).Returns([]);
        intel.ListSkillsAsync(Owner, Project, Arg.Any<CancellationToken>()).Returns([]);
        intel.InspectAndCaptureFromMessageAsync(Owner, Project, Arg.Any<string>(), Arg.Any<CancellationToken>())
            .Returns(_ =>
            {
                order.Add("soul.capture");
                return new AutoCaptureResult([rule], [], []);
            });

        workboard.GetWorkboardAsync(Owner, Project, Arg.Any<CancellationToken>())
            .Returns(new WorkboardSnapshot(Project, "audit", BotThread, [], [], 1, null));
        workboard.TriageBrainDumpAsync(Owner, Project, Arg.Any<string>(), Arg.Any<CancellationToken>())
            .Returns(_ =>
            {
                order.Add("workboard.triage");
                return Array.Empty<WorkItemSummary>();
            });

        dispatcher.DispatchUserMessageAsync(Arg.Any<LiveChatTurnRequest>(), Arg.Any<CancellationToken>())
            .Returns(_ =>
            {
                order.Add("dispatch");
                return new LiveChatDispatchResult(true);
            });

        await using var services = new ServiceCollection()
            .AddLogging()
            .AddSingleton(reader)
            .AddSingleton(intel)
            .AddSingleton(workboard)
            .AddSingleton(dispatcher)
            .AddSingleton<INoeBlazorViewerAccessor>(new FixedViewer(Owner))
            .AddNoeBlazorUi().AddBlueprintTestServices()
            .BuildServiceProvider();

        var state = services.GetRequiredService<NoeAppState>();
        Assert.True(await state.FocusProjectAsync("audit"));

        var send = await state.SendMessageAsync("Never force-push main.\n- Fix auth bug\n- Add regression test");
        Assert.True(send.Accepted);
        Assert.Equal(["soul.capture", "workboard.triage", "dispatch"], order);

        // Aside and queued turns must not run soul capture or mission triage.
        order.Clear();
        Assert.True((await state.SendMessageAsync("Always log everything\n- Fix login", mode: "aside")).Accepted);
        // A dispatcher without a durable queue must never run held text as an ordinary turn.
        Assert.False((await state.SendMessageAsync("Always log everything\n- Fix login", mode: "queue")).Accepted);
        Assert.Equal(["dispatch"], order);
        await intel.Received(1).InspectAndCaptureFromMessageAsync(Owner, Project, Arg.Any<string>(), Arg.Any<CancellationToken>());
        await workboard.Received(1).TriageBrainDumpAsync(Owner, Project, Arg.Any<string>(), Arg.Any<CancellationToken>());
    }

    // ------------------------------------------------------------------ H3: ApproveWorkItemAsync against REAL SQLite + LiveNeedsYouResponderAdapter

    [Fact]
    public async Task H3_ApproveWorkItemAsync_EndToEndAgainstRealSqliteStoreWorkboardAndNeedsYouAdapter()
    {
        using var dir = new TempDir("noe-audit-h3-");
        var dbPath = Path.Combine(dir.Path, "live.db");

        var dispatcher = Substitute.For<INoeLiveChatDispatcher>();
        dispatcher.IsConfigured.Returns(true);
        dispatcher.DispatchUserMessageAsync(Arg.Any<LiveChatTurnRequest>(), Arg.Any<CancellationToken>())
            .Returns(new LiveChatDispatchResult(true));

        var services = new ServiceCollection();
        services.AddLogging();
        services.AddNoeLiveProjections(dbPath);
        services.AddSingleton(dispatcher);
        services.AddSingleton<INoeNeedsYouResponder>(sp => new LiveNeedsYouResponderAdapter(
            sp.GetRequiredService<SqliteLiveWorkspaceStore>(),
            sp.GetRequiredService<LiveWorkspaceMutator>(),
            sp.GetRequiredService<INoeWorkboardService>(),
            sp.GetService<INoeRealtimeBroker>()));
        services.AddSingleton<INoeBlazorViewerAccessor>(new FixedViewer(Owner));
        services.AddNoeBlazorUi().AddBlueprintTestServices();

        await using var provider = services.BuildServiceProvider();
        _ = provider.GetRequiredService<SqliteLiveWorkspaceStore>();
        SeedLiveWorkspace(dbPath);

        var workboard = provider.GetRequiredService<WorkboardOrchestrationService>();
        var gated = await workboard.CreateWorkItemAsync(
            Owner,
            Project,
            new CreateWorkItemRequest("Deploy release", "Deploy the build to production", RequiresApproval: true));
        Assert.Equal(WorkItemStatus.NeedsYou, gated.Status);
        Assert.True(gated.RequiresApproval);
        Assert.Null(gated.WorkerThreadId);

        await using var scope = provider.CreateAsyncScope();
        var state = scope.ServiceProvider.GetRequiredService<NoeAppState>();
        Assert.True(await state.FocusProjectAsync("audit"));
        Assert.Equal(1, state.Checklist.NeedsYouCount);

        var ok = await state.ApproveWorkItemAsync(gated.WorkItemId);

        Assert.True(ok);

        // Backing app_needs_you row + audit trail recorded properly for LiveWorkboardStore.Approved.
        var reqId = "req-" + gated.WorkItemId;
        Assert.Equal("Answered", Scalar(dbPath, $"SELECT status FROM app_needs_you WHERE id='{reqId}'"));
        Assert.Equal("Approved.", Scalar(dbPath, $"SELECT resolution FROM app_needs_you WHERE id='{reqId}'"));
        Assert.Equal("needs_you.approve", Scalar(dbPath, $"""
            SELECT action FROM app_audit_log WHERE workspace_id='{Ws.Value}' AND target='{reqId}' ORDER BY id DESC LIMIT 1
            """));

        // Work item unblocked, transitioned to Running, worker thread spawned, and NoeAppState refreshed.
        var liveSnapshot = await workboard.GetWorkboardAsync(Owner, Project);
        var unblocked = Assert.Single(liveSnapshot!.Items, i => i.WorkItemId == gated.WorkItemId);
        Assert.Equal(WorkItemStatus.Running, unblocked.Status);
        Assert.NotNull(unblocked.WorkerThreadId);

        var stateItem = Assert.Single(state.Workboard!.Items, i => i.WorkItemId == gated.WorkItemId);
        Assert.Equal(WorkItemStatus.Running, stateItem.Status);
        Assert.Equal(unblocked.WorkerThreadId, stateItem.WorkerThreadId);
        Assert.Equal(0, state.Checklist.NeedsYouCount);
        Assert.Equal(1, state.Checklist.ActiveWorkers);
    }

    [Fact]
    public async Task H3_UpdateWorkItemStatus_CatchesLiveCommandException_ReloadsAndShowsErrorToastWithoutCrashing()
    {
        using var dir = new TempDir("noe-audit-h3-err-");
        var dbPath = Path.Combine(dir.Path, "live.db");

        var services = new ServiceCollection();
        services.AddLogging();
        services.AddNoeLiveProjections(dbPath);
        services.AddSingleton<INoeBlazorViewerAccessor>(new FixedViewer(ViewerOnly));
        services.AddNoeBlazorUi().AddBlueprintTestServices();

        await using var provider = services.BuildServiceProvider();
        _ = provider.GetRequiredService<SqliteLiveWorkspaceStore>();
        SeedLiveWorkspace(dbPath);

        var workboard = provider.GetRequiredService<WorkboardOrchestrationService>();
        var gated = await workboard.CreateWorkItemAsync(
            Owner,
            Project,
            new CreateWorkItemRequest("Drop legacy table", "Delete old analytics table", RequiresApproval: true));
        Assert.Equal(WorkItemStatus.NeedsYou, gated.Status);

        await using var scope = provider.CreateAsyncScope();
        var state = scope.ServiceProvider.GetRequiredService<NoeAppState>();
        Assert.True(await state.FocusProjectAsync("audit"));

        // Viewer role triggers LiveCommandException("forbidden", 403) — must NOT throw out of ApproveWorkItemAsync.
        var ok = await state.ApproveWorkItemAsync(gated.WorkItemId);

        Assert.False(ok);
        Assert.Contains(state.Toasts, t => t.Kind == "error");
        Assert.Equal(WorkItemStatus.NeedsYou, Assert.Single(state.Workboard!.Items).Status);
    }

    // ------------------------------------------------------------------ H6: Chunked Monaco save above 32 KiB

    [Fact]
    public async Task H6_NoeMonacoEditor_Saves128KiBDocumentInBoundedChunks_NeverExceeding20KiBPerInteropCall()
    {
        const int targetBytes = 128 * 1024;
        var largeDocument = string.Concat(Enumerable.Range(0, targetBytes / 32)
            .Select(i => $"// line {i:D5}: 0123456789abcdef\n"));
        Assert.True(largeDocument.Length >= targetBytes);

        var component = new NoeMonacoEditor();
        var activator = Substitute.For<IComponentActivator>();
        // Child components (Bb buttons, selects, icons) activate normally; only the editor under test is pinned.
        activator.CreateInstance(Arg.Any<Type>()).Returns(call => (IComponent)Activator.CreateInstance(call.Arg<Type>())!);
        activator.CreateInstance(typeof(NoeMonacoEditor)).Returns(component);

        var js = Substitute.For<IJSRuntime>();
        var module = Substitute.For<IJSObjectReference>();
        var readSessions = new Dictionary<string, string>(StringComparer.Ordinal);
        var maxPayloadChars = 0;
        var chunkCalls = 0;
        var endedToken = string.Empty;
        int? markedVersion = null;

#pragma warning disable BL0016 // NSubstitute mock setup for unit testing chunked JS interop
        js.InvokeAsync<IJSObjectReference>("import", Arg.Is<object?[]>(args =>
            args.Length == 1 && Equals(args[0], "/js/noe-monaco.js"))).Returns(module);

        module.InvokeAsync<string>("createEditor", Arg.Any<object?[]>()).Returns("noe-ed-1");

        module.InvokeAsync<NoeMonacoEditor.MonacoValueReadInfo>("beginValueRead", Arg.Any<object?[]>())
            .Returns(_ =>
            {
                const string token = "noe-read-1";
                readSessions[token] = largeDocument;
                return new NoeMonacoEditor.MonacoValueReadInfo(token, largeDocument.Length, NoeMonacoEditor.MaxChunkChars, VersionId: 42);
            });

        module.InvokeAsync<string>("readValueChunk", Arg.Any<object?[]>())
            .Returns(call =>
            {
                var args = call.Arg<object?[]>();
                var token = (string)args[1]!;
                var offset = Convert.ToInt32(args[2]);
                var length = Convert.ToInt32(args[3]);
                Assert.True(length <= NoeMonacoEditor.MaxChunkChars, $"Requested chunk length {length} exceeded 20,000 chars.");
                chunkCalls++;
                var text = readSessions[token];
                var slice = text.Substring(offset, Math.Min(length, text.Length - offset));
                maxPayloadChars = Math.Max(maxPayloadChars, slice.Length);
                return slice;
            });

        module.InvokeAsync<Microsoft.JSInterop.Infrastructure.IJSVoidResult>("endValueRead", Arg.Any<object?[]>())
            .Returns(call =>
            {
                var args = call.Arg<object?[]>();
                endedToken = (string)args[1]!;
                readSessions.Remove(endedToken);
                return default(Microsoft.JSInterop.Infrastructure.IJSVoidResult)!;
            });

        module.InvokeAsync<bool>("markSavedVersion", Arg.Any<object?[]>())
            .Returns(call =>
            {
                var args = call.Arg<object?[]>();
                markedVersion = Convert.ToInt32(args[1]);
                return true;
            });
#pragma warning restore BL0016

        string? savedPayload = null;
        await using var services = new ServiceCollection()
            .AddLogging()
            .AddSingleton(activator)
            .AddSingleton(js)
            .AddBlueprintTestServices() // the toolbar's icon buttons carry BbTooltips (portal service); the mocked IJSRuntime stays
            .AddSingleton<NoeAppState>()
            .BuildServiceProvider();

        await using var renderer = new HtmlRenderer(services, services.GetRequiredService<ILoggerFactory>());
        await renderer.Dispatcher.InvokeAsync(async () =>
        {
            await renderer.RenderComponentAsync<NoeMonacoEditor>(ParameterView.FromDictionary(new Dictionary<string, object?>
            {
                [nameof(NoeMonacoEditor.Value)] = "initial",
                [nameof(NoeMonacoEditor.Language)] = "csharp",
                [nameof(NoeMonacoEditor.Path)] = "src/BigFile.cs",
                [nameof(NoeMonacoEditor.OnSave)] = (Func<string, Task<bool>>)(content =>
                {
                    savedPayload = content;
                    return Task.FromResult(true);
                })
            }));

            // Trigger interactive editor creation.
            await ((IHandleAfterRender)component).OnAfterRenderAsync();
            // Simulate Ctrl+S from Monaco JS (zero-payload callback).
            await component.NotifySaveRequested();
        });

        Assert.Equal(largeDocument, savedPayload);
        Assert.True(chunkCalls >= 7, $"Expected at least 7 chunks for 128 KiB document, saw {chunkCalls}.");
        Assert.True(maxPayloadChars <= 20 * 1024, $"Max chunk payload was {maxPayloadChars} chars, exceeding 20 KiB.");
        Assert.Equal("noe-read-1", endedToken);
        Assert.Empty(readSessions);
        Assert.Equal(42, markedVersion);

        // Verify no interop call ever passed >20 KiB as an argument (e.g., never called markSaved with full text or getValue).
        foreach (var received in module.ReceivedCalls())
        {
            var identifier = received.GetArguments()[0]?.ToString();
            Assert.NotEqual("getValue", identifier);
            Assert.NotEqual("markSaved", identifier);
            if (received.GetArguments().Length > 1 && received.GetArguments()[1] is object?[] callArgs)
            {
                foreach (var arg in callArgs)
                {
                    if (arg is string s)
                        Assert.True(s.Length <= 20 * 1024, $"Call '{identifier}' passed a {s.Length}-char string argument.");
                }
            }
        }
    }

    // ------------------------------------------------------------------ M1: block.final & turn.completed / turn.failed

    [Fact]
    public async Task M1_ApplyRealtimeEvent_FinalizesStreamingBlockOnBlockFinal_AndCompletesOrFailsTurns()
    {
        var reader = CreateProjectionReader();
        await using var services = new ServiceCollection()
            .AddLogging()
            .AddSingleton(reader)
            .AddSingleton<INoeBlazorViewerAccessor>(new FixedViewer(Owner))
            .AddNoeBlazorUi().AddBlueprintTestServices()
            .BuildServiceProvider();

        var state = services.GetRequiredService<NoeAppState>();
        Assert.True(await state.FocusProjectAsync("audit"));

        NoeRealtimeEvent Evt(long seq, string name, string json) =>
            new(seq, name, Ws, Project, BotThread, json, Now.AddSeconds(seq));

        // 1) Stream deltas then finalize via block.final
        state.ApplyRealtimeEvent(Evt(1, NoeStreamKinds.TokenDelta, """{"threadId":"thr-audit-bot","blockId":"blk-stream-1","text":"Partial "}"""));
        state.ApplyRealtimeEvent(Evt(2, NoeStreamKinds.TokenDelta, """{"threadId":"thr-audit-bot","blockId":"blk-stream-1","text":"draft"}"""));
        var mid = Assert.Single(state.Stream, e => e.EntryId == "blk-stream-1");
        Assert.True(mid.IsStreaming);
        Assert.Equal("Partial draft", mid.ContentMarkdown);

        state.ApplyRealtimeEvent(Evt(3, NoeStreamKinds.BlockFinal, """{"threadId":"thr-audit-bot","blockId":"blk-stream-1","markdown":"Final authoritative markdown."}"""));
        var finalized = Assert.Single(state.Stream, e => e.EntryId == "blk-stream-1");
        Assert.False(finalized.IsStreaming);
        Assert.Equal("Final authoritative markdown.", finalized.ContentMarkdown);

        // 2) Unfinalized streaming block is cleared on turn.completed
        state.ApplyRealtimeEvent(Evt(4, NoeStreamKinds.TokenDelta, """{"threadId":"thr-audit-bot","blockId":"blk-stream-2","text":"Working..."}"""));
        Assert.True(Assert.Single(state.Stream, e => e.EntryId == "blk-stream-2").IsStreaming);
        state.ApplyRealtimeEvent(Evt(5, NoeStreamKinds.TurnCompleted, """{"threadId":"thr-audit-bot","blockId":null,"error":null}"""));
        Assert.False(Assert.Single(state.Stream, e => e.EntryId == "blk-stream-2").IsStreaming);

        // 3) Streaming block is cleared and error toast surfaced on turn.failed
        state.ApplyRealtimeEvent(Evt(6, NoeStreamKinds.TokenDelta, """{"threadId":"thr-audit-bot","blockId":"blk-stream-3","text":"Oops"}"""));
        Assert.True(Assert.Single(state.Stream, e => e.EntryId == "blk-stream-3").IsStreaming);
        state.ApplyRealtimeEvent(Evt(7, NoeStreamKinds.TurnFailed, """{"threadId":"thr-audit-bot","blockId":null,"error":"Provider timeout"}"""));
        Assert.False(Assert.Single(state.Stream, e => e.EntryId == "blk-stream-3").IsStreaming);
        Assert.Contains(state.Toasts, t => t.Kind == "error" && t.Body == "Provider timeout");
    }

    // ------------------------------------------------------------------ M2: stream.resync triggers authoritative reload (coalesced)

    [Fact]
    public async Task M2_ApplyRealtimeEvent_StreamResync_TriggersCoalescedAuthoritativeReload()
    {
        var reader = Substitute.For<INoeProjectionReader>();
        var workboard = Substitute.For<INoeWorkboardService>();

        var projectSummary = new ProjectBotSummary(Project, "audit", "Audit", "#3d9cff", BotThread, ThreadStatus.Idle, 0, 0, 0, false, 1, Now);
        var initialSidebar = new SidebarProjection([projectSummary], [], 0, 0, 0, 0, 1);
        var updatedSidebar = new SidebarProjection([projectSummary],
            [new NeedsYouSummary(new("req-new"), Project, "audit", BotThread, NeedsYouKind.Decision, NeedsYouState.Open, "Pick DB", "Postgres or SQLite?", false, null, Now, Revision: 1)],
            0, 0, 0, 0, 2);

        var initialChat = new ChatPageProjection(Project, "audit", BotThread, "Audit Bot", ThreadKind.Bot, ThreadStatus.Idle,
            ThreadVisibility.Active, new OwnerEpoch(1),
            [new MessageBlockProjection("blk-1", 1, "bot", "Audit Bot", "Initial state", null, false, false, true, Now, 1)],
            [], [], null, null, 1, 1, false);
        var authoritativeChat = new ChatPageProjection(Project, "audit", BotThread, "Audit Bot", ThreadKind.Bot, ThreadStatus.Idle,
            ThreadVisibility.Active, new OwnerEpoch(1),
            [
                new MessageBlockProjection("blk-1", 1, "bot", "Audit Bot", "Initial state", null, false, false, true, Now, 1),
                new MessageBlockProjection("blk-2", 2, "bot", "Audit Bot", "Recovered after resync", null, false, false, true, Now.AddSeconds(10), 2)
            ],
            [], [], null, null, 2, 2, false);

        int sidebarCalls = 0;
        int chatCalls = 0;
        var resyncGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        reader.GetSidebarAsync(Ws, Arg.Any<CancellationToken>())
            .Returns(_ =>
            {
                var n = Interlocked.Increment(ref sidebarCalls);
                if (n == 1)
                    return ValueTask.FromResult(initialSidebar);
                if (n == 2)
                    return new ValueTask<SidebarProjection>(WaitAndReturnAsync(resyncGate.Task, updatedSidebar));
                return ValueTask.FromResult(updatedSidebar);
            });

        reader.GetChatPageAsync(Project, BotThread, Arg.Any<long?>(), Arg.Any<int>(), Arg.Any<CancellationToken>())
            .Returns(_ =>
            {
                var n = Interlocked.Increment(ref chatCalls);
                return ValueTask.FromResult<ChatPageProjection?>(n == 1 ? initialChat : authoritativeChat);
            });

        workboard.GetWorkboardAsync(Owner, Project, Arg.Any<CancellationToken>())
            .Returns(new WorkboardSnapshot(Project, "audit", BotThread, [], [], 2, null));

        await using var services = new ServiceCollection()
            .AddLogging()
            .AddSingleton(reader)
            .AddSingleton(workboard)
            .AddSingleton<INoeBlazorViewerAccessor>(new FixedViewer(Owner))
            .AddNoeBlazorUi().AddBlueprintTestServices()
            .BuildServiceProvider();

        var state = services.GetRequiredService<NoeAppState>();
        Assert.True(await state.FocusProjectAsync("audit"));
        Assert.Single(state.Stream);
        Assert.Equal(0, state.NeedsYouCount);

        var reloaded = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        state.Changed += _ =>
        {
            if (state.Stream.Any(e => e.EntryId == "blk-2" && e.ContentMarkdown == "Recovered after resync") && state.NeedsYouCount == 1)
                reloaded.TrySetResult();
        };

        // Fire 5 concurrent stream.resync events while the first resync reload is gated; they must coalesce.
        for (int i = 0; i < 5; i++)
        {
            state.ApplyRealtimeEvent(new NoeRealtimeEvent(
                10 + i,
                NoeRealtimeBroker.ResyncEventName,
                Ws,
                null,
                null,
                """{"reason":"slow_consumer","resumeSequence":10,"headSequence":25}""",
                Now.AddSeconds(20 + i)));
        }

        resyncGate.TrySetResult();
        await reloaded.Task.WaitAsync(TimeSpan.FromSeconds(5));

        Assert.Contains(state.Stream, e => e.EntryId == "blk-2" && e.ContentMarkdown == "Recovered after resync");
        Assert.Equal(1, state.NeedsYouCount);
        // 1 initial + at most 2 coalesced resync reloads (the active one + at most 1 trailing pass), never 1 + 5 = 6.
        Assert.InRange(Volatile.Read(ref sidebarCalls), 2, 3);
        Assert.InRange(Volatile.Read(ref chatCalls), 2, 3);
    }

    // ------------------------------------------------------------------ M4: Reconstruct AudioUrl & VoiceTier on reload

    [Fact]
    public async Task M4_LoadStreamAsync_PreservesAudioUrlAndVoiceTierForAudioOnlyAndTextAudioMessages()
    {
        var reader = Substitute.For<INoeProjectionReader>();
        var projectSummary = new ProjectBotSummary(Project, "audit", "Audit", "#3d9cff", BotThread, ThreadStatus.Idle, 0, 0, 0, false, 1, Now);
        reader.GetSidebarAsync(Ws, Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(new SidebarProjection([projectSummary], [], 0, 0, 0, 0, 1)));

        var blocks = new[]
        {
            new MessageBlockProjection(
                BlockId: "blk-audio-only",
                Seq: 1,
                AuthorRole: "user",
                AuthorLabel: "Ada Owner",
                ContentMarkdown: "",
                RenderedHtml: null,
                IsStreaming: false,
                IsAside: false,
                IsImmutable: true,
                CreatedAt: Now,
                Revision: 1,
                AudioUrl: "/api/voice/snippets/vs-audio-only/audio",
                VoiceTier: "Model Audio"),
            new MessageBlockProjection(
                BlockId: "blk-text-audio",
                Seq: 2,
                AuthorRole: "user",
                AuthorLabel: "Ada Owner",
                ContentMarkdown: "Ship the migration after tests pass.",
                RenderedHtml: null,
                IsStreaming: false,
                IsAside: false,
                IsImmutable: true,
                CreatedAt: Now.AddSeconds(5),
                Revision: 2,
                AudioUrl: "/api/voice/snippets/vs-text-audio/audio",
                VoiceTier: "HomeLab Proxy")
        };

        reader.GetChatPageAsync(Project, BotThread, Arg.Any<long?>(), Arg.Any<int>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult<ChatPageProjection?>(new ChatPageProjection(Project, "audit", BotThread, "Audit Bot", ThreadKind.Bot, ThreadStatus.Idle,
                ThreadVisibility.Active, new OwnerEpoch(1), blocks, [], [], null, null, 2, 2, false)));

        await using var services = new ServiceCollection()
            .AddLogging()
            .AddSingleton(reader)
            .AddSingleton<INoeBlazorViewerAccessor>(new FixedViewer(Owner))
            .AddNoeBlazorUi().AddBlueprintTestServices()
            .BuildServiceProvider();

        var state = services.GetRequiredService<NoeAppState>();
        Assert.True(await state.FocusProjectAsync("audit"));

        var audioOnly = Assert.Single(state.Stream, e => e.EntryId == "blk-audio-only");
        Assert.Equal("", audioOnly.ContentMarkdown);
        Assert.Equal("/api/voice/snippets/vs-audio-only/audio", audioOnly.AudioUrl);
        Assert.Equal("Model Audio", audioOnly.VoiceTier);

        var textAudio = Assert.Single(state.Stream, e => e.EntryId == "blk-text-audio");
        Assert.Equal("Ship the migration after tests pass.", textAudio.ContentMarkdown);
        Assert.Equal("/api/voice/snippets/vs-text-audio/audio", textAudio.AudioUrl);
        Assert.Equal("HomeLab Proxy", textAudio.VoiceTier);
    }

    // ------------------------------------------------------------------ helpers

    private static async Task<T> WaitAndReturnAsync<T>(Task gate, T value)
    {
        await gate.ConfigureAwait(false);
        return value;
    }

    private static INoeProjectionReader CreateProjectionReader()
    {
        var reader = Substitute.For<INoeProjectionReader>();
        var projectSummary = new ProjectBotSummary(Project, "audit", "Audit", "#3d9cff", BotThread, ThreadStatus.Idle, 0, 0, 0, false, 1, Now);
        reader.GetSidebarAsync(Ws, Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(new SidebarProjection([projectSummary], [], 0, 0, 0, 0, 1)));
        reader.GetChatPageAsync(Project, BotThread, Arg.Any<long?>(), Arg.Any<int>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult<ChatPageProjection?>(new ChatPageProjection(Project, "audit", BotThread, "Audit Bot", ThreadKind.Bot, ThreadStatus.Idle,
                ThreadVisibility.Active, new OwnerEpoch(1), [], [], [], null, null, 0, 1, false)));
        return reader;
    }

    private static void SeedLiveWorkspace(string dbPath)
    {
        using var db = new SqliteConnection($"Data Source={dbPath};Pooling=False");
        db.Open();
        using var cmd = db.CreateCommand();
        cmd.CommandText = $"""
            INSERT INTO app_projects(workspace_id,project_id,slug,name,repo_path,accent,status,created_at_ms,updated_at_ms)
            VALUES('{Ws.Value}','{Project.Value}','audit','Audit','/tmp/audit','#3d9cff','active',1,1);
            INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms)
            VALUES('{BotThread.Value}','{Ws.Value}','{Project.Value}','{BotThread.Value}','Audit Bot','Bot','Idle',1,1);
            """;
        cmd.ExecuteNonQuery();
    }

    private static object? Scalar(string dbPath, string sql)
    {
        using var db = new SqliteConnection($"Data Source={dbPath};Pooling=False");
        db.Open();
        using var cmd = db.CreateCommand();
        cmd.CommandText = sql;
        return cmd.ExecuteScalar();
    }

    private sealed class TempDir : IDisposable
    {
        private readonly DirectoryInfo _dir;
        public string Path => _dir.FullName;

        public TempDir(string prefix) => _dir = Directory.CreateTempSubdirectory(prefix);

        public void Dispose()
        {
            try { _dir.Delete(true); } catch { }
        }
    }
}
