using System.Data.Common;
using System.Text.Json;
using Noe.Abstractions.Queues;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Compaction.Background;

/// <summary>All mutations go through noe.db's single writer. Awaiting a transition waits for COMMIT.</summary>
public sealed class SqliteCompactionAdoptionStore(ISqliteWriteExecutor writer) : ICompactionAdoptionStore
{
    private const string Schema = """
        CREATE TABLE IF NOT EXISTS compaction_adoptions (
            provider_thread_id TEXT NOT NULL, copy_id TEXT NOT NULL, thread_id TEXT NOT NULL,
            owner_epoch INTEGER NOT NULL, source_digest TEXT NOT NULL, copy_digest TEXT NOT NULL,
            state TEXT NOT NULL, completion_receipt TEXT, created_at_ms INTEGER NOT NULL, completed_at_ms INTEGER,
            PRIMARY KEY(provider_thread_id, copy_id),
            CHECK(state IN ('adopting', 'adopted', 'rolled_back'))
        );
        CREATE UNIQUE INDEX IF NOT EXISTS ux_compaction_adoptions_in_flight
            ON compaction_adoptions(provider_thread_id) WHERE state = 'adopting';
        CREATE INDEX IF NOT EXISTS ix_compaction_adoptions_thread_state ON compaction_adoptions(thread_id, state);
        CREATE TABLE IF NOT EXISTS compaction_adoption_records (
            intent_id TEXT PRIMARY KEY,
            record_json TEXT NOT NULL CHECK (json_valid(record_json)),
            thread_id TEXT AS (record_json ->> '$.handle.threadId') NOT NULL,
            provider_instance_id TEXT AS (record_json ->> '$.handle.instanceId') NOT NULL,
            provider_thread_id TEXT AS (record_json ->> '$.handle.sourceSessionId') NOT NULL,
            copy_id TEXT AS (record_json ->> '$.handle.copySessionId') NOT NULL,
            source_digest TEXT AS (record_json ->> '$.handle.sourceDigest') NOT NULL,
            copy_digest TEXT AS (record_json ->> '$.handle.copyDigest') NOT NULL,
            state TEXT AS (record_json ->> '$.state') NOT NULL,
            discarded INTEGER AS (record_json ->> '$.discarded') NOT NULL,
            UNIQUE(provider_instance_id, copy_id)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS ux_compaction_adopting
            ON compaction_adoption_records(thread_id, provider_instance_id) WHERE state = 'adopting';
        CREATE UNIQUE INDEX IF NOT EXISTS ux_compaction_source
            ON compaction_adoption_records(provider_instance_id, provider_thread_id) WHERE state = 'adopting';
        CREATE INDEX IF NOT EXISTS ix_compaction_open
            ON compaction_adoption_records(thread_id)
            WHERE discarded = 0 AND state IN ('prepared','adopting','aborted');
        CREATE INDEX IF NOT EXISTS ix_compaction_quarantined
            ON compaction_adoption_records(provider_thread_id) WHERE state = 'fallbackNative';
        """;

    // The canonical CHECK has no state for an unknown pointer. Withdraw only the
    // matching in-flight projection, retaining the full intent in the quarantined
    // record until the provider proves adoption or rollback.
    private const string WithdrawQuarantined = """
        DELETE FROM compaction_adoptions AS a WHERE a.state = 'adopting' AND EXISTS (
            SELECT 1 FROM compaction_adoption_records AS r WHERE r.state = 'fallbackNative'
                AND r.provider_thread_id = a.provider_thread_id AND r.copy_id = a.copy_id
                AND r.thread_id = a.thread_id AND r.record_json ->> '$.handle.ownerEpoch' = a.owner_epoch
                AND r.source_digest = a.source_digest AND r.copy_digest = a.copy_digest)
        """;

    private bool _initialized;

    public ValueTask<bool> TryAddAsync(CompactionAdoptionRecord prepared, CancellationToken ct) =>
        ExecuteAsync("INSERT INTO compaction_adoption_records(intent_id,record_json) VALUES ($key,$row) ON CONFLICT DO NOTHING",
            cmd => prepared.IsPreparation && cmd.ExecuteNonQuery() == 1, ct,
            ("$key", prepared.IntentId), ("$row", Serialize(prepared)));

