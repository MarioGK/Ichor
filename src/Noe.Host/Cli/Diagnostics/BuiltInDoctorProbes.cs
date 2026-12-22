using Noe.Abstractions.Mesh;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Sandboxes;
using Noe.Data.Backup;
using Noe.Host.Hosting;

namespace Noe.Host.Cli.Diagnostics;

/// <summary>Factory for the 12 built-in <c>noe doctor</c> probes (§19–§22, §25).</summary>
public static class BuiltInDoctorProbes
{
    public static IReadOnlyList<INoeDoctorProbe> CreateAll(
        BackupService? backupService = null,
        IDoctorEnvironmentProbe? environmentProbe = null,
        INoeServerCertificateProvider? certificateProvider = null,
        INetBirdDiagnosticsProbe? netBirdProbe = null,
        IMeshProvider? meshProvider = null,
        IAgent37DiagnosticsProbe? agent37Probe = null,
        IEnumerable<ISandboxProvider>? sandboxProviders = null,
        IGitHubProtectionProbe? gitHubProtectionProbe = null,
        IOrphanInventoryProbe? orphanInventoryProbe = null,
        IGoldenImageProbe? goldenImageProbe = null,
        IHarnessParityProbe? harnessParityProbe = null,
        IProviderCapabilityRegistry? providerCapabilityRegistry = null,
        IBackupDrillHistoryProbe? drillHistoryProbe = null,
        NoeDiagnosticsOptions? options = null)
    {
        var opts = options ?? new NoeDiagnosticsOptions();
        var env = environmentProbe ?? new DefaultDoctorEnvironmentProbe();
        var backups = backupService ?? new BackupService();
        var drillHistory = drillHistoryProbe ?? new FileBackupDrillHistoryProbe();

        return
        [
            new ConfigSchemaDoctorProbe(),
            new SqliteIntegrityDoctorProbe(),
            new CertificatesTlsDoctorProbe(opts, certificateProvider),
            new NetBirdMeshDoctorProbe(env, netBirdProbe, meshProvider),
            new Agent37ConfigDoctorProbe(env, agent37Probe, sandboxProviders),
            new GitHubBranchProtectionDoctorProbe(gitHubProtectionProbe),
            new OrphanedSandboxesPeersDoctorProbe(orphanInventoryProbe),
            new GoldenImageStalenessDoctorProbe(opts, goldenImageProbe),
            new HarnessParityDoctorProbe(harnessParityProbe, providerCapabilityRegistry),
            new BackupRecencyDrillDoctorProbe(backups, drillHistory, opts),
            new QuarantineStateDoctorProbe(),
            new VaultPlaintextGuardDoctorProbe(),
        ];
    }
}
