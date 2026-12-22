using Noe.Host.Config;
using XenoAtom.CommandLine;

namespace Noe.Host.Cli.Core;

/// <summary>
/// Builds and registers the core Noe CLI commands (<c>init</c>, <c>join</c>, <c>up</c>, <c>down</c>,
/// <c>status</c>, <c>authority</c>, <c>peer</c>) onto a <see cref="Command"/> or <see cref="CommandApp"/>.
/// </summary>
public static class CoreCliCommandGroup
{
    public static Command BuildInitCommand(CoreCliServices services, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(services);
        return InitCommandBuilder.Build(WithConfigEnvironment(services), cancellationToken);
    }

    // Up and status resolve the conventional file before calling the loader. Give NOE_CONFIG
    // precedence over that file while retaining explicit --config and --data-dir precedence.
    private static CoreCliServices WithConfigEnvironment(CoreCliServices services)
    {
        var context = services.Context;
        var path = context.GetEnvironmentVariable(NoeConfigLoader.ConfigEnvironmentVariable);
        if (string.IsNullOrWhiteSpace(path) || context.DefaultConfigPath is not null)
            return services;

        var configured = new NoeCliContext(context.Out, context.Error, context.In, context.DefaultDataDir,
            path, context.Environment, context.TimeProvider, context.UserHome);
        return new CoreCliServices(configured, services.ServerRunner, services.DaemonController,
            services.JoinCoordinator, services.AuthorityService, services.PeerService);
    }

    public static Command BuildAuthCommand(CoreCliServices services, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(services);
        return AuthCommandBuilder.Build(services.Context, cancellationToken);
    }

    public static Command BuildJoinCommand(CoreCliServices services, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(services);
        return JoinCommandBuilder.Build(services, cancellationToken);
    }

    public static Command BuildUpCommand(CoreCliServices services, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(services);
        return UpDownStatusCommandBuilders.BuildUp(WithConfigEnvironment(services), cancellationToken);
    }

    public static Command BuildDownCommand(CoreCliServices services, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(services);
        return UpDownStatusCommandBuilders.BuildDown(services, cancellationToken);
    }

    public static Command BuildStatusCommand(CoreCliServices services, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(services);
        return UpDownStatusCommandBuilders.BuildStatus(WithConfigEnvironment(services), cancellationToken);
    }

    public static Command BuildAuthorityCommand(CoreCliServices services, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(services);
        return AuthorityCommandBuilder.Build(services, cancellationToken);
    }

    public static Command BuildPeerCommand(CoreCliServices services, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(services);
        return PeerCommandBuilder.Build(services, cancellationToken);
    }

    /// <summary>Registers all core CLI subcommands onto <paramref name="root"/>.</summary>
    public static void RegisterAll(Command root, CoreCliServices services, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(root);
        ArgumentNullException.ThrowIfNull(services);

        root.Add(BuildAuthCommand(services, cancellationToken));
        root.Add(BuildInitCommand(services, cancellationToken));
        root.Add(BuildJoinCommand(services, cancellationToken));
        root.Add(BuildUpCommand(services, cancellationToken));
        root.Add(WorkerCommandBuilder.Build(services.Context, cancellationToken));
        root.Add(BuildDownCommand(services, cancellationToken));
        root.Add(BuildStatusCommand(services, cancellationToken));
        root.Add(BuildAuthorityCommand(services, cancellationToken));
        root.Add(BuildPeerCommand(services, cancellationToken));
        root.Add(RunnerCommandBuilder.Build(services.Context, cancellationToken));
    }
}

/// <summary>
/// Constructs a fresh single-invocation <see cref="CommandApp"/> for core CLI execution and direct testing.
/// </summary>
public sealed class CoreCliRunner(CoreCliServices services)
{
    public CoreCliServices Services { get; } = services ?? throw new ArgumentNullException(nameof(services));

    public CommandApp BuildApp(CancellationToken cancellationToken = default)
    {
        var config = new CommandConfig
        {
            StrictOptionParsing = true,
            EnvironmentVariableResolver = Services.Context.GetEnvironmentVariable,
        };

        var app = new CommandApp("noe", "Noe autonomous coding platform CLI.", config)
        {
            new CommandUsage(),
            "",
            "Commands:",
        };

        CoreCliCommandGroup.RegisterAll(app, Services, cancellationToken);
        app.Add("");
        app.Add(new HelpOption());
        app.Add((runCtx, _) =>
        {
            runCtx.Error.WriteLine("Specify a command. Run 'noe --help' for available commands.");
            return ValueTask.FromResult(NoeCliExitCodes.UsageOrValidation);
        });

        return app;
    }

    public async Task<int> RunAsync(IEnumerable<string> args, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(args);
        IReadOnlyList<string> argList = args as IReadOnlyList<string> ?? [.. args];
        bool json = HasJsonFlag(argList);

        var parseApp = BuildApp(cancellationToken);
        var parseResult = parseApp.Parse(argList, new CommandRunConfig { Out = TextWriter.Null, Error = TextWriter.Null });
        if (parseResult.HasErrors)
        {
            IReadOnlyList<string> sanitizedErrors = CliParseErrorRedactor.SanitizeParseErrors(
                parseResult.Errors.Select(e => e.Message),
                argList);
            foreach (string message in sanitizedErrors)
            {
                WriteParseError(message, json);
            }

            return NoeCliExitCodes.UsageOrValidation;
        }

        var runConfig = new CommandRunConfig
        {
            Out = Services.Context.Out,
            Error = Services.Context.Error,
        };

        if (parseResult.HelpRequested)
        {
            var helpApp = BuildApp(cancellationToken);
            return await helpApp.RunAsync(argList, runConfig);
        }

        try
        {
            var app = BuildApp(cancellationToken);
            return await app.RunAsync(argList, runConfig);
        }
        catch (CommandException ex)
        {
            WriteParseError(CliParseErrorRedactor.SanitizeSingleMessage(ex.Message, argList), json);
            return NoeCliExitCodes.UsageOrValidation;
        }
    }

    public ParseResult Parse(IEnumerable<string> args)
    {
        ArgumentNullException.ThrowIfNull(args);
        var app = BuildApp();
        var runConfig = new CommandRunConfig
        {
            Out = Services.Context.Out,
            Error = Services.Context.Error,
        };

        return app.Parse(args, runConfig);
    }

    private void WriteParseError(string message, bool json)
    {
        if (json)
        {
            CoreCliOutput.WriteJson(
                Services.Context.Error,
                new CoreCliErrorOutput("usage.invalid", message, NoeCliExitCodes.UsageOrValidation),
                CoreCliJsonContext.Default.CoreCliErrorOutput);
        }
        else
        {
            Services.Context.Error.WriteLine(message);
        }
    }

    private static bool HasJsonFlag(IReadOnlyList<string> args)
    {
        for (int i = 0; i < args.Count; i++)
        {
            if (string.Equals(args[i], "--json", StringComparison.Ordinal))
            {
                return true;
            }
        }

        return false;
    }
}
