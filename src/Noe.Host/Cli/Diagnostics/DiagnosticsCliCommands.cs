using System.Globalization;
using System.Text;
using System.Text.Json;
using Noe.Data.Backup;
using Noe.Host.Cli.Core;
using Noe.Host.Config;
using Noe.Primitives;
using XenoAtom.CommandLine;
using Command = XenoAtom.CommandLine.Command;

namespace Noe.Host.Cli.Diagnostics;

/// <summary>Structured JSON output DTOs for <c>backup</c>, <c>restore</c>, and <c>drill</c> CLI commands.</summary>
public sealed record BackupCreateCliOutput(
    string GenerationId,
    string BackupDirectoryPath,
    DateTimeOffset CreatedAtUtc,
    string SourcePeerId,
    string SourceIncarnation,
    bool IncludesStreamDb,
    bool BarrierAcquired,
    int FileCount,
    long TotalSizeBytes,
    string ManifestDigest);

public sealed record BackupListItemCliOutput(
    string GenerationId,
    string BackupDirectoryPath,
    DateTimeOffset CreatedAtUtc,
    string SourcePeerId,
    string SourceIncarnation,
    bool IncludesStreamDb,
    int FileCount,
    long TotalSizeBytes,
    string ManifestDigest);

public sealed record BackupListCliOutput(
    string BackupRoot,
    int Count,
    IReadOnlyList<BackupListItemCliOutput> Backups);

public sealed record BackupVerifyCliOutput(
    string BackupDirectoryPath,
    bool IsValid,
    string? GenerationId,
    int VerifiedFileCount,
    long TotalBytes,
    IReadOnlyList<string> Errors);

public sealed record RestoreCliOutput(
    string BackupGenerationId,
    string TargetDataDir,
    string SourcePeerId,
    string SourceIncarnation,
    string NewIncarnation,
    bool Quarantined,
    string QuarantineNotice,
    string QuarantineFilePath,
    string RebuildableCacheMarkerPath,
    int QuarantinedEffectsCount,
    bool IntegrityCheckPassed,
    string IntegrityCheckResult,
    int RestoredFileCount,
    long RestoredBytes);

public sealed record DrillCheckCliOutput(
    string Name,
    bool Passed,
    string Detail);

public sealed record DrillCliOutput(
    string DrillId,
    string BackupGenerationId,
    bool Passed,
    long DurationMs,
    int VerifiedJournals,
    int VerifiedAttachments,
    int QuarantinedEffectsCount,
    string? MintedIncarnation,
    string? FailureReason,
    DateTimeOffset ExecutedAtUtc,
    IReadOnlyList<DrillCheckCliOutput> Checks);

public sealed record CliErrorOutput(
    string Code,
    string Message);

/// <summary>
/// Builds <c>XenoAtom.CommandLine</c> command definitions for <c>noe doctor</c>, <c>noe backup</c>,
/// <c>noe restore</c>, and <c>noe drill</c> (§21.2, §21.3, §25).
/// </summary>
public static class DiagnosticsCliCommands
{
    public const string QuarantineNoticeText =
        "QUARANTINE MODE ACTIVE: Restored node boots with external effects disabled and authority claims disabled. " +
        "A fresh peer incarnation was minted and quarantine.json was written; verify state and reconcile outcome_unknown effects before clearing quarantine.";

