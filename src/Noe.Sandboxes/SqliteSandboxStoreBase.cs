using System.Data.Common;
using System.Globalization;
using Microsoft.Data.Sqlite;
using Noe.Abstractions.Queues;
using Noe.Contracts.Sandboxes;
using Noe.Data.Writers;
using Noe.Primitives;

namespace Noe.Sandboxes;

/// <summary>
/// Shared SQLite persistence helper for sandbox stores supporting both <see cref="ISqliteWriteExecutor"/>
/// group-commit integration and standalone WAL file paths, with a read-only connection pool path for pure
/// <c>SELECT</c> queries so readers never serialize behind <c>BEGIN IMMEDIATE</c> write locks.
/// </summary>
internal sealed class SqliteSandboxStoreBase : IAsyncDisposable, IDisposable
{
    private readonly ISqliteWriteExecutor? _writeExecutor;
    private readonly SqliteConnection? _ownedConnection;
    private readonly SqliteReadConnectionPool? _readPool;
    private readonly SemaphoreSlim _standaloneGate = new(1, 1);
    private readonly string _schemaSql;
    private bool _schemaInitialized;
    private int _disposed;

    public SqliteSandboxStoreBase(ISqliteWriteExecutor writeExecutor, string schemaSql)
    {
        _writeExecutor = writeExecutor ?? throw new ArgumentNullException(nameof(writeExecutor));
        ArgumentException.ThrowIfNullOrWhiteSpace(schemaSql);
        _schemaSql = schemaSql;

        if (writeExecutor is SqliteWriterActor actor && !string.IsNullOrWhiteSpace(actor.DatabasePath))
        {
            _readPool = new SqliteReadConnectionPool(actor.DatabasePath);
        }
    }

    public SqliteSandboxStoreBase(string databasePath, string schemaSql)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(databasePath);
        ArgumentException.ThrowIfNullOrWhiteSpace(schemaSql);
        _schemaSql = schemaSql;

        string fullPath = Path.GetFullPath(databasePath);
        string? directory = Path.GetDirectoryName(fullPath);
        if (!string.IsNullOrEmpty(directory))
            Directory.CreateDirectory(directory);

