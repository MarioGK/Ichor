using System.Data.Common;
using System.Text.Json;
using Noe.Abstractions.Queues;
using Noe.Contracts.Providers;
using Noe.Contracts.Queues;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Execution.Events;

/// <summary>Terminal metadata captured inside a durable pending event before fallible stages execute.</summary>
public sealed record ExecutionPendingTerminalState(
    RunStatus Status,
    FaultKind? Fault,
    ProviderFailureKind? FailureKind,
    TokenUsage Usage,
    int ToolCallCount,
    int CompactionCount,
    ProviderGeneration Generation);

/// <summary>Serializable snapshot of an in-progress provider event across sink processing stages.</summary>
public sealed record ExecutionPendingEventSnapshot(
    RunAttemptId? AttemptId,
    long Sequence,
    long IngestSeq,
    DateTimeOffset OccurredAt,
    int CompletedStages,
    ExecutionPendingTerminalState? Terminal,
    IReadOnlyList<JournalFrameDraft> UnwrittenFrames,
    IReadOnlyList<StreamAppend> PendingAppends,
    int NextAppendIndex,
    IReadOnlyList<OutboxEffectRequest> PlannedEffects,
    int NextEffectIndex);

/// <summary>Durable per-run cursor and unfinished event stage snapshot for <see cref="ExecutionEventSink"/>.</summary>
public sealed record ExecutionRunStateSnapshot(
    ThreadId ThreadId,
    RunId RunId,
    OwnerEpoch OwnerEpoch,
    RunAttemptId? AttemptId,
    long LastSequence,
    long LastIngestSeq,
    bool IsTerminal,
    ExecutionPendingEventSnapshot? Pending,
    DateTimeOffset UpdatedAt);

/// <summary>Persistence abstraction for <see cref="ExecutionEventSink"/> run cursors and unfinished event stages.</summary>
public interface IExecutionPendingEventStore
{
    ValueTask<ExecutionRunStateSnapshot?> GetAsync(ThreadId threadId, RunId runId, CancellationToken ct);
    ValueTask SaveAsync(ExecutionRunStateSnapshot snapshot, CancellationToken ct);
}

/// <summary>No-op pending event store used when running purely in-memory without SQLite durability.</summary>
public sealed class NullExecutionPendingEventStore : IExecutionPendingEventStore
{
    public static NullExecutionPendingEventStore Instance { get; } = new();

    public ValueTask<ExecutionRunStateSnapshot?> GetAsync(ThreadId threadId, RunId runId, CancellationToken ct) =>
        ValueTask.FromResult<ExecutionRunStateSnapshot?>(null);

    public ValueTask SaveAsync(ExecutionRunStateSnapshot snapshot, CancellationToken ct) =>
        ValueTask.CompletedTask;
}

/// <summary>
/// Durable SQLite-backed execution state store implementing <see cref="IRunAttemptStore"/>,
/// <see cref="IRunFactStore"/>, and <see cref="IExecutionPendingEventStore"/> on the single writer.
/// </summary>
public sealed class SqliteExecutionEventStateStore : IRunAttemptStore, IRunFactStore, IExecutionPendingEventStore
{
    public const string SchemaSql = """
        CREATE TABLE IF NOT EXISTS execution_attempts_state (
            attempt_id TEXT NOT NULL PRIMARY KEY,
            run_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            owner_epoch INTEGER NOT NULL,
            attempt_number INTEGER NOT NULL,
            status TEXT NOT NULL,
            started_at_ms INTEGER NOT NULL,
            ended_at_ms INTEGER,
            record_json TEXT NOT NULL,
            updated_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS ix_execution_attempts_state_run
            ON execution_attempts_state (run_id, attempt_number);
        CREATE INDEX IF NOT EXISTS ix_execution_attempts_state_thread_epoch
            ON execution_attempts_state (thread_id, owner_epoch);
        CREATE INDEX IF NOT EXISTS ix_execution_attempts_state_active
            ON execution_attempts_state (thread_id, started_at_ms)
            WHERE status IN ('queued', 'running');

        CREATE TABLE IF NOT EXISTS execution_run_facts_state (
            attempt_id TEXT NOT NULL PRIMARY KEY,
            run_id TEXT NOT NULL,
            thread_id TEXT,
            project_id TEXT,
            provider_kind TEXT NOT NULL,
            model_id TEXT NOT NULL,
            recorded_at_ms INTEGER NOT NULL,
            record_json TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS ix_execution_run_facts_state_recorded
            ON execution_run_facts_state (recorded_at_ms);
        CREATE INDEX IF NOT EXISTS ix_execution_run_facts_state_thread
            ON execution_run_facts_state (thread_id, recorded_at_ms)
            WHERE thread_id IS NOT NULL;

        CREATE TABLE IF NOT EXISTS execution_pending_events (
            thread_id TEXT NOT NULL,
            run_id TEXT NOT NULL,
            owner_epoch INTEGER NOT NULL,
            attempt_id TEXT,
            last_sequence INTEGER NOT NULL,
            last_ingest_seq INTEGER NOT NULL,
            is_terminal INTEGER NOT NULL,
            pending_sequence INTEGER,
            completed_stages INTEGER NOT NULL,
            next_append_index INTEGER NOT NULL,
            next_effect_index INTEGER NOT NULL,
            pending_state_json TEXT,
            updated_at_ms INTEGER NOT NULL,
            CONSTRAINT pk_execution_pending_events PRIMARY KEY (thread_id, run_id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS ix_execution_pending_events_active
            ON execution_pending_events (updated_at_ms)
            WHERE pending_sequence IS NOT NULL;
        """;

