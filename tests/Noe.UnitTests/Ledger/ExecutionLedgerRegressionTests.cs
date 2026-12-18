using Noe.Contracts.Policy;
using Noe.Ledger;
using Noe.Primitives;

namespace Noe.UnitTests.Ledger;

public sealed partial class ExecutionLedgerTests
{
    private sealed class Barrier : IAsyncAuthorityDispatchGuard
    {
        internal bool Allow { get; set; }
        internal int Calls { get; private set; }
        public ValueTask<bool> EnsureCanDispatchAsync(AuthorityTerm term, CancellationToken ct)
        {
            Calls++;
            return ValueTask.FromResult(Allow);
        }
    }

    [Fact]
    public async Task Initial_dispatch_and_unknown_retry_each_require_both_guards_and_record_one_attempt()
    {
        var barrier = new Barrier();
        bool local = false;
        int checks = 0;
        var ledger = new SqliteExecutionLedger(_writer, [], _clock, () => _term, (unit, term) =>
        {
            checks++;
            Assert.Same(unit.Connection, unit.Transaction.Connection);
            return local && term == _term;
        }, barrier);
        var plan = await ledger.PlanAsync(Intent);
        var id = plan.EffectId;
        await Assert.ThrowsAsync<StaleAuthorityTermException>(() => ledger.MarkDispatchedAsync(id, _term).AsTask());
        Assert.Equal(0, checks);
        barrier.Allow = true;
        await Assert.ThrowsAsync<StaleAuthorityTermException>(() => ledger.MarkDispatchedAsync(id, _term).AsTask());
        Assert.Equal(plan, await ledger.GetEffectAsync(id));
        local = true;
        await ledger.MarkDispatchedAsync(id, _term);
        var unknown = await ledger.MarkOutcomeUnknownAsync(id, "timeout");
        _term = _term.Next();

        IDispatchRetryAuthorizer retry = ledger;
        barrier.Allow = false;
        await Assert.ThrowsAsync<StaleAuthorityTermException>(() => retry.AuthorizeDispatchRetryAsync(id, _term).AsTask());
        barrier.Allow = true;
        local = false;
        await Assert.ThrowsAsync<StaleAuthorityTermException>(() => retry.AuthorizeDispatchRetryAsync(id, _term).AsTask());
        Assert.Equal(unknown, await ledger.GetEffectAsync(id));
        local = true;
        var second = await retry.AuthorizeDispatchRetryAsync(id, _term);
        Assert.Equal(6, barrier.Calls);
        Assert.Equal(4, checks);
        Assert.Equal(2, second.Attempts);
        Assert.Equal(_term, second.DispatchedTerm);
        Assert.Equal(EffectState.Dispatched, second.EffectState);
        Assert.Null(second.FailureReason);
        await Assert.ThrowsAsync<InvalidOperationException>(() => retry.AuthorizeDispatchRetryAsync(id, _term).AsTask());
        await ledger.ConfirmAsync(id, Receipt, second.Attempts);
        Assert.Equal("outcome_unknown", _writer.Scalar("SELECT outcome FROM effect_attempts WHERE attempt_number=1"));
        Assert.Equal("confirmed", _writer.Scalar("SELECT outcome FROM effect_attempts WHERE attempt_number=2"));
        Assert.Equal(_term.Value, _writer.Scalar("SELECT authority_term FROM effect_attempts WHERE attempt_number=2"));
    }

    [Fact]
    public async Task Initialization_closes_every_orphaned_dispatch_up_to_the_restored_attempt()
    {
        var id = (await _ledger.PlanAsync(Intent)).EffectId;
        await _ledger.MarkDispatchedAsync(id, _term);
        _writer.Scalar("UPDATE effects SET effect_state='outcome_unknown', failure_reason='restored_from_backup'");
        await _ledger.AuthorizeDispatchRetryAsync(id, 1, _term);
        // Simulate a second restore that changed only the parent, leaving both attempts open.
        _writer.Scalar("UPDATE effects SET effect_state='outcome_unknown', failure_reason='second timeout'");
        Assert.Equal(2L, _writer.Scalar("SELECT count(*) FROM effect_attempts WHERE outcome='dispatched'"));
        await InitializeAsync();
        Assert.Equal(2L, _writer.Scalar("""
            SELECT count(*) FROM effect_attempts WHERE outcome='outcome_unknown'
                AND completed_at_ms IS NOT NULL AND error_message='second timeout'
            """));
    }

