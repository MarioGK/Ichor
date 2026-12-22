using Noe.Data.Backup;
using Noe.Host.Cli.Core;
using Noe.Host.Config;
using XenoAtom.CommandLine;

namespace Noe.Host.Cli.Diagnostics;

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

        var app = CreateApp(ct);
        var config = new CommandRunConfig
        {
            Out = _stdout,
            Error = _stderr,
        };

        if (args.Count == 0)
        {
            return await app.RunAsync(["--help"], config).ConfigureAwait(false);
        }

        var parseResult = app.Parse(args, new CommandRunConfig { Out = TextWriter.Null, Error = TextWriter.Null });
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

        if (parseResult.HelpRequested)
        {
            return await app.RunAsync(args, config).ConfigureAwait(false);
        }

        try
        {
            return await app.RunAsync(args, config).ConfigureAwait(false);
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
