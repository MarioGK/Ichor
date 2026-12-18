using System.Globalization;
using Noe.Host.Config;
using Noe.Host.Hosting;
using XenoAtom.CommandLine;

namespace Noe.Host.Cli.Core;

internal static class UpDownStatusCommandBuilders
{
    public static Command BuildUp(CoreCliServices services, CancellationToken cancellationToken)
    {
        string? configArg = null;
        string? dataDirArg = null;
        var demo = false;
        string? bindArg = null;
        string? portArg = null;
        string? publicPortArg = null;
        string? roleArg = null;
        var openBrowser = false;
        var foreground = false;
        var noPidFile = false;
        var json = false;

        return new Command("up", "Start the Noe node server.")
        {
            new CommandUsage(),
            "",
            "Options:",
            { "config=", "Configuration file {PATH}.", v => configArg = v },
            { "data-dir=", "Node data {DIR}.", v => dataDirArg = v },
            { "demo", "Start in local demo mode (strictly loopback-only: defaults to 127.0.0.1).", v => demo = v is not null },
            { "bind=", "Override listener bind {ADDRESS} (loopback only when --demo is enabled).", v => bindArg = v },
            { "port=", "Override private UI listener {PORT} (1-65535).", v => portArg = v },
            { "public-port=", "Override public webhook listener {PORT} (1-65535).", v => publicPortArg = v },
            { "role=", "Override node {ROLE} (anchor|desktop|worker|sandbox|builder).", v => roleArg = v },
            { "open-browser", "Open the local UI in the default browser after startup.", v => openBrowser = v is not null },
            { "foreground", "Run in the foreground.", v => foreground = v is not null },
            { "no-pid-file", "Do not write a PID file in the data directory.", v => noPidFile = v is not null },
            { "json", "Emit structured JSON startup diagnostics where applicable.", v => json = v is not null },
            new HelpOption(),
            async (runCtx, _) =>
            {
                cancellationToken.ThrowIfCancellationRequested();
                return await ExecuteUpAsync(
                    services,
                    runCtx.Error,
                    configArg,
                    dataDirArg,
                    demo,
                    bindArg,
                    portArg,
                    publicPortArg,
                    roleArg,
                    openBrowser,
                    foreground,
                    noPidFile,
                    json,
                    cancellationToken);
            },
        };
    }

    public static Command BuildDown(CoreCliServices services, CancellationToken cancellationToken)
    {
        string? dataDirArg = null;
        string? timeoutArg = null;
        var json = false;

        return new Command("down", "Gracefully stop the running local Noe daemon.")
        {
            new CommandUsage(),
            "",
            "Options:",
            { "data-dir=", "Node data {DIR} containing noe.pid.", v => dataDirArg = v },
            { "timeout-seconds=", "Graceful stop {TIMEOUT} in seconds (default: 15).", v => timeoutArg = v },
            { "json", "Output result as JSON.", v => json = v is not null },
            new HelpOption(),
            async (runCtx, _) =>
            {
                cancellationToken.ThrowIfCancellationRequested();
                return await ExecuteDownAsync(services, runCtx.Out, runCtx.Error, dataDirArg, timeoutArg, json, cancellationToken);
            },
        };
    }

    public static Command BuildStatus(CoreCliServices services, CancellationToken cancellationToken)
    {
        string? dataDirArg = null;
        string? configArg = null;
        var json = false;

        return new Command("status", "Display local node, daemon, listener, and authority status.")
        {
            new CommandUsage(),
            "",
            "Options:",
            { "data-dir=", "Node data {DIR}.", v => dataDirArg = v },
            { "config=", "Configuration file {PATH}.", v => configArg = v },
            { "json", "Output status as JSON.", v => json = v is not null },
            new HelpOption(),
            async (runCtx, _) =>
            {
                cancellationToken.ThrowIfCancellationRequested();
                return await ExecuteStatusAsync(services, runCtx.Out, runCtx.Error, dataDirArg, configArg, json, cancellationToken);
            },
        };
    }

