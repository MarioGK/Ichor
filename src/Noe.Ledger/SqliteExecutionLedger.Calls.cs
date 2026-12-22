using System.Text.Json;
using Noe.Abstractions.Queues;
using Noe.Contracts.Policy;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Ledger;

public sealed partial class SqliteExecutionLedger
{
    // The contract supplies a one-way hash. Empty is reserved for an unavailable run ID and
    // cannot collide with a valid HandlerRunId. Callers with the run keys should use the overload below.
    public ValueTask<CallReplay> BeginCallAsync(CallIdentity identity, StoredValidation validation,
        bool resumable, CancellationToken ct = default) =>
        ExecuteAsync(unit => BeginCall(unit, identity, "", validation, resumable), ct);

    public ValueTask<CallReplay> BeginCallAsync(HandlerRunId handlerRunId, string stepKey, string? itemKey,
        StoredValidation validation, bool resumable, CancellationToken ct = default)
    {
        var identity = CallIdentity.Create(handlerRunId, stepKey, itemKey);
        return ExecuteAsync(unit => BeginCall(unit, identity, handlerRunId.Value, validation, resumable), ct);
    }

    private const string BeginCallSelectSql = """
        SELECT operation, input_digest, script_digest, manifest_digest, policy_digest, resumable, completed, result_json
        FROM handler_calls WHERE call_identity = $id
        """;

    private const string BeginCallInsertSql = """
        INSERT INTO handler_calls (call_identity, handler_run_id, operation, input_digest, script_digest,
            manifest_digest, policy_digest, resumable, completed, created_at_ms, updated_at_ms)
        VALUES ($id, $run, $operation, $input, $script, $manifest, $policy, $resumable, 0, $now, $now)
        """;

    private const string CompleteCallUpdateSql = """
        UPDATE handler_calls SET result_json = $result, completed = 1, updated_at_ms = $now
        WHERE call_identity = $id AND completed = 0 AND operation NOT IN ('request_secret', 'secrets.request')
        """;

    private CallReplay BeginCall(IWriteUnit unit, CallIdentity identity, string runId, StoredValidation validation, bool resumable)
    {
        ArgumentException.ThrowIfNullOrEmpty(identity.Value);
        var existing = SqliteLedgerCommandCache.Execute(
            unit,
            LedgerCommandSlot.BeginCallSelect,
            BeginCallSelectSql,
            (Identity: identity, Validation: validation),
            static (command, state) =>
            {
                using var reader = command.ExecuteReader();
                if (!reader.Read())
                    return (CallReplay?)null;

                // Compare before touching any cached result. A duplicate cannot change the original resume policy.
                if (reader.GetString(0) != state.Validation.Operation || reader.GetString(1) != state.Validation.InputDigest.Value ||
                    reader.GetString(2) != state.Validation.ScriptDigest.Value || reader.GetString(3) != state.Validation.ManifestDigest.Value ||
                    reader.GetString(4) != state.Validation.PolicyDigest.Value)
                    return new CallReplay(state.Identity, CallReplayStatus.ValidationMismatch, state.Validation);

                if (!reader.GetBoolean(6))
                    return new CallReplay(state.Identity, reader.GetBoolean(5) ? CallReplayStatus.InFlightResumable : CallReplayStatus.DuplicateKeyInRun,
                        state.Validation);

                var result = JsonSerializer.Deserialize<CallResult>(reader.GetString(7), NoeJsonConventions.Options)
                    ?? throw new InvalidDataException("Missing durable call result.");
                return new CallReplay(state.Identity, CallReplayStatus.Cached, state.Validation, result);
            },
            ("$id", identity.Value));
        if (existing is not null)
            return existing;

        ArgumentException.ThrowIfNullOrWhiteSpace(validation.Operation);
        ArgumentException.ThrowIfNullOrEmpty(validation.InputDigest.Value);
        ArgumentException.ThrowIfNullOrEmpty(validation.ScriptDigest.Value);
        ArgumentException.ThrowIfNullOrEmpty(validation.ManifestDigest.Value);
        ArgumentException.ThrowIfNullOrEmpty(validation.PolicyDigest.Value);
        SqliteLedgerCommandCache.ExecuteNonQuery(unit, LedgerCommandSlot.BeginCallInsert, BeginCallInsertSql,
            ("$id", identity.Value), ("$run", runId), ("$operation", validation.Operation),
            ("$input", validation.InputDigest.Value), ("$script", validation.ScriptDigest.Value),
            ("$manifest", validation.ManifestDigest.Value), ("$policy", validation.PolicyDigest.Value),
            ("$resumable", resumable), ("$now", NowMs));
        return new(identity, CallReplayStatus.New, validation);
    }

    /// <summary>Only non-secret results may be persisted. One-use handles must stay in memory.</summary>
    public async ValueTask CompleteCallAsync(CallIdentity identity, CallResult result, CancellationToken ct = default)
    {
        DurableJson.Validate(result.ResultJson);
        if (result.EffectId is { } effectId)
            DurableJson.CheckText(effectId.Value);
        var json = JsonSerializer.Serialize(result, NoeJsonConventions.Options);
        await ExecuteAsync(unit =>
        {
            if (SqliteLedgerCommandCache.ExecuteNonQuery(unit, LedgerCommandSlot.CompleteCallUpdate, CompleteCallUpdateSql,
                ("$id", identity.Value), ("$result", json), ("$now", NowMs)) == 1)
                return true;

            using var query = unit.Command("SELECT result_json FROM handler_calls WHERE call_identity = $id", ("$id", identity.Value));
            if (query.ExecuteScalar() as string != json)
                throw new InvalidOperationException("Cannot complete a missing, secret-bearing or already settled call.");
            return false;
        }, ct);
    }
}
