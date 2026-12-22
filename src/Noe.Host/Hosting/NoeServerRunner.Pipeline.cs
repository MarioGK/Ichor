using Microsoft.AspNetCore.Hosting.StaticWebAssets;
using Microsoft.AspNetCore.StaticFiles;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Primitives;
using Noe.Abstractions.Ui;
using Noe.GitHub.Ingress;
using Noe.Host.Agents.Servers;
using Noe.Host.Cli.Diagnostics;
using Noe.Web;
using Noe.Web.Assets;
using Noe.Web.Blazor;
using Noe.Web.Blazor.Adapters;
using Noe.Web.Blazor.State;
using Noe.Web.Endpoints;
using Noe.Web.Fleet;
using Noe.Web.Middleware;
using Noe.Web.Projections;
using Noe.Web.Pty;
using Noe.Web.Push;
using Noe.Web.Realtime;
using Noe.Web.Streaming;
using Noe.Web.Voice;

namespace Noe.Host.Hosting;

public sealed partial class NoeServerRunner
{
    private static readonly string[] RootStaticAssetPrefixes =
        ["/css/", "/js/", "/fonts/", "/icons/", "/vendor/", "/favicon.ico", "/manifest.webmanifest", "/sw.js", "/offline.html"];

    private const string WebStaticAssetsBase = "_content/Noe.Web";

    private static void AddInteractiveWeb(IServiceCollection services, string dataDir, bool isDemo)
    {
        const int maximumReceiveMessageSize = 4 * 1024 * 1024;
        services.AddRazorComponents().AddInteractiveServerComponents()
            .AddHubOptions(o => o.MaximumReceiveMessageSize = maximumReceiveMessageSize);
        services.AddSignalR(o => o.MaximumReceiveMessageSize = maximumReceiveMessageSize);
        services.AddAntiforgery();
        services.AddNoeWebCore(o =>
        {
            o.AllowAnonymousLocalViewer = isDemo;
            if (isDemo)
            {
                o.LocalWorkspaceId = SeededIds.Workspace.Value;
                o.LocalUserId = SeededIds.UserMario.Value;
            }
        });
        services.Configure<NoeWebStreamingOptions>(o =>
        {
            o.ResolveSurface = MapSurface;
            o.DemoBotReplies = isDemo;
        });
        services.AddSingleton<NoeDemoState>();
        services.AddSingleton<NoeStreamPublisher>();
        services.AddNoeBlazorUi();
        services.AddSingleton<NoeStylesheetBundleHolder>();
        services.AddNoeRealtime(o =>
        {
            o.HubPath = NoeRealtimeHub.DefaultPath;
            // The publisher already flushes tails every 40 ms. Merging pairs halves the renders and still reads as live text.
            o.CoalesceWindow = TimeSpan.FromMilliseconds(80);
        });
        services.AddScoped<INoeBlazorViewerAccessor, NoeCircuitViewerAccessor>();
        services.AddNoeWebVoice(dataDir);
    }

    private static void MapPipeline(WebApplication app, bool mapGitHubWebhook)
    {
        var isService = app.Services.GetRequiredService<IServiceProviderIsService>();
        EndLiveConnectionsWhileStopping(app);
        app.UseNoeHostGuards(o => o.ResolveSurface = MapSurface);
        app.UseNoeHttpContextUserBridge();
        app.UseWebSockets();
        UseStaticAssets(app);
        app.UseAntiforgery();
        app.MapNoeVersionEndpoints();
        app.MapNoeRealtimeHub();
        app.MapNoeWorkboardEndpoints();
        if (isService.IsService(typeof(INoeProjectThreadTreeService)))
            app.MapNoeProjectThreadTreeEndpoints();
        app.MapNoeBotIntelligenceEndpoints();
        // Team subscriptions require a signed-in user. Demo has no team store and must reject these requests
        // before minimal APIs attempt to bind an unregistered service as a request body.
        if (isService.IsService(typeof(INoeTeamSubscriptionService)))
            app.MapNoeTeamSubscriptionEndpoints();
        else
            app.MapMethods("/api/teams/{**path}", ["GET", "POST", "PUT", "DELETE"], () => Results.Unauthorized());
        if (isService.IsService(typeof(FleetTelemetryService)))
        {
            app.MapNoeFleetEndpoints();
            app.MapNoeServerEndpoints();
        }
        else
            app.MapMethods("/api/fleet/{**path}", ["GET", "POST"], () => Results.Unauthorized());
        app.MapNoeVoiceEndpoints();
        app.MapNoeAuthEndpoints();
        app.MapNoeAppPagesAndCommands();
        app.MapNoePushEndpoints();
        app.MapNoePtyEndpoints();
        app.MapNoeDiagnosticsEndpoints();
        app.MapRazorComponents<Noe.Web.Blazor.App>().AddInteractiveServerRenderMode();
        // The interactive router handles unknown links. Direct browser visits also need a usable 404.
        app.MapFallback((HttpContext context) =>
        {
            var request = context.Request;
            if (HttpMethods.IsGet(request.Method) && !request.Path.StartsWithSegments("/api") &&
                !request.Path.StartsWithSegments("/cmd") && !request.Path.StartsWithSegments("/auth") &&
                request.GetTypedHeaders().Accept?.Any(a => a.MediaType.Value == "text/html" && a.Quality != 0) == true)
                return (IResult)new Microsoft.AspNetCore.Http.HttpResults.RazorComponentResult<Noe.Web.Blazor.MissingRoute>
                    { StatusCode = StatusCodes.Status404NotFound };
            return Results.NotFound();
        });
        if (mapGitHubWebhook)
        {
            app.MapNoeGitHubWebhook();
        }
    }

