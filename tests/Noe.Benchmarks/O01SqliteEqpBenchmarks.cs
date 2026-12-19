using System.Security.Cryptography;
using System.Text;
using BenchmarkDotNet.Attributes;
using Microsoft.Data.Sqlite;
using Noe.Data;
using Noe.Queues.Engine;

namespace Noe.Benchmarks;

/// <summary>
/// Phase D Packet O01 benchmarks: <see cref="NoeDbInitializer.InitializeAsync"/> warm restart
/// and core EQP-verified lookups against a migrated schema-v2 <c>noe.db</c>.
/// </summary>
[MemoryDiagnoser]
public class O01SqliteEqpBenchmarks
{
    private DirectoryInfo _root = null!;
    private string _dbPath = null!;
    private string _backupDir = null!;
    private NoeDbInitializer _initializer = null!;
    private SqliteConnection _readConnection = null!;

    private SqliteCommand _effectsUnsettledCmd = null!;
    private SqliteCommand _queueIdempotencyCmd = null!;
    private SqliteCommand _threadOwnerCmd = null!;
    private SqliteCommand _authorityReplayCmd = null!;
    private SqliteCommand _threadsSidebarCmd = null!;

    [GlobalSetup]
    public void GlobalSetup()
    {
        _root = Directory.CreateTempSubdirectory("noe-o01-bench-");
        _dbPath = Path.Combine(_root.FullName, "data", "noe.db");
        _backupDir = Path.Combine(_root.FullName, "data", "backups");
        _initializer = new NoeDbInitializer();
        _initializer.InitializeAsync(_dbPath, _backupDir).GetAwaiter().GetResult();

        SeedDatabase(_dbPath);

        _readConnection = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = _dbPath,
            Mode = SqliteOpenMode.ReadOnly,
            Pooling = false,
            DefaultTimeout = 5,
        }.ToString());
        _readConnection.Open();

        _effectsUnsettledCmd = _readConnection.CreateCommand();
        _effectsUnsettledCmd.CommandText = """
            SELECT effect_id, intent_key, effect_state, updated_at_ms
            FROM effects
            WHERE effect_state IN ('planned', 'dispatched', 'outcome_unknown')
            ORDER BY updated_at_ms, effect_id;
            """;
        _effectsUnsettledCmd.Prepare();

        _queueIdempotencyCmd = _readConnection.CreateCommand();
        _queueIdempotencyCmd.CommandText = QueueSqlStatements.LookupByIdempotencyKey;
        _queueIdempotencyCmd.Parameters.AddWithValue("@q", "jobs");
        _queueIdempotencyCmd.Parameters.AddWithValue("@idem", "idem-00250");
        _queueIdempotencyCmd.Prepare();

        _threadOwnerCmd = _readConnection.CreateCommand();
        _threadOwnerCmd.CommandText = """
            SELECT owner_peer_id, owner_epoch, authority_term
            FROM thread_owners
            WHERE thread_id = $thread AND superseded_at_ms IS NULL;
            """;
        _threadOwnerCmd.Parameters.AddWithValue("$thread", "thr-0100");
        _threadOwnerCmd.Prepare();

        _authorityReplayCmd = _readConnection.CreateCommand();
        _authorityReplayCmd.CommandText = """
            SELECT command_id, log_index, term
            FROM authority_log
            WHERE log_index > $after
            ORDER BY log_index
            LIMIT 128;
            """;
        _authorityReplayCmd.Parameters.AddWithValue("$after", 200L);
        _authorityReplayCmd.Prepare();

        _threadsSidebarCmd = _readConnection.CreateCommand();
        _threadsSidebarCmd.CommandText = """
            SELECT thread_id, title, updated_at_ms
            FROM threads
            WHERE project_id = $proj AND visibility = 'active'
            ORDER BY updated_at_ms DESC
            LIMIT 50;
            """;
        _threadsSidebarCmd.Parameters.AddWithValue("$proj", "proj-1");
        _threadsSidebarCmd.Prepare();
    }

    [GlobalCleanup]
    public void GlobalCleanup()
    {
        _effectsUnsettledCmd?.Dispose();
        _queueIdempotencyCmd?.Dispose();
        _threadOwnerCmd?.Dispose();
        _authorityReplayCmd?.Dispose();
        _threadsSidebarCmd?.Dispose();
        _readConnection?.Dispose();
        SqliteConnection.ClearAllPools();
        if (_root.Exists)
            _root.Delete(recursive: true);
    }

    [Benchmark(Description = "NoeDbInitializer warm restart (v2 noe.db)")]
    public Task<NoeDbInitializationResult> WarmRestart_NoeDbInitializer() =>
        _initializer.InitializeAsync(_dbPath, _backupDir);

    [Benchmark(Description = "EQP: effects unsettled recovery (ix_effects_state_updated)")]
    public int Lookup_Effects_UnsettledRecovery()
    {
        int count = 0;
        using var reader = _effectsUnsettledCmd.ExecuteReader();
        while (reader.Read())
            count++;
        return count;
    }

    [Benchmark(Description = "EQP: queue_items idempotency lookup (ux_queue_idem)")]
    public long Lookup_QueueItems_IdempotencyKey()
    {
        using var reader = _queueIdempotencyCmd.ExecuteReader();
        return reader.Read() ? reader.GetInt64(0) : -1;
    }

    [Benchmark(Description = "EQP: thread_owners current owner (ux_thread_owners_current)")]
    public long Lookup_ThreadOwners_CurrentOwner()
    {
        using var reader = _threadOwnerCmd.ExecuteReader();
        return reader.Read() ? reader.GetInt64(1) : -1;
    }

    [Benchmark(Description = "EQP: authority_log replay 128 (INTEGER PRIMARY KEY)")]
    public int Lookup_AuthorityLog_ReplayBatch()
    {
        int count = 0;
        using var reader = _authorityReplayCmd.ExecuteReader();
        while (reader.Read())
            count++;
        return count;
    }

    [Benchmark(Description = "EQP: threads project active sidebar (ix_threads_project_visibility_updated)")]
    public int Lookup_Threads_ProjectActiveSidebar()
    {
        int count = 0;
        using var reader = _threadsSidebarCmd.ExecuteReader();
        while (reader.Read())
            count++;
        return count;
    }

    private static void SeedDatabase(string dbPath)
    {
        using var conn = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = dbPath,
            Mode = SqliteOpenMode.ReadWrite,
            Pooling = false,
        }.ToString());
        conn.Open();

        using var tx = conn.BeginTransaction();
        for (int i = 0; i < 2000; i++)
        {
            string state = i < 15 ? "planned" : i < 30 ? "dispatched" : i < 40 ? "outcome_unknown" : "confirmed";
            Execute(conn, tx, """
                INSERT INTO effects (effect_id, intent_key, effect_kind, project_id, effect_state, planned_term, attempts,
                    payload_json, payload_digest, correlation_id, external_idempotency_key, created_at_ms, updated_at_ms)
                VALUES ($id, $key, 'github.comment', 'proj-1', $state, 1, 0, '{}', $dig, 'corr', $key, $ts, $ts);
                """,
                ("$id", $"eff-{i:D5}"), ("$key", $"intent-{i:D5}"), ("$state", state),
                ("$dig", $"dig-{i:D5}"), ("$ts", 1000L + i));
        }

        byte[] payloadDigest = SHA256.HashData(Encoding.UTF8.GetBytes("{}"));
        for (int i = 1; i <= 500; i++)
        {
            string status = i <= 100 ? "ready" : i <= 150 ? "leased" : "done";
            Execute(conn, tx, """
                INSERT INTO queue_items (id, seq, queue_name, lane, priority, status, ordering_key, idempotency_key,
                    payload_json, payload_digest, visible_at_ms, attempts, max_attempts, authority_term, created_at_ms, updated_at_ms)
                VALUES ($i, $i, 'jobs', 'default', $prio, $st, NULL, $idem, '{}', $dig, 0, 0, 8, 1, $ts, $ts);
                """,
                ("$i", (long)i), ("$prio", i % 10), ("$st", status),
                ("$idem", $"idem-{i:D5}"), ("$dig", payloadDigest), ("$ts", 1000L + i));
        }

        for (int i = 1; i <= 500; i++)
        {
            Execute(conn, tx, """
                INSERT INTO authority_log (log_index, term, authority_peer_id, command_id, kind, payload_digest, payload_json, committed_at_ms)
                VALUES ($idx, 1, 'peer-a', $cid, 'cmd.ordinary', 'dig', '{}', $ts);
                """,
                ("$idx", (long)i), ("$cid", $"cmd-{i:D5}"), ("$ts", 1000L + i));
        }

        for (int i = 0; i < 200; i++)
        {
            string tid = $"thr-{i:D4}";
            Execute(conn, tx, """
                INSERT INTO threads (thread_id, project_id, kind, title, status, visibility, lww_hlc, created_at_ms, updated_at_ms)
                VALUES ($tid, $proj, 'bot', 'Thread title', 'idle', $vis, '001:0:p', $ts, $ts);
                """,
                ("$tid", tid), ("$proj", $"proj-{i % 4}"), ("$vis", i % 4 == 0 ? "archived" : "active"), ("$ts", 1000L + i));

            Execute(conn, tx, """
                INSERT INTO thread_owners (thread_id, owner_epoch, owner_peer_id, authority_term, authority_log_index, committed_at_ms, superseded_at_ms)
                VALUES ($tid, 1, 'peer-a', 1, $idx, $ts, NULL);
                """,
                ("$tid", tid), ("$idx", (long)(i + 1)), ("$ts", 1000L + i));
        }

        tx.Commit();

        using var analyze = conn.CreateCommand();
        analyze.CommandText = "ANALYZE;";
        analyze.ExecuteNonQuery();
    }

    private static void Execute(SqliteConnection conn, SqliteTransaction tx, string sql, params (string Name, object? Value)[] args)
    {
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = sql;
        foreach (var (name, value) in args)
            cmd.Parameters.AddWithValue(name, value ?? DBNull.Value);
        cmd.ExecuteNonQuery();
    }
}