    public ValueTask<bool> HasPendingReferenceAsync(ProviderInstanceId instance, ProviderThreadId session, CancellationToken ct) =>
        ExecuteAsync("""
            SELECT EXISTS(SELECT 1 FROM compaction_adoption_records WHERE state IN ('adopting','fallbackNative')
                AND provider_instance_id = $instance AND (provider_thread_id = $session OR copy_id = $session))
            """, cmd => cmd.ExecuteScalar() is 1L, ct, ("$instance", instance.Value), ("$session", session.Value));

    public ValueTask<CompactionAdoptionRecord?> GetAsync(string intentId, CancellationToken ct) =>
        ExecuteAsync("SELECT record_json FROM compaction_adoption_records WHERE intent_id = $key",
            cmd => cmd.ExecuteScalar() is string json ? Read(json) : null, ct, ("$key", intentId));

    public ValueTask<bool> TryReplaceAsync(CompactionAdoptionRecord expected, CompactionAdoptionRecord next, CancellationToken ct) =>
        ExecuteAsync("""
            UPDATE OR IGNORE compaction_adoption_records SET record_json = $next
            WHERE intent_id = $key AND record_json = $expected
                AND ($next ->> '$.state' <> 'adopting' OR (
                    NOT EXISTS (SELECT 1 FROM compaction_adoptions
                        WHERE provider_thread_id = $source AND state = 'adopting')
                    AND NOT EXISTS (SELECT 1 FROM compaction_adoption_records AS q
                        WHERE q.state = 'fallbackNative' AND (q.provider_thread_id = $source
                            OR (q.provider_instance_id = $instance AND q.thread_id = $thread)))))
            """, cmd =>
        {
            if (!expected.CanReplace(next) || cmd.ExecuteNonQuery() != 1) return false;
            if (next.State == CompactionAdoptionStatus.FallbackNative)
            {
                cmd.CommandText = WithdrawQuarantined + " AND a.provider_thread_id = $source AND a.copy_id = $copy";
                cmd.Parameters.Clear();
                Add(cmd, "$source", next.Handle.SourceSessionId.Value);
                Add(cmd, "$copy", next.Handle.CopySessionId.Value);
                if (cmd.ExecuteNonQuery() != 1) throw new InvalidDataException("Missing adoption to quarantine.");
            }
            else if (next.Intent != null && next.Intent != expected.Intent) Project(cmd, next);
            return true;
        }, ct,
            ("$key", expected.IntentId), ("$expected", Serialize(expected)), ("$next", Serialize(next)),
            ("$source", expected.Handle.SourceSessionId.Value), ("$instance", expected.ProviderInstanceId.Value),
            ("$thread", expected.ThreadId.Value));

    public ValueTask<IReadOnlyList<CompactionAdoptionRecord>> ListOpenAsync(ThreadId? threadId, CancellationToken ct) =>
        ExecuteAsync<IReadOnlyList<CompactionAdoptionRecord>>("""
            SELECT record_json FROM compaction_adoption_records
            WHERE discarded = 0 AND state IN ('prepared','adopting','fallbackNative','aborted')
            """ + (threadId == null ? "" : " AND thread_id = $thread"), cmd =>
        {
            using var reader = cmd.ExecuteReader();
            var rows = new List<CompactionAdoptionRecord>();
            while (reader.Read())
            {
                ct.ThrowIfCancellationRequested();
                rows.Add(Read(reader.GetString(0)));
            }
            return rows;
        }, ct, threadId is { } id ? [("$thread", id.Value)] : []);

