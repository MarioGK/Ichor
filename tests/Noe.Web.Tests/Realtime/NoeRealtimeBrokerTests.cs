using System.Net;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Connections.Features;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.SignalR;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Ui;
using Noe.Contracts.Policy;
using Noe.Contracts.Queues;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Realtime;
using Noe.Web.Streaming;

namespace Noe.Web.Tests.Realtime;

public sealed class NoeRealtimeBrokerTests
{
    private static readonly TimeSpan Wait = TimeSpan.FromSeconds(10);
    private static readonly WorkspaceId W1 = new("ws-rt-one");
    private static readonly WorkspaceId W2 = new("ws-rt-two");
    private static readonly WorkspaceId W3 = new("ws-rt-three");
    private static readonly UserId Alice = new("usr-rt-alice");
    private static readonly UserId Bob = new("usr-rt-bob");
    private static readonly ProjectId P1 = new("prj-rt-one");
    private static readonly ThreadId ThreadA = new("thr-rt-a");
    private static readonly ThreadId ThreadB = new("thr-rt-b");

    private static CancellationToken Ct => CancellationToken.None;

    // ---------------------------------------------------------------- broker

    [Fact]
    public async Task SubscriptionNeverSeesAnotherWorkspace()
    {
        var stream = new InMemoryNoeEventStream();
        await using var broker = new NoeRealtimeBroker(stream);
        await using var one = await broker.SubscribeAsync(new(W1, Alice, P1, ThreadA), Ct);
        await using var two = await broker.SubscribeAsync(new(W2, Bob, P1, ThreadA), Ct);

        for (int i = 0; i < 5; i++)
        {
            await AppendAsync(stream, W2, "card.upsert", $$"""{"i":{{i}}}""");
            await AppendAsync(stream, W2, NoeStreamKinds.TokenDelta, Delta(ThreadA, "b1", "leak"), ThreadA);
            await broker.PublishLocalAsync(Local(W2, "work_item.updated"), Ct);
        }

        await AppendAsync(stream, W1, "card.upsert", """{"mine":true}""");
        await broker.PublishLocalAsync(Local(W1, "bot.soul.captured"), Ct);

        // Committed and in-process events are separate origins: each is ordered, not ordered against each other.
        var mine = await ReadAsync(one, 2);
        Assert.All(mine, e => Assert.Equal(W1, e.WorkspaceId));
        Assert.Equal(["bot.soul.captured", "card.upsert"], mine.Select(e => e.EventName).Order());
        await AssertQuietAsync(one);

        var theirs = await ReadAsync(two, 15);
        Assert.All(theirs, e => Assert.Equal(W2, e.WorkspaceId));
    }

    /// <summary>A private aside goes to its author's topic. Teammates in the same workspace and thread must not receive it.</summary>
    [Fact]
    public async Task EventsOnAUserTopicOnlyReachThatUser_LiveAndOnReplay()
    {
        var stream = new InMemoryNoeEventStream();
        await using var broker = new NoeRealtimeBroker(stream);
        await using var alice = await broker.SubscribeAsync(new(W1, Alice, P1, ThreadA), Ct);
        await using var bob = await broker.SubscribeAsync(new(W1, Bob, P1, ThreadA), Ct);

        async Task Aside(string kind) => await stream.AppendAsync(new StreamAppend(NoeTopics.User(Alice), W1, kind,
            Delta(ThreadA, "aside", "private"), DateTimeOffset.UtcNow, P1, ThreadA), Ct);
        var first = await AppendAsync(stream, W1, "card.upsert", """{"n":1}""");
        await Aside(NoeStreamKinds.MessageCreated);
        await Aside("card.upsert");
        await AppendAsync(stream, W1, "card.upsert", """{"n":2}""");

        Assert.Equal(4, (await ReadAsync(alice, 4)).Count);
        Assert.All(await ReadAsync(bob, 2), e => Assert.DoesNotContain("private", e.PayloadJson, StringComparison.Ordinal));
        await AssertQuietAsync(bob);

        await using var reconnected = await broker.SubscribeAsync(new(W1, Bob, P1, ThreadA, first), Ct);
        Assert.DoesNotContain("private", Assert.Single(await ReadAsync(reconnected, 1)).PayloadJson, StringComparison.Ordinal);
        await AssertQuietAsync(reconnected);
    }

    [Fact]
    public async Task LocalEventClaimingAnotherWorkspaceOnlyReachesThatWorkspace()
    {
        await using var broker = new NoeRealtimeBroker();
        await using var one = await broker.SubscribeAsync(new(W1, Alice), Ct);
        await using var two = await broker.SubscribeAsync(new(W2, Alice), Ct);

        await broker.PublishLocalAsync(Local(W2, "team.catalog.updated"), Ct);

        Assert.Equal("team.catalog.updated", Assert.Single(await ReadAsync(two, 1)).EventName);
        await AssertQuietAsync(one);
    }

