using System.Text.Json;
using Noe.Data.Backup;
using Noe.Host.Config;
using XenoAtom.CommandLine;
using Command = XenoAtom.CommandLine.Command;

namespace Noe.Host.Cli.Diagnostics;

public static partial class DiagnosticsCliCommands
{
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
