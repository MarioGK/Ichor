using System.Text.Json;
using Noe.Host.Config;

namespace Noe.Host.Cli.Diagnostics;

/// <summary>
/// Builds <c>XenoAtom.CommandLine</c> command definitions for <c>noe doctor</c>, <c>noe backup</c>,
/// <c>noe restore</c>, and <c>noe drill</c> (§21.2, §21.3, §25).
/// </summary>
public static partial class DiagnosticsCliCommands
{
    public const string QuarantineNoticeText =
        "QUARANTINE MODE ACTIVE: Restored node boots with external effects disabled and authority claims disabled. " +
        "A fresh peer incarnation was minted and quarantine.json was written; verify state and reconcile outcome_unknown effects before clearing quarantine.";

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
}
