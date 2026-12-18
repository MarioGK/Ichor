using System.Buffers;
using System.Data.Common;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Components;
using Noe.Abstractions.Events;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Ui;
using Noe.Contracts.Events;
using Noe.Contracts.Queues;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.UnitTests.Contracts;

public sealed class EventUiContractsTests
{
    private static readonly DateTimeOffset FixedTime = new(2026, 12, 18, 19, 30, 0, TimeSpan.Zero);

    [Fact]
    public void PooledHtml_FromString_RoundTripsAndDisposesSafely()
    {
        var html = PooledHtml.FromString("<div id=\"blk-1\">hello ✓</div>");
        Assert.False(html.IsDisposed);
        Assert.Equal("<div id=\"blk-1\">hello ✓</div>", html.ToHtmlString());
        Assert.Equal(Encoding.UTF8.GetByteCount("<div id=\"blk-1\">hello ✓</div>"), html.Length);

        html.Dispose();
        html.Dispose(); // double-dispose must be a no-op

        Assert.True(html.IsDisposed);
        Assert.Throws<ObjectDisposedException>(() => _ = html.Memory);
        Assert.Throws<ObjectDisposedException>(() => _ = html.Span.Length);
        Assert.Throws<ObjectDisposedException>(() => html.ToHtmlString());
    }

    [Fact]
    public void PooledHtml_FromUtf8_AndEmpty_WorkCorrectly()
    {
        var empty = PooledHtml.Empty;
        Assert.Equal(0, empty.Length);
        Assert.Equal(string.Empty, empty.ToHtmlString());
        empty.Dispose();
        Assert.False(empty.IsDisposed); // shared empty singleton stays usable
        Assert.Equal(0, empty.Memory.Length);

        ReadOnlySpan<byte> utf8 = "<span>ok</span>"u8;
        using var pooled = PooledHtml.FromUtf8(utf8);
        Assert.True(pooled.Span.SequenceEqual(utf8));
        Assert.Equal("<span>ok</span>", pooled.ToHtmlString());
    }

    [Fact]
    public void PooledHtml_FromOwner_DisposesUnderlyingOwnerOnce()
    {
        var owner = new TrackingMemoryOwner(32);
        "<b>hi</b>"u8.CopyTo(owner.Memory.Span);

        var html = PooledHtml.FromOwner(owner, 9);
        Assert.Equal("<b>hi</b>", html.ToHtmlString());

        html.Dispose();
        html.Dispose();

        Assert.Equal(1, owner.DisposeCount);
        Assert.True(html.IsDisposed);
    }

    [Fact]
    public void PooledHtml_Rent_ValidatesBounds()
    {
        byte[] buffer = ArrayPool<byte>.Shared.Rent(16);
        try
        {
            Assert.Throws<ArgumentOutOfRangeException>(() => PooledHtml.Rent(buffer, -1));
            Assert.Throws<ArgumentOutOfRangeException>(() => PooledHtml.Rent(buffer, buffer.Length + 1));

            using var html = PooledHtml.Rent(buffer, 4);
            Assert.Equal(4, html.Length);
        }
        catch
        {
            ArrayPool<byte>.Shared.Return(buffer);
            throw;
        }
    }

    [Fact]
    public void TopicSet_MatchesExactAndWildcards()
    {
        var ws = new TopicKey("ws:1");
        var proj1 = new TopicKey("project:alpha");
        var proj2 = new TopicKey("project:beta");
        var thread1 = new TopicKey("thread:t42");
        var projWild = new TopicKey("project:*");

        var set = TopicSet.From(ws, projWild);

        Assert.True(set.Contains(ws));
        Assert.True(set.Contains(projWild));
        Assert.False(set.Contains(proj1));

        Assert.True(set.Matches(ws));
        Assert.True(set.Matches(proj1));
        Assert.True(set.Matches(proj2));
        Assert.False(set.Matches(thread1));

        Assert.True(set.MatchesAny([thread1, proj2]));
        Assert.False(set.MatchesAny([thread1]));

        Assert.True(TopicSet.All.Matches(thread1));
        Assert.True(TopicSet.All.MatchesAny([thread1]));
        Assert.False(TopicSet.All.MatchesAny([]));
        Assert.False(TopicSet.Empty.Matches(ws));

        var expanded = set.Union(TopicSet.From(thread1));
        Assert.True(expanded.Matches(thread1));

        var reduced = expanded.Except(TopicSet.From(ws));
        Assert.False(reduced.Matches(ws));
        Assert.True(reduced.Matches(proj1));

        Assert.Equal(TopicSet.From(projWild, ws), set);
        Assert.Throws<ArgumentException>(() => TopicSet.From(new TopicKey("project:*:sub")));
    }

