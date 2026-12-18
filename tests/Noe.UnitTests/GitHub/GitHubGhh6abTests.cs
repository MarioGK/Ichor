using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Agents;
using Noe.Abstractions.Events;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Agents.Stacks;
using Noe.Contracts.Agents;
using Noe.Contracts.Events;
using Noe.Contracts.Policy;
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

/// <summary>Packet FX-GHH6AB regressions: R-REGHH6A H3, M2, M3, M4, M5, and L2.</summary>
public sealed class GitHubGhh6abTests
{
    private const string Repo = "owner/repo";
    private const string Base = "main";
    private const string Branch = "noe/topic";
    private const int PrNumber = 42;

    // -------------------------------------------------------------------------
    // H3: Refresh LastWriteTimeUtc on verified payload reuse & protect recent deliveries
    // -------------------------------------------------------------------------

    [Fact]
    public async Task H3_PersistAsync_ReusingVerifiedPayload_RefreshesLastWriteTimeUtc()
    {
        var temp = Directory.CreateTempSubdirectory("noe-ghh6ab-h3-");
        try
        {
            var clock = new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero));
            var options = new GitHubIngressOptions
            {
                PayloadDirectory = Path.Combine(temp.FullName, "payloads"),
                WebhookSecrets = ["secret"],
            }.Validate();
            var payloads = new GitHubPayloadStore(options, clock);

            await using var fixture = await RetentionTestFixture.CreateAsync(payloads, clock);
            var ingress = new GitHubWebhookIngress(
                options,
                new StaticGitHubWebhookSecretSource(options.WebhookSecrets),
                payloads,
                fixture.Inbox,
                new GitHubEventNormalizer(options),
                clock);

            var body = Encoding.UTF8.GetBytes("""{"event":"reused","repository":{"full_name":"octo/repo"}}""");
            var first = await ingress.IngestReconciledAsync("deliv-h3-1", "push", body, CancellationToken.None);
            Assert.Equal(202, first.StatusCode);
            var digest = first.Receipt!.PayloadDigest;
            var target = payloads.PathFor(digest);

            // Backdate just past retention so a purge without touch would delete it.
            var oldTime = clock.GetUtcNow() - TimeSpan.FromDays(8);
            File.SetLastWriteTimeUtc(target, oldTime.UtcDateTime);

            // Re-deliver identical bytes; PersistAsync reuses the verified file and refreshes LastWriteTimeUtc.
            var second = await ingress.IngestReconciledAsync("deliv-h3-2", "push", body, CancellationToken.None);
            Assert.Equal(200, second.StatusCode);
            Assert.Equal(digest, second.Receipt!.PayloadDigest);
            Assert.Equal(clock.GetUtcNow().UtcDateTime, File.GetLastWriteTimeUtc(target));

            // Subsequent purge immediately after reuse must keep the refreshed payload.
            Assert.Equal(0, payloads.PurgeExpiredPayloads(TimeSpan.FromDays(7), clock.GetUtcNow()));
            Assert.True(File.Exists(target));

