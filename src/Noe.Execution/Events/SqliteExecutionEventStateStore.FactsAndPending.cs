using System.Text.Json;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Execution.Events;

public sealed partial class SqliteExecutionEventStateStore
{
    // -------------------------------------------------------------------------
    // IRunFactStore
    // -------------------------------------------------------------------------

    public ValueTask<bool> AppendAsync(RunFactRecord record, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(record);
        ct.ThrowIfCancellationRequested();
        RunFactSanitizer.AssertPiiFree(record);

        return ExecuteAsync(unit =>
        {
            string json = JsonSerializer.Serialize(record, NoeJsonConventions.Options);
            int affected = ExecuteNonQuery(unit, """
                INSERT INTO execution_run_facts_state (
                    attempt_id, run_id, thread_id, project_id, provider_kind, model_id, recorded_at_ms, record_json
                )
                VALUES (
                    $attemptId, $runId, $threadId, $projectId, $providerKind, $modelId, $recordedAtMs, $recordJson
                )
                ON CONFLICT(attempt_id) DO NOTHING
                """,
                ("$attemptId", record.Fact.AttemptId.Value),
                ("$runId", record.Fact.RunId.Value),
                ("$threadId", record.ThreadId?.Value),
                ("$projectId", record.ProjectId?.Value),
                ("$providerKind", record.Fact.ProviderKind.ToString()),
                ("$modelId", record.Fact.ModelId),
                ("$recordedAtMs", record.Fact.RecordedAt.ToUnixTimeMilliseconds()),
                ("$recordJson", json));
            return affected == 1;
        }, ct);
    }

    public ValueTask<IReadOnlyList<RunFactRecord>> QueryAsync(RunFactQuery query, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(query);
        ct.ThrowIfCancellationRequested();

        return ExecuteAsync<IReadOnlyList<RunFactRecord>>(unit =>
        {
            var conditions = new List<string>();
            var args = new List<(string Name, object? Value)>();
            if (query.From is { } from)
            {
                conditions.Add("recorded_at_ms >= $from");
                args.Add(("$from", from.ToUnixTimeMilliseconds()));
            }
            if (query.To is { } to)
            {
                conditions.Add("recorded_at_ms < $to");
                args.Add(("$to", to.ToUnixTimeMilliseconds()));
            }
            if (query.ProviderKind is { } providerKind)
            {
                conditions.Add("provider_kind = $providerKind");
                args.Add(("$providerKind", providerKind.ToString()));
            }
            if (query.ModelId is { } modelId)
            {
                conditions.Add("model_id = $modelId");
                args.Add(("$modelId", modelId));
            }
            if (query.ProjectId is { } projectId)
            {
                conditions.Add("project_id = $projectId");
                args.Add(("$projectId", projectId.Value));
            }
            if (query.ThreadId is { } threadId)
            {
                conditions.Add("thread_id = $threadId");
                args.Add(("$threadId", threadId.Value));
            }

            string where = conditions.Count > 0 ? $"WHERE {string.Join(" AND ", conditions)}" : string.Empty;
            using var cmd = Command(unit, $"""
                SELECT record_json
                FROM execution_run_facts_state
                {where}
                ORDER BY rowid ASC
                """, args);
            var list = new List<RunFactRecord>();
            using var reader = cmd.ExecuteReader();
            while (reader.Read())
            {
                var record = JsonSerializer.Deserialize<RunFactRecord>(reader.GetString(0), NoeJsonConventions.Options);
                if (record is not null && query.Matches(record))
                    list.Add(record);
            }
            return list;
        }, ct);
    }

    // -------------------------------------------------------------------------
    // IExecutionPendingEventStore
    // -------------------------------------------------------------------------

