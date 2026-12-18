using System.Data.Common;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Queues;
using Noe.Data.Writers;

namespace Noe.Queues.Stream;

/// <summary>
/// DI registration helpers for the <c>noe-stream.db</c> event stream and <c>ui_outbox</c> projector.
/// </summary>
public static class NoeEventStreamServiceCollectionExtensions
{
    /// <summary>
    /// Registers <see cref="SqliteEventStream"/> (as both itself and <see cref="IEventStream"/>)
    /// and <see cref="UiOutboxProjector"/> using the keyed <c>noe-stream.db</c> read pool and unkeyed
    /// <c>noe.db</c> read pool registered by <c>AddNoeSqliteWriters</c>.
    /// </summary>
    public static IServiceCollection AddNoeEventStream(
        this IServiceCollection services,
        StreamEngineOptions? options = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        StreamEngineOptions resolvedOptions = options ?? new StreamEngineOptions();
        resolvedOptions.Validate();

        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton(resolvedOptions);
        services.TryAddSingleton<SqliteEventStream>(sp =>
        {
            SqliteReadConnectionPool streamPool = sp.GetRequiredKeyedService<SqliteReadConnectionPool>(
                NoeDataWritersServiceCollectionExtensions.StreamDatabase);
            return new SqliteEventStream(
                sp.GetRequiredService<IStreamWriteExecutor>(),
                sp.GetRequiredService<ICommitNotifier>(),
                CreateReadConnectionFactory(streamPool),
                sp.GetRequiredService<StreamEngineOptions>(),
                sp.GetRequiredService<TimeProvider>());
        });
        services.TryAddSingleton<IEventStream>(sp => sp.GetRequiredService<SqliteEventStream>());
        services.TryAddSingleton<UiOutboxProjector>(sp =>
        {
            SqliteReadConnectionPool mainPool = sp.GetRequiredService<SqliteReadConnectionPool>();
            return new UiOutboxProjector(
                sp.GetRequiredService<ISqliteWriteExecutor>(),
                CreateReadConnectionFactory(mainPool),
                sp.GetRequiredService<SqliteEventStream>(),
                sp.GetRequiredService<TimeProvider>());
        });

        return services;
    }

    private static Func<CancellationToken, ValueTask<DbConnection>> CreateReadConnectionFactory(
        SqliteReadConnectionPool pool) =>
        async ct => await pool.OpenAsync(ct).ConfigureAwait(false);
}
