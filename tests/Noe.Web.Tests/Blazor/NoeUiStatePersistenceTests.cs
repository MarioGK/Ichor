using System.Collections.Concurrent;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor;
using Noe.Web.Blazor.State;
using Noe.Web.Blazor.State.Persistence;
using Noe.Web.Projections;
using NSubstitute;

namespace Noe.Web.Tests.Blazor;

/// <summary>
/// Durable UI state: drafts, side pane and the transcript cache survive a lost circuit, a refresh and a server restart,
/// stay isolated per (workspace, user, project), never store credentials and are written coalesced.
/// </summary>
public sealed class NoeUiStatePersistenceTests : IDisposable
{
    private static readonly ViewerContext Mario =
        new(SeededIds.UserMario, "Mario", "mario", SeededIds.Workspace, WorkspaceRole.Owner);
    private static readonly ViewerContext Elena =
        new(SeededIds.UserElena, "Elena", "elena", SeededIds.Workspace, WorkspaceRole.Collaborator);

    private readonly string _dir = Path.Combine(Path.GetTempPath(), "noe-ui-state-" + Guid.NewGuid().ToString("N"));

    public void Dispose()
    {
        Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
        try
        {
            Directory.Delete(_dir, recursive: true);
        }
        catch (IOException)
        {
        }
    }

    // ------------------------------------------------------------------ store

    [Fact]
    public void SqliteStore_RoundTripsAndIsolatesByWorkspaceUserAndScope()
    {
        var path = Path.Combine(_dir, "ui-state.db");
        var store = new SqliteNoeUiStateStore(path);
        var a = NoeUiStateKey.ForProject("ws-a", "usr-1", "prj-1");
        store.Save(a, """{"Draft":"hello"}""");

        Assert.Equal("""{"Draft":"hello"}""", store.Load(a));
        Assert.Null(store.Load(NoeUiStateKey.ForProject("ws-b", "usr-1", "prj-1")));
        Assert.Null(store.Load(NoeUiStateKey.ForProject("ws-a", "usr-2", "prj-1")));
        Assert.Null(store.Load(NoeUiStateKey.ForProject("ws-a", "usr-1", "prj-2")));
        Assert.Null(store.Load(NoeUiStateKey.ForWorkspace("ws-a", "usr-1")));

        // A new store instance over the same file sees the row: the server-restart path.
        Assert.Equal("""{"Draft":"hello"}""", new SqliteNoeUiStateStore(path).Load(a));

        store.Delete(a);
        Assert.Null(store.Load(a));
    }

    [Fact]
    public void SqliteStore_PrunesRowsOlderThanRetention()
    {
        var path = Path.Combine(_dir, "ui-state.db");
        var clock = new ManualClock(DateTimeOffset.UtcNow.AddDays(-40));
        var key = NoeUiStateKey.ForWorkspace("ws", "usr");
        new SqliteNoeUiStateStore(path, clock).Save(key, "{}");

        clock.Now = DateTimeOffset.UtcNow;
        var reopened = new SqliteNoeUiStateStore(path, clock, TimeSpan.FromDays(30));

        Assert.Null(reopened.Load(key));
    }

    [Fact]
    public void Factory_FallsBackToMemory_WhenNoDataDirectoryIsKnown()
    {
        using var services = new ServiceCollection().AddNoeBlazorUi().AddBlueprintTestServices().BuildServiceProvider();

        Assert.IsType<InMemoryNoeUiStateStore>(services.GetRequiredService<INoeUiStateStore>());
    }

    [Fact]
    public void Factory_UsesConfiguredSqlitePath()
    {
        var path = Path.Combine(_dir, "custom", "ui.db");
        using var services = new ServiceCollection()
            .AddNoeBlazorUi(o => o.DatabasePath = path).AddBlueprintTestServices()
            .BuildServiceProvider();

        var store = Assert.IsType<SqliteNoeUiStateStore>(services.GetRequiredService<INoeUiStateStore>());
        Assert.Equal(Path.GetFullPath(path), store.DatabasePath);
    }

    // ------------------------------------------------------------------ secrets

