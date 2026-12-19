using Microsoft.Extensions.Options;
using Noe.Contracts.Policy;
using Noe.Host.Config;
using Noe.Identity.Sessions;
using XenoAtom.CommandLine;

namespace Noe.Host.Cli.Core;

internal static class AuthCommandBuilder
{
    public static Command Build(NoeCliContext context, CancellationToken ct) =>
        new("auth", "Manage local Noe accounts.")
        {
            new CommandUsage(),
            Subcommand("create-owner", "Create the first owner and workspace.", context, ct),
            Subcommand("bootstrap-code", "Print a single-use desktop code valid for 60 seconds.", context, ct),
            Subcommand("reset-passphrase", "Replace a passphrase and revoke sessions and desktop codes.", context, ct),
            new HelpOption(),
            (run, _) =>
            {
                run.Error.WriteLine("Choose create-owner, bootstrap-code or reset-passphrase.");
                return ValueTask.FromResult(NoeCliExitCodes.UsageOrValidation);
            },
        };

    private static Command Subcommand(string name, string description, NoeCliContext context, CancellationToken ct)
    {
        string? handle = null, file = null, directory = null, workspace = null;
        var command = new Command(name, description)
        {
            new CommandUsage(),
            { "handle=", "Local account {HANDLE}.", value => handle = value },
            { "data-dir=", "Node data {DIR}.", value => directory = value },
        };
        if (name != "bootstrap-code")
            command.Add("passphrase-file=", "Read the new passphrase from {PATH}.", value => file = value);
        if (name == "create-owner")
            command.Add("workspace=", "First workspace {NAME}.", value => workspace = value);
        command.Add(new HelpOption());
        command.Add(async (run, _) =>
        {
            int Fail(string message)
            {
                run.Error.WriteLine(message);
                return NoeCliExitCodes.UsageOrValidation;
            }

            if (string.IsNullOrWhiteSpace(handle))
                return Fail("Specify --handle.");
            if (name != "bootstrap-code" && string.IsNullOrWhiteSpace(file))
                return Fail("Specify --passphrase-file.");

            try
            {
                var root = directory is not null || context.DefaultDataDir is not null
                    ? context.ResolveDataDir(directory)
                    : context.CreateConfigLoader().Load(context.DefaultConfigPath).GetValidConfigOrThrow().Node.DataDir;
                var path = Path.Combine(root, "identity.json");
                if (name != "create-owner" && !File.Exists(path))
                    return Fail("Identity store not found.");
                var store = new SharedJsonIdentityStore(path);
                var service = new IdentitySessionService(store, Options.Create(new IdentitySessionOptions()), context.TimeProvider);
                var user = handle.Trim();
                if (name == "bootstrap-code")
                {
                    var found = await store.ExecuteAsync(tx => tx.FindUserByHandle(user), ct);
                    if (found is null)
                        return Fail("User not found.");
                    var code = await service.MintBootstrapCodeAsync(found.Account.UserId, ct: ct);
                    if (!code.IsSuccess)
                        return Fail(code.Error.Message);
                    run.Out.WriteLine(code.Value.Code);
                    return NoeCliExitCodes.Success;
                }

                var passphrase = (await File.ReadAllTextAsync(file!, ct)).TrimEnd('\r', '\n').AsMemory();
                if (name == "create-owner")
                {
                    var created = await service.CreateFirstOwnerAsync(user, user, workspace ?? "My workspace", passphrase, ct);
                    if (!created.IsSuccess)
                        return Fail(created.Error.Message);
                    run.Out.WriteLine("Owner and workspace created.");
                }
                else
                {
                    var reset = await service.ResetPassphraseAsync(new Principal(PrincipalKind.System), user, passphrase, ct);
                    if (!reset.IsSuccess)
                        return Fail(reset.Error.Message);
                    run.Out.WriteLine("Passphrase reset. Previous sessions and desktop codes revoked.");
                }
                return NoeCliExitCodes.Success;
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidDataException
                or System.Text.Json.JsonException or NoeConfigException or ArgumentException)
            {
                run.Error.WriteLine("Could not complete account operation. Check configuration, data directory and file permissions.");
                return NoeCliExitCodes.Error;
            }
        });
        return command;
    }
}
