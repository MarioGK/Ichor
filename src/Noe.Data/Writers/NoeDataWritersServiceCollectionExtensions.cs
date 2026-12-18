using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Queues;

namespace Noe.Data.Writers;

public static class NoeDataWritersServiceCollectionExtensions
{
    public const string StreamDatabase = "noe-stream.db";

    /// <summary>The unkeyed read pool serves noe.db. Use the StreamDatabase key for stream reads.</summary>
    public static IServiceCollection AddNoeSqliteWriters(
        this IServiceCollection services, string dataDirectory, SqliteWriterOptions? options = null)
    {
        string root = Path.GetFullPath(dataDirectory);
        options ??= new();
        options.Validate();

        services.TryAddSingleton(options);
        services.TryAddSingleton<SqlitePragmaConfigurator>();
        services.TryAddSingleton<CommitNotifier>();
        services.TryAddSingleton<ICommitNotifier>(sp => sp.GetRequiredService<CommitNotifier>());
        services.TryAddSingleton(sp => new MainSqliteWriterActor(
            Path.Combine(root, "noe.db"), sp.GetRequiredService<ICommitNotifier>(), sp.GetRequiredService<SqliteWriterOptions>()));
        services.TryAddSingleton(sp => new StreamSqliteWriterActor(
            Path.Combine(root, StreamDatabase), sp.GetRequiredService<ICommitNotifier>(), sp.GetRequiredService<SqliteWriterOptions>()));
        services.TryAddSingleton<ISqliteWriteExecutor>(sp => sp.GetRequiredService<MainSqliteWriterActor>());
        services.TryAddSingleton<IStreamWriteExecutor>(sp => sp.GetRequiredService<StreamSqliteWriterActor>());

        services.TryAddSingleton(sp => new SqliteReadConnectionPool(
            sp.GetRequiredService<MainSqliteWriterActor>().DatabasePath, sp.GetRequiredService<SqliteWriterOptions>()));
        services.TryAddKeyedSingleton(StreamDatabase, (sp, _) => new SqliteReadConnectionPool(
            sp.GetRequiredService<StreamSqliteWriterActor>().DatabasePath, sp.GetRequiredService<SqliteWriterOptions>()));
        return services;
    }
}