            // Also verify a concurrent delete between Verify and SetLastWriteTimeUtc is handled gracefully
            // by removing the file and ensuring a fresh store write recreates it.
            File.Delete(target);
            var third = await ingress.IngestReconciledAsync("deliv-h3-3", "push", body, CancellationToken.None);
            Assert.Equal(200, third.StatusCode);
            Assert.True(File.Exists(target));
        }
        finally
        {
            temp.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task H3_InboxPurge_ProtectsCompletedDeliveryReceivedWithinRetentionWindow()
    {
        await using var fixture = await RetentionTestFixture.CreateAsync();
        var now = fixture.Clock.GetUtcNow();

        var recentDoneDigest = await fixture.CommitDeliveryAsync(
            "d-recent-done", """{"kind":"recent-done"}""", receivedAt: now - TimeSpan.FromDays(6), fileTimestamp: now - TimeSpan.FromDays(9));
        var oldDoneDigest = await fixture.CommitDeliveryAsync(
            "d-old-done", """{"kind":"old-done"}""", receivedAt: now - TimeSpan.FromDays(8), fileTimestamp: now - TimeSpan.FromDays(9));

        await fixture.Writer.ExecuteAsync((unit, _) =>
        {
            using var cmd = unit.Connection.CreateCommand();
            cmd.Transaction = unit.Transaction;
            cmd.CommandText = """
                UPDATE queue_items SET status = 'done'
                WHERE queue_name = 'inbox' AND idempotency_key IN ('github:d-recent-done', 'github:d-old-done');
                """;
            return ValueTask.FromResult(cmd.ExecuteNonQuery());
        });

        var deleted = await fixture.Inbox.PurgeExpiredPayloadsAsync();

        Assert.Equal(1, deleted);
        Assert.True(fixture.Payloads.Exists(recentDoneDigest));
        Assert.False(fixture.Payloads.Exists(oldDoneDigest));

        var protectedDigests = await fixture.Inbox.GetActivePayloadDigestsAsync();
        Assert.Contains(recentDoneDigest.Value, protectedDigests);
        Assert.DoesNotContain(oldDoneDigest.Value, protectedDigests);
    }

    // -------------------------------------------------------------------------
    // M2: Merge group observation rejects mismatched GroupHead
    // -------------------------------------------------------------------------

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task M2_ReconcileQueuedMerge_MergeGroupHeadMismatch_ReturnsConflictWithoutRemoval(bool merged)
    {
        var head = GitRevision.New();
        var expectedGroupHead = GitRevision.New();
        var observedGroupHead = GitRevision.New();
        var baseSha = GitRevision.New();

        var harness = new MergeReconcilerHarness(head, baseSha)
        {
            State = merged ? "closed" : "open",
            Merged = merged,
            MergeCommitSha = merged ? GitRevision.New().Value : null,
            QueueEntry = QueueEntryMode.WithHeadCommit,
            GroupHead = observedGroupHead,
        };

        var request = harness.NewRequest(expectedGroupHead, baseSha, isMergeGroup: true);
        var observation = await ((IQueuedMergeReconciler)harness.Executor)
            .ReconcileQueuedMergeAsync(request, CancellationToken.None);

        Assert.Equal(MergeStatus.Conflict, observation.Outcome.Status);
        Assert.False(observation.RemovedWithoutMerge);
        Assert.Null(observation.Outcome.MergeCommitSha);
    }

    [Fact]
    public async Task M2_ReconcileQueuedMerge_MergeGroupMatchingHeadCaseInsensitive_ReturnsEnqueued()
    {
        var head = GitRevision.New();
        var groupHead = GitRevision.New();
        var baseSha = GitRevision.New();

        var harness = new MergeReconcilerHarness(head, baseSha)
        {
            State = "open",
            Merged = false,
            QueueEntry = QueueEntryMode.WithHeadCommit,
            GroupHead = groupHead,
            UppercaseGraphQlShas = true,
        };

        var request = harness.NewRequest(groupHead, baseSha, isMergeGroup: true);
        var observation = await ((IQueuedMergeReconciler)harness.Executor)
            .ReconcileQueuedMergeAsync(request, CancellationToken.None);

        Assert.Equal(MergeStatus.EnqueuedInMergeQueue, observation.Outcome.Status);
        Assert.False(observation.RemovedWithoutMerge);
    }

    // -------------------------------------------------------------------------
    // M3: Case-insensitive repository/SHA comparisons, case-sensitive BaseRef
    // -------------------------------------------------------------------------

    [Fact]
    public async Task M3_ReconcileQueuedMerge_RepoAndShasCaseInsensitive_BaseRefCaseSensitive()
    {
        var head = GitRevision.New();
        var baseSha = GitRevision.New();
        var commit = GitRevision.New();

        var matchingHarness = new MergeReconcilerHarness(head, baseSha)
        {
            RestRepository = "OWNER/REPO",
            UppercaseHeadSha = true,
            UppercaseGraphQlShas = true,
            Merged = true,
            MergeCommitSha = commit.Value.ToUpperInvariant(),
            State = "closed",
        };

        var matched = await ((IQueuedMergeReconciler)matchingHarness.Executor)
            .ReconcileQueuedMergeAsync(matchingHarness.NewRequest(head, baseSha), CancellationToken.None);

        Assert.Equal(MergeStatus.Merged, matched.Outcome.Status);
        Assert.Equal(commit, matched.Outcome.MergeCommitSha);

        var mismatchedBaseRefHarness = new MergeReconcilerHarness(head, baseSha)
        {
            RestRepository = "OWNER/REPO",
            BaseRef = "Main",
            UppercaseHeadSha = true,
            UppercaseGraphQlShas = true,
            Merged = true,
            MergeCommitSha = commit.Value.ToUpperInvariant(),
            State = "closed",
        };

        var refused = await ((IQueuedMergeReconciler)mismatchedBaseRefHarness.Executor)
            .ReconcileQueuedMergeAsync(mismatchedBaseRefHarness.NewRequest(head, baseSha), CancellationToken.None);

        Assert.Equal(MergeStatus.Conflict, refused.Outcome.Status);
        Assert.False(refused.RemovedWithoutMerge);
    }

    // -------------------------------------------------------------------------
    // M4: Purge tolerates missing root/shard directories & delete failures
    // -------------------------------------------------------------------------

    [Fact]
    public void M4_PurgeExpiredPayloads_MissingRootOrLockedShard_DoesNotThrow()
    {
        var temp = Directory.CreateTempSubdirectory("noe-ghh6ab-m4-");
        try
        {
            var now = new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero);
            var options = new GitHubIngressOptions { PayloadDirectory = Path.Combine(temp.FullName, "payloads") }.Validate();
            var payloads = new GitHubPayloadStore(options);

            // Deleted sha256 root between initialization and purge.
            var shaRoot = Path.Combine(options.PayloadDirectory, "sha256");
            Directory.Delete(shaRoot, recursive: true);
            Assert.Equal(0, payloads.PurgeExpiredPayloads(TimeSpan.FromDays(7), now));

            // Recreate with one expired valid file.
            var oldTime = now - TimeSpan.FromDays(10);
            var shardDir = Path.Combine(shaRoot, "aa");
            Directory.CreateDirectory(shardDir);
            var digestA = new string('a', 64);
            var fileA = Path.Combine(shardDir, digestA + ".json");
            File.WriteAllText(fileA, "{}");
            File.SetLastWriteTimeUtc(fileA, oldTime.UtcDateTime);

            // Also add a second shard with a file.
            var shardDirB = Path.Combine(shaRoot, "bb");
            Directory.CreateDirectory(shardDirB);
            var digestB = new string('b', 64);
            var fileB = Path.Combine(shardDirB, digestB + ".json");
            File.WriteAllText(fileB, "{}");
            File.SetLastWriteTimeUtc(fileB, oldTime.UtcDateTime);

            // Simulate read-only directory on non-root Unix (causes UnauthorizedAccessException on File.Delete).
            bool testedDeleteFailure = false;
            if (!OperatingSystem.IsWindows())
            {
                const UnixFileMode ReadExecute = UnixFileMode.UserRead | UnixFileMode.UserExecute;
                const UnixFileMode OwnerOnly = ReadExecute | UnixFileMode.UserWrite;
                File.SetUnixFileMode(shardDir, ReadExecute);
                try
                {
                    var deleted = payloads.PurgeExpiredPayloads(TimeSpan.FromDays(7), now);
                    // Non-root skips fileA (UnauthorizedAccessException) and still purges fileB; root purges both.
                    Assert.True(deleted is 1 or 2);
                    Assert.False(File.Exists(fileB));
                    if (deleted == 1)
                    {
                        Assert.True(File.Exists(fileA));
                        testedDeleteFailure = true;
                    }
                }
                finally
                {
                    File.SetUnixFileMode(shardDir, OwnerOnly);
                }
            }

            if (!testedDeleteFailure)
                Assert.False(File.Exists(fileB));
        }
        finally
        {
            temp.Delete(recursive: true);
        }
    }

    // -------------------------------------------------------------------------
    // M5: Lazy DI GitHubPayloadRetentionWorker using PeriodicTimer
    // -------------------------------------------------------------------------

    [Fact]
    public async Task M5_RetentionWorker_DoesNotEagerlyResolveStores_AndSweepsOnTick()
    {
        // Constructor must accept only IServiceProvider (+ optional logger & TimeProvider).
        var ctors = typeof(GitHubPayloadRetentionWorker).GetConstructors();
        var publicCtor = Assert.Single(ctors);
        Assert.Equal(
            [typeof(IServiceProvider), typeof(ILogger<GitHubPayloadRetentionWorker>), typeof(TimeProvider)],
            publicCtor.GetParameters().Select(p => p.ParameterType).ToArray());

        // Building and starting the worker must NOT resolve ISqliteWriteExecutor, GitHubInboxStore, or GitHubPayloadStore.
        var clock = new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero));
        var emptyServices = new ServiceCollection()
            .AddSingleton<TimeProvider>(clock)
            .AddSingleton<ISqliteWriteExecutor>(_ => throw new InvalidOperationException("Must not resolve writer eagerly."))
            .AddSingleton<GitHubInboxStore>(_ => throw new InvalidOperationException("Must not resolve inbox eagerly."))
            .AddSingleton<GitHubPayloadStore>(_ => throw new InvalidOperationException("Must not resolve payloads eagerly."))
            .BuildServiceProvider();

        using var worker = new GitHubPayloadRetentionWorker(emptyServices, null, clock);
        await worker.StartAsync(CancellationToken.None);
        await worker.StopAsync(CancellationToken.None);

        // When stores are not registered, the worker exits cleanly on first tick.
        var exitClock = new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero));
        var exitTimerClock = new SignalingTimeProvider(exitClock);
        var minimalServices = new ServiceCollection().AddSingleton<TimeProvider>(exitTimerClock).BuildServiceProvider();
        using var exitingWorker = new GitHubPayloadRetentionWorker(minimalServices, null, exitTimerClock);
        await exitingWorker.StartAsync(CancellationToken.None);
        await exitTimerClock.FirstTimerCreated.WaitAsync(TimeSpan.FromSeconds(5));
        exitClock.Advance(GitHubPayloadRetentionWorker.DefaultSweepInterval);
        await WaitForCompletionAsync(exitingWorker.ExecuteTask!, TimeSpan.FromSeconds(5));

        // When stores are registered, it waits for the first tick and then purges expired payloads.
        await using var fixture = await RetentionTestFixture.CreateAsync();
        var workerTimerClock = new SignalingTimeProvider(fixture.Clock);
        var expiredDigest = await fixture.WritePayloadAsync("""{"expired":true}""", fixture.Clock.GetUtcNow() - TimeSpan.FromDays(8));
        var freshDigest = await fixture.WritePayloadAsync("""{"fresh":true}""", fixture.Clock.GetUtcNow() - TimeSpan.FromDays(2));

        var services = new ServiceCollection()
            .AddLogging()
            .AddSingleton<ISqliteWriteExecutor>(fixture.Writer)
            .AddSingleton(fixture.Ledger)
            .AddSingleton<INoeQueue>(fixture.Queue)
            .AddSingleton<TimeProvider>(workerTimerClock)
            .AddNoeGitHubIngress(
                o =>
                {
                    o.PayloadDirectory = fixture.Options.PayloadDirectory;
                    o.WebhookSecrets = ["secret"];
                    o.ReconcileOnStartup = false;
                },
                c => c.ApiBase = new Uri("https://api.github.test"))
            .BuildServiceProvider();

        var registeredWorker = services.GetServices<IHostedService>().OfType<GitHubPayloadRetentionWorker>().Single();
        await registeredWorker.StartAsync(CancellationToken.None);
        await workerTimerClock.FirstTimerCreated.WaitAsync(TimeSpan.FromSeconds(5));
        // No startup sweep from the worker itself.
        Assert.True(fixture.Payloads.Exists(expiredDigest));

        fixture.Clock.Advance(GitHubPayloadRetentionWorker.DefaultSweepInterval);
        var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(5);
        while (fixture.Payloads.Exists(expiredDigest) && DateTime.UtcNow < deadline)
            await Task.Delay(20);

        await registeredWorker.StopAsync(CancellationToken.None);
        Assert.False(fixture.Payloads.Exists(expiredDigest));
        Assert.True(fixture.Payloads.Exists(freshDigest));
    }

    [Fact]
    public async Task M5_RetentionWorker_SwallowsTransientErrorsAndContinuesOnNextTick()
    {
        await using var fixture = await RetentionTestFixture.CreateAsync();
        var failingWriter = new FailOnceWriter(fixture.Writer);
        var inbox = new GitHubInboxStore(failingWriter, fixture.Ledger, fixture.Queue, () => new AuthorityTerm(1), fixture.Payloads, fixture.Clock);
        var expiredDigest = await fixture.WritePayloadAsync("""{"retry":true}""", fixture.Clock.GetUtcNow() - TimeSpan.FromDays(8));

        var services = new ServiceCollection()
            .AddSingleton(inbox)
            .AddSingleton(fixture.Payloads)
            .AddSingleton<TimeProvider>(fixture.Clock)
            .BuildServiceProvider();

        var timerClock = new SignalingTimeProvider(fixture.Clock);
        using var worker = new GitHubPayloadRetentionWorker(services, null, timerClock);
        await worker.StartAsync(CancellationToken.None);
        await timerClock.FirstTimerCreated.WaitAsync(TimeSpan.FromSeconds(5));

        // First tick fails transiently.
        fixture.Clock.Advance(GitHubPayloadRetentionWorker.DefaultSweepInterval);
        var firstDeadline = DateTime.UtcNow + TimeSpan.FromSeconds(5);
        while (!failingWriter.FailedOnce && DateTime.UtcNow < firstDeadline)
            await Task.Delay(20);
        Assert.True(failingWriter.FailedOnce);
        Assert.True(fixture.Payloads.Exists(expiredDigest));

        // Second tick succeeds and purges the expired blob.
        fixture.Clock.Advance(GitHubPayloadRetentionWorker.DefaultSweepInterval);
        var secondDeadline = DateTime.UtcNow + TimeSpan.FromSeconds(5);
        while (fixture.Payloads.Exists(expiredDigest) && DateTime.UtcNow < secondDeadline)
            await Task.Delay(20);
        await worker.StopAsync(CancellationToken.None);

        Assert.False(fixture.Payloads.Exists(expiredDigest));
    }

    // -------------------------------------------------------------------------
    // L2: Strict lowercase ASCII hex, ordinal .json suffix, matching shard prefix
    // -------------------------------------------------------------------------

    [Fact]
    public void L2_PurgeExpiredPayloads_SkipsUppercaseAndMismatchedShardEntries()
    {
        var temp = Directory.CreateTempSubdirectory("noe-ghh6ab-l2-");
        try
        {
            var now = new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero);
            var oldTime = (now - TimeSpan.FromDays(10)).UtcDateTime;
            var options = new GitHubIngressOptions { PayloadDirectory = Path.Combine(temp.FullName, "payloads") }.Validate();
            var payloads = new GitHubPayloadStore(options);
            var shaRoot = Path.Combine(options.PayloadDirectory, "sha256");

            string Create(string shard, string fileName)
            {
                var dir = Path.Combine(shaRoot, shard);
                Directory.CreateDirectory(dir);
                var path = Path.Combine(dir, fileName);
                File.WriteAllText(path, "{}");
                File.SetLastWriteTimeUtc(path, oldTime);
                return path;
            }

            var valid = Create("aa", new string('a', 64) + ".json");
            var upperShard = Create("AA", new string('a', 64) + ".json");
            var upperDigest = Create("aa", new string('A', 64) + ".json");
            var upperExt = Create("aa", new string('a', 64) + ".JSON");
            var wrongPrefix = Create("aa", new string('b', 64) + ".json");
            var nonHex = Create("aa", "not-a-digest.txt");

            var deleted = payloads.PurgeExpiredPayloads(TimeSpan.FromDays(7), now);

            Assert.Equal(1, deleted);
            Assert.False(File.Exists(valid));
            Assert.True(File.Exists(upperShard));
            Assert.True(File.Exists(upperDigest));
            Assert.True(File.Exists(upperExt));
            Assert.True(File.Exists(wrongPrefix));
            Assert.True(File.Exists(nonHex));
        }
        finally
        {
            temp.Delete(recursive: true);
        }
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    private static async Task WaitForCompletionAsync(Task task, TimeSpan timeout)
    {
        var completed = await Task.WhenAny(task, Task.Delay(timeout));
        Assert.Same(task, completed);
        await task;
    }

    private enum QueueEntryMode { None, WithHeadCommit }

    private sealed class SignalingTimeProvider(FakeTimeProvider inner) : TimeProvider
    {
        private readonly TaskCompletionSource _firstTimerCreated = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public Task FirstTimerCreated => _firstTimerCreated.Task;

        public override DateTimeOffset GetUtcNow() => inner.GetUtcNow();
        public override long GetTimestamp() => inner.GetTimestamp();
        public override long TimestampFrequency => inner.TimestampFrequency;
        public override TimeZoneInfo LocalTimeZone => inner.LocalTimeZone;

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            var timer = inner.CreateTimer(callback, state, dueTime, period);
            _firstTimerCreated.TrySetResult();
            return timer;
        }
    }

    private sealed class FailOnceWriter(ISqliteWriteExecutor inner) : ISqliteWriteExecutor
    {
        private int _failed;
        public bool FailedOnce => Volatile.Read(ref _failed) != 0;

        public ValueTask<T> ExecuteAsync<T>(Func<IWriteUnit, CancellationToken, ValueTask<T>> work, CancellationToken ct = default)
        {
            if (Interlocked.Exchange(ref _failed, 1) == 0)
                throw new InvalidOperationException("Transient writer error.");
            return inner.ExecuteAsync(work, ct);
        }
    }

    private sealed class MergeReconcilerHarness : HttpMessageHandler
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

        public MergeReconcilerHarness(GitRevision liveHead, GitRevision liveBase)
        {
            _liveHead = liveHead;
            _liveBase = liveBase;
            _app.GetPullRequestAsync(Repo, Arg.Any<int>(), Arg.Any<CancellationToken>())
                .Returns(call => new GitHubPullRequestState(
                    RestRepository,
                    call.ArgAt<int>(1),
                    UppercaseHeadSha ? _liveHead.Value.ToUpperInvariant() : _liveHead.Value,
                    UppercaseHeadSha ? _liveBase.Value.ToUpperInvariant() : _liveBase.Value,
                    BaseRef,
                    State,
                    false,
                    true,
                    "clean",
                    MergeCommitSha));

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
        public string RestRepository { get; set; } = Repo;
        public string BaseRef { get; set; } = Base;
        public string State { get; set; } = "open";
        public bool Merged { get; set; }
        public string? MergeCommitSha { get; set; }
        public bool UppercaseHeadSha { get; set; }
        public bool UppercaseGraphQlShas { get; set; }
        public QueueEntryMode QueueEntry { get; set; } = QueueEntryMode.None;
        public GitRevision? GroupHead { get; set; }

        public MergeRequest NewRequest(GitRevision expectedHead, GitRevision expectedBase, bool isMergeGroup = false) =>
            new(RequestId.New(), ProjectId.New(), Repo, PrNumber, Base, RoundKey.New(),
                expectedHead, expectedBase, Sha256Digest.Compute("policy"), new AuthorityTerm(1),
                isMergeGroup, null, _clock.GetUtcNow());

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            string FormatSha(string sha) => UppercaseGraphQlShas ? sha.ToUpperInvariant() : sha;
            var graphMergeCommit = MergeCommitSha is null ? null : new { oid = FormatSha(MergeCommitSha) };
            object? queueEntry = QueueEntry == QueueEntryMode.WithHeadCommit
                ? new { headCommit = new { oid = FormatSha((GroupHead ?? _liveHead).Value) } }
                : null;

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
                            headRefOid = FormatSha(_liveHead.Value),
                            headRefName = Branch,
                            headRepository = new { nameWithOwner = RestRepository },
                            baseRefOid = FormatSha(_liveBase.Value),
                            baseRefName = BaseRef,
                            merged = Merged,
                            mergeCommit = graphMergeCommit,
                            reviewDecision = "APPROVED",
                            mergeQueueEntry = queueEntry,
                        }
                    }
                }
            };
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = JsonContent.Create(body) });
        }
    }

    private sealed class RetentionTestFixture : IAsyncDisposable
    {
        private readonly DirectoryInfo _directory = Directory.CreateTempSubdirectory("noe-ghh6ab-ret-");
        private readonly MainSqliteWriterActor _actor;
        private readonly DeadlineScheduler _scheduler;

        private RetentionTestFixture(GitHubPayloadStore? payloadsOverride = null, FakeTimeProvider? clockOverride = null)
        {
            Clock = clockOverride ?? new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero));
            var dbPath = Path.Combine(_directory.FullName, "noe.db");
            _actor = new MainSqliteWriterActor(dbPath, new CommitNotifier());
            Writer = _actor;
            _scheduler = new DeadlineScheduler(Clock);
            Queue = new SqliteQueueEngine(Writer, new CommitNotifier(), _scheduler, new QueueEngineOptions { LeaseOwner = "ghh6ab-test" }, Clock);
            Ledger = new SqliteExecutionLedger(Writer, [], Clock, () => new AuthorityTerm(1));
            Options = new GitHubIngressOptions
            {
                PayloadDirectory = Path.Combine(_directory.FullName, "payloads"),
                WebhookSecrets = ["secret"],
            }.Validate();
            Payloads = payloadsOverride ?? new GitHubPayloadStore(Options, Clock);
            Inbox = new GitHubInboxStore(Writer, Ledger, Queue, () => new AuthorityTerm(1), Payloads, Clock);
        }

        public FakeTimeProvider Clock { get; }
        public ISqliteWriteExecutor Writer { get; }
        public SqliteQueueEngine Queue { get; }
        public SqliteExecutionLedger Ledger { get; }
        public GitHubIngressOptions Options { get; }
        public GitHubPayloadStore Payloads { get; }
        public GitHubInboxStore Inbox { get; }

        public static async Task<RetentionTestFixture> CreateAsync(GitHubPayloadStore? payloadsOverride = null, FakeTimeProvider? clockOverride = null)
        {
            var fixture = new RetentionTestFixture(payloadsOverride, clockOverride);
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

        public async Task<Sha256Digest> CommitDeliveryAsync(string deliveryId, string jsonBody, DateTimeOffset receivedAt, DateTimeOffset fileTimestamp)
        {
            var bytes = Encoding.UTF8.GetBytes(jsonBody);
            var digest = await WritePayloadAsync(jsonBody, fileTimestamp);
            var context = new GitHubDeliveryContext(deliveryId, "push", digest, GitHubPayloadStore.FormatRef(digest), bytes.Length, receivedAt, true);
            var envelope = new NoeEventEnvelope(
                Noe.Primitives.EventId.New(), "github.push", new ProjectId("proj-1"), new WorkspaceId("ws-1"),
                GitHubInboxStore.Source, receivedAt, deliveryId, null, jsonBody, EventRouting.React, null, 0, false);
            var record = new GitHubInboxRecord(
                new WebhookId($"github:{deliveryId}"),
                context,
                new NormalizedGitHubEvent(envelope, null, "octo/repo", 1, true, false),
                GitHubInboxStore.StatusAccepted,
                receivedAt + Options.ReceiptRetention);
            var committed = await Inbox.CommitAsync(record);
            Assert.Equal(GitHubInboxCommitStatus.Accepted, committed.Status);
            return digest;
        }

        public async ValueTask DisposeAsync()
        {
            await _actor.DisposeAsync();
            _directory.Delete(recursive: true);
        }
    }
}