    [Fact]
    public async Task Initialization_closes_only_the_open_matching_attempt_of_a_restored_unknown_effect()
    {
        var id = (await _ledger.PlanAsync(Intent)).EffectId;
        await _ledger.MarkDispatchedAsync(id, _term);
        await _ledger.MarkOutcomeUnknownAsync(id, "first timeout");
        await _ledger.AuthorizeDispatchRetryAsync(id, 1, _term);
        _writer.Scalar("UPDATE effects SET effect_state='outcome_unknown', failure_reason='restored_from_backup'");
        var live = await _ledger.PlanAsync(Intent with { IntentKey = IntentKey.New() });
        await _ledger.MarkDispatchedAsync(live.EffectId, _term);
        await InitializeAsync();
        Assert.Equal(1L, _writer.Scalar("""
            SELECT count(*) FROM effect_attempts WHERE attempt_number=2 AND outcome='outcome_unknown'
                AND completed_at_ms IS NOT NULL AND error_message='restored_from_backup'
            """));
        Assert.Equal(1L, _writer.Scalar("""
            SELECT count(*) FROM effect_attempts WHERE attempt_number=1 AND outcome='dispatched' AND completed_at_ms IS NULL
            """));
        await InitializeAsync();
        Assert.Equal("first timeout", _writer.Scalar("SELECT error_message FROM effect_attempts WHERE attempt_number=1 AND outcome='outcome_unknown'"));
        Assert.Equal(1, await _ledger.MarkAllNonTerminalUnknownAsync("recovery"));
        Assert.Equal("restored_from_backup", _writer.Scalar("SELECT error_message FROM effect_attempts WHERE attempt_number=2"));
    }

    [Fact]
    public async Task Restore_repairs_open_attempt_for_already_unknown_effect_once()
    {
        var id = (await _ledger.PlanAsync(Intent)).EffectId;
        await _ledger.MarkDispatchedAsync(id, _term);
        _writer.Scalar("UPDATE effects SET effect_state='outcome_unknown', failure_reason='restored_from_backup'");
        Assert.Equal(0, await _ledger.MarkAllNonTerminalUnknownAsync("restore"));
        Assert.Equal(0, await _ledger.MarkAllNonTerminalUnknownAsync("second restore"));
        Assert.Equal("restored_from_backup", (await _ledger.GetEffectAsync(id)).FailureReason);
        Assert.Equal("outcome_unknown", _writer.Scalar("SELECT outcome FROM effect_attempts"));
        Assert.Equal("restore", _writer.Scalar("SELECT error_message FROM effect_attempts WHERE completed_at_ms IS NOT NULL"));
    }

