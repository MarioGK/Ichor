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
            var writeExecutor = sp.GetRequiredService<ISqliteWriteExecutor>();
            Func<CancellationToken, ValueTask<DbConnection>>? factory = readConnectionFactory is null
                ? null
                : ct => readConnectionFactory(sp, ct);
            return new SqliteJournalReferenceStore(writeExecutor, factory);
        }));

        return services;
    }
}