    private static async Task<int> ExecuteUpAsync(
        CoreCliServices services,
        TextWriter error,
        string? configArg,
        string? dataDirArg,
        bool demo,
        string? bindArg,
        string? portArg,
        string? publicPortArg,
        string? roleArg,
        bool openBrowser,
        bool foreground,
        bool noPidFile,
        bool json,
        CancellationToken cancellationToken)
    {
        _ = json; // Preserved for option parity; server lifecycle output is owned by INoeServerRunner.
        var context = services.Context;

        string? effectiveBind = null;
        string? normalizedBindHost = null;
        if (demo)
        {
            effectiveBind = string.IsNullOrWhiteSpace(bindArg) ? CoreCliValidation.DefaultDemoBind : bindArg.Trim();
            if (!CoreCliValidation.IsLoopbackBind(effectiveBind))
            {
                error.WriteLine($"Security error: --demo enables anonymous local viewing and cannot bind non-loopback address '{effectiveBind}'. Use 127.0.0.1, ::1, or localhost.");
                return NoeCliExitCodes.UsageOrValidation;
            }

            if (!CoreCliValidation.TryNormalizeBindHost(effectiveBind, out normalizedBindHost, out var bindError))
            {
                error.WriteLine(bindError);
                return NoeCliExitCodes.UsageOrValidation;
            }
        }
        else if (bindArg is not null)
        {
            effectiveBind = bindArg.Trim();
            if (!CoreCliValidation.TryNormalizeBindHost(effectiveBind, out normalizedBindHost, out var bindError))
            {
                error.WriteLine(bindError);
                return NoeCliExitCodes.UsageOrValidation;
            }
        }

        int? port = null;
        if (portArg is not null)
        {
            if (!int.TryParse(portArg.Trim(), NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out var parsedPort))
            {
                error.WriteLine($"--port must be an integer between 1 and 65535 (got '{portArg}').");
                return NoeCliExitCodes.UsageOrValidation;
            }

            if (!CoreCliValidation.TryValidatePort(parsedPort, "--port", out var portError))
            {
                error.WriteLine(portError);
                return NoeCliExitCodes.UsageOrValidation;
            }

            port = parsedPort;
        }

        int? publicPort = null;
        if (publicPortArg is not null)
        {
            if (!int.TryParse(publicPortArg.Trim(), NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out var parsedPublicPort))
            {
                error.WriteLine($"--public-port must be an integer between 1 and 65535 (got '{publicPortArg}').");
                return NoeCliExitCodes.UsageOrValidation;
            }

            if (!CoreCliValidation.TryValidatePort(parsedPublicPort, "--public-port", out var publicPortError))
            {
                error.WriteLine(publicPortError);
                return NoeCliExitCodes.UsageOrValidation;
            }

            publicPort = parsedPublicPort;
        }

        if (port is { } p && publicPort is { } pub && p == pub)
        {
            error.WriteLine($"--port and --public-port must be different (both were {p.ToString(CultureInfo.InvariantCulture)}); private UI and public webhook listeners must remain separate.");
            return NoeCliExitCodes.UsageOrValidation;
        }

        NoeNodeRole? parsedRole = null;
        if (roleArg is not null)
        {
            if (!CoreCliValidation.TryParseAnyNodeRole(roleArg, out var r, out var roleError))
            {
                error.WriteLine(roleError);
                return NoeCliExitCodes.UsageOrValidation;
            }

            parsedRole = r;
        }

        var dataDir = context.ResolveDataDir(dataDirArg);
        var resolvedConfigPath = context.ResolveConfigPath(configArg, dataDirArg);
        var configExists = File.Exists(resolvedConfigPath);

        NoeConfig config;
        string? effectiveConfigPath;
        if (demo && !configExists && configArg is null)
        {
            var demoPort = port ?? CoreCliValidation.DefaultPrivatePort;
            var demoHost = normalizedBindHost ?? CoreCliValidation.DefaultDemoBind;
            config = new NoeConfig
            {
                Node = new NoeNodeConfig
                {
                    Role = parsedRole ?? NoeNodeRole.Desktop,
                    DataDir = dataDir,
                },
                Web = new NoeWebConfig
                {
                    PrivateListen = $"http://{demoHost}:{demoPort.ToString(CultureInfo.InvariantCulture)}",
                    PublicListen = publicPort is { } demoPub ? $"http://{demoHost}:{demoPub.ToString(CultureInfo.InvariantCulture)}" : string.Empty,
                    LoopbackPort = 0,
                },
            };
            effectiveConfigPath = null;
        }
        else
        {
            var loader = context.CreateConfigLoader();
            var loadTarget = configArg is not null ? resolvedConfigPath : (configExists ? resolvedConfigPath : null);
            var loadResult = loader.Load(loadTarget);
            if (!loadResult.IsValid)
            {
                foreach (var cfgError in loadResult.Errors)
                {
                    error.WriteLine(cfgError.ToString());
                }

                return NoeCliExitCodes.UsageOrValidation;
            }

            config = loadResult.Config;
            effectiveConfigPath = loadResult.SourcePath;

            if (dataDirArg is not null || !string.IsNullOrWhiteSpace(context.DefaultDataDir))
            {
                config.Node.DataDir = dataDir;
            }

            if (parsedRole is { } roleOverride)
            {
                config.Node.Role = roleOverride;
            }

            var privateEp = NoeListenEndpoint.Parse(config.Web.PrivateListen);
            var privateScheme = demo ? "http" : privateEp.Scheme;
            var privateHost = normalizedBindHost ?? privateEp.Host;
            var privatePort = port ?? privateEp.Port;
            config.Web.PrivateListen = new NoeListenEndpoint(privateScheme, privateHost, privatePort).ToString();
            if (demo && config.Web.Protocols == NoeHttpProtocols.Http1AndHttp2AndHttp3)
            {
                config.Web.Protocols = NoeHttpProtocols.Http1AndHttp2;
            }

            if (publicPort is { } publicOverride)
            {
                var publicBase = string.IsNullOrEmpty(config.Web.PublicListen)
                    ? NoeListenEndpoint.Parse(NoeWebConfig.DefaultPublicListen)
                    : NoeListenEndpoint.Parse(config.Web.PublicListen);
                var publicScheme = demo ? "http" : publicBase.Scheme;
                var publicHost = demo ? (normalizedBindHost ?? CoreCliValidation.DefaultDemoBind) : (normalizedBindHost ?? publicBase.Host);
                config.Web.PublicListen = new NoeListenEndpoint(publicScheme, publicHost, publicOverride).ToString();
            }
            else if (demo && !string.IsNullOrEmpty(config.Web.PublicListen))
            {
                // Demo mode must never bind a public listener on a non-loopback interface.
                var publicBase = NoeListenEndpoint.Parse(config.Web.PublicListen);
                config.Web.PublicListen = new NoeListenEndpoint("http", normalizedBindHost ?? CoreCliValidation.DefaultDemoBind, publicBase.Port).ToString();
            }
        }

        var finalErrors = NoeConfigValidator.Validate(config, effectiveConfigPath ?? NoePaths.ConfigFileName);
        if (finalErrors.Count > 0)
        {
            foreach (var cfgError in finalErrors)
            {
                error.WriteLine(cfgError.ToString());
            }

            return NoeCliExitCodes.UsageOrValidation;
        }

        var options = new NoeUpOptions
        {
            ConfigPath = effectiveConfigPath,
            DataDir = config.Node.DataDir,
            Demo = demo,
            Bind = effectiveBind,
            Port = port,
            PublicPort = publicPort,
            Role = parsedRole is { } finalRole ? NoeTomlNames.NodeRole.Name(finalRole) : null,
            OpenBrowser = openBrowser,
            Foreground = foreground,
            NoPidFile = noPidFile,
        };

        return await services.ServerRunner.RunAsync(options, cancellationToken);
    }