    private static void Initialize(DbCommand cmd)
    {
        // Older standalone databases used the canonical name for the JSON table. Rename
        // that layout in place and backfill decisions in this same writer transaction.
        cmd.CommandText = """
            SELECT COUNT(*) FROM pragma_table_info('compaction_adoptions')
            WHERE name IN ('intent_id','record_json')
            """;
        bool legacy = cmd.ExecuteScalar() is 2L;
        if (legacy)
        {
            cmd.CommandText = "ALTER TABLE compaction_adoptions RENAME TO compaction_adoption_records";
            cmd.ExecuteNonQuery();
        }
        cmd.CommandText = Schema;
        cmd.ExecuteNonQuery();
        // Repair stale in-flight rows left by older versions.
        cmd.CommandText = WithdrawQuarantined;
        cmd.ExecuteNonQuery();
        if (!legacy) return;

        cmd.CommandText = """
            SELECT record_json FROM compaction_adoption_records
            WHERE record_json ->> '$.intent' IS NOT NULL AND state <> 'fallbackNative'
            """;
        using var project = cmd.Connection!.CreateCommand();
        project.Transaction = cmd.Transaction;
        using var reader = cmd.ExecuteReader();
        while (reader.Read()) Project(project, Read(reader.GetString(0)));
    }

    private static void Project(DbCommand cmd, CompactionAdoptionRecord row)
    {
        var intent = row.Intent!;
        cmd.CommandText = """
            INSERT INTO compaction_adoptions(provider_thread_id,copy_id,thread_id,owner_epoch,source_digest,
                copy_digest,state,completion_receipt,created_at_ms,completed_at_ms)
            VALUES ($source,$copy,$thread,$epoch,$before,$after,$state,$receipt,$created,$completed)
            ON CONFLICT(provider_thread_id,copy_id) DO UPDATE SET
                state=excluded.state, completion_receipt=excluded.completion_receipt, completed_at_ms=excluded.completed_at_ms
            WHERE state='adopting' AND thread_id=excluded.thread_id AND owner_epoch=excluded.owner_epoch
                AND source_digest=excluded.source_digest AND copy_digest=excluded.copy_digest
                AND created_at_ms=excluded.created_at_ms
            """;
        cmd.Parameters.Clear();
        Add(cmd, "$source", intent.ProviderThreadId.Value);
        Add(cmd, "$copy", intent.CopyId.Value);
        Add(cmd, "$thread", intent.ThreadId.Value);
        Add(cmd, "$epoch", intent.OwnerEpoch.Value);
        Add(cmd, "$before", intent.SourceDigest.Value);
        Add(cmd, "$after", intent.CopyDigest.Value);
        Add(cmd, "$state", JsonNamingPolicy.SnakeCaseLower.ConvertName(intent.State.ToString()));
        Add(cmd, "$receipt", intent.CompletionReceipt);
        Add(cmd, "$created", intent.CreatedAt.ToUnixTimeMilliseconds());
        Add(cmd, "$completed", intent.State == CompactionAdoptionState.Adopting ? null : row.UpdatedAt.ToUnixTimeMilliseconds());
        if (cmd.ExecuteNonQuery() != 1) throw new InvalidDataException("Conflicting adoption projection.");
    }

    private static void Add(DbCommand cmd, string name, object? value)
    {
        var parameter = cmd.CreateParameter();
        parameter.ParameterName = name;
        parameter.Value = value ?? DBNull.Value;
        cmd.Parameters.Add(parameter);
    }

    private static string Serialize(CompactionAdoptionRecord row) => JsonSerializer.Serialize(row, NoeJsonConventions.Options);
    private static CompactionAdoptionRecord Read(string json) =>
        JsonSerializer.Deserialize<CompactionAdoptionRecord>(json, NoeJsonConventions.Options) ?? throw new JsonException();

    private async ValueTask<T> ExecuteAsync<T>(string sql, Func<DbCommand, T> operation, CancellationToken ct,
        params (string Key, string Value)[] args)
    {
        var result = await writer.ExecuteAsync((unit, token) =>
        {
            token.ThrowIfCancellationRequested();
            using var cmd = unit.Connection.CreateCommand();
            cmd.Transaction = unit.Transaction;
            if (!Volatile.Read(ref _initialized)) Initialize(cmd);
            cmd.CommandText = sql;
            foreach (var (key, value) in args) Add(cmd, key, value);
            return ValueTask.FromResult(operation(cmd));
        }, ct);
        Volatile.Write(ref _initialized, true);
        return result;
    }
}
