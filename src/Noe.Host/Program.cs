using System.Runtime.InteropServices;
using Noe.Host.Hosting;

// A provider CLI starts this program to learn Noe's tools. Answer without starting a node.
if (args is [Noe.Host.Agents.Providers.CliFunctions.Verb, var toolsFile, .. var mode])
    return await Noe.Host.Agents.Providers.CliFunctions.ServeAsync(toolsFile, mode is ["answer"], Console.In, Console.Out);

// The first Ctrl+C / SIGTERM requests a graceful stop; a second Ctrl+C terminates the process.
using var shutdown = new CancellationTokenSource();
ConsoleCancelEventHandler onCancelKeyPress = (_, e) =>
{
    if (shutdown.IsCancellationRequested)
    {
        return;
    }

    e.Cancel = true;
    shutdown.Cancel();
};
Console.CancelKeyPress += onCancelKeyPress;

try
{
    using var sigterm = PosixSignalRegistration.Create(PosixSignal.SIGTERM, context =>
    {
        context.Cancel = true;
        shutdown.Cancel();
    });

    return await NoeUnifiedCli.RunAsync(args, cancellationToken: shutdown.Token);
}
finally
{
    Console.CancelKeyPress -= onCancelKeyPress;
}

public partial class Program;
