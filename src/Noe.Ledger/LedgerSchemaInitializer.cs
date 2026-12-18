using System.Data.Common;
using Microsoft.Extensions.Hosting;
using Noe.Abstractions.Queues;

namespace Noe.Ledger;

public sealed class LedgerSchemaInitializer(ISqliteWriteExecutor writer) : IHostedService
{
    public async ValueTask InitializeAsync(CancellationToken ct = default)
    {
        await writer.ExecuteAsync((unit, _) =>
        {
            using var command = unit.Command(LedgerSchemaSql.Create);
            command.ExecuteNonQuery();
            // InitialCreate databases may be opened before the aligned-store migration.
            EnsureColumn(unit, "effects", "payload_digest", "TEXT");
            EnsureColumn(unit, "effects", "external_idempotency_key", "TEXT");
            EnsureColumn(unit, "inbox_receipts", "status", "TEXT");
            EnsureColumn(unit, "inbox_receipts", "expires_at_ms", "INTEGER");
            return ValueTask.FromResult(true);
        }, ct);
    }

    private static void EnsureColumn(IWriteUnit unit, string table, string column, string type)
    {
        using var query = unit.Command("SELECT 1 FROM pragma_table_info($table) WHERE name = $column",
            ("$table", table), ("$column", column));
        if (query.ExecuteScalar() is null)
        {
            using var alter = unit.Command($"ALTER TABLE {table} ADD COLUMN {column} {type}");
            alter.ExecuteNonQuery();
        }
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