    public static Command BuildDoctorCommand(
        NoeDoctorService doctorService,
        TextWriter stdout,
        TextWriter stderr,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(doctorService);
        ArgumentNullException.ThrowIfNull(stdout);
        ArgumentNullException.ThrowIfNull(stderr);

        bool json = false;
        bool strict = false;
        string? configPath = null;
        string? dataDir = null;

        var command = new Command("doctor", "Run comprehensive local health, security, and recoverability diagnostics.")
        {
            new CommandUsage(),
            new HelpOption(),
        };

        command.Add("json", "Emit machine-readable JSON output.", v => json = v is not null);
        command.Add("config=", "Path to noe.toml configuration file.", v => configPath = v);
        command.Add("data-dir=", "Override NOE_HOME data directory.", v => dataDir = v);
        command.Add("strict", "Treat warnings as non-zero exit code.", v => strict = v is not null);

        command.Add(async (_, _) =>
        {
            try
            {
                var report = await doctorService.RunAsync(
                    new DoctorRunOptions
                    {
                        ConfigPath = configPath,
                        DataDir = dataDir,
                        Strict = strict,
                    },
                    ct).ConfigureAwait(false);

                if (json)
                {
                    var payload = JsonSerializer.Serialize(report, DiagnosticsJsonContext.Default.DoctorReport);
                    stdout.WriteLine(payload);
                }
                else
                {
                    WriteDoctorTextReport(stdout, report, strict);
                }

                return NoeDoctorService.ComputeExitCode(report, strict);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex)
            {
                WriteCliError(stderr, json, "doctor.failed", DoctorSecretRedactor.RedactText(ex.Message));
                return 1;
            }
            finally
            {
                json = false;
                strict = false;
                configPath = null;
                dataDir = null;
            }
        });

        return command;
    }

    public static Command BuildBackupCommand(
        BackupService backupService,
        TextWriter stdout,
        TextWriter stderr,
        NoePaths? defaultPaths = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(backupService);
        ArgumentNullException.ThrowIfNull(stdout);
        ArgumentNullException.ThrowIfNull(stderr);

        var command = new Command("backup", "Create, list, and cryptographically verify consistent Noe backup generations.")
        {
            new CommandUsage(),
            new HelpOption(),
        };

        command.Add(BuildBackupCreateSubcommand(backupService, stdout, stderr, defaultPaths, ct));
        command.Add(BuildBackupListSubcommand(backupService, stdout, stderr, defaultPaths, ct));
        command.Add(BuildBackupVerifySubcommand(backupService, stdout, stderr, ct));
        command.Add((runCtx, _) =>
        {
            runCtx.Error.WriteLine("Specify a 'backup' subcommand. Run 'noe backup --help' for available subcommands.");
            return ValueTask.FromResult(2);
        });

        return command;
    }

    public static Command BuildRestoreCommand(
        RestoreService restoreService,
        TextWriter stdout,
        TextWriter stderr,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(restoreService);
        ArgumentNullException.ThrowIfNull(stdout);
        ArgumentNullException.ThrowIfNull(stderr);

        string? from = null;
        string? target = null;
        bool json = false;

        var command = new Command("restore", "Restore a verified backup generation into an empty target directory in quarantine mode.")
        {
            new CommandUsage(),
            new HelpOption(),
        };

        command.Add("from=", "Path to the verified backup generation directory.", v => from = v);
        command.Add("target|into=", "Path to an empty target data directory (fail-closed if non-empty).", v => target = v);
        command.Add("json", "Emit machine-readable JSON output.", v => json = v is not null);

        command.Add(async (_, _) =>
        {
            try
            {
                if (string.IsNullOrWhiteSpace(from))
                {
                    WriteCliError(stderr, json, "usage.missingFrom", "Option '--from' is required.");
                    return 2;
                }

                if (string.IsNullOrWhiteSpace(target))
                {
                    WriteCliError(stderr, json, "usage.missingTarget", "Option '--target' is required and must point to an empty directory.");
                    return 2;
                }

                var result = await restoreService.RestoreAsync(
                    new RestoreRequest
                    {
                        BackupDir = from,
                        TargetDataDir = target,
                        ForceEmpty = false,
                    },
                    ct).ConfigureAwait(false);

                var dto = new RestoreCliOutput(
                    BackupGenerationId: result.BackupGenerationId,
                    TargetDataDir: result.TargetDataDir,
                    SourcePeerId: result.SourcePeerId.Value,
                    SourceIncarnation: result.SourceIncarnation.Value,
                    NewIncarnation: result.NewIncarnation.Value,
                    Quarantined: true,
                    QuarantineNotice: QuarantineNoticeText,
                    QuarantineFilePath: result.QuarantineFilePath,
                    RebuildableCacheMarkerPath: result.RebuildableCacheMarkerPath,
                    QuarantinedEffectsCount: result.QuarantinedEffectsCount,
                    IntegrityCheckPassed: result.IntegrityCheckPassed,
                    IntegrityCheckResult: result.IntegrityCheckResult,
                    RestoredFileCount: result.RestoredFileCount,
                    RestoredBytes: result.RestoredBytes);

                if (json)
                {
                    stdout.WriteLine(JsonSerializer.Serialize(dto, DiagnosticsJsonContext.Default.RestoreCliOutput));
                }
                else
                {
                    stdout.WriteLine($"Restored backup generation '{dto.BackupGenerationId}' into '{dto.TargetDataDir}'.");
                    stdout.WriteLine($"Fresh incarnation: {dto.NewIncarnation} (previous: {dto.SourceIncarnation})");
                    stdout.WriteLine($"Files restored: {dto.RestoredFileCount} ({dto.RestoredBytes} bytes) · integrity_check: {dto.IntegrityCheckResult}");
                    stdout.WriteLine($"Quarantined effects: {dto.QuarantinedEffectsCount} · marker: {dto.QuarantineFilePath}");
                    stdout.WriteLine(QuarantineNoticeText);
                }

                return 0;
            }
            catch (RestoreTargetNotEmptyException ex)
            {
                WriteCliError(stderr, json, "restore.targetNotEmpty", ex.Message);
                return 1;
            }
            catch (BackupVerificationException ex)
            {
                WriteCliError(stderr, json, "restore.verificationFailed", ex.Message);
                return 1;
            }
            catch (BackupSecurityException ex)
            {
                WriteCliError(stderr, json, "restore.securityViolation", ex.Message);
                return 1;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                WriteCliError(stderr, json, "restore.failed", DoctorSecretRedactor.RedactText(ex.Message));
                return 1;
            }
            finally
            {
                from = null;
                target = null;
                json = false;
            }
        });

        return command;
    }

