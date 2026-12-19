using System.Text.Json;
using Microsoft.Data.Sqlite;
using Noe.Host.Cli.Core;
using Noe.Host.Config;

namespace Noe.Host.Cli.Domain;

/// <summary>Resolve paths only when a local command runs. Building the CLI and parsing help perform no I/O.</summary>
internal sealed class NoeLocalCliBackendFactory(NoeCliContext context, string? directory = null)
{
    internal NoeCliContext Context => context;

    internal async ValueTask<DomainCliResult<T>> Run<T>(Func<LocalCliStore, ValueTask<DomainCliResult<T>>> operation)
    {
        try
        {
            var explicitRoot = directory ?? context.DefaultDataDir;
            var loader = context.CreateConfigLoader();
            NoeConfig config;
            if (explicitRoot is not null)
            {
                ArgumentException.ThrowIfNullOrWhiteSpace(explicitRoot);
                var paths = new NoePaths(context.ResolveDataDir(explicitRoot));
                config = File.Exists(paths.ConfigFile)
                    ? loader.Load(paths.ConfigFile).GetValidConfigOrThrow()
                    : loader.Parse(string.Empty).GetValidConfigOrThrow();
                config.Node.DataDir = paths.Root;
            }
            else
            {
                config = loader.Load(context.DefaultConfigPath).GetValidConfigOrThrow();
            }

            return await operation(new LocalCliStore(context, config));
        }
        catch (NoeConfigException)
        {
            return DomainCliResult<T>.Invalid("local.config", "Check noe.toml and the NOE_* configuration overrides.");
        }
        catch (SqliteException)
        {
            return DomainCliResult<T>.Fail("local.database", "Cannot access noe.db. Check the data directory, schema and database lock.");
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException
            or InvalidDataException or ArgumentException or FormatException or NotSupportedException or InvalidOperationException)
        {
            return DomainCliResult<T>.Fail("local.store", "Cannot access local state. Check the data directory, file format and permissions.");
        }
    }
}

internal sealed partial class LocalCliStore(NoeCliContext context, NoeConfig config)
{
    private readonly NoePaths _paths = NoePaths.FromConfig(config);
    private TimeProvider Clock => context.TimeProvider;

    private SqliteConnection Open(SqliteOpenMode mode = SqliteOpenMode.ReadOnly)
    {
        var db = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = _paths.MainDatabase, Mode = mode, Pooling = false,
        }.ToString());
        try
        {
            db.Open();
            return db;
        }
        catch
        {
            db.Dispose();
            throw;
        }
    }

    private static bool HasTable(SqliteConnection db, string table)
    {
        using var cmd = db.CreateCommand();
        cmd.CommandText = "SELECT 1 FROM sqlite_master WHERE type='table' AND name=$name";
        cmd.Parameters.AddWithValue("$name", table);
        return cmd.ExecuteScalar() is not null;
    }

    private ValueTask<DomainCliResult<IReadOnlyList<T>>> Query<T>(
        string table, Func<SqliteConnection, string> sql, Func<SqliteDataReader, T> map,
        CancellationToken ct, string? filter = null, int? limit = null, bool agent37 = false)
    {
        ct.ThrowIfCancellationRequested();
        using var db = File.Exists(_paths.MainDatabase) ? Open() : null;
        if (db is null || !HasTable(db, table))
            return ValueTask.FromResult(agent37
                ? DomainCliResult<IReadOnlyList<T>>.Invalid("agent37.not_configured",
                    "No local inventory is available. Configure Agent 37 and start 'noe up' first.")
                : DomainCliResult<IReadOnlyList<T>>.Ok([]));

        using var cmd = db.CreateCommand();
        cmd.CommandText = sql(db);
        cmd.Parameters.AddWithValue("$filter", string.IsNullOrWhiteSpace(filter) ? DBNull.Value : filter);
        if (limit.HasValue)
            cmd.Parameters.AddWithValue("$limit", limit.Value);
        using var reader = cmd.ExecuteReader();
        var rows = new List<T>();
        while (reader.Read())
        {
            ct.ThrowIfCancellationRequested();
            rows.Add(map(reader));
        }
        return ValueTask.FromResult(DomainCliResult<IReadOnlyList<T>>.Ok(rows));
    }

    private static DateTimeOffset Time(SqliteDataReader r, int i) => DateTimeOffset.FromUnixTimeMilliseconds(r.GetInt64(i));
    private static string? Optional(SqliteDataReader r, int i) => r.IsDBNull(i) ? null : r.GetString(i);
}