    [Fact]
    public void PatchElements_ReusesPrimitivesPatchMode()
    {
        using var pooled = PooledHtml.FromString("<div id=\"m\">hi</div>");
        var patch = PatchElements.FromPooled(pooled, "#m", PatchMode.Append, useViewTransition: true);

        Assert.IsType<Noe.Primitives.PatchMode>(patch.Mode);
        Assert.Equal(PatchMode.Append, patch.Mode);
        Assert.Equal("#m", patch.Selector);
        Assert.True(patch.UseViewTransition);
        Assert.Equal("<div id=\"m\">hi</div>", Encoding.UTF8.GetString(patch.Html.Span));

        var fromHtml = PatchElements.FromHtml("<p>x</p>", mode: PatchMode.Outer);
        Assert.Equal(PatchMode.Outer, fromHtml.Mode);
        Assert.Null(fromHtml.Selector);
    }

    [Fact]
    public void QueueContracts_RoundTripJson()
    {
        var queue = new QueueName("events");
        var digest = Sha256Digest.Compute("payload"u8);
        var user = UserId.New();

        var request = new EnqueueRequest
        {
            PayloadJson = "{\"ok\":true}",
            IdempotencyKey = "idem-1",
            OrderingKey = "pr:42",
            Lane = QueueLane.Turns,
            Priority = 5,
            NotBefore = FixedTime,
            MaxAttempts = 6,
            AuthorityTerm = new AuthorityTerm(3),
            ActorUserId = user,
            RunAs = "bot",
            CorrelationId = "corr-1",
            NotifyTopic = new TopicKey("project:alpha")
        };
        RoundTripAssert(request);

        var result = new EnqueueResult(12, 99, queue, QueueLane.Turns, digest, EnqueueStatus.Enqueued);
        RoundTripAssert(result);

        var lease = new QueueLease(
            12, 99, queue, QueueLane.Turns, "{\"ok\":true}", digest,
            Attempt: 1, MaxAttempts: 6, LeaseToken: 7, LeaseOwner: "node-1",
            LeaseExpiresAt: FixedTime.AddSeconds(30), OrderingKey: "pr:42",
            IdempotencyKey: "idem-1", AuthorityTerm: new AuthorityTerm(3), ActorUserId: user);
        RoundTripAssert(lease);

        RoundTripAssert(new ConsumeOptions
        {
            MaxBatch = 32,
            VisibilityTimeout = TimeSpan.FromSeconds(45),
            OwnerId = "worker-a",
            MinBackoff = TimeSpan.FromMilliseconds(250),
            MaxBackoff = TimeSpan.FromSeconds(30)
        });

        RoundTripAssert(new QueueFailure("timeout", "ETIMEDOUT", "downstream slow", TimeSpan.FromSeconds(5)));

        var entry = new StreamEntry(
            101, new TopicKey("thread:t1"), WorkspaceId.New(), "token.delta",
            "{\"text\":\"hi\"}", FixedTime, ProjectId.New(), ThreadId.New(), Revision: 4);
        RoundTripAssert(entry);

        var batch = new StreamBatch([entry], NextSeq: 102, BehindRetentionFloor: false, RetentionFloor: 1);
        var batchCopy = JsonSerializer.Deserialize<StreamBatch>(
            JsonSerializer.Serialize(batch, NoeJsonConventions.Options), NoeJsonConventions.Options)!;
        Assert.Equal(batch.Entries, batchCopy.Entries);
        Assert.Equal(batch.NextSeq, batchCopy.NextSeq);
        Assert.Equal(batch.BehindRetentionFloor, batchCopy.BehindRetentionFloor);
        Assert.Equal(batch.RetentionFloor, batchCopy.RetentionFloor);

        var append = new StreamAppend(
            entry.Topic, entry.WorkspaceId, entry.Kind, entry.PayloadJson,
            entry.CreatedAt, entry.ProjectId, entry.ThreadId, "noe", 55, 4);
        RoundTripAssert(append);
    }