    [Fact]
    public async Task FansOutToFiftyConcurrentSubscribersThroughOnePump()
    {
        var stream = new InMemoryNoeEventStream();
        await using var broker = new NoeRealtimeBroker(stream);
        const int subscribers = 50;
        const int events = 40;
        var subs = new List<INoeRealtimeSubscription>();
        for (int i = 0; i < subscribers; i++)
            subs.Add(await broker.SubscribeAsync(new(W1, new UserId($"usr-rt-{i}")), Ct));
        Assert.Equal(1, broker.ActiveWorkspaceCount);
        Assert.Equal(subscribers, broker.ActiveSubscriptionCount);

        var readers = subs.Select(s => ReadAsync(s, events)).ToArray();
        var expected = new List<long>();
        for (int i = 0; i < events; i++)
            expected.Add(await AppendAsync(stream, W1, "needs_you", $$"""{"n":{{i}}}"""));

        foreach (var received in await Task.WhenAll(readers))
            Assert.Equal(expected, received.Select(e => e.Sequence));
        Assert.All(subs, s => Assert.Equal(expected[^1], s.LastSequence));

        foreach (var sub in subs)
            await sub.DisposeAsync();
        Assert.Equal(0, broker.ActiveSubscriptionCount);
        Assert.Equal(0, broker.ActiveWorkspaceCount);
    }

    [Fact]
    public async Task TokenDeltaBurstsForOneBlockAreCoalescedAndStayOrdered()
    {
        var stream = new InMemoryNoeEventStream();
        await using var broker = new NoeRealtimeBroker(stream);
        await using var sub = await broker.SubscribeAsync(new(W1, Alice, P1, ThreadA), Ct);

        var expected = new StringBuilder();
        long last = 0;
        for (int i = 0; i < 200; i++)
        {
            string piece = $"t{i} ";
            expected.Append(piece);
            last = await AppendAsync(stream, W1, NoeStreamKinds.TokenDelta, Delta(ThreadA, "b1", piece), ThreadA, P1);
        }

        long final = await AppendAsync(stream, W1, NoeStreamKinds.BlockFinal, """{"threadId":"thr-rt-a","blockId":"b1","markdown":"done"}""", ThreadA, P1);

        var received = await ReadUntilAsync(sub, e => e.EventName == NoeStreamKinds.BlockFinal);
        var deltas = received.Where(e => e.EventName == NoeStreamKinds.TokenDelta).ToList();
        Assert.InRange(deltas.Count, 1, 20); // 200 deltas collapse into a handful of frames
        Assert.Equal(expected.ToString(), string.Concat(deltas.Select(e => Payload(e).GetProperty("text").GetString())));
        Assert.Equal(200, deltas.Sum(e => Payload(e).GetProperty("count").GetInt32()));
        Assert.Equal(last, deltas[^1].Sequence);
        Assert.Equal(final, received[^1].Sequence);
        Assert.True(deltas.Zip(deltas.Skip(1)).All(p => p.First.Sequence < p.Second.Sequence));
    }

    [Fact]
    public async Task DeltasForDifferentBlocksAreNotMergedTogether()
    {
        await using var broker = new NoeRealtimeBroker();
        await using var sub = await broker.SubscribeAsync(new(W1, Alice, null, ThreadA), Ct);

        await broker.PublishLocalAsync(Local(W1, NoeStreamKinds.TokenDelta, Delta(ThreadA, "b1", "one"), ThreadA), Ct);
        await broker.PublishLocalAsync(Local(W1, NoeStreamKinds.TokenDelta, Delta(ThreadA, "b2", "two"), ThreadA), Ct);
        await broker.PublishLocalAsync(Local(W1, NoeStreamKinds.TokenDelta, Delta(ThreadA, "b2", "three"), ThreadA), Ct);

        var received = await ReadAsync(sub, 2);
        Assert.Equal("one", Payload(received[0]).GetProperty("text").GetString());
        Assert.Equal("twothree", Payload(received[1]).GetProperty("text").GetString());
        Assert.Equal("b2", Payload(received[1]).GetProperty("blockId").GetString());
    }

    [Fact]
    public async Task ThreadScopedEventsOnlyReachTheFocusedThreadButWorkspaceEventsReachEveryone()
    {
        await using var broker = new NoeRealtimeBroker();
        await using var focused = await broker.SubscribeAsync(new(W1, Alice, P1, ThreadA), Ct);
        await using var sidebar = await broker.SubscribeAsync(new(W1, Bob), Ct);

        await broker.PublishLocalAsync(Local(W1, NoeStreamKinds.MessageCreated, """{"threadId":"thr-rt-b"}""", ThreadB), Ct);
        await broker.PublishLocalAsync(Local(W1, "turn.completed", """{"threadId":"thr-rt-a"}""", ThreadA), Ct);
        // A thread-scoped event without a ThreadId column is routed by its payload.
        await broker.PublishLocalAsync(Local(W1, NoeStreamKinds.BlockFinal, """{"threadId":"thr-rt-a","blockId":"b1","markdown":"x"}"""), Ct);
        await broker.PublishLocalAsync(Local(W1, "work_item.heartbeat"), Ct);
        await broker.PublishLocalAsync(Local(W1, "presence"), Ct);

        Assert.Equal(["turn.completed", NoeStreamKinds.BlockFinal, "work_item.heartbeat", "presence"], (await ReadAsync(focused, 4)).Select(e => e.EventName));
        Assert.Equal(["work_item.heartbeat", "presence"], (await ReadAsync(sidebar, 2)).Select(e => e.EventName));
        await AssertQuietAsync(focused);
        await AssertQuietAsync(sidebar);
    }

