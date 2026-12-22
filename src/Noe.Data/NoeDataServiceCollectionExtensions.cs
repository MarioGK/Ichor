using System.Data.Common;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;
using Noe.Data.Writers;

namespace Noe.Data;

/// <summary>Where the two durability tiers and their backups live inside the Noe data directory (Plan §5.1, §5.2).</summary>
public sealed record NoeDataPaths
{
    public const string MainDatabase = "noe.db";
    public const string BackupsDirectory = "backups";

    public NoeDataPaths(string dataDirectory)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(dataDirectory);
        DataDirectory = Path.GetFullPath(dataDirectory);
    }

    public string DataDirectory { get; }

    /// <summary><c>&lt;data&gt;/noe.db</c>: the authoritative tier.</summary>
    public string DatabasePath => Path.Combine(DataDirectory, MainDatabase);

    /// <summary><c>&lt;data&gt;/noe-stream.db</c>: the transient UI stream tier.</summary>
    public string StreamDatabasePath => Path.Combine(DataDirectory, NoeDataWritersServiceCollectionExtensions.StreamDatabase);

    /// <summary><c>&lt;data&gt;/backups</c>: pre-migration backups (<c>noe-v&lt;n&gt;-&lt;timestamp&gt;.db</c>, newest 3 kept).</summary>
    public string BackupDirectory => Path.Combine(DataDirectory, BackupsDirectory);
}

public static class NoeDataServiceCollectionExtensions
{
    /// <summary>
    /// Registers <see cref="NoeDataPaths"/>, <see cref="NoeDbInitializer"/> and a pooled, read-only
    /// <see cref="IDbContextFactory{NoeDbContext}"/> for <c>noe.db</c>.
    /// </summary>
    /// <remarks>
    /// Factory contexts open <c>Mode=ReadOnly</c> connections configured with reader PRAGMAs via a
    /// <see cref="DbConnectionInterceptor"/> and do not track entities (§5.3: reads never block the
    /// single writer). Writes go through the D04 writer actor, which builds a context on its own connection with
    /// <see cref="NoeDbContext.CreateOptions(SqliteConnection)"/>. Call
    /// <see cref="InitializeNoeDatabaseAsync"/> at startup before anything resolves the writers.
    /// </remarks>
    public static IServiceCollection AddNoeData(this IServiceCollection services, string dataDirectory)
    {
        ArgumentNullException.ThrowIfNull(services);
        var paths = new NoeDataPaths(dataDirectory);

        services.TryAddSingleton(paths);
        services.TryAddSingleton(sp => new NoeDbInitializer(
            sp.GetService<SqliteWriterOptions>(),
            sp.GetService<TimeProvider>(),
            sp.GetService<ILogger<NoeDbInitializer>>()));

        string readOnly = new SqliteConnectionStringBuilder
        {
            DataSource = paths.DatabasePath,
            Mode = SqliteOpenMode.ReadOnly,
            DefaultTimeout = 5,
            Pooling = true,
        }.ToString();

        services.AddPooledDbContextFactory<NoeDbContext>((sp, options) =>
        {
            var pragmas = sp.GetService<SqlitePragmaConfigurator>()
                ?? new SqlitePragmaConfigurator(sp.GetService<SqliteWriterOptions>());
            options
                .UseSqlite(readOnly)
                .UseQueryTrackingBehavior(QueryTrackingBehavior.NoTracking)
                .AddInterceptors(new SqliteReaderPragmaInterceptor(pragmas));
        });
        return services;
    }

    /// <summary>
    /// Runs <see cref="NoeDbInitializer.InitializeAsync"/> for <c>noe.db</c> with the registered <see cref="NoeDataPaths"/>.
    /// Initialize <c>noe-stream.db</c> with <see cref="NoeDbInitializer.EnsureStreamDatabaseInitializedAsync"/> and the
    /// D06 schema callback.
    /// </summary>
    public static Task<NoeDbInitializationResult> InitializeNoeDatabaseAsync(this IServiceProvider services, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(services);
        var paths = services.GetRequiredService<NoeDataPaths>();
        return services.GetRequiredService<NoeDbInitializer>().InitializeAsync(paths.DatabasePath, paths.BackupDirectory, ct);
    }

    private sealed class SqliteReaderPragmaInterceptor(SqlitePragmaConfigurator pragmas) : DbConnectionInterceptor
    {
        public override void ConnectionOpened(DbConnection connection, ConnectionEndEventData eventData)
        {
            if (connection is SqliteConnection sqlite)
                pragmas.ConfigureReader(sqlite);
        }

        public override Task ConnectionOpenedAsync(
            DbConnection connection,
            ConnectionEndEventData eventData,
            CancellationToken cancellationToken = default)
        {
            if (connection is SqliteConnection sqlite)
                pragmas.ConfigureReader(sqlite);
            return Task.CompletedTask;
        }
    }
}
