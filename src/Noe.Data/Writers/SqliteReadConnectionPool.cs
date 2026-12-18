using Microsoft.Data.Sqlite;

namespace Noe.Data.Writers;

/// <summary>Callers dispose each lease to return it to Microsoft.Data.Sqlite's read-only pool.</summary>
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

    public async ValueTask<SqliteConnection> OpenAsync(CancellationToken ct = default)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        var connection = new SqliteConnection(_connectionString);
        try
        {
            await connection.OpenAsync(ct).ConfigureAwait(false);
            _pragmas.ConfigureReader(connection);
            return connection;
        }
        catch
        {
            connection.Dispose();
            throw;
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