    private readonly Lazy<ISqliteWriteExecutor> _writer;
    private readonly TimeProvider _time;
    private volatile bool _initialized;

    public SqliteExecutionEventStateStore(
        ISqliteWriteExecutor writer,
        TimeProvider? timeProvider = null)
        : this(WrapWriter(writer), timeProvider)
    {
    }

    public SqliteExecutionEventStateStore(
        Func<ISqliteWriteExecutor> writerResolver,
        TimeProvider? timeProvider = null)
    {
        ArgumentNullException.ThrowIfNull(writerResolver);
        _writer = new Lazy<ISqliteWriteExecutor>(
            () => writerResolver() ?? throw new InvalidOperationException("ISqliteWriteExecutor resolver returned null."),
            LazyThreadSafetyMode.ExecutionAndPublication);
        _time = timeProvider ?? TimeProvider.System;
    }

    private static Func<ISqliteWriteExecutor> WrapWriter(ISqliteWriteExecutor writer)
    {
        ArgumentNullException.ThrowIfNull(writer);
        return () => writer;
    }

    public async ValueTask InitializeAsync(CancellationToken ct = default)
    {
        if (_initialized)
            return;
        await ExecuteAsync(_ => true, ct).ConfigureAwait(false);
    }

    // -------------------------------------------------------------------------
    // IRunAttemptStore
    // -------------------------------------------------------------------------

    public ValueTask<RunAttemptUpsertOutcome> UpsertAsync(RunAttemptRecord record, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(record);
        ct.ThrowIfCancellationRequested();
        var attempt = record.Attempt;
        if (string.IsNullOrEmpty(attempt.AttemptId.Value) || string.IsNullOrEmpty(attempt.RunId.Value))
            throw new ArgumentException("RunAttempt must carry an attempt id and a run id.", nameof(record));
        ArgumentOutOfRangeException.ThrowIfLessThan(attempt.AttemptNumber, 1, nameof(record));

        return ExecuteAsync(unit =>
        {
            long nowMs = _time.GetUtcNow().ToUnixTimeMilliseconds();
            long threadMaxEpoch = ReadThreadMaxEpoch(unit, attempt.ThreadId);
            var existing = ReadAttempt(unit, attempt.AttemptId);

            if (existing is null)
            {
                if (attempt.OwnerEpoch.Value < threadMaxEpoch)
                    return RunAttemptUpsertOutcome.RejectedStaleEpoch;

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
                return RunAttemptUpsertOutcome.Inserted;
            }

            var stored = existing.Attempt;
            if (stored.RunId != attempt.RunId || stored.ThreadId != attempt.ThreadId || stored.AttemptNumber != attempt.AttemptNumber)
                return RunAttemptUpsertOutcome.RejectedConflict;
            if (attempt.OwnerEpoch < stored.OwnerEpoch)
                return RunAttemptUpsertOutcome.RejectedStaleEpoch;
            if (existing == record)
                return RunAttemptUpsertOutcome.Unchanged;
            if (existing.IsTerminal)
                return RunAttemptUpsertOutcome.RejectedTerminal;
            if (attempt.OwnerEpoch.Value < threadMaxEpoch && !IsFencingClosure(attempt))
                return RunAttemptUpsertOutcome.RejectedStaleEpoch;
            if (!RunAttemptLifecycle.CanTransition(stored.Status, attempt.Status))
                return RunAttemptUpsertOutcome.RejectedInvalidTransition;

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
            return RunAttemptUpsertOutcome.Updated;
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

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    private async ValueTask<T> ExecuteAsync<T>(Func<IWriteUnit, T> work, CancellationToken ct)
    {
        var result = await _writer.Value.ExecuteAsync((unit, token) =>
        {
            token.ThrowIfCancellationRequested();
            if (!_initialized)
                ExecuteNonQuery(unit, SchemaSql);
            return ValueTask.FromResult(work(unit));
        }, ct).ConfigureAwait(false);
        _initialized = true;
        return result;
    }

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

    private static bool IsFencingClosure(RunAttempt attempt) =>
        (attempt.Status == RunStatus.Cancelled && attempt.EndReason == RunAttemptEndReason.StaleEpoch)
        || (attempt.Status == RunStatus.Interrupted && attempt.EndReason == RunAttemptEndReason.RetiredOnRestart);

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

    private static int ExecuteNonQuery(IWriteUnit unit, string sql, params ReadOnlySpan<(string Name, object? Value)> args)
    {
        using var cmd = Command(unit, sql, args);
        return cmd.ExecuteNonQuery();
    }

    private static DbCommand Command(IWriteUnit unit, string sql, params ReadOnlySpan<(string Name, object? Value)> args)
    {
        var command = unit.Connection.CreateCommand();
        command.Transaction = unit.Transaction;
        command.CommandText = sql;
        foreach (var (name, value) in args)
        {
            var parameter = command.CreateParameter();
            parameter.ParameterName = name;
            parameter.Value = value ?? DBNull.Value;
            command.Parameters.Add(parameter);
        }
        return command;
    }

    private static DbCommand Command(IWriteUnit unit, string sql, IReadOnlyList<(string Name, object? Value)> args)
    {
        var command = unit.Connection.CreateCommand();
        command.Transaction = unit.Transaction;
        command.CommandText = sql;
        for (int i = 0; i < args.Count; i++)
        {
            var parameter = command.CreateParameter();
            parameter.ParameterName = args[i].Name;
            parameter.Value = args[i].Value ?? DBNull.Value;
            command.Parameters.Add(parameter);
        }
        return command;
    }
}
