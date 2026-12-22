using Microsoft.Data.Sqlite;

namespace Noe.Data.Writers;

/// <summary>
/// Callers dispose each lease to return it to Microsoft.Data.Sqlite's read-only pool.
/// Reader PRAGMAs are configured once per physical pooled <see cref="SQLitePCL.sqlite3"/> handle
/// via <see cref="SqlitePragmaConfigurator"/>'s handle cache.
/// </summary>
public sealed class SqliteReadConnectionPool(string databasePath, SqliteWriterOptions? options = null) : IAsyncDisposable
{
    private readonly SqlitePragmaConfigurator _pragmas = new(options);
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
                _pragmas.ConfigureReader(connection, handle);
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
            using var connection = new SqliteConnection(_connectionString);
            SqliteConnection.ClearPool(connection);
        }
        return ValueTask.CompletedTask;
    }
}