    [Fact]
    public void EventContracts_RoundTripJson()
    {
        var projectId = ProjectId.New();
        var workspaceId = WorkspaceId.New();
        var eventId = EventId.New();
        var handlerId = HandlerId.New();
        var versionId = HandlerVersionId.New();
        var runId = HandlerRunId.New();
        var effectId = EffectId.New();
        var digest = Sha256Digest.Compute("export const meta = {};"u8);

        var envelope = new NoeEventEnvelope(
            eventId,
            "pr.created",
            projectId,
            workspaceId,
            "github",
            FixedTime,
            "corr-1",
            "cause-0",
            "{\"prNumber\":42,\"headSha\":\"abc\"}",
            EventRouting.React,
            OriginEffectId: effectId,
            CausationDepth: 2,
            IsTerminal: false);
        RoundTripAssert(envelope);

        var receipt = new WebhookReceipt(
            WebhookId.New(), "github", "deliv-1", "pull_request", digest,
            "cas/sha256/ab/cd", 1024, FixedTime, SignatureVerified: true, Deduplicated: false,
            EventId: eventId, OriginEffectId: effectId);
        RoundTripAssert(receipt);

        var delivery = new WebhookDelivery(
            receipt.WebhookId, "github", "deliv-1", "pull_request",
            new Dictionary<string, string> { ["X-GitHub-Event"] = "pull_request" },
            "cas/sha256/ab/cd", digest, 1024, FixedTime, "sha256=deadbeef");
        var deliveryCopy = JsonSerializer.Deserialize<WebhookDelivery>(
            JsonSerializer.Serialize(delivery, NoeJsonConventions.Options), NoeJsonConventions.Options)!;
        Assert.Equal(delivery.DeliveryId, deliveryCopy.DeliveryId);
        Assert.Equal("pull_request", deliveryCopy.Headers["X-GitHub-Event"]);

        var descriptor = new EventHandlerDescriptor(
            handlerId, versionId, projectId, "default-pr-flow", 3,
            EventHandlerSource.Repository, EventHandlerStatus.Active, digest,
            ["pr.created", "pr.merged"], ["gates.run", "merge.request"],
            [new EventFilter("/payload/draft", "false")],
            EventRouting.React, TypeChecked: true, ConsecutiveFailures: 0, UpdatedAt: FixedTime);
        var descCopy = JsonSerializer.Deserialize<EventHandlerDescriptor>(
            JsonSerializer.Serialize(descriptor, NoeJsonConventions.Options), NoeJsonConventions.Options)!;
        Assert.Equal(descriptor.Name, descCopy.Name);
        Assert.Equal(descriptor.SubscribedEventTypes, descCopy.SubscribedEventTypes);
        Assert.Equal(descriptor.Filters, descCopy.Filters);

        var runRecord = new EventHandlerRunRecord(
            runId, handlerId, versionId, eventId, projectId,
            EventHandlerRunStatus.Completed, new AuthorityTerm(2),
            HostCallsUsed: 4, CpuMs: 12, WallMs: 90, ResponseBytes: 2048,
            StartedAt: FixedTime, CompletedAt: FixedTime.AddMilliseconds(90));
        RoundTripAssert(runRecord);

        var dryRunReq = new EventDryRunRequest(projectId, "on('pr.created', () => {});", envelope, ["gates.run"]);
        var dryRunRes = new EventDryRunResult(true, digest, true, ["pr.created"], ["gates.run"], [], [], [], 14);
        Assert.Equal(dryRunReq.MaxHostCalls, JsonSerializer.Deserialize<EventDryRunRequest>(
            JsonSerializer.Serialize(dryRunReq, NoeJsonConventions.Options), NoeJsonConventions.Options)!.MaxHostCalls);
        Assert.Equal(dryRunRes.Succeeded, JsonSerializer.Deserialize<EventDryRunResult>(
            JsonSerializer.Serialize(dryRunRes, NoeJsonConventions.Options), NoeJsonConventions.Options)!.Succeeded);

        var replayReq = new EventReplayRequest(runId, eventId, versionId, DryRun: true, Reason: "verify", RequestedBy: UserId.New());
        RoundTripAssert(replayReq);

        var coalesce = new CoalesceRule("pr.checks", TimeSpan.FromSeconds(10), TimeSpan.FromSeconds(120), ["pr.merged", "pr.closed"]);
        var coalesceCopy = JsonSerializer.Deserialize<CoalesceRule>(
            JsonSerializer.Serialize(coalesce, NoeJsonConventions.Options), NoeJsonConventions.Options)!;
        Assert.Equal(coalesce.MaxDelay, coalesceCopy.MaxDelay);
        Assert.Equal(coalesce.TerminalEventTypes, coalesceCopy.TerminalEventTypes);

        var wait = new WaitForSpec("wait-ci", "pr.checks_passed", [new EventFilter("/payload/prNumber", "42")],
            TimeSpan.FromMinutes(30), FixedTime.AddMinutes(30), "ci-wait");
        var waitCopy = JsonSerializer.Deserialize<WaitForSpec>(
            JsonSerializer.Serialize(wait, NoeJsonConventions.Options), NoeJsonConventions.Options)!;
        Assert.Equal(wait.WaitKey, waitCopy.WaitKey);
        Assert.Equal(wait.Filters, waitCopy.Filters);
    }

