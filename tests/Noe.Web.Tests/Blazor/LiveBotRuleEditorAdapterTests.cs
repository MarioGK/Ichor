using System.Text.Json;
using Microsoft.Data.Sqlite;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor.Adapters;
using Noe.Web.Projections.Live;

namespace Noe.Web.Tests.Blazor;

public sealed class LiveBotRuleEditorAdapterTests : IDisposable
{
    private static readonly DateTimeOffset T0 = new(2026, 12, 19, 12, 0, 0, TimeSpan.Zero);
    private static readonly WorkspaceId WsA = new("ws-alpha");
    private static readonly WorkspaceId WsB = new("ws-beta");
    private static readonly ProjectId PrjA = new("prj-alpha");
    private static readonly ProjectId PrjA2 = new("prj-alpha-2");
    private static readonly ProjectId PrjB = new("prj-beta");
    private static readonly ViewerContext OwnerA = new(new UserId("usr-owner-a"), "Ana", "ana", WsA, WorkspaceRole.Owner);
    private static readonly ViewerContext CollabA = new(new UserId("usr-collab-a"), "Leo", "leo", WsA, WorkspaceRole.Collaborator);
    private static readonly ViewerContext ViewerA = new(new UserId("usr-viewer-a"), "Rui", "rui", WsA, WorkspaceRole.Viewer);
    private static readonly ViewerContext OwnerB = new(new UserId("usr-owner-b"), "Bia", "bia", WsB, WorkspaceRole.Owner);

    private readonly DirectoryInfo _directory = Directory.CreateTempSubdirectory("noe-bot-rule-editor-");
    private readonly ManualClock _clock = new(T0);
    private readonly RecordingBroker _broker = new();
    private readonly SqliteLiveWorkspaceStore _workspaceStore;
    private readonly LiveBotSoulStore _soulStore;
    private readonly LiveBotRuleEditorAdapter _adapter;

    public LiveBotRuleEditorAdapterTests()
    {
        _workspaceStore = new SqliteLiveWorkspaceStore(DatabasePath, _clock);
        SeedProjects();
        _soulStore = new LiveBotSoulStore(_workspaceStore);
        _adapter = new LiveBotRuleEditorAdapter(_soulStore, _broker, _clock);
    }

    private string DatabasePath => Path.Combine(_directory.FullName, "noe.db");

    public void Dispose()
    {
        SqliteConnection.ClearAllPools();
        try { _directory.Delete(recursive: true); } catch (IOException) { }
    }

    [Fact]
    public async Task UpdateRuleAsync_PinsAndUnpinsRule_PersistsAndPublishesEvent()
    {
        var (rule, _) = _soulStore.AddRule(WsA, PrjA, "always", "Always run tests before pushing.", BotRuleSource.Manual, pinned: false, OwnerA.UserId.Value);

        var pinned = await _adapter.UpdateRuleAsync(OwnerA, PrjA, rule.RuleId, pinned: true, enabled: null);

        Assert.NotNull(pinned);
        Assert.Equal(rule.RuleId, pinned.RuleId);
        Assert.True(pinned.Pinned);
        Assert.True(pinned.Enabled);
        Assert.Contains("[pinned] Always run tests before pushing.", _soulStore.Get(WsA, PrjA).InstructionsMarkdown, StringComparison.Ordinal);

        var pinEvent = Assert.Single(_broker.Events);
        Assert.Equal(BotIntelligenceService.UpdatedEventName, pinEvent.EventName);
        Assert.Equal(WsA, pinEvent.WorkspaceId);
        Assert.Equal(PrjA, pinEvent.ProjectId);
        Assert.Null(pinEvent.ThreadId);
        Assert.Equal(T0, pinEvent.CreatedAt);
        using (var doc = JsonDocument.Parse(pinEvent.PayloadJson))
        {
            Assert.Equal("rule.updated", doc.RootElement.GetProperty("kind").GetString());
            Assert.Equal(PrjA.Value, doc.RootElement.GetProperty("projectId").GetString());
            Assert.Equal(rule.RuleId, doc.RootElement.GetProperty("ruleId").GetString());
            Assert.True(doc.RootElement.GetProperty("pinned").GetBoolean());
            Assert.True(doc.RootElement.GetProperty("enabled").GetBoolean());
        }

        _clock.Now = T0.AddMinutes(1);
        var unpinned = await _adapter.UpdateRuleAsync(CollabA, PrjA, rule.RuleId, pinned: false, enabled: null);

        Assert.NotNull(unpinned);
        Assert.Equal(rule.RuleId, unpinned.RuleId);
        Assert.False(unpinned.Pinned);
        Assert.True(unpinned.Enabled);
        var instructions = _soulStore.Get(WsA, PrjA).InstructionsMarkdown;
        Assert.DoesNotContain("[pinned]", instructions, StringComparison.Ordinal);
        Assert.Contains("- Always run tests before pushing.", instructions, StringComparison.Ordinal);
        Assert.Equal(2, _broker.Events.Count);
        Assert.Equal(T0.AddMinutes(1), _broker.Events[1].CreatedAt);
    }

