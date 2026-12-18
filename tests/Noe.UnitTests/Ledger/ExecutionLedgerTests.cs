using System.Data.Common;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Contracts.Policy;
using Noe.Ledger;
using Noe.Primitives;
using NSubstitute;

namespace Noe.UnitTests.Ledger;

public sealed partial class ExecutionLedgerTests : IAsyncLifetime
{
    private readonly DirectoryInfo _directory = Directory.CreateTempSubdirectory("noe-ledger-");
    private readonly FakeTimeProvider _clock = new();
    private readonly TestWriter _writer;
    private readonly SqliteExecutionLedger _ledger;
    private AuthorityTerm _term = new(7);

    private static readonly EffectIntent Intent = new(new("merge:repo:1"), "merge", new("project"), """{"pr":1}""", "correlation");
    private static readonly ExternalReceipt Receipt = new("""{"sha":"abc"}""", 200, Sha256Digest.Compute("response"));
    private static readonly StoredValidation Validation = new("github.merge", Sha256Digest.Compute(Intent.PayloadJson),
        Sha256Digest.Compute("script"), Sha256Digest.Compute("manifest"), Sha256Digest.Compute("policy"));

    public ExecutionLedgerTests()
    {
        _writer = new TestWriter(Path.Combine(_directory.FullName, "noe.db"));
        _ledger = OpenLedger();
    }

    private SqliteExecutionLedger OpenLedger(params IEffectReconciler[] reconcilers) =>
        new(_writer, reconcilers, _clock, () => _term);

    public Task InitializeAsync() => new LedgerSchemaInitializer(_writer).InitializeAsync().AsTask();

    public Task DisposeAsync()
    {
        _writer.Dispose();
        _directory.Delete(recursive: true);
        return Task.CompletedTask;
    }

    [Fact]
    public async Task HostedInitializerCanRunAgainAndLedgerChecksLiveAuthority()
    {
        var log = Substitute.For<IAuthorityLog>();
        log.CurrentTerm.Returns(_term);
        log.IsAuthority.Returns(true);
        var reconciler = new Reconciler(_ => throw new NotSupportedException());
        using var services = new ServiceCollection()
            .AddSingleton<ISqliteWriteExecutor>(_writer).AddSingleton(log)
            .AddSingleton<IEffectReconciler>(reconciler).AddNoeLedger().BuildServiceProvider();
        await services.GetRequiredService<IHostedService>().StartAsync(default);
        var ledger = services.GetRequiredService<IExecutionLedger>();
        Assert.Same(services.GetRequiredService<SqliteExecutionLedger>(), ledger);
        Assert.True(services.GetRequiredService<EffectReconcilerRegistry>().TryGet(Intent.EffectKind, out var registered));
        Assert.Same(reconciler, registered);
        Assert.Equal(4L, _writer.Scalar("""
            SELECT count(*) FROM pragma_table_list WHERE strict = 1 AND name IN
            ('effects', 'effect_attempts', 'inbox_receipts', 'handler_calls')
            """));
        Assert.Equal(1L, _writer.Scalar("SELECT wr FROM pragma_table_list WHERE name = 'inbox_receipts'"));
        var plan = await ledger.PlanAsync(Intent, default);
        log.IsAuthority.Returns(false);
        await Assert.ThrowsAsync<InvalidOperationException>(() => ledger.MarkDispatchedAsync(plan.EffectId, _term, default).AsTask());
        Assert.Equal(plan, await _ledger.GetEffectAsync(plan.EffectId));
    }

