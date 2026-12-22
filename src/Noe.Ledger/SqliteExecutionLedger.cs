using System.Data.Common;
using System.Runtime.CompilerServices;
using System.Runtime.ExceptionServices;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Ledger;

public sealed class EffectIntentConflictException(IntentKey key)
    : InvalidOperationException($"Intent '{key}' already identifies a different effect kind or payload.");

public sealed class StaleAuthorityTermException(EffectId id, AuthorityTerm term)
    : InvalidOperationException($"Authority term {term} cannot dispatch effect '{id}'.");

public sealed partial class SqliteExecutionLedger(
    ISqliteWriteExecutor writer,
    IEnumerable<IEffectReconciler> reconcilers,
    TimeProvider timeProvider,
    Func<AuthorityTerm> currentTerm,
    Func<IWriteUnit, AuthorityTerm, bool>? canDispatch = null,
    IAsyncAuthorityDispatchGuard? dispatchGuard = null)
    : IExecutionLedger, ITransactionalEffectPlanner, IDispatchRetryAuthorizer, IAttemptSettlement, IRunScopedCallLedger
{
    internal EffectReconcilerRegistry Reconcilers { get; } = new(reconcilers);

    private const string EffectColumns = """
        effect_id, intent_key, effect_kind, effect_state, planned_term, dispatched_term, attempts, receipt_json,
        failure_reason, created_at_ms, updated_at_ms, project_id, payload_json, correlation_id
        """;

    private const string PlanInsertSql = $"""
        INSERT INTO effects (effect_id, intent_key, effect_kind, project_id, effect_state, planned_term, attempts,
            payload_json, payload_digest, correlation_id, external_idempotency_key, created_at_ms, updated_at_ms)
        VALUES ($id, $key, $kind, $project, 'planned', $term, 0, $payload, $digest, $correlation, $key, $now, $now)
        ON CONFLICT(intent_key) DO NOTHING
        RETURNING {EffectColumns}
        """;

    private const string PlanSelectByKeySql =
        $"SELECT {EffectColumns}, payload_digest FROM effects WHERE intent_key = $key";

    private const string GetEffectByIdSql =
        $"SELECT {EffectColumns} FROM effects WHERE effect_id = $id";

    private const string DispatchUpdateSql = $"""
        UPDATE effects SET effect_state = 'dispatched', dispatched_term = $term, attempts = attempts + 1,
            failure_reason = NULL, updated_at_ms = $now
        WHERE effect_id = $id AND attempts = $expected AND effect_state = $required RETURNING {EffectColumns}, payload_digest
        """;

    private const string TransitionUpdateSql = $"""
        UPDATE effects SET effect_state = $state, receipt_json = $receipt, failure_reason = $reason,
            confirmed_at_ms = CASE WHEN $state = 'confirmed' THEN $now END,
            updated_at_ms = $now WHERE effect_id = $id AND attempts = $expected RETURNING {EffectColumns}
        """;

    private long NowMs => timeProvider.GetUtcNow().ToUnixTimeMilliseconds();

    private ValueTask<T> ExecuteAsync<T>(Func<IWriteUnit, T> operation, CancellationToken ct) =>
        writer.ExecuteAsync((unit, token) =>
        {
            token.ThrowIfCancellationRequested();
            return ValueTask.FromResult(operation(unit));
        }, ct);

    public ValueTask<EffectRecord> PlanAsync(EffectIntent intent, CancellationToken ct = default) =>
        ExecuteAsync(unit => Plan(unit, intent), ct);

    /// <summary>Use the authoritative command's write unit to commit its intent in the same transaction.</summary>
    public EffectRecord Plan(IWriteUnit unit, EffectIntent intent)
    {
        ArgumentException.ThrowIfNullOrEmpty(intent.IntentKey.Value);
        ArgumentException.ThrowIfNullOrWhiteSpace(intent.EffectKind);
        var digest = Sha256Digest.Compute(intent.PayloadJson);

        AuthorityTerm term;
        Exception? termError = null;
        try
        {
            term = currentTerm();
        }
        catch (Exception ex)
        {
            term = default;
            termError = ex;
        }

        if (termError is null)
        {
            var inserted = SqliteLedgerCommandCache.Execute(
                unit,
                LedgerCommandSlot.PlanInsert,
                PlanInsertSql,
                static command =>
                {
                    using var reader = command.ExecuteReader();
                    return reader.Read() ? ReadEffect(reader) : (EffectRecord?)null;
                },
                ("$id", EffectId.New().Value), ("$key", intent.IntentKey.Value), ("$kind", intent.EffectKind),
                ("$project", intent.ProjectId == default ? "" : intent.ProjectId.Value), ("$term", term.Value),
                ("$payload", intent.PayloadJson), ("$digest", digest.Value), ("$correlation", intent.CorrelationId ?? ""),
                ("$now", NowMs));
            if (inserted is not null)
                return inserted;
        }

        var existing = SqliteLedgerCommandCache.Execute(
            unit,
            LedgerCommandSlot.PlanSelectByKey,
            PlanSelectByKeySql,
            (Intent: intent, DigestValue: digest.Value),
            static (command, state) =>
            {
                using var reader = command.ExecuteReader();
                if (!reader.Read())
                    return (EffectRecord?)null;

                string storedDigest = reader.IsDBNull(14)
                    ? Sha256Digest.Compute(reader.GetString(12)).Value : reader.GetString(14);
                if (reader.GetString(2) != state.Intent.EffectKind || storedDigest != state.DigestValue)
                    throw new EffectIntentConflictException(state.Intent.IntentKey);
                return ReadEffect(reader);
            },
            ("$key", intent.IntentKey.Value));
        if (existing is not null)
            return existing;

        if (termError is not null)
            ExceptionDispatchInfo.Throw(termError);

        throw new InvalidOperationException($"Effect intent '{intent.IntentKey}' conflicted on insert but was not found.");
    }

    public ValueTask<EffectRecord> GetEffectAsync(EffectId id, CancellationToken ct = default) =>
        ExecuteAsync(unit => GetEffect(unit, id), ct);

    public async IAsyncEnumerable<EffectRecord> ListUnsettledAsync([EnumeratorCancellation] CancellationToken ct = default)
    {
        // Release the writer before yielding. The consumer may reconcile through the same executor.
        var snapshot = await ExecuteAsync(unit =>
        {
            using var query = unit.Command($"""
                SELECT {EffectColumns} FROM effects WHERE effect_state IN ('planned','dispatched','outcome_unknown')
                ORDER BY updated_at_ms, effect_id
                """);
            using var reader = query.ExecuteReader();
            var rows = new List<EffectRecord>();
            while (reader.Read())
            {
                ct.ThrowIfCancellationRequested();
                rows.Add(ReadEffect(reader));
            }
            return rows;
        }, ct);
        foreach (var effect in snapshot)
        {
            ct.ThrowIfCancellationRequested();
            yield return effect;
        }
    }

    public ValueTask<EffectRecord> MarkDispatchedAsync(EffectId id, AuthorityTerm term, CancellationToken ct = default) =>
        DispatchAsync(id, term, EffectState.Planned, 0, ct);

    public ValueTask<EffectRecord> AuthorizeDispatchRetryAsync(EffectId effectId, AuthorityTerm term, CancellationToken ct = default) =>
        AuthorizeDispatchRetryAsync(effectId, 1, term, ct);

    public ValueTask<EffectRecord> AuthorizeDispatchRetryAsync(EffectId effectId, int expectedAttemptNo, AuthorityTerm term,
        CancellationToken ct = default) =>
        DispatchAsync(effectId, term, EffectState.OutcomeUnknown, expectedAttemptNo, ct);

    private async ValueTask<EffectRecord> DispatchAsync(EffectId id, AuthorityTerm term, EffectState requiredState,
        int expectedAttemptNo, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (dispatchGuard is not null && !await dispatchGuard.EnsureCanDispatchAsync(term, ct))
            throw new StaleAuthorityTermException(id, term);

        return await ExecuteAsync(unit =>
        {
            var effect = GetEffect(unit, id);
            // Earlier writes in the same batch can change the holder before its cached term is published.
            if (term < effect.PlannedTerm || term < effect.DispatchedTerm ||
                !(canDispatch?.Invoke(unit, term) ?? (term == currentTerm())))
                throw new StaleAuthorityTermException(id, term);
            if (effect.EffectState != requiredState)
                throw InvalidTransition(effect, "dispatch");
            RequireAttempt(effect, expectedAttemptNo);

            long now = NowMs;
            var (dispatched, storedDigest) = SqliteLedgerCommandCache.Execute(
                unit,
                LedgerCommandSlot.DispatchUpdate,
                DispatchUpdateSql,
                static command =>
                {
                    using var reader = command.ExecuteReader();
                    if (!reader.Read())
                        throw new KeyNotFoundException("Effect not found.");
                    return (Dispatched: ReadEffect(reader), StoredDigest: reader.IsDBNull(14) ? (string?)null : reader.GetString(14));
                },
                ("$term", term.Value), ("$now", now), ("$id", id.Value), ("$expected", expectedAttemptNo),
                ("$required", requiredState == EffectState.Planned ? "planned" : "outcome_unknown"));

            string requestDigest = !string.IsNullOrEmpty(storedDigest)
                ? storedDigest
                : Sha256Digest.Compute(dispatched.PayloadJson).Value;
            StartAttempt(unit, dispatched, term, now, requestDigest);
            return dispatched;
        }, ct);
    }

    /// <summary>Receipts must contain only non-secret evidence, never credentials or one-use handles.</summary>
    public ValueTask<EffectRecord> ConfirmAsync(EffectId id, ExternalReceipt receipt, CancellationToken ct = default) =>
        ExecuteAsync(unit => Transition(unit, GetForSettlement(unit, id), EffectState.Confirmed, receipt: receipt), ct);

    public ValueTask<EffectRecord> ConfirmAsync(EffectId id, ExternalReceipt receipt, int expectedAttemptNo, CancellationToken ct = default) =>
        ExecuteAsync(unit => Transition(unit, GetForSettlement(unit, id, expectedAttemptNo), EffectState.Confirmed, receipt: receipt), ct);

    public ValueTask<EffectRecord> FailAsync(EffectId id, EffectFailure failure, CancellationToken ct = default) =>
        ExecuteAsync(unit => Transition(unit, GetForSettlement(unit, id), EffectState.Failed, failure: failure), ct);

    public ValueTask<EffectRecord> FailAsync(EffectId id, EffectFailure failure, int expectedAttemptNo, CancellationToken ct = default) =>
        ExecuteAsync(unit => Transition(unit, GetForSettlement(unit, id, expectedAttemptNo), EffectState.Failed, failure: failure), ct);

    public ValueTask<EffectRecord> MarkOutcomeUnknownAsync(EffectId id, string reason, CancellationToken ct = default) =>
        ExecuteAsync(unit => Transition(unit, GetForSettlement(unit, id), EffectState.OutcomeUnknown, reason: reason), ct);

    public ValueTask<EffectRecord> MarkOutcomeUnknownAsync(EffectId id, string reason, int expectedAttemptNo, CancellationToken ct = default) =>
        ExecuteAsync(unit => Transition(unit, GetForSettlement(unit, id, expectedAttemptNo), EffectState.OutcomeUnknown, reason: reason), ct);

    private EffectRecord Transition(IWriteUnit unit, EffectRecord effect, EffectState target,
        ExternalReceipt? receipt = null, EffectFailure? failure = null, string? reason = null)
    {
        string state = target switch
        {
            EffectState.Confirmed when effect.EffectState is EffectState.Dispatched or EffectState.OutcomeUnknown => "confirmed",
            EffectState.Failed when effect.EffectState is EffectState.Planned or EffectState.Dispatched or EffectState.OutcomeUnknown => "failed",
            EffectState.OutcomeUnknown when effect.EffectState == EffectState.Dispatched => "outcome_unknown",
            _ => throw InvalidTransition(effect, target.ToString())
        };

        if (target == EffectState.Confirmed)
        {
            ArgumentNullException.ThrowIfNull(receipt);
            DurableJson.Validate(receipt.ReceiptJson);
        }
        else
        {
            reason ??= failure?.Reason;
            ArgumentException.ThrowIfNullOrWhiteSpace(reason);
        }

        long now = NowMs;
        SettleAttempt(unit, effect, state, now, reason,
            receipt?.ResponseCode ?? failure?.ResponseCode, receipt?.ResponseDigest ?? failure?.ResponseDigest);
        return SqliteLedgerCommandCache.Execute(
            unit,
            LedgerCommandSlot.TransitionUpdate,
            TransitionUpdateSql,
            static command => ReadOne(command),
            ("$state", state), ("$receipt", receipt?.ReceiptJson), ("$reason", reason),
            ("$now", now), ("$id", effect.EffectId.Value), ("$expected", effect.Attempts));
    }

    private static InvalidOperationException InvalidTransition(EffectRecord effect, string action) =>
        new($"Cannot apply {action} to effect '{effect.EffectId}' in state {effect.EffectState}.");

    private static void RequireAttempt(EffectRecord effect, int expectedAttemptNo)
    {
        if (effect.Attempts != expectedAttemptNo)
            throw new InvalidOperationException(
                $"Effect '{effect.EffectId}' is on attempt {effect.Attempts}, expected {expectedAttemptNo}.");
    }

    private static EffectRecord GetForSettlement(IWriteUnit unit, EffectId id, int? expectedAttemptNo = null)
    {
        var effect = GetEffect(unit, id);
        if (expectedAttemptNo is { } expected)
            RequireAttempt(effect, expected);
        // Legacy callers can cancel a plan or settle the first dispatch. After a retry,
        // their response cannot be distinguished from a late first-attempt response.
        else if (effect.Attempts > 1)
            throw new InvalidOperationException($"Settling retried effect '{id}' requires an explicit attempt number.");
        return effect;
    }

    private static EffectRecord GetEffect(IWriteUnit unit, EffectId id) =>
        SqliteLedgerCommandCache.Execute(
            unit,
            LedgerCommandSlot.GetEffectById,
            GetEffectByIdSql,
            static command => ReadOne(command),
            ("$id", id.Value));

    private static EffectRecord ReadOne(DbCommand command)
    {
        using var reader = command.ExecuteReader();
        return reader.Read() ? ReadEffect(reader) : throw new KeyNotFoundException("Effect not found.");
    }

    private static EffectRecord ReadEffect(DbDataReader row) => new(
        new EffectId(row.GetString(0)), new IntentKey(row.GetString(1)), row.GetString(2),
        row.GetString(3) switch
        {
            "planned" => EffectState.Planned,
            "dispatched" => EffectState.Dispatched,
            "confirmed" => EffectState.Confirmed,
            "failed" => EffectState.Failed,
            "outcome_unknown" => EffectState.OutcomeUnknown,
            _ => throw new InvalidDataException("Unrecognized effect state.")
        },
        new AuthorityTerm(row.GetInt64(4)), row.IsDBNull(5) ? null : new AuthorityTerm(row.GetInt64(5)),
        row.GetInt32(6), row.IsDBNull(7) ? null : row.GetString(7), row.IsDBNull(8) ? null : row.GetString(8),
        DateTimeOffset.FromUnixTimeMilliseconds(row.GetInt64(9)), DateTimeOffset.FromUnixTimeMilliseconds(row.GetInt64(10)),
        row.IsDBNull(11) || row.GetString(11).Length == 0 ? default : new ProjectId(row.GetString(11)),
        row.GetString(12), row.IsDBNull(13) ? "" : row.GetString(13));
}
