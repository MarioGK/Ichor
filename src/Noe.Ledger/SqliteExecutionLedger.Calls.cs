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

    private CallReplay BeginCall(IWriteUnit unit, CallIdentity identity, string runId, StoredValidation validation, bool resumable)
    {
        ArgumentException.ThrowIfNullOrEmpty(identity.Value);
        using (var query = unit.Command("""
            SELECT operation, input_digest, script_digest, manifest_digest, policy_digest, resumable, completed, result_json
            FROM handler_calls WHERE call_identity = $id
            """, ("$id", identity.Value)))
        using (var reader = query.ExecuteReader())
        {
            if (reader.Read())
            {
                // Compare before touching any cached result. A duplicate cannot change the original resume policy.
                if (reader.GetString(0) != validation.Operation || reader.GetString(1) != validation.InputDigest.Value ||
                    reader.GetString(2) != validation.ScriptDigest.Value || reader.GetString(3) != validation.ManifestDigest.Value ||
                    reader.GetString(4) != validation.PolicyDigest.Value)
                    return new(identity, CallReplayStatus.ValidationMismatch, validation);

                if (!reader.GetBoolean(6))
                    return new(identity, reader.GetBoolean(5) ? CallReplayStatus.InFlightResumable : CallReplayStatus.DuplicateKeyInRun,
                        validation);

                var result = JsonSerializer.Deserialize<CallResult>(reader.GetString(7), NoeJsonConventions.Options)
                    ?? throw new InvalidDataException("Missing durable call result.");
                return new(identity, CallReplayStatus.Cached, validation, result);
            }
        }

        ArgumentException.ThrowIfNullOrWhiteSpace(validation.Operation);
        ArgumentException.ThrowIfNullOrEmpty(validation.InputDigest.Value);
        ArgumentException.ThrowIfNullOrEmpty(validation.ScriptDigest.Value);
        ArgumentException.ThrowIfNullOrEmpty(validation.ManifestDigest.Value);
        ArgumentException.ThrowIfNullOrEmpty(validation.PolicyDigest.Value);
        using var insert = unit.Command("""
            INSERT INTO handler_calls (call_identity, handler_run_id, operation, input_digest, script_digest,
                manifest_digest, policy_digest, resumable, completed, created_at_ms, updated_at_ms)
            VALUES ($id, $run, $operation, $input, $script, $manifest, $policy, $resumable, 0, $now, $now)
            """, ("$id", identity.Value), ("$run", runId), ("$operation", validation.Operation),
            ("$input", validation.InputDigest.Value), ("$script", validation.ScriptDigest.Value),
            ("$manifest", validation.ManifestDigest.Value), ("$policy", validation.PolicyDigest.Value),
            ("$resumable", resumable), ("$now", NowMs));
        insert.ExecuteNonQuery();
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
            using var update = unit.Command("""
                UPDATE handler_calls SET result_json = $result, completed = 1, updated_at_ms = $now
                WHERE call_identity = $id AND completed = 0 AND operation NOT IN ('request_secret', 'secrets.request')
                """, ("$id", identity.Value), ("$result", json), ("$now", NowMs));
            if (update.ExecuteNonQuery() == 1)
                return true;

            using var query = unit.Command("SELECT result_json FROM handler_calls WHERE call_identity = $id", ("$id", identity.Value));
            if (query.ExecuteScalar() as string != json)
                throw new InvalidOperationException("Cannot complete a missing, secret-bearing or already settled call.");
            return false;
        }, ct);
    }
}
