// NOE: C08b. SessionResumeStore.ReadAllAsync can migrate or drop its table and hides read failures.
// An import must never repair its input or mistake unreadable rows for a completed migration.
using System.Globalization;
using CodeAlta.Catalog;
using Microsoft.Data.Sqlite;

namespace CodeAlta.Orchestration.NoeBridge;

internal static class NoeResumeExport
{
    internal static async Task<IReadOnlyList<SessionResumeRecord>> ReadAsync(string path, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        try { _ = File.GetAttributes(path); }
        catch (Exception exception) when (exception is FileNotFoundException or DirectoryNotFoundException) { return []; }

        await using var connection = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = path,
            Mode = SqliteOpenMode.ReadOnly,
            Pooling = false,
        }.ToString());
        await connection.OpenAsync(token).ConfigureAwait(false);
        await using var query = connection.CreateCommand();
        query.CommandText = "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'session_resume'";
        if (await query.ExecuteScalarAsync(token).ConfigureAwait(false) is null) return [];

        query.CommandText = """
            SELECT session_id, resume_id, resume_at, provider_key, attempt, from_ref, reason
            FROM session_resume ORDER BY session_id
            """;
        await using var reader = await query.ExecuteReaderAsync(token).ConfigureAwait(false);
        var rows = new List<SessionResumeRecord>();
        while (await reader.ReadAsync(token).ConfigureAwait(false))
        {
            var at = DateTimeOffset.ParseExact(reader.GetString(2), "O", CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind);
            rows.Add(new(reader.GetString(0), reader.GetString(1), at, reader.GetString(3), reader.GetInt32(4),
                reader.GetString(5), reader.GetString(6)));
        }
        return rows;
    }
}
