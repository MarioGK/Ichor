using System.Data.Common;
using System.Runtime.CompilerServices;
using Microsoft.Data.Sqlite;
using Noe.Abstractions.Queues;

namespace Noe.Ledger;

internal enum LedgerCommandSlot
{
    PlanInsert,
    PlanSelectByKey,
    GetEffectById,
    DispatchUpdate,
    StartAttempt,
    TransitionUpdate,
    SettleAttempt,
    RecordInboxReceipt,
    GetInboxReceipt,
    BeginCallSelect,
    BeginCallInsert,
    CompleteCallUpdate,
    Count
}

/// <summary>
/// Per-connection cache of prepared hot-path <see cref="DbCommand"/> instances for
/// <see cref="SqliteExecutionLedger"/>, keyed by <see cref="ConditionalWeakTable{TKey, TValue}"/>
/// so closed/collected connections never leak.
/// </summary>
internal sealed class SqliteLedgerCommandCache
{
    private static readonly ConditionalWeakTable<DbConnection, SqliteLedgerCommandCache> ByConnection = new();

    private readonly DbCommand?[] _slots = new DbCommand?[(int)LedgerCommandSlot.Count];

    internal static int ExecuteNonQuery(
        IWriteUnit unit,
        LedgerCommandSlot slot,
        string sql,
        params ReadOnlySpan<(string Name, object? Value)> args) =>
        Execute(unit, slot, sql, static command => command.ExecuteNonQuery(), args);

    internal static TResult Execute<TResult>(
        IWriteUnit unit,
        LedgerCommandSlot slot,
        string sql,
        Func<DbCommand, TResult> body,
        params ReadOnlySpan<(string Name, object? Value)> args)
    {
        var (cache, index, command) = Acquire(unit, slot, sql, args);
        bool returnToCache = true;
        try
        {
            return body(command);
        }
        catch
        {
            returnToCache = false;
            throw;
        }
        finally
        {
            if (returnToCache)
                cache.Return(index, command);
            else
                command.Dispose();
        }
    }

    internal static TResult Execute<TState, TResult>(
        IWriteUnit unit,
        LedgerCommandSlot slot,
        string sql,
        TState state,
        Func<DbCommand, TState, TResult> body,
        params ReadOnlySpan<(string Name, object? Value)> args)
    {
        var (cache, index, command) = Acquire(unit, slot, sql, args);
        bool returnToCache = true;
        try
        {
            return body(command, state);
        }
        catch
        {
            returnToCache = false;
            throw;
        }
        finally
        {
            if (returnToCache)
                cache.Return(index, command);
            else
                command.Dispose();
        }
    }

    private static (SqliteLedgerCommandCache Cache, int Index, DbCommand Command) Acquire(
        IWriteUnit unit,
        LedgerCommandSlot slot,
        string sql,
        ReadOnlySpan<(string Name, object? Value)> args)
    {
        var cache = ByConnection.GetValue(unit.Connection, static _ => new SqliteLedgerCommandCache());
        int index = (int)slot;
        var command = Interlocked.Exchange(ref cache._slots[index], null);
        if (command is null)
        {
            command = unit.Connection.CreateCommand();
            try
            {
                command.Transaction = unit.Transaction;
                command.CommandText = sql;
                foreach (var (name, value) in args)
                {
                    var parameter = command.CreateParameter();
                    parameter.ParameterName = name;
                    parameter.Value = value ?? DBNull.Value;
                    command.Parameters.Add(parameter);
                }

                if (command is SqliteCommand)
                    command.Prepare();
            }
            catch
            {
                command.Dispose();
                throw;
            }
        }
        else
        {
            try
            {
                command.Transaction = unit.Transaction;
                var parameters = command.Parameters;
                for (int i = 0; i < args.Length; i++)
                    parameters[i].Value = args[i].Value ?? DBNull.Value;
            }
            catch
            {
                command.Dispose();
                throw;
            }
        }

        return (cache, index, command);
    }

    private void Return(int index, DbCommand command)
    {
        try
        {
            command.Transaction = null;
            var parameters = command.Parameters;
            for (int i = 0; i < parameters.Count; i++)
                parameters[i].Value = DBNull.Value;
        }
        catch
        {
            command.Dispose();
            return;
        }

        if (Interlocked.CompareExchange(ref _slots[index], command, null) is not null)
            command.Dispose();
    }
}
