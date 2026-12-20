using Noe.Web.Tests.Blazor;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Web.Blazor;
using Noe.Web.Blazor.Components;
using Noe.Web.Blazor.State;
using Noe.Web.Projections.Live;
using NSubstitute;

namespace Noe.Web.Tests.Live;

public sealed partial class ProjectThreadTreeTests
{
    [Fact]
    public async Task HeldDraftsArePrivateAndPromotionOrDiscardRemovesThem()
    {
        var live = new LiveWorkspaceMutator(_store);
        LiveWorkspaceMutator.Posted Queue(string id, string text) =>
            live.Post(_ownerA, _botA.Value, id, id, "queue", text, false, null, [], true, new());

        var first = Queue("queue-first", "First held draft");
        var second = Queue("queue-second", "Second held draft");
        Assert.Equal(new[] { first.BlockId, second.BlockId }, live.QueuedDrafts(_ownerA, _botA).Select(draft => draft.Id));
        Assert.Empty(live.QueuedDrafts(_ownerB, _botA));
        Assert.Empty(live.QueuedDrafts(_viewerA, _botA));
        Assert.Empty(live.QueuedDrafts(_ownerA, _botB));
        Assert.False(live.Discard(_ownerA with { UserId = _viewerA.UserId }, _botA.Value, first.BlockId));

        await using var services = new ServiceCollection().AddLogging().AddBlueprintTestServices().AddSingleton(live).BuildServiceProvider();
        await using var state = new NoeAppState(services);
        state.UseViewer(_ownerA);
        var html = await RenderAsync<QueuedDrafts>(services, new Dictionary<string, object?>
        {
            [nameof(QueuedDrafts.AppState)] = state,
            [nameof(QueuedDrafts.Thread)] = _botA
        });
        Assert.Contains("First held draft", html, StringComparison.Ordinal);
        Assert.Contains("Send now", html, StringComparison.Ordinal);
        Assert.Contains("Discard", html, StringComparison.Ordinal);
        // Clock-led header and icon actions: edit (pencil), send, discard (trash-2), each named for assistive tech.
        Assert.Contains("#icon-clock", html, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Edit in composer: First held draft\"", html, StringComparison.Ordinal);
        Assert.Contains("data-icon=\"pencil\"", html, StringComparison.Ordinal);
        Assert.Contains("#icon-send", html, StringComparison.Ordinal);
        Assert.Contains("#icon-trash-2", html, StringComparison.Ordinal);
        state.UseViewer(_ownerB);
        Assert.Empty(await RenderAsync<QueuedDrafts>(services, new Dictionary<string, object?>
        {
            [nameof(QueuedDrafts.AppState)] = state,
            [nameof(QueuedDrafts.Thread)] = _botA
        }));
        var reader = new SqliteNoeProjectionReader(_store, services);
        var before = await reader.GetChatPageAsync(_projectA, _botA);
        Assert.NotNull(before);
        Assert.DoesNotContain(before.Blocks, b => b.BlockId == first.BlockId || b.BlockId == second.BlockId);

        var promoted = live.Post(_ownerA, _botA.Value, null, "promote", "send", "", false,
            second.BlockId, [], true, new());
        Assert.Equal("Second held draft", promoted.Text);
        Assert.Throws<LiveCommandException>(() => live.Post(_ownerA, _botA.Value, null, "promote-again", "send",
            "", false, second.BlockId, [], true, new()));
        Assert.Equal(first.BlockId, Assert.Single(live.QueuedDrafts(_ownerA, _botA)).Id);
        Assert.True(live.Discard(_ownerA, _botA.Value, first.BlockId));
        Assert.False(live.Discard(_ownerA, _botA.Value, first.BlockId));
        Assert.Empty(live.QueuedDrafts(_ownerA, _botA));
    }

    [Fact]
    public async Task ComposerQueueStaysOutOfStreamUntilPromotionDispatchesTheSavedTurn()
    {
        var dispatcher = Substitute.For<INoeLiveChatDispatcher>();
        dispatcher.IsConfigured.Returns(true);
        dispatcher.DispatchUserMessageAsync(Arg.Any<LiveChatTurnRequest>(), Arg.Any<CancellationToken>())
            .Returns(new LiveChatDispatchResult(true));

        var services = new ServiceCollection();
        services.AddLogging();
        services.AddNoeLiveProjections(DbPath);
        services.AddSingleton(dispatcher);
        services.AddSingleton<INoeBlazorViewerAccessor>(new FixedViewer(_ownerA));
        services.AddNoeBlazorUi().AddBlueprintTestServices();
        await using var provider = services.BuildServiceProvider();
        var state = provider.GetRequiredService<NoeAppState>();
        Assert.True(await state.FocusProjectAsync("noe"));
        const string text = "This remains a draft until sent.";

        Assert.True((await state.SendMessageAsync(text, mode: "queue",
            turn: new NoeTurnSelection(ReasoningEffort: "high", InteractionMode: "plan"))).Accepted);
        var live = provider.GetRequiredService<LiveWorkspaceMutator>();
        var draft = Assert.Single(live.QueuedDrafts(_ownerA, _botA));
        Assert.DoesNotContain(state.Stream, entry => entry.EntryId == draft.Id);
        await dispatcher.DidNotReceive().DispatchUserMessageAsync(Arg.Any<LiveChatTurnRequest>(), Arg.Any<CancellationToken>());
        Assert.True((await state.SendMessageAsync("", queuedBlockId: draft.Id)).Accepted);
        Assert.Empty(live.QueuedDrafts(_ownerA, _botA));
        Assert.False((await state.SendMessageAsync("", queuedBlockId: draft.Id)).Accepted);
        await dispatcher.Received(1).DispatchUserMessageAsync(Arg.Is<LiveChatTurnRequest>(turn =>
            turn.Text.Contains(text, StringComparison.Ordinal) && turn.ReasoningEffort == "high" &&
            turn.InteractionMode == "plan"), Arg.Any<CancellationToken>());
    }
}
