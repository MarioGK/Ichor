using Noe.Abstractions.Queues;
using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Ledger;

public sealed partial class SqliteExecutionLedger
{
    /// <summary>Quarantine after restore, even when no authority has been claimed yet.</summary>
    public ValueTask<int> MarkAllNonTerminalUnknownAsync(string reason, CancellationToken ct = default) =>
        ExecuteAsync(unit => MarkAllNonTerminalUnknown(unit, reason), ct);

    /// <summary>Borrow the authority transaction so recovery and effect quarantine commit together.</summary>
    public int MarkAllNonTerminalUnknown(IWriteUnit unit, string reason) =>
        QuarantineEffects(unit, reason, null, NowMs);

    /// <summary>Repair a historical recovery without fencing work dispatched under a later authority.</summary>
    public int MarkPriorTermsUnknown(IWriteUnit unit, string reason, AuthorityTerm recoveryTerm) =>
        MarkPriorTermsUnknown(unit, reason, recoveryTerm, NowMs);

    /// <summary>Repair in the authority startup transaction without requiring a registered ledger.</summary>
    public static int MarkPriorTermsUnknown(IWriteUnit unit, string reason, AuthorityTerm recoveryTerm, long nowMs) =>
        QuarantineEffects(unit, reason, recoveryTerm, nowMs);

    private static int QuarantineEffects(IWriteUnit unit, string reason, AuthorityTerm? beforeTerm, long now)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(reason);
        // Mode A may replay recovery during startup before the ledger hosted service runs.
        LedgerSchemaInitializer.EnsureSchema(unit);
        using var update = unit.Command("""
            UPDATE effects SET effect_state = 'outcome_unknown', failure_reason = $reason, updated_at_ms = $now
            WHERE effect_state IN ('planned','dispatched')
                AND ($before IS NULL OR CASE effect_state WHEN 'planned' THEN planned_term
                    ELSE coalesce(dispatched_term, planned_term) END < $before)
            """, ("$reason", reason), ("$now", now), ("$before", beforeTerm?.Value));
        int changed = update.ExecuteNonQuery();
        LedgerSchemaInitializer.CloseUnknownAttempts(unit, reason, now);
        return changed;
    }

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
        var result = await reconciler.ReconcileAsync(snapshot, ct);
        return await ExecuteAsync(unit =>
        {
            var effect = GetEffect(unit, id);
            if (effect.EffectState != EffectState.OutcomeUnknown || effect.Attempts != snapshot.Attempts)
                throw InvalidTransition(effect, "reconcile");
            switch (result.Outcome)
            {
                case ReconcileOutcome.Confirmed when result.Receipt is not null && result.Failure is null:
                    Transition(unit, effect, EffectState.Confirmed, receipt: result.Receipt);
                    break;
                case ReconcileOutcome.Failed when result.Failure is not null && result.Receipt is null:
                    Transition(unit, effect, EffectState.Failed, failure: result.Failure);
                    break;
                case ReconcileOutcome.StillUnknown:
                case ReconcileOutcome.Retryable:
                    long now = NowMs;
                    SettleAttempt(unit, effect, result.Outcome == ReconcileOutcome.Retryable ? "retryable" : "still_unknown",
                        now, result.Failure?.Reason, result.Failure?.ResponseCode, result.Failure?.ResponseDigest);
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

    private const string StartAttemptSql = """
        INSERT INTO effect_attempts (attempt_id, effect_id, attempt_number, authority_term, request_digest,
            outcome, started_at_ms)
        VALUES ($attempt, $id, $number, $term, $digest, 'dispatched', $now)
        """;

    private const string SettleAttemptSql = """
        UPDATE effect_attempts SET response_code = $code, response_digest = $digest, outcome = $outcome,
            error_message = $reason, completed_at_ms = $now
        WHERE effect_id = $id AND attempt_number = $number
        """;

    private static void StartAttempt(IWriteUnit unit, EffectRecord effect, AuthorityTerm term, long now, string requestDigest)
    {
        SqliteLedgerCommandCache.ExecuteNonQuery(unit, LedgerCommandSlot.StartAttempt, StartAttemptSql,
            ("$attempt", Guid.CreateVersion7().ToString("N")), ("$id", effect.EffectId.Value),
            ("$number", effect.Attempts), ("$term", term.Value), ("$digest", requestDigest),
            ("$now", now));
    }

    private static void SettleAttempt(IWriteUnit unit, EffectRecord effect, string outcome, long now,
        string? reason, int? responseCode, Sha256Digest? responseDigest)
    {
        // A plan can be cancelled or quarantined before its first dispatch.
        if (effect.Attempts == 0)
            return;

        if (SqliteLedgerCommandCache.ExecuteNonQuery(unit, LedgerCommandSlot.SettleAttempt, SettleAttemptSql,
            ("$id", effect.EffectId.Value), ("$number", effect.Attempts), ("$now", now), ("$outcome", outcome),
            ("$reason", reason), ("$code", responseCode), ("$digest", responseDigest?.Value)) != 1)
            throw new InvalidDataException("Missing dispatch attempt for effect settlement.");
    }
}