    public static Command BuildDrillCommand(
        RestoreDrillRunner drillRunner,
        BackupService backupService,
        TextWriter stdout,
        TextWriter stderr,
        NoePaths? defaultPaths = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(drillRunner);
        ArgumentNullException.ThrowIfNull(backupService);
        ArgumentNullException.ThrowIfNull(stdout);
        ArgumentNullException.ThrowIfNull(stderr);

        string? from = null;
        string? dir = null;
        string? dataDir = null;
        bool json = false;

        var command = new Command("drill", "Run an isolated empty-node restore drill with zero external side effects.")
        {
            new CommandUsage(),
            new HelpOption(),
        };

        command.Add("from=", "Explicit backup generation directory to drill.", v => from = v);
        command.Add("dir=", "Backup root directory (selects the newest backup generation).", v => dir = v);
        command.Add("data-dir=", "Optional source data directory for comparison.", v => dataDir = v);
        command.Add("json", "Emit machine-readable JSON output.", v => json = v is not null);

        command.Add(async (_, _) =>
        {
            try
            {
                string backupDir;
                string? recordRootDir = null;

                if (!string.IsNullOrWhiteSpace(from))
                {
                    backupDir = Path.GetFullPath(from);
                    recordRootDir = Path.GetDirectoryName(Path.TrimEndingDirectorySeparator(backupDir));
                }
                else
                {
                    var searchDir = !string.IsNullOrWhiteSpace(dir)
                        ? Path.GetFullPath(dir)
                        : ResolvePaths(dataDir, defaultPaths).Backups;

                    var backups = await backupService.ListBackupsAsync(searchDir, ct).ConfigureAwait(false);
                    if (backups.Count == 0)
                    {
                        WriteCliError(stderr, json, "drill.noBackupsFound", $"No backup generations found under '{searchDir}'.");
                        return 1;
                    }

                    backupDir = backups[0].BackupDirectoryPath;
                    recordRootDir = searchDir;
                }

                var drillTempRoot = Path.Combine(Path.GetTempPath(), $"noe-drill-root-{Guid.CreateVersion7():N}");
                RestoreDrillReport report;
                try
                {
                    report = await drillRunner.RunDrillAsync(
                        new RestoreDrillRequest
                        {
                            BackupDir = backupDir,
                            SourceDataDir = string.IsNullOrWhiteSpace(dataDir) ? null : Path.GetFullPath(dataDir),
                            TempRoot = drillTempRoot,
                        },
                        ct).ConfigureAwait(false);
                }
                finally
                {
                    try
                    {
                        if (Directory.Exists(drillTempRoot))
                        {
                            Directory.Delete(drillTempRoot, recursive: true);
                        }
                    }
                    catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                    {
                    }
                }

                await TryRecordLastDrillAsync(recordRootDir, report, ct).ConfigureAwait(false);

                var dto = new DrillCliOutput(
                    DrillId: report.DrillId,
                    BackupGenerationId: report.BackupGenerationId,
                    Passed: report.Passed,
                    DurationMs: report.DurationMs,
                    VerifiedJournals: report.VerifiedJournals,
                    VerifiedAttachments: report.VerifiedAttachments,
                    QuarantinedEffectsCount: report.QuarantinedEffectsCount,
                    MintedIncarnation: report.MintedIncarnation?.Value,
                    FailureReason: report.FailureReason,
                    ExecutedAtUtc: report.ExecutedAtUtc,
                    Checks: report.Checks.Select(static c => new DrillCheckCliOutput(c.Name, c.Passed, c.Detail)).ToArray());

                if (json)
                {
                    stdout.WriteLine(JsonSerializer.Serialize(dto, DiagnosticsJsonContext.Default.DrillCliOutput));
                }
                else
                {
                    stdout.WriteLine($"Restore drill '{dto.DrillId}' ({dto.BackupGenerationId}): {(dto.Passed ? "PASSED" : "FAILED")} ({dto.DurationMs} ms)");
                    if (!string.IsNullOrWhiteSpace(dto.MintedIncarnation))
                    {
                        stdout.WriteLine($"Minted incarnation: {dto.MintedIncarnation} · quarantined effects: {dto.QuarantinedEffectsCount}");
                    }

                    foreach (var check in dto.Checks)
                    {
                        stdout.WriteLine($"  [{(check.Passed ? "PASS" : "FAIL")}] {check.Name}: {check.Detail}");
                    }
                }

                return report.Passed ? 0 : 1;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                WriteCliError(stderr, json, "drill.failed", DoctorSecretRedactor.RedactText(ex.Message));
                return 1;
            }
            finally
            {
                from = null;
                dir = null;
                dataDir = null;
                json = false;
            }
        });

        return command;
    }

