using System.Collections.Concurrent;
using System.Net;
using System.Text.Json;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Web;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Ui;
using Noe.Contracts.Policy;
using Noe.Contracts.Queues;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Secrets.Crypto;
using Noe.Secrets.Service;
using Noe.Web.Blazor;
using Noe.Web.Blazor.Components;
using Noe.Web.Blazor.State;
using Noe.Web.Projections.Live;
using Noe.Web.Realtime;
using Noe.Web.Streaming;
using NSubstitute;

namespace Noe.Web.Tests.Blazor;

/// <summary>
/// End-to-end integration tests wiring <see cref="NoeAppState"/> directly to the real
/// <see cref="NoeRealtimeBroker"/>, <see cref="WorkboardOrchestrationService"/>,
/// <see cref="BotIntelligenceService"/>, and <see cref="TeamSubscriptionService"/> over an isolated SQLite store.
/// </summary>
public sealed class NoeAppStateRealtimeTests
{
    private static readonly TimeSpan DefaultWait = TimeSpan.FromSeconds(5);

    // ------------------------------------------------------------------ 1. Live token.delta streaming

    [Fact]
    public async Task TokenDelta_PushedThroughBroker_StreamsIntoActiveMessageBlockAndNotifiesChanges()
    {
        await using var h = await RealtimeHarness.CreateAsync();
        await using var scope = h.CreateCircuitScope();
        var state = scope.State;

        await InitializeAndFocusAsync(state, "alpha");
        Assert.Equal(1, h.Broker.ActiveSubscriptionCount);

        var changes = new ConcurrentQueue<NoeStateChange>();
        state.Changed += changes.Enqueue;

        // First burst via PublishLocalAsync with "text" payload (exercises broker coalescing + delivery).
        await h.Broker.PublishLocalAsync(new NoeRealtimeEvent(
            0,
            NoeStreamKinds.TokenDelta,
            h.TeamA,
            h.ProjectAlpha,
            h.ThreadAlphaBot,
            """{"threadId":"thr-alpha-bot","blockId":"blk-live-1","text":"Hello, "}""",
            DateTimeOffset.UtcNow));
        await h.Broker.PublishLocalAsync(new NoeRealtimeEvent(
            0,
            NoeStreamKinds.TokenDelta,
            h.TeamA,
            h.ProjectAlpha,
            h.ThreadAlphaBot,
            """{"threadId":"thr-alpha-bot","blockId":"blk-live-1","text":"world! "}""",
            DateTimeOffset.UtcNow));

        await WaitUntilAsync(state, () =>
            state.Stream.Any(e => e.EntryId == "blk-live-1" && e.ContentMarkdown == "Hello, world! "));

        var mid = Assert.Single(state.Stream, e => e.EntryId == "blk-live-1");
        Assert.True(mid.IsStreaming);
        Assert.Equal(NoeStreamEntryKind.Message, mid.Kind);

        // Second delta through the committed event stream pump ("delta" payload variant) + completion.
        await h.AppendStreamAsync(
            h.TeamA,
            NoeStreamKinds.TokenDelta,
            """{"threadId":"thr-alpha-bot","blockId":"blk-live-1","delta":"Ready to ship."}""",
            h.ThreadAlphaBot,
            h.ProjectAlpha);

        await WaitUntilAsync(state, () =>
            state.Stream.Any(e => e.EntryId == "blk-live-1" && e.ContentMarkdown == "Hello, world! Ready to ship."));

        var streaming = Assert.Single(state.Stream, e => e.EntryId == "blk-live-1");
        Assert.True(streaming.IsStreaming);

        await h.Broker.PublishLocalAsync(new NoeRealtimeEvent(
            0,
            "message.completed",
            h.TeamA,
            h.ProjectAlpha,
            h.ThreadAlphaBot,
            """{"blockId":"blk-live-1","contentMarkdown":"Hello, world! Ready to ship."}""",
            DateTimeOffset.UtcNow));

        await WaitUntilAsync(state, () =>
            state.Stream.Any(e => e.EntryId == "blk-live-1" && !e.IsStreaming));

        var final = Assert.Single(state.Stream, e => e.EntryId == "blk-live-1");
        Assert.False(final.IsStreaming);
        Assert.Equal("Hello, world! Ready to ship.", final.ContentMarkdown);
        Assert.Contains(changes, c => c.Area == NoeStateArea.Stream && c.Detail == "blk-live-1");
    }

    [Fact]
    public async Task ToolSteps_BecomeOneActivityLineInsteadOfConversationRows()
    {
        await using var h = await RealtimeHarness.CreateAsync();
        await using var scope = h.CreateCircuitScope();
        var state = scope.State;
        await InitializeAndFocusAsync(state, "alpha");
        Task Publish(string payload) => h.Broker.PublishLocalAsync(new NoeRealtimeEvent(0, NoeStreamKinds.MessageCreated,
            h.TeamA, h.ProjectAlpha, h.ThreadAlphaBot, payload, DateTimeOffset.UtcNow)).AsTask();

        await Publish("""{"blockId":"t-1","authorRole":"tool","authorLabel":"search","contentMarkdown":"Started"}""");
        await WaitUntilAsync(state, () => state.BotActivity == "Using search");
        await Publish("""{"blockId":"s-1","authorRole":"system","authorLabel":"Noe","contentMarkdown":"Worker Docs failed."}""");
        await WaitUntilAsync(state, () => state.Stream.Any(e => e.EntryId == "s-1"));

        Assert.Null(state.BotActivity);
        Assert.DoesNotContain(state.Stream, e => e.EntryId == "t-1");
    }

