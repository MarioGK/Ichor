using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using Noe.Host.Config;
using Noe.Primitives.Serialization;
using XenoAtom.CommandLine;

namespace Noe.Host.Cli.Core;

internal static class InitCommandBuilder
{
    private const int BootstrapTtlMinutes = 15;

    public static Command Build(CoreCliServices services, CancellationToken cancellationToken)
    {
        var context = services.Context;
        string? dataDirArg = null;
        string? configArg = null;
        string? roleArg = null;
        string? nameArg = null;
        string? authorityModeArg = null;
        string? votersArg = null;
        string? meshArg = null;
        string? portArg = null;
        string? publicPortArg = null;
        var force = false;
        var json = false;

        return new Command("init", "Initialize a Noe node directory and generate noe.toml.")
        {
            new CommandUsage(),
            "",
            "Options:",
            { "data-dir=", "Node data {DIR} (defaults to NOE_HOME or ~/.noe).", v => dataDirArg = v },
            { "config=", "Destination {PATH} for noe.toml (defaults to <data-dir>/noe.toml).", v => configArg = v },
            { "role=", "Node {ROLE}: anchor | desktop | worker | sandbox (default: anchor).", v => roleArg = v },
            { "name=", "Node {NAME} DNS label (defaults to sanitized host name).", v => nameArg = v },
            { "authority-mode=", "Authority {MODE}: a (anchor) | b (quorum) (default: a).", v => authorityModeArg = v },
            { "voters=", "Comma-separated quorum {VOTERS} (3 or 5 peer names; Mode B only).", v => votersArg = v },
            { "mesh|mesh-deployment=", "Mesh {DEPLOYMENT}: cloud-byop | self-hosted | direct (default: cloud-byop).", v => meshArg = v },
            { "port=", "Private UI listener {PORT} (default: 8420).", v => portArg = v },
            { "public-port=", "Public webhook listener {PORT} (default: 8421 on anchor).", v => publicPortArg = v },
            { "force", "Overwrite an existing noe.toml.", v => force = v is not null },
            { "json", "Output result as JSON.", v => json = v is not null },
            new HelpOption(),
            (runCtx, _) =>
            {
                cancellationToken.ThrowIfCancellationRequested();
                return ValueTask.FromResult(Execute(
                    context,
                    runCtx.Out,
                    runCtx.Error,
                    dataDirArg,
                    configArg,
                    roleArg,
                    nameArg,
                    authorityModeArg,
                    votersArg,
                    meshArg,
                    portArg,
                    publicPortArg,
                    force,
                    json));
            },
        };
    }

