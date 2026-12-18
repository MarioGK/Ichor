using Noe.Abstractions.Queues;
using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Ledger;

public sealed partial class SqliteExecutionLedger
{
    /// <summary>Quarantine after restore, even when no authority has been claimed yet.</summary>
    public ValueTask<int> MarkAllNonTerminalUnknownAsync(string reason, CancellationToken ct = default) =>
        ExecuteAsync(unit =>
        {
            ArgumentException.ThrowIfNullOrWhiteSpace(reason);
            long now = NowMs;
            using var audit = unit.Command("""
                INSERT INTO effect_attempts (effect_id, attempt_no, term, started_at_ms, finished_at_ms, outcome, detail)
                SELECT effect_id, attempts, dispatched_term, updated_at_ms, $now, 'outcome_unknown',
                       json_object('payloadDigest', payload_digest, 'reason', $reason)
                FROM effects WHERE state = 'dispatched'
                """, ("$now", now), ("$reason", reason));
            audit.ExecuteNonQuery();
            using var update = unit.Command("""
                UPDATE effects SET state = 'outcome_unknown', failure_reason = $reason, updated_at_ms = $now
                WHERE state IN ('planned','dispatched')
                """, ("$reason", reason), ("$now", now));
            return update.ExecuteNonQuery();
        }, ct);

    public async ValueTask<ReconcileResult> ReconcileAsync(EffectId id, CancellationToken ct = default)
    {
        var snapshot = await ExecuteAsync(unit =>
        {
            var effect = GetEffect(unit, id);
            return effect.EffectState switch
            {
                EffectState.Dispatched => Transition(unit, effect, EffectState.OutcomeUnknown,
                    reason: "Dispatch has no recorded outcome."),
                EffectState.OutcomeUnknown => effect,
                _ => throw InvalidTransition(effect, "reconcile")
            };
        }, ct);

        if (!Reconcilers.TryGet(snapshot.EffectKind, out var reconciler))
            return new(ReconcileOutcome.StillUnknown);

        // Never hold the writer across a remote lookup. An operator may resolve the effect in the meantime.
        long started = NowMs;
        var result = await reconciler.ReconcileAsync(snapshot, ct);
        return await ExecuteAsync(unit =>
        {
            var effect = GetEffect(unit, id);
            if (effect.EffectState != EffectState.OutcomeUnknown)
                throw InvalidTransition(effect, "reconcile");
            switch (result.Outcome)
            {
                case ReconcileOutcome.Confirmed when result.Receipt is not null && result.Failure is null:
                    Transition(unit, effect, EffectState.Confirmed, receipt: result.Receipt, reconciliationStart: started);
                    break;
                case ReconcileOutcome.Failed when result.Failure is not null && result.Receipt is null:
                    Transition(unit, effect, EffectState.Failed, failure: result.Failure, reconciliationStart: started);
                    break;
                case ReconcileOutcome.StillUnknown:
                case ReconcileOutcome.Retryable:
                    long now = NowMs;
                    AppendAttempt(unit, id, result.Outcome == ReconcileOutcome.Retryable ? "retryable" : "still_unknown",
                        started, now, result.Failure?.Reason, result.Failure?.ResponseCode, result.Failure?.ResponseDigest);
                    using (var update = unit.Command("UPDATE effects SET updated_at_ms = $now WHERE effect_id = $id",
                        ("$now", now), ("$id", id.Value)))
                        update.ExecuteNonQuery();
                    break;
                default:
                    throw new InvalidOperationException("Reconciliation requires a valid outcome and supporting evidence.");
            }
            return result;
        }, ct);
    }

    // Start, outcome and any reconciliation observations are immutable rows for the same dispatch number.
    // A restored plan can be reconciled with attempt_no = 0. Only a real dispatch increments attempts.
    private static void AppendAttempt(IWriteUnit unit, EffectId id, string outcome, long started, long? finished,
        string? reason = null, int? responseCode = null, Sha256Digest? responseDigest = null)
    {
        using var command = unit.Command("""
            INSERT INTO effect_attempts (effect_id, attempt_no, term, started_at_ms, finished_at_ms, outcome, detail)
            SELECT effect_id, attempts, coalesce(dispatched_term, planned_term), $started, $finished, $outcome,
                   json_object('payloadDigest', payload_digest, 'responseCode', $code, 'responseDigest', $digest, 'reason', $reason)
            FROM effects WHERE effect_id = $id
            """, ("$id", id.Value), ("$started", started), ("$finished", finished), ("$outcome", outcome),
            ("$reason", reason), ("$code", responseCode), ("$digest", responseDigest?.Value));
        command.ExecuteNonQuery();
    }
}
