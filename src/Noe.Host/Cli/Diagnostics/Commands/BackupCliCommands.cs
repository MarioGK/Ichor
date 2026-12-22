using System.Text.Json;
using Noe.Data.Backup;
using Noe.Host.Config;
using Noe.Primitives;
using XenoAtom.CommandLine;
using Command = XenoAtom.CommandLine.Command;

namespace Noe.Host.Cli.Diagnostics;

public static partial class DiagnosticsCliCommands
{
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
}
