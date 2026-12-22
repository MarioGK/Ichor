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
    public static CommandApp BuildApp(IServiceProvider services, CancellationToken cancellationToken = default) =>
        BuildApp(services, cancellationToken, output: null);

    private static CommandApp BuildApp(IServiceProvider services, CancellationToken cancellationToken, ICommandOutput? output)
    {
        ArgumentNullException.ThrowIfNull(services);
        var core = services.GetRequiredService<CoreCliServices>();
        var context = core.Context;

        var config = output is null
            ? new CommandConfig
            {
                StrictOptionParsing = true,
                EnvironmentVariableResolver = context.GetEnvironmentVariable,
            }
            : new CommandConfig
            {
                StrictOptionParsing = true,
                EnvironmentVariableResolver = context.GetEnvironmentVariable,
                OutputFactory = _ => output,
            };

        var app = new CommandApp(AppName, AppDescription, config)
        {
            new CommandUsage(),
            "",
            "Commands:",
        };

        CoreCliCommandGroup.RegisterAll(app, core, cancellationToken);

        // Domain backends and diagnostics services resolve lazily on command execution so help,
        // `noe up`, and core lifecycle commands never instantiate unused backends or doctor probes.
        var lazyBackends = new DomainCliBackends(
            new LazyProjectCliBackend(services, context),
            new LazySecretCliBackend(services, context),
            new LazyMcpCliBackend(services, context),
            new LazySkillCliBackend(services, context),
            new LazySandboxCliBackend(services, context),
            new LazyImageCliBackend(services, context),
            new LazyEventsCliBackend(services, context),
            new LazyLedgerCliBackend(services, context),
            new LazyWorkspaceCliBackend(services, context),
            new LazyShareCliBackend(services, context));
        var domain = new DomainCliContext(
            lazyBackends,
            context.In,
            context.Out,
            context.Error,
            config: services.GetService<NoeConfig>(),
            clock: context.TimeProvider,
            cancellationToken);
        DomainCliCommandGroup.RegisterAll(app, domain);
        TeamsAndWorkboardCommands.AddTo(app, context, cancellationToken: cancellationToken);

        app.Add(BuildLazyDoctorCommand(services, context, cancellationToken));
        app.Add(BuildLazyBackupCommand(services, context, cancellationToken));
        app.Add(BuildLazyRestoreCommand(services, context, cancellationToken));
        app.Add(BuildLazyDrillCommand(services, context, cancellationToken));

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
    /// Runs the command in a single parse-and-dispatch pass. Parse errors and <see cref="CommandException"/>s are
    /// redacted (secret-valued options never echo), written as text or, with <c>--json</c>, as a <c>usage.invalid</c>
    /// JSON error, and exit 2.
    /// </summary>
    public static async Task<int> RunAsync(string[] args, NoeCliContext? context = null,
        Action<IServiceCollection>? configureServices = null, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(args);
        await using var services = CreateServices(context, configureServices);
        var cli = services.GetRequiredService<NoeCliContext>();
        IReadOnlyList<string> argList = args;
        var json = args.Contains("--json", StringComparer.Ordinal);
        var output = new RedactingCommandOutput(cli, argList, json);

        try
        {
            var exit = await BuildApp(services, cancellationToken, output)
                .RunAsync(argList, new CommandRunConfig { Out = cli.Out, Error = cli.Error })
                .ConfigureAwait(false);
            return output.HasErrors ? NoeCliExitCodes.UsageOrValidation : exit;
        }
        catch (CommandException ex)
        {
            if (!output.HasErrors)
            {
                WriteUsageError(cli, CliParseErrorRedactor.SanitizeSingleMessage(ex.Message, argList), json);
            }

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

    // ---- lazy diagnostics commands --------------------------------------------------------------------

    private static Command BuildLazyDoctorCommand(IServiceProvider services, NoeCliContext context, CancellationToken ct)
    {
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

        command.Add(async (runCtx, _) =>
        {
            try
            {
                var forwarded = new List<string>(6) { "doctor" };
                if (json) forwarded.Add("--json");
                if (configPath is not null) forwarded.Add("--config=" + configPath);
                if (dataDir is not null) forwarded.Add("--data-dir=" + dataDir);
                if (strict) forwarded.Add("--strict");

                var inner = DiagnosticsCliCommands.BuildDoctorCommand(
                    services.GetRequiredService<NoeDoctorService>(), context.Out, context.Error, ct);
                return await RunInnerCommandAsync(inner, forwarded, runCtx.RunConfig).ConfigureAwait(false);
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

    private static Command BuildLazyBackupCommand(IServiceProvider services, NoeCliContext context, CancellationToken ct)
    {
        var command = new Command("backup", "Create, list, and cryptographically verify consistent Noe backup generations.")
        {
            new CommandUsage(),
            new HelpOption(),
        };

        // create
        {
            string? output = null;
            string? dataDir = null;
            string? peerIdText = null;
            string? incarnationText = null;
            bool includeStream = false;
            bool json = false;

            var create = new Command("create", "Create a consistent backup generation under the destination directory.")
            {
                new CommandUsage(),
                new HelpOption(),
            };
            create.Add("o|output=", "Destination backup root directory (defaults to <NOE_HOME>/backups).", v => output = v);
            create.Add("data-dir=", "Source NOE_HOME data directory.", v => dataDir = v);
            create.Add("peer-id=",
                "Source peer ID recorded as backup provenance when noe.db does not persist it (must match a persisted one).",
                v => peerIdText = v);
            create.Add("incarnation=",
                "Source peer incarnation (16 hex characters) recorded as backup provenance when noe.db does not persist one " +
                "(a node never restored has none).",
                v => incarnationText = v);
            create.Add("include-stream", "Include noe-stream.db in the backup generation.", v => includeStream = v is not null);
            create.Add("json", "Emit machine-readable JSON output.", v => json = v is not null);
            create.Add(async (runCtx, _) =>
            {
                try
                {
                    var forwarded = new List<string>(8) { "backup", "create" };
                    if (output is not null) forwarded.Add("--output=" + output);
                    if (dataDir is not null) forwarded.Add("--data-dir=" + dataDir);
                    if (peerIdText is not null) forwarded.Add("--peer-id=" + peerIdText);
                    if (incarnationText is not null) forwarded.Add("--incarnation=" + incarnationText);
                    if (includeStream) forwarded.Add("--include-stream");
                    if (json) forwarded.Add("--json");

                    var defaultPaths = new NoePaths(context.ResolveDataDir());
                    var inner = DiagnosticsCliCommands.BuildBackupCommand(
                        services.GetRequiredService<BackupService>(), context.Out, context.Error, defaultPaths, ct);
                    return await RunInnerCommandAsync(inner, forwarded, runCtx.RunConfig).ConfigureAwait(false);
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
            command.Add(create);
        }

        // list
        {
            string? dir = null;
            string? dataDir = null;
            bool json = false;

            var list = new Command("list", "List published backup generations.")
            {
                new CommandUsage(),
                new HelpOption(),
            };
            list.Add("dir=", "Backup root directory to inspect (defaults to <NOE_HOME>/backups).", v => dir = v);
            list.Add("data-dir=", "NOE_HOME data directory used if --dir is omitted.", v => dataDir = v);
            list.Add("json", "Emit machine-readable JSON output.", v => json = v is not null);
            list.Add(async (runCtx, _) =>
            {
                try
                {
                    var forwarded = new List<string>(5) { "backup", "list" };
                    if (dir is not null) forwarded.Add("--dir=" + dir);
                    if (dataDir is not null) forwarded.Add("--data-dir=" + dataDir);
                    if (json) forwarded.Add("--json");

                    var defaultPaths = new NoePaths(context.ResolveDataDir());
                    var inner = DiagnosticsCliCommands.BuildBackupCommand(
                        services.GetRequiredService<BackupService>(), context.Out, context.Error, defaultPaths, ct);
                    return await RunInnerCommandAsync(inner, forwarded, runCtx.RunConfig).ConfigureAwait(false);
                }
                finally
                {
                    dir = null;
                    dataDir = null;
                    json = false;
                }
            });
            command.Add(list);
        }

        // verify
        {
            string? path = null;
            bool json = false;

            var verify = new Command("verify", "Cryptographically verify a backup generation's manifest and SHA-256 digests.")
            {
                new CommandUsage(),
                new HelpOption(),
            };
            verify.Add("path=", "Path to the backup generation directory.", v => path = v);
            verify.Add("json", "Emit machine-readable JSON output.", v => json = v is not null);
            verify.Add(async (runCtx, _) =>
            {
                try
                {
                    var forwarded = new List<string>(4) { "backup", "verify" };
                    if (path is not null) forwarded.Add("--path=" + path);
                    if (json) forwarded.Add("--json");

                    var defaultPaths = new NoePaths(context.ResolveDataDir());
                    var inner = DiagnosticsCliCommands.BuildBackupCommand(
                        services.GetRequiredService<BackupService>(), context.Out, context.Error, defaultPaths, ct);
                    return await RunInnerCommandAsync(inner, forwarded, runCtx.RunConfig).ConfigureAwait(false);
                }
                finally
                {
                    path = null;
                    json = false;
                }
            });
            command.Add(verify);
        }

        command.Add((runCtx, _) =>
        {
            runCtx.Error.WriteLine("Specify a 'backup' subcommand. Run 'noe backup --help' for available subcommands.");
            return ValueTask.FromResult(2);
        });

        return command;
    }

    private static Command BuildLazyRestoreCommand(IServiceProvider services, NoeCliContext context, CancellationToken ct)
    {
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

        command.Add(async (runCtx, _) =>
        {
            try
            {
                var forwarded = new List<string>(4) { "restore" };
                if (from is not null) forwarded.Add("--from=" + from);
                if (target is not null) forwarded.Add("--target=" + target);
                if (json) forwarded.Add("--json");

                var inner = DiagnosticsCliCommands.BuildRestoreCommand(
                    services.GetRequiredService<RestoreService>(), context.Out, context.Error, ct);
                return await RunInnerCommandAsync(inner, forwarded, runCtx.RunConfig).ConfigureAwait(false);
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

    private static Command BuildLazyDrillCommand(IServiceProvider services, NoeCliContext context, CancellationToken ct)
    {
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

        command.Add(async (runCtx, _) =>
        {
            try
            {
                var forwarded = new List<string>(5) { "drill" };
                if (from is not null) forwarded.Add("--from=" + from);
                if (dir is not null) forwarded.Add("--dir=" + dir);
                if (dataDir is not null) forwarded.Add("--data-dir=" + dataDir);
                if (json) forwarded.Add("--json");

                var defaultPaths = new NoePaths(context.ResolveDataDir());
                var inner = DiagnosticsCliCommands.BuildDrillCommand(
                    services.GetRequiredService<RestoreDrillRunner>(),
                    services.GetRequiredService<BackupService>(),
                    context.Out,
                    context.Error,
                    defaultPaths,
                    ct);
                return await RunInnerCommandAsync(inner, forwarded, runCtx.RunConfig).ConfigureAwait(false);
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

    private static async ValueTask<int> RunInnerCommandAsync(Command inner, IReadOnlyList<string> args, CommandRunConfig runConfig)
    {
        var runner = new CommandApp(AppName, AppDescription, new CommandConfig { StrictOptionParsing = true })
        {
            inner,
        };
        return await runner.RunAsync(args, runConfig).ConfigureAwait(false);
    }

    // ---- redacting single-pass output handler --------------------------------------------------------

    private sealed class RedactingCommandOutput(NoeCliContext cli, IReadOnlyList<string> args, bool json) : ICommandOutput
    {
        public bool HasErrors { get; private set; }

        public void WriteHelp(Command command, CommandRunConfig runConfig) =>
            DefaultCommandOutput.Instance.WriteHelp(command, runConfig);

        public void WriteVersion(Command command, CommandRunConfig runConfig, string version) =>
            DefaultCommandOutput.Instance.WriteVersion(command, runConfig, version);

        public void WriteLicenseHeader(Command command, CommandRunConfig runConfig, string licenseText) =>
            DefaultCommandOutput.Instance.WriteLicenseHeader(command, runConfig, licenseText);

        public void WriteError(Command command, CommandRunConfig runConfig, CommandException exception)
        {
            HasErrors = true;
            foreach (var message in CliParseErrorRedactor.SanitizeParseErrors([exception.Message], args))
            {
                WriteUsageError(cli, message, json);
            }
        }

        public void WriteUnknownTokens(Command command, CommandRunConfig runConfig, UnknownTokenReport report)
        {
            HasErrors = true;
            var raw = report.UnknownTokens.Select(static t => $"Unknown option or argument '{t.Token}'.");
            foreach (var message in CliParseErrorRedactor.SanitizeParseErrors(raw, args))
            {
                WriteUsageError(cli, message, json);
            }
        }
    }

    // ---- lazy domain backend proxies -----------------------------------------------------------------

    private abstract class LazyDomainBackendBase<TBackend> : DomainCliBackend
        where TBackend : class
    {
        private readonly IServiceProvider _services;
        private readonly NoeLocalCliBackendFactory _defaultLocal;

        protected LazyDomainBackendBase(IServiceProvider services, NoeCliContext context)
        {
            _services = services;
            _defaultLocal = new NoeLocalCliBackendFactory(context);
            Local = _defaultLocal;
        }

        protected ValueTask<TResult> InvokeAsync<TResult>(Func<TBackend, ValueTask<TResult>> call)
        {
            var backend = _services.GetRequiredService<TBackend>();
            if (Local is { } local && !ReferenceEquals(local, _defaultLocal) && backend is DomainCliBackend adapter)
            {
                return call((TBackend)(object)adapter.WithLocal(local));
            }

            return call(backend);
        }
    }

    private sealed class LazyProjectCliBackend(IServiceProvider services, NoeCliContext context)
        : LazyDomainBackendBase<IProjectCliBackend>(services, context), IProjectCliBackend
    {
        public ValueTask<DomainCliResult<IReadOnlyList<ProjectSummary>>> ListAsync(string? workspace, CancellationToken ct) =>
            InvokeAsync(b => b.ListAsync(workspace, ct));
        public ValueTask<DomainCliResult<ProjectSummary>> AddAsync(ProjectAddRequest request, CancellationToken ct) =>
            InvokeAsync(b => b.AddAsync(request, ct));
        public ValueTask<DomainCliResult<ProjectSummary>> ShowAsync(string slug, CancellationToken ct) =>
            InvokeAsync(b => b.ShowAsync(slug, ct));
        public ValueTask<DomainCliResult<ProjectArchiveResult>> ArchiveAsync(string slug, CancellationToken ct) =>
            InvokeAsync(b => b.ArchiveAsync(slug, ct));
    }

    private sealed class LazySecretCliBackend(IServiceProvider services, NoeCliContext context)
        : LazyDomainBackendBase<ISecretCliBackend>(services, context), ISecretCliBackend
    {
        public ValueTask<DomainCliResult<IReadOnlyList<SecretMetadataView>>> ListAsync(string? scope, CancellationToken ct) =>
            InvokeAsync(b => b.ListAsync(scope, ct));
        public ValueTask<DomainCliResult<SecretWriteConfirmation>> SetAsync(string name, string scope, ReadOnlyMemory<byte> value, CancellationToken ct) =>
            InvokeAsync(b => b.SetAsync(name, scope, value, ct));
        public ValueTask<DomainCliResult<SecretDeleteResult>> DeleteAsync(string name, string? scope, CancellationToken ct) =>
            InvokeAsync(b => b.DeleteAsync(name, scope, ct));
        public ValueTask<DomainCliResult<SecretRotateResult>> RotateAsync(int overlapHours, CancellationToken ct) =>
            InvokeAsync(b => b.RotateAsync(overlapHours, ct));
        public ValueTask<DomainCliResult<IReadOnlyList<SecretGrantView>>> ListGrantsAsync(string? sandbox, CancellationToken ct) =>
            InvokeAsync(b => b.ListGrantsAsync(sandbox, ct));
        public ValueTask<DomainCliResult<SecretGrantRevokeResult>> RevokeGrantAsync(string grantId, CancellationToken ct) =>
            InvokeAsync(b => b.RevokeGrantAsync(grantId, ct));
    }

    private sealed class LazyMcpCliBackend(IServiceProvider services, NoeCliContext context)
        : LazyDomainBackendBase<IMcpCliBackend>(services, context), IMcpCliBackend
    {
        public ValueTask<DomainCliResult<IReadOnlyList<McpServerView>>> ListAsync(string? scope, CancellationToken ct) =>
            InvokeAsync(b => b.ListAsync(scope, ct));
        public ValueTask<DomainCliResult<McpServerView>> AddAsync(McpAddRequest request, CancellationToken ct) =>
            InvokeAsync(b => b.AddAsync(request, ct));
        public ValueTask<DomainCliResult<McpRemoveResult>> RemoveAsync(string name, CancellationToken ct) =>
            InvokeAsync(b => b.RemoveAsync(name, ct));
        public ValueTask<DomainCliResult<IReadOnlyList<McpHarnessCompatibilityView>>> GetMatrixAsync(CancellationToken ct) =>
            InvokeAsync(b => b.GetMatrixAsync(ct));
    }

    private sealed class LazySkillCliBackend(IServiceProvider services, NoeCliContext context)
        : LazyDomainBackendBase<ISkillCliBackend>(services, context), ISkillCliBackend
    {
        public ValueTask<DomainCliResult<IReadOnlyList<SkillView>>> ListAsync(string? origin, CancellationToken ct) =>
            InvokeAsync(b => b.ListAsync(origin, ct));
        public ValueTask<DomainCliResult<SkillView>> InstallAsync(SkillInstallRequest request, CancellationToken ct) =>
            InvokeAsync(b => b.InstallAsync(request, ct));
        public ValueTask<DomainCliResult<SkillView>> ApproveAsync(SkillApproveRequest request, CancellationToken ct) =>
            InvokeAsync(b => b.ApproveAsync(request, ct));
        public ValueTask<DomainCliResult<SkillRevokeResult>> RevokeAsync(string skillId, CancellationToken ct) =>
            InvokeAsync(b => b.RevokeAsync(skillId, ct));
        public ValueTask<DomainCliResult<SkillVerifyReport>> VerifyAsync(CancellationToken ct) =>
            InvokeAsync(b => b.VerifyAsync(ct));
    }

    private sealed class LazySandboxCliBackend(IServiceProvider services, NoeCliContext context)
        : LazyDomainBackendBase<ISandboxCliBackend>(services, context), ISandboxCliBackend
    {
        public ValueTask<DomainCliResult<IReadOnlyList<SandboxView>>> ListAsync(string? pool, CancellationToken ct) =>
            InvokeAsync(b => b.ListAsync(pool, ct));
        public ValueTask<DomainCliResult<SandboxCreateCliResult>> CreateAsync(SandboxCreateCliRequest request, CancellationToken ct) =>
            InvokeAsync(b => b.CreateAsync(request, ct));
        public ValueTask<DomainCliResult<SandboxActionResult>> WakeAsync(string id, CancellationToken ct) =>
            InvokeAsync(b => b.WakeAsync(id, ct));
        public ValueTask<DomainCliResult<SandboxActionResult>> SleepAsync(string id, CancellationToken ct) =>
            InvokeAsync(b => b.SleepAsync(id, ct));
        public ValueTask<DomainCliResult<SandboxActionResult>> DeleteAsync(string id, bool forceAfterEvacuation, CancellationToken ct) =>
            InvokeAsync(b => b.DeleteAsync(id, forceAfterEvacuation, ct));
        public ValueTask<DomainCliResult<SandboxBudgetView>> GetBudgetAsync(CancellationToken ct) =>
            InvokeAsync(b => b.GetBudgetAsync(ct));
    }

    private sealed class LazyImageCliBackend(IServiceProvider services, NoeCliContext context)
        : LazyDomainBackendBase<IImageCliBackend>(services, context), IImageCliBackend
    {
        public ValueTask<DomainCliResult<IReadOnlyList<ImageSnapshotView>>> ListAsync(CancellationToken ct) =>
            InvokeAsync(b => b.ListAsync(ct));
        public ValueTask<DomainCliResult<ImageBuildResult>> BuildAsync(ImageBuildRequest request, CancellationToken ct) =>
            InvokeAsync(b => b.BuildAsync(request, ct));
        public ValueTask<DomainCliResult<ImagePromoteResult>> PromoteAsync(string snapshotId, CancellationToken ct) =>
            InvokeAsync(b => b.PromoteAsync(snapshotId, ct));
        public ValueTask<DomainCliResult<ImageLockVerifyResult>> VerifyLockAsync(CancellationToken ct) =>
            InvokeAsync(b => b.VerifyLockAsync(ct));
    }

    private sealed class LazyEventsCliBackend(IServiceProvider services, NoeCliContext context)
        : LazyDomainBackendBase<IEventsCliBackend>(services, context), IEventsCliBackend
    {
        public ValueTask<DomainCliResult<EventCatalogView>> GetCatalogAsync(CancellationToken ct) =>
            InvokeAsync(b => b.GetCatalogAsync(ct));
        public ValueTask<DomainCliResult<IReadOnlyList<EventHandlerView>>> ListHandlersAsync(string? project, CancellationToken ct) =>
            InvokeAsync(b => b.ListHandlersAsync(project, ct));
        public ValueTask<DomainCliResult<EventEmitResult>> EmitAsync(EventEmitRequest request, CancellationToken ct) =>
            InvokeAsync(b => b.EmitAsync(request, ct));
        public ValueTask<DomainCliResult<EventReplayResult>> ReplayAsync(string eventId, bool dryRun, CancellationToken ct) =>
            InvokeAsync(b => b.ReplayAsync(eventId, dryRun, ct));
        public ValueTask<DomainCliResult<IReadOnlyList<EventRunView>>> ListRunsAsync(string? handler, int limit, CancellationToken ct) =>
            InvokeAsync(b => b.ListRunsAsync(handler, limit, ct));
    }

    private sealed class LazyLedgerCliBackend(IServiceProvider services, NoeCliContext context)
        : LazyDomainBackendBase<ILedgerCliBackend>(services, context), ILedgerCliBackend
    {
        public ValueTask<DomainCliResult<IReadOnlyList<LedgerEffectView>>> ListEffectsAsync(string? status, int limit, CancellationToken ct) =>
            InvokeAsync(b => b.ListEffectsAsync(status, limit, ct));
        public ValueTask<DomainCliResult<LedgerEffectView>> ShowEffectAsync(string effectId, CancellationToken ct) =>
            InvokeAsync(b => b.ShowEffectAsync(effectId, ct));
        public ValueTask<DomainCliResult<IReadOnlyList<LedgerEffectView>>> ListQuarantinedAsync(CancellationToken ct) =>
            InvokeAsync(b => b.ListQuarantinedAsync(ct));
        public ValueTask<DomainCliResult<LedgerResolveResult>> ResolveAsync(LedgerResolveRequest request, CancellationToken ct) =>
            InvokeAsync(b => b.ResolveAsync(request, ct));
    }

    private sealed class LazyWorkspaceCliBackend(IServiceProvider services, NoeCliContext context)
        : LazyDomainBackendBase<IWorkspaceCliBackend>(services, context), IWorkspaceCliBackend
    {
        public ValueTask<DomainCliResult<IReadOnlyList<WorkspaceView>>> ListAsync(CancellationToken ct) =>
            InvokeAsync(b => b.ListAsync(ct));
        public ValueTask<DomainCliResult<WorkspaceView>> CreateAsync(string name, CancellationToken ct) =>
            InvokeAsync(b => b.CreateAsync(name, ct));
        public ValueTask<DomainCliResult<IReadOnlyList<WorkspaceMemberView>>> ListMembersAsync(string? workspace, CancellationToken ct) =>
            InvokeAsync(b => b.ListMembersAsync(workspace, ct));
        public ValueTask<DomainCliResult<WorkspaceInviteResult>> InviteAsync(string role, int ttlHours, CancellationToken ct) =>
            InvokeAsync(b => b.InviteAsync(role, ttlHours, ct));
        public ValueTask<DomainCliResult<WorkspaceMemberRevokeResult>> RevokeMemberAsync(string userId, CancellationToken ct) =>
            InvokeAsync(b => b.RevokeMemberAsync(userId, ct));
    }

    private sealed class LazyShareCliBackend(IServiceProvider services, NoeCliContext context)
        : LazyDomainBackendBase<IShareCliBackend>(services, context), IShareCliBackend
    {
        public ValueTask<DomainCliResult<IReadOnlyList<ShareSnapshotView>>> ListAsync(CancellationToken ct) =>
            InvokeAsync(b => b.ListAsync(ct));
        public ValueTask<DomainCliResult<ShareCreateResult>> CreateAsync(string threadId, int expiresDays, CancellationToken ct) =>
            InvokeAsync(b => b.CreateAsync(threadId, expiresDays, ct));
        public ValueTask<DomainCliResult<ShareRevokeResult>> RevokeAsync(string shareId, CancellationToken ct) =>
            InvokeAsync(b => b.RevokeAsync(shareId, ct));
    }
}
