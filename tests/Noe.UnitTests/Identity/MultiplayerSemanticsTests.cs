using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Contracts.Policy;
using Noe.Contracts.Queues;
using Noe.Data.Writers;
using Noe.Identity.Multiplayer;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Queues.Engine;
using NSubstitute;

namespace Noe.UnitTests.Identity;

public sealed class MultiplayerSemanticsTests
{
    private static readonly DateTimeOffset BaseTime = new(2026, 12, 18, 17, 0, 0, TimeSpan.Zero);

    /// <summary>The workspace every helper principal belongs to unless a test says otherwise.</summary>
    private static readonly WorkspaceId Workspace = WorkspaceId.New();

    private static Principal Owner(UserId? userId = null, WorkspaceId? workspaceId = null) =>
        new(PrincipalKind.User, UserId: userId ?? UserId.New(), WorkspaceRole: WorkspaceRole.Owner,
            WorkspaceId: workspaceId ?? Workspace);

    private static Principal Collaborator(UserId? userId = null, WorkspaceId? workspaceId = null) =>
        new(PrincipalKind.User, UserId: userId ?? UserId.New(), WorkspaceRole: WorkspaceRole.Collaborator,
            WorkspaceId: workspaceId ?? Workspace);

    private static Principal Viewer(UserId? userId = null, WorkspaceId? workspaceId = null) =>
        new(PrincipalKind.User, UserId: userId ?? UserId.New(), WorkspaceRole: WorkspaceRole.Viewer,
            WorkspaceId: workspaceId ?? Workspace);

    private static NeedsYouRequestRecord OpenRequest(
        WorkspaceId workspaceId,
        ProjectId projectId,
        NeedsYouKind kind = NeedsYouKind.Decision,
        RequestId? requestId = null,
        long version = 1) =>
        new(
            RequestId: requestId ?? RequestId.New(),
            WorkspaceId: workspaceId,
            ProjectId: projectId,
            ThreadId: ThreadId.New(),
            Kind: kind,
            State: NeedsYouState.Open,
            Title: "Confirm deployment target",
            Version: version,
            AuthorityTerm: new AuthorityTerm(7),
            CreatedAt: BaseTime,
            UpdatedAt: BaseTime);

    private static (
        MultiplayerService Service,
        InMemoryMultiplayerStore Store,
        FakeTimeProvider Time,
        INoeQueue Queue,
        StaticAuthorityTermProvider Term)
        CreateInMemoryHarness(Action<MultiplayerOptions>? configure = null)
    {
        var options = new MultiplayerOptions { DefaultAuthorityTerm = new AuthorityTerm(7) };
        configure?.Invoke(options);
        var store = new InMemoryMultiplayerStore();
        var time = new FakeTimeProvider(BaseTime);
        var queue = Substitute.For<INoeQueue>();
        queue.CancelByKeyAsync(Arg.Any<QueueName>(), Arg.Any<string>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(true));
        var term = new StaticAuthorityTermProvider(options.DefaultAuthorityTerm);
        var service = new MultiplayerService(options, store, term, queue, time);
        return (service, store, time, queue, term);
    }

    private sealed class SqliteHarness : IAsyncDisposable
    {
        private readonly string _tempDir;
        public string DatabasePath { get; }
        public MainSqliteWriterActor Writer { get; }
        public SqliteMultiplayerStore Store { get; }
        public FakeTimeProvider Time { get; }
        public INoeQueue Queue { get; }
        public MultiplayerService Service { get; }

        private SqliteHarness(string tempDir, string dbPath, MainSqliteWriterActor writer, SqliteMultiplayerStore store, FakeTimeProvider time, INoeQueue queue, MultiplayerService service)
        {
            _tempDir = tempDir;
            DatabasePath = dbPath;
            Writer = writer;
            Store = store;
            Time = time;
            Queue = queue;
            Service = service;
        }

        public static async Task<SqliteHarness> CreateAsync(Action<MultiplayerOptions>? configure = null)
        {
            string tempDir = Path.Combine(Path.GetTempPath(), "noe-p03-" + Guid.CreateVersion7().ToString("N"));
            Directory.CreateDirectory(tempDir);
            string dbPath = Path.Combine(tempDir, "noe.db");

            var notifier = new CommitNotifier();
            var writer = new MainSqliteWriterActor(dbPath, notifier);
            var store = new SqliteMultiplayerStore(writer, dbPath);
            await store.InitializeAsync();

            var options = new MultiplayerOptions { DefaultAuthorityTerm = new AuthorityTerm(9) };
            configure?.Invoke(options);
            var time = new FakeTimeProvider(BaseTime);
            var queue = Substitute.For<INoeQueue>();
            queue.CancelByKeyAsync(Arg.Any<QueueName>(), Arg.Any<string>(), Arg.Any<CancellationToken>())
                .Returns(ValueTask.FromResult(true));
            var service = new MultiplayerService(options, store, new StaticAuthorityTermProvider(options.DefaultAuthorityTerm), queue, time);

            return new SqliteHarness(tempDir, dbPath, writer, store, time, queue, service);
        }

        public async ValueTask DisposeAsync()
        {
            await Writer.DisposeAsync();
            SqliteConnection.ClearAllPools();
            try
            {
                if (Directory.Exists(_tempDir))
                {
                    Directory.Delete(_tempDir, recursive: true);
                }
            }
            catch (IOException)
            {
                // Ignore transient cleanup lock on test teardown.
            }
        }
    }

    // -------------------------------------------------------------------------
    // T23: Atomic first-responder claim races
    // -------------------------------------------------------------------------

    [Fact]
    public async Task T23_InMemory_ClaimRace_32ConcurrentTasks_ExactlyOneWinner()
    {
        var (service, _, _, _, _) = CreateInMemoryHarness();
        var workspaceId = Workspace;
        var projectId = ProjectId.New();
        NeedsYouRequestRecord request = OpenRequest(workspaceId, projectId);
        await service.RegisterNeedsYouRequestAsync(request);

        Principal[] racers = Enumerable.Range(0, 32).Select(_ => Collaborator()).ToArray();
        using var gate = new ManualResetEventSlim(false);

        Task<NoeResult<NeedsYouClaimResult>>[] tasks = racers.Select(racer => Task.Run(async () =>
        {
            gate.Wait();
            return await service.ClaimNeedsYouAsync(request.RequestId, racer, TimeSpan.FromMinutes(10));
        })).ToArray();

        gate.Set();
        NoeResult<NeedsYouClaimResult>[] results = await Task.WhenAll(tasks);

        NoeResult<NeedsYouClaimResult>[] winners = results.Where(r => r.IsSuccess).ToArray();
        NoeResult<NeedsYouClaimResult>[] losers = results.Where(r => !r.IsSuccess).ToArray();

        Assert.Single(winners);
        Assert.Equal(31, losers.Length);

        UserId winnerId = winners[0].Value.ClaimedBy!.Value;
        foreach (NoeResult<NeedsYouClaimResult> loser in losers)
        {
            Assert.Equal(NoeErrorCode.Conflict, loser.Error!.Code);
            Assert.Contains(MultiplayerConstants.AlreadyClaimedPrefix, loser.Error.Message, StringComparison.Ordinal);
            Assert.Contains(winnerId.Value, loser.Error.Message, StringComparison.Ordinal);
        }
    }