    private static int Execute(
        NoeCliContext context,
        TextWriter output,
        TextWriter error,
        string? dataDirArg,
        string? configArg,
        string? roleArg,
        string? nameArg,
        string? authorityModeArg,
        string? votersArg,
        string? meshArg,
        string? portArg,
        string? publicPortArg,
        bool force,
        bool json)
    {
        if (!CoreCliValidation.TryParseInitRole(roleArg, out var role, out var roleError))
        {
            error.WriteLine(roleError);
            return NoeCliExitCodes.UsageOrValidation;
        }

        if (!CoreCliValidation.TryParseAuthorityMode(authorityModeArg, out var authorityMode, out var modeError))
        {
            error.WriteLine(modeError);
            return NoeCliExitCodes.UsageOrValidation;
        }

        if (!CoreCliValidation.TryParseMeshDeployment(meshArg, out var meshDeployment, out var meshError))
        {
            error.WriteLine(meshError);
            return NoeCliExitCodes.UsageOrValidation;
        }

        var port = CoreCliValidation.DefaultPrivatePort;
        if (portArg is not null)
        {
            if (!int.TryParse(portArg.Trim(), NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out port))
            {
                error.WriteLine($"--port must be an integer between 1 and 65535 (got '{portArg}').");
                return NoeCliExitCodes.UsageOrValidation;
            }

            if (!CoreCliValidation.TryValidatePort(port, "--port", out var portError))
            {
                error.WriteLine(portError);
                return NoeCliExitCodes.UsageOrValidation;
            }
        }

        int? publicPort = role == NoeNodeRole.Anchor ? CoreCliValidation.DefaultPublicPort : null;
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

        if (publicPort is { } pub && pub == port)
        {
            error.WriteLine($"--port and --public-port must be different (both were {port.ToString(CultureInfo.InvariantCulture)}); private UI and public webhook listeners must remain separate.");
            return NoeCliExitCodes.UsageOrValidation;
        }

        var nodeName = string.IsNullOrWhiteSpace(nameArg) ? NoeNodeConfig.DefaultNodeName() : nameArg.Trim();
        if (!CoreCliValidation.IsValidDnsLabel(nodeName))
        {
            error.WriteLine($"Invalid node name '{nodeName}'. Use 1-63 lowercase letters, digits, or '-', not starting or ending with '-'.");
            return NoeCliExitCodes.UsageOrValidation;
        }

        var dataDir = context.ResolveDataDir(dataDirArg);
        var configPath = context.ResolveConfigPath(configArg, dataDirArg);
        if (IsSymlinkOrReparsePoint(configPath))
        {
            error.WriteLine($"Configuration file '{configPath}' must not be a symbolic link or reparse point.");
            return NoeCliExitCodes.UsageOrValidation;
        }

        var existed = File.Exists(configPath);
        if (existed && !force)
        {
            error.WriteLine($"Configuration file '{configPath}' already exists. Pass --force to overwrite it.");
            return NoeCliExitCodes.UsageOrValidation;
        }

        var voters = new List<string>();
        if (!string.IsNullOrWhiteSpace(votersArg))
        {
            foreach (var part in votersArg.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
            {
                voters.Add(part);
            }
        }

        var privateListen = $"https://0.0.0.0:{port.ToString(CultureInfo.InvariantCulture)}";
        var publicListen = publicPort is { } p ? $"https://0.0.0.0:{p.ToString(CultureInfo.InvariantCulture)}" : string.Empty;

        var config = new NoeConfig
        {
            Node = new NoeNodeConfig
            {
                Role = role,
                Name = nodeName,
                DataDir = dataDir,
            },
            Authority = new NoeAuthorityConfig
            {
                Mode = authorityMode,
                Voters = voters,
            },
            Web = new NoeWebConfig
            {
                PrivateListen = privateListen,
                PublicListen = publicListen,
                LoopbackPort = role == NoeNodeRole.Desktop ? NoeWebConfig.DefaultDesktopLoopbackPort : 0,
            },
            Mesh = new NoeMeshConfig
            {
                Deployment = meshDeployment,
            },
        };

        var validationErrors = NoeConfigValidator.Validate(config, Path.GetFileName(configPath));
        if (validationErrors.Count > 0)
        {
            foreach (var validationError in validationErrors)
            {
                error.WriteLine(validationError.ToString());
            }

            return NoeCliExitCodes.UsageOrValidation;
        }

        var paths = new NoePaths(dataDir);
        paths.EnsureCreated();
        EnsureDirectoryOwnerOnly(Path.GetDirectoryName(configPath));

        var toml = NoeConfigWriter.Write(config);
        if (!TryWriteFileOwnerOnly(configPath, toml, force, out var writeError))
        {
            error.WriteLine(writeError);
            return NoeCliExitCodes.UsageOrValidation;
        }

        var bootstrapId = "bs-" + Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(6));
        var expiresAt = context.TimeProvider.GetUtcNow().AddMinutes(BootstrapTtlMinutes);
        var bootstrapHint = $"Single-use bootstrap reference '{bootstrapId}' created (expires {NoeJsonConventions.UtcIso8601(expiresAt)}). Run 'noe up' and issue enrollment invites with 'noe peer invite'.";

        var result = new InitOutput(
            DataDir: paths.Root,
            ConfigPath: configPath,
            Role: NoeTomlNames.NodeRole.Name(role),
            AuthorityMode: NoeTomlNames.AuthorityMode.Name(authorityMode),
            MeshDeployment: NoeTomlNames.MeshDeployment.Name(meshDeployment),
            PrivateListen: privateListen,
            PublicListen: string.IsNullOrEmpty(publicListen) ? null : publicListen,
            BootstrapId: bootstrapId,
            BootstrapHint: bootstrapHint,
            SingleUse: true,
            ExpiresAtUtc: NoeJsonConventions.UtcIso8601(expiresAt),
            Overwritten: existed);

        if (json)
        {
            CoreCliOutput.WriteJson(output, result, CoreCliJsonContext.Default.InitOutput);
        }
        else
        {
            output.WriteLine($"Initialized Noe ({result.Role}, authority={result.AuthorityMode}, mesh={result.MeshDeployment}).");
            output.WriteLine($"Data dir:       {result.DataDir}");
            output.WriteLine($"Config:         {result.ConfigPath}");
            output.WriteLine($"Private listen: {result.PrivateListen}");
            if (result.PublicListen is not null)
            {
                output.WriteLine($"Public listen:  {result.PublicListen}");
            }

            output.WriteLine($"Bootstrap:      {result.BootstrapId} (single-use, expires {result.ExpiresAtUtc})");
            output.WriteLine(result.BootstrapHint);
        }

        return NoeCliExitCodes.Success;
    }

