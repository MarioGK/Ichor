using System.Runtime.CompilerServices;
using Microsoft.Data.Sqlite;

namespace Noe.Data.Writers;

/// <summary>Callers dispose each lease to return it to Microsoft.Data.Sqlite's read-only pool.</summary>
public sealed class SqliteReadConnectionPool(string databasePath, SqliteWriterOptions? options = null) : IAsyncDisposable
{
    private static readonly object ConfiguredSentinel = new();
    private readonly SqlitePragmaConfigurator _pragmas = new(options);
    // Track configured native sqlite3 handles by object identity so closed/reopened handles
    // always receive full reader PRAGMA configuration without leaking pooled handle references.
    private readonly ConditionalWeakTable<SQLitePCL.sqlite3, object> _configuredHandles = new();
    private readonly string _connectionString = new SqliteConnectionStringBuilder
    {
        DataSource = Path.GetFullPath(databasePath),
        Mode = SqliteOpenMode.ReadOnly,
        DefaultTimeout = 5,
        Pooling = true
    }.ToString();
    private int _disposed;

    public ValueTask<SqliteConnection> OpenAsync(CancellationToken ct = default)
    {
        if (Volatile.Read(ref _disposed) != 0)
            return ValueTask.FromException<SqliteConnection>(new ObjectDisposedException(GetType().FullName));
        if (ct.IsCancellationRequested)
            return ValueTask.FromCanceled<SqliteConnection>(ct);

        var connection = new SqliteConnection(_connectionString);
        try
        {
            connection.Open();
            if (connection.Handle is { IsInvalid: false, IsClosed: false } handle)
            {
                if (_configuredHandles.TryGetValue(handle, out _))
                {
                    SqlitePragmaConfigurator.EnsureReaderQueryOnly(connection, handle);
                }
                else
                {
                    _pragmas.ConfigureReader(connection);
                    _configuredHandles.AddOrUpdate(handle, ConfiguredSentinel);
                }
            }
            else
            {
                _pragmas.ConfigureReader(connection);
            }

            return new ValueTask<SqliteConnection>(connection);
        }
        catch (Exception error)
        {
            connection.Dispose();
            return ValueTask.FromException<SqliteConnection>(error);
        }
    }

    public ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) == 0)
        {
            _configuredHandles.Clear();
            using var connection = new SqliteConnection(_connectionString);
            SqliteConnection.ClearPool(connection);
        }
        return ValueTask.CompletedTask;
    }
}