    [Fact]
    public async Task PlanSurvivesRestartAndRejectsPayloadOrKindConflicts()
    {
        var plan = await _ledger.PlanAsync(Intent);
        Assert.Equal(EffectState.Planned, plan.EffectState);
        Assert.Equal(_term, plan.PlannedTerm);
        Assert.Equal(0, plan.Attempts);
        Assert.Equal(_clock.GetUtcNow(), plan.CreatedAt);
        _term = _term.Next();
        _clock.Advance(TimeSpan.FromMinutes(5));
        var restarted = OpenLedger();
        Assert.Equal(plan, await restarted.PlanAsync(Intent with { CorrelationId = "redelivery" }));
        await Assert.ThrowsAsync<EffectIntentConflictException>(() => restarted.PlanAsync(Intent with { PayloadJson = "{}" }).AsTask());
        await Assert.ThrowsAsync<EffectIntentConflictException>(() => restarted.PlanAsync(Intent with { EffectKind = "comment" }).AsTask());
        Assert.Equal(plan, Assert.Single(await restarted.ListUnsettledAsync().ToListAsync()));
        Assert.Equal(1L, _writer.Scalar("SELECT count(*) FROM effects"));
        Assert.Equal(0L, _writer.Scalar("SELECT count(*) FROM effect_attempts"));
        var dispatched = await restarted.MarkDispatchedAsync(plan.EffectId, _term);
        Assert.Equal(dispatched, await restarted.PlanAsync(Intent));
    }

    [Fact]
    public async Task OlderRowsWithoutV2MetadataStillDeduplicateAndDispatch()
    {
        var plan = await _ledger.PlanAsync(Intent);
        var digest = Validation.InputDigest;
        await _ledger.RecordInboxReceiptAsync("github", "old", digest, "accepted", _clock.GetUtcNow());
        _writer.Scalar("""
            UPDATE effects SET payload_digest=NULL, external_idempotency_key=NULL;
            UPDATE inbox_receipts SET status=NULL, expires_at_ms=NULL;
            """);

        var restarted = OpenLedger();
        Assert.Equal(plan, await restarted.PlanAsync(Intent));
        await Assert.ThrowsAsync<EffectIntentConflictException>(() =>
            restarted.PlanAsync(Intent with { PayloadJson = "false" }).AsTask());
        await restarted.MarkDispatchedAsync(plan.EffectId, _term);
        Assert.Equal(digest.Value, _writer.Scalar("SELECT request_digest FROM effect_attempts"));
        Assert.False(await restarted.RecordInboxReceiptAsync("github", "old", digest, "accepted", _clock.GetUtcNow()));
        var receipt = await restarted.GetInboxReceiptAsync("github", "old");
        Assert.NotNull(receipt);
        Assert.Equal("", receipt.Status);
        Assert.Equal(DateTimeOffset.MaxValue, receipt.ExpiresAt);
    }

    [Fact]
    public async Task IntentAndIngressReceiptRollBackWithTheCallingWriteUnit()
    {
        await Assert.ThrowsAsync<IOException>(() => _writer.ExecuteAsync<int>((unit, _) =>
        {
            _ledger.Plan(unit, Intent);
            Assert.True(_ledger.RecordInboxReceipt(unit, "github", "1", Validation.InputDigest, "accepted", _clock.GetUtcNow().AddDays(30)));
            throw new IOException("Command or enqueue failed");
        }).AsTask());
        Assert.Empty(await _ledger.ListUnsettledAsync().ToListAsync());
        Assert.Null(await _ledger.GetInboxReceiptAsync("github", "1"));
    }

    [Fact]
    public async Task PausedLeaderLosesDispatchPermissionWhileWaitingForTheWriter()
    {
        var plan = await _ledger.PlanAsync(Intent);
        var oldTerm = _term;
        var resume = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var holdingWriter = _writer.ExecuteAsync(async (_, _) => { await resume.Task; return true; });
        var dispatch = _ledger.MarkDispatchedAsync(plan.EffectId, oldTerm).AsTask();
        _term = _term.Next();
        resume.SetResult();
        await holdingWriter;
        await Assert.ThrowsAsync<StaleAuthorityTermException>(() => dispatch);
        Assert.Equal(plan, await _ledger.GetEffectAsync(plan.EffectId));
        Assert.Equal(0L, _writer.Scalar("SELECT count(*) FROM effect_attempts"));
        var record = await _ledger.MarkDispatchedAsync(plan.EffectId, _term);
        Assert.Equal(_term, record.DispatchedTerm);
        Assert.Equal(1, record.Attempts);
        Assert.Equal(_term.Value, _writer.Scalar("SELECT authority_term FROM effect_attempts"));

        _term = oldTerm;
        await Assert.ThrowsAsync<StaleAuthorityTermException>(() => _ledger.MarkDispatchedAsync(plan.EffectId, _term).AsTask());
    }