    [Fact]
    public async Task UpdateRuleAsync_DisablesAndReenablesRule_SyncsInstructionsAndPublishesEvent()
    {
        var (rule, _) = _soulStore.AddRule(WsA, PrjA, "never", "Never force-push to main.", BotRuleSource.AutoCaptured, pinned: true, OwnerA.UserId.Value);

        var disabled = await _adapter.UpdateRuleAsync(OwnerA, PrjA, rule.RuleId, pinned: null, enabled: false);

        Assert.NotNull(disabled);
        Assert.True(disabled.Pinned);
        Assert.False(disabled.Enabled);
        Assert.DoesNotContain("Never force-push to main.", _soulStore.Get(WsA, PrjA).InstructionsMarkdown, StringComparison.Ordinal);
        var disableEvent = Assert.Single(_broker.Events);
        using (var doc = JsonDocument.Parse(disableEvent.PayloadJson))
        {
            Assert.Equal(rule.RuleId, doc.RootElement.GetProperty("ruleId").GetString());
            Assert.True(doc.RootElement.GetProperty("pinned").GetBoolean());
            Assert.False(doc.RootElement.GetProperty("enabled").GetBoolean());
        }

        var reenabled = await _adapter.UpdateRuleAsync(OwnerA, PrjA, rule.RuleId, pinned: null, enabled: true);

        Assert.NotNull(reenabled);
        Assert.True(reenabled.Pinned);
        Assert.True(reenabled.Enabled);
        Assert.Contains("- [pinned] Never force-push to main.", _soulStore.Get(WsA, PrjA).InstructionsMarkdown, StringComparison.Ordinal);
        Assert.Equal(2, _broker.Events.Count);
    }

    [Fact]
    public async Task UpdateRuleAsync_UpdatesPinnedAndEnabledTogether()
    {
        var (rule, _) = _soulStore.AddRule(WsA, PrjA, "", "Prefer small PRs.", BotRuleSource.Manual, pinned: false, OwnerA.UserId.Value);

        var updated = await _adapter.UpdateRuleAsync(OwnerA, PrjA, rule.RuleId, pinned: true, enabled: false);

        Assert.NotNull(updated);
        Assert.True(updated.Pinned);
        Assert.False(updated.Enabled);
        var stored = Assert.Single(_soulStore.ListRules(WsA, PrjA));
        Assert.True(stored.Pinned);
        Assert.False(stored.Enabled);
        Assert.Single(_broker.Events);
    }

    [Fact]
    public async Task UpdateRuleAsync_UnknownBlankOrDeletedRule_ReturnsNullWithoutPublishing()
    {
        var (rule, _) = _soulStore.AddRule(WsA, PrjA, "always", "Always format code.", BotRuleSource.Manual, pinned: false, OwnerA.UserId.Value);

        Assert.Null(await _adapter.UpdateRuleAsync(OwnerA, PrjA, "rule-does-not-exist", pinned: true, enabled: null));
        Assert.Null(await _adapter.UpdateRuleAsync(OwnerA, PrjA, "", pinned: true, enabled: null));
        Assert.Null(await _adapter.UpdateRuleAsync(OwnerA, PrjA, "   ", pinned: null, enabled: false));

        Assert.True(_soulStore.DeleteRule(WsA, PrjA, rule.RuleId, OwnerA.UserId.Value));
        Assert.Null(await _adapter.UpdateRuleAsync(OwnerA, PrjA, rule.RuleId, pinned: true, enabled: true));

        Assert.Empty(_broker.Events);
    }

    [Fact]
    public async Task UpdateRuleAsync_CrossWorkspaceAndCrossProject_IsIsolatedAndReturnsNull()
    {
        var (ruleA, _) = _soulStore.AddRule(WsA, PrjA, "always", "Always deploy with blue/green.", BotRuleSource.Manual, pinned: false, OwnerA.UserId.Value);

        // Another workspace targeting either Alpha's project id or its own project id cannot touch WsA's rule.
        Assert.Null(await _adapter.UpdateRuleAsync(OwnerB, PrjA, ruleA.RuleId, pinned: true, enabled: false));
        Assert.Null(await _adapter.UpdateRuleAsync(OwnerB, PrjB, ruleA.RuleId, pinned: true, enabled: false));

        // Same workspace, different project cannot touch PrjA's rule.
        Assert.Null(await _adapter.UpdateRuleAsync(OwnerA, PrjA2, ruleA.RuleId, pinned: true, enabled: false));

        Assert.Empty(_broker.Events);
        var intact = Assert.Single(_soulStore.ListRules(WsA, PrjA));
        Assert.Equal(ruleA.RuleId, intact.RuleId);
        Assert.False(intact.Pinned);
        Assert.True(intact.Enabled);
    }

