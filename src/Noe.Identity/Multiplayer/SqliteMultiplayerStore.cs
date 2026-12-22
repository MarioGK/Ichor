using System.Data.Common;
using Microsoft.Data.Sqlite;
using Noe.Abstractions.Queues;
using Noe.Data.Writers;

namespace Noe.Identity.Multiplayer;

/// <summary>
/// SQLite implementation of <see cref="IMultiplayerStore"/> backed by <see cref="ISqliteWriteExecutor"/> (D04).
/// Enforces atomic first-responder <c>Needs you</c> claims via <c>UNIQUE(request_id)</c> on
/// <c>needs_you_claims</c> inside the serialized <c>BEGIN IMMEDIATE</c> write transaction.
/// </summary>
public sealed partial class SqliteMultiplayerStore : IMultiplayerStore
{
    private const int SqliteConstraintErrorCode = 19;

    private readonly ISqliteWriteExecutor _writeExecutor;
    private readonly string? _readConnectionString;

    public SqliteMultiplayerStore(ISqliteWriteExecutor writeExecutor, string? databasePath = null)
    {
        _writeExecutor = writeExecutor ?? throw new ArgumentNullException(nameof(writeExecutor));

        string? resolvedPath = databasePath ?? (writeExecutor as SqliteWriterActor)?.DatabasePath;
        if (!string.IsNullOrWhiteSpace(resolvedPath))
        {
            _readConnectionString = new SqliteConnectionStringBuilder
            {
                DataSource = Path.GetFullPath(resolvedPath),
                Mode = SqliteOpenMode.ReadOnly,
                Pooling = true,
                DefaultTimeout = 5
            }.ToString();
        }
    }

    public ValueTask InitializeAsync(CancellationToken ct = default) =>
        MultiplayerSchemaInitializer.InitializeAsync(_writeExecutor, ct);

    private async ValueTask<T> ReadAsync<T>(
        Func<DbConnection, DbTransaction?, CancellationToken, ValueTask<T>> query,
        CancellationToken ct)
    {
        if (_readConnectionString is not null)
        {
            await using var conn = new SqliteConnection(_readConnectionString);
            await conn.OpenAsync(ct).ConfigureAwait(false);
            return await query(conn, null, ct).ConfigureAwait(false);
        }

        return await _writeExecutor.ExecuteAsync(
            (unit, token) => query(unit.Connection, unit.Transaction, token),
            ct).ConfigureAwait(false);
    }

    private static DbCommand CreateCommand(IWriteUnit unit, string sql) =>
        CreateCommand(unit.Connection, unit.Transaction, sql);

    private static DbCommand CreateCommand(DbConnection conn, DbTransaction? tx, string sql)
    {
        DbCommand cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = sql;
        return cmd;
    }

    private static void AddParam(DbCommand cmd, string name, object? value)
    {
        DbParameter param = cmd.CreateParameter();
        param.ParameterName = name;
        param.Value = value ?? DBNull.Value;
        cmd.Parameters.Add(param);
    }
}
