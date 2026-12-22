using System.Net.WebSockets;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Sandboxes;
using Noe.Host.Agents.Providers;
using Noe.Host.Hosting;
using Noe.Primitives;
using Noe.Sandboxes.Agent37;
using Noe.Web.Endpoints;
using Noe.Web.Fleet;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents.Servers;

public static class ServerEndpoints
{
    /// <summary>The worker program inside this installation. A development build has none.</summary>
    internal static string PackageFile => Path.Combine(AppContext.BaseDirectory, "worker", "noe-worker.tar.gz");

    /// <summary>
    /// Places every model call and project file tool on connected servers. A model client that is already registered
    /// (tests) is kept.
    /// </summary>
    public static IServiceCollection AddNoeServers(this IServiceCollection services)
    {
        services.TryAddSingleton(_ => NativeCliOptions.FromEnvironment());
        services.TryAddSingleton(sp => new ServerPool(null, sp.GetService<TimeProvider>(), sp.GetService<ILogger<ServerPool>>()));
        services.TryAddEnumerable(ServiceDescriptor.Singleton<INoeShutdownHook, CloseServersHook>());
        services.TryAddSingleton<IThreadServers>(sp => sp.GetRequiredService<ServerPool>());
        services.TryAddSingleton<IProjectFileRunner>(sp => new ServerFileTools(sp.GetRequiredService<ServerPool>()));
        services.TryAddSingleton(sp =>
        {
            var homes = sp.GetRequiredService<NativeCliAccountHomes>();
            var options = sp.GetRequiredService<NativeCliOptions>();
            var codex = sp.GetRequiredService<CodexModelDiscovery>();
            return new ServerCredentials(homes, new ClaudeSignInRenewal(homes, options).RenewAsync,
                // Reading the plan limits makes the CLI renew an old sign-in. It calls no model.
                (workspace, account, ct) => codex.ReadRateLimitsAsync(workspace, ct, account), sp.GetService<TimeProvider>(),
                sp.GetService<ILogger<ServerPool>>(),
                (workspace, account, ct) => NativeCliExecutableResolver.Resolve(options, NativeCliKind.Antigravity) is { } executable
                    ? AntigravityWorkspaceRateLimits.RenewSignInAsync(executable, homes.Home(workspace, NativeCliKind.Antigravity, account), options, ct)
                    : Task.CompletedTask);
        });
        services.TryAddSingleton<INoeModelClient>(sp => new ServerModelClient(sp.GetRequiredService<ServerPool>(),
            sp.GetRequiredService<ServerCredentials>(), sp.GetService<ClaudeWorkspaceRateLimits>()));
        return services;
    }

    /// <summary>Runs after the hook that suspends the running turns.</summary>
    private sealed class CloseServersHook(ServerPool pool) : INoeShutdownHook
    {
        public ValueTask OnShutdownAsync(CancellationToken cancellationToken)
        {
            pool.Close();
            return ValueTask.CompletedTask;
        }
    }

    /// <summary>Starts more servers on Agent 37 while the connected ones are full.</summary>
    public static IServiceCollection AddNoeAgent37Servers(this IServiceCollection services, string dataFolder, string node) =>
        services.AddHostedService(sp => new Agent37Servers(sp.GetRequiredService<ServerPool>(),
            sp.GetRequiredService<Agent37ManagementClient>(), sp.GetRequiredService<Agent37ClientOptions>(),
            sp.GetRequiredService<ISandboxBudgetService>(), node, Path.GetDirectoryName(PackageFile)!,
            Path.Combine(dataFolder, "agent37-worker.json"), NoeBuildVersion.Current,
            time: sp.GetService<TimeProvider>(), logger: sp.GetService<ILogger<Agent37Servers>>()));

    public static void MapNoeServerEndpoints(this IEndpointRouteBuilder app)
    {
        if (app.ServiceProvider.GetService<IServiceProviderIsService>()?.IsService(typeof(ServerPool)) != true) return;
        app.Map(ServerProtocol.SocketPath, ConnectAsync);
        app.MapMethods(ServerProtocol.PackagePath, ["GET", "HEAD"], Package);
    }

    private static async Task ConnectAsync(HttpContext http, ServerPool pool)
    {
        if (Authenticate(http) is not { } machine)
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
        await pool.RunAsync(new(machine.WorkspaceId, machine.Id, machine.Name), socket, pool.Closing);
    }

    private static IResult Package(HttpContext http)
    {
        if (Authenticate(http) is null) return Results.Unauthorized();
        http.Response.Headers.CacheControl = "no-store";
        http.Response.Headers[ServerProtocol.VersionHeader] = NoeBuildVersion.Current;
        return File.Exists(PackageFile) ? Results.File(PackageFile, "application/gzip") : Results.NotFound();
    }

    private static FleetReporterIdentity? Authenticate(HttpContext http)
    {
        var headers = http.Request.Headers;
        return headers.ContainsKey("Origin") || headers.ContainsKey("Sec-Fetch-Site") || headers.ContainsKey("Cookie")
            ? null : FleetMachine.Authenticate(http);
    }
}
