using Noe.Web.Tests.Blazor;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Web.Blazor;
using Noe.Web.Blazor.State;
using Noe.Web.Projections.Live;
using NSubstitute;

namespace Noe.Web.Tests.Live;

public sealed partial class ProjectThreadTreeTests
{
    [Fact]
    public async Task BotModelAndEffortSurviveNewCircuitAndApplyToOnlyOneBot()
    {
        Sql("""
            INSERT INTO app_projects VALUES ('ws-a','proj-c','another','Another','/srv/another','#3d9cff','active',1000,1000);
            INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms)
                VALUES ('thr-bot-c','ws-a','proj-c','thr-bot-c','Another Bot','Bot','Idle',1000,1000);
            """);
        TeamModelOptionDto first = new("first", "shared-name", "First model", true, true, false);
        TeamModelOptionDto second = new("second", "shared-name", "Second model", true, false, false);
        TeamModelCatalogSnapshot catalog = new(_ownerA.WorkspaceId, "Team", first.ProviderKey, first.ModelId,
            null, null, [], [first, second], 1);
        var teams = Substitute.For<INoeTeamSubscriptionService>();
        teams.GetTeamCatalogAsync(Arg.Any<ViewerContext>(), Arg.Any<CancellationToken>()).Returns(_ => catalog);
        var dispatcher = Substitute.For<INoeLiveChatDispatcher>();
        dispatcher.IsConfigured.Returns(true);
        dispatcher.DispatchUserMessageAsync(Arg.Any<LiveChatTurnRequest>(), Arg.Any<CancellationToken>()).Returns(new LiveChatDispatchResult(true));
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddNoeLiveProjections(DbPath);
        services.AddSingleton(teams);
        services.AddSingleton(dispatcher);
        services.AddSingleton<INoeBlazorViewerAccessor>(new FixedViewer(_ownerA));
        services.AddNoeBlazorUi().AddBlueprintTestServices();
        await using var provider = services.BuildServiceProvider();
        await using (var scope = provider.CreateAsyncScope())
        {
            var state = scope.ServiceProvider.GetRequiredService<NoeAppState>();
            Assert.True(await state.FocusProjectAsync("noe"));
            Assert.True(await state.ChooseBotModelAsync(state.ProjectScope, second, "High"));
            var original = state.ProjectScope;
            Assert.True(await state.FocusProjectAsync("another"));
            Assert.Equal(first, state.ActiveModel);
            Assert.False(await state.ChooseBotModelAsync(original, second, "Low"));
        }
        await using var next = provider.CreateAsyncScope();
        var resumed = next.ServiceProvider.GetRequiredService<NoeAppState>();
        Assert.True(await resumed.FocusProjectAsync("noe"));
        Assert.Equal(second, resumed.ActiveModel);
        Assert.Equal("high", resumed.BotModel?.Effort);
        Assert.Contains(resumed.Stream, m => m.ContentMarkdown.Contains("Spawning specialist", StringComparison.Ordinal));
        Assert.True((await resumed.SendMessageAsync("Continue reviewing")).Accepted);
        await dispatcher.Received().DispatchUserMessageAsync(Arg.Is<LiveChatTurnRequest>(turn =>
            turn.ThreadId == _botA.Value && turn.ProviderId == "second" && turn.ModelId == "shared-name" &&
            turn.ReasoningEffort == "high"), Arg.Any<CancellationToken>());

        catalog = catalog with { EnabledModels = [first] };
        await resumed.RefreshCatalogAsync();
        Assert.True(resumed.BotModelUnavailable);
        Assert.Null(resumed.ActiveModel);
        Assert.False((await resumed.SendMessageAsync("Do not silently switch providers")).Accepted);
        Assert.False(await resumed.ChooseBotModelAsync(resumed.ProjectScope, second, "medium"));
        Assert.True(await resumed.ChooseBotModelAsync(resumed.ProjectScope, null, "medium"));
        Assert.Equal(first, resumed.ActiveModel);
        Assert.False(resumed.BotModelUnavailable);
    }

    [Fact]
    public async Task BotModelCannotBeSetByViewerOrAcrossWorkspaces()
    {
        var live = new LiveWorkspaceMutator(_store);
        TeamModelOptionDto model = new("one", "small", "Small", true, true, false);
        TeamModelCatalogSnapshot catalog = new(_ownerA.WorkspaceId, "Team", "one", "small",
            null, null, [], [model], 1);
        BotModelChoice choice = new("one", "small", "low");
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() => live.SetBotModelAsync(_viewerA, _botA, choice, catalog, default));
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() => live.SetBotModelAsync(_ownerB, _botB, choice, catalog, default));
        await Assert.ThrowsAsync<KeyNotFoundException>(() => live.SetBotModelAsync(_ownerA, _botB, choice, catalog, default));
        await Assert.ThrowsAsync<LiveCommandException>(() => live.SetBotModelAsync(_ownerA, _botA, choice with { Model = "unknown" }, catalog, default));
        Assert.Null(live.ReadBotModel(_ownerA.WorkspaceId, _botA));
        Assert.Null(live.ReadBotModel(_ownerB.WorkspaceId, _botB));

        // An old Undo cannot overwrite a teammate's more recent change.
        var first = await live.SetBotModelAsync(_ownerA, _botA, choice, catalog, default);
        var newer = await live.SetBotModelAsync(_ownerA, _botA, choice with { Effort = "high" }, catalog, default);
        Assert.Equal(first.Saved, newer.Previous);
        var again = await live.SetBotModelAsync(_ownerA, _botA, choice, catalog, default);
        Assert.NotEqual(first.Saved.Revision, again.Saved.Revision);
        await Assert.ThrowsAsync<LiveCommandException>(() => live.SetBotModelAsync(
            _ownerA, _botA, new(null, null, "medium"), catalog, default, expected: first.Saved));
        Assert.Equal(again.Saved, live.ReadBotModel(_ownerA.WorkspaceId, _botA));
    }
}