    private static async Task<int> ExecuteDownAsync(
        CoreCliServices services,
        TextWriter output,
        TextWriter error,
        string? dataDirArg,
        string? timeoutArg,
        bool json,
        CancellationToken cancellationToken)
    {
        var timeoutSeconds = 15;
        if (timeoutArg is not null)
        {
            if (!int.TryParse(timeoutArg.Trim(), NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out timeoutSeconds)
                || timeoutSeconds is < 1 or > 600)
            {
                error.WriteLine($"--timeout-seconds must be an integer between 1 and 600 (got '{timeoutArg}').");
                return NoeCliExitCodes.UsageOrValidation;
            }
        }

        var paths = new NoePaths(services.Context.ResolveDataDir(dataDirArg));
        var pidFilePath = PidFileDaemonController.GetPidFilePath(paths);
        var result = await services.DaemonController.StopAsync(pidFilePath, TimeSpan.FromSeconds(timeoutSeconds), cancellationToken);

        var dto = new DownOutput(
            Success: result.Success,
            Status: result.Status.ToString().ToLowerInvariant(),
            Pid: result.Pid,
            PidFilePath: pidFilePath,
            Message: result.Message);

        if (json)
        {
            CoreCliOutput.WriteJson(output, dto, CoreCliJsonContext.Default.DownOutput);
        }
        else if (result.Success)
        {
            output.WriteLine(result.Message);
        }
        else
        {
            error.WriteLine(result.Message);
        }

        if (result.Success)
        {
            return NoeCliExitCodes.Success;
        }

        return result.Status is DaemonStopStatus.InvalidPidFile or DaemonStopStatus.PathOutsideDataDir
            ? NoeCliExitCodes.UsageOrValidation
            : NoeCliExitCodes.Error;
    }

