using System.Text.Json;
using Noe.Abstractions.Queues;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Execution.Events;

public sealed partial class SqliteExecutionEventStateStore
{
    public ValueTask<RunAttemptUpsertOutcome> UpsertAsync(RunAttemptRecord record, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        RunAttemptLifecycle.ValidateRecord(record);
        var attempt = record.Attempt;

        return ExecuteAsync(unit =>
        {
            long nowMs = _time.GetUtcNow().ToUnixTimeMilliseconds();
            var threadMaxEpoch = new OwnerEpoch(ReadThreadMaxEpoch(unit, attempt.ThreadId));
            var existing = ReadAttempt(unit, attempt.AttemptId);

            var outcome = RunAttemptLifecycle.EvaluateUpsert(existing, record, threadMaxEpoch);
            if (outcome == RunAttemptUpsertOutcome.Inserted)
            {
                string json = JsonSerializer.Serialize(record, NoeJsonConventions.Options);
                ExecuteNonQuery(unit, """
                    INSERT INTO execution_attempts_state (
                        attempt_id, run_id, thread_id, owner_epoch, attempt_number,
                        status, started_at_ms, ended_at_ms, record_json, updated_at_ms
                    )
                    VALUES (
                        $attemptId, $runId, $threadId, $ownerEpoch, $attemptNumber,
                        $status, $startedAtMs, $endedAtMs, $recordJson, $updatedAtMs
                    )
                    """,
                    ("$attemptId", attempt.AttemptId.Value),
                    ("$runId", attempt.RunId.Value),
                    ("$threadId", attempt.ThreadId.Value),
                    ("$ownerEpoch", attempt.OwnerEpoch.Value),
                    ("$attemptNumber", attempt.AttemptNumber),
                    ("$status", StatusName(attempt.Status)),
                    ("$startedAtMs", attempt.StartedAt.ToUnixTimeMilliseconds()),
                    ("$endedAtMs", attempt.EndedAt?.ToUnixTimeMilliseconds()),
                    ("$recordJson", json),
                    ("$updatedAtMs", nowMs));
            }
            else if (outcome == RunAttemptUpsertOutcome.Updated)
            {
                string updatedJson = JsonSerializer.Serialize(record, NoeJsonConventions.Options);
                ExecuteNonQuery(unit, """
                    UPDATE execution_attempts_state
                    SET owner_epoch = $ownerEpoch,
                        status = $status,
                        started_at_ms = $startedAtMs,
                        ended_at_ms = $endedAtMs,
                        record_json = $recordJson,
                        updated_at_ms = $updatedAtMs
                    WHERE attempt_id = $attemptId
                    """,
                    ("$ownerEpoch", attempt.OwnerEpoch.Value),
                    ("$status", StatusName(attempt.Status)),
                    ("$startedAtMs", attempt.StartedAt.ToUnixTimeMilliseconds()),
                    ("$endedAtMs", attempt.EndedAt?.ToUnixTimeMilliseconds()),
                    ("$recordJson", updatedJson),
                    ("$updatedAtMs", nowMs),
                    ("$attemptId", attempt.AttemptId.Value));
            }

            return outcome;
        }, ct);
    }

    public ValueTask<RunAttemptRecord?> GetAsync(RunAttemptId attemptId, CancellationToken ct) =>
        ExecuteAsync(unit => ReadAttempt(unit, attemptId), ct);

    public ValueTask<RunAttemptRecord?> GetLatestAsync(RunId runId, CancellationToken ct) =>
        ExecuteAsync(unit =>
        {
            using var query = Command(unit, """
                SELECT record_json
                FROM execution_attempts_state
                WHERE run_id = $runId
                ORDER BY attempt_number DESC
                LIMIT 1
                """, ("$runId", runId.Value));
            return query.ExecuteScalar() is string json
                ? JsonSerializer.Deserialize<RunAttemptRecord>(json, NoeJsonConventions.Options)
                : null;
        }, ct);

    public ValueTask<IReadOnlyList<RunAttemptRecord>> ListByRunAsync(RunId runId, CancellationToken ct) =>
        ExecuteAsync<IReadOnlyList<RunAttemptRecord>>(unit =>
        {
            using var query = Command(unit, """
                SELECT record_json
                FROM execution_attempts_state
                WHERE run_id = $runId
                ORDER BY attempt_number ASC
                """, ("$runId", runId.Value));
            var list = new List<RunAttemptRecord>();
            using var reader = query.ExecuteReader();
            while (reader.Read())
            {
                var record = JsonSerializer.Deserialize<RunAttemptRecord>(reader.GetString(0), NoeJsonConventions.Options);
                if (record is not null)
                    list.Add(record);
            }
            return list;
        }, ct);

    public ValueTask<IReadOnlyList<RunAttemptRecord>> ListActiveAsync(ThreadId? threadId, CancellationToken ct) =>
        ExecuteAsync<IReadOnlyList<RunAttemptRecord>>(unit =>
        {
            using var query = threadId is { } tid
                ? Command(unit, """
                    SELECT record_json
                    FROM execution_attempts_state
                    WHERE status IN ('queued', 'running') AND thread_id = $threadId
                    ORDER BY started_at_ms ASC
                    """, ("$threadId", tid.Value))
                : Command(unit, """
                    SELECT record_json
                    FROM execution_attempts_state
                    WHERE status IN ('queued', 'running')
                    ORDER BY started_at_ms ASC
                    """);
            var list = new List<RunAttemptRecord>();
            using var reader = query.ExecuteReader();
            while (reader.Read())
            {
                var record = JsonSerializer.Deserialize<RunAttemptRecord>(reader.GetString(0), NoeJsonConventions.Options);
                if (record is not null)
                    list.Add(record);
            }
            return list;
        }, ct);

    private static long ReadThreadMaxEpoch(IWriteUnit unit, ThreadId threadId)
    {
        using var query = Command(unit,
            "SELECT COALESCE(MAX(owner_epoch), 0) FROM execution_attempts_state WHERE thread_id = $threadId",
            ("$threadId", threadId.Value));
        return query.ExecuteScalar() is long value ? value : 0;
    }

    private static RunAttemptRecord? ReadAttempt(IWriteUnit unit, RunAttemptId attemptId)
    {
        using var query = Command(unit,
            "SELECT record_json FROM execution_attempts_state WHERE attempt_id = $attemptId",
            ("$attemptId", attemptId.Value));
        return query.ExecuteScalar() is string json
            ? JsonSerializer.Deserialize<RunAttemptRecord>(json, NoeJsonConventions.Options)
            : null;
    }

    private static string StatusName(RunStatus status) => status switch
    {
        RunStatus.Queued => "queued",
        RunStatus.Running => "running",
        RunStatus.Completed => "completed",
        RunStatus.Failed => "failed",
        RunStatus.Interrupted => "interrupted",
        RunStatus.Cancelled => "cancelled",
        _ => "failed",
    };
}
