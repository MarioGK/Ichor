using System.Runtime.InteropServices;
using Noe.Host.Hosting;

// The first Ctrl+C / SIGTERM requests a graceful stop; a second Ctrl+C terminates the process.
var shutdown = new CancellationTokenSource();
Console.CancelKeyPress += (_, e) =>
{
    if (shutdown.IsCancellationRequested)
    {
        return;
    }

    e.Cancel = true;
    shutdown.Cancel();
};

using var sigterm = PosixSignalRegistration.Create(PosixSignal.SIGTERM, context =>
{
    context.Cancel = true;
    shutdown.Cancel();
});

return await NoeUnifiedCli.RunAsync(args, cancellationToken: shutdown.Token);

public partial class Program;