    private static async Task<int> ExecuteStatusAsync(
        CoreCliServices services,
        TextWriter output,
        TextWriter error,
        string? dataDirArg,
        string? configArg,
        bool json,
        CancellationToken cancellationToken)
    {
        var context = services.Context;
        var dataDir = context.ResolveDataDir(dataDirArg);
        var resolvedConfigPath = context.ResolveConfigPath(configArg, dataDirArg);
        var configExists = File.Exists(resolvedConfigPath);

        var loader = context.CreateConfigLoader();
        var loadTarget = configArg is not null ? resolvedConfigPath : (configExists ? resolvedConfigPath : null);
        var loadResult = loader.Load(loadTarget);
        if (!loadResult.IsValid)
        {
            foreach (var cfgError in loadResult.Errors)
            {
                error.WriteLine(cfgError.ToString());
            }

            return NoeCliExitCodes.UsageOrValidation;
        }

        var config = loadResult.Config;
        if (dataDirArg is not null || !string.IsNullOrWhiteSpace(context.DefaultDataDir))
        {
            config.Node.DataDir = dataDir;
        }

        var paths = new NoePaths(config.Node.DataDir);
        var daemonStatus = await services.DaemonController.GetStatusAsync(paths, cancellationToken);
        var authorityStatus = await services.AuthorityService.GetStatusAsync(cancellationToken);
        var listeners = NoeListeners.Describe(config)
            .Select(l => new ListenerOutput(
                Kind: l.Kind.ToString().ToLowerInvariant(),
                Endpoint: l.Endpoint.ToString(),
                Protocols: l.Protocols.ToString()))
            .ToList();

        var authorityModeText = authorityStatus.LocalPeerId is not null || authorityStatus.Term.Value > 0
            ? CoreCliValidation.FormatAuthorityMode(authorityStatus.Mode)
            : NoeTomlNames.AuthorityMode.Name(config.Authority.Mode);

        long? uptimeSeconds = daemonStatus.Uptime is { } u ? (long)Math.Floor(u.TotalSeconds) : null;

        var dto = new StatusOutput(
            NodeName: config.Node.Name,
            Role: NoeTomlNames.NodeRole.Name(config.Node.Role),
            PeerId: authorityStatus.LocalPeerId?.Value,
            DataDir: paths.Root,
            ConfigPath: resolvedConfigPath,
            ConfigExists: configExists,
            DaemonState: daemonStatus.State.ToString().ToLowerInvariant(),
            Running: daemonStatus.IsRunning,
            Pid: daemonStatus.Pid,
            UptimeSeconds: uptimeSeconds,
            AuthorityMode: authorityModeText,
            AuthorityEpoch: authorityStatus.Term.Value,
            LeaderPeerId: authorityStatus.LeaderPeerId?.Value,
            IsAuthority: authorityStatus.IsAuthority,
            IsQuarantined: authorityStatus.IsQuarantined,
            QuarantineReason: authorityStatus.QuarantineReason,
            IsFrozen: authorityStatus.IsFrozen,
            Listeners: listeners);

        if (json)
        {
            CoreCliOutput.WriteJson(output, dto, CoreCliJsonContext.Default.StatusOutput);
        }
        else
        {
            output.WriteLine($"Node:       {dto.NodeName} ({dto.Role})");
            output.WriteLine($"Peer ID:    {dto.PeerId ?? "uninitialized"}");
            output.WriteLine($"Daemon:     {dto.DaemonState}{(dto.Pid is { } pid ? $" (PID {pid.ToString(CultureInfo.InvariantCulture)})" : string.Empty)}{(dto.UptimeSeconds is { } secs ? $", uptime {secs.ToString(CultureInfo.InvariantCulture)}s" : string.Empty)}");
            output.WriteLine($"Authority:  mode={dto.AuthorityMode}, epoch={dto.AuthorityEpoch.ToString(CultureInfo.InvariantCulture)}, leader={dto.LeaderPeerId ?? "none"}, is_authority={dto.IsAuthority.ToString().ToLowerInvariant()}");
            if (dto.IsQuarantined)
            {
                output.WriteLine($"Quarantine: active ({dto.QuarantineReason ?? "unspecified"})");
            }

            if (dto.IsFrozen)
            {
                output.WriteLine("Freeze:     active");
            }

            output.WriteLine($"Config:     {dto.ConfigPath}{(dto.ConfigExists ? string.Empty : " (defaults)")}");
            output.WriteLine($"Data dir:   {dto.DataDir}");
            output.WriteLine("Listeners:");
            foreach (var listener in dto.Listeners)
            {
                output.WriteLine($"  - {listener.Kind}: {listener.Endpoint} ({listener.Protocols})");
            }
        }

        return NoeCliExitCodes.Success;
    }
}