    [Fact]
    public async Task DispatchRequiresCurrentTermAndCannotRegressBelowPlannedTerm()
    {
        var plan = await _ledger.PlanAsync(Intent);
        await Assert.ThrowsAsync<StaleAuthorityTermException>(() => _ledger.MarkDispatchedAsync(plan.EffectId, _term.Next()).AsTask());
        _term = new(6);
        await Assert.ThrowsAsync<StaleAuthorityTermException>(() => _ledger.MarkDispatchedAsync(plan.EffectId, _term).AsTask());
        Assert.Equal(plan, await _ledger.GetEffectAsync(plan.EffectId));
    }

    [Fact]
    public async Task FailedAuditInsertRollsBackDispatch()
    {
        await _writer.ExecuteAsync((unit, _) =>
        {
            using var trigger = unit.Connection.CreateCommand();
            trigger.Transaction = unit.Transaction;
            trigger.CommandText = """
                CREATE TRIGGER fault BEFORE INSERT ON effect_attempts BEGIN SELECT RAISE(ABORT, 'audit failed'); END
                """;
            return ValueTask.FromResult(trigger.ExecuteNonQuery());
        });
        var plan = await _ledger.PlanAsync(Intent);
        await Assert.ThrowsAsync<SqliteException>(() => _ledger.MarkDispatchedAsync(plan.EffectId, _term).AsTask());
        Assert.Equal(plan, await _ledger.GetEffectAsync(plan.EffectId));
    }

    [Theory]
    [InlineData(ReconcileOutcome.Confirmed, EffectState.Confirmed, "confirmed")]
    [InlineData(ReconcileOutcome.Failed, EffectState.Failed, "failed")]
    [InlineData(ReconcileOutcome.StillUnknown, EffectState.OutcomeUnknown, "still_unknown")]
    [InlineData(ReconcileOutcome.Retryable, EffectState.OutcomeUnknown, "retryable")]
    public async Task CrashAfterRemoteAcceptanceReconcilesWithoutRedispatch(
        ReconcileOutcome outcome, EffectState expected, string auditOutcome)
    {
        var id = (await _ledger.PlanAsync(Intent)).EffectId;
        var dispatched = await _ledger.MarkDispatchedAsync(id, _term);
        Assert.Equal(EffectState.Dispatched, dispatched.EffectState);
        Assert.Equal(dispatched, await OpenLedger().GetEffectAsync(id));
        await Assert.ThrowsAsync<InvalidOperationException>(() => _ledger.MarkDispatchedAsync(id, _term).AsTask());
        _term = _term.Next();
        _clock.Advance(TimeSpan.FromSeconds(30));
        var result = new ReconcileResult(outcome, outcome == ReconcileOutcome.Confirmed ? Receipt : null,
            outcome == ReconcileOutcome.Failed ? new("rejected", 409) : null);
        var restarted = OpenLedger(new Reconciler(record =>
        {
            Assert.Equal(EffectState.OutcomeUnknown, record.EffectState);
            Assert.Equal(Intent.PayloadJson, record.PayloadJson);
            Assert.Equal(Intent.ProjectId, record.ProjectId);
            Assert.Equal(Intent.CorrelationId, record.CorrelationId);
            return ValueTask.FromResult(result);
        }));
        Assert.Equal(result, await restarted.ReconcileAsync(id));
        var recovered = await OpenLedger().GetEffectAsync(id);
        Assert.Equal(expected, recovered.EffectState);
        Assert.Equal(1, recovered.Attempts);
        Assert.Equal(result.Receipt?.ReceiptJson, recovered.ReceiptJson);
        if (expected == EffectState.Failed)
            Assert.Equal("rejected", recovered.FailureReason);
        Assert.Equal(1L, _writer.Scalar("SELECT count(*) FROM effect_attempts"));
        Assert.Equal(auditOutcome, _writer.Scalar("SELECT outcome FROM effect_attempts"));
        Assert.Equal(_clock.GetUtcNow().ToUnixTimeMilliseconds(), _writer.Scalar("SELECT completed_at_ms FROM effect_attempts"));
        Assert.Equal(1L, _writer.Scalar("SELECT attempt_number FROM effect_attempts"));
        Assert.Equal(Validation.InputDigest.Value, _writer.Scalar("SELECT request_digest FROM effect_attempts"));
        if (expected == EffectState.Confirmed)
        {
            Assert.Equal(200L, _writer.Scalar("SELECT response_code FROM effect_attempts"));
            Assert.Equal(Receipt.ResponseDigest?.Value, _writer.Scalar("SELECT response_digest FROM effect_attempts"));
        }
        if (expected == EffectState.Failed)
        {
            Assert.Equal(409L, _writer.Scalar("SELECT response_code FROM effect_attempts"));
            Assert.Equal("rejected", _writer.Scalar("SELECT error_message FROM effect_attempts"));
        }
        await Assert.ThrowsAsync<InvalidOperationException>(() => restarted.MarkDispatchedAsync(id, _term).AsTask());
        Assert.Equal(recovered, await restarted.PlanAsync(Intent));
    }