    [Theory]
    [InlineData("use sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123 for the call")]
    [InlineData("token ghp_abcdefghijklmnopqrstuvwxyz0123456789")]
    [InlineData("AKIAABCDEFGHIJKLMNOP is the access key")]
    [InlineData("Authorization: Bearer abcdefghijklmnopqrstuvwxyz.0123456789")]
    [InlineData("password = hunter2hunter2")]
    [InlineData("api_key: \"0123456789abcdef\"")]
    [InlineData("postgres://admin:s3cretpass@db.internal:5432/app")]
    [InlineData("-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----")]
    public void SecretFilter_DetectsAndRedactsCredentials(string text)
    {
        Assert.True(NoeUiSecretFilter.ContainsSecret(text));
        var redacted = NoeUiSecretFilter.Redact(text);
        Assert.NotNull(redacted);
        Assert.Contains(NoeUiSecretFilter.Mask, redacted, StringComparison.Ordinal);
        Assert.False(NoeUiSecretFilter.ContainsSecret(redacted));
    }

    [Theory]
    [InlineData("Fix the flaky reconnect test and update the docs")]
    [InlineData("rename the password field label to Passphrase")]
    [InlineData("see https://github.com/org/repo/pull/12")]
    public void SecretFilter_LeavesOrdinaryTextAlone(string text)
    {
        Assert.False(NoeUiSecretFilter.ContainsSecret(text));
        Assert.Equal(text, NoeUiSecretFilter.Redact(text));
    }

    // ------------------------------------------------------------------ state restore

    [Fact]
    public async Task Draft_SurvivesCircuitLossAndServerRestart()
    {
        var path = Path.Combine(_dir, "ui-state.db");
        await using (var first = CreateServices(new SqliteNoeUiStateStore(path), Mario))
        {
            await using var state = new NoeAppState(first);
            Assert.True(await state.FocusProjectAsync("noe"));
            state.UpdateDraft(state.ProjectScope, "half-written plan for the reconnect fix");
        } // Circuit disposed without an explicit flush: DisposeAsync must write the pending draft.

        // "Restart": a brand-new store instance and container over the same file.
        await using var second = CreateServices(new SqliteNoeUiStateStore(path), Mario);
        await using var restored = new NoeAppState(second);
        Assert.True(await restored.FocusProjectAsync("noe"));

        Assert.Equal("half-written plan for the reconnect fix", restored.DraftFor(restored.ProjectScope));
        Assert.Equal("noe", restored.LastProjectSlug);
    }

    [Fact]
    public async Task Draft_IsSavedAgainAfterATemporaryStoreFailure()
    {
        var clock = new ManualClock(DateTimeOffset.UtcNow);
        var store = new RecordingStore();
        await using var services = CreateServices(store, Mario, clock: clock);
        await using var state = new NoeAppState(services);
        Assert.True(await state.FocusProjectAsync("noe"));

        store.Failing = true;
        state.UpdateDraft(state.ProjectScope, "typed while the disk was busy");
        await state.FlushUiStateAsync();
        store.Failing = false;
        clock.Now += TimeSpan.FromMinutes(1);
        state.UpdateDraft(state.ProjectScope, "typed after it recovered");
        await state.FlushUiStateAsync();

        Assert.Contains(store.Saved.Values, json => json.Contains("typed after it recovered", StringComparison.Ordinal));
    }

    [Fact]
    public async Task Draft_IsIsolatedPerUserAndPerProject()
    {
        var store = new InMemoryNoeUiStateStore();
        await using (var mario = CreateServices(store, Mario))
        {
            await using var state = new NoeAppState(mario);
            Assert.True(await state.FocusProjectAsync("noe"));
            state.UpdateDraft(state.ProjectScope, "mario's private draft");
            await state.FlushUiStateAsync();
        }

        await using (var elena = CreateServices(store, Elena))
        {
            await using var state = new NoeAppState(elena);
            Assert.True(await state.FocusProjectAsync("noe"));
            Assert.Null(state.DraftFor(state.ProjectScope));
        }

        await using var again = CreateServices(store, Mario);
        await using var other = new NoeAppState(again);
        var otherSlug = await FirstOtherProjectSlugAsync(other, "noe");
        Assert.True(await other.FocusProjectAsync(otherSlug));
        Assert.Null(other.DraftFor(other.ProjectScope));
        Assert.True(await other.FocusProjectAsync("noe"));
        Assert.Equal("mario's private draft", other.DraftFor(other.ProjectScope));
    }