    [Fact]
    public async Task TokenDelta_ForOtherThreadOrWorkspace_DoesNotLeakIntoFocusedState()
    {
        await using var h = await RealtimeHarness.CreateAsync();
        await using var scope = h.CreateCircuitScope();
        var state = scope.State;

        await InitializeAndFocusAsync(state, "alpha");

        // Publish thread-scoped deltas for another thread in the same workspace and for another team.
        var otherThread = new ThreadId("thr-alpha-worker-99");
        await h.Broker.PublishLocalAsync(new NoeRealtimeEvent(
            0,
            NoeStreamKinds.TokenDelta,
            h.TeamA,
            h.ProjectAlpha,
            otherThread,
            """{"threadId":"thr-alpha-worker-99","blockId":"blk-other-thread","text":"should not arrive"}""",
            DateTimeOffset.UtcNow));
        await h.Broker.PublishLocalAsync(new NoeRealtimeEvent(
            0,
            NoeStreamKinds.TokenDelta,
            h.TeamB,
            h.ProjectBeta,
            h.ThreadBetaBot,
            """{"threadId":"thr-beta-bot","blockId":"blk-other-team","text":"cross-team leak"}""",
            DateTimeOffset.UtcNow));

        // Sentinel on the focused thread proves delivery has flushed past the earlier publishes.
        await h.Broker.PublishLocalAsync(new NoeRealtimeEvent(
            0,
            NoeStreamKinds.TokenDelta,
            h.TeamA,
            h.ProjectAlpha,
            h.ThreadAlphaBot,
            """{"threadId":"thr-alpha-bot","blockId":"blk-sentinel","text":"focused only"}""",
            DateTimeOffset.UtcNow));

        await WaitUntilAsync(state, () =>
            state.Stream.Any(e => e.EntryId == "blk-sentinel" && e.ContentMarkdown == "focused only"));

        Assert.DoesNotContain(state.Stream, e => e.EntryId == "blk-other-thread");
        Assert.DoesNotContain(state.Stream, e => e.EntryId == "blk-other-team");
    }

    // ------------------------------------------------------------------ 2. Live work_item.heartbeat & work_item.updated

    [Fact]
    public async Task WorkItemHeartbeatAndUpdated_ThroughBroker_UpdateChecklistProgressAndActiveWorkerHeartbeat()
    {
        await using var h = await RealtimeHarness.CreateAsync();

        var seeded = await h.Workboard.TriageBrainDumpAsync(
            h.ViewerA,
            h.ProjectAlpha,
            "Ship passkey login:\n1. Build WebAuthn API\n2. Add passkey UI");
        Assert.Equal(2, seeded.Count);
        var step1 = seeded[0];
        var step2 = seeded[1];
        Assert.Equal(WorkItemStatus.Running, step1.Status);
        Assert.Equal(WorkItemStatus.Running, step2.Status);

        await using var scope = h.CreateCircuitScope();
        var state = scope.State;
        await InitializeAndFocusAsync(state, "alpha");

        Assert.Equal(2, state.Checklist.TotalCount);
        Assert.Equal(0, state.Checklist.DoneCount);
        Assert.Equal(0, state.Checklist.ProgressPercent);
        Assert.Equal(2, state.Checklist.ActiveWorkers);
        Assert.Equal("0/2 done · 2 workers active", state.Checklist.Summary);

        var changes = new ConcurrentQueue<NoeStateChange>();
        state.Changed += changes.Enqueue;

        // 1) Push a live work_item.heartbeat event directly through NoeRealtimeBroker.
        var heartbeatAt = new DateTimeOffset(2026, 12, 19, 12, 30, 0, TimeSpan.Zero);
        var heartbeatPayload = JsonSerializer.Serialize(new
        {
            workItemId = step1.WorkItemId,
            liveStatusLine = "dotnet test · 142/180 passing"
        });
        await h.Broker.PublishLocalAsync(new NoeRealtimeEvent(
            0,
            "work_item.heartbeat",
            h.TeamA,
            h.ProjectAlpha,
            step1.WorkerThreadId,
            heartbeatPayload,
            heartbeatAt));

        await WaitUntilAsync(state, () =>
            state.Checklist.Missions.SelectMany(static m => m.Steps)
                .Any(s => s.WorkItemId == step1.WorkItemId && s.LiveStatusLine == "dotnet test · 142/180 passing"));

        var updatedStep1 = state.Checklist.Missions.Single().Steps.Single(s => s.WorkItemId == step1.WorkItemId);
        Assert.Equal("dotnet test · 142/180 passing", updatedStep1.LiveStatusLine);
        Assert.Equal(heartbeatAt, updatedStep1.LastHeartbeatAt);
        Assert.Equal(0, state.Checklist.ProgressPercent);
        Assert.Contains(changes, c => c.Area == NoeStateArea.Workboard);

        // Render MissionChecklistDrawer to verify the live 1-line heartbeat and progress bar markup.
        var beforeDoneHtml = await RenderAsync<MissionChecklistDrawer>(scope.Services, new Dictionary<string, object?>
        {
            ["Snapshot"] = state.Workboard,
            ["Expanded"] = true,
            ["Clock"] = heartbeatAt
        });
        Assert.Contains("dotnet test · 142/180 passing", WebUtility.HtmlDecode(beforeDoneHtml), StringComparison.Ordinal);
        Assert.Contains("aria-valuenow=\"0\"", beforeDoneHtml, StringComparison.Ordinal);

        // 2) Push a live work_item.updated event marking step 1 Done.
        var donePayload = JsonSerializer.Serialize(new
        {
            workItemId = step1.WorkItemId,
            status = "done",
            revision = step1.Revision + 1,
            liveStatusLine = "All 180 tests green"
        });
        await h.Broker.PublishLocalAsync(new NoeRealtimeEvent(
            0,
            "work_item.updated",
            h.TeamA,
            h.ProjectAlpha,
            step1.WorkerThreadId,
            donePayload,
            heartbeatAt.AddSeconds(15)));

        await WaitUntilAsync(state, () => state.Checklist.DoneCount == 1);

        Assert.Equal(50, state.Checklist.ProgressPercent);
        Assert.Equal(1, state.Checklist.ActiveWorkers);
        Assert.Equal("1/2 done · 1 worker active", state.Checklist.Summary);
        Assert.Equal(50, state.Checklist.Missions.Single().ProgressPercent);
        Assert.Contains(state.Stream, e => e.Kind == NoeStreamEntryKind.WorkerPulse && e.WorkItem?.WorkItemId == step1.WorkItemId);

        var afterDoneHtml = await RenderAsync<MissionChecklistDrawer>(scope.Services, new Dictionary<string, object?>
        {
            ["Snapshot"] = state.Workboard,
            ["Expanded"] = true,
            ["Clock"] = heartbeatAt.AddSeconds(15)
        });
        Assert.Contains("aria-valuenow=\"50\"", afterDoneHtml, StringComparison.Ordinal);
        Assert.Contains("1/2 done · 1 worker active", WebUtility.HtmlDecode(afterDoneHtml), StringComparison.Ordinal);
    }