    private static Command BuildBackupCreateSubcommand(
        BackupService backupService,
        TextWriter stdout,
        TextWriter stderr,
        NoePaths? defaultPaths,
        CancellationToken ct)
    {
        string? output = null;
        string? dataDir = null;
        string? peerIdText = null;
        string? incarnationText = null;
        bool includeStream = false;
        bool json = false;

        var command = new Command("create", "Create a consistent backup generation under the destination directory.")
        {
            new CommandUsage(),
            new HelpOption(),
        };

        command.Add("o|output=", "Destination backup root directory (defaults to <NOE_HOME>/backups).", v => output = v);
        command.Add("data-dir=", "Source NOE_HOME data directory.", v => dataDir = v);
        command.Add("peer-id=",
            "Source peer ID recorded as backup provenance when noe.db does not persist it (must match a persisted one).",
            v => peerIdText = v);
        command.Add("incarnation=",
            "Source peer incarnation (16 hex characters) recorded as backup provenance when noe.db does not persist one " +
            "(a node never restored has none).",
            v => incarnationText = v);
        command.Add("include-stream", "Include noe-stream.db in the backup generation.", v => includeStream = v is not null);
        command.Add("json", "Emit machine-readable JSON output.", v => json = v is not null);

        command.Add(async (_, _) =>
        {
            try
            {
                // Provenance is taken from noe.db or from these options, never invented (RDUR-M2): an omitted option stays
                // null so BackupService reads noe.db and fails closed when neither has it.
                PeerId? sourcePeerId = null;
                if (peerIdText is not null)
                {
                    if (!PeerId.TryParse(peerIdText, out var parsedPeer))
                    {
                        WriteCliError(stderr, json, "usage.invalidPeerId", "Option '--peer-id' must be a non-empty peer identifier.");
                        return 2;
                    }

                    sourcePeerId = parsedPeer;
                }

                PeerIncarnationId? sourceIncarnation = null;
                if (incarnationText is not null)
                {
                    if (!PeerIncarnationId.TryParse(incarnationText, out var parsedIncarnation))
                    {
                        WriteCliError(stderr, json, "usage.invalidIncarnation", "Option '--incarnation' must be a 16-hex-character peer incarnation.");
                        return 2;
                    }

                    sourceIncarnation = parsedIncarnation;
                }

                var paths = ResolvePaths(dataDir, defaultPaths);
                var destinationDir = string.IsNullOrWhiteSpace(output) ? paths.Backups : Path.GetFullPath(output);

                var result = await backupService.CreateBackupAsync(
                    new BackupCreateRequest
                    {
                        SourceDataDir = paths.Root,
                        DestinationDir = destinationDir,
                        IncludeStreamDb = includeStream,
                        SourcePeerId = sourcePeerId,
                        SourceIncarnation = sourceIncarnation,
                    },
                    ct).ConfigureAwait(false);

                var dto = new BackupCreateCliOutput(
                    GenerationId: result.Manifest.GenerationId,
                    BackupDirectoryPath: result.BackupDirectoryPath,
                    CreatedAtUtc: result.Manifest.CreatedAtUtc,
                    SourcePeerId: result.Manifest.SourcePeerId.Value,
                    SourceIncarnation: result.Manifest.SourceIncarnation.Value,
                    IncludesStreamDb: result.Manifest.IncludesStreamDb,
                    BarrierAcquired: result.BarrierAcquired,
                    FileCount: result.FileCount,
                    TotalSizeBytes: result.TotalSizeBytes,
                    ManifestDigest: result.Manifest.ManifestDigest.Value);

                if (json)
                {
                    stdout.WriteLine(JsonSerializer.Serialize(dto, DiagnosticsJsonContext.Default.BackupCreateCliOutput));
                }
                else
                {
                    stdout.WriteLine($"Created backup generation '{dto.GenerationId}' at '{dto.BackupDirectoryPath}'.");
                    stdout.WriteLine($"Files: {dto.FileCount} ({dto.TotalSizeBytes} bytes) · streamDb: {dto.IncludesStreamDb} · digest: {dto.ManifestDigest}");
                }

                return 0;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                WriteCliError(stderr, json, "backup.createFailed", DoctorSecretRedactor.RedactText(ex.Message));
                return 1;
            }
            finally
            {
                output = null;
                dataDir = null;
                peerIdText = null;
                incarnationText = null;
                includeStream = false;
                json = false;
            }
        });

        return command;
    }