    /// <summary>
    /// SignalR closes its connections once, when the shutdown starts, and Kestrel then waits for all of them up to the
    /// whole shutdown timeout. So a tab that connects again right away, or a sleeping device that never answers the
    /// close, would delay every deployment. New connections are refused and the remaining ones cut after a second.
    /// </summary>
    private static void EndLiveConnectionsWhileStopping(WebApplication app)
    {
        var stopping = app.Lifetime.ApplicationStopping;
        app.Use(async (context, next) =>
        {
            var path = context.Request.Path;
            if (!path.StartsWithSegments("/_blazor") && !path.StartsWithSegments(NoeRealtimeHub.DefaultPath) && !path.StartsWithSegments("/ws"))
            {
                await next(context);
                return;
            }
            if (stopping.IsCancellationRequested)
            {
                context.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
                context.Response.Headers.Connection = "close";
                return;
            }
            using var ended = new CancellationTokenSource();
            using var registration = stopping.Register(() => _ = CutAsync(context, ended.Token));
            try { await next(context); }
            finally { await ended.CancelAsync(); }
        });

        static async Task CutAsync(HttpContext context, CancellationToken ended)
        {
            await Task.Delay(TimeSpan.FromSeconds(1), ended).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
            if (!ended.IsCancellationRequested) context.Abort();
        }
    }

    /// <summary>
    /// Serves the <c>Noe.Web</c> static web assets. <see cref="StaticAssetsEndpointRouteBuilderExtensions.MapStaticAssets"/>
    /// serves the fingerprinted <c>_content/Noe.Web/*</c> routes; the shell links the un-prefixed root paths
    /// (<c>/css/*</c>, <c>/js/*</c>, <c>/fonts/*</c>, <c>/icons/*</c>, <c>/vendor/*</c> and the PWA files), which are served from
    /// the same files. Outside Development a build-output run reads the static web assets runtime manifest itself.
    /// </summary>
    private static void UseStaticAssets(WebApplication app)
    {
        if (!app.Environment.IsDevelopment() && ResolveStaticWebAssetsRuntimeManifest(app) is { } runtimeManifest)
        {
            if (string.IsNullOrEmpty(app.Configuration[WebHostDefaults.StaticWebAssetsKey]))
            {
                app.Configuration[WebHostDefaults.StaticWebAssetsKey] = runtimeManifest;
            }
            StaticWebAssetsLoader.UseStaticWebAssets(app.Environment, app.Configuration);
        }

        var contentTypes = new FileExtensionContentTypeProvider();
        contentTypes.Mappings[".js"] = "application/javascript";
        contentTypes.Mappings[".css"] = "text/css";
        contentTypes.Mappings[".ttf"] = "font/ttf";
        contentTypes.Mappings[".ts"] = "text/plain";
        contentTypes.Mappings[".wasm"] = "application/wasm";
        contentTypes.Mappings[".webmanifest"] = "application/manifest+json";
        var aliases = new RootAliasFileProvider(app.Environment.WebRootFileProvider, WebStaticAssetsBase, RootStaticAssetPrefixes);
        app.UseStaticFiles(new StaticFileOptions
        {
            ContentTypeProvider = contentTypes,
            FileProvider = aliases,
            OnPrepareResponse = static file =>
            {
                var path = file.Context.Request.Path;
                var headers = file.Context.Response.Headers;
                headers.CacheControl = StaticCacheControl(path);
                if (path.Equals("/sw.js", StringComparison.Ordinal))
                {
                    headers["Service-Worker-Allowed"] = "/";
                    headers["X-Content-Type-Options"] = "nosniff";
                }
                else if (path.Equals("/manifest.webmanifest", StringComparison.Ordinal))
                {
                    headers["X-Content-Type-Options"] = "nosniff";
                }
            },
        });

        // Development links each sheet, so an edit shows on the next reload.
        if (!app.Environment.IsDevelopment())
        {
            var webRoot = app.Environment.WebRootFileProvider;
            app.Services.GetRequiredService<NoeStylesheetBundleHolder>().Bundle = NoeStylesheetBundle.TryCreate(path =>
                path.StartsWith("/_content/", StringComparison.Ordinal) ? webRoot.GetFileInfo(path) : aliases.GetFileInfo(path));
        }
        app.MapNoeStylesheetBundle();

        // The vendored license has no extension for the static-file MIME lookup.
        const string licensePath = "/vendor/monaco/LICENSE";
        app.MapMethods(licensePath, ["GET", "HEAD"], () =>
        {
            var license = aliases.GetFileInfo(licensePath);
            return license.Exists ? Results.Stream(license.CreateReadStream(), "text/plain") : Results.NotFound();
        });

        var manifest = ResolveStaticWebAssetsEndpointsManifest(app);
        if (manifest is not null)
        {
            app.MapStaticAssets(manifest);
        }
    }