    [Fact]
    public async Task WorkboardOrchestrationService_LiveMutationsFlowThroughBrokerIntoNoeAppState()
    {
        await using var h = await RealtimeHarness.CreateAsync();
        await using var scope = h.CreateCircuitScope();
        var state = scope.State;

        await InitializeAndFocusAsync(state, "alpha");
        Assert.Equal(0, state.Checklist.TotalCount);

        // Real WorkboardOrchestrationService creates a 3-step mission and publishes work_item.updated via NoeRealtimeBroker.
        var items = await h.Workboard.TriageBrainDumpAsync(
            h.ViewerA,
            h.ProjectAlpha,
            "Sprint v2:\n1. Run integration tests\n2. Build container image\n3. Deploy to production");
        Assert.Equal(3, items.Count);

        await WaitUntilAsync(state, () => state.Checklist.TotalCount == 3);
        Assert.Equal(0, state.Checklist.DoneCount);
        Assert.Equal(3, state.Checklist.ActiveWorkers);
        Assert.Equal(0, state.Checklist.NeedsYouCount);
        Assert.Equal("0/3 done · 3 workers active", state.Checklist.Summary);

        // Real WorkboardOrchestrationService.UpdateHeartbeatAsync publishes through broker into NoeAppState.
        var first = items[0];
        await h.Workboard.UpdateHeartbeatAsync(h.ViewerA, first.WorkItemId, "Running xUnit suite (95/120)");

        await WaitUntilAsync(state, () =>
            state.Checklist.Missions.Single().Steps.Any(s =>
                s.WorkItemId == first.WorkItemId && s.LiveStatusLine == "Running xUnit suite (95/120)"));

        // Real WorkboardOrchestrationService.UpdateWorkItemAsync transitions step 1 to Done and advances checklist progress.
        await h.Workboard.UpdateWorkItemAsync(
            h.ViewerA,
            first.WorkItemId,
            new UpdateWorkItemRequest(Status: WorkItemStatus.Done, ProofSummary: "120/120 passing"));

        await WaitUntilAsync(state, () => state.Checklist.DoneCount == 1);

        Assert.Equal(33, state.Checklist.ProgressPercent);
        Assert.Equal(2, state.Checklist.ActiveWorkers);
        Assert.Equal(0, state.Checklist.NeedsYouCount);
        Assert.Equal("1/3 done · 2 workers active", state.Checklist.Summary);
        Assert.Contains(state.Stream, e => e.Kind == NoeStreamEntryKind.WorkerPulse && e.WorkItem?.WorkItemId == first.WorkItemId);
    }

    // ------------------------------------------------------------------ 3. Live bot.soul.captured inline undoable pill