    [Fact]
    public void UiProjections_RoundTripJson()
    {
        var wsId = WorkspaceId.New();
        var projectId = ProjectId.New();
        var threadId = ThreadId.New();
        var userId = UserId.New();
        var rev = GitRevision.Parse("0123456789abcdef0123456789abcdef01234567");

        var viewer = new ViewerContext(userId, "Mario", "mario", wsId, WorkspaceRole.Owner, Theme: "oled", StepUpActive: true);
        RoundTripAssert(viewer);

        var presence = new PresenceMember(userId, "Mario", null, PresenceState.Typing, projectId, threadId, FixedTime.AddSeconds(5), FixedTime);
        RoundTripAssert(presence);

        var bot = new ProjectBotSummary(projectId, "noe", "Noe", "#22d3ee", threadId, ThreadStatus.Working, 2, 1, 3, false, 10, FixedTime);
        var needsYou = new NeedsYouSummary(RequestId.New(), projectId, "noe", threadId, NeedsYouKind.Approval, NeedsYouState.Open,
            "Approve merge", "Protected path modified", true, null, FixedTime, FixedTime.AddHours(2), 1);
        var sidebar = new SidebarProjection([bot], [needsYou], 2, 0, 1, 2, 10);
        var shell = new ShellProjection(wsId, "Core", 10, sidebar, 1, true, AuthorityMode.AnchorAuthoritative, [presence]);

        var shellCopy = JsonSerializer.Deserialize<ShellProjection>(
            JsonSerializer.Serialize(shell, NoeJsonConventions.Options), NoeJsonConventions.Options)!;
        Assert.Equal(shell.WorkspaceId, shellCopy.WorkspaceId);
        Assert.Equal(shell.Sidebar.Projects[0], shellCopy.Sidebar.Projects[0]);
        Assert.Equal(shell.Sidebar.NeedsYou[0], shellCopy.Sidebar.NeedsYou[0]);
        Assert.Equal(shell.OnlineMembers[0], shellCopy.OnlineMembers[0]);

        var block = new MessageBlockProjection("blk-1", 1, "assistant", "Noe", "done", "<p>done</p>", false, false, true, FixedTime, 1);
        var crew = new CrewMemberSummary(threadId, "qa", "QA", "deepseek-v4.1-flash", ThreadStatus.Working, 3, 2, 0, FixedTime);
        var swarm = new SwarmSummary("sw-1", threadId, "coding", 6, 2, 4, 0, 183402, 0.041m, FixedTime);
        var pow = new PowSummary(PowId.New(), RoundKey.New(), 42, rev, VerificationState.Verified, 5, 5, 0, 0, false, true, FixedTime);
        var sidePane = new SidePaneProjection("pow", "Proof of Work", pow, ["src/Noe.Contracts/Ui/ProjectionContracts.cs"], [crew], 3);
        var chat = new ChatPageProjection(projectId, "noe", threadId, "C06", ThreadKind.Bot, ThreadStatus.Working,
            ThreadVisibility.Active, new OwnerEpoch(1), [block], [crew], [swarm], pow, sidePane, 1, 3, false);
        var chatCopy = JsonSerializer.Deserialize<ChatPageProjection>(
            JsonSerializer.Serialize(chat, NoeJsonConventions.Options), NoeJsonConventions.Options)!;
        Assert.Equal(chat.LatestPow, chatCopy.LatestPow);
        Assert.Equal(chat.Blocks[0], chatCopy.Blocks[0]);
        Assert.Equal(chat.Swarms[0], chatCopy.Swarms[0]);

        var sandbox = new SandboxSummaryProjection(
            SandboxId.New(), SandboxExternalId.New(), "pool-a", SandboxPoolType.Default,
            SandboxState.Running, GuestReadinessStage.ExecutionReady, 4, 16, 40, "private", 3, false, null, FixedTime);
        var sandboxes = new SandboxesPageProjection([sandbox], 15.36m, 100m, 1, 2, 4);
        Assert.Equal(sandbox, JsonSerializer.Deserialize<SandboxesPageProjection>(
            JsonSerializer.Serialize(sandboxes, NoeJsonConventions.Options), NoeJsonConventions.Options)!.Sandboxes[0]);

        var tile = new RecoverabilityTileProjection("uncertain_effects", "Uncertain effects", "0", "All settled", TileHealth.Healthy, UpdatedAt: FixedTime);
        RoundTripAssert(tile);

        var eventsPage = new EventsPageProjection(
            projectId,
            [new EventHandlerDescriptorSummary(HandlerId.New(), HandlerVersionId.New(), "default-pr-flow", 3,
                EventHandlerSource.Repository, EventHandlerStatus.Active, true, 0, 4, FixedTime)],
            [new RecentEventSummary(EventId.New(), "pr.created", "github", EventRouting.React, "PR #42", FixedTime)],
            0, 0, 5);
        var eventsCopy = JsonSerializer.Deserialize<EventsPageProjection>(
            JsonSerializer.Serialize(eventsPage, NoeJsonConventions.Options), NoeJsonConventions.Options)!;
        Assert.Equal(eventsPage.Handlers[0], eventsCopy.Handlers[0]);
        Assert.Equal(eventsPage.RecentEvents[0], eventsCopy.RecentEvents[0]);

        var settings = new SettingsPageProjection(wsId, "Core", AuthorityMode.AnchorAuthoritative, true, false, [".github/workflows/**"], "oled", 2, 4, 3, 2, 6);
        var settingsCopy = JsonSerializer.Deserialize<SettingsPageProjection>(
            JsonSerializer.Serialize(settings, NoeJsonConventions.Options), NoeJsonConventions.Options)!;
        Assert.Equal(settings.DefaultProtectedPaths, settingsCopy.DefaultProtectedPaths);

        var analytics = new AnalyticsPageProjection(FixedTime.AddDays(-7), FixedTime, 120, 40, 35, 100000, 50000, 4.25m, 11.5, [new AnalyticsSeriesPoint("Mon", 0.7m)], 7);
        var analyticsCopy = JsonSerializer.Deserialize<AnalyticsPageProjection>(
            JsonSerializer.Serialize(analytics, NoeJsonConventions.Options), NoeJsonConventions.Options)!;
        Assert.Equal(analytics.CostSeries[0], analyticsCopy.CostSeries[0]);

        RoundTripAssert(new AuditEntryProjection("aud-1", wsId, userId, "bot", "merge.execute", "pr:42", "ok", new AuthorityTerm(1), FixedTime));

        var snapshot = new ShareSnapshotProjection(ShareSnapshotId.New(), wsId, projectId, threadId, "Share", [block], FixedTime, FixedTime.AddDays(7), false);
        Assert.Equal(snapshot.Blocks[0], JsonSerializer.Deserialize<ShareSnapshotProjection>(
            JsonSerializer.Serialize(snapshot, NoeJsonConventions.Options), NoeJsonConventions.Options)!.Blocks[0]);

        RoundTripAssert(new CommandPaletteItem("cmd-1", "Go to Sandboxes", "Navigation", "g s", "/sandboxes", Icon: "box"));
    }

