using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Providers;
using Noe.Data.Backup;
using Noe.Host.Config;

namespace Noe.Host.Cli.Diagnostics;

/// <summary>Dependency injection registration for <c>noe doctor</c>, recoverability facts, and backup/restore/drill diagnostics.</summary>
public static class NoeDiagnosticsServiceCollectionExtensions
{
    public static IServiceCollection AddNoeDiagnostics(
        this IServiceCollection services,
        Action<NoeDiagnosticsOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var optionsBuilder = services.AddOptions<NoeDiagnosticsOptions>();
        if (configure is not null)
        {
            optionsBuilder.Configure(configure);
        }

        services.TryAddSingleton(sp => sp.GetRequiredService<IOptions<NoeDiagnosticsOptions>>().Value);
        services.TryAddSingleton(TimeProvider.System);
        services.AddNoeBackupRestore();

        services.TryAddSingleton<IDoctorEnvironmentProbe, DefaultDoctorEnvironmentProbe>();
        services.TryAddSingleton<IBackupDrillHistoryProbe, FileBackupDrillHistoryProbe>();

        services.TryAddEnumerable(ServiceDescriptor.Singleton<INoeDoctorProbe, ConfigSchemaDoctorProbe>());
        services.TryAddEnumerable(ServiceDescriptor.Singleton<INoeDoctorProbe, SqliteIntegrityDoctorProbe>());
        services.TryAddEnumerable(ServiceDescriptor.Singleton<INoeDoctorProbe, CertificatesTlsDoctorProbe>());
        services.TryAddEnumerable(ServiceDescriptor.Singleton<INoeDoctorProbe, NetBirdMeshDoctorProbe>());
        services.TryAddEnumerable(ServiceDescriptor.Singleton<INoeDoctorProbe, Agent37ConfigDoctorProbe>());
        services.TryAddEnumerable(ServiceDescriptor.Singleton<INoeDoctorProbe, GitHubBranchProtectionDoctorProbe>());
        services.TryAddEnumerable(ServiceDescriptor.Singleton<INoeDoctorProbe, OrphanedSandboxesPeersDoctorProbe>());
        services.TryAddEnumerable(ServiceDescriptor.Singleton<INoeDoctorProbe, GoldenImageStalenessDoctorProbe>());
        services.TryAddEnumerable(ServiceDescriptor.Singleton<INoeDoctorProbe, HarnessParityDoctorProbe>());
        services.TryAddEnumerable(ServiceDescriptor.Singleton<INoeDoctorProbe, BackupRecencyDrillDoctorProbe>());
        services.TryAddEnumerable(ServiceDescriptor.Singleton<INoeDoctorProbe, QuarantineStateDoctorProbe>());
        services.TryAddEnumerable(ServiceDescriptor.Singleton<INoeDoctorProbe, VaultPlaintextGuardDoctorProbe>());

        services.TryAddSingleton(sp => new NoeDoctorService(
            sp.GetServices<INoeDoctorProbe>(),
            defaultConfig: sp.GetService<NoeConfig>(),
            defaultPaths: sp.GetService<NoePaths>(),
            environmentProbe: sp.GetRequiredService<IDoctorEnvironmentProbe>(),
            timeProvider: sp.GetRequiredService<TimeProvider>()));

        services.TryAddSingleton(sp => new RecoverabilityFactsService(
            config: sp.GetService<NoeConfig>(),
            paths: sp.GetService<NoePaths>(),
            backupService: sp.GetRequiredService<BackupService>(),
            drillHistoryProbe: sp.GetRequiredService<IBackupDrillHistoryProbe>(),
            factsSource: sp.GetService<IRecoverabilityFactsSource>(),
            harnessParityProbe: sp.GetService<IHarnessParityProbe>(),
            providerRegistry: sp.GetService<IProviderCapabilityRegistry>(),
            options: sp.GetRequiredService<NoeDiagnosticsOptions>(),
            timeProvider: sp.GetRequiredService<TimeProvider>()));

        return services;
    }
}