    [Fact]
    public async Task BotSoulCaptured_ThroughBroker_SurfacesInlineUndoablePillAndUndoDeletesViaBotIntelligenceService()
    {
        await using var h = await RealtimeHarness.CreateAsync();

        // Persist a real rule in BotIntelligenceService so UndoCaptureAsync exercises real SQLite deletion.
        var captured = await h.BotIntelligence.InspectAndCaptureFromMessageAsync(
            h.ViewerA,
            h.ProjectAlpha,
            "Always run dotnet test before opening a PR.");
        var persistedRule = Assert.Single(captured.CapturedRules);

        await using var scope = h.CreateCircuitScope();
        var state = scope.State;
        await InitializeAndFocusAsync(state, "alpha");

        var changes = new ConcurrentQueue<NoeStateChange>();
        state.Changed += changes.Enqueue;

        var payload = JsonSerializer.Serialize(new
        {
            ruleId = persistedRule.RuleId,
            triggerPhrase = persistedRule.TriggerPhrase,
            ruleText = persistedRule.RuleText
        });
        await h.Broker.PublishLocalAsync(new NoeRealtimeEvent(
            0,
            "bot.soul.captured",
            h.TeamA,
            h.ProjectAlpha,
            h.ThreadAlphaBot,
            payload,
            DateTimeOffset.UtcNow));

        var expectedEntryId = "cap-" + persistedRule.RuleId;
        await WaitUntilAsync(state, () => state.Stream.Any(e => e.EntryId == expectedEntryId));

        // Duplicate delivery of the same ruleId must not create a second pill.
        await h.Broker.PublishLocalAsync(new NoeRealtimeEvent(
            0,
            "bot.soul.captured",
            h.TeamA,
            h.ProjectAlpha,
            h.ThreadAlphaBot,
            payload,
            DateTimeOffset.UtcNow));

        // Multi-rule array payload ("rules": [...]) must also surface cleanly.
        var secondRule = await h.BotIntelligence.AddRuleAsync(
            h.ViewerA,
            h.ProjectAlpha,
            new CreateBotRuleRequest("never", "Never commit secrets to git.", BotRuleSource.AutoCaptured));
        var batchPayload = JsonSerializer.Serialize(new
        {
            rules = new[]
            {
                new
                {
                    ruleId = secondRule.RuleId,
                    triggerPhrase = secondRule.TriggerPhrase,
                    ruleText = secondRule.RuleText
                }
            }
        });
        await h.Broker.PublishLocalAsync(new NoeRealtimeEvent(
            0,
            "bot.soul.captured",
            h.TeamA,
            h.ProjectAlpha,
            h.ThreadAlphaBot,
            batchPayload,
            DateTimeOffset.UtcNow));

        await WaitUntilAsync(state, () =>
            state.Stream.Any(e => e.EntryId == "cap-" + secondRule.RuleId)
            && state.Soul is not null
            && state.Soul.Rules.Any(r => r.RuleId == secondRule.RuleId));

        var pillEntry = Assert.Single(state.Stream, e => e.EntryId == expectedEntryId);
        Assert.Equal(NoeStreamEntryKind.SoulCapture, pillEntry.Kind);
        Assert.NotNull(pillEntry.Rule);
        Assert.Equal(persistedRule.RuleText, pillEntry.Rule.RuleText);
        Assert.Equal(persistedRule.TriggerPhrase, pillEntry.Rule.TriggerPhrase);
        Assert.Contains(changes, c => c.Area == NoeStateArea.Stream && c.Detail == expectedEntryId);
        Assert.Contains(changes, c => c.Area == NoeStateArea.Soul);

        // Render BotStream to verify the inline "Saved to Bot Soul" pill and its Undo affordance.
        var html = await RenderAsync<BotStream>(scope.Services, new Dictionary<string, object?>
        {
            ["AppState"] = state
        });
        var decoded = WebUtility.HtmlDecode(html);
        Assert.Contains("Saved to Bot Soul", decoded, StringComparison.Ordinal);
        Assert.Contains(persistedRule.RuleText, decoded, StringComparison.Ordinal);
        Assert.Contains("Undo", decoded, StringComparison.Ordinal);

        // Clicking Undo removes the pill from NoeAppState and deletes the rule from real BotIntelligenceService.
        await state.UndoCaptureAsync(persistedRule.RuleId);

        Assert.DoesNotContain(state.Stream, e => e.EntryId == expectedEntryId);
        Assert.DoesNotContain(state.Soul!.Rules, r => r.RuleId == persistedRule.RuleId);
        Assert.Contains(state.Toasts, t => t.Title == "Rule removed from Bot Soul");

        var reloadedFromStore = await h.BotIntelligence.GetSoulAsync(h.ViewerA, h.ProjectAlpha);
        Assert.DoesNotContain(reloadedFromStore.Rules, r => r.RuleId == persistedRule.RuleId);
        Assert.Contains(reloadedFromStore.Rules, r => r.RuleId == secondRule.RuleId);
    }