    private static Command BuildBackupListSubcommand(
        BackupService backupService,
        TextWriter stdout,
        TextWriter stderr,
        NoePaths? defaultPaths,
        CancellationToken ct)
    {
        string? dir = null;
        string? dataDir = null;
        bool json = false;

        var command = new Command("list", "List published backup generations.")
        {
            new CommandUsage(),
            new HelpOption(),
        };

        command.Add("dir=", "Backup root directory to inspect (defaults to <NOE_HOME>/backups).", v => dir = v);
        command.Add("data-dir=", "NOE_HOME data directory used if --dir is omitted.", v => dataDir = v);
        command.Add("json", "Emit machine-readable JSON output.", v => json = v is not null);

        command.Add(async (_, _) =>
        {
            try
            {
                var backupRoot = string.IsNullOrWhiteSpace(dir)
                    ? ResolvePaths(dataDir, defaultPaths).Backups
                    : Path.GetFullPath(dir);

                var summaries = await backupService.ListBackupsAsync(backupRoot, ct).ConfigureAwait(false);
                var items = summaries.Select(static s => new BackupListItemCliOutput(
                    s.GenerationId,
                    s.BackupDirectoryPath,
                    s.CreatedAtUtc,
                    s.SourcePeerId.Value,
                    s.SourceIncarnation.Value,
                    s.IncludesStreamDb,
                    s.FileCount,
                    s.TotalSizeBytes,
                    s.ManifestDigest.Value)).ToArray();

                var dto = new BackupListCliOutput(backupRoot, items.Length, items);
                if (json)
                {
                    stdout.WriteLine(JsonSerializer.Serialize(dto, DiagnosticsJsonContext.Default.BackupListCliOutput));
                }
                else if (items.Length == 0)
                {
                    stdout.WriteLine($"No backups found in '{backupRoot}'.");
                }
                else
                {
                    stdout.WriteLine($"Backups in '{backupRoot}' ({items.Length}):");
                    foreach (var item in items)
                    {
                        stdout.WriteLine($"  {item.GenerationId}  {item.CreatedAtUtc:yyyy-MM-dd HH:mm:ss}Z  files={item.FileCount}  bytes={item.TotalSizeBytes}  stream={item.IncludesStreamDb}");
                    }
                }

                return 0;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                WriteCliError(stderr, json, "backup.listFailed", DoctorSecretRedactor.RedactText(ex.Message));
                return 1;
            }
            finally
            {
                dir = null;
                dataDir = null;
                json = false;
            }
        });

        return command;
    }