    [Fact]
    public async Task Draft_ForAStaleScope_IsIgnored()
    {
        await using var services = CreateServices(new InMemoryNoeUiStateStore(), Mario);
        await using var state = new NoeAppState(services);
        Assert.True(await state.FocusProjectAsync("noe"));
        var stale = state.ProjectScope;
        var otherSlug = await FirstOtherProjectSlugAsync(state, "noe");
        Assert.True(await state.FocusProjectAsync(otherSlug));

        state.UpdateDraft(stale, "typed into a composer that was already torn down");

        Assert.Null(state.DraftFor(state.ProjectScope));
        Assert.Null(state.DraftFor(stale));
    }

    [Fact]
    public async Task Draft_ThatLooksLikeASecret_IsNeverPersisted()
    {
        var store = new RecordingStore();
        await using var services = CreateServices(store, Mario);
        await using (var state = new NoeAppState(services))
        {
            Assert.True(await state.FocusProjectAsync("noe"));
            state.UpdateDraft(state.ProjectScope, "deploy with OPENAI key sk-proj-abcdefghijklmnopqrstuvwxyz012345");
            await state.FlushUiStateAsync();
            // The live draft is still there for the user; only the durable copy is withheld.
            Assert.NotNull(state.DraftFor(state.ProjectScope));
        }

        Assert.DoesNotContain(store.Saved.Values, json => json.Contains("sk-proj-", StringComparison.Ordinal));
        await using var next = new NoeAppState(services);
        Assert.True(await next.FocusProjectAsync("noe"));
        Assert.Null(next.DraftFor(next.ProjectScope));
    }

    [Fact]
    public async Task SidePane_IsRestored_ButTerminalIsNotReopened()
    {
        var store = new InMemoryNoeUiStateStore();
        await using var services = CreateServices(store, Mario);
        await using (var state = new NoeAppState(services))
        {
            Assert.True(await state.FocusProjectAsync("noe"));
            state.OpenSidePane(NoeSidePaneTab.Diffs);
            await state.FlushUiStateAsync();
        }

        await using (var state = new NoeAppState(services))
        {
            Assert.True(await state.FocusProjectAsync("noe"));
            Assert.True(state.IsSidePaneOpen);
            Assert.Equal(NoeSidePaneTab.Diffs, state.SidePaneTab);
            state.OpenSidePane(NoeSidePaneTab.Terminal);
            await state.FlushUiStateAsync();
        }

        await using var last = new NoeAppState(services);
        Assert.True(await last.FocusProjectAsync("noe"));
        Assert.False(last.IsSidePaneOpen);
    }