    [Fact]
    public async Task SendMessage_WithRealBotIntelligenceService_AutoCapturesRulePillAndSupportsUndo()
    {
        await using var h = await RealtimeHarness.CreateAsync();
        await using var scope = h.CreateCircuitScope();
        var state = scope.State;

        await InitializeAndFocusAsync(state, "alpha");

        var sendResult = await state.SendMessageAsync("Sempre rode os testes antes de abrir um PR.");
        Assert.True(sendResult.Accepted);
        Assert.NotNull(sendResult.Captures);
        Assert.True(sendResult.Captures.HasCaptures);

        var rule = Assert.Single(sendResult.Captures.CapturedRules);
        var pill = Assert.Single(state.Stream, e => e.Kind == NoeStreamEntryKind.SoulCapture && e.Rule?.RuleId == rule.RuleId);
        Assert.Equal("sempre", pill.Rule!.TriggerPhrase);
        Assert.Contains(state.Soul!.Rules, r => r.RuleId == rule.RuleId);

        await state.UndoCaptureAsync(rule.RuleId);

        Assert.DoesNotContain(state.Stream, e => e.EntryId == "cap-" + rule.RuleId);
        Assert.DoesNotContain((await h.BotIntelligence.GetSoulAsync(h.ViewerA, h.ProjectAlpha)).Rules, r => r.RuleId == rule.RuleId);
    }

    // ------------------------------------------------------------------ 4. Team switching & clean DisposeAsync

    [Fact]
    public async Task SwitchTeam_UpdatesActiveTeamReloadsModelCatalogAndRebindsRealtimeSubscription()
    {
        await using var h = await RealtimeHarness.CreateAsync();
        await using var scope = h.CreateCircuitScope();
        var state = scope.State;

        await InitializeAndFocusAsync(state, "alpha");

        // Initial state on Team A (Owner, OpenAI gpt-4o-audio catalog, project alpha).
        Assert.Equal(h.TeamA, state.Viewer!.WorkspaceId);
        Assert.Equal(WorkspaceRole.Owner, state.Viewer.Role);
        Assert.Equal(h.TeamA, state.CurrentTeam!.TeamId);
        Assert.Equal(2, state.Teams.Count);
        Assert.Equal(h.TeamA, state.Catalog!.TeamId);
        Assert.Equal("gpt-4o-audio", state.Catalog.DefaultModelId);
        Assert.Equal("gpt-4o-audio", state.ActiveModel!.ModelId);
        Assert.True(state.ActiveModel.SupportsAudioInput);
        Assert.Contains(state.Projects, p => p.Slug == "alpha");
        Assert.DoesNotContain(state.Projects, p => p.Slug == "beta");
        Assert.Equal(1, h.Broker.ActiveSubscriptionCount);
        Assert.Equal(1, h.Broker.ActiveWorkspaceCount);

        var changes = new ConcurrentQueue<NoeStateChange>();
        state.Changed += changes.Enqueue;

        // Switch to Team B (Collaborator, HomeLab qwen3-coder catalog, project beta).
        await state.SwitchTeamAsync(h.TeamB);
        await WaitForLiveAsync(state);

        Assert.Equal(h.TeamB, state.Viewer!.WorkspaceId);
        Assert.Equal(WorkspaceRole.Collaborator, state.Viewer.Role);
        Assert.Equal(h.TeamB, state.CurrentTeam!.TeamId);
        Assert.Equal(h.TeamB, Assert.Single(state.Teams, t => t.IsCurrent).TeamId);
        Assert.Equal(h.TeamB, state.Catalog!.TeamId);
        Assert.Equal("homelab", state.Catalog.DefaultProviderKey);
        Assert.Equal("qwen3-coder", state.Catalog.DefaultModelId);
        Assert.Equal("qwen3-coder", state.ActiveModel!.ModelId);
        Assert.DoesNotContain(state.Catalog.EnabledModels, m => m.ModelId == "gpt-4o-audio");
        Assert.Contains(state.Catalog.EnabledModels, m => m.ModelId == "qwen3-coder");
        Assert.Contains(state.Catalog.EnabledModels, m => m.ModelId == "llama-3.3-70b");

        // Previous project context is cleared and Team B's projects are loaded.
        Assert.Null(state.FocusedProject);
        Assert.Null(state.Workboard);
        Assert.Same(NoeChecklistView.Empty, state.Checklist);
        Assert.Empty(state.Stream);
        Assert.Contains(state.Projects, p => p.Slug == "beta");
        Assert.DoesNotContain(state.Projects, p => p.Slug == "alpha");
        Assert.Contains(changes, c => c.Area == NoeStateArea.Teams);

        // Old Team A subscription must have been disposed cleanly (no leaked subscription or workspace pump).
        Assert.Equal(1, h.Broker.ActiveSubscriptionCount);
        Assert.Equal(1, h.Broker.ActiveWorkspaceCount);

        // Focus Team B's project and verify events arrive only for Team B, never Team A.
        Assert.True(await state.FocusProjectAsync("beta"));

        await h.Broker.PublishLocalAsync(new NoeRealtimeEvent(
            0,
            NoeStreamKinds.TokenDelta,
            h.TeamA,
            h.ProjectAlpha,
            h.ThreadAlphaBot,
            """{"threadId":"thr-alpha-bot","blockId":"blk-stale-team-a","text":"stale team A"}""",
            DateTimeOffset.UtcNow));
        await h.Broker.PublishLocalAsync(new NoeRealtimeEvent(
            0,
            NoeStreamKinds.TokenDelta,
            h.TeamB,
            h.ProjectBeta,
            h.ThreadBetaBot,
            """{"threadId":"thr-beta-bot","blockId":"blk-team-b-live","text":"hello from Team B"}""",
            DateTimeOffset.UtcNow));

        await WaitUntilAsync(state, () =>
            state.Stream.Any(e => e.EntryId == "blk-team-b-live" && e.ContentMarkdown == "hello from Team B"));

        Assert.DoesNotContain(state.Stream, e => e.EntryId == "blk-stale-team-a");
    }