    /// <summary>
    /// These URLs carry no version, so scripts and styles must be revalidated (a cheap 304). Without a policy browsers guess a
    /// lifetime, and a deploy can then run old scripts against new markup. Fonts never change under the same name.
    /// </summary>
    internal static string StaticCacheControl(PathString path) =>
        path.StartsWithSegments("/fonts") ? "public, max-age=2592000"
        : path.StartsWithSegments("/icons") ? "public, max-age=86400"
        : path.StartsWithSegments("/js/wterm") ? "public, max-age=86400"
        : path.StartsWithSegments("/vendor") ? "public, max-age=3600"
        : "no-cache";

    private static string? ResolveStaticWebAssetsRuntimeManifest(WebApplication app)
    {
        var configured = app.Configuration[WebHostDefaults.StaticWebAssetsKey];
        if (!string.IsNullOrEmpty(configured) && File.Exists(configured))
        {
            return configured;
        }

        string appManifest = Path.Combine(AppContext.BaseDirectory, $"{app.Environment.ApplicationName}.staticwebassets.runtime.json");
        if (File.Exists(appManifest))
        {
            return appManifest;
        }

        string hostManifest = Path.Combine(AppContext.BaseDirectory, "noe.staticwebassets.runtime.json");
        return File.Exists(hostManifest) ? hostManifest : null;
    }

    private static string? ResolveStaticWebAssetsEndpointsManifest(WebApplication app)
    {
        string appManifest = Path.Combine(AppContext.BaseDirectory, $"{app.Environment.ApplicationName}.staticwebassets.endpoints.json");
        if (File.Exists(appManifest))
        {
            return appManifest;
        }

        string hostManifest = Path.Combine(AppContext.BaseDirectory, "noe.staticwebassets.endpoints.json");
        return File.Exists(hostManifest) ? hostManifest : null;
    }

    /// <summary>
    /// Serves a fixed set of root paths (<c>/css/*</c>, <c>/sw.js</c>, ...) from <paramref name="basePath"/> of an inner
    /// provider. Any other path is not found, so nothing else under the web root becomes reachable.
    /// </summary>
    private sealed class RootAliasFileProvider(IFileProvider inner, string basePath, string[] prefixes) : IFileProvider
    {
        public IFileInfo GetFileInfo(string subpath) =>
            TryMap(subpath, out var mapped) ? inner.GetFileInfo(mapped) : new NotFoundFileInfo(subpath);

        public IDirectoryContents GetDirectoryContents(string subpath) => NotFoundDirectoryContents.Singleton;

        public IChangeToken Watch(string filter) => NullChangeToken.Singleton;

        private bool TryMap(string subpath, out string mapped)
        {
            mapped = string.Empty;
            if (string.IsNullOrEmpty(subpath) || subpath.Contains("..", StringComparison.Ordinal) || subpath.Contains('\\'))
            {
                return false;
            }

            var path = subpath.StartsWith('/') ? subpath : "/" + subpath;
            foreach (var prefix in prefixes)
            {
                var match = prefix.EndsWith('/')
                    ? path.StartsWith(prefix, StringComparison.Ordinal) && path.Length > prefix.Length
                    : string.Equals(path, prefix, StringComparison.Ordinal);
                if (match)
                {
                    // The stylesheet uses family directories. Also accept the flat font URLs.
                    if (path.EndsWith(".woff2", StringComparison.Ordinal) && path.LastIndexOf('/') == "/fonts".Length)
                    {
                        if (path.StartsWith("/fonts/jetbrains-mono-", StringComparison.Ordinal))
                            path = path.Insert("/fonts/".Length, "jetbrains-mono/");
                        else if (path.StartsWith("/fonts/instrument-sans-", StringComparison.Ordinal))
                            path = path.Insert("/fonts/".Length, "instrument-sans/");
                    }
                    mapped = basePath + path;
                    return true;
                }
            }

            return false;
        }
    }
}
