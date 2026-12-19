using System.Net;
using System.Text;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;
using NSubstitute;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Primitives;
using Noe.Web.Blazor;
using Noe.Web.Blazor.Adapters;
using Noe.Web.Blazor.State;
using Noe.Web.Endpoints;
using Noe.Web.Projections;
using Noe.Web.Pty;
using Noe.Web.Push;
using Noe.Web.Realtime;
using Noe.Web.Streaming;

namespace Noe.Web.Tests.Streaming;

/// <summary>
/// A WebApplication on TestServer wired for Blazor Interactive Server, SignalR realtime, and command/API endpoints.
/// </summary>
internal sealed class AppTestHost : IAsyncDisposable
{
    private AppTestHost(WebApplication app) => App = app;

    public WebApplication App { get; }
    public HttpClient Client { get; private set; } = null!;
    public IServiceProvider Services => App.Services;
    public InMemoryNoeEventStream Events => App.Services.GetRequiredService<InMemoryNoeEventStream>();

    /// <summary>
    /// An identity authority confirming Mario's <paramref name="role"/> in the seeded workspace. Outside the loopback demo
    /// a signed-in request is only granted a role an authority confirmed; claims alone get <c>503</c>.
    /// </summary>
    internal static IIdentitySessionService MembershipAuthority(WorkspaceRole role = WorkspaceRole.Owner)
    {
        var sessions = Substitute.For<IIdentitySessionService>();
        sessions.ListMembersAsync(Arg.Any<Principal>(), SeededIds.Workspace, Arg.Any<CancellationToken>())
            .Returns(_ => ValueTask.FromResult(NoeResult<IReadOnlyList<WorkspaceMember>>.Success(
                [new WorkspaceMember(SeededIds.Workspace, SeededIds.UserMario, role, null, DateTimeOffset.UtcNow)])));
        return sessions;
    }

    public static async Task<AppTestHost> StartAsync(
        Action<IServiceCollection>? configure = null,
        Action<HttpContext>? prepare = null,
        bool demo = true,
        bool mapBrowserEndpoints = false,
        string? webRoot = null)
    {
        WebApplicationBuilder builder = webRoot is null
            ? WebApplication.CreateBuilder()
            : WebApplication.CreateBuilder(new WebApplicationOptions { WebRootPath = webRoot });
        builder.WebHost.UseTestServer();
        builder.Logging.ClearProviders();

        builder.Services.AddRazorComponents().AddInteractiveServerComponents();
        builder.Services.AddNoeWebCore(o =>
        {
            o.AllowAnonymousLocalViewer = demo;
            o.LocalWorkspaceId = SeededIds.Workspace.Value;
            o.LocalUserId = SeededIds.UserMario.Value;
            o.RendererPoolSize = 2;
            o.KeepaliveInterval = TimeSpan.FromSeconds(30);
        });
        builder.Services.AddNoeSeededProjections();
        builder.Services.TryAddSingleton<INoeRichProjectionReader>(static sp =>
            sp.GetRequiredService<SeededNoeProjectionReader>());
        builder.Services.AddNoeInMemoryEventStream();
        builder.Services.AddNoeWebStreaming();
        builder.Services.AddNoeRealtime();
        builder.Services.AddNoeBlazorUi();
        builder.Services.TryAddScoped<INoeBlazorViewerAccessor, NoeCircuitViewerAccessor>();

        configure?.Invoke(builder.Services);
        WebApplication app = builder.Build();
        app.Use((context, next) =>
        {
            context.Connection.RemoteIpAddress = IPAddress.Loopback;
            prepare?.Invoke(context);
            return next(context);
        });
        app.UseAntiforgery();
        app.MapNoeWebCore();
        app.MapNoeAppPagesAndCommands();
        app.MapNoeVersionEndpoints();
        app.MapNoeRealtimeHub();
        app.MapRazorComponents<App>().AddInteractiveServerRenderMode();
        if (mapBrowserEndpoints)
        {
            app.MapNoePushEndpoints();
            app.MapNoePtyEndpoints();
        }

        await app.StartAsync();

        var host = new AppTestHost(app);
        host.Client = app.GetTestClient();
        return host;
    }

    public Task<HttpResponseMessage> PostJsonAsync(string url, string json, params (string Name, string Value)[] headers)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, url)
        {
            Content = new StringContent(json, Encoding.UTF8, "application/json"),
        };
        foreach (var (name, value) in headers)
            request.Headers.TryAddWithoutValidation(name, value);
        return Client.SendAsync(request);
    }

    public static async Task WaitUntilAsync(Func<bool> condition, string because, TimeSpan? timeout = null)
    {
        DateTime deadline = DateTime.UtcNow + (timeout ?? TimeSpan.FromSeconds(10));
        while (!condition())
        {
            if (DateTime.UtcNow > deadline)
                Assert.Fail($"Timed out waiting until {because}.");
            await Task.Delay(10);
        }
    }

    public async ValueTask DisposeAsync()
    {
        Client.Dispose();
        await App.StopAsync();
        await App.DisposeAsync();
    }
}
