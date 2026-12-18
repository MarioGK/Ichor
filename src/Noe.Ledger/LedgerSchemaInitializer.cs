using System.Data.Common;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Noe.Abstractions.Queues;

namespace Noe.Ledger;

public sealed class LedgerSchemaInitializer : IHostedService
{
    private readonly Func<ISqliteWriteExecutor> _writer;

    // Enumerating hosted services precedes database initialization and must not take noe.db.lock.
    public LedgerSchemaInitializer(IServiceProvider services) => _writer = services.GetRequiredService<ISqliteWriteExecutor>;

    public LedgerSchemaInitializer(ISqliteWriteExecutor writer) => _writer = () => writer;

    public async ValueTask InitializeAsync(CancellationToken ct = default)
    {
        await _writer().ExecuteAsync((unit, _) =>
        {
            EnsureSchema(unit);
            CloseUnknownAttempts(unit);
            return ValueTask.FromResult(true);
        }, ct);
    }

    internal static void EnsureSchema(IWriteUnit unit)
    {
        // Upgrade the standalone v1 tables before creating indexes on the current names.
        bool attempts = HasColumn(unit, "effect_attempts", "attempt_no");
        bool inbox = HasColumn(unit, "inbox_receipts", "delivery_id") && !HasColumn(unit, "inbox_receipts", "webhook_id");
        if (HasColumn(unit, "effects", "state") && !HasColumn(unit, "effects", "effect_state"))
            Execute(unit, LedgerSchemaSql.UpgradeEffects);
        if (attempts)
            Execute(unit, "ALTER TABLE effect_attempts RENAME TO legacy_effect_attempts");
        if (inbox)
            Execute(unit, "ALTER TABLE inbox_receipts RENAME TO legacy_inbox_receipts");
        Execute(unit, LedgerSchemaSql.Create);
        // InitialCreate databases may be opened before the aligned-store migration.
        EnsureColumn(unit, "effects", "payload_digest", "TEXT");
        EnsureColumn(unit, "effects", "external_idempotency_key", "TEXT");
        EnsureColumn(unit, "inbox_receipts", "status", "TEXT");
        EnsureColumn(unit, "inbox_receipts", "expires_at_ms", "INTEGER");
        if (attempts)
            Execute(unit, LedgerSchemaSql.ImportAttempts);
        if (inbox)
            Execute(unit, LedgerSchemaSql.ImportInbox);
    }

    // Restores can leave multiple attempts open across retries. Preserve all
    // recorded settlement and reconciliation outcomes.
    internal static void CloseUnknownAttempts(IWriteUnit unit, string? reason = null, long? now = null)
    {
        using var audit = unit.Command("""
            UPDATE effect_attempts AS a SET outcome = 'outcome_unknown',
                error_message = coalesce($reason, e.failure_reason, 'Dispatch has no recorded outcome.'),
                completed_at_ms = coalesce(a.completed_at_ms, $now, max(a.started_at_ms, e.updated_at_ms))
            FROM effects AS e
            WHERE e.effect_state = 'outcome_unknown' AND a.effect_id = e.effect_id AND a.attempt_number <= e.attempts
                AND a.outcome = 'dispatched'
            """, ("$reason", reason), ("$now", now));
        audit.ExecuteNonQuery();
    }

    private static void Execute(IWriteUnit unit, string sql)
    {
        using var command = unit.Command(sql);
        command.ExecuteNonQuery();
    }

    private static bool HasColumn(IWriteUnit unit, string table, string column)
    {
        using var query = unit.Command("SELECT 1 FROM pragma_table_info($table) WHERE name = $column",
            ("$table", table), ("$column", column));
        return query.ExecuteScalar() is 1L;
    }

    private static void EnsureColumn(IWriteUnit unit, string table, string column, string type)
    {
        if (!HasColumn(unit, table, column))
            Execute(unit, $"ALTER TABLE {table} ADD COLUMN {column} {type}");
    }

    public Task StartAsync(CancellationToken cancellationToken) => InitializeAsync(cancellationToken).AsTask();
    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;
}

internal static class LedgerSql
{
    internal static DbCommand Command(this IWriteUnit unit, string sql, params ReadOnlySpan<(string Name, object? Value)> args)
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
}
