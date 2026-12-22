using Noe.Host.Agents;
using XenoAtom.CommandLine;

namespace Noe.Host.Cli.Core;

/// <summary><c>noe runner</c>: serve one agent turn's repository work on this machine for a Noe server.</summary>
internal static class RunnerCommandBuilder
{
    public static Command Build(NoeCliContext context, CancellationToken ct)
    {
        string? directory = null;
        var command = new Command("runner", "Run an agent turn's file and Git work for a Noe server, over standard input and output.")
        {
            new CommandUsage(),
            { "data-dir=", "Runner data {DIR} with runner-projects.json.", value => directory = value },
            new HelpOption(),
        };
        command.Add(async (_, _) =>
        {
            // Standard output carries the protocol, so nothing else may write there.
            await using var input = Console.OpenStandardInput();
            await using var output = Console.OpenStandardOutput();
            return await AgentRunner.ServeAsync(input, output, context.ResolveDataDir(directory), ct);
        });
        return command;
    }
}
