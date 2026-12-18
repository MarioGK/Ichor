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
        return InitCommandBuilder.Build(services, cancellationToken);
    }

    public static Command BuildJoinCommand(CoreCliServices services, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(services);
        return JoinCommandBuilder.Build(services, cancellationToken);
    }

    public static Command BuildUpCommand(CoreCliServices services, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(services);
        return UpDownStatusCommandBuilders.BuildUp(services, cancellationToken);
    }

    public static Command BuildDownCommand(CoreCliServices services, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(services);
        return UpDownStatusCommandBuilders.BuildDown(services, cancellationToken);
    }

    public static Command BuildStatusCommand(CoreCliServices services, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(services);
        return UpDownStatusCommandBuilders.BuildStatus(services, cancellationToken);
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

        root.Add(BuildInitCommand(services, cancellationToken));
        root.Add(BuildJoinCommand(services, cancellationToken));
        root.Add(BuildUpCommand(services, cancellationToken));
        root.Add(BuildDownCommand(services, cancellationToken));
        root.Add(BuildStatusCommand(services, cancellationToken));
        root.Add(BuildAuthorityCommand(services, cancellationToken));
        root.Add(BuildPeerCommand(services, cancellationToken));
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
        var app = BuildApp(cancellationToken);
        var runConfig = new CommandRunConfig
        {
            Out = Services.Context.Out,
            Error = Services.Context.Error,
        };

        return await app.RunAsync(args, runConfig);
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
}