    [Fact]
    public async Task Transcript_HydratesFromCacheBeforeTheAuthoritativeLoad_ThenIsReplaced()
    {
        var store = new InMemoryNoeUiStateStore();
        await using (var warm = CreateServices(store, Mario))
        {
            await using var state = new NoeAppState(warm);
            Assert.True(await state.FocusProjectAsync("noe"));
            Assert.NotEmpty(state.Stream);
            await state.FlushUiStateAsync();
        }

        var gate = new TaskCompletionSource<ChatPageProjection?>(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var cold = CreateServices(store, Mario, gatedTranscript: gate);
        await using var restored = new NoeAppState(cold);
        var focus = restored.FocusProjectAsync("noe");

        await WaitUntilAsync(() => restored.Stream.Count > 0);
        Assert.True(restored.IsTranscriptFromCache);
        Assert.All(restored.Stream, e => Assert.False(e.IsStreaming));
        Assert.False(focus.IsCompleted);

        var seeded = cold.GetRequiredService<SeededNoeProjectionReader>();
        var project = restored.FocusedProject!;
        gate.SetResult(await seeded.GetChatPageAsync(project.ProjectId, project.BotThreadId));
        Assert.True(await focus);
        Assert.False(restored.IsTranscriptFromCache);
    }

    [Fact]
    public async Task Transcript_CacheIsRedactedAndCapped()
    {
        var store = new RecordingStore();
        await using var services = CreateServices(store, Mario, configure: o => o.TranscriptEntries = 3);
        await using var state = new NoeAppState(services);
        Assert.True(await state.FocusProjectAsync("noe"));
        Assert.True((await state.SendMessageAsync("rotate ghp_abcdefghijklmnopqrstuvwxyz0123456789 today")).Accepted);
        await state.FlushUiStateAsync();

        var json = Assert.Single(store.Saved, kv => kv.Key.Scope.StartsWith("project:", StringComparison.Ordinal)).Value;
        Assert.DoesNotContain("ghp_", json, StringComparison.Ordinal);
        Assert.Contains(NoeUiSecretFilter.Mask, json, StringComparison.Ordinal);
        Assert.Equal(3, System.Text.Json.JsonDocument.Parse(json).RootElement.GetProperty("Transcript").GetArrayLength());
    }

    [Fact]
    public async Task Writes_AreCoalesced_AndOnlyChangedFieldsOverwriteAnotherTab()
    {
        var store = new RecordingStore();
        await using var services = CreateServices(store, Mario, configure: o => o.WriteDelay = TimeSpan.FromHours(1));
        await using var tabA = new NoeAppState(services);
        Assert.True(await tabA.FocusProjectAsync("noe"));
        await tabA.FlushUiStateAsync();
        // Tab B (or a prerender pass) opens before tab A types, so it holds no draft of its own.
        await using var tabB = new NoeAppState(services);
        Assert.True(await tabB.FocusProjectAsync("noe"));
        await tabB.FlushUiStateAsync();
        var baseline = store.SaveCount;

        foreach (var prefix in new[] { "d", "dr", "dra", "draf", "draft from tab A" })
            tabA.UpdateDraft(tabA.ProjectScope, prefix);
        Assert.Equal(baseline, store.SaveCount); // Nothing hits the disk per keystroke.

        await tabA.FlushUiStateAsync();
        Assert.Equal(baseline + 1, store.SaveCount);
        await tabA.FlushUiStateAsync();
        Assert.Equal(baseline + 1, store.SaveCount); // Nothing changed: no write.

        // Tab B changes only its pane; its write must not erase tab A's draft.
        Assert.Null(tabB.DraftFor(tabB.ProjectScope));
        tabB.OpenSidePane(NoeSidePaneTab.Workers);
        await tabB.FlushUiStateAsync();

        await using var tabC = new NoeAppState(services);
        Assert.True(await tabC.FocusProjectAsync("noe"));
        Assert.Equal("draft from tab A", tabC.DraftFor(tabC.ProjectScope));
        Assert.Equal(NoeSidePaneTab.Workers, tabC.SidePaneTab);
    }

    [Fact]
    public async Task ClearingTheDraft_RemovesTheStoredDraft()
    {
        var store = new InMemoryNoeUiStateStore();
        await using var services = CreateServices(store, Mario);
        await using (var state = new NoeAppState(services))
        {
            Assert.True(await state.FocusProjectAsync("noe"));
            state.UpdateDraft(state.ProjectScope, "about to send");
            await state.FlushUiStateAsync();
            state.UpdateDraft(state.ProjectScope, string.Empty); // composer cleared after a successful send
        }

        await using var next = new NoeAppState(services);
        Assert.True(await next.FocusProjectAsync("noe"));
        Assert.Null(next.DraftFor(next.ProjectScope));
    }

    [Fact]
    public async Task MissingOrFailingStore_DegradesGracefully()
    {
        // No UI services at all (isolated render): every call is a no-op.
        await using (var bare = new NoeAppState(new ServiceCollection().BuildServiceProvider()))
        {
            bare.UpdateDraft("x:y", "text");
            await bare.FlushUiStateAsync();
            Assert.Null(bare.DraftFor("x:y"));
        }

        // A store that throws must never break focus, drafts or disposal.
        await using var services = CreateServices(new ThrowingStore(), Mario);
        await using var state = new NoeAppState(services);
        Assert.True(await state.FocusProjectAsync("noe"));
        state.UpdateDraft(state.ProjectScope, "still works in memory");
        await state.FlushUiStateAsync();
        Assert.Equal("still works in memory", state.DraftFor(state.ProjectScope));
    }

    [Fact]
    public async Task Disabled_PersistsNothing()
    {
        var store = new RecordingStore();
        await using var services = CreateServices(store, Mario, configure: o => o.Enabled = false);
        await using (var state = new NoeAppState(services))
        {
            Assert.True(await state.FocusProjectAsync("noe"));
            state.UpdateDraft(state.ProjectScope, "draft");
            state.OpenSidePane(NoeSidePaneTab.Diffs);
            await state.FlushUiStateAsync();
        }

        Assert.Equal(0, store.SaveCount);
    }

    // ------------------------------------------------------------------ helpers

    private static ServiceProvider CreateServices(
        INoeUiStateStore store,
        ViewerContext viewer,
        TaskCompletionSource<ChatPageProjection?>? gatedTranscript = null,
        Action<NoeUiStateOptions>? configure = null,
        TimeProvider? clock = null)
    {
        var services = new ServiceCollection();
        services.AddLogging();
        if (clock is not null)
            services.AddSingleton(clock);
        services.AddNoeWebCore(o => o.AllowAnonymousLocalViewer = false);
        services.AddNoeSeededProjections();
        services.AddSingleton<INoeBlazorViewerAccessor>(new FixedViewer(viewer));
        services.AddSingleton<INoeUiStateStore>(store);
        if (gatedTranscript is not null)
        {
            services.AddSingleton<INoeProjectionReader>(sp =>
            {
                var seeded = sp.GetRequiredService<SeededNoeProjectionReader>();
                var reader = Substitute.For<INoeProjectionReader>();
                reader.GetSidebarAsync(Arg.Any<WorkspaceId>(), Arg.Any<CancellationToken>())
                    .Returns(call => seeded.GetSidebarAsync(call.Arg<WorkspaceId>(), call.Arg<CancellationToken>()));
                reader.GetChatPageAsync(Arg.Any<ProjectId>(), Arg.Any<ThreadId>(), Arg.Any<long?>(), Arg.Any<int>(), Arg.Any<CancellationToken>())
                    .Returns(_ => new ValueTask<ChatPageProjection?>(gatedTranscript.Task));
                return reader;
            });
        }

        services.AddNoeBlazorUi(o =>
        {
            o.WriteDelay = TimeSpan.FromMinutes(10); // tests flush explicitly or through DisposeAsync
            configure?.Invoke(o);
        }).AddBlueprintTestServices();
        return services.BuildServiceProvider();
    }

    private static async Task<string> FirstOtherProjectSlugAsync(NoeAppState state, string except)
    {
        await state.EnsureInitializedAsync();
        return state.Projects.First(p => !string.Equals(p.Slug, except, StringComparison.OrdinalIgnoreCase)).Slug;
    }

    private static async Task WaitUntilAsync(Func<bool> condition)
    {
        var deadline = DateTime.UtcNow.AddSeconds(5);
        while (!condition())
        {
            Assert.True(DateTime.UtcNow < deadline, "Condition not met in time.");
            await Task.Delay(10);
        }
    }

    private sealed class FixedViewer(ViewerContext viewer) : INoeBlazorViewerAccessor
    {
        public ValueTask<ViewerContext?> GetViewerAsync(CancellationToken ct = default) => ValueTask.FromResult<ViewerContext?>(viewer);
    }

    private sealed class ManualClock(DateTimeOffset now) : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = now;

        public override DateTimeOffset GetUtcNow() => Now;
    }

    private sealed class RecordingStore : INoeUiStateStore
    {
        private int _saves;

        public ConcurrentDictionary<NoeUiStateKey, string> Saved { get; } = new();

        public int SaveCount => Volatile.Read(ref _saves);

        public bool Failing { get; set; }

        public string? Load(NoeUiStateKey key) => Saved.TryGetValue(key, out var json) ? json : null;

        public void Save(NoeUiStateKey key, string payloadJson)
        {
            if (Failing)
                throw new IOException("database is locked");
            Interlocked.Increment(ref _saves);
            Saved[key] = payloadJson;
        }

        public void Delete(NoeUiStateKey key) => Saved.TryRemove(key, out _);
    }

    private sealed class ThrowingStore : INoeUiStateStore
    {
        public string? Load(NoeUiStateKey key) => throw new IOException("disk gone");

        public void Save(NoeUiStateKey key, string payloadJson) => throw new IOException("disk gone");

        public void Delete(NoeUiStateKey key) => throw new IOException("disk gone");
    }
}