    private static Command BuildBackupVerifySubcommand(
        BackupService backupService,
        TextWriter stdout,
        TextWriter stderr,
        CancellationToken ct)
    {
        string? path = null;
        bool json = false;

        var command = new Command("verify", "Cryptographically verify a backup generation's manifest and SHA-256 digests.")
        {
            new CommandUsage(),
            new HelpOption(),
        };

        command.Add("path=", "Path to the backup generation directory.", v => path = v);
        command.Add("json", "Emit machine-readable JSON output.", v => json = v is not null);

        command.Add(async (_, _) =>
        {
            try
            {
                if (string.IsNullOrWhiteSpace(path))
                {
                    WriteCliError(stderr, json, "usage.missingPath", "Option '--path' is required.");
                    return 2;
                }

                var fullPath = Path.GetFullPath(path);
                var result = await backupService.VerifyBackupAsync(fullPath, ct).ConfigureAwait(false);

                var dto = new BackupVerifyCliOutput(
                    BackupDirectoryPath: fullPath,
                    IsValid: result.IsValid,
                    GenerationId: result.Manifest?.GenerationId,
                    VerifiedFileCount: result.VerifiedFileCount,
                    TotalBytes: result.TotalBytes,
                    Errors: result.Errors);

                if (json)
                {
                    stdout.WriteLine(JsonSerializer.Serialize(dto, DiagnosticsJsonContext.Default.BackupVerifyCliOutput));
                }
                else if (dto.IsValid)
                {
                    stdout.WriteLine($"Backup '{dto.GenerationId}' verified: {dto.VerifiedFileCount} file(s), {dto.TotalBytes} bytes, 0 errors.");
                }
                else
                {
                    stdout.WriteLine($"Backup verification FAILED for '{fullPath}':");
                    foreach (var err in dto.Errors)
                    {
                        stdout.WriteLine($"  - {err}");
                    }
                }

                return result.IsValid ? 0 : 1;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                WriteCliError(stderr, json, "backup.verifyFailed", DoctorSecretRedactor.RedactText(ex.Message));
                return 1;
            }
            finally
            {
                path = null;
                json = false;
            }
        });

        return command;
    }

    public static NoePaths ResolvePaths(
        string? dataDir,
        NoePaths? defaultPaths,
        Func<string, string?>? environment = null,
        string? userHome = null)
    {
        if (!string.IsNullOrWhiteSpace(dataDir))
        {
            return new NoePaths(Path.GetFullPath(dataDir));
        }

        if (defaultPaths is not null)
        {
            return defaultPaths;
        }

        var loadResult = new NoeConfigLoader(environment, userHome).Load(configPath: null);
        return NoePaths.FromConfig(loadResult.Config);
    }