    [Fact]
    public async Task UpdateFocusRetargetsThreadEventsInstantly()
    {
        var stream = new InMemoryNoeEventStream();
        await using var broker = new NoeRealtimeBroker(stream);
        await using var sub = await broker.SubscribeAsync(new(W1, Alice, P1, ThreadA), Ct);

        await AppendAsync(stream, W1, NoeStreamKinds.MessageCreated, """{"threadId":"thr-rt-a"}""", ThreadA, P1);
        Assert.Equal(ThreadA, Assert.Single(await ReadAsync(sub, 1)).ThreadId);

        await sub.UpdateFocusAsync(P1, ThreadB, Ct);
        await AppendAsync(stream, W1, NoeStreamKinds.MessageCreated, """{"threadId":"thr-rt-a"}""", ThreadA, P1);
        await AppendAsync(stream, W1, NoeStreamKinds.MessageCreated, """{"threadId":"thr-rt-b"}""", ThreadB, P1);
        await AppendAsync(stream, W1, "needs_you", "{}");

        var received = await ReadAsync(sub, 2);
        Assert.Equal(ThreadB, received[0].ThreadId);
        Assert.Equal("needs_you", received[1].EventName);

        await sub.UpdateFocusAsync(null, null, Ct);
        await AppendAsync(stream, W1, NoeStreamKinds.MessageCreated, """{"threadId":"thr-rt-b"}""", ThreadB, P1);
        await AppendAsync(stream, W1, "presence", "{}");
        Assert.Equal("presence", Assert.Single(await ReadAsync(sub, 1)).EventName);
    }

    [Fact]
    public async Task SlowConsumerIsResetWithResyncWhileOthersKeepUp()
    {
        await using var broker = new NoeRealtimeBroker();
        await using var slow = await broker.SubscribeAsync(new(W1, Alice), Ct);
        await using var fast = await broker.SubscribeAsync(new(W1, Bob), Ct);
        const int total = 1_500;
        var fastEvents = new List<NoeRealtimeEvent>();
        int fastCount = 0;
        var fastReader = Task.Run(async () =>
        {
            await foreach (var evt in fast.ReadAllAsync(Ct))
            {
                fastEvents.Add(evt);
                if (Interlocked.Increment(ref fastCount) == total)
                    return;
            }
        }, Ct);

        for (int i = 0; i < total; i++)
        {
            await broker.PublishLocalAsync(Local(W1, "work_item.heartbeat", $$"""{"i":{{i}}}"""), Ct);
            if (i % 128 == 127)
                await WaitForAsync(() => Volatile.Read(ref fastCount) > i); // a live tab keeps up; the stalled one never reads
        }

        await fastReader.WaitAsync(Wait, Ct);
        Assert.Equal(Enumerable.Range(0, total), fastEvents.Select(e => Payload(e).GetProperty("i").GetInt32()));

        // The stalled tab holds at most one channel's worth, led by a resync instead of the dropped backlog.
        var backlog = await DrainAsync(slow);
        Assert.InRange(backlog.Count, 1, 512);
        Assert.Contains(backlog, e => e.EventName == NoeRealtimeBroker.ResyncEventName);
        var resync = backlog.Last(e => e.EventName == NoeRealtimeBroker.ResyncEventName);
        Assert.Equal("slow_consumer", Payload(resync).GetProperty("reason").GetString());
        Assert.Equal(W1, resync.WorkspaceId);
        int after = backlog.IndexOf(resync);
        Assert.Equal(total - 1, Payload(backlog[^1]).GetProperty("i").GetInt32());
        Assert.True(backlog.Count - after - 1 < 512);
    }

    [Fact]
    public async Task LocalSequencesNeverCollideWithStreamSequencesOrMoveTheResumeCursor()
    {
        var stream = new InMemoryNoeEventStream();
        await using var broker = new NoeRealtimeBroker(stream);
        await using var sub = await broker.SubscribeAsync(new(W1, Alice), Ct);

        long committed = await AppendAsync(stream, W1, "card.upsert", "{}");
        Assert.Equal(committed, Assert.Single(await ReadAsync(sub, 1)).Sequence);
        await broker.PublishLocalAsync(Local(W1, "work_item.updated") with { Sequence = committed }, Ct);
        await broker.PublishLocalAsync(Local(W1, "work_item.updated"), Ct);

        var received = await ReadAsync(sub, 2);
        Assert.True(NoeRealtimeBroker.IsLocalSequence(received[0].Sequence));
        Assert.True(received[1].Sequence > received[0].Sequence);
        Assert.Equal(committed, sub.LastSequence);
        Assert.Equal(committed, broker.CurrentHeadSequence);
    }

