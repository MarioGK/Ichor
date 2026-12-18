using Noe.Host.Config;
using XenoAtom.CommandLine;

namespace Noe.Host.Cli.Core;

internal static class JoinCommandBuilder
{
    public static Command Build(CoreCliServices services, CancellationToken cancellationToken)
    {
        var context = services.Context;
        string? tokenArg = null;
        var tokenStdin = false;
        string? anchorArg = null;
        string? roleArg = null;
        string? nameArg = null;
        string? dataDirArg = null;
        string? configArg = null;
        var json = false;

        return new Command("join", "Enroll this node into an existing Noe mesh.")
        {
            new CommandUsage(),
            "",
            "Options:",
            { "token=", "Enrollment invite or setup {TOKEN} (prefer --token-stdin).", v => tokenArg = v },
            { "token-stdin", "Read enrollment token from standard input (recommended).", v => tokenStdin = v is not null },
            { "anchor=", "Anchor {URL} (e.g. https://noe.example.dev:8443).", v => anchorArg = v },
            { "role=", "Node {ROLE}: desktop | worker | sandbox (default: desktop).", v => roleArg = v },
            { "name=", "Node {LABEL} DNS name (defaults to sanitized host name).", v => nameArg = v },
            { "data-dir=", "Node data {DIR} (defaults to NOE_HOME or ~/.noe).", v => dataDirArg = v },
            { "config=", "Destination {PATH} for noe.toml.", v => configArg = v },
            { "json", "Output result as JSON.", v => json = v is not null },
            new HelpOption(),
            async (runCtx, _) =>
            {
                cancellationToken.ThrowIfCancellationRequested();
                return await ExecuteAsync(
                    services,
                    runCtx.Out,
                    runCtx.Error,
                    tokenArg,
                    tokenStdin,
                    anchorArg,
                    roleArg,
                    nameArg,
                    dataDirArg,
                    configArg,
                    json,
                    cancellationToken);
            },
        };
    }

    private static async Task<int> ExecuteAsync(
        CoreCliServices services,
        TextWriter output,
        TextWriter error,
        string? tokenArg,
        bool tokenStdin,
        string? anchorArg,
        string? roleArg,
        string? nameArg,
        string? dataDirArg,
        string? configArg,
        bool json,
        CancellationToken cancellationToken)
    {
        var context = services.Context;
        if (tokenArg is not null && tokenStdin)
        {
            error.WriteLine("Specify either --token-stdin or --token, not both.");
            return NoeCliExitCodes.UsageOrValidation;
        }

        string? rawToken;
        if (tokenStdin)
        {
            rawToken = (await context.In.ReadToEndAsync(cancellationToken)).Trim();
        }
        else if (tokenArg is not null)
        {
            error.WriteLine("Warning: passing --token on the command line may expose it in process listings and shell history; prefer --token-stdin.");
            rawToken = tokenArg.Trim();
        }
        else
        {
            error.WriteLine("An enrollment token is required. Pass --token-stdin (recommended) or --token <token>.");
            return NoeCliExitCodes.UsageOrValidation;
        }

        if (string.IsNullOrWhiteSpace(rawToken))
        {
            error.WriteLine("Enrollment token must not be empty.");
            return NoeCliExitCodes.UsageOrValidation;
        }

        if (anchorArg is not null)
        {
            if (!CoreCliValidation.IsValidHttpUrl(anchorArg.Trim()))
            {
                error.WriteLine($"Invalid --anchor URL '{anchorArg}'. Expected an absolute http:// or https:// URL.");
                return NoeCliExitCodes.UsageOrValidation;
            }
        }

        if (!CoreCliValidation.TryParseJoinRole(roleArg, out var role, out var roleError))
        {
            error.WriteLine(roleError);
            return NoeCliExitCodes.UsageOrValidation;
        }

        var nodeName = string.IsNullOrWhiteSpace(nameArg) ? NoeNodeConfig.DefaultNodeName() : nameArg.Trim();
        if (!CoreCliValidation.IsValidDnsLabel(nodeName))
        {
            error.WriteLine($"Invalid node label '{nodeName}'. Use 1-63 lowercase letters, digits, or '-', not starting or ending with '-'.");
            return NoeCliExitCodes.UsageOrValidation;
        }

        var dataDir = context.ResolveDataDir(dataDirArg);
        var configPath = context.ResolveConfigPath(configArg, dataDirArg);
        var request = new JoinRequest(
            Token: rawToken,
            AnchorUrl: anchorArg?.Trim(),
            Role: role,
            NodeName: nodeName,
            DataDir: dataDir,
            ConfigPath: configPath,
            FromStdin: tokenStdin);

        var result = await services.JoinCoordinator.JoinAsync(request, cancellationToken);
        var safeMessage = ScrubToken(result.Message, rawToken);

        var dto = new JoinOutput(
            Success: result.Success,
            PeerId: result.PeerId?.Value,
            NodeName: result.NodeName,
            Role: NoeTomlNames.NodeRole.Name(result.Role),
            AnchorUrl: result.AnchorUrl,
            ConfigPath: result.ConfigPath,
            DataDir: result.DataDir,
            Message: safeMessage,
            ErrorCode: result.ErrorCode);

        if (json)
        {
            CoreCliOutput.WriteJson(output, dto, CoreCliJsonContext.Default.JoinOutput);
        }
        else if (result.Success)
        {
            output.WriteLine($"Joined Noe mesh as '{dto.NodeName}' ({dto.Role}).");
            if (dto.PeerId is not null)
            {
                output.WriteLine($"Peer ID:  {dto.PeerId}");
            }

            if (dto.AnchorUrl is not null)
            {
                output.WriteLine($"Anchor:   {dto.AnchorUrl}");
            }

            output.WriteLine($"Config:   {dto.ConfigPath}");
            if (!string.IsNullOrWhiteSpace(safeMessage))
            {
                output.WriteLine(safeMessage);
            }
        }
        else
        {
            error.WriteLine(string.IsNullOrWhiteSpace(safeMessage) ? "Join failed." : safeMessage);
        }

        return result.Success ? NoeCliExitCodes.Success : NoeCliExitCodes.Error;
    }

    private static string ScrubToken(string message, string rawToken)
    {
        if (string.IsNullOrEmpty(message) || string.IsNullOrEmpty(rawToken))
        {
            return message;
        }

        return message.Replace(rawToken, "<redacted>", StringComparison.Ordinal);
    }
}