    private static void WriteDoctorTextReport(TextWriter stdout, DoctorReport report, bool strict)
    {
        var passCount = report.Checks.Count(static c => c.Status == DoctorCheckStatus.Pass);
        var warnCount = report.Checks.Count(static c => c.Status == DoctorCheckStatus.Warn);
        var failCount = report.Checks.Count(static c => c.Status == DoctorCheckStatus.Fail);
        var skipCount = report.Checks.Count(static c => c.Status == DoctorCheckStatus.Skip);

        stdout.WriteLine($"noe doctor — {report.OverallStatus.ToString().ToUpperInvariant()} ({report.GeneratedAtUtc.ToString("O", CultureInfo.InvariantCulture)}){(strict ? " [strict]" : string.Empty)}");
        stdout.WriteLine($"Summary: {passCount} pass, {warnCount} warn, {failCount} fail, {skipCount} skip");

        foreach (var check in report.Checks)
        {
            stdout.WriteLine($"  [{check.Status.ToString().ToUpperInvariant(),-4}] {check.Id} ({check.Category}) — {check.Summary} ({check.DurationMs} ms)");
            if (!string.IsNullOrWhiteSpace(check.Remediation))
            {
                stdout.WriteLine($"         Remediation: {check.Remediation}");
            }
        }
    }

    internal static void WriteCliError(TextWriter stderr, bool json, string code, string message)
    {
        if (json)
        {
            var err = new CliErrorOutput(code, message);
            stderr.WriteLine(JsonSerializer.Serialize(err, DiagnosticsJsonContext.Default.CliErrorOutput));
        }
        else
        {
            stderr.WriteLine($"Error [{code}]: {message}");
        }
    }

    internal static async ValueTask TryRecordLastDrillAsync(string? backupRootDir, RestoreDrillReport report, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(backupRootDir) || !Directory.Exists(backupRootDir))
        {
            return;
        }

        var targetPath = Path.Combine(backupRootDir, LastDrillRecord.FileName);
        string? tempPath = Path.Combine(backupRootDir, $".{LastDrillRecord.FileName}.{Guid.NewGuid():N}.tmp");
        try
        {
            var record = new LastDrillRecord(
                report.DrillId,
                report.BackupGenerationId,
                report.Passed,
                report.ExecutedAtUtc,
                report.DurationMs,
                report.VerifiedJournals,
                report.VerifiedAttachments,
                report.QuarantinedEffectsCount,
                report.MintedIncarnation?.Value,
                report.FailureReason);

            var bytes = JsonSerializer.SerializeToUtf8Bytes(record, DiagnosticsJsonContext.Default.LastDrillRecord);
            await using (var fs = new FileStream(
                tempPath,
                FileMode.CreateNew,
                FileAccess.Write,
                FileShare.None,
                bufferSize: 4096,
                useAsync: true))
            {
                await fs.WriteAsync(bytes, ct).ConfigureAwait(false);
                await fs.FlushAsync(ct).ConfigureAwait(false);
                fs.Flush(flushToDisk: true);
            }

            File.Move(tempPath, targetPath, overwrite: true);
            tempPath = null;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Recording drill metadata is best-effort and must not fail a passing drill.
        }
        finally
        {
            if (tempPath is not null)
            {
                try
                {
                    if (File.Exists(tempPath))
                    {
                        File.Delete(tempPath);
                    }
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                }
            }
        }
    }
}

/// <summary>
/// Testable CLI runner wiring <c>doctor</c>, <c>backup</c>, <c>restore</c>, and <c>drill</c>
/// through <see cref="CommandApp"/> with explicit <see cref="TextWriter"/> streams.
/// </summary>
public sealed class DiagnosticsCliRunner
{
    private readonly NoeDoctorService _doctorService;
    private readonly BackupService _backupService;
    private readonly RestoreService _restoreService;
    private readonly RestoreDrillRunner _drillRunner;
    private readonly TextWriter _stdout;
    private readonly TextWriter _stderr;
    private readonly NoePaths? _defaultPaths;

