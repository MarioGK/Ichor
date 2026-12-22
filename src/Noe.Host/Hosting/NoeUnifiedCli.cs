using Noe.Data.Backup;
using Noe.Host.Cli;
using Noe.Host.Cli.Core;
using Noe.Host.Cli.Diagnostics;
using Noe.Host.Cli.Domain;
using Noe.Host.Config;
using XenoAtom.CommandLine;

namespace Noe.Host.Hosting;

/// <summary>
/// The single <c>noe</c> command line: core lifecycle commands (<c>auth</c>, <c>init</c>, <c>join</c>, <c>up</c>, <c>down</c>,
/// <c>status</c>, <c>authority</c>, <c>peer</c>, <c>runner</c>), the domain commands (<c>project</c>, <c>secret</c>, <c>mcp</c>,
/// <c>skill</c>, <c>sandbox</c>, <c>image</c>, <c>events</c>, <c>ledger</c>, <c>workspace</c>, <c>share</c>) and the
/// diagnostics commands (<c>doctor</c>, <c>backup</c>, <c>restore</c>, <c>drill</c>).
/// </summary>
/// <remarks>
/// The CLI container registers no SQLite writer and no web host: only <c>noe up</c> builds a host (through
/// <see cref="NoeServerRunner"/>), so <c>--help</c>, <c>init</c>, <c>doctor</c>, <c>backup</c>, <c>restore</c> and
/// <c>drill</c> never start Kestrel or take a database owner lock.
/// </remarks>
public static class NoeUnifiedCli
{
    public const string AppName = "noe";

    public const string AppDescription = "Noe autonomous coding platform CLI.";

    /// <summary>
    /// Builds the CLI service container. <see cref="NoeServerRunner"/> is registered as <see cref="INoeServerRunner"/>
    /// before <see cref="NoeCoreCliServiceCollectionExtensions.AddNoeCoreCli"/>, whose placeholder runner it replaces.
    /// </summary>
    /// <param name="context">Console, environment and path defaults; the process console and environment when null.</param>
    /// <param name="configure">Last-chance overrides (tests).</param>
    public static ServiceProvider CreateServices(NoeCliContext? context = null, Action<IServiceCollection>? configure = null)
    {
        var services = new ServiceCollection();
        context ??= NoeCliContext.CreateDefault();
        services.AddLogging();
        services.AddSingleton(context);
        services.AddSingleton(context.TimeProvider);
        services.AddSingleton<INoeServerRunner, NoeServerRunner>();
        services.AddNoeCoreCli();
        services.AddNoeDomainCli();
        services.AddNoeDiagnostics();
        configure?.Invoke(services);
        return services.BuildServiceProvider(new ServiceProviderOptions { ValidateScopes = true });
    }

    /// <summary>Composes every command group into one <see cref="CommandApp"/>.</summary>
    public static CommandApp BuildApp(IServiceProvider services, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(services);
        var core = services.GetRequiredService<CoreCliServices>();
        var context = core.Context;

        var app = new CommandApp(AppName, AppDescription, new CommandConfig
        {
            StrictOptionParsing = true,
            EnvironmentVariableResolver = context.GetEnvironmentVariable,
        })
        {
            new CommandUsage(),
            "",
            "Commands:",
        };

        CoreCliCommandGroup.RegisterAll(app, core, cancellationToken);

        var domain = new DomainCliContext(
            services.GetRequiredService<DomainCliBackends>(),
            context.In,
            context.Out,
            context.Error,
            config: services.GetService<NoeConfig>(),
            clock: context.TimeProvider,
            cancellationToken);
        DomainCliCommandGroup.RegisterAll(app, domain);
        TeamsAndWorkboardCommands.AddTo(app, context, cancellationToken: cancellationToken);

        var defaultPaths = new NoePaths(context.ResolveDataDir());
        var backup = services.GetRequiredService<BackupService>();
        app.Add(DiagnosticsCliCommands.BuildDoctorCommand(
            services.GetRequiredService<NoeDoctorService>(), context.Out, context.Error, cancellationToken));
        app.Add(DiagnosticsCliCommands.BuildBackupCommand(backup, context.Out, context.Error, defaultPaths, cancellationToken));
        app.Add(DiagnosticsCliCommands.BuildRestoreCommand(
            services.GetRequiredService<RestoreService>(), context.Out, context.Error, cancellationToken));
        app.Add(DiagnosticsCliCommands.BuildDrillCommand(
            services.GetRequiredService<RestoreDrillRunner>(), backup, context.Out, context.Error, defaultPaths, cancellationToken));

        app.Add("");
        app.Add(new HelpOption());
        app.Add((runCtx, _) =>
        {
            runCtx.Error.WriteLine("Specify a command. Run 'noe --help' for available commands.");
            return ValueTask.FromResult(NoeCliExitCodes.UsageOrValidation);
        });

        return app;
    }

    /// <summary>
    /// Parses first (silently), then runs. Parse errors and <see cref="CommandException"/>s are redacted (secret-valued
    /// options never echo), written as text or, with <c>--json</c>, as a <c>usage.invalid</c> JSON error, and exit 2.
    /// </summary>
    public static async Task<int> RunAsync(string[] args, NoeCliContext? context = null,
        Action<IServiceCollection>? configureServices = null, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(args);
        await using var services = CreateServices(context, configureServices);
        var cli = services.GetRequiredService<NoeCliContext>();
        IReadOnlyList<string> argList = args;
        var json = args.Contains("--json", StringComparer.Ordinal);

        var parse = BuildApp(services, cancellationToken)
            .Parse(argList, new CommandRunConfig { Out = TextWriter.Null, Error = TextWriter.Null });
        if (parse.HasErrors)
        {
            foreach (var message in CliParseErrorRedactor.SanitizeParseErrors(parse.Errors.Select(e => e.Message), argList))
            {
                WriteUsageError(cli, message, json);
            }

            return NoeCliExitCodes.UsageOrValidation;
        }

        try
        {
            // A fresh app: option handlers capture per-run state.
            return await BuildApp(services, cancellationToken)
                .RunAsync(argList, new CommandRunConfig { Out = cli.Out, Error = cli.Error })
                .ConfigureAwait(false);
        }
        catch (CommandException ex)
        {
            WriteUsageError(cli, CliParseErrorRedactor.SanitizeSingleMessage(ex.Message, argList), json);
            return NoeCliExitCodes.UsageOrValidation;
        }
    }

    private static void WriteUsageError(NoeCliContext context, string message, bool json)
    {
        if (json)
        {
            CoreCliOutput.WriteJson(
                context.Error,
                new CoreCliErrorOutput("usage.invalid", message, NoeCliExitCodes.UsageOrValidation),
                CoreCliJsonContext.Default.CoreCliErrorOutput);
        }
        else
        {
            context.Error.WriteLine(message);
        }
    }
}