    [Fact]
    public async Task DisposeAsync_UnsubscribesCleanlyFromBrokerWithZeroLeakedSubscriptions()
    {
        await using var h = await RealtimeHarness.CreateAsync();

        var scope1 = h.CreateCircuitScope();
        var scope2 = h.CreateCircuitScope();
        var state1 = scope1.State;
        var state2 = scope2.State;

        await InitializeAndFocusAsync(state1, "alpha");
        await InitializeAndFocusAsync(state2, "alpha");

        Assert.Equal(2, h.Broker.ActiveSubscriptionCount);
        Assert.Equal(1, h.Broker.ActiveWorkspaceCount);

        // Move circuit 2 to Team B so both workspaces have active subscriptions.
        await state2.SwitchTeamAsync(h.TeamB);
        await WaitForLiveAsync(state2);

        Assert.Equal(2, h.Broker.ActiveSubscriptionCount);
        Assert.Equal(2, h.Broker.ActiveWorkspaceCount);

        int postDisposeNotifications = 0;
        state1.Changed += _ => Interlocked.Increment(ref postDisposeNotifications);

        // Dispose circuit 1 directly and verify zero leak on Team A.
        await state1.DisposeAsync();
        Assert.False(state1.IsLive);
        Assert.Equal(1, h.Broker.ActiveSubscriptionCount);
        Assert.Equal(1, h.Broker.ActiveWorkspaceCount);

        // Double disposal is idempotent.
        await state1.DisposeAsync();
        Assert.Equal(1, h.Broker.ActiveSubscriptionCount);

        // Dispose circuit 2 via scope teardown and verify broker reaches zero active subscriptions & workspaces.
        await scope2.DisposeAsync();
        await scope1.DisposeAsync();

        Assert.False(state2.IsLive);
        Assert.Equal(0, h.Broker.ActiveSubscriptionCount);
        Assert.Equal(0, h.Broker.ActiveWorkspaceCount);

        // Publishing events after disposal does not throw or notify disposed states.
        postDisposeNotifications = 0;
        await h.Broker.PublishLocalAsync(new NoeRealtimeEvent(
            0,
            NoeStreamKinds.TokenDelta,
            h.TeamA,
            h.ProjectAlpha,
            h.ThreadAlphaBot,
            """{"threadId":"thr-alpha-bot","blockId":"blk-after-dispose","text":"ignored"}""",
            DateTimeOffset.UtcNow));
        await h.Broker.PublishLocalAsync(new NoeRealtimeEvent(
            0,
            "work_item.heartbeat",
            h.TeamB,
            h.ProjectBeta,
            h.ThreadBetaBot,
            """{"workItemId":"wi-none","liveStatusLine":"ignored"}""",
            DateTimeOffset.UtcNow));

        Assert.Equal(0, Volatile.Read(ref postDisposeNotifications));
        Assert.Equal(0, h.Broker.ActiveSubscriptionCount);
    }

    // ------------------------------------------------------------------ test helpers

    private static async Task InitializeAndFocusAsync(NoeAppState state, string projectSlug)
    {
        await state.EnsureInitializedAsync();
        await WaitForLiveAsync(state);
        Assert.True(await state.FocusProjectAsync(projectSlug));
    }

    private static Task WaitForLiveAsync(NoeAppState state) =>
        WaitUntilAsync(state, () => state.IsLive);

    private static async Task WaitUntilAsync(NoeAppState state, Func<bool> predicate, TimeSpan? timeout = null)
    {
        if (predicate())
            return;

        var ready = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        void Handler(NoeStateChange _)
        {
            if (predicate())
                ready.TrySetResult();
        }

        state.Changed += Handler;
        try
        {
            if (predicate())
                return;

            await ready.Task.WaitAsync(timeout ?? DefaultWait);
        }
        finally
        {
            state.Changed -= Handler;
        }
    }

    private static async Task<string> RenderAsync<TComponent>(
        IServiceProvider services,
        IReadOnlyDictionary<string, object?>? parameters = null)
        where TComponent : IComponent
    {
        var loggerFactory = services.GetRequiredService<ILoggerFactory>();
        await using var renderer = new HtmlRenderer(services, loggerFactory);
        return await renderer.Dispatcher.InvokeAsync(async () =>
        {
            var view = parameters is null
                ? ParameterView.Empty
                : ParameterView.FromDictionary(new Dictionary<string, object?>(parameters));
            var root = await renderer.RenderComponentAsync<TComponent>(view);
            return root.ToHtmlString();
        });
    }

    private sealed class FixedViewerAccessor(ViewerContext viewer) : INoeBlazorViewerAccessor
    {
        public ValueTask<ViewerContext?> GetViewerAsync(CancellationToken ct = default) =>
            ValueTask.FromResult<ViewerContext?>(viewer);
    }

    private sealed class CircuitScope(AsyncServiceScope scope) : IAsyncDisposable
    {
        public IServiceProvider Services => scope.ServiceProvider;
        public NoeAppState State => scope.ServiceProvider.GetRequiredService<NoeAppState>();
        public ValueTask DisposeAsync() => scope.DisposeAsync();
    }

