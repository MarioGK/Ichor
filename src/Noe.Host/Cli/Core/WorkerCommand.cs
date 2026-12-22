using System.Net.WebSockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Noe.Host.Agents.Servers;
using Noe.Web.Endpoints;
using XenoAtom.CommandLine;

namespace Noe.Host.Cli.Core;

internal static class WorkerCommandBuilder
{
    /// <summary>The key a coordinator must present when it connects to a worker that listens.</summary>
    internal const string TokenVariable = "NOE_WORKER_TOKEN";
    internal const string TokenHeader = "X-Noe-Token";
    internal const string ListenPath = "/worker";
    private static readonly TimeSpan DrainLimit = TimeSpan.FromMinutes(30);

    /// <summary>Work waits while no server is connected, so a worker returns within seconds of a coordinator restart.</summary>
    private const double MaxRetrySeconds = 2;

    /// <summary>A refused key needs a person, so it is tried less often.</summary>
    private const double RefusedRetrySeconds = 30;

    public static Command Build(NoeCliContext context, CancellationToken cancellationToken)
    {
        string? url = null, keyFile = null, state = null, listen = null, repositories = null;
        return new Command("worker", "Run work for a Noe coordinator on this machine.")
        {
            new CommandUsage(),
            "",
            "Options:",
            { "url=", "Coordinator {URL}, for example https://noe.example.ts.net:18410.", v => url = v },
            { "key-file=", "{FILE} with this server's pairing key.", v => keyFile = v },
            { "listen=", $"Wait for the coordinator on this {{PORT}} instead. Needs {TokenVariable}.", v => listen = v },
            { "state=", "{DIR} for project copies. Safe to delete while stopped.", v => state = v },
            { "repositories=", "{DIR} with projects.json and the clones of the projects this server publishes. Can hold unpublished work.", v => repositories = v },
            new HelpOption(),
            async (run, _) =>
            {
                var home = context.UserHome ?? Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
                repositories ??= Path.Combine(context.GetEnvironmentVariable("XDG_DATA_HOME") is { Length: > 0 } data ? data
                    : Path.Combine(home, ".local", "share"), "noe-worker");
                state ??= Path.Combine(context.GetEnvironmentVariable("XDG_STATE_HOME") is { Length: > 0 } root ? root
                    : Path.Combine(home, ".local", "state"), "noe-worker");
                using var logs = LoggerFactory.Create(b => b.AddSimpleConsole(o => o.SingleLine = true).SetMinimumLevel(LogLevel.Information));
                var logger = logs.CreateLogger("noe-worker");
                var worker = new WorkerRuntime(state, repositories, version: NoeBuildVersion.Current, logger: logger);
                using var stop = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
                using var term = PosixSignalRegistration.Create(PosixSignal.SIGTERM, signal =>
                {
                    signal.Cancel = true;
                    logger.LogInformation("Finishing {Calls} running calls before stopping", worker.RunningCalls);
                    worker.Drain();
                    stop.CancelAfter(DrainLimit);
                });
                var cleaning = worker.CleanLoopAsync(stop.Token);

                if (listen is not null)
                {
                    if (!int.TryParse(listen, out var port) || port is < 1 or > 65535 ||
                        context.GetEnvironmentVariable(TokenVariable) is not { Length: >= 32 } token)
                    {
                        run.Error.WriteLine($"--listen needs a valid port and a {TokenVariable} of at least 32 characters.");
                        return 2;
                    }
                    await ListenAsync(worker, port, token, stop.Token);
                    return 0;
                }
                if (!Uri.TryCreate(url, UriKind.Absolute, out var target) || target.Scheme is not ("http" or "https") ||
                    keyFile is null || !File.Exists(keyFile))
                {
                    run.Error.WriteLine("--url and an existing --key-file are required.");
                    return 2;
                }
                await DialAsync(worker, target, (await File.ReadAllTextAsync(keyFile, stop.Token)).Trim(), logger, stop.Token);
                return 0;
            },
        };
    }