        var connection = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = fullPath,
            Pooling = false,
            DefaultTimeout = 5
        }.ToString());

        try
        {
            connection.Open();
            using var pragma = connection.CreateCommand();
            pragma.CommandText = "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;";
            pragma.ExecuteNonQuery();
        }
        catch
        {
            connection.Dispose();
            throw;
        }

        _ownedConnection = connection;
        _readPool = new SqliteReadConnectionPool(fullPath);
    }

    public bool IsDisposed => Volatile.Read(ref _disposed) != 0;

    public void ThrowIfDisposed(object owner) => ObjectDisposedException.ThrowIf(IsDisposed, owner);

    public ValueTask EnsureSchemaInitializedAsync(CancellationToken ct = default)
    {
        ObjectDisposedException.ThrowIf(IsDisposed, this);
        if (Volatile.Read(ref _schemaInitialized))
            return ValueTask.CompletedTask;

        return ExecuteInTransactionAsync(static (_, _, _) => ValueTask.FromResult(true), ct).AsValueTaskVoid();
    }

    public async ValueTask<T> ExecuteInTransactionAsync<T>(
        Func<DbConnection, DbTransaction, CancellationToken, ValueTask<T>> operation,
        CancellationToken ct)
    {
        ObjectDisposedException.ThrowIf(IsDisposed, this);

        bool schemaRan = false;

        if (_writeExecutor is not null)
        {
            T result = await _writeExecutor.ExecuteAsync(
                async (unit, token) =>
                {
                    if (!Volatile.Read(ref _schemaInitialized))
                    {
                        await ExecuteSchemaDdl_NoLockAsync(unit.Connection, unit.Transaction, token).ConfigureAwait(false);
                        schemaRan = true;
                    }

                    return await operation(unit.Connection, unit.Transaction, token).ConfigureAwait(false);
                },
                ct).ConfigureAwait(false);

            // Mark schema initialized ONLY after the enclosing write transaction commits successfully.
            if (schemaRan)
                Volatile.Write(ref _schemaInitialized, true);

            return result;
        }

        await _standaloneGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            ObjectDisposedException.ThrowIf(IsDisposed, this);

            // Use BEGIN IMMEDIATE (deferred: false) so concurrent store instances serialize cleanly
            // via busy_timeout without read-to-write upgrade deadlocks.
            await using var tx = _ownedConnection!.BeginTransaction(deferred: false);
            if (!Volatile.Read(ref _schemaInitialized))
            {
                await ExecuteSchemaDdl_NoLockAsync(_ownedConnection, tx, ct).ConfigureAwait(false);
                schemaRan = true;
            }

            T result = await operation(_ownedConnection, tx, ct).ConfigureAwait(false);
            await tx.CommitAsync(ct).ConfigureAwait(false);

            // Mark schema initialized ONLY after CommitAsync succeeds.
            if (schemaRan)
                Volatile.Write(ref _schemaInitialized, true);

            return result;
        }
        finally
        {
            _standaloneGate.Release();
        }
    }

    public async ValueTask<T> ExecuteReadOnlyAsync<T>(
        Func<DbConnection, DbTransaction?, CancellationToken, ValueTask<T>> operation,
        CancellationToken ct)
    {
        ObjectDisposedException.ThrowIf(IsDisposed, this);

        if (_readPool is null)
        {
            return await ExecuteInTransactionAsync(
                (conn, tx, token) => operation(conn, tx, token),
                ct).ConfigureAwait(false);
        }

        if (!Volatile.Read(ref _schemaInitialized))
        {
            await EnsureSchemaInitializedAsync(ct).ConfigureAwait(false);
        }

        await using SqliteConnection conn = await _readPool.OpenAsync(ct).ConfigureAwait(false);
        return await operation(conn, null, ct).ConfigureAwait(false);
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
            return;

        if (_readPool is not null)
        {
            ValueTask disposePool = _readPool.DisposeAsync();
            if (disposePool.IsCompleted)
                disposePool.GetAwaiter().GetResult();
            else
                disposePool.AsTask().GetAwaiter().GetResult();
        }

        _ownedConnection?.Dispose();
        _standaloneGate.Dispose();
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
            return;

        if (_readPool is not null)
            await _readPool.DisposeAsync().ConfigureAwait(false);

        if (_ownedConnection is not null)
            await _ownedConnection.DisposeAsync().ConfigureAwait(false);

        _standaloneGate.Dispose();
    }

    private async ValueTask ExecuteSchemaDdl_NoLockAsync(DbConnection conn, DbTransaction tx, CancellationToken ct)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = _schemaSql;
        await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }

    public static void AddParam(DbCommand cmd, string name, object? value)
    {
        var param = cmd.CreateParameter();
        param.ParameterName = name;
        param.Value = value ?? DBNull.Value;
        cmd.Parameters.Add(param);
    }

    public static string FormatDecimal(decimal value) => value.ToString("G", CultureInfo.InvariantCulture);

    public static decimal ParseDecimal(string text) => decimal.Parse(text, NumberStyles.Number, CultureInfo.InvariantCulture);

    public static decimal ReadDecimal(DbDataReader reader, int ordinal)
    {
        object raw = reader.GetValue(ordinal);
        return raw switch
        {
            decimal d => d,
            string s => decimal.Parse(s, NumberStyles.Number, CultureInfo.InvariantCulture),
            long l => l,
            int i => i,
            double dbl => Convert.ToDecimal(dbl, CultureInfo.InvariantCulture),
            _ => Convert.ToDecimal(raw, CultureInfo.InvariantCulture)
        };
    }

    public static string FormatRuntimeType(SandboxPoolType runtimeType) =>
        runtimeType switch
        {
            SandboxPoolType.Vm => "vm",
            SandboxPoolType.Performance => "performance",
            _ => "default"
        };

    public static SandboxPoolType ParseRuntimeType(string? value) =>
        value?.Trim().ToLowerInvariant() switch
        {
            "vm" => SandboxPoolType.Vm,
            "performance" => SandboxPoolType.Performance,
            _ => SandboxPoolType.Default
        };
}

internal static class ValueTaskExtensions
{
    public static async ValueTask AsValueTaskVoid<T>(this ValueTask<T> task) =>
        await task.ConfigureAwait(false);
}
