using System.Data.Common;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Queues;

namespace Noe.Data.Journals;

/// <summary>
/// Dependency-injection registration helpers for thread journals and content-addressed attachment staging.
/// </summary>
public static class NoeJournalsServiceCollectionExtensions
{
    public static IServiceCollection AddNoeJournals(
        this IServiceCollection services,
        Action<JournalStorageOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var optionsBuilder = services.AddOptions<JournalStorageOptions>();
        if (configure is not null)
            optionsBuilder.Configure(configure);

        services.TryAddSingleton(sp => sp.GetRequiredService<IOptions<JournalStorageOptions>>().Value);
        services.TryAddSingleton<IJournalReferenceStore, InMemoryJournalReferenceStore>();
        services.TryAddSingleton<ThreadJournalStore>();
        services.TryAddSingleton<AttachmentCasStore>();

        return services;
    }

    /// <summary>
    /// Replaces the default <see cref="IJournalReferenceStore"/> with <see cref="SqliteJournalReferenceStore"/>
    /// backed by <see cref="ISqliteWriteExecutor"/>.
    /// </summary>
    public static IServiceCollection AddSqliteJournalReferenceStore(
        this IServiceCollection services,
        Func<IServiceProvider, CancellationToken, ValueTask<DbConnection>>? readConnectionFactory = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        services.Replace(ServiceDescriptor.Singleton<IJournalReferenceStore>(sp =>
        {
            Func<CancellationToken, ValueTask<DbConnection>>? factory = readConnectionFactory is null
                ? null
                : ct => readConnectionFactory(sp, ct);
            return new SqliteJournalReferenceStore(new DeferredWriter(sp), factory);
        }));

        return services;
    }

    // Resolving the writer actor acquires noe.db.lock. Leave that to the first operation
    // so the host can construct singleton services before database initialization.
    private sealed class DeferredWriter(IServiceProvider services) : ISqliteWriteExecutor
    {
        public ValueTask<T> ExecuteAsync<T>(
            Func<IWriteUnit, CancellationToken, ValueTask<T>> operation,
            CancellationToken ct = default) =>
            services.GetRequiredService<ISqliteWriteExecutor>().ExecuteAsync(operation, ct);
    }
}
