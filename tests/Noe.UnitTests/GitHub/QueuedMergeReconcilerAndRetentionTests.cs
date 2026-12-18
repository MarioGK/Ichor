using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Agents;
using Noe.Abstractions.Events;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Agents.Stacks;
using Noe.Contracts.Agents;
using Noe.Contracts.Events;
using Noe.Contracts.Policy;
using Noe.Contracts.Queues;
using Noe.Data.Writers;
using Noe.Git.Evidence;
using Noe.Git.Runner;
using Noe.Git.Worktrees;
using Noe.GitHub.Cleanup;
using Noe.GitHub.Ingress;
using Noe.GitHub.Merge;
using Noe.GitHub.Verification;
using Noe.Ledger;
using Noe.Primitives;
using Noe.Queues.Engine;
using NSubstitute;

namespace Noe.UnitTests.GitHub;

public sealed class QueuedMergeReconcilerAndRetentionTests
{
    private const string Repo = "owner/repo";
    private const string Base = "main";
    private const string Branch = "noe/topic";
    private const int PrNumber = 42;

    [Fact]
    public void NoeMergeExecutor_Implements_IQueuedMergeReconciler()
    {
        Assert.True(typeof(IQueuedMergeReconciler).IsAssignableFrom(typeof(NoeMergeExecutor)));
    }

    [Fact]
    public async Task ReconcileQueuedMerge_MergedWithMatchingHeadAndCommit_ReturnsMergedAndMakesNoMutations()
    {
        var head = GitRevision.New();
        var baseSha = GitRevision.New();
        var commit = GitRevision.New();
        var harness = new ReconcilerHarness(head, baseSha)
        {
            Merged = true,
            MergeCommitSha = commit.Value,
            State = "closed",
            QueueEntry = QueueEntryMode.None,
        };

        var request = harness.NewRequest(head, baseSha);
        var observation = await ((IQueuedMergeReconciler)harness.Executor).ReconcileQueuedMergeAsync(request, CancellationToken.None);

        Assert.Equal(MergeStatus.Merged, observation.Outcome.Status);
        Assert.Equal(commit, observation.Outcome.MergeCommitSha);
        Assert.Equal(head, observation.Outcome.ExpectedHeadSha);
        Assert.Equal(request.RoundKey, observation.Outcome.RoundKey);
        Assert.Equal(request.PrNumber, observation.Outcome.PrNumber);
        Assert.False(observation.RemovedWithoutMerge);
        harness.AssertReadOnly();
    }

