using Microsoft.Data.Sqlite;
using Noe.Abstractions.Queues;
using Noe.Primitives;

namespace Noe.CodeAlta.Bridge;

public sealed record CodeAltaThreadSession(ThreadId ThreadId, string SessionId, string WorkingDirectory,
    string? ProviderId, string? ModelId, string? LastRunId, DateTimeOffset UpdatedAt);

/// <summary>Uses Noe's single writer for schema creation and short, serialized mapping operations.</summary>
public sealed class CodeAltaThreadSessionStore(ISqliteWriteExecutor writer)
{
    private volatile bool _initialized;

    private async ValueTask EnsureSchemaAsync(CancellationToken ct)
    {
        if (_initialized) return;
        await writer.ExecuteAsync((unit, _) =>
        {
            using var command = Command(unit, """
                CREATE TABLE IF NOT EXISTS codealta_thread_sessions (
                    noe_thread_id TEXT PRIMARY KEY,
                    codealta_session_id TEXT NOT NULL UNIQUE,
                    working_directory TEXT NOT NULL,
                    provider_id TEXT,
                    model_id TEXT,
                    last_run_id TEXT,
                    updated_at_ms INTEGER NOT NULL
                ) STRICT;
                """);
            return ValueTask.FromResult(command.ExecuteNonQuery());
        }, ct);
        _initialized = true;
    }

    public async ValueTask<CodeAltaThreadSession?> GetAsync(ThreadId threadId, CancellationToken ct = default)
    {
        await EnsureSchemaAsync(ct);
        return await writer.ExecuteAsync((unit, _) =>
        {
            using var command = Command(unit, """
                SELECT codealta_session_id, working_directory, provider_id, model_id, last_run_id, updated_at_ms
                FROM codealta_thread_sessions WHERE noe_thread_id = $thread
                """);
            command.Parameters.AddWithValue("$thread", threadId.Value);
            using var row = command.ExecuteReader();
            return ValueTask.FromResult(row.Read()
                ? new CodeAltaThreadSession(threadId, row.GetString(0), row.GetString(1), row[2] as string,
                    row[3] as string, row[4] as string, DateTimeOffset.FromUnixTimeMilliseconds(row.GetInt64(5)))
                : null);
        }, ct);
    }

    public async ValueTask<ThreadId?> FindNoeThreadIdBySessionId(Guid sessionId, CancellationToken ct = default)
    {
        await EnsureSchemaAsync(ct);
        return await writer.ExecuteAsync((unit, _) =>
        {
            using var command = Command(unit, """
                SELECT noe_thread_id FROM codealta_thread_sessions WHERE codealta_session_id = $session
                """);
            command.Parameters.AddWithValue("$session", sessionId.ToString("D"));
            return ValueTask.FromResult<ThreadId?>(command.ExecuteScalar() is string thread ? new ThreadId(thread) : null);
        }, ct);
    }

    internal async ValueTask SaveAsync(CodeAltaThreadSession session)
    {
        await EnsureSchemaAsync(CancellationToken.None);
        await writer.ExecuteAsync((unit, _) =>
        {
            // Never redirect an existing thread to a different journal, even after a concurrent start.
            using var command = Command(unit, """
                INSERT INTO codealta_thread_sessions
                    (noe_thread_id, codealta_session_id, working_directory, provider_id, model_id, last_run_id, updated_at_ms)
                VALUES ($thread, $session, $directory, $provider, $model, $run, $time)
                ON CONFLICT(noe_thread_id) DO UPDATE SET
                    model_id = excluded.model_id, last_run_id = excluded.last_run_id, updated_at_ms = excluded.updated_at_ms
                WHERE codealta_session_id = excluded.codealta_session_id
                """);
            command.Parameters.AddWithValue("$thread", session.ThreadId.Value);
            command.Parameters.AddWithValue("$session", session.SessionId);
            command.Parameters.AddWithValue("$directory", session.WorkingDirectory);
            command.Parameters.AddWithValue("$provider", (object?)session.ProviderId ?? DBNull.Value);
            command.Parameters.AddWithValue("$model", (object?)session.ModelId ?? DBNull.Value);
            command.Parameters.AddWithValue("$run", (object?)session.LastRunId ?? DBNull.Value);
            command.Parameters.AddWithValue("$time", session.UpdatedAt.ToUnixTimeMilliseconds());
            if (command.ExecuteNonQuery() != 1) throw new InvalidOperationException("Thread journal identity changed.");
            return ValueTask.FromResult(true);
        });
    }

    private static SqliteCommand Command(IWriteUnit unit, string sql) =>
        new(sql, (SqliteConnection)unit.Connection, (SqliteTransaction)unit.Transaction);
}
