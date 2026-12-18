using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Options;
using Noe.Data.Journals;
using Noe.Data.Writers;

namespace Noe.Data.Backup;

/// <summary>
/// Dependency-injection registration helpers for the Noe backup, quarantined restore,
/// and automated restore-drill engine (§21.2, §21.3).
/// </summary>
public static class NoeBackupServiceCollectionExtensions
{
    public static IServiceCollection AddNoeBackupRestore(
        this IServiceCollection services,
        Action<BackupRestoreOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var optionsBuilder = services.AddOptions<BackupRestoreOptions>();
        if (configure is not null)
            optionsBuilder.Configure(configure);

        services.TryAddSingleton(sp => sp.GetRequiredService<IOptions<BackupRestoreOptions>>().Value);
        services.TryAddSingleton(TimeProvider.System);

        services.TryAddSingleton(sp => new BackupService(
            mainWriter: sp.GetService<MainSqliteWriterActor>(),
            streamWriter: sp.GetService<StreamSqliteWriterActor>(),
            journalReferenceStore: sp.GetService<IJournalReferenceStore>(),
            gitBundleExporter: sp.GetService<IBackupGitBundleExporter>(),
            timeProvider: sp.GetService<TimeProvider>()));

        services.TryAddSingleton(sp => new RestoreService(
            backupService: sp.GetRequiredService<BackupService>(),
            quarantineHook: sp.GetService<IRestoreQuarantineHook>(),
            timeProvider: sp.GetService<TimeProvider>()));

        services.TryAddSingleton(sp => new RestoreDrillRunner(
            restoreService: sp.GetRequiredService<RestoreService>(),
            verifierHook: sp.GetService<IDrillVerifierHook>(),
            timeProvider: sp.GetService<TimeProvider>()));

        return services;
    }
}