    internal static async Task DialAsync(WorkerRuntime worker, Uri url, string key, ILogger logger, CancellationToken ct)
    {
        var address = new UriBuilder(url) { Scheme = url.Scheme == "https" ? "wss" : "ws", Path = ServerProtocol.SocketPath }.Uri;
        var delay = 0.25;
        string? problem = null;
        while (!ct.IsCancellationRequested && !worker.Draining)
        {
            using var socket = new ClientWebSocket();
            socket.Options.SetRequestHeader("Authorization", "Bearer " + key);
            socket.Options.KeepAliveInterval = ServerLink.KeepAliveInterval;
            socket.Options.KeepAliveTimeout = ServerLink.KeepAliveTimeout;
            socket.Options.CollectHttpResponseDetails = true;
            var refused = false;
            try
            {
                using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
                timeout.CancelAfter(TimeSpan.FromSeconds(15));
                await socket.ConnectAsync(address, timeout.Token);
                logger.LogInformation("Connected to {Host}", url.Host);
                problem = null;
                var since = Environment.TickCount64;
                await worker.ServeAsync(socket, ct);
                if (Environment.TickCount64 - since > 30_000) delay = 0.25;
                if (!worker.Draining) logger.LogInformation("Disconnected. Connecting again");
            }
            catch (Exception ex) when (ex is WebSocketException or IOException or HttpRequestException or OperationCanceledException or
                InvalidDataException or System.Text.Json.JsonException)
            {
                if (ct.IsCancellationRequested) return;
                refused = socket.HttpStatusCode is System.Net.HttpStatusCode.Unauthorized or System.Net.HttpStatusCode.Forbidden;
                // The same problem repeats every few seconds during a restart. One line is enough.
                if (problem != ex.Message) logger.LogWarning("Could not connect to {Host}: {Reason}", url.Host, ex.Message);
                problem = ex.Message;
            }
            if (worker.Draining) return;
            // Jitter keeps the servers from connecting at the same instant.
            var wait = TimeSpan.FromSeconds((refused ? RefusedRetrySeconds : delay) * (0.75 + Random.Shared.NextDouble() / 2));
            await Task.Delay(wait, ct).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
            delay = Math.Min(MaxRetrySeconds, delay * 2);
        }
    }

    internal static async Task ListenAsync(WorkerRuntime worker, int port, string token, CancellationToken ct)
    {
        var builder = WebApplication.CreateSlimBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.ConfigureKestrel(k => k.ListenAnyIP(port));
        await using var app = builder.Build();
        app.UseWebSockets();
        app.MapGet("/_noe/livez", () => Results.Ok());
        app.Map(ListenPath, async (HttpContext http) =>
        {
            var given = Encoding.UTF8.GetBytes(http.Request.Headers[TokenHeader].ToString());
            if (!CryptographicOperations.FixedTimeEquals(SHA256.HashData(given), SHA256.HashData(Encoding.UTF8.GetBytes(token))))
            {
                http.Response.StatusCode = StatusCodes.Status401Unauthorized;
                return;
            }
            if (!http.WebSockets.IsWebSocketRequest)
            {
                http.Response.StatusCode = StatusCodes.Status426UpgradeRequired;
                return;
            }
            using var socket = await http.WebSockets.AcceptWebSocketAsync(new WebSocketAcceptContext
            {
                KeepAliveInterval = ServerLink.KeepAliveInterval, KeepAliveTimeout = ServerLink.KeepAliveTimeout,
            });
            await worker.ServeAsync(socket, ct);
        });
        await app.StartAsync(ct);
        while (!ct.IsCancellationRequested && !(worker.Draining && worker.RunningCalls == 0))
            await Task.Delay(TimeSpan.FromSeconds(1), ct).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        await app.StopAsync(CancellationToken.None);
    }
}