    [Fact]
    public async Task FirstSubscriberReplaysFromSequenceThenJoinsTheLiveTail()
    {
        var stream = new InMemoryNoeEventStream();
        var seqs = new List<long>();
        for (int i = 0; i < 10; i++)
            seqs.Add(await AppendAsync(stream, W1, "card.upsert", $$"""{"i":{{i}}}"""));
        await AppendAsync(stream, W2, "card.upsert", "{}");

        await using var broker = new NoeRealtimeBroker(stream);
        await using var sub = await broker.SubscribeAsync(new(W1, Alice, FromSequence: seqs[3]), Ct);
        long live = await AppendAsync(stream, W1, "card.upsert", """{"live":true}""");

        var received = await ReadAsync(sub, 7);
        Assert.Equal([.. seqs.Skip(4), live], received.Select(e => e.Sequence));
        await AssertQuietAsync(sub);
    }

    [Fact]
    public async Task ReconnectWhileOtherTabsAreLiveReplaysWithoutGapsOrDuplicates()
    {
        var stream = new InMemoryNoeEventStream();
        await using var broker = new NoeRealtimeBroker(stream);
        await using var other = await broker.SubscribeAsync(new(W1, Bob), Ct);
        var seqs = new List<long>();
        for (int i = 0; i < 10; i++)
            seqs.Add(await AppendAsync(stream, W1, "card.upsert", $$"""{"i":{{i}}}"""));
        await ReadAsync(other, 10); // the shared pump is past all ten

        await using var reconnect = await broker.SubscribeAsync(new(W1, Alice, FromSequence: seqs[2]), Ct);
        long live = await AppendAsync(stream, W1, "card.upsert", """{"live":true}""");

        var received = await ReadAsync(reconnect, 8);
        Assert.Equal([.. seqs.Skip(3), live], received.Select(e => e.Sequence));
        await AssertQuietAsync(reconnect);
        Assert.Equal(1, broker.ActiveWorkspaceCount);
    }

    [Fact]
    public async Task ReplayBehindTheRetentionFloorEmitsResync()
    {
        var stream = new InMemoryNoeEventStream(capacity: 20);
        for (int i = 0; i < 100; i++)
            await AppendAsync(stream, W1, "card.upsert", "{}");
        Assert.True(stream.RetentionFloor > 2);

        await using var broker = new NoeRealtimeBroker(stream);
        await using var sub = await broker.SubscribeAsync(new(W1, Alice, FromSequence: 1), Ct);

        var first = Assert.Single(await ReadAsync(sub, 1));
        Assert.Equal(NoeRealtimeBroker.ResyncEventName, first.EventName);
        Assert.Equal("behind_retention_floor", Payload(first).GetProperty("reason").GetString());
    }

    [Fact]
    public async Task ResumeCursorAheadOfTheServerEmitsResync()
    {
        var stream = new InMemoryNoeEventStream();
        await AppendAsync(stream, W1, "card.upsert", "{}");
        await using var broker = new NoeRealtimeBroker(stream);
        await using var sub = await broker.SubscribeAsync(new(W1, Alice, FromSequence: 9_999), Ct);

        var first = Assert.Single(await ReadAsync(sub, 1));
        Assert.Equal(NoeRealtimeBroker.ResyncEventName, first.EventName);
        Assert.Equal("cursor_ahead", Payload(first).GetProperty("reason").GetString());

        long live = await AppendAsync(stream, W1, "card.upsert", "{}");
        Assert.Equal(live, Assert.Single(await ReadAsync(sub, 1)).Sequence);
    }

    [Fact]
    public async Task StopEndsReadersAndRefusesNewSubscriptions()
    {
        var stream = new InMemoryNoeEventStream();
        var broker = new NoeRealtimeBroker(stream);
        await ((IHostedService)broker).StartAsync(Ct);
        var sub = await broker.SubscribeAsync(new(W1, Alice), Ct);
        var reader = DrainUntilCompleteAsync(sub);

        await broker.DisposeAsync();

        await reader.WaitAsync(Wait, Ct);
        await Assert.ThrowsAsync<ObjectDisposedException>(async () => await broker.SubscribeAsync(new(W1, Alice), Ct));
        await sub.DisposeAsync();
    }

    [Fact]
    public void AddNoeRealtimeRegistersOneSharedBroker()
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSingleton<Noe.Abstractions.Queues.IEventStream>(new InMemoryNoeEventStream());
        services.AddNoeRealtime(o => o.ChannelCapacity = 64);
        services.AddNoeRealtime();
        using var provider = services.BuildServiceProvider();

