using System.Text.Json;
using Noe.Contracts.Mesh;
using Noe.Contracts.Providers;
using Noe.Host.Config;

namespace Noe.Host.Cli.Diagnostics;

/// <summary>Read-only environment probe for checking local CLI binaries and environment variables without network calls.</summary>
public interface IDoctorEnvironmentProbe
{
    ValueTask<bool> IsExecutableAvailableAsync(string executableName, CancellationToken ct = default);

    string? GetEnvironmentVariable(string name);
}

/// <summary>Default local PATH/environment probe (never performs network requests).</summary>
public sealed class DefaultDoctorEnvironmentProbe : IDoctorEnvironmentProbe
{
    public ValueTask<bool> IsExecutableAvailableAsync(string executableName, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (string.IsNullOrWhiteSpace(executableName))
        {
            return ValueTask.FromResult(false);
        }

        if (Path.IsPathRooted(executableName))
        {
            return ValueTask.FromResult(File.Exists(executableName));
        }

        var pathEnv = Environment.GetEnvironmentVariable("PATH");
        if (string.IsNullOrWhiteSpace(pathEnv))
        {
            return ValueTask.FromResult(false);
        }

        var extensions = OperatingSystem.IsWindows()
            ? new[] { ".exe", ".cmd", ".bat", string.Empty }
            : new[] { string.Empty };

        foreach (var dir in pathEnv.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            foreach (var ext in extensions)
            {
                var candidate = Path.Combine(dir, executableName + ext);
                if (File.Exists(candidate))
                {
                    return ValueTask.FromResult(true);
                }
            }
        }

        return ValueTask.FromResult(false);
    }

    public string? GetEnvironmentVariable(string name) =>
        string.IsNullOrWhiteSpace(name) ? null : Environment.GetEnvironmentVariable(name);
}

/// <summary>Branch protection snapshot for a single repository branch (§19).</summary>
public sealed record GitHubBranchProtectionSnapshot(
    string Repository,
    string Branch,
    bool IsProtected,
    bool RequiresStrictUpToDate,
    bool UsesMergeQueue,
    bool NoeAppInBypassList,
    IReadOnlyList<string>? BypassActors = null);

/// <summary>Optional injected probe returning GitHub branch protection posture without direct network calls in unit tests.</summary>
public interface IGitHubProtectionProbe
{
    ValueTask<IReadOnlyList<GitHubBranchProtectionSnapshot>> GetBranchProtectionsAsync(CancellationToken ct = default);
}

/// <summary>Read-only inventory of orphaned cloud sandboxes and mesh peers.</summary>
public sealed record OrphanInventorySnapshot(
    IReadOnlyList<string> OrphanedSandboxIds,
    IReadOnlyList<string> OrphanedMeshPeerIds);

/// <summary>Optional injected probe reporting orphaned sandboxes and mesh peers (never auto-deletes).</summary>
public interface IOrphanInventoryProbe
{
    ValueTask<OrphanInventorySnapshot> ScanOrphansAsync(CancellationToken ct = default);
}

/// <summary>Golden image snapshot metadata for staleness and digest pinning checks.</summary>
public sealed record GoldenImageSnapshotStatus(
    string Name,
    DateTimeOffset BuiltAtUtc,
    string? PinnedDigest,
    bool CredentialFreeVerified = false);

/// <summary>Optional injected probe supplying golden image snapshot status.</summary>
public interface IGoldenImageProbe
{
    ValueTask<IReadOnlyList<GoldenImageSnapshotStatus>> GetSnapshotsAsync(CancellationToken ct = default);
}

/// <summary>Single entry in the 7-harness parity matrix check.</summary>
public sealed record HarnessParityProbeEntry(
    HarnessParity Parity,
    bool Passing,
    string? Version = null,
    string? Detail = null);

/// <summary>Optional injected probe reporting live harness parity status across all 7 entries.</summary>
public interface IHarnessParityProbe
{
    ValueTask<IReadOnlyList<HarnessParityProbeEntry>> GetParityStatusAsync(CancellationToken ct = default);
}

/// <summary>Summary of the most recent isolated restore drill.</summary>
public sealed record BackupDrillHistorySnapshot(
    DateTimeOffset? LastDrillAtUtc,
    bool? LastDrillPassed,
    string? LastDrillGenerationId = null,
    string? FailureReason = null);

/// <summary>Optional injected probe returning the last recorded restore drill outcome.</summary>
public interface IBackupDrillHistoryProbe
{
    ValueTask<BackupDrillHistorySnapshot?> GetLastDrillAsync(string backupRootDir, CancellationToken ct = default);
}

/// <summary>Default local-file drill history probe reading <c>last-drill.json</c> from the backup root directory.</summary>
public sealed class FileBackupDrillHistoryProbe : IBackupDrillHistoryProbe
{
    public async ValueTask<BackupDrillHistorySnapshot?> GetLastDrillAsync(string backupRootDir, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(backupRootDir))
        {
            return null;
        }

        var path = Path.Combine(backupRootDir, LastDrillRecord.FileName);
        if (!File.Exists(path))
        {
            return null;
        }

        try
        {
            var bytes = await File.ReadAllBytesAsync(path, ct).ConfigureAwait(false);
            var record = JsonSerializer.Deserialize(bytes, DiagnosticsJsonContext.Default.LastDrillRecord);
            if (record is null)
            {
                return null;
            }

            return new BackupDrillHistorySnapshot(
                record.ExecutedAtUtc,
                record.Passed,
                record.BackupGenerationId,
                record.FailureReason);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
        {
            return null;
        }
    }
}

/// <summary>Optional injected snapshot describing Agent 37 credential and provider mode posture.</summary>
public sealed record Agent37DiagnosticsSnapshot(
    bool HasAgent37Credentials,
    bool UsesStaticHostProviderOnly,
    int DefaultDiskGb = 40,
    decimal DiskUsdPerGbMonth = 0.08m,
    decimal SnapshotUsdPerGbMonth = 0.08m);

/// <summary>Optional injected probe for Agent 37 diagnostics.</summary>
public interface IAgent37DiagnosticsProbe
{
    ValueTask<Agent37DiagnosticsSnapshot> ProbeAsync(NoeConfig config, CancellationToken ct = default);
}

/// <summary>Snapshot of NetBird mesh capability and binary posture.</summary>
public sealed record NetBirdDiagnosticsSnapshot(
    MeshDeploymentMode Mode,
    MeshCapabilities Capabilities,
    bool HasPrivateCapability,
    bool Connected,
    bool BinaryAvailable,
    string? DiagnosticMessage = null);

/// <summary>Optional injected probe for NetBird mesh diagnostics without calling external network APIs.</summary>
public interface INetBirdDiagnosticsProbe
{
    ValueTask<NetBirdDiagnosticsSnapshot?> ProbeAsync(NoeMeshConfig meshConfig, CancellationToken ct = default);
}