    [Fact]
    public async Task WithoutAReconcilerUncertaintyIsVisibleUntilOperatorResolution()
    {
        var id = (await _ledger.PlanAsync(Intent)).EffectId;
        await Assert.ThrowsAsync<InvalidOperationException>(() => _ledger.MarkOutcomeUnknownAsync(id, "timeout").AsTask());
        await Assert.ThrowsAsync<InvalidOperationException>(() => _ledger.ConfirmAsync(id, Receipt).AsTask());
        await Assert.ThrowsAsync<InvalidOperationException>(() => _ledger.ReconcileAsync(id).AsTask());
        await _ledger.MarkDispatchedAsync(id, _term);
        var unknown = await _ledger.MarkOutcomeUnknownAsync(id, "timeout");
        Assert.Equal(ReconcileOutcome.StillUnknown, (await _ledger.ReconcileAsync(id)).Outcome);
        Assert.Equal(unknown, Assert.Single(await _ledger.ListUnsettledAsync().ToListAsync()));
        await Assert.ThrowsAsync<InvalidOperationException>(() => _ledger.MarkDispatchedAsync(id, _term).AsTask());
        var confirmed = await _ledger.ConfirmAsync(id, Receipt);
        Assert.Null(confirmed.FailureReason);
        Assert.Equal(Receipt.ReceiptJson, confirmed.ReceiptJson);
        Assert.Empty(await _ledger.ListUnsettledAsync().ToListAsync());
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task TerminalEffectsCannotBeChanged(bool confirm)
    {
        var id = (await _ledger.PlanAsync(Intent)).EffectId;
        await _ledger.MarkDispatchedAsync(id, _term);
        var terminal = confirm ? await _ledger.ConfirmAsync(id, Receipt) : await _ledger.FailAsync(id, new("declined"));
        await Assert.ThrowsAsync<InvalidOperationException>(() => _ledger.ConfirmAsync(id, new("{}")).AsTask());
        await Assert.ThrowsAsync<InvalidOperationException>(() => _ledger.FailAsync(id, new("other")).AsTask());
        await Assert.ThrowsAsync<InvalidOperationException>(() => _ledger.MarkOutcomeUnknownAsync(id, "timeout").AsTask());
        await Assert.ThrowsAsync<InvalidOperationException>(() => _ledger.MarkDispatchedAsync(id, _term).AsTask());
        await Assert.ThrowsAsync<InvalidOperationException>(() => _ledger.ReconcileAsync(id).AsTask());
        Assert.Equal(terminal, await _ledger.GetEffectAsync(id));
        Assert.Equal(1L, _writer.Scalar("SELECT count(*) FROM effect_attempts"));
    }

    [Fact]
    public async Task MissingOrContradictoryEvidenceLeavesTheEffectUncertain()
    {
        var id = (await _ledger.PlanAsync(Intent)).EffectId;
        await _ledger.MarkDispatchedAsync(id, _term);
        var unknown = await _ledger.MarkOutcomeUnknownAsync(id, "lost connection");
        ReconcileResult[] invalid =
        [
            new(ReconcileOutcome.Confirmed),
            new(ReconcileOutcome.Failed),
            new(ReconcileOutcome.Confirmed, Receipt, new("failure")),
            new(ReconcileOutcome.Failed, Receipt, new("failure")),
            new(ReconcileOutcome.Confirmed, new("""{"password":"sensitive"}"""))
        ];
        foreach (var result in invalid)
        {
            var ledger = OpenLedger(new Reconciler(_ => ValueTask.FromResult(result)));
            await Assert.ThrowsAsync<InvalidOperationException>(() => ledger.ReconcileAsync(id).AsTask());
            Assert.Equal(unknown, await ledger.GetEffectAsync(id));
        }
        Assert.Equal(1L, _writer.Scalar("SELECT count(*) FROM effect_attempts"));
    }

    [Fact]
    public async Task ConcurrentOperatorResolutionWinsOverSlowReconciliation()
    {
        var id = (await _ledger.PlanAsync(Intent)).EffectId;
        await _ledger.MarkDispatchedAsync(id, _term);
        var restarted = OpenLedger(new Reconciler(async _ =>
        {
            await _ledger.ConfirmAsync(id, Receipt);
            return new(ReconcileOutcome.Failed, Failure: new("stale observation"));
        }));
        await Assert.ThrowsAsync<InvalidOperationException>(() => restarted.ReconcileAsync(id).AsTask().WaitAsync(TimeSpan.FromSeconds(5)));
        Assert.Equal(EffectState.Confirmed, (await _ledger.GetEffectAsync(id)).EffectState);
    }

    [Fact]
    public async Task RestoreQuarantinesOnlyPlannedAndDispatchedEvenWithoutAuthority()
    {
        async Task<EffectId> Plan(string key) => (await _ledger.PlanAsync(Intent with { IntentKey = new(key) })).EffectId;
        var planned = await Plan("planned");
        var dispatched = await Plan("dispatched");
        await _ledger.MarkDispatchedAsync(dispatched, _term);
        var uncertain = await Plan("uncertain");
        await _ledger.MarkDispatchedAsync(uncertain, _term);
        var original = await _ledger.MarkOutcomeUnknownAsync(uncertain, "earlier timeout");
        var confirmed = await Plan("confirmed");
        await _ledger.MarkDispatchedAsync(confirmed, _term);
        var success = await _ledger.ConfirmAsync(confirmed, Receipt);
        var abort = await _ledger.FailAsync(await Plan("aborted"), new("pre-dispatch cancellation"));
        Assert.Equal(0, abort.Attempts);
        var restored = new SqliteExecutionLedger(_writer, [], _clock, () => throw new InvalidOperationException("No authority"));
        Assert.Equal(2, await restored.MarkAllNonTerminalUnknownAsync("restore"));
        Assert.Equal(0, await restored.MarkAllNonTerminalUnknownAsync("second restore"));
        var unsettled = await restored.ListUnsettledAsync().ToDictionaryAsync(e => e.EffectId);
        Assert.Equal(3, unsettled.Count);
        Assert.All(unsettled.Values, e => Assert.Equal(EffectState.OutcomeUnknown, e.EffectState));
        Assert.Equal("restore", unsettled[planned].FailureReason);
        Assert.Equal("restore", unsettled[dispatched].FailureReason);
        Assert.Equal(original, unsettled[uncertain]);
        Assert.Equal(success, await restored.GetEffectAsync(confirmed));
        Assert.Equal(abort, await restored.GetEffectAsync(abort.EffectId));
    }

    [Fact]
    public void DuplicateReconcilersFailAtRegistration()
    {
        var first = new Reconciler(_ => throw new NotSupportedException());
        var second = new Reconciler(_ => throw new NotSupportedException());
        Assert.Throws<InvalidOperationException>(() => OpenLedger(first, second));
    }

    [Fact]
    public async Task InboxDeduplicatesBySourceAndDeliveryWithNoReceiptMutation()
    {
        var expiry = _clock.GetUtcNow().AddDays(30);
        var digest = Validation.InputDigest;
        var receipt = new InboxReceipt("github", "1", digest, "accepted", _clock.GetUtcNow(), expiry);
        Assert.True(await _ledger.RecordInboxReceiptAsync("github", "1", digest, "accepted", expiry));
        _clock.Advance(TimeSpan.FromHours(1));
        var restarted = OpenLedger();
        Assert.False(await restarted.RecordInboxReceiptAsync("github", "1", digest, "new", expiry.AddDays(1)));
        await Assert.ThrowsAsync<InboxReceiptConflictException>(() =>
            restarted.RecordInboxReceiptAsync("github", "1", Sha256Digest.New(), "accepted", expiry).AsTask());
        Assert.Equal(receipt, await restarted.GetInboxReceiptAsync("github", "1"));
        Assert.True(await restarted.RecordInboxReceiptAsync("other", "1", digest, "accepted", expiry));
        Assert.True(await restarted.RecordInboxReceiptAsync("github", "2", digest, "accepted", expiry));
    }

    [Fact]
    public async Task CompletedCallSurvivesRestartWithItsEffectAndCannotBeOverwritten()
    {
        var run = HandlerRunId.New();
        var id = CallIdentity.Create(run, "merge", "1");
        var result = new CallResult("""{"merged":true}""", EffectId.New());
        await Assert.ThrowsAsync<InvalidOperationException>(() => _ledger.CompleteCallAsync(id, result).AsTask());
        var first = await _ledger.BeginCallAsync(run, "merge", "1", Validation, false);
        Assert.Equal(new CallReplay(id, CallReplayStatus.New, Validation), first);
        Assert.Equal(run.Value, _writer.Scalar("SELECT handler_run_id FROM handler_calls"));
        await _ledger.CompleteCallAsync(id, result);
        var restarted = OpenLedger();
        await restarted.CompleteCallAsync(id, result);
        await Assert.ThrowsAsync<InvalidOperationException>(() => restarted.CompleteCallAsync(id, new("null")).AsTask());
        Assert.Equal(new CallReplay(id, CallReplayStatus.Cached, Validation, result),
            await restarted.BeginCallAsync(id, Validation, false));
    }

    [Theory]
    [InlineData(false, CallReplayStatus.DuplicateKeyInRun)]
    [InlineData(true, CallReplayStatus.InFlightResumable)]
    public async Task InFlightReplayUsesPersistedResumePolicy(bool resumable, CallReplayStatus expected)
    {
        var id = CallIdentity.New();
        Assert.Equal(CallReplayStatus.New, (await _ledger.BeginCallAsync(id, Validation, resumable)).Status);
        var restarted = OpenLedger();
        var replay = new CallReplay(id, expected, Validation);
        Assert.Equal(replay, await restarted.BeginCallAsync(id, Validation, resumable));
        Assert.Equal(replay, await restarted.BeginCallAsync(id, Validation, !resumable));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task EveryValidationFieldIsCheckedBeforeReplayWithoutDisclosingOrMutatingResult(bool completed)
    {
        var id = CallIdentity.New();
        var result = new CallResult("true");
        await _ledger.BeginCallAsync(id, Validation, true);
        if (completed)
            await _ledger.CompleteCallAsync(id, result);
        var updated = _writer.Scalar("SELECT updated_at_ms FROM handler_calls");
        _clock.Advance(TimeSpan.FromDays(1));
        StoredValidation[] mismatches =
        [
            Validation with { Operation = "github.Merge" },
            Validation with { InputDigest = Sha256Digest.New() },
            Validation with { ScriptDigest = Sha256Digest.New() },
            Validation with { ManifestDigest = Sha256Digest.New() },
            Validation with { PolicyDigest = Sha256Digest.New() }
        ];
        foreach (var mismatch in mismatches)
        {
            var replay = await _ledger.BeginCallAsync(id, mismatch, false);
            Assert.Equal(CallReplayStatus.ValidationMismatch, replay.Status);
            Assert.Null(replay.Result);
        }
        Assert.Equal(updated, _writer.Scalar("SELECT updated_at_ms FROM handler_calls"));
        Assert.Equal(1L, _writer.Scalar("SELECT count(*) FROM handler_calls"));
        var original = await _ledger.BeginCallAsync(id, Validation, true);
        Assert.Equal(completed ? CallReplayStatus.Cached : CallReplayStatus.InFlightResumable, original.Status);
        Assert.Equal(completed ? result : null, original.Result);
    }

    [Theory]
    [InlineData("""{"nested":[{"access_token":"test-credential"}]}""")]
    [InlineData("""{"oneUseHandle":"transient"}""")]
    [InlineData("""{"secret\u0048andle":"transient"}""")]
    [InlineData("""{"value":"Bearer test-credential"}""")]
    public async Task SecretMarkersAreRejectedBeforeWritingReceiptsOrCallResults(string json)
    {
        var id = (await _ledger.PlanAsync(Intent)).EffectId;
        await _ledger.MarkDispatchedAsync(id, _term);
        var call = CallIdentity.New();
        await _ledger.BeginCallAsync(call, Validation, false);
        await Assert.ThrowsAsync<InvalidOperationException>(() => _ledger.ConfirmAsync(id, new(json)).AsTask());
        await Assert.ThrowsAsync<InvalidOperationException>(() => _ledger.CompleteCallAsync(call, new(json)).AsTask());
        Assert.Equal(EffectState.Dispatched, (await _ledger.GetEffectAsync(id)).EffectState);
        Assert.Equal(DBNull.Value, _writer.Scalar("SELECT receipt_json FROM effects"));
        Assert.Equal(DBNull.Value, _writer.Scalar("SELECT result_json FROM handler_calls"));
    }

    [Fact]
    public async Task SecretRequestCannotRecordEvenAnUnmarkedResult()
    {
        var call = CallIdentity.New();
        await _ledger.BeginCallAsync(call, Validation with { Operation = "request_secret" }, false);
        await Assert.ThrowsAsync<InvalidOperationException>(() => _ledger.CompleteCallAsync(call, new("\"opaque\"")).AsTask());
        Assert.Equal(DBNull.Value, _writer.Scalar("SELECT result_json FROM handler_calls"));
    }

    private sealed class Reconciler(Func<EffectRecord, ValueTask<ReconcileResult>> lookup) : IEffectReconciler
    {
        public string EffectKind => Intent.EffectKind;
        public ValueTask<ReconcileResult> ReconcileAsync(EffectRecord record, CancellationToken ct) => lookup(record);
    }

    // A fresh, unpooled connection per transaction forces recovery and replay to rely on committed state.
    private sealed class TestWriter(string path) : ISqliteWriteExecutor, IDisposable
    {
        private readonly SemaphoreSlim _gate = new(1, 1);

        public void Dispose() => _gate.Dispose();

        private SqliteConnection Open()
        {
            var connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = path, Pooling = false }.ToString());
            connection.Open();
            using var settings = connection.CreateCommand();
            settings.CommandText = "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;";
            settings.ExecuteNonQuery();
            return connection;
        }

        public object? Scalar(string sql)
        {
            using var connection = Open();
            using var command = connection.CreateCommand();
            command.CommandText = sql;
            return command.ExecuteScalar();
        }

        public async ValueTask<T> ExecuteAsync<T>(Func<IWriteUnit, CancellationToken, ValueTask<T>> operation, CancellationToken ct = default)
        {
            await _gate.WaitAsync(ct);
            try
            {
                using var connection = Open();
                using var transaction = connection.BeginTransaction();
                var value = await operation(new WriteUnit(connection, transaction), ct);
                transaction.Commit();
                return value;
            }
            finally
            {
                _gate.Release();
            }
        }

        private sealed record WriteUnit(DbConnection Connection, DbTransaction Transaction) : IWriteUnit
        {
            public long PostCommitCommitSeq { get; set; }
            public void RegisterPostCommitTopic(TopicKey topic) => throw new NotSupportedException();
        }
    }
}