    [Fact]
    public void AbstractionInterfaces_ExposeExpectedSignatures()
    {
        // Compile-time verification of exact contract signatures across all three areas.
        Assert.NotNull(typeof(IWriteUnit).GetProperty(nameof(IWriteUnit.Connection)));
        Assert.NotNull(typeof(IWriteUnit).GetProperty(nameof(IWriteUnit.Transaction)));
        Assert.NotNull(typeof(IWriteUnit).GetProperty(nameof(IWriteUnit.PostCommitCommitSeq)));
        Assert.NotNull(typeof(IWriteUnit).GetMethod(nameof(IWriteUnit.RegisterPostCommitTopic), [typeof(TopicKey)]));
        Assert.NotNull(typeof(IStreamWriteUnit).GetProperty(nameof(IStreamWriteUnit.Connection)));
        Assert.NotNull(typeof(IStreamWriteUnit).GetProperty(nameof(IStreamWriteUnit.Transaction)));
        Assert.NotNull(typeof(IStreamWriteUnit).GetMethod(nameof(IStreamWriteUnit.RegisterPostCommitTopic), [typeof(TopicKey)]));
        Assert.Equal(typeof(DbConnection), typeof(IWriteUnit).GetProperty(nameof(IWriteUnit.Connection))!.PropertyType);
        Assert.Equal(typeof(DbTransaction), typeof(IWriteUnit).GetProperty(nameof(IWriteUnit.Transaction))!.PropertyType);

        Assert.NotNull(typeof(ISqliteWriteExecutor).GetMethod(nameof(ISqliteWriteExecutor.ExecuteAsync)));
        Assert.NotNull(typeof(IStreamWriteExecutor).GetMethod(nameof(IStreamWriteExecutor.ExecuteAsync)));

        Assert.NotNull(typeof(INoeQueue).GetMethod(nameof(INoeQueue.EnqueueAsync)));
        Assert.NotNull(typeof(INoeQueue).GetMethod(nameof(INoeQueue.EnqueueBatchAsync)));
        Assert.NotNull(typeof(INoeQueue).GetMethod(nameof(INoeQueue.Enqueue), [typeof(IWriteUnit), typeof(QueueName), typeof(EnqueueRequest)]));
        Assert.NotNull(typeof(INoeQueue).GetMethod(nameof(INoeQueue.DequeueAsync)));
        Assert.NotNull(typeof(INoeQueue).GetMethod(nameof(INoeQueue.ConsumeAsync)));
        Assert.NotNull(typeof(INoeQueue).GetMethod(nameof(INoeQueue.AckAsync)));
        Assert.NotNull(typeof(INoeQueue).GetMethod(nameof(INoeQueue.NackAsync)));
        Assert.NotNull(typeof(INoeQueue).GetMethod(nameof(INoeQueue.ExtendAsync)));
        Assert.NotNull(typeof(INoeQueue).GetMethod(nameof(INoeQueue.CancelByKeyAsync)));

        Assert.NotNull(typeof(IEventStream).GetProperty(nameof(IEventStream.RetentionFloor)));
        Assert.NotNull(typeof(IEventStream).GetMethod(nameof(IEventStream.Append), [typeof(IStreamWriteUnit), typeof(StreamAppend)]));
        Assert.NotNull(typeof(IEventStream).GetMethod(nameof(IEventStream.AppendAsync)));
        Assert.NotNull(typeof(IEventStream).GetMethod(nameof(IEventStream.SubscribeAsync)));

        Assert.NotNull(typeof(ICommitNotifier).GetMethod(nameof(ICommitNotifier.Publish)));
        Assert.NotNull(typeof(ICommitNotifier).GetMethod(nameof(ICommitNotifier.WaitAsync)));

        Assert.NotNull(typeof(IEventBus).GetMethod(nameof(IEventBus.PublishAsync)));
        Assert.NotNull(typeof(IEventHandlerRuntime).GetMethod(nameof(IEventHandlerRuntime.DryRunAsync)));
        Assert.NotNull(typeof(IWebhookIngress).GetMethod(nameof(IWebhookIngress.IngestAsync)));
        Assert.NotNull(typeof(IGitHubAppClient).GetMethod(nameof(IGitHubAppClient.MergePullRequestAsync)));

        var renderAsync = typeof(IRazorFragmentRenderer).GetMethod(nameof(IRazorFragmentRenderer.RenderAsync));
        var renderBuf = typeof(IRazorFragmentRenderer).GetMethod(nameof(IRazorFragmentRenderer.RenderToBufferAsync));
        Assert.NotNull(renderAsync);
        Assert.NotNull(renderBuf);
        Assert.Equal([typeof(IComponent)], renderAsync!.GetGenericArguments()[0].GetGenericParameterConstraints());
        Assert.Equal([typeof(IComponent)], renderBuf!.GetGenericArguments()[0].GetGenericParameterConstraints());

        var patchComponent = typeof(IDatastarStream)
            .GetMethods()
            .Single(m => m.Name == nameof(IDatastarStream.PatchElementsAsync) && m.IsGenericMethodDefinition);
        Assert.Equal(typeof(PatchMode), patchComponent.GetParameters()[1].ParameterType);
        Assert.Equal(typeof(ParameterView), patchComponent.GetParameters()[2].ParameterType);

        Assert.NotNull(typeof(ITopicConnectionManager).GetMethod(nameof(ITopicConnectionManager.UpdateFocus)));
        Assert.NotNull(typeof(IPushNotificationService).GetMethod(nameof(IPushNotificationService.ScheduleEscalationAsync)));
        Assert.NotNull(typeof(INoeProjectionReader).GetMethod(nameof(INoeProjectionReader.GetShellAsync)));
    }

    [Fact]
    public void PatchMode_IsDefinedOnlyInPrimitives()
    {
        var assemblies = new[]
        {
            typeof(PatchMode).Assembly,
            typeof(PatchElements).Assembly,
            typeof(IDatastarStream).Assembly
        };

        var patchModeTypes = assemblies
            .SelectMany(a => a.GetExportedTypes())
            .Where(t => t.Name == "PatchMode")
            .ToArray();

        Assert.Single(patchModeTypes);
        Assert.Equal("Noe.Primitives.PatchMode", patchModeTypes[0].FullName);
    }

    private static void RoundTripAssert<T>(T value)
    {
        string json = JsonSerializer.Serialize(value, NoeJsonConventions.Options);
        var roundTripped = JsonSerializer.Deserialize<T>(json, NoeJsonConventions.Options);
        Assert.Equal(value, roundTripped);
    }

    private sealed class TrackingMemoryOwner(int size) : IMemoryOwner<byte>
    {
        private readonly byte[] _buffer = new byte[size];
        public int DisposeCount { get; private set; }
        public Memory<byte> Memory => _buffer;

        public void Dispose() => DisposeCount++;
    }
}
