using System.Globalization;
using System.Text.Json;
using XenoAtom.CommandLine;
using Command = XenoAtom.CommandLine.Command;

namespace Noe.Host.Cli.Diagnostics;

public static partial class DiagnosticsCliCommands
{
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
}
