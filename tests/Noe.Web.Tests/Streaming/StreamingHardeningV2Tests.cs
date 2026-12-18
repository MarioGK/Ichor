using System.Net;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using NSubstitute;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Primitives;
using Noe.Web.Components.Domain;
using Noe.Web.Components.Models;
using Noe.Web.Pages.Chat;
using Noe.Web.Pages.Pane;
using Noe.Web.Projections;
using Noe.Web.Sse;
using Noe.Web.Streaming;
using Noe.Web.Tests.Components;

namespace Noe.Web.Tests.Streaming;

public sealed class StreamingHardeningV2Tests
{
    private static readonly TimeSpan Timeout = TimeSpan.FromSeconds(5);
    private static TaskCompletionSource Signal() => new(TaskCreationOptions.RunContinuationsAsynchronously);

    [Fact]
    public async Task M1_LastWaiterRetiresRenderBeforeCancellationCompletes()
    {
        var cache = new SharedSseFrameCache(2, 1024);
        var key = new SseFrameKey(3, "block");
        var cancelled = Signal();
        var release = Signal();
        using var cts = new CancellationTokenSource();
        var first = cache.GetOrRenderAsync(key, async token =>
        {
            using var registration = token.Register(() => cancelled.TrySetResult());
            await release.Task;
            token.ThrowIfCancellationRequested();
            return "old"u8.ToArray();
        }, cts.Token).AsTask();

        await cts.CancelAsync();
        await cancelled.Task.WaitAsync(Timeout);
        var replacement = cache.GetOrRenderAsync(key, _ => ValueTask.FromResult<ReadOnlyMemory<byte>>("new"u8.ToArray()), default);
        release.SetResult();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => first);
        Assert.Equal("new", Encoding.UTF8.GetString((await replacement).Span));
        Assert.Equal(2, cache.Renders);
    }

    [Fact]
    public async Task H4_InFlightPrefixAndKeyStayReservedThroughRepeatedFailures()
    {
        var entered = Signal();
        var release = Signal();
        int attempts = 0;
        List<string> sent = [];
        await using var tail = new TailDeltaCoalescer(async (flush, ct) =>
        {
            if (++attempts <= 3)
            {
                entered.TrySetResult();
                await release.Task.WaitAsync(ct);
                throw new IOException();
            }
            sent.Add(flush.Text);
        }, null, 5, 1, new ManualTimeProvider());

        tail.Add("t", null, "abc");
        var flush = tail.FlushAllAsync().AsTask();
        await entered.Task.WaitAsync(Timeout);
        tail.Add("t", null, "d");
        using var cancel = new CancellationTokenSource();
        var full = tail.AddAsync("t", null, "xy", ct: cancel.Token).AsTask();
        var other = tail.AddAsync("other", null, "z", ct: cancel.Token).AsTask();
        Assert.False(full.IsCompleted);
        Assert.False(other.IsCompleted);
        await cancel.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => full);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => other);
        release.SetResult();
        await Assert.ThrowsAsync<IOException>(() => flush);
        for (int i = 0; i < 2; i++)
        {
            await Assert.ThrowsAsync<IOException>(() => tail.AddAsync("t", null, "xy").AsTask());
            Assert.Equal(1, tail.PendingCount);
            Assert.Equal(4, tail.PendingChars);
        }
        await tail.FlushAllAsync();
        Assert.Equal(["abcd"], sent);
    }

    [Fact]
    public async Task H5_TimerRearmsOverdueWorkAfterAwaitingSink()
    {
        var time = new ManualTimeProvider();
        var entered = Signal();
        var release = Signal();
        var done = Signal();
        await using var tail = new TailDeltaCoalescer(async (flush, ct) =>
        {
            if (flush.Text == "first")
            {
                entered.SetResult();
                await release.Task.WaitAsync(ct);
            }
            else
                done.SetResult();
        }, timeProvider: time);

        tail.Add("one", null, "first");
        time.Advance(tail.Window);
        await entered.Task.WaitAsync(Timeout);
        tail.Add("two", null, "next");
        time.Advance(tail.Window);
        release.SetResult();
        await AppTestHost.WaitUntilAsync(() =>
        {
            time.Advance(TimeSpan.Zero);
            return done.Task.IsCompleted;
        }, "the second deadline fires without another producer", Timeout);
    }

    [Fact]
    public async Task H6_ReentrantFullChunkIsRejectedWithoutDeadlockOrPartialAppend()
    {
        TailDeltaCoalescer? tail = null;
        tail = new TailDeltaCoalescer((_, _) =>
        {
            Assert.Throws<InvalidOperationException>(() => tail!.Add("other", null, "full"));
            return ValueTask.CompletedTask;
        }, null, 4, 2, new ManualTimeProvider());
        await using var lifetime = tail;
        await Task.Run(() => tail.Add("thread", null, "full")).WaitAsync(Timeout);
        Assert.Equal(0, tail.PendingCount);
    }

    [Fact]
    public async Task H6_ShutdownReleasesProducerEvenWhenSinkIgnoresCancellation()
    {
        var entered = Signal();
        var release = Signal();
        var tail = new TailDeltaCoalescer(async (_, _) =>
        {
            entered.TrySetResult();
            await release.Task;
        }, null, 4, 1, new ManualTimeProvider());
        var add = tail.AddAsync("thread", null, "full").AsTask();
        await entered.Task.WaitAsync(Timeout);
        try
        {
            await tail.DisposeAsync().AsTask().WaitAsync(Timeout);
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => add.WaitAsync(Timeout));
        }
        finally
        {
            release.SetResult();
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task H6_SynchronousSinkCannotTrapOverflowProducer(bool dispose)
    {
        var entered = Signal();
        using var release = new ManualResetEventSlim();
        using var cancel = new CancellationTokenSource();
        int attempts = 0;
        await using var tail = new TailDeltaCoalescer((_, _) =>
        {
            if (Interlocked.Increment(ref attempts) == 1)
            {
                entered.SetResult();
                release.Wait(Timeout + Timeout);
                if (!dispose)
                    throw new IOException("Late failure after cancellation");
            }
            return ValueTask.CompletedTask;
        }, null, 4, 1, new ManualTimeProvider());

        // Keep the test driver free even if AddAsync blocks before returning its ValueTask.
        var add = Task.Run(() => tail.AddAsync("t", null, "full", ct: cancel.Token).AsTask());
        Task? retry = null;
        try
        {
            await entered.Task.WaitAsync(Timeout);
            if (dispose)
                await tail.DisposeAsync().AsTask().WaitAsync(Timeout);
            else
                await cancel.CancelAsync();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => add.WaitAsync(Timeout));
            Assert.Equal(4, tail.PendingChars);
            if (!dispose)
            {
                retry = tail.FlushAllAsync().AsTask();
                await Assert.ThrowsAsync<TimeoutException>(() => retry.WaitAsync(TimeSpan.FromMilliseconds(100)));
                Assert.Equal(1, Volatile.Read(ref attempts));
            }
        }
        finally
        {
            release.Set();
        }
        if (retry is not null)
            await retry.WaitAsync(Timeout);
        await AppTestHost.WaitUntilAsync(() => tail.PendingCount == 0, "the blocked delivery settles", Timeout);
        Assert.Equal(dispose ? 1 : 2, attempts);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task M2_FailedSuffixPrecedesEarlierDeadlineOnTimerAndExplicitRetry(bool timer)
    {
        var time = new ManualTimeProvider();
        var entered = Signal();
        var release = Signal();
        List<string> calls = [];
        await using var tail = new TailDeltaCoalescer(async (flush, _) =>
        {
            calls.Add(flush.Text);
            if (calls.Count == 1)
            {
                entered.SetResult();
                await release.Task;
                throw new IOException();
            }
        }, timeProvider: time);
        tail.Add("t", "numbered", "first");
        tail.Add("t", null, "second");
        var flush = tail.FlushAllAsync().AsTask();
        await entered.Task.WaitAsync(Timeout);
        tail.Add("new", null, "third");
        time.Advance(tail.Window / 2);
        release.SetResult();
        await Assert.ThrowsAsync<IOException>(() => flush);
        time.Advance(tail.Window / 2);
        Assert.Equal(["first"], calls);
        if (timer)
        {
            time.Advance(tail.Window / 2);
            await AppTestHost.WaitUntilAsync(() => tail.PendingCount == 0, "the timer retry completes", Timeout);
        }
        else
            await tail.FlushAllAsync();
        Assert.Equal(["first", "first", "second", "third"], calls);
    }

    [Fact]
    public async Task M2_RepeatedFailureKeepsTargetedRetryAheadOfExpandedBatch()
    {
        List<string> attempts = [];
        await using var tail = new TailDeltaCoalescer((flush, _) =>
        {
            attempts.Add(flush.Text);
            if (attempts.Count <= 2)
                throw new IOException();
            return ValueTask.CompletedTask;
        }, timeProvider: new ManualTimeProvider());
        tail.Add("t", "unrelated", "other");
        tail.Add("t", "closing", "retry");
        await Assert.ThrowsAsync<IOException>(() => tail.FlushAsync("t", "closing").AsTask());
        await Assert.ThrowsAsync<IOException>(() => tail.FlushAllAsync().AsTask());
        await tail.FlushAllAsync();
        Assert.Equal(["retry", "retry", "retry", "other"], attempts);
    }

    [Fact]
    public async Task L1_BothProducerPathsKeepSurrogatePairsInOneFrame()
    {
        List<string> chunks = [];
        await using var tail = new TailDeltaCoalescer((flush, _) =>
        {
            chunks.Add(flush.Text);
            return ValueTask.CompletedTask;
        }, null, 3, 1, new ManualTimeProvider());
        tail.Add("t", null, "ab😀x");
        await tail.AddAsync("t", null, "cd😀y");
        await tail.FlushAllAsync();
        Assert.Equal(["ab", "😀x", "cd", "😀y"], chunks);
    }

    [Fact]
    public async Task M3_BadgeFailureReservesDistinctKeyAndKeepsNewerCounters()
    {
        var entered = Signal();
        var release = Signal();
        BadgeSignalFlush? delivered = null;
        await using var badges = new BadgeSignalCoalescer(async (flush, ct) =>
        {
            if (entered.TrySetResult())
            {
                await release.Task.WaitAsync(ct);
                throw new IOException();
            }
            delivered = flush;
        }, timeProvider: new ManualTimeProvider());

        var badge = new SwarmBadge(1, 0, 0, 0, 0);
        badges.Update("first", badge);
        badges.Update("replaced", badge);
        var flush = badges.FlushAsync().AsTask();
        await entered.Task.WaitAsync(Timeout);
        badges.Update("replaced", badge with { Done = 2 });
        for (int i = 2; i < BadgeSignalCoalescer.MaxPendingThreads; i++)
            badges.Update($"t{i}", badge);
        using var cancel = new CancellationTokenSource();
        var waiting = badges.UpdateAsync("over-limit", badge, ct: cancel.Token).AsTask();
        Assert.False(waiting.IsCompleted);
        await cancel.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => waiting);
        release.SetResult();
        await Assert.ThrowsAsync<IOException>(() => flush);
        Assert.Equal(BadgeSignalCoalescer.MaxPendingThreads, badges.PendingCount);
        await badges.FlushAsync();
        Assert.NotNull(delivered);
        Assert.Equal(badge, delivered.Swarm["first"]);
        Assert.Equal(2, delivered.Swarm["replaced"].Done);
        Assert.Equal(BadgeSignalCoalescer.MaxPendingThreads + 1, delivered.UpdateCount);
    }

    [Fact]
    public async Task M4_M5_DistinctScopesNeverMergeAndSuccessfulWorkspacesAreAcknowledged()
    {
        var events = Substitute.For<IEventStream>();
        var other = new WorkspaceId("ws-other");
        bool fail = true;
        List<StreamAppend> sent = [];
        events.AppendAsync(Arg.Any<StreamAppend>(), Arg.Any<CancellationToken>()).Returns(call =>
        {
            var append = call.Arg<StreamAppend>();
            if (append.Kind == NoeStreamKinds.SwarmStatus && append.WorkspaceId == other && fail)
            {
                fail = false;
                throw new IOException();
            }
            sent.Add(append);
            return ValueTask.FromResult((long)sent.Count);
        });
        await using var publisher = new NoeStreamPublisher(events, Options.Create(new NoeWebStreamingOptions()),
            new ManualTimeProvider(), NullLogger<NoeStreamPublisher>.Instance);
        var scopes = new[] { (SeededIds.Workspace, SeededIds.ProjectNoe), (other, SeededIds.ProjectNoe),
            (other, SeededIds.ProjectTerrascale) };
        int index = 0;
        foreach (var (ws, project) in scopes)
        {
            await publisher.AppendDeltaAsync(ws, project, SeededIds.ThreadNoeBot, null, $"part{++index}");
            await publisher.UpdateSwarmAsync(ws, project, SeededIds.ThreadNoeBot, new SwarmBadge(index, 0, 0, 0, 0));
        }
        await publisher.Tail.FlushAllAsync();
        await Assert.ThrowsAsync<IOException>(() => publisher.Badges.FlushAsync().AsTask());
        Assert.Equal(2, publisher.Badges.PendingCount);
        await publisher.Badges.FlushAsync();
        Assert.Equal(6, sent.Count);
        for (int i = 0; i < scopes.Length; i++)
        {
            var (ws, project) = scopes[i];
            var entries = sent.Where(e => e.WorkspaceId == ws && e.ProjectId == project).ToArray();
            Assert.Equal(2, entries.Length);
            Assert.Contains($"part{i + 1}", entries[0].PayloadJson, StringComparison.Ordinal);
            Assert.Contains($"\"done\":{i + 1}", entries[1].PayloadJson, StringComparison.Ordinal);
        }
    }

    [Fact]
    public async Task M5_FinalizeOnlyFlushesTheMatchingScope()
    {
        var events = new InMemoryNoeEventStream();
        await using var publisher = new NoeStreamPublisher(events, Options.Create(new NoeWebStreamingOptions()),
            new ManualTimeProvider(), NullLogger<NoeStreamPublisher>.Instance);
        var thread = SeededIds.ThreadNoeBot;
        var workspace = SeededIds.Workspace;
        publisher.AppendDelta(workspace, SeededIds.ProjectTerrascale, thread, "block", "other");
        publisher.AppendDelta(workspace, SeededIds.ProjectNoe, thread, "block", "matching");
        await publisher.FinalizeBlockAsync(workspace, SeededIds.ProjectNoe, thread, "block", "final");
        Assert.Equal(1, publisher.Tail.PendingCount);
        var entries = events.Snapshot();
        Assert.Equal([NoeStreamKinds.TokenDelta, NoeStreamKinds.BlockFinal], entries.Select(static e => e.Kind));
        Assert.All(entries, e => Assert.Equal(SeededIds.ProjectNoe, e.ProjectId));
    }

    [Fact]
    public async Task M5_FailedWorkspaceRetryDoesNotBlockAnotherWorkspaceFinalizingTheSameBlock()
    {
        var events = Substitute.For<IEventStream>();
        var other = new WorkspaceId("ws-other");
        var thread = SeededIds.ThreadNoeBot;
        var project = SeededIds.ProjectNoe;
        bool failing = true;
        List<StreamAppend> sent = [];
        events.AppendAsync(Arg.Any<StreamAppend>(), Arg.Any<CancellationToken>()).Returns(call =>
        {
            var append = call.Arg<StreamAppend>();
            if (failing && append.WorkspaceId == other)
                throw new IOException();
            sent.Add(append);
            return ValueTask.FromResult((long)sent.Count);
        });
        await using var publisher = new NoeStreamPublisher(events, Options.Create(new NoeWebStreamingOptions()),
            new ManualTimeProvider(), NullLogger<NoeStreamPublisher>.Instance);
        publisher.AppendDelta(other, project, thread, "block", "retry");
        await Assert.ThrowsAsync<IOException>(() => publisher.FinalizeBlockAsync(other, project, thread, "block", "final").AsTask());

        publisher.AppendDelta(SeededIds.Workspace, project, thread, "block", "ready");
        await publisher.FinalizeBlockAsync(SeededIds.Workspace, project, thread, "block", "final");
        Assert.Equal([NoeStreamKinds.TokenDelta, NoeStreamKinds.BlockFinal], sent.Select(static e => e.Kind));
        Assert.All(sent, e => Assert.Equal(SeededIds.Workspace, e.WorkspaceId));
        Assert.Equal(1, publisher.Tail.PendingCount);

        failing = false;
        await publisher.Tail.FlushAllAsync();
        Assert.Equal(other, sent[^1].WorkspaceId);
        Assert.Contains("retry", sent[^1].PayloadJson, StringComparison.Ordinal);
    }

    [Fact]
    public async Task M5_IndependentFailuresKeepTheirBackoffAndRetryOrder()
    {
        List<string> attempts = [];
        await using var tail = new TailDeltaCoalescer((flush, _) =>
        {
            attempts.Add(flush.Text);
            if (attempts.Count <= 2)
                throw new IOException();
            return ValueTask.CompletedTask;
        }, timeProvider: new ManualTimeProvider());
        tail.Add("t", "a", "A");
        tail.Add("t", "b", "B");
        tail.Add("t", "c", "C");
        await Assert.ThrowsAsync<IOException>(() => tail.FlushAsync("t", "b").AsTask());
        await Assert.ThrowsAsync<IOException>(() => tail.FlushAsync("t", "a").AsTask());
        await tail.FlushAsync("t", "c");
        await tail.FlushDueAsync();
        Assert.Equal(["B", "A", "C"], attempts);
        await tail.FlushAllAsync();
        Assert.Equal(["B", "A", "C", "B", "A"], attempts);
    }

    [Fact]
    public async Task H8_L4_AsidesRequireIdentityAndMetadataRequiresMatchingThread()
    {
        var reader = new SeededNoeProjectionReader();
        var thread = SeededIds.ThreadNoeBot;
        var project = SeededIds.ProjectNoe;
        Assert.DoesNotContain(reader.GetThreadTranscript(project, thread, includeAsides: true), b => b.IsAside);
        Assert.DoesNotContain(reader.GetThreadTranscript(project, thread, new UserId("unknown"), true), b => b.IsAside);
        Assert.Contains(reader.GetThreadTranscript(project, thread, SeededIds.UserElena, true), b => b.IsAside);
        reader.AppendMessage(project, thread, "user", "Mario Karaziaki", "owner note", isAside: true);
        Assert.DoesNotContain(reader.GetThreadTranscript(project, thread, SeededIds.UserElena, true),
            b => b.ContentMarkdown == "owner note");

        var context = new PaneThreadContext(thread, "title", NoeBotStatus.Idle, "model", OwnerEpoch.New(),
            Specialist: NoeSpecialistRole.Qa, SandboxName: "private-sandbox", CostUsd: 123.45m, Tokens: 3456,
            Messages: [new NoeMessageModel("aside", "blk", NoeMessageKind.Aside, "Elena Vance", Markdown: "private-text")]);
        var parameters = new Dictionary<string, object?>
        {
            ["ThreadId"] = thread, ["Context"] = context, ["IncludeAsides"] = true,
        };
        async Task<string> Render() => RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<PaneThreadTab>(parameters));
        Assert.DoesNotContain("private-text", await Render(), StringComparison.Ordinal);
        parameters["ViewerLabel"] = "Elena Vance";
        Assert.DoesNotContain("private-text", await Render(), StringComparison.Ordinal);
        parameters["ViewerRole"] = WorkspaceRole.Owner;
        parameters["ViewerLabel"] = " ";
        Assert.DoesNotContain("private-text", await Render(), StringComparison.Ordinal);
        parameters["ViewerLabel"] = "Mario Karaziaki";
        Assert.Contains("private-text", await Render(), StringComparison.Ordinal);
        parameters["ThreadId"] = SeededIds.ThreadNoeSettled;
        string html = await Render();
        Assert.DoesNotContain("private-sandbox", html, StringComparison.Ordinal);
        Assert.DoesNotContain("123.45", html, StringComparison.Ordinal);
        Assert.DoesNotContain("private-text", html, StringComparison.Ordinal);
        Assert.Contains("Project Bot", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task H9_AllAuditMutationsRespectTheLimit()
    {
        var reader = new SeededNoeProjectionReader();
        var request = SeededIds.NeedsYouOpenDecision;
        var actor = SeededIds.UserMario;
        async Task AssertBounded()
        {
            var entries = await reader.GetAuditEntriesAsync(SeededIds.Workspace, int.MaxValue);
            Assert.Equal(SeededNoeProjectionReader.MaxAuditEntries, entries.Count);
        }
        for (int i = 0; i < SeededNoeProjectionReader.MaxAuditEntries / 2; i++)
        {
            Assert.True(reader.TryClaimNeedsYou(request, actor, out _, out _));
            Assert.True(reader.TryReleaseNeedsYou(request, actor, out _, out _));
        }
        await AssertBounded();
        Assert.True(reader.TryClaimNeedsYou(request, actor, out _, out _));
        await AssertBounded();
        Assert.True(reader.TryTriageFinding(SeededIds.FindingOpen, FindingTriage.Resolved, actor, out _));
        await AssertBounded();
        Assert.True(reader.RevokeShareLink(SeededIds.DemoShareSnapshot));
        await AssertBounded();
    }

    [Fact]
    public async Task M11_AppendsAreAboveEverySeedAndRespectExclusiveHistoryCutoffs()
    {
        var reader = new SeededNoeProjectionReader();
        var project = SeededIds.ProjectNoe;
        var thread = SeededIds.ThreadNoeSettled;
        var edge = await reader.GetChatPageAsync(SeededIds.ProjectEdgeProxy, SeededIds.ThreadEdgeProxyBot);
        var next = reader.AppendMessage(project, thread, "user", "Mario", "later");
        Assert.True(next.Seq > edge!.Blocks[^1].Seq);
        var older = await reader.GetChatPageAsync(project, thread, beforeSeq: 150);
        Assert.Empty(older!.Blocks);
        older = await reader.GetChatPageAsync(project, thread, beforeSeq: next.Seq);
        Assert.Equal([201L, 202L], older!.Blocks.Select(static b => b.Seq));
    }

    [Fact]
    public async Task M12_L2_GlobalPaletteOmitsUnqualifiedShareAndChatBindsZeroCountByProject()
    {
        var reader = new SeededNoeProjectionReader();
        var groups = ProjectionViewModelMapper.ToPaletteGroups(await reader.SearchCommandPaletteAsync(SeededIds.Workspace, "Actions"));
        string palette = await RazorTestHarness.RenderAsync<NoeCommandPalette>(new Dictionary<string, object?> { ["Groups"] = groups });
        Assert.DoesNotContain("/cmd/share/create", palette, StringComparison.Ordinal);
        Assert.Contains("/cmd/settings/theme", palette, StringComparison.Ordinal);
        var chat = await reader.GetChatPageAsync(SeededIds.ProjectNoe, SeededIds.ThreadNoeSettled);
        string html = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<ProjectChatView>(
            new Dictionary<string, object?> { ["Chat"] = chat }));
        Assert.Contains("data-text=\"$_needsYou?.byProject?.['noe'] ?? 0\"", html, StringComparison.Ordinal);
        Assert.Contains("/cmd/share/create?threadId=thr-noe-settled-01&project=noe", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task M9_InlineReplacementCannotSelectDrawerCards()
    {
        await using var host = await AppTestHost.StartAsync();
        var payload = new NeedsYouPayload(SeededIds.NeedsYouOpenDecision.Value, "open", 3);
        var frame = await CaptureAsync(host, 1, NoeStreamKinds.NeedsYou,
            JsonSerializer.Serialize(payload, NoeStreamingJsonContext.Default.NeedsYouPayload));
        Assert.Contains("data: selector #needs-you-drawer\n", frame, StringComparison.Ordinal);
        Assert.Contains($"data: selector #messages #ny-{payload.RequestId}\n", frame, StringComparison.Ordinal);
        Assert.DoesNotContain($"data: selector #ny-{payload.RequestId}\n", frame, StringComparison.Ordinal);
    }

    [Fact]
    public async Task L3_StoppingOneTypistLeavesTheOtherUntilBothStop()
    {
        await using var host = await AppTestHost.StartAsync();
        Assert.Contains("Alice is typing", await TypingAsync(host, 1, "Alice", true), StringComparison.Ordinal);
        Assert.Contains("Alice and Bob are typing", await TypingAsync(host, 2, "Bob", true), StringComparison.Ordinal);
        string one = await TypingAsync(host, 3, "Alice", false);
        Assert.Contains("Bob is typing", one, StringComparison.Ordinal);
        Assert.Contains("\"_typing\":{\"thread\":\"Bob\"}", one, StringComparison.Ordinal);
        string none = await TypingAsync(host, 4, "Bob", false);
        Assert.DoesNotContain("is typing", none, StringComparison.Ordinal);
        Assert.Contains("\"_typing\":{\"thread\":null}", none, StringComparison.Ordinal);
        Assert.Contains("\"_presence\":{\"thread\":null}", none, StringComparison.Ordinal);
    }

    [Fact]
    public async Task L3_LateStopAppliesPerUserAndSurvivesReplayAfterFrameEviction()
    {
        await using var host = await AppTestHost.StartAsync();
        await TypingAsync(host, 1, "Alice", true);
        await TypingAsync(host, 3, "Bob", true);
        string stop = await TypingAsync(host, 2, "Alice", false);
        Assert.Contains("Bob is typing", stop, StringComparison.Ordinal);
        Assert.Contains("\"typingBy\":{\"Alice\":null}", stop, StringComparison.Ordinal);

        var cache = host.Services.GetRequiredService<SharedSseFrameCache>();
        cache.Clear();
        string replay = await TypingAsync(host, 1, "Alice", true);
        Assert.Contains("Bob is typing", replay, StringComparison.Ordinal);
        Assert.Contains("\"typingBy\":{\"Alice\":null}", replay, StringComparison.Ordinal);

        await TypingAsync(host, 4, "Bob", false);
        cache.Clear();
        string empty = await TypingAsync(host, 3, "Bob", true);
        Assert.Contains("\"_typing\":{\"thread\":null}", empty, StringComparison.Ordinal);
    }

    [Fact]
    public async Task L3_TypistEvictionResetsTheOldestUserAndRetainsTheNewUser()
    {
        await using var host = await AppTestHost.StartAsync();
        for (int i = 1; i <= 64; i++)
            await TypingAsync(host, i, $"user-{i}", true);
        var signals = ReadSignals(await TypingAsync(host, 65, "user-65", true));
        var users = signals.GetProperty("_presence").GetProperty("thread").GetProperty("typingBy");
        Assert.Equal(JsonValueKind.Null, users.GetProperty("user-1").ValueKind);
        Assert.Equal("user-65", users.GetProperty("user-65").GetString());
        Assert.DoesNotContain("user-1", signals.GetProperty("_typing").GetProperty("thread").GetString()!.Split(", "));
    }

    [Fact]
    public async Task L3_StopHistoryEvictionPreservesActiveAndRecentUserWatermarks()
    {
        await using var host = await AppTestHost.StartAsync();
        await TypingAsync(host, 2, "Alice", true);
        for (int i = 1; i <= 150; i++)
            await TypingAsync(host, 2 * i + 2, $"user-{i}", false);

        string staleStop = await TypingAsync(host, 1, "Alice", false);
        Assert.Contains("Alice is typing", staleStop, StringComparison.Ordinal);
        string staleStart = await TypingAsync(host, 301, "user-150", true);
        Assert.Contains("Alice is typing", staleStart, StringComparison.Ordinal);
    }

    [Fact]
    public async Task L3_ThreadEvictionResetsBothTypingSignals()
    {
        await using var host = await AppTestHost.StartAsync();
        await TypingAsync(host, 1, "Alice", true, "oldest");
        for (int i = 2; i <= 1024; i++)
        {
            string thread = $"thread-{i}";
            await TypingAsync(host, 2 * i, "Bob", true, thread);
            var stop = ReadSignals(await TypingAsync(host, 2 * i + 1, "Bob", false, thread));
            Assert.Equal(JsonValueKind.Null, stop.GetProperty("_presence").GetProperty(thread).ValueKind);
            Assert.Equal(JsonValueKind.Null, stop.GetProperty("_typing").GetProperty(thread).ValueKind);
        }
        var signals = ReadSignals(await TypingAsync(host, 2050, "Bob", true, "newest"));
        var presence = signals.GetProperty("_presence");
        var typing = signals.GetProperty("_typing");
        Assert.Equal(JsonValueKind.Null, presence.GetProperty("oldest").ValueKind);
        Assert.Equal(JsonValueKind.Null, typing.GetProperty("oldest").ValueKind);
        Assert.Equal("Bob", presence.GetProperty("newest").GetProperty("typingBy").GetProperty("Bob").GetString());
        Assert.Equal("Bob", typing.GetProperty("newest").GetString());
    }

    private static Task<string> TypingAsync(AppTestHost host, long seq, string user, bool typing, string thread = "thread") =>
        CaptureAsync(host, seq, NoeStreamKinds.Typing,
            JsonSerializer.Serialize(new TypingPayload(thread, user, user, typing), NoeStreamingJsonContext.Default.TypingPayload));

    private static JsonElement ReadSignals(string frame)
    {
        const string Prefix = "data: signals ";
        string line = frame.Split('\n').Single(l => l.StartsWith(Prefix, StringComparison.Ordinal));
        return JsonElement.Parse(line.AsSpan(Prefix.Length));
    }

    private static async Task<string> CaptureAsync(AppTestHost host, long seq, string kind, string json)
    {
        var writer = host.Services.GetRequiredService<NoeSseFrameWriter>();
        var viewer = new NoeSseViewer(SeededIds.Workspace, SeededIds.UserMario, TopicSet.All);
        var entry = new StreamEntry(seq, NoeTopics.Workspace(SeededIds.Workspace), SeededIds.Workspace, kind, json, DateTimeOffset.UnixEpoch);
        var stream = Substitute.For<IDatastarFrameStream>();
        string frame = string.Empty;
        stream.WriteRawFrameAsync(Arg.Any<ReadOnlyMemory<byte>>(), Arg.Any<long?>(), Arg.Any<CancellationToken>())
            .Returns(call =>
            {
                frame = Encoding.UTF8.GetString(call.Arg<ReadOnlyMemory<byte>>().Span);
                return ValueTask.CompletedTask;
            });
        await writer.WriteAsync(entry, stream, new NoeSseFrameContext(NoeConnectionIds.New(), viewer), default);
        return frame;
    }

    [Fact]
    public async Task B1_FreshSendAndSteerOmitMessageIdAndQueuedPromotionReusesIt()
    {
        await using var host = await AppTestHost.StartAsync();
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        const string Path = "/cmd/threads/thr-noe-bot/messages";
        async Task Post(string body)
        {
            using var result = await host.PostJsonAsync(Path, body);
            Assert.Equal(HttpStatusCode.Accepted, result.StatusCode);
        }
        await Post("""{"clientCommandId":"one","mode":"steer","text":"first"}""");
        await Post("""{"clientCommandId":"two","mode":"send","text":"second"}""");
        await Post("""{"clientCommandId":"three","mode":"queued","text":"third"}""");
        Assert.Equal(2, host.Events.HeadSeq);
        const string Promote = """{"clientCommandId":"three","messageId":"three","mode":"send"}""";
        await Post(Promote);
        await Post(Promote);
        Assert.Equal(3, host.Events.HeadSeq);
    }

    [Fact]
    public void B1_M7_M13_ComposerAndFocusUseTheCommandWireContract()
    {
        var root = new DirectoryInfo(AppContext.BaseDirectory);
        while (root is not null && !File.Exists(Path.Combine(root.FullName, "Noe.slnx")))
            root = root.Parent;
        Assert.NotNull(root);
        var js = Path.Combine(root.FullName, "src", "Noe.Web", "wwwroot", "js");
        string composer = File.ReadAllText(Path.Combine(js, "wc", "noe-composer.js"));
        Assert.DoesNotContain("messageId: commandId,", composer, StringComparison.Ordinal);
        Assert.Contains("messageId: payload.messageId,", composer, StringComparison.Ordinal);
        Assert.Contains("sendNow.disabled = item.status !== \"queued\"", composer, StringComparison.Ordinal);
        Assert.Contains("if (promote && ok)", composer, StringComparison.Ordinal);
        string nav = File.ReadAllText(Path.Combine(js, "noe-nav.js"));
        Assert.Contains("reportFocus(path = location.pathname + location.search)", nav, StringComparison.Ordinal);
        Assert.DoesNotContain("reportFocus(url.pathname);", nav, StringComparison.Ordinal);
    }
}