    public ValueTask<ExecutionRunStateSnapshot?> GetAsync(ThreadId threadId, RunId runId, CancellationToken ct) =>
        ExecuteAsync<ExecutionRunStateSnapshot?>(unit =>
        {
            using var query = Command(unit, """
                SELECT owner_epoch, attempt_id, last_sequence, last_ingest_seq, is_terminal,
                       pending_sequence, completed_stages, next_append_index, next_effect_index,
                       pending_state_json, updated_at_ms
                FROM execution_pending_events
                WHERE thread_id = $threadId AND run_id = $runId
                """, ("$threadId", threadId.Value), ("$runId", runId.Value));
            using var reader = query.ExecuteReader();
            if (!reader.Read())
                return null;

            var ownerEpoch = new OwnerEpoch(reader.GetInt64(0));
            RunAttemptId? attemptId = reader.IsDBNull(1) ? null : new RunAttemptId(reader.GetString(1));
            long lastSequence = reader.GetInt64(2);
            long lastIngestSeq = reader.GetInt64(3);
            bool isTerminal = reader.GetInt64(4) != 0;
            bool hasPending = !reader.IsDBNull(5) && !reader.IsDBNull(9);
            int completedStages = (int)reader.GetInt64(6);
            int nextAppendIndex = (int)reader.GetInt64(7);
            int nextEffectIndex = (int)reader.GetInt64(8);
            var updatedAt = DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(10));

            ExecutionPendingEventSnapshot? pending = null;
            if (hasPending)
            {
                var deserialized = JsonSerializer.Deserialize<ExecutionPendingEventSnapshot>(reader.GetString(9), NoeJsonConventions.Options);
                if (deserialized is not null)
                {
                    pending = deserialized with
                    {
                        CompletedStages = completedStages,
                        NextAppendIndex = nextAppendIndex,
                        NextEffectIndex = nextEffectIndex,
                    };
                }
            }

            return new ExecutionRunStateSnapshot(
                threadId, runId, ownerEpoch, attemptId, lastSequence, lastIngestSeq, isTerminal, pending, updatedAt);
        }, ct);

    public ValueTask SaveAsync(ExecutionRunStateSnapshot snapshot, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(snapshot);
        ct.ThrowIfCancellationRequested();

        return SaveCoreAsync(snapshot, ct);
    }

    private async ValueTask SaveCoreAsync(ExecutionRunStateSnapshot snapshot, CancellationToken ct)
    {
        await ExecuteAsync(unit =>
        {
            string? pendingJson = snapshot.Pending is null
                ? null
                : JsonSerializer.Serialize(snapshot.Pending, NoeJsonConventions.Options);
            ExecuteNonQuery(unit, """
                INSERT INTO execution_pending_events (
                    thread_id, run_id, owner_epoch, attempt_id, last_sequence, last_ingest_seq,
                    is_terminal, pending_sequence, completed_stages, next_append_index,
                    next_effect_index, pending_state_json, updated_at_ms
                )
                VALUES (
                    $threadId, $runId, $ownerEpoch, $attemptId, $lastSequence, $lastIngestSeq,
                    $isTerminal, $pendingSequence, $completedStages, $nextAppendIndex,
                    $nextEffectIndex, $pendingStateJson, $updatedAtMs
                )
                ON CONFLICT(thread_id, run_id) DO UPDATE SET
                    owner_epoch = excluded.owner_epoch,
                    attempt_id = excluded.attempt_id,
                    last_sequence = excluded.last_sequence,
                    last_ingest_seq = excluded.last_ingest_seq,
                    is_terminal = excluded.is_terminal,
                    pending_sequence = excluded.pending_sequence,
                    completed_stages = excluded.completed_stages,
                    next_append_index = excluded.next_append_index,
                    next_effect_index = excluded.next_effect_index,
                    pending_state_json = excluded.pending_state_json,
                    updated_at_ms = excluded.updated_at_ms
                """,
                ("$threadId", snapshot.ThreadId.Value),
                ("$runId", snapshot.RunId.Value),
                ("$ownerEpoch", snapshot.OwnerEpoch.Value),
                ("$attemptId", snapshot.AttemptId?.Value),
                ("$lastSequence", snapshot.LastSequence),
                ("$lastIngestSeq", snapshot.LastIngestSeq),
                ("$isTerminal", snapshot.IsTerminal ? 1 : 0),
                ("$pendingSequence", snapshot.Pending?.Sequence),
                ("$completedStages", snapshot.Pending?.CompletedStages ?? 0),
                ("$nextAppendIndex", snapshot.Pending?.NextAppendIndex ?? 0),
                ("$nextEffectIndex", snapshot.Pending?.NextEffectIndex ?? 0),
                ("$pendingStateJson", pendingJson),
                ("$updatedAtMs", snapshot.UpdatedAt.ToUnixTimeMilliseconds()));
            return true;
        }, ct).ConfigureAwait(false);
    }
}