    [Fact]
    public async Task Late_reconciliation_cannot_settle_a_different_unknown_attempt()
    {
        var id = (await _ledger.PlanAsync(Intent)).EffectId;
        await _ledger.MarkDispatchedAsync(id, _term);
        var reconciler = OpenLedger(new Reconciler(async _ =>
        {
            var second = await _ledger.AuthorizeDispatchRetryAsync(id, _term);
            await _ledger.MarkOutcomeUnknownAsync(id, "second timeout", second.Attempts);
            return new(ReconcileOutcome.Confirmed, Receipt);
        }));
        await Assert.ThrowsAsync<InvalidOperationException>(() => reconciler.ReconcileAsync(id).AsTask());
        Assert.Equal("second timeout", (await _ledger.GetEffectAsync(id)).FailureReason);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Standalone_upgrade_preserves_attempt_observations_and_receipts_on_reopen(bool recoveryFirst)
    {
        using var writer = new TestWriter(Path.Combine(_directory.FullName, "legacy.db"));
        writer.Scalar($$"""
            CREATE TABLE effects (
                effect_id TEXT PRIMARY KEY, intent_key TEXT NOT NULL UNIQUE, effect_kind TEXT NOT NULL, project_id TEXT,
                state TEXT NOT NULL CHECK (state IN ('planned','dispatched','confirmed','failed','outcome_unknown')),
                planned_term INTEGER NOT NULL, dispatched_term INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
                payload_json TEXT NOT NULL, payload_digest TEXT NOT NULL, receipt_json TEXT, failure_reason TEXT,
                correlation_id TEXT, external_idempotency_key TEXT, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
            ) STRICT;
            CREATE INDEX ix_effects_unsettled ON effects(state, updated_at_ms);
            CREATE TABLE effect_attempts (
                attempt_id INTEGER PRIMARY KEY AUTOINCREMENT, effect_id TEXT NOT NULL REFERENCES effects(effect_id),
                attempt_no INTEGER NOT NULL, term INTEGER NOT NULL, started_at_ms INTEGER NOT NULL,
                finished_at_ms INTEGER, outcome TEXT NOT NULL, detail TEXT
            ) STRICT;
            CREATE TABLE inbox_receipts (
                source TEXT NOT NULL, delivery_id TEXT NOT NULL, payload_digest TEXT NOT NULL, status TEXT NOT NULL,
                received_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL, PRIMARY KEY (source, delivery_id)
            ) STRICT, WITHOUT ROWID;
            INSERT INTO effects VALUES ('old', '{{Intent.IntentKey.Value}}', 'merge', NULL, 'outcome_unknown', 7, 7, 1,
                '{{Intent.PayloadJson}}', '{{Validation.InputDigest.Value}}', NULL, 'timeout', NULL, NULL, 10, 20);
            INSERT INTO effect_attempts VALUES (1,'old',1,7,11,NULL,'dispatched',NULL),
                (2,'old',1,7,15,20,'outcome_unknown','{"reason":"timeout","responseCode":504}');
            INSERT INTO inbox_receipts VALUES ('github','old','{{Validation.InputDigest.Value}}','accepted',10,40);
            """);
        var initializer = new LedgerSchemaInitializer(writer);
        var ledger = new SqliteExecutionLedger(writer, [], _clock, () => _term);
        if (recoveryFirst)
            Assert.Equal(0, await ledger.MarkAllNonTerminalUnknownAsync("recovery"));
        await initializer.InitializeAsync();
        await initializer.InitializeAsync();
        var effect = await ledger.PlanAsync(Intent);
        Assert.Equal(new EffectId("old"), effect.EffectId);
        Assert.Equal(EffectState.OutcomeUnknown, effect.EffectState);
        Assert.Equal(2L, writer.Scalar("SELECT count(*) FROM legacy_effect_attempts"));
        Assert.Equal(1L, writer.Scalar("""
            SELECT count(*) FROM effect_attempts WHERE started_at_ms=11 AND completed_at_ms=20
                AND response_code=504 AND error_message='timeout' AND attempt_number=1
            """));
        Assert.Equal(Validation.InputDigest.Value, writer.Scalar("SELECT request_digest FROM effect_attempts"));
        Assert.Equal("accepted", (await ledger.GetInboxReceiptAsync("github", "old"))!.Status);
        Assert.True(await ledger.RecordInboxReceiptAsync("github", "new", Validation.InputDigest, "accepted", _clock.GetUtcNow()));
        var second = await ledger.AuthorizeDispatchRetryAsync(effect.EffectId, _term);
        Assert.Equal(2, second.Attempts);
        await ledger.ConfirmAsync(effect.EffectId, Receipt, second.Attempts);
        Assert.Equal(2L, writer.Scalar("SELECT count(*) FROM effect_attempts"));
        var fresh = await ledger.PlanAsync(Intent with { IntentKey = IntentKey.New() });
        await ledger.MarkDispatchedAsync(fresh.EffectId, _term);
    }
}