    [Theory]
    [InlineData(null)]
    [InlineData("0000000000000000000000000000000000000000")]
    public async Task ReconcileQueuedMerge_MergedWithMissingOrZeroCommitSha_FailsClosed(string? badCommit)
    {
        var head = GitRevision.New();
        var baseSha = GitRevision.New();
        var harness = new ReconcilerHarness(head, baseSha)
        {
            Merged = true,
            MergeCommitSha = badCommit,
            State = "closed",
            QueueEntry = QueueEntryMode.None,
        };

        var observation = await ((IQueuedMergeReconciler)harness.Executor)
            .ReconcileQueuedMergeAsync(harness.NewRequest(head, baseSha), CancellationToken.None);

        Assert.Equal(MergeStatus.NeedsYou, observation.Outcome.Status);
        Assert.Null(observation.Outcome.MergeCommitSha);
        Assert.Equal(NeedsYouKind.Decision, observation.Outcome.NeedsYouKind);
        Assert.False(observation.RemovedWithoutMerge);
        harness.AssertReadOnly();
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task ReconcileQueuedMerge_StillInQueue_ReturnsEnqueued(bool withHeadCommit)
    {
        var head = GitRevision.New();
        var baseSha = GitRevision.New();
        var harness = new ReconcilerHarness(head, baseSha)
        {
            Merged = false,
            State = "open",
            QueueEntry = withHeadCommit ? QueueEntryMode.WithHeadCommit : QueueEntryMode.WithoutHeadCommit,
        };

        var observation = await ((IQueuedMergeReconciler)harness.Executor)
            .ReconcileQueuedMergeAsync(harness.NewRequest(head, baseSha), CancellationToken.None);

        Assert.Equal(MergeStatus.EnqueuedInMergeQueue, observation.Outcome.Status);
        Assert.Null(observation.Outcome.MergeCommitSha);
        Assert.False(observation.RemovedWithoutMerge);
        harness.AssertReadOnly();
    }

    [Fact]
    public async Task ReconcileQueuedMerge_OpenAndDequeued_ReturnsRemovedWithoutMerge()
    {
        var head = GitRevision.New();
        var baseSha = GitRevision.New();
        var harness = new ReconcilerHarness(head, baseSha)
        {
            Merged = false,
            State = "open",
            QueueEntry = QueueEntryMode.None,
        };

        var observation = await ((IQueuedMergeReconciler)harness.Executor)
            .ReconcileQueuedMergeAsync(harness.NewRequest(head, baseSha), CancellationToken.None);

        Assert.Equal(MergeStatus.Conflict, observation.Outcome.Status);
        Assert.Null(observation.Outcome.MergeCommitSha);
        Assert.True(observation.RemovedWithoutMerge);
        harness.AssertReadOnly();
    }

    [Fact]
    public async Task ReconcileQueuedMerge_ClosedWithoutMerge_ReturnsRemovedWithoutMerge()
    {
        var head = GitRevision.New();
        var baseSha = GitRevision.New();
        var harness = new ReconcilerHarness(head, baseSha)
        {
            Merged = false,
            State = "closed",
            QueueEntry = QueueEntryMode.None,
        };

        var observation = await ((IQueuedMergeReconciler)harness.Executor)
            .ReconcileQueuedMergeAsync(harness.NewRequest(head, baseSha), CancellationToken.None);

        Assert.Equal(MergeStatus.BlockedByPolicy, observation.Outcome.Status);
        Assert.Null(observation.Outcome.MergeCommitSha);
        Assert.True(observation.RemovedWithoutMerge);
        harness.AssertReadOnly();
    }

    [Theory]
    [InlineData(true, "closed")]
    [InlineData(false, "closed")]
    [InlineData(false, "open")]
    public async Task ReconcileQueuedMerge_HeadShaMismatch_FailsClosed(bool merged, string state)
    {
        var expectedHead = GitRevision.New();
        var liveHead = GitRevision.New();
        var baseSha = GitRevision.New();
        var harness = new ReconcilerHarness(liveHead, baseSha)
        {
            Merged = merged,
            MergeCommitSha = merged ? GitRevision.New().Value : null,
            State = state,
            QueueEntry = QueueEntryMode.None,
        };

        var observation = await ((IQueuedMergeReconciler)harness.Executor)
            .ReconcileQueuedMergeAsync(harness.NewRequest(expectedHead, baseSha), CancellationToken.None);

        Assert.Equal(MergeStatus.Conflict, observation.Outcome.Status);
        Assert.Null(observation.Outcome.MergeCommitSha);
        Assert.False(observation.RemovedWithoutMerge);
        harness.AssertReadOnly();
    }

    [Fact]
    public async Task ReconcileQueuedMerge_BaseBranchMismatch_FailsClosed()
    {
        var head = GitRevision.New();
        var baseSha = GitRevision.New();
        var harness = new ReconcilerHarness(head, baseSha)
        {
            BaseRef = "release",
            Merged = true,
            MergeCommitSha = GitRevision.New().Value,
            State = "closed",
            QueueEntry = QueueEntryMode.None,
        };

        var observation = await ((IQueuedMergeReconciler)harness.Executor)
            .ReconcileQueuedMergeAsync(harness.NewRequest(head, baseSha), CancellationToken.None);

        Assert.Equal(MergeStatus.Conflict, observation.Outcome.Status);
        Assert.Null(observation.Outcome.MergeCommitSha);
        Assert.False(observation.RemovedWithoutMerge);
        harness.AssertReadOnly();
    }

    [Fact]
    public async Task ReconcileQueuedMerge_MissingPr_FailsClosed()
    {
        var head = GitRevision.New();
        var baseSha = GitRevision.New();
        var harness = new ReconcilerHarness(head, baseSha) { ReturnNullPr = true };

        var observation = await ((IQueuedMergeReconciler)harness.Executor)
            .ReconcileQueuedMergeAsync(harness.NewRequest(head, baseSha), CancellationToken.None);

        Assert.Equal(MergeStatus.NeedsYou, observation.Outcome.Status);
        Assert.Null(observation.Outcome.MergeCommitSha);
        Assert.False(observation.RemovedWithoutMerge);
        harness.AssertReadOnly();
    }

    [Fact]
    public async Task ReconcileQueuedMerge_AmbiguousState_FailsClosed()
    {
        var head = GitRevision.New();
        var baseSha = GitRevision.New();
        var harness = new ReconcilerHarness(head, baseSha)
        {
            Merged = false,
            State = "pending",
            QueueEntry = QueueEntryMode.None,
        };

        var observation = await ((IQueuedMergeReconciler)harness.Executor)
            .ReconcileQueuedMergeAsync(harness.NewRequest(head, baseSha), CancellationToken.None);

        Assert.Equal(MergeStatus.NeedsYou, observation.Outcome.Status);
        Assert.Null(observation.Outcome.MergeCommitSha);
        Assert.False(observation.RemovedWithoutMerge);
        harness.AssertReadOnly();
    }

    [Fact]
    public async Task ReconcileQueuedMerge_TransientError_FailsClosed()
    {
        var head = GitRevision.New();
        var baseSha = GitRevision.New();
        var harness = new ReconcilerHarness(head, baseSha)
        {
            ThrowOnGraphQl = new HttpRequestException("temporary failure", null, HttpStatusCode.BadGateway),
        };

        var observation = await ((IQueuedMergeReconciler)harness.Executor)
            .ReconcileQueuedMergeAsync(harness.NewRequest(head, baseSha), CancellationToken.None);

        Assert.Equal(MergeStatus.NeedsYou, observation.Outcome.Status);
        Assert.Null(observation.Outcome.MergeCommitSha);
        Assert.Equal(NeedsYouKind.Decision, observation.Outcome.NeedsYouKind);
        Assert.False(observation.RemovedWithoutMerge);
        harness.AssertReadOnly();
    }

    [Fact]
    public async Task ReconcileQueuedMerge_MergeGroupRound_StaysQueuedOrFailsClosed()
    {
        var head = GitRevision.New();
        var groupHead = GitRevision.New();
        var baseSha = GitRevision.New();
        var queuedHarness = new ReconcilerHarness(head, baseSha)
        {
            State = "open",
            QueueEntry = QueueEntryMode.WithHeadCommit,
            GroupHead = groupHead,
        };

        var queued = await ((IQueuedMergeReconciler)queuedHarness.Executor)
            .ReconcileQueuedMergeAsync(queuedHarness.NewRequest(groupHead, baseSha, isMergeGroup: true), CancellationToken.None);
        Assert.Equal(MergeStatus.EnqueuedInMergeQueue, queued.Outcome.Status);
        Assert.False(queued.RemovedWithoutMerge);
        queuedHarness.AssertReadOnly();

        var mergedHarness = new ReconcilerHarness(head, baseSha)
        {
            Merged = true,
            MergeCommitSha = GitRevision.New().Value,
            State = "closed",
            QueueEntry = QueueEntryMode.None,
        };
        var merged = await ((IQueuedMergeReconciler)mergedHarness.Executor)
            .ReconcileQueuedMergeAsync(mergedHarness.NewRequest(groupHead, baseSha, isMergeGroup: true), CancellationToken.None);
        Assert.Equal(MergeStatus.NeedsYou, merged.Outcome.Status);
        Assert.Null(merged.Outcome.MergeCommitSha);
        Assert.False(merged.RemovedWithoutMerge);
        mergedHarness.AssertReadOnly();
    }

    [Fact]
    public void PayloadRetention_DefaultsTo7Days_AndValidatesBounds()
    {
        var options = new GitHubIngressOptions { PayloadDirectory = Path.Combine(Path.GetTempPath(), "noe-retention-opt-test") };
        Assert.Equal(TimeSpan.FromDays(7), options.PayloadRetention);
        options.Validate();

        options.PayloadRetention = TimeSpan.Zero;
        Assert.Throws<ArgumentOutOfRangeException>(() => options.Validate());

        options.PayloadRetention = TimeSpan.FromDays(-1);
        Assert.Throws<ArgumentOutOfRangeException>(() => options.Validate());

        options.PayloadRetention = TimeSpan.FromDays(36);
        Assert.Throws<ArgumentOutOfRangeException>(() => options.Validate());
    }

    [Fact]
    public async Task PayloadPurge_DeletesExpiredUnreferenced_PreservesFreshAndStaging_AndCleansEmptyDirs()
    {
        await using var fixture = await RetentionFixture.CreateAsync();
        var now = fixture.Clock.GetUtcNow();

        var expiredDigest = await fixture.WritePayloadAsync("""{"old":true}""", now - TimeSpan.FromDays(8));
        var freshDigest = await fixture.WritePayloadAsync("""{"new":true}""", now - TimeSpan.FromDays(6));
        var expiredPath = fixture.Payloads.PathFor(expiredDigest);
        var freshPath = fixture.Payloads.PathFor(freshDigest);
        var expiredDir = Path.GetDirectoryName(expiredPath)!;

        Directory.CreateDirectory(fixture.Payloads.StagingDirectory);
        var stagingFile = Path.Combine(fixture.Payloads.StagingDirectory, "inflight" + GitHubPayloadStore.StagingSuffix);
        await File.WriteAllTextAsync(stagingFile, "staging-data");
        File.SetLastWriteTimeUtc(stagingFile, (now - TimeSpan.FromDays(10)).UtcDateTime);

        var deleted = fixture.Payloads.PurgeExpiredPayloads(TimeSpan.FromDays(7), now);

        Assert.Equal(1, deleted);
        Assert.False(File.Exists(expiredPath));
        Assert.False(Directory.Exists(expiredDir));
        Assert.True(File.Exists(freshPath));
        Assert.True(File.Exists(stagingFile));
    }

    [Fact]
    public async Task InboxStorePurge_PreservesActiveAndLeasedPayloads_ReclaimsCompleted_AndKeeps35DayReceipts()
    {
        await using var fixture = await RetentionFixture.CreateAsync();
        var now = fixture.Clock.GetUtcNow();

        var activeDigest = await fixture.CommitDeliveryAsync("deliv-ready", """{"kind":"ready"}""", now - TimeSpan.FromDays(8));
        var leasedDigest = await fixture.CommitDeliveryAsync("deliv-leased", """{"kind":"leased"}""", now - TimeSpan.FromDays(8));
        var doneDigest = await fixture.CommitDeliveryAsync("deliv-done", """{"kind":"done"}""", now - TimeSpan.FromDays(8));

        // Transition one delivery to leased and one to done in queue_items.
        await fixture.Writer.ExecuteAsync((unit, _) =>
        {
            using var cmd = unit.Connection.CreateCommand();
            cmd.Transaction = unit.Transaction;
            cmd.CommandText = """
                UPDATE queue_items SET status = 'leased' WHERE queue_name = 'inbox' AND idempotency_key = 'github:deliv-leased';
                UPDATE queue_items SET status = 'done' WHERE queue_name = 'inbox' AND idempotency_key = 'github:deliv-done';
                """;
            return ValueTask.FromResult(cmd.ExecuteNonQuery());
        });

        var deleted = await fixture.Inbox.PurgeExpiredPayloadsAsync();

        Assert.Equal(1, deleted);
        Assert.True(fixture.Payloads.Exists(activeDigest));
        Assert.True(fixture.Payloads.Exists(leasedDigest));
        Assert.False(fixture.Payloads.Exists(doneDigest));

        // All 35-day dedupe receipt rows remain intact after the payload blob purge.
        Assert.Equal(3L, fixture.Count("SELECT count(*) FROM inbox_receipts"));
        Assert.NotNull(await fixture.Inbox.GetReceiptAsync("deliv-done"));
        Assert.Equal(3L, fixture.Count("SELECT count(*) FROM github_inbox_deliveries"));
    }

    [Fact]
    public async Task PayloadPurge_NeverFollowsSymlinksInsideSha256()
    {
        await using var fixture = await RetentionFixture.CreateAsync();
        var now = fixture.Clock.GetUtcNow();
        var outsideDir = Directory.CreateTempSubdirectory("noe-outside-");
        try
        {
            var externalFile = Path.Combine(outsideDir.FullName, "secret.json");
            await File.WriteAllTextAsync(externalFile, """{"external":true}""");
            File.SetLastWriteTimeUtc(externalFile, (now - TimeSpan.FromDays(30)).UtcDateTime);

            var externalSubdirFile = Path.Combine(outsideDir.FullName, new string('b', 64) + ".json");
            await File.WriteAllTextAsync(externalSubdirFile, """{"external_dir":true}""");
            File.SetLastWriteTimeUtc(externalSubdirFile, (now - TimeSpan.FromDays(30)).UtcDateTime);

            var shaRoot = Path.Combine(fixture.Options.PayloadDirectory, "sha256");
            var realFanout = Path.Combine(shaRoot, "aa");
            Directory.CreateDirectory(realFanout);
            var fileLink = Path.Combine(realFanout, new string('a', 64) + ".json");
            var dirLink = Path.Combine(shaRoot, "bb");
            File.CreateSymbolicLink(fileLink, externalFile);
            Directory.CreateSymbolicLink(dirLink, outsideDir.FullName);

            var deleted = fixture.Payloads.PurgeExpiredPayloads(TimeSpan.FromDays(7), now);

            Assert.Equal(0, deleted);
            Assert.True(File.Exists(externalFile));
            Assert.True(File.Exists(externalSubdirFile));
            Assert.True(File.Exists(fileLink));
            Assert.True(Directory.Exists(dirLink));
        }
        finally
        {
            outsideDir.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task SchemaInitializer_OnFreshStore_HandlesMissingDirectoriesAndPurgesExpiredPayloads()
    {
        await using var fixture = await RetentionFixture.CreateAsync();
        var initializer = new GitHubIngressSchemaInitializer(fixture.Inbox, fixture.Payloads, fixture.Clock);

        // Fresh store has no staging/ or sha256/ directory yet.
        await initializer.StartAsync(CancellationToken.None);

        var expiredDigest = await fixture.WritePayloadAsync("""{"orphan":true}""", fixture.Clock.GetUtcNow() - TimeSpan.FromDays(9));
        var expiredPath = fixture.Payloads.PathFor(expiredDigest);

        await initializer.StartAsync(CancellationToken.None);
        Assert.False(File.Exists(expiredPath));
    }

    [Fact]
    public async Task GetActivePayloadDigests_WithoutQueueTable_FailsSafeAndProtectsRecordedDigests()
    {
        var temp = Directory.CreateTempSubdirectory("noe-noqueue-");
        var actor = new MainSqliteWriterActor(Path.Combine(temp.FullName, "noe.db"), new CommitNotifier());
        try
        {
            var clock = new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero));
            var ledger = new SqliteExecutionLedger(actor, [], clock, () => new AuthorityTerm(1));
            var queue = Substitute.For<INoeQueue>();
            var options = new GitHubIngressOptions { PayloadDirectory = Path.Combine(temp.FullName, "payloads") }.Validate();
            var payloads = new GitHubPayloadStore(options);
            var inbox = new GitHubInboxStore(actor, ledger, queue, () => new AuthorityTerm(1), payloads, clock);
            await inbox.EnsureSchemaAsync();

            var digest = Sha256Digest.Compute("protected");
            await actor.ExecuteAsync((unit, _) =>
            {
                using var cmd = unit.Connection.CreateCommand();
                cmd.Transaction = unit.Transaction;
                cmd.CommandText = $"""
                    INSERT INTO github_inbox_deliveries (
                        delivery_id, webhook_id, event_id, event_name, event_type, payload_digest, payload_ref,
                        content_length, signature_verified, authority_term, received_at_ms, expires_at_ms)
                    VALUES ('d1', 'wh1', 'ev1', 'push', 'push', '{digest.Value}', '{GitHubPayloadStore.FormatRef(digest)}',
                        9, 1, 1, 1000, 999999);
                    """;
                return ValueTask.FromResult(cmd.ExecuteNonQuery());
            });

            var protectedDigests = await inbox.GetActivePayloadDigestsAsync();
            Assert.Contains(digest.Value, protectedDigests);
        }
        finally
        {
            await actor.DisposeAsync();
            temp.Delete(recursive: true);
        }
    }

    private enum QueueEntryMode { None, WithHeadCommit, WithoutHeadCommit }

    private sealed class ReconcilerHarness : HttpMessageHandler
    {
        private readonly IGitHubAppClient _app = Substitute.For<IGitHubAppClient>();
        private readonly INoeQueue _queue = Substitute.For<INoeQueue>();
        private readonly IFreezeStateProvider _freeze = Substitute.For<IFreezeStateProvider>();
        private readonly IMergeContextProvider _contexts = Substitute.For<IMergeContextProvider>();
        private readonly IPolicyEngine _policies = Substitute.For<IPolicyEngine>();
        private readonly IVerificationRoundStore _rounds = Substitute.For<IVerificationRoundStore>();
        private readonly IExecutionLedger _ledger = Substitute.For<IExecutionLedger>();
        private readonly ISqliteWriteExecutor _writer = Substitute.For<ISqliteWriteExecutor>();
        private readonly IEventBus _events = Substitute.For<IEventBus>();
        private readonly FakeTimeProvider _clock = new(new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero));
        private readonly GitRevision _liveHead;
        private readonly GitRevision _liveBase;
        private int _mutatingHttpCalls;

        public ReconcilerHarness(GitRevision liveHead, GitRevision liveBase)
        {
            _liveHead = liveHead;
            _liveBase = liveBase;
            _app.GetPullRequestAsync(Repo, Arg.Any<int>(), Arg.Any<CancellationToken>())
                .Returns(call => ReturnNullPr
                    ? null
                    : new GitHubPullRequestState(Repo, call.ArgAt<int>(1), _liveHead.Value, _liveBase.Value,
                        BaseRef, State, false, true, "clean", MergeCommitSha));

            var factory = Substitute.For<IHttpClientFactory>();
            factory.CreateClient(GitHubMergeApi.ClientName)
                .Returns(_ => new HttpClient(this, disposeHandler: false) { BaseAddress = new Uri("https://api.github.com/") });

            var api = new GitHubMergeApi(_app, factory);
            var intents = new MergeIntentStore(_writer, _clock);
            var git = new GitProcessRunner();
            var cleaner = new GitLandedBranchCleaner(git);
            var cleanup = new PostMergeCleanupService(api, _contexts, cleaner, git, intents, _events, _clock);

            Executor = new NoeMergeExecutor(_queue, _app, api, _freeze, _contexts, _policies,
                _rounds, _ledger, () => new AuthorityTerm(1), intents, cleanup, _clock);
        }

        public NoeMergeExecutor Executor { get; }
        public string BaseRef { get; set; } = Base;
        public string State { get; set; } = "open";
        public bool Merged { get; set; }
        public string? MergeCommitSha { get; set; }
        public bool ReturnNullPr { get; set; }
        public QueueEntryMode QueueEntry { get; set; } = QueueEntryMode.None;
        public GitRevision? GroupHead { get; set; }
        public Exception? ThrowOnGraphQl { get; set; }

        public MergeRequest NewRequest(GitRevision expectedHead, GitRevision expectedBase, bool isMergeGroup = false) =>
            new(RequestId.New(), ProjectId.New(), Repo, PrNumber, Base, RoundKey.New(),
                expectedHead, expectedBase, Sha256Digest.Compute("policy"), new AuthorityTerm(1),
                isMergeGroup, null, _clock.GetUtcNow());

        public void AssertReadOnly()
        {
            Assert.Equal(0, _mutatingHttpCalls);
            _app.DidNotReceiveWithAnyArgs().MergePullRequestAsync(default!, default);
            _app.DidNotReceiveWithAnyArgs().UpsertCheckRunAsync(default!, default);
            _app.DidNotReceiveWithAnyArgs().GetBranchProtectionAsync(default!, default!, default);
            _app.DidNotReceiveWithAnyArgs().ListCheckRunsAsync(default!, default!, default);
            _queue.DidNotReceiveWithAnyArgs().EnqueueAsync(default, default!, default);
            _ledger.DidNotReceiveWithAnyArgs().PlanAsync(default!, default);
            _ledger.DidNotReceiveWithAnyArgs().MarkDispatchedAsync(default, default, default);
            _ledger.DidNotReceiveWithAnyArgs().ConfirmAsync(default, default!, default);
            _ledger.DidNotReceiveWithAnyArgs().FailAsync(default, default!, default);
            _ledger.DidNotReceiveWithAnyArgs().MarkOutcomeUnknownAsync(default, default!, default);
            _writer.DidNotReceiveWithAnyArgs().ExecuteAsync<object>(default!, default);
            _rounds.DidNotReceiveWithAnyArgs().GetAsync(default, default);
        }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            if (request.RequestUri!.AbsolutePath != "/graphql")
            {
                _mutatingHttpCalls++;
                return new HttpResponseMessage(HttpStatusCode.InternalServerError);
            }

            var payload = await request.Content!.ReadFromJsonAsync<JsonElement>(ct);
            var query = payload.GetProperty("query").GetString()!;
            if (!query.TrimStart().StartsWith("query", StringComparison.Ordinal))
            {
                _mutatingHttpCalls++;
                return new HttpResponseMessage(HttpStatusCode.InternalServerError);
            }

            if (ThrowOnGraphQl is { } ex)
                throw ex;

            object? queueEntry = QueueEntry switch
            {
                QueueEntryMode.None => null,
                QueueEntryMode.WithoutHeadCommit => new { headCommit = (object?)null },
                QueueEntryMode.WithHeadCommit => new { headCommit = new { oid = (GroupHead ?? _liveHead).Value } },
                _ => null,
            };

            var body = new
            {
                data = new
                {
                    repository = new
                    {
                        id = "REPO",
                        deleteBranchOnMerge = false,
                        defaultBranchRef = new { name = Base },
                        pullRequest = new
                        {
                            id = "PR",
                            headRefOid = _liveHead.Value,
                            headRefName = Branch,
                            headRepository = new { nameWithOwner = Repo },
                            baseRefOid = _liveBase.Value,
                            baseRefName = BaseRef,
                            merged = Merged,
                            mergeCommit = MergeCommitSha is null ? null : new { oid = MergeCommitSha },
                            reviewDecision = "APPROVED",
                            mergeQueueEntry = queueEntry,
                        }
                    }
                }
            };
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = JsonContent.Create(body) };
        }
    }

    private sealed class RetentionFixture : IAsyncDisposable
    {
        private readonly DirectoryInfo _directory = Directory.CreateTempSubdirectory("noe-ret-");
        private readonly MainSqliteWriterActor _actor;
        private readonly DeadlineScheduler _scheduler;

        private RetentionFixture()
        {
            Clock = new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero));
            DatabasePath = Path.Combine(_directory.FullName, "noe.db");
            _actor = new MainSqliteWriterActor(DatabasePath, new CommitNotifier());
            Writer = _actor;
            _scheduler = new DeadlineScheduler(Clock);
            Queue = new SqliteQueueEngine(Writer, new CommitNotifier(), _scheduler, new QueueEngineOptions { LeaseOwner = "ret-test" }, Clock);
            Ledger = new SqliteExecutionLedger(Writer, [], Clock, () => new AuthorityTerm(1));
            Options = new GitHubIngressOptions
            {
                PayloadDirectory = Path.Combine(_directory.FullName, "payloads"),
                WebhookSecrets = ["secret"],
            }.Validate();
            Payloads = new GitHubPayloadStore(Options);
            Inbox = new GitHubInboxStore(Writer, Ledger, Queue, () => new AuthorityTerm(1), Payloads, Clock);
        }

        public FakeTimeProvider Clock { get; }
        public string DatabasePath { get; }
        public ISqliteWriteExecutor Writer { get; }
        public SqliteQueueEngine Queue { get; }
        public SqliteExecutionLedger Ledger { get; }
        public GitHubIngressOptions Options { get; }
        public GitHubPayloadStore Payloads { get; }
        public GitHubInboxStore Inbox { get; }

        public static async Task<RetentionFixture> CreateAsync()
        {
            var fixture = new RetentionFixture();
            await new LedgerSchemaInitializer(fixture.Writer).InitializeAsync();
            await fixture.Writer.ExecuteAsync((unit, _) =>
            {
                using var cmd = unit.Connection.CreateCommand();
                cmd.Transaction = unit.Transaction;
                cmd.CommandText = QueueSchemaSql.SchemaSql;
                return ValueTask.FromResult(cmd.ExecuteNonQuery());
            });
            await fixture.Inbox.EnsureSchemaAsync();
            return fixture;
        }

        public async Task<Sha256Digest> WritePayloadAsync(string jsonBody, DateTimeOffset fileTimestamp)
        {
            var bytes = Encoding.UTF8.GetBytes(jsonBody);
            var digest = Sha256Digest.Compute(bytes);
            var path = Payloads.PathFor(digest);
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            await File.WriteAllBytesAsync(path, bytes);
            File.SetLastWriteTimeUtc(path, fileTimestamp.UtcDateTime);
            return digest;
        }

        public async Task<Sha256Digest> CommitDeliveryAsync(string deliveryId, string jsonBody, DateTimeOffset fileTimestamp)
        {
            var bytes = Encoding.UTF8.GetBytes(jsonBody);
            var digest = await WritePayloadAsync(jsonBody, fileTimestamp);
            var storageRef = GitHubPayloadStore.FormatRef(digest);

            var now = Clock.GetUtcNow();
            var context = new GitHubDeliveryContext(deliveryId, "push", digest, storageRef, bytes.Length, now, true);
            var envelope = new NoeEventEnvelope(
                EventId.New(), "github.push", new ProjectId("proj-1"), new WorkspaceId("ws-1"),
                GitHubInboxStore.Source, now, deliveryId, null, jsonBody, EventRouting.React, null, 0, false);
            var record = new GitHubInboxRecord(
                new WebhookId($"github:{deliveryId}"),
                context,
                new NormalizedGitHubEvent(envelope, null, "octo/repo", 1, true, false),
                GitHubInboxStore.StatusAccepted,
                now + Options.ReceiptRetention);

            var committed = await Inbox.CommitAsync(record);
            Assert.Equal(GitHubInboxCommitStatus.Accepted, committed.Status);
            return digest;
        }

        public long Count(string sql)
        {
            using var connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = DatabasePath, Pooling = false }.ToString());
            connection.Open();
            using var cmd = connection.CreateCommand();
            cmd.CommandText = sql;
            return Convert.ToInt64(cmd.ExecuteScalar(), System.Globalization.CultureInfo.InvariantCulture);
        }

        public async ValueTask DisposeAsync()
        {
            await _actor.DisposeAsync();
            _directory.Delete(recursive: true);
        }
    }
}