    public DiagnosticsCliRunner(
        TextWriter stdout,
        TextWriter stderr,
        NoeDoctorService? doctorService = null,
        BackupService? backupService = null,
        RestoreService? restoreService = null,
        RestoreDrillRunner? drillRunner = null,
        NoePaths? defaultPaths = null)
    {
        _stdout = stdout ?? throw new ArgumentNullException(nameof(stdout));
        _stderr = stderr ?? throw new ArgumentNullException(nameof(stderr));
        _backupService = backupService ?? new BackupService();
        _restoreService = restoreService ?? new RestoreService(_backupService);
        _drillRunner = drillRunner ?? new RestoreDrillRunner(_restoreService);
        _defaultPaths = defaultPaths;
        _doctorService = doctorService ?? new NoeDoctorService(
            BuiltInDoctorProbes.CreateAll(backupService: _backupService),
            defaultPaths: _defaultPaths);
    }

    public CommandApp CreateApp(CancellationToken ct = default)
    {
        var app = new CommandApp(
            "noe",
            "Noe diagnostics, backup, restore, and drill commands.",
            new CommandConfig { StrictOptionParsing = true })
        {
            new CommandUsage(),
            new HelpOption(),
        };

        app.Add(DiagnosticsCliCommands.BuildDoctorCommand(_doctorService, _stdout, _stderr, ct));
        app.Add(DiagnosticsCliCommands.BuildBackupCommand(_backupService, _stdout, _stderr, _defaultPaths, ct));
        app.Add(DiagnosticsCliCommands.BuildRestoreCommand(_restoreService, _stdout, _stderr, ct));
        app.Add(DiagnosticsCliCommands.BuildDrillCommand(_drillRunner, _backupService, _stdout, _stderr, _defaultPaths, ct));
        app.Add((runCtx, _) =>
        {
            runCtx.Error.WriteLine("Specify a command. Run 'noe --help' for available commands.");
            return ValueTask.FromResult(2);
        });

        return app;
    }

    public async Task<int> RunAsync(IReadOnlyList<string> args, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(args);
        var json = HasJsonFlag(args);

        var parseApp = CreateApp(ct);
        var parseResult = parseApp.Parse(args, new CommandRunConfig { Out = TextWriter.Null, Error = TextWriter.Null });
        if (parseResult.HasErrors)
        {
            IReadOnlyList<string> sanitizedErrors = CliParseErrorRedactor.SanitizeParseErrors(
                parseResult.Errors.Select(e => e.Message),
                args);
            foreach (var message in sanitizedErrors)
            {
                DiagnosticsCliCommands.WriteCliError(_stderr, json, "usage.invalid", DoctorSecretRedactor.RedactText(message));
            }

            return 2;
        }

        var config = new CommandRunConfig
        {
            Out = _stdout,
            Error = _stderr,
        };

        if (parseResult.HelpRequested)
        {
            var helpApp = CreateApp(ct);
            return await helpApp.RunAsync(args, config).ConfigureAwait(false);
        }

        if (args.Count == 0)
        {
            var helpApp = CreateApp(ct);
            return await helpApp.RunAsync(["--help"], config).ConfigureAwait(false);
        }

        try
        {
            var runApp = CreateApp(ct);
            return await runApp.RunAsync(args, config).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            DiagnosticsCliCommands.WriteCliError(_stderr, json, "runtime.cancelled", "Command cancelled.");
            return 1;
        }
        catch (CommandException ex)
        {
            var sanitized = CliParseErrorRedactor.SanitizeSingleMessage(ex.Message, args);
            DiagnosticsCliCommands.WriteCliError(_stderr, json, "usage.invalid", DoctorSecretRedactor.RedactText(sanitized));
            return 2;
        }
    }

    private static bool HasJsonFlag(IReadOnlyList<string> args)
    {
        foreach (var arg in args)
        {
            if (string.Equals(arg, "--json", StringComparison.Ordinal))
            {
                return true;
            }
        }

        return false;
    }

    public Task<int> RunAsync(string[] args, CancellationToken ct = default) =>
        RunAsync((IReadOnlyList<string>)args, ct);
}