    private static void EnsureDirectoryOwnerOnly(string? directory)
    {
        if (string.IsNullOrWhiteSpace(directory))
        {
            return;
        }

        if (OperatingSystem.IsWindows())
        {
            Directory.CreateDirectory(directory);
        }
        else
        {
            Directory.CreateDirectory(directory, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        }
    }

    private static bool IsSymlinkOrReparsePoint(string path)
    {
        var info = new FileInfo(path);
        return info.LinkTarget is not null
            || (info.Exists && (info.Attributes & FileAttributes.ReparsePoint) != 0);
    }

    private static bool TryWriteFileOwnerOnly(string path, string content, bool force, out string? error)
    {
        if (IsSymlinkOrReparsePoint(path))
        {
            error = $"Configuration file '{path}' must not be a symbolic link or reparse point.";
            return false;
        }

        var directory = Path.GetDirectoryName(path);
        if (string.IsNullOrWhiteSpace(directory))
        {
            directory = Directory.GetCurrentDirectory();
        }

        string? tempPath = Path.Combine(directory, $".{Path.GetFileName(path)}.{Guid.NewGuid():N}.tmp");
        try
        {
            var options = new FileStreamOptions
            {
                Mode = FileMode.CreateNew,
                Access = FileAccess.Write,
                Share = FileShare.None,
            };
            if (!OperatingSystem.IsWindows())
            {
                options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
            }

            var bytes = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false).GetBytes(content);
            using (var stream = new FileStream(tempPath, options))
            {
                stream.Write(bytes, 0, bytes.Length);
                stream.Flush(flushToDisk: true);
            }

            if (IsSymlinkOrReparsePoint(path))
            {
                error = $"Configuration file '{path}' must not be a symbolic link or reparse point.";
                return false;
            }

            if (!force && File.Exists(path))
            {
                error = $"Configuration file '{path}' already exists. Pass --force to overwrite it.";
                return false;
            }

            File.Move(tempPath, path, overwrite: force);
            tempPath = null;
            error = null;
            return true;
        }
        catch (IOException ex) when (!force && (File.Exists(path) || IsSymlinkOrReparsePoint(path)))
        {
            error = $"Configuration file '{path}' already exists or is a symbolic link. Pass --force to overwrite regular files. ({ex.Message})";
            return false;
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
                catch (IOException)
                {
                }
                catch (UnauthorizedAccessException)
                {
                }
            }
        }
    }
}