        var broker = provider.GetRequiredService<NoeRealtimeBroker>();
        Assert.Same(broker, provider.GetRequiredService<INoeRealtimeBroker>());
        Assert.Single(provider.GetServices<IHostedService>().OfType<NoeRealtimeBroker>());
        Assert.Equal("/hubs/noe", provider.GetRequiredService<IOptions<NoeRealtimeOptions>>().Value.HubPath);
        using var scope = provider.CreateScope();
        Assert.NotNull(scope.ServiceProvider.GetRequiredService<NoeCircuitContext>());
    }

    // ---------------------------------------------------------------- circuit context

    [Fact]
    public async Task CircuitCapturesAuthenticatedViewerFromTheRequest()
    {
        var identity = await IdentityAsync();
        var circuit = identity.Circuit();

        var viewer = await circuit.CaptureAsync(identity.Request(Alice, W1, identity.AliceSession, theme: "light"), Ct);

        Assert.NotNull(viewer);
        Assert.Equal(Alice, viewer.UserId);
        Assert.Equal(W1, viewer.WorkspaceId);
        Assert.Equal(WorkspaceRole.Owner, viewer.Role);
        Assert.Equal("Alice", viewer.DisplayName);
        Assert.Equal("light", circuit.Theme);
        Assert.True(circuit.IsInstanceAdmin);
        Assert.False(circuit.IsDemo);
        Assert.Equal(identity.AliceSession, circuit.SessionId);
        Assert.Equal(viewer, await circuit.RefreshAndValidateAsync(Ct));
    }

    [Fact]
    public async Task CircuitFailsClosedForeverOnceTheSessionIsRevoked()
    {
        var identity = await IdentityAsync();
        var circuit = identity.Circuit();
        Assert.NotNull(await circuit.CaptureAsync(identity.Request(Alice, W1, identity.AliceSession), Ct));
        ViewerContext? changed = new(Alice, "x", "x", W1, WorkspaceRole.Owner);
        circuit.Changed += v => changed = v;

        await identity.MutateSessionAsync(identity.AliceSession, s => s with { RevokedAt = DateTimeOffset.UtcNow });

        Assert.Null(await circuit.RefreshAndValidateAsync(Ct));
        Assert.True(circuit.IsRevoked);
        Assert.False(circuit.IsAuthenticated);
        Assert.Null(changed);

        // Un-revoking the row (or a new request) never resurrects this circuit.
        await identity.MutateSessionAsync(identity.AliceSession, s => s with { RevokedAt = null });
        Assert.Null(await circuit.RefreshAndValidateAsync(Ct));
        Assert.Null(await circuit.CaptureAsync(identity.Request(Alice, W1, identity.AliceSession), Ct));
        Assert.Null(await circuit.SwitchWorkspaceAsync(W2, Ct));
    }

    [Fact]
    public async Task CircuitFailsClosedWhenTheMemberIsRemovedOrTheSessionExpires()
    {
        var identity = await IdentityAsync();
        var removed = identity.Circuit();
        Assert.NotNull(await removed.CaptureAsync(identity.Request(Bob, W1, identity.BobSession), Ct));
        await identity.Store.ExecuteAsync(tx =>
        {
            tx.PutMember(tx.FindMember(W1, Bob)! with { RemovedAt = DateTimeOffset.UtcNow });
            return true;
        }, Ct);
        Assert.Null(await removed.RefreshAndValidateAsync(Ct));

        var expired = identity.Circuit();
        Assert.NotNull(await expired.CaptureAsync(identity.Request(Alice, W1, identity.AliceSession), Ct));
        await identity.MutateSessionAsync(identity.AliceSession, s => s with { ExpiresAt = DateTimeOffset.UtcNow.AddMinutes(-1) });
        Assert.Null(await expired.RefreshAndValidateAsync(Ct));
    }

    [Fact]
    public async Task CircuitRejectsRequestsWithoutAViewerOrForAForeignWorkspace()
    {
        var identity = await IdentityAsync();

        Assert.Null(await identity.Circuit().CaptureAsync(new DefaultHttpContext(), Ct));
        Assert.Null(await identity.Circuit().CaptureAsync(identity.Request(Bob, W2, identity.BobSession), Ct)); // not a member
        Assert.Null(await identity.Circuit().CaptureAsync(identity.Request(Alice, W1, identity.BobSession), Ct)); // someone else's session
        Assert.Null(await identity.Circuit().CaptureAsync(identity.Request(Alice, W1, SessionId.New()), Ct)); // unknown session
    }

    [Fact]
    public async Task CircuitSwitchesTeamsOnlyAfterValidatingMembership()
    {
        var identity = await IdentityAsync();
        var circuit = identity.Circuit();
        Assert.NotNull(await circuit.CaptureAsync(identity.Request(Alice, W1, identity.AliceSession), Ct));
        Assert.Equal([W1, W2], (await circuit.ListWorkspacesAsync(Ct)).Select(w => w.WorkspaceId).Order());

        var switched = await circuit.SwitchWorkspaceAsync(W2, Ct);
        Assert.NotNull(switched);
        Assert.Equal(W2, circuit.WorkspaceId);
        Assert.Equal(WorkspaceRole.Viewer, switched.Role);
        Assert.Equal(W2, circuit.CreateSubscriptionFilter(P1, ThreadA, 5).WorkspaceId);

        Assert.Null(await circuit.SwitchWorkspaceAsync(W3, Ct)); // exists, but Alice is no member
        Assert.Equal(W2, circuit.WorkspaceId);
        Assert.False(circuit.IsRevoked);
    }

    [Fact]
    public async Task DemoViewerIsOnlyGrantedOnLoopbackWithDemoModeOn()
    {
        var services = new ServiceCollection();
        services.AddOptions<NoeWebOptions>().Configure(o => o.AllowAnonymousLocalViewer = true);
        services.AddOptions<NoeRealtimeOptions>().Configure(o =>
        {
            o.DemoUserId = Alice.Value;
            o.DemoWorkspaceId = W1.Value;
        });
        using var provider = services.BuildServiceProvider();

        var local = new DefaultHttpContext();
        local.Connection.RemoteIpAddress = IPAddress.Loopback;
        var demo = new NoeCircuitContext(provider);
        var viewer = await demo.CaptureAsync(local, Ct);
        Assert.NotNull(viewer);
        Assert.True(demo.IsDemo);
        Assert.Equal(W1, viewer.WorkspaceId);
        Assert.Equal(viewer, await demo.RefreshAndValidateAsync(Ct));
        Assert.Null(await demo.SwitchWorkspaceAsync(W2, Ct));

        var remote = new DefaultHttpContext();
        remote.Connection.RemoteIpAddress = IPAddress.Parse("203.0.113.7");
        Assert.Null(await new NoeCircuitContext(provider).CaptureAsync(remote, Ct));

        using var off = new ServiceCollection().BuildServiceProvider();
        Assert.Null(await new NoeCircuitContext(off).CaptureAsync(local, Ct));
    }

    // ---------------------------------------------------------------- hub

    [Fact]
    public async Task HubRejectsUnauthenticatedConnections()
    {
        var identity = await IdentityAsync();
        await using var broker = new NoeRealtimeBroker();
        var context = new TestHubCallerContext(new DefaultHttpContext());
        using var hub = Hub(broker, identity, context);

        var error = await Assert.ThrowsAsync<HubException>(hub.OnConnectedAsync);
        Assert.Equal("unauthorized", error.Message);
        Assert.True(context.Aborted);
        Assert.Throws<HubException>(() => hub.Heartbeat());
        await Assert.ThrowsAsync<HubException>(() => hub.SetFocus(null, null));
    }

    [Fact]
    public async Task HubStreamsTheViewersWorkspaceAndRetargetsFocus()
    {
        var identity = await IdentityAsync();
        var stream = new InMemoryNoeEventStream();
        await using var broker = new NoeRealtimeBroker(stream);
        var context = new TestHubCallerContext(identity.Request(Alice, W1, identity.AliceSession));
        using var hub = Hub(broker, identity, context);
        await hub.OnConnectedAsync();
        Assert.False(context.Aborted);

        using var cts = CancellationTokenSource.CreateLinkedTokenSource(Ct);
        await using var events = hub.StreamEvents(null, P1.Value, ThreadA.Value, cts.Token).GetAsyncEnumerator(cts.Token);
        var first = events.MoveNextAsync().AsTask(); // starts the stream and subscribes
        await WaitForAsync(() => broker.ActiveSubscriptionCount == 1);

        await AppendAsync(stream, W2, "card.upsert", "{}");
        long mine = await AppendAsync(stream, W1, NoeStreamKinds.MessageCreated, """{"threadId":"thr-rt-a"}""", ThreadA, P1);
        Assert.True(await first.WaitAsync(Wait, Ct));
        Assert.Equal(mine, events.Current.Sequence);

        var beat = hub.Heartbeat();
        Assert.Equal(mine, beat.HeadSequence);
        Assert.Equal(mine, beat.LastSequence);
        Assert.NotNull(beat.SubscriptionId);

        await hub.SetFocus(P1.Value, ThreadB.Value);
        await AppendAsync(stream, W1, NoeStreamKinds.MessageCreated, """{"threadId":"thr-rt-a"}""", ThreadA, P1);
        long b = await AppendAsync(stream, W1, NoeStreamKinds.MessageCreated, """{"threadId":"thr-rt-b"}""", ThreadB, P1);
        Assert.True(await events.MoveNextAsync().AsTask().WaitAsync(Wait, Ct));
        Assert.Equal(b, events.Current.Sequence);

        await hub.OnDisconnectedAsync(null);
        Assert.False(await events.MoveNextAsync().AsTask().WaitAsync(Wait, Ct)); // the subscription was disposed
        Assert.Equal(0, broker.ActiveSubscriptionCount);
    }

    [Fact]
    public async Task HubStreamAbortsWhenTheSessionIsRevokedMidStream()
    {
        var identity = await IdentityAsync();
        await using var broker = new NoeRealtimeBroker();
        var context = new TestHubCallerContext(identity.Request(Alice, W1, identity.AliceSession));
        using var hub = Hub(broker, identity, context, revalidate: TimeSpan.FromMilliseconds(50));
        await hub.OnConnectedAsync();

        var reading = Task.Run(async () =>
        {
            await foreach (var _ in hub.StreamEvents(null, null, null, Ct))
            {
            }
        }, Ct);
        await WaitForAsync(() => broker.ActiveSubscriptionCount == 1);

        await identity.MutateSessionAsync(identity.AliceSession, s => s with { RevokedAt = DateTimeOffset.UtcNow });

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => reading.WaitAsync(Wait, Ct));
        Assert.True(context.Aborted);
        await WaitForAsync(() => broker.ActiveSubscriptionCount == 0);
        await Assert.ThrowsAsync<HubException>(() => hub.SetFocus(null, null));
    }

    [Fact]
    public async Task HubReplaysFromTheClientsResumeCursor()
    {
        var identity = await IdentityAsync();
        var stream = new InMemoryNoeEventStream();
        var seqs = new List<long>();
        for (int i = 0; i < 5; i++)
            seqs.Add(await AppendAsync(stream, W1, "needs_you", "{}"));
        await using var broker = new NoeRealtimeBroker(stream);
        var context = new TestHubCallerContext(identity.Request(Alice, W1, identity.AliceSession));
        using var hub = Hub(broker, identity, context);
        await hub.OnConnectedAsync();

        var received = new List<long>();
        await foreach (var evt in hub.StreamEvents(seqs[1], null, null, Ct))
        {
            received.Add(evt.Sequence);
            if (received.Count == 3)
                break;
        }

        Assert.Equal(seqs.Skip(2), received);
        await WaitForAsync(() => broker.ActiveSubscriptionCount == 0);
    }

    // ---------------------------------------------------------------- helpers

    private static NoeRealtimeHub Hub(NoeRealtimeBroker broker, Identity identity, HubCallerContext context, TimeSpan? revalidate = null) =>
        new(broker, identity.Circuit(), TimeProvider.System, Options.Create(new NoeRealtimeOptions { RevalidateInterval = revalidate ?? TimeSpan.FromMinutes(5) }))
        {
            Context = context,
        };

    private static string Delta(ThreadId thread, string block, string text) =>
        JsonSerializer.Serialize(new { threadId = thread.Value, blockId = block, text, count = 1 });

    private static NoeRealtimeEvent Local(WorkspaceId workspace, string name, string payload = "{}", ThreadId? thread = null) =>
        new(0, name, workspace, null, thread, payload, default);

    private static JsonElement Payload(NoeRealtimeEvent evt) => JsonDocument.Parse(evt.PayloadJson).RootElement;

    private static ValueTask<long> AppendAsync(
        InMemoryNoeEventStream stream,
        WorkspaceId workspace,
        string kind,
        string payload,
        ThreadId? thread = null,
        ProjectId? project = null) =>
        stream.AppendAsync(new StreamAppend(new TopicKey($"ws:{workspace.Value}"), workspace, kind, payload, DateTimeOffset.UtcNow, project, thread), Ct);

    private static async Task<List<NoeRealtimeEvent>> ReadAsync(INoeRealtimeSubscription sub, int count)
    {
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(Ct);
        cts.CancelAfter(Wait);
        var list = new List<NoeRealtimeEvent>(count);
        await foreach (var evt in sub.ReadAllAsync(cts.Token))
        {
            list.Add(evt);
            if (list.Count == count)
                break;
        }

        return list;
    }

    private static async Task<List<NoeRealtimeEvent>> ReadUntilAsync(INoeRealtimeSubscription sub, Func<NoeRealtimeEvent, bool> stop)
    {
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(Ct);
        cts.CancelAfter(Wait);
        var list = new List<NoeRealtimeEvent>();
        await foreach (var evt in sub.ReadAllAsync(cts.Token))
        {
            list.Add(evt);
            if (stop(evt))
                break;
        }

        return list;
    }

    /// <summary>Everything currently queued (no new event for 200 ms).</summary>
    private static async Task<List<NoeRealtimeEvent>> DrainAsync(INoeRealtimeSubscription sub)
    {
        var list = new List<NoeRealtimeEvent>();
        using var quiet = new CancellationTokenSource(TimeSpan.FromMilliseconds(200));
        try
        {
            await foreach (var evt in sub.ReadAllAsync(quiet.Token))
            {
                list.Add(evt);
                quiet.CancelAfter(TimeSpan.FromMilliseconds(200));
            }
        }
        catch (OperationCanceledException)
        {
        }

        return list;
    }

    private static async Task DrainUntilCompleteAsync(INoeRealtimeSubscription sub)
    {
        await foreach (var _ in sub.ReadAllAsync(Ct))
        {
        }
    }

    private static async Task AssertQuietAsync(INoeRealtimeSubscription sub)
    {
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(Ct);
        cts.CancelAfter(TimeSpan.FromMilliseconds(150));
        try
        {
            await foreach (var evt in sub.ReadAllAsync(cts.Token))
                Assert.Fail($"Unexpected {evt.EventName} #{evt.Sequence} in {evt.WorkspaceId}.");
        }
        catch (OperationCanceledException) when (!Ct.IsCancellationRequested)
        {
        }
    }

    private static async Task WaitForAsync(Func<bool> condition)
    {
        var deadline = DateTime.UtcNow + Wait;
        while (!condition())
        {
            Assert.True(DateTime.UtcNow < deadline, "Condition not reached in time.");
            await Task.Delay(10, Ct);
        }
    }

    private static async Task<Identity> IdentityAsync()
    {
        var store = new InMemoryIdentityStore();
        var now = DateTimeOffset.UtcNow;
        var aliceSession = SessionId.New();
        var bobSession = SessionId.New();
        await store.ExecuteAsync(tx =>
        {
            tx.PutWorkspace(new(W1, "One", Alice, "#112233", now));
            tx.PutWorkspace(new(W2, "Two", Alice, "#112233", now));
            tx.PutWorkspace(new(W3, "Three", Bob, "#112233", now));
            tx.PutUser(new(new(Alice, "Alice", "alice", "#112233", now), null, IsInstanceAdmin: true));
            tx.PutUser(new(new(Bob, "Bob", "bob", "#112233", now), null));
            tx.PutMember(new(W1, Alice, WorkspaceRole.Owner, null, now));
            tx.PutMember(new(W2, Alice, WorkspaceRole.Viewer, null, now));
            tx.PutMember(new(W1, Bob, WorkspaceRole.Collaborator, null, now));
            tx.PutMember(new(W3, Bob, WorkspaceRole.Owner, null, now));
            foreach (var (sid, user) in new[] { (aliceSession, Alice), (bobSession, Bob) })
            {
                tx.PutSession(new(
                    new(sid, user, "device-" + user.Value, now, now, now.AddHours(1), Sha256Digest.New()),
                    Sha256Digest.New(),
                    now.AddHours(2)));
            }

            return true;
        }, Ct);

        var services = new ServiceCollection();
        services.AddSingleton<IIdentityStore>(store);
        services.AddOptions<NoeWebOptions>();
        return new Identity(store, services.BuildServiceProvider(), aliceSession, bobSession);
    }

    private sealed record Identity(IIdentityStore Store, IServiceProvider Services, SessionId AliceSession, SessionId BobSession)
    {
        public NoeCircuitContext Circuit() => new(Services);

        public HttpContext Request(UserId user, WorkspaceId workspace, SessionId session, string? theme = null)
        {
            var http = new DefaultHttpContext
            {
                User = new ClaimsPrincipal(new ClaimsIdentity(
                    [
                        new Claim(ClaimTypes.NameIdentifier, user.Value),
                        new Claim("noe:workspace", workspace.Value),
                        new Claim("noe:session_id", session.Value),
                    ],
                    "test")),
            };
            http.Connection.RemoteIpAddress = IPAddress.Parse("198.51.100.4");
            if (theme is not null)
                http.Request.Headers.Cookie = $"{NoeCircuitContext.ThemeCookieName}={theme}";
            return http;
        }

        public Task MutateSessionAsync(SessionId id, Func<DeviceSession, DeviceSession> change) =>
            Store.ExecuteAsync(tx =>
            {
                var record = tx.FindSession(id)!;
                tx.PutSession(record with { Session = change(record.Session) });
                return true;
            }, Ct).AsTask();
    }

    private sealed class TestHubCallerContext : HubCallerContext, IHttpContextFeature
    {
        private readonly CancellationTokenSource _aborted = new();
        private readonly FeatureCollection _features = new();

        public TestHubCallerContext(HttpContext http)
        {
            HttpContext = http;
            _features.Set<IHttpContextFeature>(this);
        }

        public HttpContext? HttpContext { get; set; }

        public bool Aborted { get; private set; }

        public override string ConnectionId { get; } = "conn-" + Guid.NewGuid().ToString("N");

        public override string? UserIdentifier => null;

        public override ClaimsPrincipal? User => HttpContext?.User;

        public override IDictionary<object, object?> Items { get; } = new Dictionary<object, object?>();

        public override IFeatureCollection Features => _features;

        public override CancellationToken ConnectionAborted => _aborted.Token;

        public override void Abort()
        {
            Aborted = true;
            _aborted.Cancel();
        }
    }
}