    [Fact]
    public async Task UpdateRuleAsync_ViewerRole_IsDeniedWithoutMutatingOrPublishing()
    {
        var (rule, _) = _soulStore.AddRule(WsA, PrjA, "always", "Always verify migrations.", BotRuleSource.Manual, pinned: false, OwnerA.UserId.Value);

        var ex = await Assert.ThrowsAsync<BotIntelligenceException>(
            () => _adapter.UpdateRuleAsync(ViewerA, PrjA, rule.RuleId, pinned: true, enabled: false));

        Assert.Equal(403, ex.Status);
        Assert.Equal("forbidden", ex.Code);
        Assert.Empty(_broker.Events);

        var intact = Assert.Single(_soulStore.ListRules(WsA, PrjA));
        Assert.False(intact.Pinned);
        Assert.True(intact.Enabled);
    }

    [Fact]
    public async Task UpdateRuleAsync_WithoutBroker_StillPersistsChanges()
    {
        var adapter = new LiveBotRuleEditorAdapter(_soulStore);
        var (rule, _) = _soulStore.AddRule(WsA, PrjA, "always", "Always use pnpm.", BotRuleSource.Manual, pinned: false, OwnerA.UserId.Value);

        var updated = await adapter.UpdateRuleAsync(OwnerA, PrjA, rule.RuleId, pinned: true, enabled: false);

        Assert.NotNull(updated);
        Assert.True(updated.Pinned);
        Assert.False(updated.Enabled);
    }

    [Fact]
    public async Task UpdateRuleAsync_WhenBrokerThrows_StillReturnsUpdatedRule()
    {
        var adapter = new LiveBotRuleEditorAdapter(_soulStore, new ThrowingBroker(), _clock);
        var (rule, _) = _soulStore.AddRule(WsA, PrjA, "always", "Always write unit tests.", BotRuleSource.Manual, pinned: false, OwnerA.UserId.Value);

        var updated = await adapter.UpdateRuleAsync(OwnerA, PrjA, rule.RuleId, pinned: true, enabled: null);

        Assert.NotNull(updated);
        Assert.True(updated.Pinned);
        Assert.True(Assert.Single(_soulStore.ListRules(WsA, PrjA)).Pinned);
    }

    [Fact]
    public async Task UpdateRuleAsync_UnauthenticatedOrCancelled_RejectsBeforeMutating()
    {
        var (rule, _) = _soulStore.AddRule(WsA, PrjA, "always", "Always check logs.", BotRuleSource.Manual, pinned: false, OwnerA.UserId.Value);

        var unauthenticated = new ViewerContext(default(UserId), "Anon", "anon", WsA, WorkspaceRole.Owner);
        var authEx = await Assert.ThrowsAsync<BotIntelligenceException>(
            () => _adapter.UpdateRuleAsync(unauthenticated, PrjA, rule.RuleId, pinned: true, enabled: null));
        Assert.Equal(401, authEx.Status);
        Assert.Equal("unauthenticated", authEx.Code);

        using var cts = new CancellationTokenSource();
        cts.Cancel();
        await Assert.ThrowsAsync<OperationCanceledException>(
            () => _adapter.UpdateRuleAsync(OwnerA, PrjA, rule.RuleId, pinned: true, enabled: null, cts.Token));

        Assert.Empty(_broker.Events);
        Assert.False(Assert.Single(_soulStore.ListRules(WsA, PrjA)).Pinned);
    }

    private void SeedProjects()
    {
        using var connection = new SqliteConnection($"Data Source={DatabasePath};Pooling=False");
        connection.Open();
        using var cmd = connection.CreateCommand();
        cmd.CommandText = """
            INSERT INTO app_projects(workspace_id,project_id,slug,name,repo_path,accent,status,created_at_ms,updated_at_ms)
            VALUES('ws-alpha','prj-alpha','alpha','Alpha',NULL,'#3d9cff','active',0,0),
                  ('ws-alpha','prj-alpha-2','alpha-2','Alpha Two',NULL,'#3d9cff','active',0,0),
                  ('ws-beta','prj-beta','beta','Beta',NULL,'#3d9cff','active',0,0);
            """;
        cmd.ExecuteNonQuery();
    }

    private sealed class ManualClock(DateTimeOffset now) : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = now;
        public override DateTimeOffset GetUtcNow() => Now;
    }

    private sealed class RecordingBroker : INoeRealtimeBroker
    {
        public List<NoeRealtimeEvent> Events { get; } = [];
        public long CurrentHeadSequence => Events.Count;

        public ValueTask PublishLocalAsync(NoeRealtimeEvent evt, CancellationToken ct = default)
        {
            Events.Add(evt);
            return ValueTask.CompletedTask;
        }

        public ValueTask<INoeRealtimeSubscription> SubscribeAsync(NoeRealtimeSubscriptionFilter filter, CancellationToken ct = default) =>
            throw new NotSupportedException();
    }

    private sealed class ThrowingBroker : INoeRealtimeBroker
    {
        public long CurrentHeadSequence => 0;

        public ValueTask PublishLocalAsync(NoeRealtimeEvent evt, CancellationToken ct = default) =>
            throw new InvalidOperationException("broker unavailable");

        public ValueTask<INoeRealtimeSubscription> SubscribeAsync(NoeRealtimeSubscriptionFilter filter, CancellationToken ct = default) =>
            throw new NotSupportedException();
    }
}
