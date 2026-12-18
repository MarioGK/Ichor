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
            return ValueTask.FromResult(command.ExecuteNonQuery());
        }, ct);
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