    private sealed class RealtimeHarness : IAsyncDisposable
    {
        private readonly DirectoryInfo _directory;
        private readonly ServiceProvider _provider;
        private readonly InMemoryNoeEventStream _stream;

        private RealtimeHarness(
            DirectoryInfo directory,
            ServiceProvider provider,
            InMemoryNoeEventStream stream,
            WorkspaceId teamA,
            WorkspaceId teamB,
            ViewerContext viewerA)
        {
            _directory = directory;
            _provider = provider;
            _stream = stream;
            TeamA = teamA;
            TeamB = teamB;
            ViewerA = viewerA;
        }

        public WorkspaceId TeamA { get; }
        public WorkspaceId TeamB { get; }
        public ViewerContext ViewerA { get; }
        public ProjectId ProjectAlpha { get; } = new("prj-alpha");
        public ProjectId ProjectBeta { get; } = new("prj-beta");
        public ThreadId ThreadAlphaBot { get; } = new("thr-alpha-bot");
        public ThreadId ThreadBetaBot { get; } = new("thr-beta-bot");

        public NoeRealtimeBroker Broker => _provider.GetRequiredService<NoeRealtimeBroker>();
        public WorkboardOrchestrationService Workboard => _provider.GetRequiredService<WorkboardOrchestrationService>();
        public BotIntelligenceService BotIntelligence => _provider.GetRequiredService<BotIntelligenceService>();
        public TeamSubscriptionService TeamSubscriptions => _provider.GetRequiredService<TeamSubscriptionService>();

        public CircuitScope CreateCircuitScope() => new(_provider.CreateAsyncScope());

        public ValueTask<long> AppendStreamAsync(
            WorkspaceId workspaceId,
            string kind,
            string payloadJson,
            ThreadId? threadId = null,
            ProjectId? projectId = null) =>
            _stream.AppendAsync(new StreamAppend(
                new TopicKey($"ws:{workspaceId.Value}"),
                workspaceId,
                kind,
                payloadJson,
                DateTimeOffset.UtcNow,
                projectId,
                threadId), CancellationToken.None);

