using System.Data.Common;
using System.Text.Json;
using Noe.Abstractions.Queues;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Compaction.Background;

/// <summary>All mutations go through noe.db's single writer. Awaiting a transition waits for COMMIT.</summary>
public sealed class SqliteCompactionAdoptionStore(ISqliteWriteExecutor writer) : ICompactionAdoptionStore
{
    private const string Schema = """
        CREATE TABLE IF NOT EXISTS compaction_adoptions (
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
            ON compaction_adoptions(thread_id, provider_instance_id) WHERE state = 'adopting';
        CREATE UNIQUE INDEX IF NOT EXISTS ux_compaction_source
            ON compaction_adoptions(provider_instance_id, provider_thread_id) WHERE state = 'adopting';
        CREATE INDEX IF NOT EXISTS ix_compaction_open
            ON compaction_adoptions(thread_id)
            WHERE discarded = 0 AND state IN ('prepared','adopting','aborted');
        """;

    private bool _initialized;

    public ValueTask<bool> TryAddAsync(CompactionAdoptionRecord prepared, CancellationToken ct) =>
        ExecuteAsync("INSERT INTO compaction_adoptions(intent_id,record_json) VALUES ($key,$row) ON CONFLICT DO NOTHING",
            cmd => prepared.IsPreparation && cmd.ExecuteNonQuery() == 1, ct,
            ("$key", prepared.IntentId), ("$row", Serialize(prepared)));

    public ValueTask<bool> HasPendingReferenceAsync(ProviderInstanceId instance, ProviderThreadId session, CancellationToken ct) =>
        ExecuteAsync("""
            SELECT EXISTS(SELECT 1 FROM compaction_adoptions WHERE state = 'adopting'
                AND provider_instance_id = $instance AND (provider_thread_id = $session OR copy_id = $session))
            """, cmd => cmd.ExecuteScalar() is 1L, ct, ("$instance", instance.Value), ("$session", session.Value));

    public ValueTask<CompactionAdoptionRecord?> GetAsync(string intentId, CancellationToken ct) =>
        ExecuteAsync("SELECT record_json FROM compaction_adoptions WHERE intent_id = $key",
            cmd => cmd.ExecuteScalar() is string json ? Read(json) : null, ct, ("$key", intentId));

    public ValueTask<bool> TryReplaceAsync(CompactionAdoptionRecord expected, CompactionAdoptionRecord next, CancellationToken ct) =>
        ExecuteAsync("""
            UPDATE OR IGNORE compaction_adoptions SET record_json = $next
            WHERE intent_id = $key AND record_json = $expected
            """, cmd => expected.CanReplace(next) && cmd.ExecuteNonQuery() == 1, ct,
            ("$key", expected.IntentId), ("$expected", Serialize(expected)), ("$next", Serialize(next)));

    public ValueTask<IReadOnlyList<CompactionAdoptionRecord>> ListOpenAsync(ThreadId? threadId, CancellationToken ct) =>
        ExecuteAsync<IReadOnlyList<CompactionAdoptionRecord>>("""
            SELECT record_json FROM compaction_adoptions
            WHERE discarded = 0 AND state IN ('prepared','adopting','aborted')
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
            if (!Volatile.Read(ref _initialized))
            {
                cmd.CommandText = Schema;
                cmd.ExecuteNonQuery();
            }
            cmd.CommandText = sql;
            foreach (var (key, value) in args)
            {
                var parameter = cmd.CreateParameter();
                parameter.ParameterName = key;
                parameter.Value = value;
                cmd.Parameters.Add(parameter);
            }
            return ValueTask.FromResult(operation(cmd));
        }, ct);
        Volatile.Write(ref _initialized, true);
        return result;
    }
}