    [Fact]
    public async Task T23_Sqlite_ClaimRace_32ConcurrentTasks_ExactlyOneWinner_UniqueConstraintEnforced()
    {
        await using SqliteHarness harness = await SqliteHarness.CreateAsync();
        var workspaceId = Workspace;
        var projectId = ProjectId.New();
        NeedsYouRequestRecord request = OpenRequest(workspaceId, projectId);
        await harness.Service.RegisterNeedsYouRequestAsync(request);

        Principal[] racers = Enumerable.Range(0, 32).Select(_ => Collaborator()).ToArray();
        using var gate = new ManualResetEventSlim(false);

        Task<NoeResult<NeedsYouClaimResult>>[] tasks = racers.Select(racer => Task.Run(async () =>
        {
            gate.Wait();
            return await harness.Service.ClaimNeedsYouAsync(request.RequestId, racer, TimeSpan.FromMinutes(10));
        })).ToArray();

        gate.Set();
        NoeResult<NeedsYouClaimResult>[] results = await Task.WhenAll(tasks);

        NoeResult<NeedsYouClaimResult>[] winners = results.Where(r => r.IsSuccess).ToArray();
        NoeResult<NeedsYouClaimResult>[] losers = results.Where(r => !r.IsSuccess).ToArray();

        Assert.Single(winners);
        Assert.Equal(31, losers.Length);

        UserId winnerId = winners[0].Value.ClaimedBy!.Value;
        foreach (NoeResult<NeedsYouClaimResult> loser in losers)
        {
            Assert.Equal(NoeErrorCode.Conflict, loser.Error!.Code);
            Assert.Contains(MultiplayerConstants.AlreadyClaimedPrefix, loser.Error.Message, StringComparison.Ordinal);
            Assert.Contains(winnerId.Value, loser.Error.Message, StringComparison.Ordinal);
        }

        // Verify raw SQLite table enforces exactly 1 row in needs_you_claims.
        await using var conn = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = harness.DatabasePath,
            Mode = SqliteOpenMode.ReadOnly
        }.ToString());
        await conn.OpenAsync();
        await using SqliteCommand cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT COUNT(*), MIN(claimed_by_user_id) FROM needs_you_claims WHERE request_id = @id;";
        cmd.Parameters.AddWithValue("@id", request.RequestId.Value);
        await using SqliteDataReader reader = await cmd.ExecuteReaderAsync();
        Assert.True(await reader.ReadAsync());
        Assert.Equal(1L, reader.GetInt64(0));
        Assert.Equal(winnerId.Value, reader.GetString(1));
    }

    [Fact]
    public async Task NeedsYou_Sqlite_QueuedExpiryIsOneShotAndCannotReopenRenewal()
    {
        await using var harness = await SqliteHarness.CreateAsync();
        await harness.Writer.ExecuteAsync(async (unit, token) =>
        {
            await QueueSchemaInitializer.InitializeAsync(unit.Connection, unit.Transaction, token);
            return 0;
        });
        await using var scheduler = new DeadlineScheduler(harness.Time);
        using var queue = new SqliteQueueEngine(harness.Writer, new CommitNotifier(), scheduler, timeProvider: harness.Time);
        var service = new MultiplayerService(new MultiplayerOptions(), harness.Store, queue: queue, timeProvider: harness.Time);
        var request = OpenRequest(Workspace, ProjectId.New());
        var actor = Collaborator();
        await service.RegisterNeedsYouRequestAsync(request);
        harness.Time.Advance(TimeSpan.FromTicks(1234)); // SQLite and queue_items store millisecond timestamps.
        var first = (await service.ClaimNeedsYouAsync(request.RequestId, actor)).Value;
        harness.Time.Advance(TimeSpan.FromMinutes(5));
        var renewal = (await service.ClaimNeedsYouAsync(request.RequestId, actor, expectedVersion: first.Version)).Value;
        Assert.Equal(renewal.ClaimExpiresAt, (await service.GetNeedsYouRequestAsync(request.RequestId))!.ClaimExpiresAt);
        Assert.Empty(await DequeueAsync());

        harness.Time.SetUtcNow(first.ClaimExpiresAt!.Value);
        var (staleLease, stale) = await TakeDeadlineAsync(first);
        Assert.False(await ApplyAsync(stale));
        Assert.True(await queue.AckAsync(staleLease, default));
        Assert.Equal(actor.UserId, (await service.GetNeedsYouRequestAsync(request.RequestId))!.ClaimedByUserId);

        harness.Time.SetUtcNow(renewal.ClaimExpiresAt!.Value);
        var (dueLease, due) = await TakeDeadlineAsync(renewal);
        Assert.False(await ApplyAsync(due with { ExpectedVersion = first.Version }));
        Assert.False(await ApplyAsync(due with { ExpectedExpiresAtUtc = first.ClaimExpiresAt.Value }));
        Assert.True(await ApplyAsync(due));
        Assert.False(await ApplyAsync(due));
        Assert.True(await queue.AckAsync(dueLease, default));
        Assert.Empty(await DequeueAsync());
        var reopened = await harness.Store.GetNeedsYouRequestAsync(request.RequestId, default);
        Assert.Equal(NeedsYouState.Open, reopened!.State);
        Assert.Equal(renewal.Version + 1, reopened.Version);
        Assert.Null(reopened.ClaimedByUserId);
        Assert.Null(reopened.ClaimedAt);
        Assert.Null(reopened.ClaimExpiresAt);
        Assert.True((await service.ClaimNeedsYouAsync(request.RequestId, Collaborator(), expectedVersion: reopened.Version)).IsSuccess);

        ValueTask<IReadOnlyList<QueueLease>> DequeueAsync() =>
            queue.DequeueAsync(NeedsYouClaimDeadline.Queue, QueueLane.Default, 10, TimeSpan.FromSeconds(30), default);

        async Task<(QueueLease, NeedsYouClaimDeadline)> TakeDeadlineAsync(NeedsYouClaimResult claim)
        {
            var lease = Assert.Single(await DequeueAsync());
            var payload = JsonSerializer.Deserialize<NeedsYouClaimDeadline>(lease.PayloadJson, NoeJsonConventions.Options);
            Assert.NotNull(payload);
            Assert.Equal(new NeedsYouClaimDeadline(claim.RequestId, claim.Version, claim.ClaimExpiresAt!.Value), payload);
            return (lease, payload);
        }

        ValueTask<bool> ApplyAsync(NeedsYouClaimDeadline item) =>
            service.TryReopenExpiredClaimAsync(item.RequestId, item.ExpectedVersion, item.ExpectedExpiresAtUtc);
    }

    [Fact]
    public async Task NeedsYou_InMemory_RejectsEarlyAndStaleDeadlinesAndReopensOnRead()
    {
        var (service, store, time, queue, _) = CreateInMemoryHarness();
        var request = OpenRequest(Workspace, ProjectId.New());
        await service.RegisterNeedsYouRequestAsync(request);
        var actor = Collaborator();
        var first = (await service.ClaimNeedsYouAsync(request.RequestId, actor)).Value;
        time.Advance(TimeSpan.FromMinutes(1));
        var renewed = (await service.ClaimNeedsYouAsync(request.RequestId, actor)).Value;
        await queue.Received(2).EnqueueAsync(NeedsYouClaimDeadline.Queue, Arg.Any<EnqueueRequest>(), Arg.Any<CancellationToken>());
        time.SetUtcNow(first.ClaimExpiresAt!.Value);
        Assert.False(await service.TryReopenExpiredClaimAsync(request.RequestId, first.Version, first.ClaimExpiresAt.Value));
        Assert.False(await service.TryReopenExpiredClaimAsync(request.RequestId, renewed.Version, renewed.ClaimExpiresAt!.Value));
        Assert.Equal(NeedsYouState.Claimed, (await service.GetNeedsYouRequestAsync(request.RequestId))!.State);

        time.SetUtcNow(renewed.ClaimExpiresAt.Value);
        Assert.False(await service.TryReopenExpiredClaimAsync(request.RequestId, first.Version, renewed.ClaimExpiresAt.Value));
        Assert.False(await service.TryReopenExpiredClaimAsync(request.RequestId, renewed.Version, first.ClaimExpiresAt.Value));
        var withoutWorker = new MultiplayerService(new MultiplayerOptions(), store, timeProvider: time);
        var reopened = await withoutWorker.GetNeedsYouRequestAsync(request.RequestId);
        Assert.Equal(NeedsYouState.Open, reopened!.State);
        Assert.Equal(renewed.Version + 1, reopened.Version);
        Assert.Null(reopened.ClaimedByUserId);
        Assert.Null(reopened.ClaimedAt);
        Assert.Null(reopened.ClaimExpiresAt);
        Assert.False(await service.TryReopenExpiredClaimAsync(request.RequestId, renewed.Version, renewed.ClaimExpiresAt.Value));
        Assert.Equal(reopened, await store.GetNeedsYouRequestAsync(request.RequestId, default));
        Assert.True((await service.ClaimNeedsYouAsync(request.RequestId, actor, expectedVersion: reopened.Version)).IsSuccess);
        Assert.True((await service.ReleaseNeedsYouAsync(request.RequestId, actor)).IsSuccess);
        var audit = await store.QueryAuditAsync(new AuditQueryFilter(ProjectId: request.ProjectId), default);
        Assert.Equal(["needs_you.claim", "needs_you.claim_renew", "needs_you.claim", "needs_you.release"],
            audit.Select(x => x.Entry.Action));
    }

    [Fact]
    public async Task NeedsYou_Sqlite_AuditFailureRollsBackClaimRenewalAndRelease()
    {
        await using var harness = await SqliteHarness.CreateAsync();
        var service = harness.Service;
        var request = OpenRequest(Workspace, ProjectId.New());
        await service.RegisterNeedsYouRequestAsync(request);
        var actor = Collaborator();

        // Fail the second audit insert, after the request, claim and audit_log rows were written.
        await SetAuditFailureAsync(true);
        await Assert.ThrowsAsync<SqliteException>(async () => await service.ClaimNeedsYouAsync(request.RequestId, actor));
        Assert.Equal(request, await service.GetNeedsYouRequestAsync(request.RequestId));
        Assert.Empty(await harness.Store.QueryAuditAsync(new AuditQueryFilter(), default));
        harness.Queue.DidNotReceive().Enqueue(Arg.Any<IWriteUnit>(), Arg.Any<QueueName>(), Arg.Any<EnqueueRequest>());

        await SetAuditFailureAsync(false);
        Assert.True((await service.ClaimNeedsYouAsync(request.RequestId, actor)).IsSuccess);
        var claimed = await service.GetNeedsYouRequestAsync(request.RequestId);
        harness.Time.Advance(TimeSpan.FromMinutes(1));
        await SetAuditFailureAsync(true);
        await Assert.ThrowsAsync<SqliteException>(async () => await service.ClaimNeedsYouAsync(request.RequestId, actor));
        Assert.Equal(claimed, await service.GetNeedsYouRequestAsync(request.RequestId));
        await Assert.ThrowsAsync<SqliteException>(async () => await service.ReleaseNeedsYouAsync(request.RequestId, actor));
        Assert.Equal(claimed, await service.GetNeedsYouRequestAsync(request.RequestId));
        await SetAuditFailureAsync(false);
        Assert.True((await service.ReleaseNeedsYouAsync(request.RequestId, actor)).IsSuccess);
        var audit = await harness.Store.QueryAuditAsync(new AuditQueryFilter(WorkspaceId: request.WorkspaceId), default);
        Assert.Equal(["needs_you.claim", "needs_you.release"], audit.Select(x => x.Entry.Action));
        Assert.All(audit, entry => Assert.Equal(actor.UserId, entry.Entry.Attribution.ActorUserId));

        async Task SetAuditFailureAsync(bool fail)
        {
            await harness.Writer.ExecuteAsync(async (unit, token) =>
            {
                await using var command = unit.Connection.CreateCommand();
                command.Transaction = unit.Transaction;
                command.CommandText = fail ? """
                    CREATE TRIGGER reject_audit BEFORE INSERT ON audit_log_meta
                    BEGIN SELECT RAISE(ABORT, 'simulated audit failure'); END;
                    """ : "DROP TRIGGER reject_audit;";
                return await command.ExecuteNonQueryAsync(token);
            });
        }
    }

    [Fact]
    public async Task NeedsYou_InMemory_FailedDeadlineAndCancelledReleaseLeaveStateAndAuditTogether()
    {
        var (service, store, time, queue, _) = CreateInMemoryHarness();
        var request = OpenRequest(Workspace, ProjectId.New());
        await service.RegisterNeedsYouRequestAsync(request);
        var actor = Collaborator();
        queue.EnqueueAsync(NeedsYouClaimDeadline.Queue, Arg.Any<EnqueueRequest>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromException<EnqueueResult>(new IOException("simulated queue failure")));
        await Assert.ThrowsAsync<IOException>(async () => await service.ClaimNeedsYouAsync(request.RequestId, actor));
        Assert.Equal(request, await service.GetNeedsYouRequestAsync(request.RequestId));
        Assert.Empty(await store.QueryAuditAsync(new AuditQueryFilter(), default));

        var withoutQueue = new MultiplayerService(new MultiplayerOptions(), store, timeProvider: time);
        Assert.True((await withoutQueue.ClaimNeedsYouAsync(request.RequestId, actor)).IsSuccess);
        using var cancelled = new CancellationTokenSource();
        cancelled.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () =>
            await withoutQueue.ReleaseNeedsYouAsync(request.RequestId, actor, ct: cancelled.Token));
        Assert.Equal(actor.UserId, (await service.GetNeedsYouRequestAsync(request.RequestId))!.ClaimedByUserId);
        Assert.Equal("needs_you.claim", Assert.Single(await store.QueryAuditAsync(new AuditQueryFilter(), default)).Entry.Action);
    }

    [Fact]
    public async Task NeedsYou_InvalidTtlOrCancellationDoesNotMutateOrAudit()
    {
        var (service, store, _, queue, _) = CreateInMemoryHarness();
        var request = OpenRequest(Workspace, ProjectId.New());
        await service.RegisterNeedsYouRequestAsync(request);
        var actor = Collaborator();
        foreach (var ttl in new[] { TimeSpan.Zero, TimeSpan.FromTicks(-1), TimeSpan.MaxValue, DateTimeOffset.MaxValue - BaseTime + TimeSpan.FromTicks(1) })
        {
            var result = await service.ClaimNeedsYouAsync(request.RequestId, actor, ttl);
            Assert.Equal(NoeErrorCode.ValidationFailed, result.Error!.Code);
        }

        using var cancelled = new CancellationTokenSource();
        cancelled.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () =>
            await service.ClaimNeedsYouAsync(request.RequestId, actor, ct: cancelled.Token));
        Assert.Equal(request, await service.GetNeedsYouRequestAsync(request.RequestId));
        Assert.Empty(await store.QueryAuditAsync(new AuditQueryFilter(), default));
        await queue.DidNotReceive().EnqueueAsync(Arg.Any<QueueName>(), Arg.Any<EnqueueRequest>(), Arg.Any<CancellationToken>());
    }

    [Fact]
    public async Task NeedsYou_ClaimRenewal_ExpiryReclaim_AndReleaseRules()
    {
        var (service, _, time, _, _) = CreateInMemoryHarness();
        Principal alice = Collaborator();
        Principal bob = Collaborator();
        Principal owner = Owner();
        NeedsYouRequestRecord req = OpenRequest(Workspace, ProjectId.New());
        await service.RegisterNeedsYouRequestAsync(req);

        // Alice claims
        var first = await service.ClaimNeedsYouAsync(req.RequestId, alice, TimeSpan.FromMinutes(10));
        Assert.True(first.IsSuccess);
        Assert.Equal(alice.UserId, first.Value.ClaimedBy);
        long v1 = first.Value.Version;

        // Same user renews idempotently
        time.Advance(TimeSpan.FromMinutes(5));
        var renewed = await service.ClaimNeedsYouAsync(req.RequestId, alice, TimeSpan.FromMinutes(10));
        Assert.True(renewed.IsSuccess);
        Assert.Equal(alice.UserId, renewed.Value.ClaimedBy);
        Assert.Equal(v1 + 1, renewed.Value.Version);

        // Bob blocked before expiry
        var bobEarly = await service.ClaimNeedsYouAsync(req.RequestId, bob, TimeSpan.FromMinutes(10));
        Assert.False(bobEarly.IsSuccess);
        Assert.Equal(NoeErrorCode.Conflict, bobEarly.Error!.Code);

        // Bob cannot release Alice's claim
        var bobRelease = await service.ReleaseNeedsYouAsync(req.RequestId, bob);
        Assert.False(bobRelease.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, bobRelease.Error!.Code);

        // After TTL expires, Bob can reclaim
        time.Advance(TimeSpan.FromMinutes(11));
        var bobReclaim = await service.ClaimNeedsYouAsync(req.RequestId, bob, TimeSpan.FromMinutes(10));
        Assert.True(bobReclaim.IsSuccess);
        Assert.Equal(bob.UserId, bobReclaim.Value.ClaimedBy);

        // Workspace owner override can release Bob's claim
        var ownerRelease = await service.ReleaseNeedsYouAsync(req.RequestId, owner);
        Assert.True(ownerRelease.IsSuccess);
        Assert.Equal(NeedsYouState.Open, ownerRelease.Value.State);
        Assert.Null(ownerRelease.Value.ClaimedBy);
    }

    [Fact]
    public async Task NeedsYou_Answer_RequiresClaimant_CancelsPushEscalation_AndRejectsTerminalStates()
    {
        await using SqliteHarness harness = await SqliteHarness.CreateAsync();
        Principal alice = Collaborator();
        Principal bob = Collaborator();
        var workspaceId = Workspace;
        NeedsYouRequestRecord req = OpenRequest(workspaceId, ProjectId.New(), NeedsYouKind.Approval);
        await harness.Service.RegisterNeedsYouRequestAsync(req);

        var claim = await harness.Service.ClaimNeedsYouAsync(req.RequestId, alice, TimeSpan.FromMinutes(10));
        Assert.True(claim.IsSuccess);

        // Non-claimant Bob is rejected
        var bobAnswer = await harness.Service.AnswerNeedsYouAsync(req.RequestId, bob, """{"approved":true}""");
        Assert.False(bobAnswer.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, bobAnswer.Error!.Code);

        // Alice answers successfully and cancels push-escalate:{requestId}
        var aliceAnswer = await harness.Service.AnswerAsync(alice, req.RequestId, claim.Value.Version, """{"approved":true}""", CancellationToken.None);
        Assert.True(aliceAnswer.IsSuccess);
        Assert.Equal(NeedsYouState.Answered, aliceAnswer.Value.State);

        await harness.Queue.Received(1).CancelByKeyAsync(
            new QueueName(MultiplayerOptions.DefaultPushEscalationQueueName),
            MultiplayerConstants.PushEscalationIdempotencyKey(req.RequestId),
            Arg.Any<CancellationToken>());
        Assert.Equal("notifications", MultiplayerOptions.DefaultPushEscalationQueueName);

        // Answering again fails as terminal state
        var secondAnswer = await harness.Service.AnswerNeedsYouAsync(req.RequestId, alice, """{"approved":false}""");
        Assert.False(secondAnswer.IsSuccess);
        Assert.Equal(NoeErrorCode.Conflict, secondAnswer.Error!.Code);
    }

    [Theory]
    [InlineData("")]
    [InlineData("sk-live-super-secret-value")]
    [InlineData("""{"token":"sk-live-super-secret-value"}""")]
    [InlineData("""{"secret_ref":"secret_ref:bind_123","raw":"sk-leak"}""")]
    [InlineData("""{"secret_ref":"not-prefixed-123"}""")]
    public async Task NeedsYou_SecretKind_RejectsPlaintext_AndNeverStoresOrAuditsRawSecret(string payload)
    {
        var (service, store, _, queue, _) = CreateInMemoryHarness();
        Principal alice = Collaborator();
        var workspaceId = Workspace;
        NeedsYouRequestRecord req = OpenRequest(workspaceId, ProjectId.New(), NeedsYouKind.Secret);
        await service.RegisterNeedsYouRequestAsync(req);

        var claim = await service.ClaimNeedsYouAsync(req.RequestId, alice, TimeSpan.FromMinutes(10));
        Assert.True(claim.IsSuccess);

        var rejected = await service.AnswerNeedsYouAsync(req.RequestId, alice, payload);
        Assert.False(rejected.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, rejected.Error!.Code);

        // Request remains claimed & unanswered, escalation was NOT cancelled.
        NeedsYouRequestRecord? stored = await service.GetNeedsYouRequestAsync(req.RequestId);
        Assert.Equal(NeedsYouState.Claimed, stored!.State);
        Assert.Null(stored.AnswerRef);
        await queue.DidNotReceive().CancelByKeyAsync(Arg.Any<QueueName>(), Arg.Any<string>(), Arg.Any<CancellationToken>());

        string auditJsonl = await store.ExportJsonlAsync(new AuditQueryFilter(WorkspaceId: workspaceId), CancellationToken.None);
        Assert.DoesNotContain("sk-live-super-secret-value", auditJsonl, StringComparison.Ordinal);
        Assert.DoesNotContain("sk-leak", auditJsonl, StringComparison.Ordinal);
    }

    [Fact]
    public async Task NeedsYou_SecretKind_AcceptsOpaqueSecretRefOnly()
    {
        var (service, _, _, queue, _) = CreateInMemoryHarness();
        Principal alice = Collaborator();
        NeedsYouRequestRecord req = OpenRequest(Workspace, ProjectId.New(), NeedsYouKind.Secret);
        await service.RegisterNeedsYouRequestAsync(req);

        var claim = await service.ClaimNeedsYouAsync(req.RequestId, alice, TimeSpan.FromMinutes(10));
        Assert.True(claim.IsSuccess);

        var accepted = await service.AnswerAsync(alice, req.RequestId, claim.Value.Version, """{"secret_ref":"secret_ref:vault_handle_01"}""", CancellationToken.None);
        Assert.True(accepted.IsSuccess);
        Assert.Equal(NeedsYouState.Answered, accepted.Value.State);

        NeedsYouRequestRecord? stored = await service.GetNeedsYouRequestAsync(req.RequestId);
        Assert.Equal("secret_ref:vault_handle_01", stored!.AnswerRef);
        await queue.Received(1).CancelByKeyAsync(
            new QueueName(MultiplayerOptions.DefaultPushEscalationQueueName),
            $"push-escalate:{req.RequestId.Value}",
            Arg.Any<CancellationToken>());
    }

    // -------------------------------------------------------------------------
    // aside chat isolation
    // -------------------------------------------------------------------------

    [Fact]
    public async Task T23_AsideIsolation_NeverEnqueuesBotTurn_AndViewerIsReadOnly()
    {
        await using SqliteHarness harness = await SqliteHarness.CreateAsync();
        Principal collab = Collaborator();
        Principal viewer = Viewer();
        var workspaceId = Workspace;
        var threadId = ThreadId.New();

        var posted = await harness.Service.PostAsideMessageAsync(collab, workspaceId, threadId, "aside check with Ana before telling bot");
        Assert.True(posted.IsSuccess);
        Assert.True(posted.Value.IsAside);
        Assert.False(posted.Value.WakesBot);
        Assert.True(posted.Value.ExcludeFromModelContext);
        Assert.True(posted.Value.ExcludeFromSharedSnapshots);

        // Bot queue MUST NEVER receive an enqueue.
        await harness.Queue.DidNotReceive().EnqueueAsync(Arg.Any<QueueName>(), Arg.Any<EnqueueRequest>(), Arg.Any<CancellationToken>());
        await harness.Queue.DidNotReceive().EnqueueBatchAsync(Arg.Any<QueueName>(), Arg.Any<IReadOnlyList<EnqueueRequest>>(), Arg.Any<CancellationToken>());
        harness.Queue.DidNotReceive().Enqueue(Arg.Any<IWriteUnit>(), Arg.Any<QueueName>(), Arg.Any<EnqueueRequest>());

        // Viewer may read, may NOT post or promote.
        var viewerRead = await harness.Service.ListAsideMessagesAsync(viewer, threadId);
        Assert.True(viewerRead.IsSuccess);
        Assert.Single(viewerRead.Value);

        var viewerPost = await harness.Service.PostAsideAsync(viewer, threadId, "viewer try", CancellationToken.None);
        Assert.False(viewerPost.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, viewerPost.Error!.Code);

        var viewerPromote = await harness.Service.PromoteAsideAsync(viewer, threadId, posted.Value.EventId, CancellationToken.None);
        Assert.False(viewerPromote.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, viewerPromote.Error!.Code);

        // Collaborator explicitly promotes aside to a separate bot-visible message.
        var promoted = await harness.Service.PromoteAsideAsync(collab, threadId, posted.Value.EventId, CancellationToken.None);
        Assert.True(promoted.IsSuccess);
        Assert.NotEqual(posted.Value.EventId, promoted.Value);

        IReadOnlyList<PromotedMessageRecord> promotedList = await harness.Service.ListPromotedMessagesAsync(threadId);
        Assert.Single(promotedList);
        Assert.Equal(posted.Value.EventId, promotedList[0].SourceAsideEventId);
    }

    // -------------------------------------------------------------------------
    // runAs escalation refusal & provider grants
    // -------------------------------------------------------------------------

    [Fact]
    public async Task T23_RunAs_EscalationRefusal_Grants_Revocation_Expiry_AndViewerBlock()
    {
        await using SqliteHarness harness = await SqliteHarness.CreateAsync();
        var workspaceId = Workspace;
        var projectId = ProjectId.New();
        var otherProjectId = ProjectId.New();
        var provider = new ProviderInstanceId("claude-personal-mario");

        Principal mario = Owner();
        Principal ana = Collaborator();
        Principal viewer = Viewer();

        // Viewer cannot run turns or invoke mutations.
        var viewerRun = await harness.Service.ResolveRunAsAsync(viewer, workspaceId, provider, RunAsPolicy.BotDefault, null, CancellationToken.None);
        Assert.False(viewerRun.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, viewerRun.Error!.Code);

        // Collaborator Actor policy succeeds only for self, denies impersonating Owner.
        var selfRun = await harness.Service.ResolveRunAsForUserAsync(ana, workspaceId, ana.UserId!.Value, provider, RunAsPolicy.Actor, null);
        Assert.True(selfRun.IsSuccess);
        Assert.Equal(ana.UserId, selfRun.Value.ActorUserId);
        Assert.Equal(ana.UserId, selfRun.Value.RunAsUserId);

        var impersonate = await harness.Service.ResolveRunAsForUserAsync(ana, workspaceId, mario.UserId!.Value, provider, RunAsPolicy.Actor, null);
        Assert.False(impersonate.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, impersonate.Error!.Code);
        Assert.Contains(MultiplayerConstants.RunAsEscalationDeniedPrefix, impersonate.Error.Message, StringComparison.Ordinal);

        // BotDefault uses workspace principal (RunAsUserId == null), never escalates to Owner.
        var botDefault = await harness.Service.ResolveRunAsAsync(ana, workspaceId, provider, RunAsPolicy.BotDefault, null, CancellationToken.None);
        Assert.True(botDefault.IsSuccess);
        Assert.Equal(ana.UserId, botDefault.Value.ActorUserId);
        Assert.Null(botDefault.Value.RunAsUserId);

        var botDefaultEscalation = await harness.Service.ResolveRunAsForUserAsync(ana, workspaceId, mario.UserId.Value, provider, RunAsPolicy.BotDefault, null);
        Assert.False(botDefaultEscalation.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, botDefaultEscalation.Error!.Code);

        // ExplicitGrant without grant fails closed.
        var missingGrant = await harness.Service.ResolveRunAsForUserAsync(ana, workspaceId, mario.UserId.Value, provider, RunAsPolicy.ExplicitGrant, null);
        Assert.False(missingGrant.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, missingGrant.Error!.Code);

        // Owner grants provider access to Ana for 30 minutes on projectId.
        var created = await harness.Service.CreateProviderGrantAsync(
            mario,
            workspaceId,
            provider,
            MultiplayerConstants.UserGrantee(ana.UserId.Value),
            scope: "turns:execute",
            projectId: projectId,
            ttl: TimeSpan.FromMinutes(30));
        Assert.True(created.IsSuccess);

        // Succeeds on matching project.
        var granted = await harness.Service.ResolveRunAsForUserAsync(ana, workspaceId, mario.UserId.Value, provider, RunAsPolicy.ExplicitGrant, created.Value.GrantId, projectId);
        Assert.True(granted.IsSuccess);
        Assert.Equal(ana.UserId, granted.Value.ActorUserId);
        Assert.Equal(mario.UserId, granted.Value.RunAsUserId);
        Assert.Equal(created.Value.GrantId, granted.Value.GrantId);

        // Fails on non-matching project.
        var wrongProject = await harness.Service.ResolveRunAsForUserAsync(ana, workspaceId, mario.UserId.Value, provider, RunAsPolicy.ExplicitGrant, created.Value.GrantId, otherProjectId);
        Assert.False(wrongProject.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, wrongProject.Error!.Code);

        // Fails immediately after expiry.
        harness.Time.Advance(TimeSpan.FromMinutes(31));
        var expired = await harness.Service.ResolveRunAsForUserAsync(ana, workspaceId, mario.UserId.Value, provider, RunAsPolicy.ExplicitGrant, created.Value.GrantId, projectId);
        Assert.False(expired.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, expired.Error!.Code);

        // Fresh grant fails immediately after revocation.
        var created2 = await harness.Service.CreateProviderGrantAsync(
            mario,
            workspaceId,
            provider,
            MultiplayerConstants.UserGrantee(ana.UserId.Value),
            scope: "turns:execute",
            ttl: TimeSpan.FromHours(1));
        Assert.True(created2.IsSuccess);
        var okBeforeRevoke = await harness.Service.ResolveRunAsAsync(ana, workspaceId, provider, RunAsPolicy.ExplicitGrant, created2.Value.GrantId, CancellationToken.None);
        Assert.True(okBeforeRevoke.IsSuccess);

        var revoked = await harness.Service.RevokeProviderGrantAsync(mario, workspaceId, created2.Value.GrantId);
        Assert.True(revoked.IsSuccess);
        var deniedAfterRevoke = await harness.Service.ResolveRunAsAsync(ana, workspaceId, provider, RunAsPolicy.ExplicitGrant, created2.Value.GrantId, CancellationToken.None);
        Assert.False(deniedAfterRevoke.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, deniedAfterRevoke.Error!.Code);
    }

    [Fact]
    public async Task CrossWorkspaceActors_CannotRunAsRevokeGrantsUseAsidesOrTouchNeedsYou()
    {
        var (service, _, _, _, _) = CreateInMemoryHarness();
        var foreignWs = WorkspaceId.New();
        var provider = new ProviderInstanceId("claude-team");
        Principal owner = Owner();
        Principal outsider = Owner(workspaceId: foreignWs);
        Principal unscoped = Collaborator() with { WorkspaceId = null };

        // runAs: naming another workspace never borrows its principal or its workspace grants.
        foreach (var stranger in new[] { outsider, unscoped })
        {
            var runAs = await service.ResolveRunAsAsync(stranger, Workspace, provider, RunAsPolicy.BotDefault, null, CancellationToken.None);
            Assert.False(runAs.IsSuccess);
            Assert.Equal(NoeErrorCode.PolicyDenied, runAs.Error!.Code);
        }

        var workspaceGrant = await service.CreateProviderGrantAsync(
            owner, Workspace, provider, MultiplayerConstants.WorkspaceGrantee(Workspace), scope: "turns:execute", ttl: TimeSpan.FromHours(1));
        Assert.True(workspaceGrant.IsSuccess);
        var borrowed = await service.ResolveRunAsForUserAsync(
            outsider, Workspace, owner.UserId!.Value, provider, RunAsPolicy.ExplicitGrant, workspaceGrant.Value.GrantId);
        Assert.False(borrowed.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, borrowed.Error!.Code);

        // Grants: no granting to, or revoking from, another workspace.
        var foreignGrantee = await service.CreateProviderGrantAsync(
            owner, Workspace, provider, MultiplayerConstants.WorkspaceGrantee(foreignWs), scope: "turns:execute");
        Assert.Equal(NoeErrorCode.PolicyDenied, foreignGrantee.Error!.Code);
        Assert.Equal(NoeErrorCode.PolicyDenied,
            (await service.RevokeProviderGrantAsync(outsider, Workspace, workspaceGrant.Value.GrantId)).Error!.Code);
        Assert.Equal(NoeErrorCode.PolicyDenied,
            (await service.RevokeProviderGrantAsync(outsider, foreignWs, workspaceGrant.Value.GrantId)).Error!.Code);

        // Asides: a thread belongs to one workspace; outsiders neither post, read nor promote there.
        var thread = ThreadId.New();
        var aside = await service.PostAsideMessageAsync(owner, Workspace, thread, "internal note");
        Assert.True(aside.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, (await service.PostAsideMessageAsync(outsider, Workspace, thread, "x")).Error!.Code);
        Assert.Equal(NoeErrorCode.PolicyDenied, (await service.PostAsideMessageAsync(outsider, foreignWs, thread, "x")).Error!.Code);
        Assert.Empty((await service.ListAsideMessagesAsync(outsider, thread)).Value);
        Assert.Single((await service.ListAsideMessagesAsync(owner, thread)).Value);
        Assert.Equal(NoeErrorCode.PolicyDenied,
            (await service.PromoteAsideAsync(outsider, thread, aside.Value.EventId, CancellationToken.None)).Error!.Code);

        // Needs you: claim, release and answer stay inside the request's workspace.
        var request = OpenRequest(Workspace, ProjectId.New());
        await service.RegisterNeedsYouRequestAsync(request);
        Assert.Equal(NoeErrorCode.PolicyDenied, (await service.ClaimNeedsYouAsync(request.RequestId, outsider)).Error!.Code);
        Assert.Equal(NoeErrorCode.PolicyDenied, (await service.ClaimNeedsYouAsync(request.RequestId, unscoped)).Error!.Code);
        var claim = await service.ClaimNeedsYouAsync(request.RequestId, owner);
        Assert.True(claim.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied,
            (await service.ReleaseNeedsYouAsync(request.RequestId, outsider, claim.Value.Version)).Error!.Code);
        Assert.Equal(NoeErrorCode.PolicyDenied,
            (await service.AnswerNeedsYouAsync(request.RequestId, outsider, """{"approved":true}""")).Error!.Code);
        Assert.True((await service.AnswerNeedsYouAsync(request.RequestId, owner, """{"approved":true}""")).IsSuccess);
    }

    // -------------------------------------------------------------------------
    // Private notes isolation
    // -------------------------------------------------------------------------

    [Fact]
    public async Task PrivateNotes_StrictlyIsolatedToOwnerUser_EvenFromWorkspaceOwner()
    {
        await using SqliteHarness harness = await SqliteHarness.CreateAsync();
        Principal alice = Collaborator();
        Principal workspaceOwner = Owner();
        Principal viewer = Viewer();
        var projectId = ProjectId.New();

        var saved = await harness.Service.SavePrivateNoteAsync(alice, projectId, "Prefer concise diffs");
        Assert.True(saved.IsSuccess);
        Assert.Equal(1, saved.Value.Version);

        // CAS conflict check
        var conflict = await harness.Service.SavePrivateNoteAsync(alice, projectId, "Overwrite", expectedVersion: 99);
        Assert.False(conflict.IsSuccess);
        Assert.Equal(NoeErrorCode.Conflict, conflict.Error!.Code);

        // Alice can read her own note.
        var aliceRead = await harness.Service.GetPrivateNoteAsync(alice, projectId);
        Assert.True(aliceRead.IsSuccess);
        Assert.Equal("Prefer concise diffs", aliceRead.Value!.Content);

        // Workspace Owner CANNOT read or modify Alice's private note.
        var ownerReadAlice = await harness.Service.GetPrivateNoteAsync(workspaceOwner, projectId, alice.UserId!.Value);
        Assert.False(ownerReadAlice.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, ownerReadAlice.Error!.Code);

        var ownerWriteAlice = await harness.Service.SavePrivateNoteAsync(workspaceOwner, projectId, alice.UserId.Value, "tampered");
        Assert.False(ownerWriteAlice.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, ownerWriteAlice.Error!.Code);

        // Viewer cannot write private note.
        var viewerWrite = await harness.Service.SavePrivateNoteAsync(viewer, projectId, "viewer note");
        Assert.False(viewerWrite.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, viewerWrite.Error!.Code);
    }

    // -------------------------------------------------------------------------
    // T23: Drive learning approval gate
    // -------------------------------------------------------------------------

    [Fact]
    public async Task T23_DriveLearningGate_SingleUserDirectApply_MultiUserRequiresOwnerApproval()
    {
        await using SqliteHarness harness = await SqliteHarness.CreateAsync();
        Principal owner = Owner();
        Principal collab = Collaborator();
        var soloWs = WorkspaceId.New();
        var teamWs = Workspace;
        var projectId = ProjectId.New();

        Assert.False(harness.Service.ShouldRequireLearningApproval(1));
        Assert.True(harness.Service.ShouldRequireLearningApproval(2));
        Assert.True(harness.Service.ShouldRequireLearningApproval(1, settingOverride: true));
        Assert.False(harness.Service.ShouldRequireLearningApproval(3, settingOverride: false));

        await harness.Service.SetWorkspaceMemberCountAsync(soloWs, 1);
        await harness.Service.SetWorkspaceMemberCountAsync(teamWs, 2);

        // 1-member workspace allows direct apply.
        var soloProposal = await harness.Service.SubmitLearningProposalAsync(
            collab with { WorkspaceId = soloWs }, soloWs, projectId, "BOT.md", 1, "+Always run unit tests.");
        Assert.True(soloProposal.IsSuccess);
        Assert.Equal(LearningProposalState.Approved, soloProposal.Value.State);

        // 2-member workspace holds Collaborator proposal as Open (Pending).
        var teamProposal = await harness.Service.SubmitLearningProposalAsync(
            collab, teamWs, projectId, "BOT.md", 1, "+Never push force.");
        Assert.True(teamProposal.IsSuccess);
        Assert.Equal(LearningProposalState.Open, teamProposal.Value.State);
        Assert.Null(teamProposal.Value.DecidedBy);

        // Collaborator attempting to approve fails closed.
        var collabApprove = await harness.Service.DecideLearningProposalAsync(collab, teamProposal.Value.ProposalId, approve: true, teamWs);
        Assert.False(collabApprove.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, collabApprove.Error!.Code);

        // Owner approving succeeds.
        var ownerApprove = await harness.Service.DecideLearningProposalAsync(owner, teamProposal.Value.ProposalId, approve: true, teamWs);
        Assert.True(ownerApprove.IsSuccess);
        Assert.Equal(LearningProposalState.Approved, ownerApprove.Value.State);
        Assert.Equal(owner.UserId, ownerApprove.Value.DecidedBy);
        Assert.NotNull(ownerApprove.Value.DecidedAt);
    }

    [Fact]
    public async Task RRet15aH1_DriveLearning_ForeignWorkspaceOwner_CannotDecideProposal()
    {
        var (service, store, _, _, _) = CreateInMemoryHarness();
        var workspaceB = WorkspaceId.New();
        var projectId = ProjectId.New();
        Principal ownerA = Owner();
        Principal collabA = Collaborator();
        Principal ownerB = Owner(workspaceId: workspaceB);
        await service.SetWorkspaceMemberCountAsync(Workspace, 2);

        var proposal = await service.SubmitLearningProposalAsync(collabA, Workspace, projectId, "BOT.md", 1, "+Prefer small PRs.");
        Assert.True(proposal.IsSuccess);
        Assert.Equal(LearningProposalState.Open, proposal.Value.State);
        string proposalId = proposal.Value.ProposalId;
        Assert.Equal(Workspace, (await store.GetLearningProposalAsync(proposalId, CancellationToken.None))!.WorkspaceId);

        // Workspace B's owner neither approves nor rejects, in their own workspace or by naming workspace A.
        foreach (bool approve in new[] { true, false })
        {
            var inOwnWorkspace = await service.DecideLearningProposalAsync(ownerB, proposalId, approve, workspaceB);
            Assert.Equal(NoeErrorCode.PolicyDenied, inOwnWorkspace.Error!.Code);
            var namingA = await service.DecideLearningProposalAsync(ownerB, proposalId, approve, Workspace);
            Assert.Equal(NoeErrorCode.PolicyDenied, namingA.Error!.Code);
            var viaInterface = await service.DecideLearningAsync(ownerB, proposalId, approve, CancellationToken.None);
            Assert.Equal(NoeErrorCode.PolicyDenied, viaInterface.Error!.Code);
        }

        // Workspace A's owner cannot decide it under another workspace either.
        var mismatched = await service.DecideLearningProposalAsync(ownerA with { IsInstanceAdmin = false }, proposalId, true, workspaceB);
        Assert.Equal(NoeErrorCode.PolicyDenied, mismatched.Error!.Code);

        Assert.Equal(LearningProposalState.Open, (await store.GetLearningProposalAsync(proposalId, CancellationToken.None))!.Proposal.State);

        var decided = await service.DecideLearningAsync(ownerA, proposalId, approve: false, CancellationToken.None);
        Assert.True(decided.IsSuccess);
        Assert.Equal(LearningProposalState.Rejected, decided.Value.State);
        Assert.Equal(ownerA.UserId, decided.Value.DecidedBy);
    }

    [Fact]
    public async Task RRet15aH1_DriveLearning_LegacyUnboundProposal_OnlyInstanceAdminDecides()
    {
        var (service, store, _, _, _) = CreateInMemoryHarness();
        var projectId = ProjectId.New();
        var legacy = new DriveLearningProposal(
            ProposalId: Guid.CreateVersion7().ToString("D"),
            ProjectId: projectId,
            Path: "TEAM.md",
            BaseVersion: 3,
            Patch: "+Legacy learning.",
            ProposedByUserId: UserId.New(),
            SourceThreadId: null,
            State: LearningProposalState.Open);
        await store.InsertLearningProposalAsync(new LearningProposalRecord(legacy, BaseTime), CancellationToken.None);

        Principal ownerA = Owner();
        Principal ownerB = Owner(workspaceId: WorkspaceId.New());
        foreach (Principal owner in new[] { ownerA, ownerB })
        {
            var denied = await service.DecideLearningAsync(owner, legacy.ProposalId, approve: true, CancellationToken.None);
            Assert.Equal(NoeErrorCode.PolicyDenied, denied.Error!.Code);
        }

        Assert.Equal(LearningProposalState.Open, (await store.GetLearningProposalAsync(legacy.ProposalId, CancellationToken.None))!.Proposal.State);

        Principal admin = Owner() with { IsInstanceAdmin = true };
        var approved = await service.DecideLearningAsync(admin, legacy.ProposalId, approve: true, CancellationToken.None);
        Assert.True(approved.IsSuccess);
        Assert.Equal(LearningProposalState.Approved, approved.Value.State);

        var missing = await service.DecideLearningAsync(ownerA, "no-such-proposal", approve: true, CancellationToken.None);
        Assert.Equal(NoeErrorCode.NotFound, missing.Error!.Code);
    }

    [Fact]
    public async Task RRet15aH1_SqliteStore_PersistsProposalWorkspace_AndMigratesLegacyTable()
    {
        await using (SqliteHarness harness = await SqliteHarness.CreateAsync())
        {
            var workspaceB = WorkspaceId.New();
            var projectId = ProjectId.New();
            await harness.Service.SetWorkspaceMemberCountAsync(Workspace, 2);
            var proposal = await harness.Service.SubmitLearningProposalAsync(Collaborator(), Workspace, projectId, "BOT.md", 1, "+Pin tools.");
            Assert.True(proposal.IsSuccess);

            LearningProposalRecord? stored = await harness.Store.GetLearningProposalAsync(proposal.Value.ProposalId, CancellationToken.None);
            Assert.Equal(Workspace, stored!.WorkspaceId);
            Assert.Equal(Workspace, Assert.Single(await harness.Store.ListLearningProposalsAsync(projectId, CancellationToken.None)).WorkspaceId);

            var foreign = await harness.Service.DecideLearningProposalAsync(Owner(workspaceId: workspaceB), proposal.Value.ProposalId, true, workspaceB);
            Assert.Equal(NoeErrorCode.PolicyDenied, foreign.Error!.Code);
            Assert.True((await harness.Service.DecideLearningProposalAsync(Owner(), proposal.Value.ProposalId, true, Workspace)).IsSuccess);
        }

        // A database created before the workspace binding gains the column, and its rows read back as unbound.
        string tempDir = Path.Combine(Path.GetTempPath(), "noe-t15b-" + Guid.CreateVersion7().ToString("N"));
        Directory.CreateDirectory(tempDir);
        string dbPath = Path.Combine(tempDir, "noe.db");
        string legacyId = Guid.CreateVersion7().ToString("D");
        try
        {
            await using (var connection = new SqliteConnection($"Data Source={dbPath}"))
            {
                await connection.OpenAsync();
                await using SqliteCommand create = connection.CreateCommand();
                create.CommandText = """
                    CREATE TABLE drive_learning_proposals (
                      proposal_id TEXT NOT NULL PRIMARY KEY, project_id TEXT NOT NULL, path TEXT NOT NULL,
                      base_version INTEGER NOT NULL, patch TEXT NOT NULL, proposed_by_user_id TEXT NOT NULL,
                      source_thread_id TEXT, state TEXT NOT NULL, decided_by TEXT, decided_at_ms INTEGER,
                      created_at_ms INTEGER NOT NULL);
                    INSERT INTO drive_learning_proposals VALUES ($id, 'project-legacy', 'BOT.md', 1, '+x', 'user-legacy', NULL, 'open', NULL, NULL, 0);
                    """;
                create.Parameters.AddWithValue("$id", legacyId);
                await create.ExecuteNonQueryAsync();
            }

            SqliteConnection.ClearAllPools();
            var writer = new MainSqliteWriterActor(dbPath, new CommitNotifier());
            try
            {
                var store = new SqliteMultiplayerStore(writer, dbPath);
                await store.InitializeAsync();
                await store.InitializeAsync(); // idempotent
                LearningProposalRecord? legacy = await store.GetLearningProposalAsync(legacyId, CancellationToken.None);
                Assert.NotNull(legacy);
                Assert.Equal(default, legacy.WorkspaceId);

                var service = new MultiplayerService(new MultiplayerOptions(), store);
                var denied = await service.DecideLearningProposalAsync(Owner(), legacyId, approve: true, Workspace);
                Assert.Equal(NoeErrorCode.PolicyDenied, denied.Error!.Code);
            }
            finally
            {
                await writer.DisposeAsync();
            }
        }
        finally
        {
            SqliteConnection.ClearAllPools();
            try
            {
                Directory.Delete(tempDir, recursive: true);
            }
            catch (IOException)
            {
                // Ignore transient cleanup lock on test teardown.
            }
        }
    }

    // -------------------------------------------------------------------------
    // Audit log filtering & JSONL export + DI registration
    // -------------------------------------------------------------------------

    [Fact]
    public async Task AuditLog_FilterByActorProjectKind_AndExportDeterministicJsonl()
    {
        await using SqliteHarness harness = await SqliteHarness.CreateAsync();
        var workspaceId = Workspace;
        var projectA = ProjectId.New();
        var projectB = ProjectId.New();
        Principal alice = Collaborator();
        Principal bob = Owner();
        var term = new AuthorityTerm(9);

        var e1 = new AuditLogEntry("a1", workspaceId, new ActorAttribution(alice.UserId, alice.UserId, RunAsPolicy.Actor, term),
            "needs_you.claim", new ResourceRef("needs_you", "r1", projectA, workspaceId), Sha256Digest.Compute("d1"), BaseTime);
        var e2 = new AuditLogEntry("a2", workspaceId, new ActorAttribution(bob.UserId, null, RunAsPolicy.BotDefault, term),
            "merge.execute", new ResourceRef("pr", "42", projectB, workspaceId), Sha256Digest.Compute("d2"), BaseTime.AddSeconds(1));
        var e3 = new AuditLogEntry("a3", workspaceId, new ActorAttribution(alice.UserId, bob.UserId, RunAsPolicy.ExplicitGrant, term, GrantId.New()),
            "merge.execute", new ResourceRef("pr", "43", projectA, workspaceId), Sha256Digest.Compute("d3"), BaseTime.AddSeconds(2));

        await harness.Service.AppendAuditAsync(e1, projectA, "Alice claimed r1");
        await harness.Service.AppendAuditAsync(e2, projectB, "Bob merged #42");
        await harness.Service.AppendAuditAsync(e3, projectA, "Alice merged #43 via grant");

        var byActor = await harness.Service.QueryAuditAsync(bob, new AuditQueryFilter(WorkspaceId: workspaceId, ActorUserId: alice.UserId));
        Assert.True(byActor.IsSuccess);
        Assert.Equal(["a1", "a3"], byActor.Value.Select(x => x.Entry.AuditId));

        var byProject = await harness.Service.QueryAuditAsync(bob, new AuditQueryFilter(WorkspaceId: workspaceId, ProjectId: projectB));
        Assert.True(byProject.IsSuccess);
        Assert.Equal(["a2"], byProject.Value.Select(x => x.Entry.AuditId));

        var byKind = await harness.Service.QueryAuditAsync(bob, new AuditQueryFilter(WorkspaceId: workspaceId, Action: "merge.execute"));
        Assert.True(byKind.IsSuccess);
        Assert.Equal(["a2", "a3"], byKind.Value.Select(x => x.Entry.AuditId));

        var jsonl = await harness.Service.ExportJsonlAsync(bob, new AuditQueryFilter(WorkspaceId: workspaceId, ProjectId: projectA));
        Assert.True(jsonl.IsSuccess);
        string[] lines = jsonl.Value.Split('\n', StringSplitOptions.RemoveEmptyEntries);
        Assert.Equal(2, lines.Length);

        AuditExportEntry? row0 = JsonSerializer.Deserialize(lines[0], MultiplayerJsonContext.Default.AuditExportEntry);
        AuditExportEntry? row1 = JsonSerializer.Deserialize(lines[1], MultiplayerJsonContext.Default.AuditExportEntry);
        Assert.Equal("a1", row0!.AuditId);
        Assert.Equal(projectA.Value, row0.ProjectId);
        Assert.Equal("a3", row1!.AuditId);
        Assert.Equal("explicit_grant", row1.RunAsPolicy);
        Assert.Equal(bob.UserId!.Value.Value, row1.RunAsUserId);
    }

    [Fact]
    public void ServiceCollection_AddNoeMultiplayer_RegistersExpectedServices()
    {
        var services = new ServiceCollection();
        services.AddNoeMultiplayer(opt =>
        {
            opt.DefaultClaimTtl = TimeSpan.FromMinutes(15);
            opt.DriveLearningRequiresOwnerApproval = true;
        });

        using ServiceProvider provider = services.BuildServiceProvider();
        Assert.NotNull(provider.GetRequiredService<IMultiplayerService>());
        Assert.NotNull(provider.GetRequiredService<MultiplayerService>());
        Assert.NotNull(provider.GetRequiredService<IMultiplayerStore>());
        Assert.NotNull(provider.GetRequiredService<IAuditLogStore>());
    }
}