        public static async Task<RealtimeHarness> CreateAsync()
        {
            var directory = Directory.CreateTempSubdirectory("noe-appstate-rt-");
            var dbPath = Path.Combine(directory.FullName, "noe.db");
            var now = DateTimeOffset.UtcNow;

            var identity = new InMemoryIdentityStore();
            var sessions = new IdentitySessionService(identity, Options.Create(new IdentitySessionOptions()), TimeProvider.System);
            var keys = new VaultKeyRing(VaultKeyMaterial.Generate(), TimeProvider.System);
            var policy = Substitute.For<IPolicyEngine>();
            policy.AuthorizeAsync(Arg.Any<Principal>(), Arg.Any<Capability>(), Arg.Any<ResourceRef>(), Arg.Any<CancellationToken>())
                .Returns(ValueTask.FromResult(new Decision(true)));
            var vault = new VaultService(keys, policy: policy);

            var marioId = new UserId("usr-mario");
            var opsOwnerId = new UserId("usr-ops");
            await identity.ExecuteAsync(tx =>
            {
                tx.PutUser(new(new(marioId, "Mario Karaziaki", "mario", "#3d9cff", now), null));
                tx.PutUser(new(new(opsOwnerId, "Ops Owner", "ops", "#22c55e", now), null));
                return true;
            }, CancellationToken.None);

            var stream = new InMemoryNoeEventStream();
            var broker = new NoeRealtimeBroker(
                stream,
                new NoeRealtimeOptions { CoalesceWindow = TimeSpan.FromMilliseconds(15) });

            var dispatcher = Substitute.For<INoeLiveChatDispatcher>();
            dispatcher.IsConfigured.Returns(true);
            dispatcher.DispatchUserMessageAsync(Arg.Any<LiveChatTurnRequest>(), Arg.Any<CancellationToken>())
                .Returns(new LiveChatDispatchResult(true));

            var bootstrapViewer = new ViewerContext(marioId, "Mario Karaziaki", "mario", new WorkspaceId("ws-bootstrap"), WorkspaceRole.Owner);
            var opsBootstrap = new ViewerContext(opsOwnerId, "Ops Owner", "ops", new WorkspaceId("ws-bootstrap"), WorkspaceRole.Owner);

            var services = new ServiceCollection();
            services.AddLogging();
            services.AddNoeLiveProjections(dbPath);
            services.AddSingleton(stream);
            services.AddSingleton(broker);
            services.AddSingleton<INoeRealtimeBroker>(broker);
            services.AddSingleton(dispatcher);

            // Real WorkboardOrchestrationService
            services.AddSingleton<LiveProjectRepoStore>();
            services.AddSingleton<LiveWorkboardStore>();
            services.AddSingleton<WorkboardOrchestrationService>();
            services.AddSingleton<INoeWorkboardService>(sp => sp.GetRequiredService<WorkboardOrchestrationService>());

            // Real BotIntelligenceService
            services.AddSingleton<LiveBotSoulStore>();
            services.AddSingleton<LiveRoutineStore>();
            services.AddSingleton<LiveLearnedSkillStore>();
            services.AddSingleton<BotIntelligenceService>();
            services.AddSingleton<INoeBotIntelligenceService>(sp => sp.GetRequiredService<BotIntelligenceService>());

            // Real TeamSubscriptionService
            services.AddSingleton<IIdentityStore>(identity);
            services.AddSingleton<IIdentitySessionService>(sessions);
            services.AddSingleton<IVaultService>(vault);
            services.AddSingleton<LiveTeamSubscriptionStore>();
            services.AddSingleton<TeamSubscriptionService>();
            services.AddSingleton<INoeTeamSubscriptionService>(sp => sp.GetRequiredService<TeamSubscriptionService>());

            // Placeholder viewer accessor swapped once Team A is created below
            ViewerContext? activeViewer = null;
            services.AddSingleton<INoeBlazorViewerAccessor>(_ => new FixedViewerAccessor(activeViewer!));
            services.AddNoeBlazorUi();

            var provider = services.BuildServiceProvider();

            // Ensure SQLite schema is initialized before seeding teams and projects.
            _ = provider.GetRequiredService<SqliteLiveWorkspaceStore>();
            var teamService = provider.GetRequiredService<TeamSubscriptionService>();

            // Create Team A owned by Mario with an OpenAI audio-capable catalog.
            var teamADto = await teamService.CreateTeamAsync(bootstrapViewer, new CreateTeamRequest("Karaziaki Lab"));
            var viewerA = bootstrapViewer with { WorkspaceId = teamADto.TeamId, Role = WorkspaceRole.Owner };
            await teamService.UpsertSubscriptionAsync(
                viewerA,
                new UpsertTeamSubscriptionRequest(
                    ProviderKey: "openai",
                    ProviderType: "openai",
                    DisplayName: "OpenAI (Team A)",
                    Kind: TeamSubscriptionKind.ApiKey,
                    SecretCredential: "sk-team-a-test-secret",
                    DefaultModelId: "gpt-4o-audio",
                    EnabledModelIds: ["gpt-4o-audio", "gpt-5.5-mini"]));
            await teamService.UpdateModelDefaultsAsync(
                viewerA,
                new UpdateTeamModelDefaultsRequest("openai", "gpt-4o-audio", "gpt-4o-audio", "gpt-5.5-mini"));

            // Create Team B owned by Ops with Mario added as Collaborator and a distinct HomeLab catalog.
            var teamBDto = await teamService.CreateTeamAsync(opsBootstrap, new CreateTeamRequest("HomeLab Ops"));
            var opsViewerB = opsBootstrap with { WorkspaceId = teamBDto.TeamId, Role = WorkspaceRole.Owner };
            await teamService.UpsertSubscriptionAsync(
                opsViewerB,
                new UpsertTeamSubscriptionRequest(
                    ProviderKey: "homelab",
                    ProviderType: "openai-chat",
                    DisplayName: "HomeLab vLLM",
                    Kind: TeamSubscriptionKind.OpenAiCompatibleEndpoint,
                    ApiBaseUrl: "https://llm.homelab/v1",
                    DefaultModelId: "qwen3-coder",
                    EnabledModelIds: ["qwen3-coder", "llama-3.3-70b"]));
            await teamService.UpdateModelDefaultsAsync(
                opsViewerB,
                new UpdateTeamModelDefaultsRequest("homelab", "qwen3-coder"));

            await identity.ExecuteAsync(tx =>
            {
                tx.PutMember(new WorkspaceMember(teamBDto.TeamId, marioId, WorkspaceRole.Collaborator, opsOwnerId, now));
                return true;
            }, CancellationToken.None);

            // Seed one Project Bot per team in the real SQLite store.
            using (var conn = new SqliteConnection($"Data Source={dbPath};Pooling=False"))
            {
                conn.Open();
                using var cmd = conn.CreateCommand();
                cmd.CommandText = """
                    INSERT INTO app_projects(workspace_id,project_id,slug,name,repo_path,accent,status,created_at_ms,updated_at_ms)
                    VALUES($wsA,'prj-alpha','alpha','Alpha','/srv/git/alpha','#3d9cff','active',100,100),
                          ($wsB,'prj-beta','beta','Beta','/srv/git/beta','#22c55e','active',100,100);
                    INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms)
                    VALUES('thr-alpha-bot',$wsA,'prj-alpha','thr-alpha-bot','Alpha · Bot','Bot','Idle',100,100),
                          ('thr-beta-bot',$wsB,'prj-beta','thr-beta-bot','Beta · Bot','Bot','Idle',100,100);
                    """;
                cmd.Parameters.AddWithValue("$wsA", teamADto.TeamId.Value);
                cmd.Parameters.AddWithValue("$wsB", teamBDto.TeamId.Value);
                cmd.ExecuteNonQuery();
            }

            activeViewer = viewerA;
            return new RealtimeHarness(directory, provider, stream, teamADto.TeamId, teamBDto.TeamId, viewerA);
        }

        public async ValueTask DisposeAsync()
        {
            await _provider.DisposeAsync();
            SqliteConnection.ClearAllPools();
            try
            {
                _directory.Delete(recursive: true);
            }
            catch (IOException)
            {
            }
        }
    }
}
