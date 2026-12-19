using System.Buffers;
using System.Diagnostics.CodeAnalysis;
using System.Globalization;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Http.HttpResults;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Microsoft.Extensions.Primitives;
using Microsoft.Net.Http.Headers;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Sandboxes;
using Noe.Queues.Stream;
using Noe.Abstractions.Ui;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Data.Journals;
using Noe.Identity.Multiplayer;
using Noe.Identity.Sessions;
using Noe.Identity.Shares;
using Noe.Primitives;
using Noe.Secrets.Crypto;
using Noe.Secrets.Service;
using Noe.Web.Middleware;
using Noe.Web.Pages.Host;
using Noe.Web.Pages.Onboarding;
using Noe.Web.Pages.Pane;
using Noe.Web.Projections;
using Noe.Web.Projections.Live;
using Noe.Web.Sse;
using Noe.Web.Streaming;
using SameSiteMode = Microsoft.AspNetCore.Http.SameSiteMode;

namespace Noe.Web.Endpoints;

/// <summary>
/// U05 application endpoints: full-page SSR routes, their <c>/frag/*</c> Datastar twins, <c>/cmd/*</c> mutations,
/// the share snapshot page and a few utilities. The base transport (<c>/sse/app</c>, <c>/cmd/ui/*</c>,
/// <c>/_noe/livez</c>, <c>/_noe/readyz</c>) is mapped by <see cref="NoeWebEndpoints.MapNoeWebCore"/>.
/// </summary>
public static partial class NoeAppEndpoints
{
    public const string AuditExportPattern = "/api/audit/export.jsonl";
    public const string AnalyticsCsvExportPattern = "/api/analytics/export.csv";
    public const string AnalyticsJsonlExportPattern = "/api/analytics/export.jsonl";
    public const string CsvContentType = "text/csv; charset=utf-8";
    public const string BootstrapPattern = "/auth/bootstrap";
    public const string NdjsonContentType = "application/x-ndjson";
    public const string DeviceCookieName = "noe_device";

    private const int MaxMessageChars = 32_000;
    private const int MaxAnswerChars = 8_000;
    private const int MaxClientCommandIdLength = 128;
    private const int MaxBootstrapBodyBytes = 4 * 1024;
    private const int MaxInlineCssBytes = 1024 * 1024;
    private const int AuditExportLimit = 10_000;
    private const int MaxSnapshotNameLength = 64;
    private static readonly TimeSpan AnalyticsExportWindow = TimeSpan.FromDays(14);

    /// <summary>Full-page SSR routes (each has a <c>/frag</c> twin that patches <c>#main</c>).</summary>
    private static readonly string[] PagePatterns =
    [
        "/",
        "/needs-you",
        "/p/{slug}",
        "/p/{slug}/t/{threadId}",
        "/p/{slug}/pane/{tab}",
        "/sandboxes",
        "/recoverability",
        "/events",
        "/events/debugger",
        "/settings",
        "/settings/{tab}",
        "/analytics",
        "/audit",
        "/onboarding",
    ];

    private static readonly string[] MainFragmentPatterns =
    [
        "/frag/home",
        "/frag/p/{slug}",
        "/frag/p/{slug}/t/{threadId}",
        "/frag/sandboxes",
        "/frag/recoverability",
        "/frag/events",
        "/frag/events/debugger",
        "/frag/settings",
        "/frag/settings/{tab}",
        "/frag/analytics",
        "/frag/audit",
        "/frag/onboarding",
    ];

    /// <summary>
    /// Maps every U05 route. Requires <c>AddRazorComponents()</c>, <c>AddNoeWebCore(...)</c>,
    /// <see cref="NoeWebStreamingServiceCollectionExtensions.AddNoeWebStreaming"/>, an <c>IEventStream</c> and an
    /// <c>INoeProjectionReader</c>. Literal <c>/cmd/*</c> routes mapped elsewhere (<c>/cmd/ui/*</c>, push) win over
    /// the <c>/cmd/{**path}</c> fallback by route precedence.
    /// </summary>
    public static IEndpointRouteBuilder MapNoeAppPagesAndCommands(this IEndpointRouteBuilder endpoints)
    {
        ArgumentNullException.ThrowIfNull(endpoints);

        foreach (string pattern in PagePatterns)
            endpoints.MapGet(pattern, static context => RenderPageAsync(context)).WithDisplayName("Noe page " + pattern);

        endpoints.MapMethods("/favicon.ico", ["GET", "HEAD"], static (HttpContext context) =>
        {
            var env = context.RequestServices.GetService<IWebHostEnvironment>();
            if (env is not null)
            {
                var icon = env.WebRootFileProvider.GetFileInfo("_content/Noe.Web/icons/icon.svg");
                if (!icon.Exists)
                    icon = env.WebRootFileProvider.GetFileInfo("icons/icon.svg");
                if (icon.Exists)
                    return Results.Stream(icon.CreateReadStream(), "image/svg+xml");
            }
            return Results.NoContent();
        });
        endpoints.MapMethods("/s/{token}", ["GET", "HEAD"], RenderSharedSnapshotAsync).WithDisplayName("Noe share snapshot");

        foreach (string pattern in MainFragmentPatterns)
            endpoints.MapGet(pattern, static context => RenderMainFragmentAsync(context)).WithDisplayName("Noe fragment " + pattern);

        endpoints.MapGet("/frag/p/{slug}/pane/{tab}", static context => RenderPaneFragmentAsync(context)).WithDisplayName("Noe fragment pane");
        endpoints.MapGet("/frag/threads/{threadId}/history", static context => RenderHistoryAsync(context));
        endpoints.MapGet("/frag/threads/{threadId}/subagents", static context => RenderPaneFragmentAsync(context));
        endpoints.MapGet("/frag/diff/{powId}", static context => RenderPaneFragmentAsync(context));
        endpoints.MapGet("/frag/needs-you", static context => RenderNeedsYouFragmentAsync(context)).WithDisplayName("Noe fragment needs-you");
        endpoints.MapGet("/frag/palette", static context => RenderPaletteFragmentAsync(context)).WithDisplayName("Noe fragment palette");

        endpoints.MapGet("/api/search", SearchAsync);
        MapCommands(endpoints);
        if (endpoints.ServiceProvider.GetService<LiveWorkspaceMutator>() is not null)
            MapLiveCommands(endpoints);

        endpoints.MapGet(AuditExportPattern, static context => ExportAuditAsync(context)).WithDisplayName("Noe audit export");
        endpoints.MapGet(AnalyticsCsvExportPattern, static context => ExportAnalyticsAsync(context, csv: true)).WithDisplayName("Noe analytics export (CSV)");
        endpoints.MapGet(AnalyticsJsonlExportPattern, static context => ExportAnalyticsAsync(context, csv: false)).WithDisplayName("Noe analytics export (JSONL)");
        endpoints.MapPost("/upload/attachments", static context => UploadAsync(context)).WithDisplayName("Noe upload (attachments)");
        endpoints.MapPost("/api/uploads", static context => UploadAsync(context)).WithDisplayName("Noe upload");
        endpoints.MapGet(BootstrapPattern, static context => WriteBootstrapPageAsync(context)).WithDisplayName("Noe bootstrap page");
        endpoints.MapPost(BootstrapPattern, static context => ExchangeBootstrapCodeAsync(context)).WithDisplayName("Noe bootstrap exchange");

        return endpoints;
    }

    // ---- full pages --------------------------------------------------------------------------------------------

    private static async Task RenderPageAsync(HttpContext context)
    {
        HttpRequest request = context.Request;
        if (!NoeAppRoute.TryParse(request.Path.Value, request.QueryString.Value, out NoeAppRoute route))
        {
            await WritePlainAsync(context, StatusCodes.Status404NotFound, "Not found").ConfigureAwait(false);
            return;
        }

        IServiceProvider services = context.RequestServices;
        if (await ResolveViewerAsync(context).ConfigureAwait(false) is not { } viewer)
            return;

        ApplyThemeSelection(context);
        NoeAppViewComposer composer = services.GetRequiredService<NoeAppViewComposer>();
        string cid = NoeConnectionIds.New();
        NoeAppPageModel page = await composer.ComposePageAsync(route, viewer, cid, context.RequestAborted).ConfigureAwait(false);

        if (composer.Reader is SqliteNoeProjectionReader live)
            page = page with { Main = await live.WithLiveDetailsAsync(page.Main, viewer, context.RequestAborted) };

        // The diff component exposes a cancelable event. Let Datastar own the submission
        // so the response can morph the summary outside the component's shadow root.
        var overlays = page.Overlays;
        page = page with { Overlays = builder =>
        {
            builder.AddContent(0, overlays);
            builder.OpenElement(1, "span");
            builder.AddAttribute(2, "hidden", true);
            builder.AddAttribute(3, "data-on:noe-triage__window__prevent",
                "@post('/cmd/findings/' + encodeURIComponent(evt.detail.findingId) + '/triage', " +
                "{payload:{status:evt.detail.status,clientCommandId:evt.detail.clientCommandId}})");
            builder.CloseElement();
        } };

        // The tab's SSE connection (/sse/app?cid=) starts focused on what this page shows (scoped to this viewer).
        services.GetRequiredService<NoeTabRouteRegistry>().Record(viewer.UserId, cid, route, page.Main.ProjectId, page.Main.ThreadId);

        ApplyPageHeaders(context.Response);
        var result = new RazorComponentResult<AppPageHost>(new Dictionary<string, object?> { [nameof(AppPageHost.Page)] = page })
        {
            StatusCode = page.Main.StatusCode,
        };
        await result.ExecuteAsync(context).ConfigureAwait(false);
    }

    private static async Task RenderSharedSnapshotAsync(HttpContext context)
    {
        IHeaderDictionary headers = context.Response.Headers;
        foreach (KeyValuePair<string, string> header in ShareSnapshotSecurityHeaders.GetHeaders())
            headers[header.Key] = header.Value;

        IServiceProvider services = context.RequestServices;
        CancellationToken ct = context.RequestAborted;
        INoeProjectionReader reader = services.GetRequiredService<INoeProjectionReader>();
        DateTimeOffset now = services.GetRequiredService<TimeProvider>().GetUtcNow();

        ShareSnapshotProjection? snapshot = null;
        int status = StatusCodes.Status404NotFound;
        string token = context.Request.RouteValues["token"] as string ?? string.Empty;
        var service = services.GetService<IShareSnapshotService>();
        // Only the host can say which listener accepted a request (a remote address cannot). Live shares therefore need an
        // explicit ResolveSurface classification; an unclassified request is treated as public (private-only shares stay hidden).
        NoeRequestSurface? surface = services.GetRequiredService<IOptions<NoeWebStreamingOptions>>().Value.ResolveSurface?.Invoke(context);
        bool publicListener = surface is not (NoeRequestSurface.Private or NoeRequestSurface.Loopback);
        bool demo = surface is not NoeRequestSurface.Public && services.GetRequiredService<NoeSseViewerResolver>().IsDemo(context);
        if (demo && (token == "demo" || service is null) && ResolveShareId(token) is { } snapshotId)
        {
            snapshot = await reader.GetShareSnapshotAsync(snapshotId, ct).ConfigureAwait(false);
        }
        else if (service is not null)
        {
            var resolved = await service.ResolveAsync(token, publicListener, ct).ConfigureAwait(false);
            if (resolved.IsSuccess && resolved.Value is { RevokedAt: null } record
                && (record.ExpiresAt is null || record.ExpiresAt > now) && (!publicListener || record.PublicRoute))
            {
                var contentStore = services.GetService<IShareSnapshotContentStore>();
                FrozenShareSnapshotContent? content = service is ShareSnapshotService shares
                    ? await shares.GetFrozenContentAsync(record, ct).ConfigureAwait(false)
                    : contentStore is null ? null : await contentStore.GetAsync(record.FrozenHtmlRef, ct).ConfigureAwait(false);
                if (content is not null && content.SnapshotId == record.SnapshotId && content.WorkspaceId == record.WorkspaceId
                    && content.ContentDigest == record.ContentDigest)
                {
                    context.Response.ContentType = "text/html; charset=utf-8";
                    if (!HttpMethods.IsHead(context.Request.Method))
                    {
                        // Keep the verified, redacted content frozen. Only the presentation layer
                        // adds the same local typefaces as the Razor snapshot.
                        string html = content.FrozenHtml;
                        int head = html.IndexOf("</head>", StringComparison.OrdinalIgnoreCase);
                        if (head >= 0 && services.GetService<IWebHostEnvironment>()?.WebRootFileProvider is { } files
                            && await ReadInlineCssAsync(files, "/css/tokens.css", ct).ConfigureAwait(false) is { } tokens)
                        {
                            const string fonts = "body{font-family:var(--noe-font-sans)}pre,code{font-family:var(--noe-font-mono)}";
                            if (Encoding.UTF8.GetByteCount(tokens) + fonts.Length < MaxInlineCssBytes)
                                html = html.Insert(head, $"<style>{tokens}{fonts}</style>");
                        }
                        await context.Response.WriteAsync(html, ct).ConfigureAwait(false);
                    }
                    return;
                }
                if (contentStore is null && service is not ShareSnapshotService && reader is not SeededNoeProjectionReader
                    && await reader.GetShareSnapshotAsync(record.SnapshotId, ct).ConfigureAwait(false) is { } projection
                    && projection.WorkspaceId == record.WorkspaceId)
                    snapshot = projection;
            }
        }

        if (snapshot is not null)
        {
            bool live = !snapshot.Revoked && (snapshot.ExpiresAt is null || snapshot.ExpiresAt > now);
            status = live ? StatusCodes.Status200OK : StatusCodes.Status410Gone;
            if (!live)
                snapshot = null;
        }

        if (HttpMethods.IsHead(context.Request.Method))
        {
            context.Response.StatusCode = status;
            context.Response.ContentType = "text/html; charset=utf-8";
            return;
        }

        string? projectSlug = null;
        string? accent = null;
        if (snapshot is not null)
        {
            ShellProjection shell = await reader.GetShellAsync(snapshot.WorkspaceId, ct).ConfigureAwait(false);
            if (shell.Sidebar.Projects.FirstOrDefault(p => p.ProjectId == snapshot.ProjectId) is { } project)
            {
                projectSlug = project.Slug;
                accent = project.AccentColor;
            }
        }

        var result = new RazorComponentResult<SharedSnapshotPage>(new Dictionary<string, object?>
        {
            [nameof(SharedSnapshotPage.Snapshot)] = snapshot,
            [nameof(SharedSnapshotPage.ProjectSlug)] = projectSlug,
            [nameof(SharedSnapshotPage.AccentHex)] = accent,
            [nameof(SharedSnapshotPage.Theme)] = NoeThemeSelection.Resolve(context.Request),
            [nameof(SharedSnapshotPage.Stylesheets)] = await SnapshotStylesheetsAsync(services, ct).ConfigureAwait(false),
        })
        {
            StatusCode = status,
        };
        await result.ExecuteAsync(context).ConfigureAwait(false);
    }

    private static ShareSnapshotId? ResolveShareId(string? token)
    {
        if (string.Equals(token, "demo", StringComparison.Ordinal))
            return SeededIds.DemoShareSnapshot;

        return token is { Length: > 0 and <= 128 } && ShareSnapshotId.TryParse(token, out ShareSnapshotId id) ? id : null;
    }

    /// <summary>The snapshot CSP forbids external stylesheets, so the CSS is inlined when the web root has it.</summary>
    private static async ValueTask<IReadOnlyList<SharedSnapshotPage.Stylesheet>> SnapshotStylesheetsAsync(IServiceProvider services, CancellationToken ct)
    {
        IFileProvider? files = services.GetService<IWebHostEnvironment>()?.WebRootFileProvider;
        string[] hrefs = ["/css/tokens.css", "/css/noe.css"];
        var sheets = new List<SharedSnapshotPage.Stylesheet>();
        int remaining = MaxInlineCssBytes;
        foreach (string href in hrefs)
        {
            string css = files is null ? "" : await ReadInlineCssAsync(files, href, ct).ConfigureAwait(false) ?? "";
            int bytes = Encoding.UTF8.GetByteCount(css);
            if (bytes > remaining) continue;
            remaining -= bytes;
            // An empty style avoids falling back to a stylesheet link blocked by the sandbox.
            sheets.Add(new(href, css));
        }
        return sheets;
    }

    private static IFileInfo SnapshotAsset(IFileProvider files, string relative)
    {
        IFileInfo file = files.GetFileInfo(relative);
        return file.Exists && !file.IsDirectory ? file : files.GetFileInfo("_content/Noe.Web/" + relative);
    }

    [GeneratedRegex(@"@font-face\s*\{[^{}]*\}", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex FontFaceRule();

    private static async Task<string> EmbedFontsAsync(IFileProvider files, string css, CancellationToken ct)
    {
        var urls = new Dictionary<string, string>();
        foreach (string family in new[] { "instrument-sans", "jetbrains-mono" })
        {
            string path = $"fonts/{family}/{family}-latin-wght-normal.woff2";
            IFileInfo font = SnapshotAsset(files, path);
            if (!font.Exists || font.IsDirectory || font.Length is <= 0 or > 128 * 1024) continue;
            await using var stream = font.CreateReadStream();
            byte[] bytes = new byte[font.Length];
            await stream.ReadExactlyAsync(bytes, ct).ConfigureAwait(false);
            urls.Add("/" + path, "data:font/woff2;base64," + Convert.ToBase64String(bytes));
        }
        return FontFaceRule().Replace(css, m =>
        {
            foreach (var (path, url) in urls)
                if (m.Value.Contains(path, StringComparison.Ordinal))
                    return m.Value.Replace(path, url, StringComparison.Ordinal);
            return "";
        });
    }

    private static async ValueTask<string?> ReadInlineCssAsync(IFileProvider files, string href, CancellationToken ct)
    {
        IFileInfo file = SnapshotAsset(files, href.TrimStart('/'));
        if (!file.Exists || file.IsDirectory || file.Length is <= 0 or > MaxInlineCssBytes)
            return null;

        Stream stream = file.CreateReadStream();
        await using (stream.ConfigureAwait(false))
        {
            using var text = new StreamReader(stream, Encoding.UTF8);
            string css = await text.ReadToEndAsync(ct).ConfigureAwait(false);

            // Never let stylesheet text close the <style> element it is inlined into.
            if (css.Contains("</", StringComparison.Ordinal)) return null;
            return href == "/css/tokens.css" && css.Contains("@font-face", StringComparison.OrdinalIgnoreCase)
                ? await EmbedFontsAsync(files, css, ct).ConfigureAwait(false) : css;
        }
    }

    // ---- /frag/* ------------------------------------------------------------------------------------------------

    private static async Task RenderMainFragmentAsync(HttpContext context)
    {
        HttpRequest request = context.Request;
        if (!NoeAppRoute.TryParse(request.Path.Value, request.QueryString.Value, out NoeAppRoute route))
        {
            await WritePlainAsync(context, StatusCodes.Status404NotFound, "Not found").ConfigureAwait(false);
            return;
        }

        if (await ResolveViewerAsync(context).ConfigureAwait(false) is not { } viewer)
            return;

        IServiceProvider services = context.RequestServices;
        NoeAppViewComposer composer = services.GetRequiredService<NoeAppViewComposer>();
        NoeMainModel main = await composer.ComposeMainAsync(route, viewer, context.RequestAborted).ConfigureAwait(false);

        if (composer.Reader is SqliteNoeProjectionReader live)
            main = await live.WithLiveDetailsAsync(main, viewer, context.RequestAborted);
        string? cid = request.Query["cid"];
        if (NoeConnectionIds.IsValid(cid))
            services.GetRequiredService<NoeTabRouteRegistry>().Record(viewer.UserId, cid, route, main.ProjectId, main.ThreadId);

        // Navigation swaps in a fresh <main> (Replace): a morph would keep the previous thread's stream island and
        // composer, which carry data-ignore-morph.
        await DatastarFragmentResult.Create()
            .PatchComponent<MainRegion>(MainParameters(main, composer.CurrentStreamHead()), "#main", PatchMode.Replace)
            .ExecuteAsync(context)
            .ConfigureAwait(false);
    }

    private static async Task RenderHistoryAsync(HttpContext context)
    {
        if (await ResolveViewerAsync(context).ConfigureAwait(false) is not { } viewer)
            return;
        HttpRequest request = context.Request;
        INoeProjectionReader reader = context.RequestServices.GetRequiredService<INoeProjectionReader>();
        if (!ThreadId.TryParse(request.RouteValues["threadId"] as string, out var id)
            || await FindThreadProjectAsync(reader, viewer.WorkspaceId, id, context.RequestAborted).ConfigureAwait(false) is not { } project)
        {
            context.Response.StatusCode = 404;
            return;
        }
        long? before = null;
        int limit = 50;
        if (request.Query.TryGetValue("before", out var cursor))
        {
            if (!long.TryParse(cursor, NumberStyles.None, CultureInfo.InvariantCulture, out long seq) || seq <= 0)
            {
                context.Response.StatusCode = 400;
                return;
            }
            before = seq;
        }
        if (request.Query.TryGetValue("limit", out var count)
            && !int.TryParse(count, NumberStyles.None, CultureInfo.InvariantCulture, out limit))
        {
            context.Response.StatusCode = 400;
            return;
        }
        limit = Math.Clamp(limit, 1, 100);
        var chat = await reader.GetChatPageAsync(project.ProjectId, id, before, limit, context.RequestAborted).ConfigureAwait(false);
        if (chat is null)
        {
            context.Response.StatusCode = 404;
            return;
        }
        // Scope every selector to the requested thread (and to the pane or the main conversation), so a response that
        // lands after the tab navigated elsewhere matches nothing instead of prepending into another thread's #messages.
        bool pane = string.Equals(request.Query["target"], "pane", StringComparison.Ordinal);
        string history = CssString($"/frag/threads/{Uri.EscapeDataString(id.Value)}/history");
        string container = pane
            ? $"#pane [role=\"feed\"][data-thread-id={CssString(id.Value)}]"
            : $"noe-stream-scroll[thread-id={CssString(id.Value)}] #messages";
        string loadEarlier = (pane ? "#pane" : container) + $" button[data-on\\:click*={history}]";
        await DatastarFragmentResult.Create()
            .PatchElements(string.Empty, loadEarlier, PatchMode.Remove)
            .PatchComponent<FragmentHost>(HostParameters(NoeAppViewComposer.History(chat, limit, pane)), container, PatchMode.Prepend)
            .ExecuteAsync(context).ConfigureAwait(false);
    }

    /// <summary>A double-quoted CSS string: everything but ASCII letters, digits, <c>-</c> and <c>_</c> is hex-escaped.</summary>
    internal static string CssString(string value)
    {
        var builder = new StringBuilder(value.Length + 2).Append('"');
        // Escape whole code points: a surrogate pair escaped half by half would decode as two replacement characters.
        foreach (Rune rune in value.EnumerateRunes())
        {
            if (rune.IsAscii && (char.IsAsciiLetterOrDigit((char)rune.Value) || rune.Value is '-' or '_'))
                builder.Append((char)rune.Value);
            else
                builder.Append('\\').Append(rune.Value.ToString("x", CultureInfo.InvariantCulture)).Append(' ');
        }

        return builder.Append('"').ToString();
    }

    private static async Task RenderPaneFragmentAsync(HttpContext context)
    {
        if (await ResolveViewerAsync(context).ConfigureAwait(false) is not { } viewer)
            return;

        HttpRequest request = context.Request;
        string slug = request.RouteValues["slug"] as string ?? string.Empty;
        string? tab = request.RouteValues["tab"] as string;
        NoeAppViewComposer composer = context.RequestServices.GetRequiredService<NoeAppViewComposer>();
        string? selected = request.Query["threadId"];
        PowSummary? requestedPow = null;
        if (request.RouteValues["threadId"] is string threadId)
        {
            if (!ThreadId.TryParse(threadId, out var id)
                || await FindThreadProjectAsync(composer.Reader, viewer.WorkspaceId, id, context.RequestAborted).ConfigureAwait(false) is not { } project)
            {
                context.Response.StatusCode = 404;
                return;
            }
            (slug, tab, selected) = (project.Slug, SidePaneTabs.Subagents, threadId);
        }
        else if (request.RouteValues["powId"] is string raw)
        {
            if (!PowId.TryParse(raw, out var pow)
                || await FindPowAsync(composer.Reader, viewer.WorkspaceId, pow, context.RequestAborted).ConfigureAwait(false) is not { } found)
            {
                await WritePlainAsync(context, StatusCodes.Status404NotFound, "Proof of work not found").ConfigureAwait(false);
                return;
            }

            (slug, tab, selected, requestedPow) = (found.Project.Slug, SidePaneTabs.Diffs, found.Thread.Value, found.Pow);
        }
        RenderFragment? pane = composer.Reader is SqliteNoeProjectionReader live && tab is SidePaneTabs.Drive or SidePaneTabs.Library
            ? await live.DocumentPaneAsync(viewer, slug, selected, tab, request.Query["open"] == "1", context.RequestAborted)
            : await composer.ComposePaneAsync(
                slug,
                tab,
                selected,
                viewer,
                autoOpen: string.Equals(request.Query["open"], "1", StringComparison.Ordinal),
                context.RequestAborted,
                requestedPow)
            .ConfigureAwait(false);

        if (pane is null)
        {
            await WritePlainAsync(context, StatusCodes.Status404NotFound, "Project not found").ConfigureAwait(false);
            return;
        }

        await DatastarFragmentResult.Create()
            .PatchComponent<FragmentHost>(HostParameters(pane), "#pane", PatchMode.Outer)
            .ExecuteAsync(context)
            .ConfigureAwait(false);
    }

    private const int MaxPowLookupProjects = 64;
    private const int MaxPowLookupThreads = 256;

    /// <summary>
    /// Finds a proof of work in the viewer's workspace only: every project's main (Project Bot) thread and its specialist
    /// crew threads, matching both the thread's latest PoW and the revision its side pane holds. Bounded scan.
    /// </summary>
    private static async ValueTask<(ProjectBotSummary Project, ThreadId Thread, PowSummary Pow)?> FindPowAsync(
        INoeProjectionReader reader, WorkspaceId workspace, PowId pow, CancellationToken ct)
    {
        SidebarProjection sidebar = await reader.GetSidebarAsync(workspace, ct).ConfigureAwait(false);
        int scanned = 0;
        foreach (ProjectBotSummary project in sidebar.Projects.Take(MaxPowLookupProjects))
        {
            var pending = new Queue<ThreadId>([project.BotThreadId]);
            var seen = new HashSet<ThreadId>();
            while (pending.TryDequeue(out ThreadId thread) && scanned < MaxPowLookupThreads)
            {
                if (!seen.Add(thread))
                    continue;
                scanned++;
                ChatPageProjection? chat = await reader.GetChatPageAsync(project.ProjectId, thread, null, 1, ct).ConfigureAwait(false);
                if (chat is null || chat.ProjectId != project.ProjectId || chat.ThreadId != thread)
                    continue;
                if ((chat.LatestPow?.PowId == pow ? chat.LatestPow : chat.SidePane?.Pow?.PowId == pow ? chat.SidePane.Pow : null) is { } match)
                    return (project, thread, match);
                foreach (CrewMemberSummary member in chat.Crew)
                    pending.Enqueue(member.ThreadId);
            }
        }

        return null;
    }

    private static async Task RenderNeedsYouFragmentAsync(HttpContext context)
    {
        if (await ResolveViewerAsync(context).ConfigureAwait(false) is not { } viewer)
            return;

        // A drawer filter click carries the tab's cid: remember the validated selection for this viewer's tab, so live
        // Needs-you frames and fat morphs keep rendering the filter the user picked.
        string filter = NoeTabRouteRegistry.NormalizeFilter(context.Request.Query["filter"]);
        string? cid = context.Request.Query["cid"];
        if (NoeConnectionIds.IsValid(cid))
            context.RequestServices.GetRequiredService<NoeTabRouteRegistry>().SetNeedsYouFilter(cid, filter, viewer.UserId);
        else
            cid = null;

        NoeAppViewComposer composer = context.RequestServices.GetRequiredService<NoeAppViewComposer>();
        RenderFragment drawer = await composer
            .ComposeNeedsYouDrawerAsync(viewer, filter, open: true, preserveOpenState: false, cid, context.RequestAborted)
            .ConfigureAwait(false);

        await DatastarFragmentResult.Create()
            .PatchComponent<FragmentHost>(HostParameters(drawer), "#needs-you-drawer", PatchMode.Outer)
            .ExecuteAsync(context)
            .ConfigureAwait(false);
    }

    private static async Task RenderPaletteFragmentAsync(HttpContext context)
    {
        if (await ResolveViewerAsync(context).ConfigureAwait(false) is not { } viewer)
            return;

        NoeAppViewComposer composer = context.RequestServices.GetRequiredService<NoeAppViewComposer>();
        RenderFragment palette = await composer
            .ComposePaletteAsync(viewer.WorkspaceId, context.Request.Query["q"], open: true, context.RequestAborted)
            .ConfigureAwait(false);

        await DatastarFragmentResult.Create()
            .PatchComponent<FragmentHost>(HostParameters(palette), "#noe-palette", PatchMode.Outer)
            .ExecuteAsync(context)
            .ConfigureAwait(false);
    }

    private static async ValueTask<ViewerContext?> ResolveViewerAsync(HttpContext context)
    {
        IServiceProvider services = context.RequestServices;
        if (await ResolveAccessAsync(context).ConfigureAwait(false) is not { } access)
            return null;

        string theme = NoeThemeSelection.Resolve(context.Request);
        if (NoeThemeSelection.FromQuery(context.Request) is null && !context.Request.Cookies.ContainsKey(NoeThemeSelection.CookieName)
            && services.GetService<SqliteLiveWorkspaceStore>() is { } store)
        {
            using var db = store.Open();
            theme = db.Setting(access.WorkspaceId, "theme") ?? theme;
        }
        return services.GetRequiredService<NoeAppViewComposer>().CreateViewer(access, theme);
    }

    private static async ValueTask<NoeSseViewerResolver.Access?> ResolveAccessAsync(HttpContext context)
    {
        var resolver = context.RequestServices.GetRequiredService<NoeSseViewerResolver>();
        var (access, denial) = await resolver.EvaluateAccessAsync(context, context.RequestAborted).ConfigureAwait(false);
        if (access is null)
        {
            (int status, string code) = denial switch
            {
                NoeSseViewerResolver.AccessDenial.Unavailable => (StatusCodes.Status503ServiceUnavailable, "identity_unavailable"),
                NoeSseViewerResolver.AccessDenial.Forbidden => (StatusCodes.Status403Forbidden, "forbidden"),
                _ => (StatusCodes.Status401Unauthorized, "unauthenticated"),
            };
            await WriteJsonAsync(context, status, Json(w => w.WriteString("error", code))).ConfigureAwait(false);
        }
        if (access is not null)
            context.Items[typeof(SqliteNoeProjectionReader)] = access.Actor;
        return access;
    }

    private static ParameterView MainParameters(NoeMainModel main, long? rev) =>
        ParameterView.FromDictionary(new Dictionary<string, object?>
        {
            [nameof(MainRegion.ChildContent)] = main.Content,
            [nameof(MainRegion.Route)] = main.Route.PathAndQuery,
            [nameof(MainRegion.Rev)] = rev,
        });

    private static ParameterView HostParameters(RenderFragment content) =>
        ParameterView.FromDictionary(new Dictionary<string, object?> { [nameof(FragmentHost.ChildContent)] = content });

    // ---- /cmd/* -------------------------------------------------------------------------------------------------

    private delegate ValueTask<CommandReply> CommandHandler(CommandContext command);

    /// <param name="Refresh">For Datastar requests: re-render <c>#main</c> (morph) and the Needs-you drawer.</param>
    /// <param name="Navigate">For Datastar requests: swap <c>#main</c> to this route and update the URL.</param>
    /// <param name="ThemeCookie">A theme the command selected: the <c>noe_theme</c> cookie is (re-)issued with the reply.</param>
    private sealed record CommandReply(
        int StatusCode,
        string? BodyJson = null,
        bool Refresh = false,
        NoeAppRoute? Navigate = null,
        string? SignalsJson = null,
        string? Script = null,
        string? ThemeCookie = null)
    {
        public static CommandReply Accepted(bool refresh = true, string? bodyJson = null) => new(StatusCodes.Status202Accepted, bodyJson, refresh);

        public static CommandReply Error(int statusCode, string code) => new(statusCode, Json(w => w.WriteString("error", code)));

        public static CommandReply NotFound => Error(StatusCodes.Status404NotFound, "not_found");

        public static CommandReply Unavailable => Error(StatusCodes.Status503ServiceUnavailable, "unavailable");

        public bool IsSuccess => StatusCode is >= 200 and < 300;

        /// <summary>Everything a retry needs to receive the same response, including Datastar patches and cookies.</summary>
        public NoeDemoState.CommandOutcome ToOutcome() => new(StatusCode, BodyJson)
        {
            Refresh = Refresh,
            NavigatePathAndQuery = Navigate?.PathAndQuery,
            SignalsJson = SignalsJson,
            Script = Script,
            ThemeCookie = ThemeCookie,
        };

        public static CommandReply FromOutcome(NoeDemoState.CommandOutcome outcome)
        {
            NoeAppRoute? navigate = null;
            if (outcome.NavigatePathAndQuery is { } target)
            {
                int q = target.IndexOf('?', StringComparison.Ordinal);
                if (NoeAppRoute.TryParse(q < 0 ? target : target[..q], q < 0 ? null : target[q..], out NoeAppRoute route))
                    navigate = route;
            }

            return new(outcome.StatusCode, outcome.BodyJson, outcome.Refresh, navigate, outcome.SignalsJson, outcome.Script, outcome.ThemeCookie);
        }
    }

    private sealed class CommandContext(HttpContext http, ViewerContext viewer, NoeSseViewerResolver.Access access, CommandInput input, string? clientCommandId)
    {
        private Action<CommandReply>? _onCommit;

        /// <summary>The reply recorded by <see cref="Commit"/> once the command's state change was applied.</summary>
        public CommandReply? Committed { get; private set; }

        public HttpContext Http => http;
        public ViewerContext Viewer => viewer;
        public Principal Actor => access.Actor;
        public bool IsDemo => access.Demo;
        public CommandInput Input => input;
        public string? ClientCommandId => clientCommandId;
        public WorkspaceId WorkspaceId => viewer.WorkspaceId;
        public UserId UserId => viewer.UserId;
        public CancellationToken Ct => http.RequestAborted;
        public IServiceProvider Services => http.RequestServices;
        public INoeProjectionReader Reader => Services.GetRequiredService<INoeProjectionReader>();
        public LiveWorkspaceMutator? Live => IsDemo ? null : Services.GetService<LiveWorkspaceMutator>();
        public SqliteLiveWorkspaceStore Store => Services.GetRequiredService<SqliteLiveWorkspaceStore>();
        public ISeededDemoMutator? Mutator => Services.GetService<ISeededDemoMutator>();
        public NoeStreamPublisher Publisher => Services.GetRequiredService<NoeStreamPublisher>();
        public NoeDemoState Demo => Services.GetRequiredService<NoeDemoState>();
        public NoeProjectDirectory Projects => Services.GetRequiredService<NoeProjectDirectory>();

        public string? Route(string name) => http.Request.RouteValues[name] as string;

        public string? Query(string name)
        {
            string? value = http.Request.Query[name];
            return string.IsNullOrWhiteSpace(value) ? null : value;
        }

        public ValueTask<long> PublishAsync(string kind, string json, ProjectId? projectId = null, ThreadId? threadId = null) =>
            Publisher.PublishJsonAsync(kind, json, WorkspaceId, projectId, threadId, ct: Ct);

        public void OnCommit(Action<CommandReply> callback) => _onCommit = callback;

        /// <summary>
        /// Records the reply of a state change that has been applied, before anything that may fail or be cancelled runs:
        /// from here on a retry with the same idempotency key replays this reply instead of applying the change again.
        /// </summary>
        public CommandReply Commit(CommandReply reply)
        {
            if (Committed is null)
            {
                Committed = reply;
                _onCommit?.Invoke(reply);
            }

            return Committed;
        }

        /// <summary>
        /// <see cref="Commit"/>s <paramref name="reply"/>, then publishes on the host's lifetime token (a disconnecting
        /// client cannot cancel it). A failed publication is logged; it never un-commits the applied change.
        /// </summary>
        public async ValueTask<CommandReply> PublishCommittedAsync(CommandReply reply, Func<CancellationToken, ValueTask> publish)
        {
            CommandReply committed = Commit(reply);
            try
            {
                await publish(Publisher.ShutdownToken).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                Services.GetRequiredService<ILoggerFactory>().CreateLogger(typeof(NoeAppEndpoints).FullName!)
                    .LogWarning(ex, "A committed command's stream publication failed; viewers converge on their next re-render.");
            }

            return committed;
        }

        /// <summary>Publishes JSON on <paramref name="ct"/> (use inside <see cref="PublishCommittedAsync"/>).</summary>
        public ValueTask<long> PublishAsync(string kind, string json, CancellationToken ct, ProjectId? projectId = null, ThreadId? threadId = null) =>
            Publisher.PublishJsonAsync(kind, json, WorkspaceId, projectId, threadId, ct: ct);
    }

    internal static ValueTask<object?> GuardBrowserMutationAsync(EndpointFilterInvocationContext invocation, EndpointFilterDelegate next)
    {
        HttpContext context = invocation.HttpContext;
        HttpRequest request = context.Request;
        var options = GuardOptions(context.RequestServices);
        string origin = request.Headers.Origin.ToString();
        string site = request.Headers["Sec-Fetch-Site"].ToString();
        bool cookie = request.Cookies.ContainsKey(options.SessionCookieName)
            || request.Cookies.ContainsKey(NoeHostGuards.SessionCookieNameFor(true, options));
        // Header-authenticated API clients have no ambient browser credentials.
        if (context.GetNoeSession() is null && !context.IsNoeAnonymousDemo()
            && (cookie || origin.Length != 0 || site.Length != 0))
        {
            bool sameOrigin = origin.Length == 0
                || string.Equals(origin, $"{request.Scheme}://{request.Host}", StringComparison.OrdinalIgnoreCase);
            if (!sameOrigin || site is not ("" or "same-origin") || !NoeCommandRequest.HasAntiForgeryHeader(request))
                return ValueTask.FromResult<object?>(Results.StatusCode(StatusCodes.Status403Forbidden));
        }
        return next(invocation);
    }

    private static void MapCommands(IEndpointRouteBuilder endpoints)
    {
        Command(endpoints, "/cmd/threads/{threadId}/messages", PostMessageAsync, WorkspaceRole.Collaborator);
        Command(endpoints, "/cmd/threads/{threadId}/queue/{messageId}/discard", DiscardQueuedAsync, WorkspaceRole.Collaborator);
        Command(endpoints, "/cmd/threads/{threadId}/typing", TypingAsync, WorkspaceRole.Collaborator);
        Command(endpoints, "/cmd/threads/{threadId}/takeover", static c => TakeoverAsync(c, takeOver: true), WorkspaceRole.Collaborator);
        Command(endpoints, "/cmd/threads/{threadId}/handback", static c => TakeoverAsync(c, takeOver: false), WorkspaceRole.Collaborator);
        Command(endpoints, "/cmd/threads/{threadId}/compact", CompactAsync, WorkspaceRole.Collaborator);
        Command(endpoints, "/cmd/threads/{threadId}/settle", SettleThreadAsync, WorkspaceRole.Collaborator);
        Command(endpoints, "/cmd/snapshots/{snapshotName}/rebuild", RebuildSnapshotAsync);

        foreach (string action in (string[])["claim", "release", "answer", "approve", "dismiss"])
            Command(endpoints, "/cmd/needs-you/{requestId}/" + action, c => NeedsYouAsync(c, action), WorkspaceRole.Collaborator);

        Command(endpoints, "/cmd/findings/{findingId}/triage", TriageFindingAsync, WorkspaceRole.Collaborator);

        foreach (string action in (string[])["wake", "sleep", "evacuate", "delete"])
            Command(endpoints, "/cmd/sandboxes/{sandboxId}/" + action, c => SandboxAsync(c, action),
                action is "sleep" or "wake" ? WorkspaceRole.Collaborator : WorkspaceRole.Owner);

        Command(endpoints, "/cmd/backup/create", static c => AcknowledgeAsync(c, "backup.create"));
        Command(endpoints, "/cmd/backup/drill", static c => AcknowledgeAsync(c, "backup.drill"));
        Command(endpoints, "/cmd/ledger/reconcile", static c => ReconcileAsync(c, requireTile: false));
        Command(endpoints, "/cmd/ledger/resolve", static c => ReconcileAsync(c, requireTile: true), stepUp: true);
        Command(endpoints, "/cmd/recoverability/reconcile", static c => ReconcileAsync(c, requireTile: false));
        Command(endpoints, "/cmd/recoverability/resolve", static c => ReconcileAsync(c, requireTile: true), stepUp: true);
        Command(endpoints, "/cmd/events/dry-run", static c => AcknowledgeAsync(c, "events.dry_run", "deliveryId", "handlerId"), WorkspaceRole.Collaborator);
        Command(endpoints, "/cmd/events/replay", static c => AcknowledgeAsync(c, "events.replay", "deliveryId", "handlerId"));
        Command(endpoints, "/cmd/events/emit", static c => AcknowledgeAsync(c, "events.emit", "kind"), WorkspaceRole.Collaborator);
        Command(endpoints, "/cmd/webhooks/reconcile", static c => AcknowledgeAsync(c, "webhooks.reconcile"));
        Command(endpoints, "/cmd/drive/{slug}/save", DriveSaveAsync,
            endpoints.ServiceProvider.GetService<LiveWorkspaceMutator>() is null ? WorkspaceRole.Owner : WorkspaceRole.Collaborator);
        Command(endpoints, "/cmd/share/create", ShareCreateAsync, WorkspaceRole.Collaborator);
        Command(endpoints, "/cmd/share/revoke", ShareRevokeAsync);
        // secret.write: collaborators may store workspace secrets; the vault still keeps global/reserved rows admin-only.
        Command(endpoints, "/cmd/secrets", SecretSetAsync, WorkspaceRole.Collaborator);
        Command(endpoints, "/cmd/secrets/set", SecretSetAsync, WorkspaceRole.Collaborator);
        Command(endpoints, "/cmd/secrets/rotate", SecretRotateAsync, stepUp: true);
        Command(endpoints, "/cmd/secrets/{secretId}/delete", SecretDeleteAsync);
        Command(endpoints, "/cmd/secrets/delete", SecretDeleteAsync);
        Command(endpoints, "/cmd/secrets/request-fulfill", SecretRequestFulfillAsync, WorkspaceRole.Collaborator);
        Command(endpoints, "/cmd/workspace/invite", static c => AcknowledgeAsync(c, "workspace.invite", "role"));
        Command(endpoints, "/cmd/policy/freeze", static c => AcknowledgeAsync(c, "policy.freeze", "scope"));
        Command(endpoints, "/cmd/policy/unfreeze", static c => AcknowledgeAsync(c, "policy.unfreeze", "scope"), stepUp: true);
        Command(endpoints, "/cmd/checkpoints/{checkpointId}/rollback", CheckpointRollbackAsync);
        Command(endpoints, "/cmd/settings/theme", ThemeAsync, WorkspaceRole.Viewer);
        Command(endpoints, "/cmd/onboarding/{**step}", OnboardingAsync);

        Command(endpoints, "/cmd/{**path}", FallbackAsync, WorkspaceRole.Viewer);
    }

    // These commands already have UI controls, but no handler on this host.
    private static bool IsUnconfiguredCommand(string? path) =>
        (path ?? string.Empty).TrimEnd('/').ToLowerInvariant().Split('/') switch
        {
            ["workspace", "members", _, "role" or "remove"] or ["workspace", "invites", _, "revoke"]
                or ["workspace", "settings", "drive-approval"] or ["policy", "auto-merge", "toggle"]
                or ["share", _, "public-route"] or ["sandboxes", "create"] => true,
            ["mesh", "peers", "enroll"] or ["mesh", "peers", _, "revoke"] or ["mesh", "enroll" or "revoke"]
                or ["skills", "add" or "sync"] or ["skills", _, "approve" or "remove"]
                or ["mcp", "add" or "import"] or ["mcp", _, "auth" or "remove" or "sync"] => true,
            ["drive", _, "proposals", _, "approve" or "reject"] or ["library", _, _, "pin" or "share"]
                or ["threads", _, "swarm", "pause" or "cancel"] or ["sessions", _, "revoke"]
                or ["prs", _, "merge" or "update-branch" or "revert"] or ["events", "handlers", _, "approve" or "enable" or "disable"]
                or ["pty", "tickets" or "new" or "attach"] or ["push", "subscribe"] => true,
            _ => false,
        };

    // The demo acknowledges controls that exist in the UI (simulated); any other route is unknown, demo or not.
    private static ValueTask<CommandReply> FallbackAsync(CommandContext c) =>
        ValueTask.FromResult(!IsUnconfiguredCommand(c.Route("path")) ? CommandReply.NotFound
            : c.IsDemo ? CommandReply.Accepted(refresh: false, bodyJson: Json(static w => w.WriteString("status", "simulated")))
            : CommandReply.Unavailable);

    private static void Command(IEndpointRouteBuilder endpoints, string pattern, CommandHandler handler,
        WorkspaceRole minimum = WorkspaceRole.Owner, bool stepUp = false) =>
        endpoints.MapPost(pattern, context => RunCommandAsync(context, handler, minimum, stepUp))
            .WithDisplayName("Noe command " + pattern);

    private static async Task RunCommandAsync(HttpContext context, CommandHandler handler, WorkspaceRole minimum, bool stepUp)
    {
        HttpRequest request = context.Request;
        CancellationToken ct = context.RequestAborted;
        if (!NoeCommandRequest.HasAntiForgeryHeader(request))
        {
            await WriteJsonAsync(context, StatusCodes.Status403Forbidden, Json(static w => w.WriteString("error", "csrf"))).ConfigureAwait(false);
            return;
        }

        IServiceProvider services = context.RequestServices;
        if (await ResolveAccessAsync(context).ConfigureAwait(false) is not { } access)
            return;

        NoeAppViewComposer composer = services.GetRequiredService<NoeAppViewComposer>();
        ViewerContext viewer = composer.CreateViewer(access, NoeThemeSelection.Resolve(request));
        if (services.GetService<LiveWorkspaceMutator>() is not null && handler == SecretDeleteAsync)
            stepUp = true;
        if (handler == FallbackAsync && IsUnconfiguredCommand(request.RouteValues["path"] as string))
            minimum = WorkspaceRole.Owner;
        bool allowed = minimum switch
        {
            WorkspaceRole.Viewer => true,
            WorkspaceRole.Collaborator => viewer.Role is WorkspaceRole.Owner or WorkspaceRole.Collaborator,
            _ => viewer.Role == WorkspaceRole.Owner,
        };
        if (!allowed || (stepUp && !access.Demo && !viewer.StepUpActive))
        {
            await WriteJsonAsync(context, StatusCodes.Status403Forbidden,
                Json(w => w.WriteString("error", allowed ? "step_up_required" : "forbidden"))).ConfigureAwait(false);
            return;
        }

        NoeWebStreamingOptions options = services.GetRequiredService<IOptions<NoeWebStreamingOptions>>().Value;
        (CommandInput? input, int failure) = await CommandInput.ReadAsync(request, options.MaxCommandBodyBytes, ct).ConfigureAwait(false);
        if (input is null)
        {
            string code = failure == StatusCodes.Status413PayloadTooLarge ? "too_large" : "bad_request";
            await WriteJsonAsync(context, failure, Json(w => w.WriteString("error", code))).ConfigureAwait(false);
            return;
        }

        using (input)
        {
            string? commandId = input.Get("clientCommandId");
            if (string.IsNullOrWhiteSpace(commandId))
                commandId = request.Headers["Idempotency-Key"].ToString();
            if (string.IsNullOrWhiteSpace(commandId))
                commandId = null;

            if (commandId is { Length: > MaxClientCommandIdLength })
            {
                await WriteJsonAsync(context, StatusCodes.Status400BadRequest, Json(static w => w.WriteString("error", "bad_command_id"))).ConfigureAwait(false);
                return;
            }

            var command = new CommandContext(context, viewer, access, input, commandId);
            if ((input.Get("workspaceId") is { } workspace && workspace != viewer.WorkspaceId.Value)
                || (command.Query("workspaceId") is { } target && target != viewer.WorkspaceId.Value)
                || (handler == ShareCreateAsync && IsPublicShare(command) && viewer.Role != WorkspaceRole.Owner))
            {
                await WriteJsonAsync(context, 403, Json(static w => w.WriteString("error", "forbidden"))).ConfigureAwait(false);
                return;
            }

            string? key = null;
            TaskCompletionSource<NoeDemoState.CommandOutcome>? entry = null;
            if (commandId is not null)
            {
                // Enqueue and send are distinct operations even when a client promotes using the original id.
                // Resource ids are case-sensitive, so the path keeps its casing.
                string path = request.Path.Value!.TrimEnd('/');
                if (handler == PostMessageAsync && IsQueued(input))
                    path += "/queue";
                if (handler == ShareCreateAsync && IsPublicShare(command))
                    path += "/public";
                if (access.Demo)
                    path = "/demo" + path;
                string tuple = string.Join('\n', viewer.WorkspaceId.Value, viewer.UserId.Value, request.Method, path, commandId);
                key = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(tuple)));
                switch (command.Demo.Reserve(key, RequestFingerprint(request, input), out entry))
                {
                    case NoeDemoState.ReserveStatus.Conflict:
                        await WriteJsonAsync(context, StatusCodes.Status409Conflict, Json(static w => w.WriteString("error", "idempotency_key_reused"))).ConfigureAwait(false);
                        return;
                    case NoeDemoState.ReserveStatus.Full:
                        await WriteJsonAsync(context, StatusCodes.Status503ServiceUnavailable, Json(static w => w.WriteString("error", "busy"))).ConfigureAwait(false);
                        return;
                    case NoeDemoState.ReserveStatus.Existing:
                        var prior = await entry!.Task.WaitAsync(ct).ConfigureAwait(false);
                        await WriteReplyAsync(command, composer, CommandReply.FromOutcome(prior)).ConfigureAwait(false);
                        return;
                }

                string reserved = key;
                TaskCompletionSource<NoeDemoState.CommandOutcome> pending = entry!;
                command.OnCommit(committed => command.Demo.Complete(reserved, pending, committed.ToOutcome()));
            }

            CommandReply reply = CommandReply.Unavailable;
            try
            {
                reply = await handler(command).ConfigureAwait(false);
            }
            catch (LiveCommandException ex)
            {
                reply = command.Committed ?? CommandReply.Error(ex.Status, ex.Message);
            }
            catch (Microsoft.Data.Sqlite.SqliteException ex) when (ex.SqliteErrorCode is 5 or 6)
            {
                reply = command.Committed ?? CommandReply.Error(503, "busy");
            }
            catch (KeyNotFoundException)
            {
                reply = command.Committed ?? CommandReply.NotFound;
            }
            finally
            {
                // A committed change keeps its reservation whatever happened afterwards (publication failure or
                // cancellation); only a command that changed nothing releases the key for a retry.
                if (entry is not null)
                    command.Demo.Complete(key!, entry, (command.Committed ?? reply).ToOutcome());
            }

            await WriteReplyAsync(command, composer, reply).ConfigureAwait(false);
        }
    }

    private static async Task WriteReplyAsync(CommandContext command, NoeAppViewComposer composer, CommandReply reply)
    {
        HttpContext context = command.Http;
        if (reply.IsSuccess && reply.ThemeCookie is { } theme)
            context.Response.Cookies.Append(NoeThemeSelection.CookieName, theme, ThemeCookieOptions(context.Request));

        if (reply.IsSuccess && IsDatastarRequest(context.Request)
            && (reply.Refresh || reply.Navigate is not null || reply.SignalsJson is not null || reply.Script is not null))
        {
            await WriteCommandPatchesAsync(command, composer, reply).ConfigureAwait(false);
            return;
        }

        await WriteJsonAsync(context, reply.StatusCode, reply.BodyJson).ConfigureAwait(false);
    }

    /// <summary>
    /// What an idempotency key promises to repeat: method, exact path, canonical query and canonical body. Reusing a key
    /// for anything else is a conflict, never a replay of an unrelated outcome.
    /// </summary>
    private static string RequestFingerprint(HttpRequest request, CommandInput input)
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        void Append(string value)
        {
            hash.AppendData(Encoding.UTF8.GetBytes(value));
            hash.AppendData("\n"u8);
        }

        Append(request.Method);
        Append(request.Path.Value ?? string.Empty);
        foreach (KeyValuePair<string, StringValues> pair in request.Query.OrderBy(static q => q.Key, StringComparer.Ordinal))
        {
            foreach (string? value in pair.Value)
                Append(Uri.EscapeDataString(pair.Key) + "=" + Uri.EscapeDataString(value ?? string.Empty));
        }

        Append("--");
        hash.AppendData(input.CanonicalBody());
        return Convert.ToHexStringLower(hash.GetHashAndReset());
    }

    private static async Task WriteCommandPatchesAsync(CommandContext command, NoeAppViewComposer composer, CommandReply reply)
    {
        HttpContext context = command.Http;
        CancellationToken ct = command.Ct;
        DatastarFragmentResult result = DatastarFragmentResult.Create();

        if (FindingId.TryParse(command.Route("findingId"), out var finding) && composer.Reader is INoeRichProjectionReader rich)
        {
            ThreadId? thread = command.Live is null ? SeededIds.ThreadNoeBot : (await LiveProjectAsync(command, finding))?.BotThreadId;
            if (thread is { } id)
            {
                var totals = SidePaneFormatting.ComputeDiffTotals(rich.GetSidePaneDetail(id).DiffFiles);
                result.PatchElements(FormattableString.Invariant($"""
                    <span class="noe-badge noe-badge--waiting">Open {totals.OpenFindings}</span>
                    <span class="noe-badge noe-badge--verified">Resolved {totals.ResolvedFindings}</span>
                    <span class="noe-badge noe-badge--idle">Irrelevant {totals.IrrelevantFindings}</span>
                    """), "[aria-label=\"Review findings summary\"]", PatchMode.Inner);
                await result.ExecuteAsync(context).ConfigureAwait(false);
                return;
            }
        }

        NoeAppRoute? target = reply.Navigate ?? (reply.Refresh ? RouteFromReferer(context.Request) : null);
        long? revision = composer.CurrentStreamHead();
        if (target is not null)
        {
            if (command.Live is not null) SqliteNoeProjectionReader.InvalidateSettings(context);
            NoeMainModel main = await composer.ComposeMainAsync(target, command.Viewer, ct).ConfigureAwait(false);

            if (composer.Reader is SqliteNoeProjectionReader live)
                main = await live.WithLiveDetailsAsync(main, command.Viewer, ct);

            // Refresh morphs (the live stream island and composer keep their state); navigation swaps.
            result.PatchComponent<MainRegion>(
                MainParameters(main, revision),
                "#main",
                reply.Navigate is null ? PatchMode.Outer : PatchMode.Replace);
        }

        if (reply.Refresh)
        {
            RenderFragment drawer = await composer
                .ComposeNeedsYouDrawerAsync(command.Viewer, "all", open: false, preserveOpenState: true, ct)
                .ConfigureAwait(false);
            result.PatchComponent<FragmentHost>(HostParameters(drawer), "#needs-you-drawer", PatchMode.Outer);
        }

        if (reply.SignalsJson is not null)
            result.PatchSignals(reply.SignalsJson);

        string? script = reply.Script;
        if (reply.Navigate is { } navigate)
            script = $"history.replaceState(history.state,'',{JsString(navigate.PathAndQuery)});{script}";

        if (script is not null)
            result.PatchElements($"<script data-effect=\"el.remove()\">{script}</script>", "body", PatchMode.Append);

        await result.ExecuteAsync(context).ConfigureAwait(false);
    }

    private static NoeAppRoute? RouteFromReferer(HttpRequest request)
    {
        string referer = request.Headers.Referer.ToString();
        if (!Uri.TryCreate(referer, UriKind.Absolute, out Uri? uri)
            || !string.Equals(uri.Authority, request.Host.Value, StringComparison.OrdinalIgnoreCase))
        {
            return null; // only same-origin pages; anything else gets no main re-render
        }

        return NoeAppRoute.TryParse(Uri.UnescapeDataString(uri.AbsolutePath), uri.Query, out NoeAppRoute route) ? route : null;
    }

    private static bool IsDatastarRequest(HttpRequest request) =>
        string.Equals(request.Headers[NoeCommandRequest.DatastarRequestHeader], "true", StringComparison.OrdinalIgnoreCase);

    // ---- command handlers ---------------------------------------------------------------------------------------

    private static async ValueTask<CommandReply> PostMessageAsync(CommandContext c)
    {
        if (!ThreadId.TryParse(c.Route("threadId"), out ThreadId thread))
            return CommandReply.NotFound;

        string mode = c.Input.Get("mode")?.Trim().ToLowerInvariant() ?? "send";
        if (mode is not ("queue" or "queued" or "send" or "steer" or "aside" or "interrupt"))
            return CommandReply.Error(400, "bad_mode");
        if (c.Live is not null)
            return await LiveMessageAsync(c, thread, mode);
        // Interrupting needs a turn runtime that can stop a running turn; only the demo reply loop is cancellable here.
        if (mode == "interrupt" && !c.IsDemo)
            return CommandReply.Error(StatusCodes.Status503ServiceUnavailable, "interrupt_unavailable");
        string text = c.Input.Get("text")?.Trim() ?? string.Empty;
        if (text.Length > MaxMessageChars)
            return CommandReply.Error(413, "message_too_long");
        if (c.Mutator is not { } mutator)
            return CommandReply.Unavailable;
        if (await FindThreadProjectAsync(c, thread).ConfigureAwait(false) is not { } project)
            return CommandReply.NotFound;

        if (await ResolveAttachmentsAsync(c, thread).ConfigureAwait(false) is not { } attachments)
            return CommandReply.Error(400, "invalid_attachment");
        bool aside = mode == "aside" || c.Input.GetBool("aside") == true;
        string? messageId = c.ClientCommandId ?? c.Input.Get("messageId");
        if (IsQueued(c.Input))
        {
            if (text.Length == 0 && attachments.Count == 0)
                return CommandReply.Error(400, "empty_message");
            messageId ??= NoeConnectionIds.New();
            if (messageId.Length is 0 or > MaxClientCommandIdLength)
                return CommandReply.Error(400, "bad_message_id");
            return c.Demo.TryQueue(c.WorkspaceId, c.UserId, thread, messageId, new(text, aside, attachments)) switch
            {
                NoeDemoState.QueueResult.Queued => c.Commit(CommandReply.Accepted(refresh: false, bodyJson: Json(w =>
                {
                    w.WriteString("status", "queued");
                    w.WriteString("clientCommandId", messageId);
                    w.WriteString("expiresAt", c.Services.GetRequiredService<TimeProvider>().GetUtcNow().Add(NoeDemoState.QueuedDraftTtl));
                }))),
                NoeDemoState.QueueResult.Duplicate => CommandReply.Error(409, "queue_conflict"),
                _ => CommandReply.Error(StatusCodes.Status429TooManyRequests, "queue_full"),
            };
        }

        string? promote = c.Input.Get("promoteFromCommandId") ?? c.Input.Get("queuedId") ?? c.Input.Get("messageId");
        if ((promote ?? messageId) is { } from)
        {
            var draft = c.Demo.TakeQueued(c.WorkspaceId, c.UserId, thread, from);
            if (draft is null && promote is not null)
                return CommandReply.Error(409, "not_queued");
            if (draft is not null)
            {
                if (text.Length == 0)
                    text = draft.Text;
                if (attachments.Count == 0)
                    attachments = draft.Attachments;
                aside |= draft.Aside;
            }
        }
        if (text.Length == 0 && attachments.Count == 0)
            return CommandReply.Error(400, "empty_message");

        bool interrupted = mode == "interrupt" && c.Demo.InterruptReply(c.WorkspaceId, thread);

        // The seeded message contract has only Markdown. Persist validated content addresses alongside the names.
        foreach (var attachment in attachments)
            text += $"\n\nAttachment: {WebUtility.HtmlEncode(attachment.Name)} (sha256:{attachment.Digest})";
        MessageBlockProjection block = mutator.AppendMessage(project.ProjectId, thread, "user", c.Viewer.DisplayName, text, aside);
        var payload = new MessageCreatedPayload(
            thread.Value,
            block.BlockId,
            block.Seq,
            block.AuthorRole,
            block.AuthorLabel,
            block.ContentMarkdown,
            block.CreatedAt,
            project.Slug,
            IsAside: block.IsAside,
            ClientCommandId: c.ClientCommandId);
        CommandReply reply = new(StatusCodes.Status202Accepted, Json(w =>
        {
            w.WriteString("blockId", block.BlockId);
            w.WriteNumber("seq", block.Seq);
            if (c.ClientCommandId is { } id)
                w.WriteString("clientCommandId", id);
            if (mode == "interrupt")
                w.WriteBoolean("interrupted", interrupted);
        }));

        // The message is appended: commit before publishing so a failed or cancelled publication never re-appends it.
        reply = await c.PublishCommittedAsync(reply, async ct =>
        {
            await c.Publisher.PublishAsync(NoeStreamKinds.MessageCreated, payload, NoeStreamingJsonContext.Default.MessageCreatedPayload,
                c.WorkspaceId, project.ProjectId, thread, ct: ct).ConfigureAwait(false);
        }).ConfigureAwait(false);

        if (!aside && c.Services.GetRequiredService<IOptions<NoeWebStreamingOptions>>().Value.DemoBotReplies)
            StartDemoReply(c, mutator, project, thread);

        return reply;
    }

    /// <summary>Discards one queued draft (the composer's discard button); idempotent for an already-gone draft.</summary>
    private static async ValueTask<CommandReply> DiscardQueuedAsync(CommandContext c)
    {
        string? messageId = c.Route("messageId");
        if (!ThreadId.TryParse(c.Route("threadId"), out ThreadId thread) || messageId is not { Length: > 0 and <= MaxClientCommandIdLength }
            || await FindThreadProjectAsync(c, thread).ConfigureAwait(false) is null)
        {
            return CommandReply.NotFound;
        }

        bool removed = c.Live?.Discard(c.Viewer, thread.Value, messageId) ?? c.Demo.CancelQueued(c.WorkspaceId, c.UserId, thread, messageId);
        if (IsDatastarRequest(c.Http.Request))
            return c.Commit(new(StatusCodes.Status204NoContent));
        return c.Commit(CommandReply.Accepted(refresh: false, bodyJson: Json(w =>
        {
            w.WriteString("status", removed ? "discarded" : "absent");
            w.WriteString("clientCommandId", messageId);
        })));
    }

    private static bool IsQueued(CommandInput input) => input.Get("mode")?.Trim().ToLowerInvariant() is "queued" or "queue";

    private static async ValueTask<IReadOnlyList<NoeDemoState.Attachment>?> ResolveAttachmentsAsync(CommandContext c, ThreadId thread)
    {
        if (!c.Input.TryGetProperty("attachments", out var items))
            return c.Input.Get("attachments") is null ? [] : null;
        if (items.ValueKind != JsonValueKind.Array || items.GetArrayLength() > 16)
            return null;

        List<NoeDemoState.Attachment> attachments = [];
        foreach (JsonElement item in items.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object)
                return null;
            string? Field(string key) => item.TryGetProperty(key, out var field) && field.ValueKind == JsonValueKind.String
                ? field.GetString() : null;
            string? id = Field("attachmentId") ?? Field("id");
            string? digest = Field("sha256") ?? Field("digest");
            if (id is null && Sha256Digest.TryParse(digest, out var parsed))
                id = "att-" + parsed.Value[..24];
            if (id is null || Field("name") is not { } name
                || c.Demo.FindUpload(c.WorkspaceId, c.UserId, thread, id, name, c.Services.GetService<AttachmentCasStore>()?.CasRootPath) is not { } upload
                || (digest is not null && digest != upload.Digest)
                || (Field("id") is { } alias && alias != id))
                return null;

            if (c.Services.GetService<AttachmentCasStore>() is { } store)
            {
                if (!(await store.VerifyIntegrityAsync(new Sha256Digest(upload.Digest), c.Ct).ConfigureAwait(false)).IsValid)
                    return null;
            }
            else if (!c.IsDemo || !c.Demo.HasDemoContent(upload.Digest))
                return null;
            attachments.Add(upload);
        }
        return attachments;
    }

    private static async ValueTask<CommandReply> TypingAsync(CommandContext c)
    {
        if (!ThreadId.TryParse(c.Route("threadId"), out ThreadId thread)
            || await FindThreadProjectAsync(c, thread).ConfigureAwait(false) is not { } project)
        {
            return CommandReply.NotFound;
        }

        var payload = new TypingPayload(thread.Value, c.UserId.Value, c.Viewer.DisplayName, c.Input.GetBool("typing") ?? true, c.Input.GetBool("aside") ?? false);
        if (c.Live is not null && c.Services.GetService<SqliteEventStream>() is { } stream)
        {
            var now = c.Services.GetRequiredService<TimeProvider>().GetUtcNow();
            await stream.UpdatePresenceAsync(new PresenceEntry(c.WorkspaceId, c.UserId, c.Actor.SessionId?.Value ?? c.UserId.Value,
                payload.Typing ? PresenceState.Typing : PresenceState.Online, now, project.ProjectId, thread,
                payload.Typing ? now.AddSeconds(6) : null), c.Ct);
        }
        await c.Publisher.PublishAsync(NoeStreamKinds.Typing, payload, NoeStreamingJsonContext.Default.TypingPayload,
            c.WorkspaceId, project.ProjectId, thread, ct: c.Ct).ConfigureAwait(false);
        return new CommandReply(StatusCodes.Status204NoContent);
    }

    private static async ValueTask<CommandReply> TakeoverAsync(CommandContext c, bool takeOver)
    {
        if (c.Live is not null)
            return await LiveControlAsync(c, takeOver ? "takeover" : "handback");
        // Takeover is simulated in-process; without a turn runtime that honours it, claiming success would be a lie.
        if (!c.IsDemo)
            return CommandReply.Error(StatusCodes.Status503ServiceUnavailable, "takeover_unavailable");
        if (!ThreadId.TryParse(c.Route("threadId"), out ThreadId thread)
            || await FindThreadProjectAsync(c, thread).ConfigureAwait(false) is not { } project)
        {
            return CommandReply.NotFound;
        }

        c.Demo.SetTakeover(thread, c.UserId, takeOver);
        var payload = new SwarmStatusPayload(ThreadId: thread.Value, Status: takeOver ? "taken-over" : "bot");
        return await c.PublishCommittedAsync(CommandReply.Accepted(), async ct =>
            await c.Publisher.PublishAsync(NoeStreamKinds.Status, payload, NoeStreamingJsonContext.Default.SwarmStatusPayload,
                c.WorkspaceId, project.ProjectId, thread, ct: ct).ConfigureAwait(false)).ConfigureAwait(false);
    }

    private static async ValueTask<CommandReply> CompactAsync(CommandContext c)
    {
        if (c.Live is not null)
            return await LiveControlAsync(c, "compact");
        // Only the demo simulates compaction (a status flash); a real host has no compactor wired to this command.
        if (!c.IsDemo)
            return CommandReply.Error(StatusCodes.Status503ServiceUnavailable, "compact_unavailable");
        if (!ThreadId.TryParse(c.Route("threadId"), out ThreadId thread)
            || await FindThreadProjectAsync(c, thread).ConfigureAwait(false) is not { } project)
        {
            return CommandReply.NotFound;
        }

        var payload = new SwarmStatusPayload(ThreadId: thread.Value, Status: "compacting");
        await c.Publisher.PublishAsync(NoeStreamKinds.Status, payload, NoeStreamingJsonContext.Default.SwarmStatusPayload,
            c.WorkspaceId, project.ProjectId, thread, ct: c.Ct).ConfigureAwait(false);
        return CommandReply.Accepted(refresh: false);
    }

    /// <summary>
    /// Which actions each request kind accepts. Secret and OAuth requests are fulfilled only through the vault
    /// (<c>/cmd/secrets/request-fulfill</c>); claim, release and dismiss apply to every kind.
    /// </summary>
    private static bool NeedsYouActionAllowed(NeedsYouKind kind, string action) => action switch
    {
        "claim" or "release" or "dismiss" => true,
        "approve" => kind is NeedsYouKind.Approval or NeedsYouKind.Policy or NeedsYouKind.LearningProposal,
        "answer" => kind is NeedsYouKind.Decision or NeedsYouKind.Error or NeedsYouKind.Takeover,
        _ => false,
    };

    private static async ValueTask<CommandReply> NeedsYouAsync(CommandContext c, string action)
    {
        if (!RequestId.TryParse(c.Route("requestId"), out RequestId requestId))
            return CommandReply.NotFound;
        if (c.Live is null && c.Mutator is null)
            return CommandReply.Unavailable;

        string? answer = null;
        if (action == "answer")
        {
            answer = (c.Input.Get("answer") ?? c.Input.Get("text") ?? c.Input.Get("answerText") ?? string.Empty).Trim();
            if (answer.Length == 0)
                return CommandReply.Error(StatusCodes.Status400BadRequest, "empty_answer");
            if (answer.Length > MaxAnswerChars)
                return CommandReply.Error(StatusCodes.Status413PayloadTooLarge, "answer_too_long");
        }

        long? expectedRevision = null;
        if ((c.Input.Get("expectedRevision") ?? c.Input.Get("revision") ?? c.Query("revision")) is { } rawRevision)
        {
            if (!long.TryParse(rawRevision, NumberStyles.None, CultureInfo.InvariantCulture, out long parsed))
                return CommandReply.Error(StatusCodes.Status400BadRequest, "bad_revision");
            expectedRevision = parsed;
        }

        // Check-then-act under one gate per request: two answers racing for the same request cannot both succeed.
        NeedsYouSummary? updated;
        SemaphoreSlim gate = c.Demo.RequestGate(requestId);
        await gate.WaitAsync(c.Ct).ConfigureAwait(false);
        try
        {
            var sidebar = await c.Reader.GetSidebarAsync(c.WorkspaceId, c.Ct).ConfigureAwait(false);
            if (sidebar.NeedsYou.FirstOrDefault(item => item.RequestId == requestId) is not { } current)
                return CommandReply.NotFound;
            if (current.Kind is (NeedsYouKind.Secret or NeedsYouKind.OAuth) && action is ("answer" or "approve"))
                return CommandReply.Error(StatusCodes.Status400BadRequest, "vault_required");
            if (!NeedsYouActionAllowed(current.Kind, action))
                return CommandReply.Error(StatusCodes.Status400BadRequest, "action_not_allowed_for_kind");
            if (current.State is NeedsYouState.Answered or NeedsYouState.Dismissed or NeedsYouState.Expired)
                return NeedsYouConflict("already_resolved", current);
            if (expectedRevision is { } expected && current.Revision != expected)
                return NeedsYouConflict("stale_revision", current);
            if (action == "release" && current.ClaimedByUserId is { } claimant && claimant != c.UserId
                && c.Viewer.Role != WorkspaceRole.Owner)
            {
                return NeedsYouConflict("claimed_by_other", current);
            }

            if (c.Live is { } live)
            {
                updated = live.UpdateRequest(c.Viewer, current, action, answer);
            }
            else
            {
                var mutator = c.Mutator!;
                string? error;
                bool applied;
                switch (action)
                {
                    case "claim":
                        applied = mutator.TryClaimNeedsYou(requestId, c.UserId, out updated, out error);
                        break;
                    case "release":
                        applied = mutator.TryReleaseNeedsYou(requestId, c.UserId, out updated, out error);
                        break;
                    case "answer":
                        applied = mutator.TryAnswerNeedsYou(requestId, c.UserId, answer!, out updated, out error);
                        break;
                    case "approve":
                        applied = mutator.TryAnswerNeedsYou(requestId, c.UserId, "Approved.", out updated, out error);
                        break;
                    default: // dismiss: a state transition of its own, never a synthetic answer
                        applied = mutator.DismissNeedsYou(requestId, c.UserId, out updated, out error);
                        break;
                }

                if (!applied || updated is null)
                    return NeedsYouFailure(error);
            }
        }
        finally
        {
            gate.Release();
        }

        NeedsYouSummary resolved = updated;
        CommandReply reply = CommandReply.Accepted(bodyJson: Json(w =>
        {
            w.WriteString("requestId", resolved.RequestId.Value);
            w.WriteString("state", StateName(resolved.State));
            w.WriteNumber("revision", resolved.Revision);
        }));
        return await c.PublishCommittedAsync(reply, ct => PublishNeedsYouAsync(c, resolved, ct)).ConfigureAwait(false);
    }

    private static CommandReply NeedsYouConflict(string code, NeedsYouSummary current) =>
        new(StatusCodes.Status409Conflict, Json(w =>
        {
            w.WriteString("error", code);
            w.WriteString("state", StateName(current.State));
            w.WriteNumber("revision", current.Revision);
        }));

    private static CommandReply NeedsYouFailure(string? error) =>
        error is null || error.Contains("not found", StringComparison.OrdinalIgnoreCase)
            ? CommandReply.NotFound
            : new CommandReply(StatusCodes.Status409Conflict, Json(w =>
            {
                w.WriteString("error", "conflict");
                w.WriteString("message", error);
            }));

    private static ValueTask PublishNeedsYouAsync(CommandContext c, NeedsYouSummary updated, CancellationToken ct) =>
        PublishNeedsYouAsync(c, updated.RequestId.Value, StateName(updated.State), updated.ProjectSlug, updated.ThreadId?.Value, ct);

    private static async ValueTask PublishNeedsYouAsync(CommandContext c, string requestId, string state, string? projectSlug,
        string? threadId, CancellationToken ct)
    {
        ShellProjection shell = await c.Reader.GetShellAsync(c.WorkspaceId, ct).ConfigureAwait(false);
        var payload = new NeedsYouPayload(requestId, state, shell.OpenNeedsYouCount, projectSlug, threadId);
        await c.Publisher.PublishAsync(NoeStreamKinds.NeedsYou, payload, NoeStreamingJsonContext.Default.NeedsYouPayload,
            c.WorkspaceId, topic: NoeTopics.Workspace(c.WorkspaceId), ct: ct).ConfigureAwait(false);
    }

    private static async ValueTask<CommandReply> TriageFindingAsync(CommandContext c)
    {
        if (!FindingId.TryParse(c.Route("findingId"), out FindingId findingId))
            return CommandReply.NotFound;

        FindingTriage? triage = (c.Input.Get("status") ?? c.Input.Get("triage") ?? c.Query("status"))?.Trim().ToLowerInvariant() switch
        {
            "open" or "reopen" => FindingTriage.Open,
            "resolved" or "resolve" or "fixed" => FindingTriage.Resolved,
            "irrelevant" or "dismissed" or "dismiss" or "ignored" or "wontfix" => FindingTriage.Irrelevant,
            _ => null,
        };
        if (triage is not { } status)
            return CommandReply.Error(StatusCodes.Status400BadRequest, "bad_status");
        if (c.Live is { } live)
            live.Triage(c.Viewer, (await LiveProjectAsync(c, findingId))?.ProjectId ?? throw new KeyNotFoundException(), findingId, status);
        else if (c.Mutator is not { } mutator)
            return CommandReply.Unavailable;
        else if (!mutator.TryTriageFinding(findingId, status, c.UserId, out _))
            return CommandReply.NotFound;

        string statusName = status.ToString().ToLowerInvariant();
        string json = Json(w =>
        {
            w.WriteString("findingId", findingId.Value);
            w.WriteString("status", statusName);
        });
        return await c.PublishCommittedAsync(CommandReply.Accepted(bodyJson: json),
            async ct => await c.PublishAsync("finding.triaged", json, ct).ConfigureAwait(false)).ConfigureAwait(false);
    }

    private static async ValueTask<CommandReply> SandboxAsync(CommandContext c, string action)
    {
        if (!SandboxId.TryParse(c.Route("sandboxId"), out SandboxId sandboxId))
            return CommandReply.NotFound;

        if (!c.IsDemo && action is ("delete" or "evacuate"))
            return CommandReply.Unavailable;

        SemaphoreSlim gate = c.Demo.SandboxGate(sandboxId);
        await gate.WaitAsync(c.Ct).ConfigureAwait(false);
        try
        {
            return await ChangeSandboxAsync(c, sandboxId, action).ConfigureAwait(false);
        }
        finally
        {
            gate.Release();
        }
    }

    private static async ValueTask<CommandReply> ChangeSandboxAsync(CommandContext c, SandboxId sandboxId, string action)
    {
        SandboxesPageProjection page = await c.Reader.GetSandboxesPageAsync(c.WorkspaceId, c.Ct).ConfigureAwait(false);
        if (page.Sandboxes.FirstOrDefault(s => s.SandboxId == sandboxId) is not { } sandbox)
            return CommandReply.NotFound;

        SandboxState state = sandbox.State;
        SandboxState? target = action switch
        {
            "wake" when state is not (SandboxState.Running or SandboxState.Waking or SandboxState.Starting) => SandboxState.Running,
            "sleep" when state == SandboxState.Running => SandboxState.Sleeping,
            _ => null,
        };

        if (c.Live is not null && target is not null)
        {
            if (sandboxId.Value == "local") return CommandReply.Error(409, "local_host");
            if (c.Services.GetService<ISandboxLifecycleArbiter>() is not { } lifecycle
                || c.Services.GetService<IAuthorityLog>() is not { IsAuthority: true } authority)
                return CommandReply.Unavailable;
            if (action == "wake")
            {
                var result = await lifecycle.WakeAsync(sandboxId, authority.CurrentTerm, "Web request", c.Ct);
                if (!result.IsSuccess) return ServiceFailure(result.Error);
                state = result.Value.CurrentState;
            }
            else
            {
                var result = await lifecycle.TryAtomicSleepAsync(sandboxId, authority.CurrentTerm, c.Ct);
                if (!result.IsSuccess) return ServiceFailure(result.Error);
                if (!result.Value.Slept) return CommandReply.Error(409, "sleep_blocked");
                state = result.Value.ResultingState;
            }
        }
        else if (target is { } desired)
        {
            if (c.Mutator is not { } mutator)
                return CommandReply.Unavailable;
            // An explicit target state is idempotent; a toggle could flip a sandbox back under a concurrent command.
            SandboxSummaryProjection? updated;
            bool changed = mutator is SeededNoeProjectionReader seeded
                ? seeded.SetSandboxState(sandboxId, desired, out updated)
                : mutator.TryToggleSandboxSleep(sandboxId, out updated);
            if (!changed || updated is null)
                return CommandReply.NotFound;
            state = updated.State;
        }

        string stateName = state.ToString().ToLowerInvariant();
        string json = Json(w =>
        {
            w.WriteString("sandboxId", sandboxId.Value);
            w.WriteString("state", stateName);
        });
        return await c.PublishCommittedAsync(CommandReply.Accepted(bodyJson: json),
            async ct => await c.PublishAsync("sandbox." + action, json, ct).ConfigureAwait(false)).ConfigureAwait(false);
    }

    private static async ValueTask<CommandReply> ReconcileAsync(CommandContext c, bool requireTile)
    {
        string? tile = c.Query("tile") ?? c.Input.Get("tile") ?? c.Input.Get("tileKey");
        if (tile is null && requireTile)
            return CommandReply.Error(StatusCodes.Status400BadRequest, "missing_tile");
        // Only uncertain effects have a reconcile operation; any other tile is rejected before anything is dispatched.
        if (tile is not null && !string.Equals(tile.Trim(), ReconcilableTile, StringComparison.OrdinalIgnoreCase))
            return CommandReply.Error(StatusCodes.Status400BadRequest, "unsupported_tile");
        if (c.Reader is SqliteNoeProjectionReader live && c.Services.GetService<IExecutionLedger>() is { } ledger)
        {
            var pending = await live.UnknownEffectsAsync(c.WorkspaceId, ledger, c.Ct);
            foreach (var effect in pending)
            {
                var outcome = await ledger.ReconcileAsync(effect.EffectId, c.Ct);
                c.Store.Write(db =>
                {
                    db.Audit(c.Viewer, "ledger.reconciled", effect.EffectId.Value, c.Store.Now, outcome.Outcome.ToString());
                    return true;
                });
            }
        }
        else if (c.Mutator is not { } mutator)
            return CommandReply.Unavailable;
        else if (!mutator.ReconcileTile(ReconcilableTile, out _))
            return CommandReply.NotFound;
        string json = Json(static w =>
        {
            w.WriteStartArray("tiles");
            w.WriteStringValue(ReconcilableTile);
            w.WriteEndArray();
        });
        return await c.PublishCommittedAsync(CommandReply.Accepted(bodyJson: json),
            async ct => await c.PublishAsync("recoverability.reconciled", json, ct).ConfigureAwait(false)).ConfigureAwait(false);
    }

    private const string ReconcilableTile = "uncertain-effects";

    private static async ValueTask<CommandReply> DriveSaveAsync(CommandContext c)
    {
        if (c.Live is not null) return await DocumentAsync(c, "save");
        if (!c.IsDemo)
            return CommandReply.Unavailable;
        if (await c.Projects.FindBySlugAsync(c.WorkspaceId, c.Route("slug"), c.Ct).ConfigureAwait(false) is not { } project)
            return CommandReply.NotFound;

        string? path = Truncate(c.Input.Get("path") ?? c.Input.Get("docId"), 512);
        string json = Json(w =>
        {
            w.WriteString("projectSlug", project.Slug);
            if (path is not null)
                w.WriteString("path", path);
        });
        return await c.PublishCommittedAsync(CommandReply.Accepted(),
            async ct => await c.PublishAsync("drive.saved", json, ct, project.ProjectId).ConfigureAwait(false)).ConfigureAwait(false);
    }

    private static bool IsPublicShare(CommandContext c) =>
        c.Input.GetBool("publicRoute") == true || c.Query("publicRoute") is "true" or "1";

    private static CommandReply ServiceFailure(NoeError error) => error.Code switch
    {
        NoeErrorCode.NotFound => CommandReply.NotFound,
        NoeErrorCode.ValidationFailed => CommandReply.Error(400, "invalid_request"),
        NoeErrorCode.PolicyDenied => CommandReply.Error(403, "forbidden"),
        NoeErrorCode.Conflict or NoeErrorCode.IdempotencyConflict => CommandReply.Error(409, "conflict"),
        NoeErrorCode.RateLimited => CommandReply.Error(429, "rate_limited"),
        _ => CommandReply.Unavailable,
    };

    private static async ValueTask<CommandReply> ShareCreateAsync(CommandContext c)
    {
        string? slug = c.Input.Get("projectSlug") ?? c.Input.Get("project") ?? c.Query("projectSlug")
            ?? c.Query("project") ?? RouteFromReferer(c.Http.Request)?.ProjectSlug;
        string? projectId = c.Input.Get("projectId") ?? c.Query("projectId");
        if (!ThreadId.TryParse(c.Route("threadId") ?? c.Input.Get("threadId") ?? c.Query("threadId"), out var thread)
            || await FindThreadProjectAsync(c, thread).ConfigureAwait(false) is not { } project
            || (slug is not null && !string.Equals(slug, project.Slug, StringComparison.OrdinalIgnoreCase))
            || (projectId is not null && projectId != project.ProjectId.Value))
            return CommandReply.Error(400, "invalid_thread");

        TimeSpan? ttl = int.TryParse(c.Input.Get("ttlHours"), NumberStyles.None, CultureInfo.InvariantCulture, out int hours) && hours is > 0 and <= 720
            ? TimeSpan.FromHours(hours) : null;
        ShareSnapshotId id;
        string url;
        DateTimeOffset? expiry;
        if (c.Services.GetService<IShareSnapshotService>() is { } shares)
        {
            DateTimeOffset now = c.Services.GetRequiredService<TimeProvider>().GetUtcNow();
            var request = new ShareSnapshotRequest(c.WorkspaceId, ShareSnapshotKind.ThreadExcerpt, thread.Value, now + ttl, IsPublicShare(c));
            var frozen = await shares.FreezeAsync(c.Actor, request, c.Ct).ConfigureAwait(false);
            if (!frozen.IsSuccess)
                return ServiceFailure(frozen.Error);
            if (frozen.Value.WorkspaceId != c.WorkspaceId)
                return CommandReply.NotFound;
            id = frozen.Value.SnapshotId;
            expiry = frozen.Value.ExpiresAt ?? now.AddDays(7);
            var token = await shares.CreateTokenAsync(c.Actor, id, expiry.Value, c.Ct).ConfigureAwait(false);
            if (!token.IsSuccess)
                return ServiceFailure(token.Error);
            url = "/s/" + Uri.EscapeDataString(token.Value);
            c.Live?.Set(c.Viewer, "share." + id.Value, thread.Value);
        }
        else if (c.IsDemo && c.Mutator is { } mutator && !IsPublicShare(c))
        {
            string title = Truncate(c.Input.Get("title")?.Trim(), 200) is { Length: > 0 } t ? t : $"{project.Name} snapshot";
            var share = mutator.CreateShareLink(project.ProjectId, thread, title, c.UserId, ttl);
            (id, url, expiry) = (share.SnapshotId, share.PublicPath, share.ExpiresAt);
        }
        else
            return CommandReply.Unavailable;

        var reply = new CommandReply(StatusCodes.Status201Created, Json(w =>
        {
            w.WriteString("snapshotId", id.Value);
            w.WriteString("url", url);
            if (expiry is { } expires)
                w.WriteString("expiresAt", expires);
        }), Refresh: true, Script: c.Live is null ? null : CopyShareScript(url));
        string created = Json(w => w.WriteString("snapshotId", id.Value));
        return await c.PublishCommittedAsync(reply,
            async ct => await c.PublishAsync("share.created", created, ct, project.ProjectId).ConfigureAwait(false)).ConfigureAwait(false);
    }

    private static async ValueTask<CommandReply> ShareRevokeAsync(CommandContext c)
    {
        string? raw = c.Route("snapshotId") ?? c.Input.Get("snapshotId") ?? c.Input.Get("shareId") ?? c.Input.Get("id") ?? c.Query("snapshotId") ?? c.Query("id");
        if (!ShareSnapshotId.TryParse(raw, out ShareSnapshotId id))
            return CommandReply.Error(400, "missing_snapshot");
        if (c.Services.GetService<IShareSnapshotService>() is { } shares)
        {
            WorkspaceId? workspace = c.Services.GetService<IShareSnapshotStore>() is { } store
                ? (await store.GetSnapshotAsync(id, c.Ct).ConfigureAwait(false))?.Record.WorkspaceId
                : (await c.Reader.GetShareSnapshotAsync(id, c.Ct).ConfigureAwait(false))?.WorkspaceId;
            if (workspace != c.WorkspaceId)
                return CommandReply.NotFound;
            var result = await shares.RevokeAsync(c.Actor, id, c.Ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return ServiceFailure(result.Error);
        }
        else if (c.IsDemo && c.Mutator is { } mutator)
        {
            if (!mutator.RevokeShareLink(id))
                return CommandReply.NotFound;
        }
        else
            return CommandReply.Unavailable;

        string revoked = Json(w => w.WriteString("snapshotId", id.Value));
        return await c.PublishCommittedAsync(CommandReply.Accepted(),
            async ct => await c.PublishAsync("share.revoked", revoked, ct).ConfigureAwait(false)).ConfigureAwait(false);
    }

    private static async ValueTask<(SecretScope Scope, string? Id)?> SecretScopeAsync(CommandContext c, string fallback = "global")
    {
        if (!Enum.TryParse(c.Input.Get("scope") ?? c.Query("scope") ?? fallback, true, out SecretScope scope) || !Enum.IsDefined(scope))
            return null;
        string? id = c.Input.Get("scopeId") ?? c.Query("scopeId");
        if (scope == SecretScope.Project && (!ProjectId.TryParse(id, out var project)
            || await c.Projects.FindByIdAsync(c.WorkspaceId, project, c.Ct).ConfigureAwait(false) is null))
            return null;
        return (scope, string.IsNullOrWhiteSpace(id) ? null : id);
    }

    private static async ValueTask<CommandReply> SecretSetAsync(CommandContext c)
    {
        var vault = c.Services.GetService<IVaultService>();
        if (vault is null && !c.IsDemo)
            return CommandReply.Unavailable;

        string? name = (c.Input.Get("name") ?? c.Input.Get("secretName") ?? c.Input.Get("key"))?.Trim();
        if (!IsValidSecretName(name))
            return CommandReply.Error(400, "bad_secret_name");
        if ((c.Input.Get("value") ?? c.Input.Get("secretValue")) is not { Length: > 0 } value)
            return CommandReply.Error(400, "missing_value");
        if (await SecretScopeAsync(c).ConfigureAwait(false) is not { } scope)
            return CommandReply.Error(400, "invalid_scope");
        if (vault is not null)
        {
            byte[] bytes = Encoding.UTF8.GetBytes(value);
            try
            {
                var result = await vault.WriteAsync(c.Actor, scope.Scope, scope.Id, name!, bytes, c.Ct).ConfigureAwait(false);
                if (!result.IsSuccess)
                    return ServiceFailure(result.Error);
            }
            finally
            {
                CryptographicOperations.ZeroMemory(bytes);
            }
        }
        if (scope.Scope is not (SecretScope.Project or SecretScope.Global))
            c.Live?.Set(c.Viewer, $"scope.{scope.Scope}." + Sha256Digest.Compute(scope.Id ?? "").Value, scope.Id ?? "");
        string json = Json(w =>
        {
            w.WriteString("name", name);
            w.WriteString("status", vault is null ? "simulated" : "stored");
        });
        return await c.PublishCommittedAsync(CommandReply.Accepted(bodyJson: json),
            async ct => await c.PublishAsync("secret.set", json, ct).ConfigureAwait(false)).ConfigureAwait(false);
    }

    private static async ValueTask<CommandReply> SecretRotateAsync(CommandContext c)
    {
        // Rotation re-keys the vault generation; it never writes a named secret. A legacy name/value payload would be
        // silently ignored, so reject it instead of reporting a rotation the caller did not ask for.
        foreach (string legacy in (string[])["name", "secretName", "key", "value", "secretValue"])
        {
            if (c.Input.Get(legacy) is not null || c.Query(legacy) is not null)
                return CommandReply.Error(StatusCodes.Status400BadRequest, "unsupported_fields");
        }

        if (c.Services.GetService<IVaultService>() is { } vault)
        {
            var result = await vault.RotateGenerationAsync(c.Actor, VaultKeyRing.DefaultOverlap, c.Ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return ServiceFailure(result.Error);
        }
        else if (!c.IsDemo)
            return CommandReply.Unavailable;

        return await c.PublishCommittedAsync(CommandReply.Accepted(),
            async ct => await c.PublishAsync("secret.rotated", "{}", ct).ConfigureAwait(false)).ConfigureAwait(false);
    }

    private static async ValueTask<CommandReply> SecretDeleteAsync(CommandContext c)
    {
        // DeleteAsync is currently only exposed by the concrete vault.
        if (c.Services.GetService<IVaultService>() is not VaultService vault)
            return CommandReply.Unavailable;
        if (!SecretId.TryParse(c.Route("secretId") ?? c.Input.Get("secretId") ?? c.Query("secretId"), out var id))
            return CommandReply.Error(400, "invalid_secret");

        (SecretScope Scope, string? Id) scope;
        if (c.Input.Get("scope") is not null || c.Query("scope") is not null || c.Input.Get("scopeId") is not null || c.Query("scopeId") is not null)
        {
            // An explicit scope is validated (a Project scope must be one of this workspace's projects) and must hold the id.
            if (await SecretScopeAsync(c, fallback: "project").ConfigureAwait(false) is not { } explicitScope)
                return CommandReply.Error(400, "invalid_scope");
            scope = explicitScope;
        }
        else if (await FindSecretScopeAsync(c, vault, id).ConfigureAwait(false) is { } found)
            scope = found;
        else
            return CommandReply.NotFound;

        var result = await vault.DeleteAsync(c.Actor, scope.Scope, scope.Id, id, c.Ct).ConfigureAwait(false);
        if (!result.IsSuccess)
            return ServiceFailure(result.Error);
        if (!result.Value)
            return CommandReply.NotFound;
        string deleted = Json(w => w.WriteString("secretId", id.Value));
        return await c.PublishCommittedAsync(CommandReply.Accepted(),
            async ct => await c.PublishAsync("secret.deleted", deleted, ct).ConfigureAwait(false)).ConfigureAwait(false);
    }

    private const int MaxSecretScopeLookups = 64;

    /// <summary>
    /// Resolves the scope of a secret from its id alone, asking the vault (which applies the caller's own visibility)
    /// about a bounded set of scopes: global (instance administrators), the unqualified provider/MCP/webhook scopes and
    /// each of this workspace's projects. Secrets in a qualified non-project scope need an explicit scope.
    /// </summary>
    private static async ValueTask<(SecretScope Scope, string? Id)?> FindSecretScopeAsync(CommandContext c, VaultService vault, SecretId id)
    {
        List<(SecretScope Scope, string? Id)> candidates = [];
        if (c.Actor.IsInstanceAdmin)
            candidates.Add((SecretScope.Global, null));
        candidates.Add((SecretScope.Provider, null));
        candidates.Add((SecretScope.Mcp, null));
        candidates.Add((SecretScope.Webhook, null));
        SidebarProjection sidebar = await c.Reader.GetSidebarAsync(c.WorkspaceId, c.Ct).ConfigureAwait(false);
        foreach (ProjectBotSummary project in sidebar.Projects.Take(MaxSecretScopeLookups))
            candidates.Add((SecretScope.Project, project.ProjectId.Value));

        foreach (var candidate in candidates)
        {
            var listed = await vault.ListAsync(c.Actor, candidate.Scope, candidate.Id, c.Ct).ConfigureAwait(false);
            if (listed is { IsSuccess: true } && listed.Value.Any(m => m.SecretId == id))
                return candidate;
        }

        return null;
    }

    private static async ValueTask<CommandReply> SecretRequestFulfillAsync(CommandContext c)
    {
        var vault = c.Services.GetService<IVaultService>();
        if (vault is null && !c.IsDemo)
            return CommandReply.Unavailable;
        if (!RequestId.TryParse(c.Query("requestId") ?? c.Input.Get("requestId"), out RequestId requestId))
            return CommandReply.Error(400, "missing_request");
        if ((c.Input.Get("secretValue") ?? c.Input.Get("value")) is not { Length: > 0 } value)
            return CommandReply.Error(400, "missing_value");

        var sidebar = await c.Reader.GetSidebarAsync(c.WorkspaceId, c.Ct).ConfigureAwait(false);
        var request = sidebar.NeedsYou.FirstOrDefault(r => r.RequestId == requestId);
        if (request is not null && request.Kind is not (NeedsYouKind.Secret or NeedsYouKind.OAuth))
            return CommandReply.Error(400, "not_secret_request");

        if (vault is null)
            return await FulfillSeededSecretRequestAsync(c, request).ConfigureAwait(false);

        // Every dependency is checked before the value is bound: a binding is single-use and cannot be undone.
        if (c.Services.GetService<IMultiplayerService>() is not { } multiplayer)
            return CommandReply.Error(StatusCodes.Status503ServiceUnavailable, "multiplayer_unavailable");

        long version = request?.Revision ?? 0;
        NeedsYouRequestRecord? target = null;
        if (c.Services.GetService<IMultiplayerStore>() is { } store)
        {
            target = await store.GetNeedsYouRequestAsync(requestId, c.Ct).ConfigureAwait(false);
            if (target is null || target.WorkspaceId != c.WorkspaceId || target.Kind != NeedsYouKind.Secret)
                return CommandReply.NotFound;
            version = target.Version;
        }
        string? expected = c.Input.Get("expectedVersion") ?? c.Query("expectedVersion") ?? c.Input.Get("version");
        if (expected is not null && !long.TryParse(expected, NumberStyles.None, CultureInfo.InvariantCulture, out version))
            return CommandReply.Error(400, "invalid_version");
        if (version <= 0)
            return CommandReply.Error(400, "missing_version");

        string reference;
        byte[] bytes = Encoding.UTF8.GetBytes(value);
        try
        {
            switch (c.Demo.FindPendingAnswer(c.WorkspaceId, c.UserId, requestId, version, bytes, out string? pending))
            {
                case NoeDemoState.PendingAnswerMatch.Match:
                    reference = pending!; // a previous attempt bound this value; only its answer is retried
                    break;
                case NoeDemoState.PendingAnswerMatch.Mismatch:
                    return CommandReply.Error(StatusCodes.Status409Conflict, "binding_pending");
                default:
                    NoeResult<SecretRequestBinding> bound = await vault.BindSecretRequestAsync(c.Actor, requestId, version, bytes, c.Ct).ConfigureAwait(false);
                    if (!bound.IsSuccess)
                        return ServiceFailure(bound.Error);
                    string prefix = MultiplayerOptions.DefaultSecretReferencePrefix;
                    reference = bound.Value.RefId.StartsWith(prefix, StringComparison.Ordinal) ? bound.Value.RefId : prefix + bound.Value.RefId;
                    c.Demo.RememberPendingAnswer(c.WorkspaceId, c.UserId, requestId, version, reference, bytes, bound.Value.ExpiresAt);
                    break;
            }
        }
        finally
        {
            CryptographicOperations.ZeroMemory(bytes);
        }

        // The value is bound: a disconnecting client must not abandon the answer half-way.
        NoeResult<NeedsYouClaimResult>? answer = null;
        Exception? failure = null;
        try
        {
            answer = await multiplayer.AnswerAsync(c.Actor, requestId, version, reference, c.Publisher.ShutdownToken).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            failure = ex;
        }

        if (answer is not { IsSuccess: true })
        {
            c.Services.GetRequiredService<ILoggerFactory>().CreateLogger(typeof(NoeAppEndpoints).FullName!).LogWarning(failure,
                "Secret request {RequestId} was bound but its answer failed ({Error}); the binding is kept for a retry.",
                requestId.Value, answer?.Error?.Code.ToString() ?? failure?.GetType().Name);
            bool conflict = answer?.Error?.Code is NoeErrorCode.Conflict or NoeErrorCode.IdempotencyConflict or NoeErrorCode.StaleEpoch or NoeErrorCode.StaleTerm;
            return new CommandReply(conflict ? StatusCodes.Status409Conflict : StatusCodes.Status503ServiceUnavailable, Json(w =>
            {
                w.WriteString("error", "answer_failed");
                w.WriteString("requestId", requestId.Value);
                w.WriteString("state", "bound");
                w.WriteBoolean("retryable", !conflict);
            }));
        }

        c.Demo.ForgetPendingAnswer(c.WorkspaceId, c.UserId, requestId);
        if (c.IsDemo && request is not null && c.Mutator is { } mutator)
            mutator.TryAnswerNeedsYou(requestId, c.UserId, "[secret supplied]", out _, out _);

        CommandReply reply = CommandReply.Accepted(bodyJson: Json(w =>
        {
            w.WriteString("requestId", requestId.Value);
            w.WriteString("state", "answered");
        }));
        return await c.PublishCommittedAsync(reply, ct => PublishNeedsYouAsync(c, requestId.Value, "answered",
            request?.ProjectSlug, (request?.ThreadId ?? target?.ThreadId)?.Value, ct)).ConfigureAwait(false);
    }

    /// <summary>Demo without a vault: the seeded request is marked answered; the value is discarded.</summary>
    private static async ValueTask<CommandReply> FulfillSeededSecretRequestAsync(CommandContext c, NeedsYouSummary? request)
    {
        if (request is null || c.Mutator is not { } mutator)
            return CommandReply.NotFound;

        NeedsYouSummary? updated;
        SemaphoreSlim gate = c.Demo.RequestGate(request.RequestId);
        await gate.WaitAsync(c.Ct).ConfigureAwait(false);
        try
        {
            var sidebar = await c.Reader.GetSidebarAsync(c.WorkspaceId, c.Ct).ConfigureAwait(false);
            if (sidebar.NeedsYou.FirstOrDefault(r => r.RequestId == request.RequestId) is not { } current)
                return CommandReply.NotFound;
            if (current.State is NeedsYouState.Answered or NeedsYouState.Dismissed or NeedsYouState.Expired)
                return NeedsYouConflict("already_resolved", current);
            if (!mutator.TryAnswerNeedsYou(request.RequestId, c.UserId, "[secret supplied]", out updated, out var error) || updated is null)
                return NeedsYouFailure(error);
        }
        finally
        {
            gate.Release();
        }

        NeedsYouSummary resolved = updated;
        CommandReply reply = CommandReply.Accepted(bodyJson: Json(w =>
        {
            w.WriteString("requestId", resolved.RequestId.Value);
            w.WriteString("state", StateName(resolved.State));
        }));
        return await c.PublishCommittedAsync(reply, ct => PublishNeedsYouAsync(c, resolved, ct)).ConfigureAwait(false);
    }

    private static async ValueTask<CommandReply> CheckpointRollbackAsync(CommandContext c)
    {
        if (!c.IsDemo)
            return CommandReply.Unavailable;
        string? checkpoint = c.Route("checkpointId");
        if (string.IsNullOrWhiteSpace(checkpoint) || checkpoint.Length > 128)
            return CommandReply.NotFound;

        string json = Json(w => w.WriteString("checkpointId", checkpoint));
        return await c.PublishCommittedAsync(CommandReply.Accepted(),
            async ct => await c.PublishAsync("checkpoint.rollback", json, ct).ConfigureAwait(false)).ConfigureAwait(false);
    }

    private static ValueTask<CommandReply> ThemeAsync(CommandContext c)
    {
        string? requested = c.Query("theme") ?? c.Input.Get("theme");
        if (requested is not ("light" or "oled"))
            return ValueTask.FromResult(CommandReply.Error(StatusCodes.Status400BadRequest, "bad_theme"));

        if (c.IsDemo)
            c.Mutator?.SetDefaultTheme(requested);
        else if (c.Viewer.Role == WorkspaceRole.Owner)
            c.Live?.Set(c.Viewer, "theme", requested);
        // The cookie travels with the reply, so a replayed idempotent retry sets it too.
        return ValueTask.FromResult(c.Commit(new CommandReply(
            StatusCodes.Status200OK,
            Json(w => w.WriteString("theme", requested)),
            SignalsJson: Json(w => w.WriteString("_theme", requested)),
            Script: $"document.documentElement.dataset.theme={JsString(requested)};",
            ThemeCookie: requested)));
    }

    private static async ValueTask<CommandReply> OnboardingAsync(CommandContext c)
    {
        if (c.Live is not null) return await LiveOnboardingAsync(c);
        if (!c.IsDemo)
            return CommandReply.Unavailable;
        string step = c.Route("step") ?? string.Empty;
        if (step.Length is 0 or > 64)
            return CommandReply.NotFound;

        await c.PublishAsync("onboarding.step", Json(w => w.WriteString("step", step))).ConfigureAwait(false);

        if (step.StartsWith("step-", StringComparison.Ordinal)
            && int.TryParse(step.AsSpan(5), NumberStyles.None, CultureInfo.InvariantCulture, out int current))
        {
            int next = Math.Clamp(current + 1, 1, OnboardingCatalog.TotalSteps);
            string query = "?step=" + next.ToString(CultureInfo.InvariantCulture);
            NoeAppRoute.TryParse("/onboarding", query, out NoeAppRoute route);
            return new CommandReply(StatusCodes.Status202Accepted, Json(w => w.WriteString("next", "/onboarding" + query)), Navigate: route);
        }

        return CommandReply.Accepted(refresh: false, Json(w =>
        {
            w.WriteString("step", step);
            w.WriteString("status", "ok");
        }));
    }

    /// <summary>
    /// <c>POST /cmd/threads/{threadId}/settle</c>: moves a thread of the viewer's workspace to the settled list. The demo
    /// acknowledges it on the stream (202); a host without a thread lifecycle service answers 503.
    /// </summary>
    private static async ValueTask<CommandReply> SettleThreadAsync(CommandContext c)
    {
        if (c.Live is not null)
            return await LiveControlAsync(c, "settle");
        if (!ThreadId.TryParse(c.Route("threadId"), out ThreadId thread))
            return CommandReply.NotFound;
        if (!c.IsDemo)
            return CommandReply.Unavailable;
        if (await FindThreadProjectAsync(c, thread).ConfigureAwait(false) is not { } project)
            return CommandReply.NotFound;

        string json = Json(w =>
        {
            w.WriteString("action", "thread.settle");
            w.WriteString("threadId", thread.Value);
            w.WriteString("projectSlug", project.Slug);
        });
        return await c.PublishCommittedAsync(
                CommandReply.Accepted(refresh: false, bodyJson: Json(static w => w.WriteString("status", "simulated"))),
                async ct => await c.PublishAsync("thread.settle", json, ct, project.ProjectId, thread).ConfigureAwait(false))
            .ConfigureAwait(false);
    }

    /// <summary>
    /// <c>POST /cmd/snapshots/{snapshotName}/rebuild</c>: rebuilds a sandbox base snapshot (owners). The demo acknowledges
    /// it on the stream (202); a host without a snapshot builder answers 503.
    /// </summary>
    private static async ValueTask<CommandReply> RebuildSnapshotAsync(CommandContext c)
    {
        string? name = c.Route("snapshotName");
        if (!IsValidSnapshotName(name))
            return CommandReply.Error(StatusCodes.Status400BadRequest, "invalid_snapshot");
        if (!c.IsDemo)
            return CommandReply.Unavailable;

        string json = Json(w =>
        {
            w.WriteString("action", "snapshot.rebuild");
            w.WriteString("snapshot", name);
        });
        return await c.PublishCommittedAsync(
                CommandReply.Accepted(refresh: false, bodyJson: Json(static w => w.WriteString("status", "simulated"))),
                async ct => await c.PublishAsync("snapshot.rebuild", json, ct).ConfigureAwait(false))
            .ConfigureAwait(false);
    }

    private static bool IsValidSnapshotName([NotNullWhen(true)] string? name) =>
        name is { Length: > 0 and <= MaxSnapshotNameLength }
        && char.IsAsciiLetterOrDigit(name[0])
        && name.All(static ch => char.IsAsciiLetterLower(ch) || char.IsAsciiDigit(ch) || ch is '-' or '_' or '.');

    /// <summary>Commands whose effects land in later packets: recorded on the stream and acknowledged.</summary>
    private static async ValueTask<CommandReply> AcknowledgeAsync(CommandContext c, string kind, params string[] echoFields)
    {
        if (c.Live is not null) return await LiveActionAsync(c, kind);
        if (!c.IsDemo)
            return CommandReply.Unavailable;
        string json = Json(w =>
        {
            w.WriteString("action", kind);
            foreach (string field in echoFields)
            {
                if (Truncate(c.Input.Get(field) ?? c.Query(field), 200) is { } value)
                    w.WriteString(field, value);
            }
        });
        return await c.PublishCommittedAsync(CommandReply.Accepted(bodyJson: Json(static w => w.WriteString("status", "queued"))),
            async ct => await c.PublishAsync(kind, json, ct).ConfigureAwait(false)).ConfigureAwait(false);
    }

    private static ValueTask<ProjectBotSummary?> FindThreadProjectAsync(CommandContext c, ThreadId thread) =>
        FindThreadProjectAsync(c.Reader, c.WorkspaceId, thread, c.Ct);

    private static async ValueTask<ProjectBotSummary?> FindThreadProjectAsync(
        INoeProjectionReader reader, WorkspaceId workspace, ThreadId thread, CancellationToken ct)
    {
        SidebarProjection sidebar = await reader.GetSidebarAsync(workspace, ct).ConfigureAwait(false);
        foreach (var project in sidebar.Projects.OrderByDescending(p => p.BotThreadId == thread))
        {
            if (await reader.GetChatPageAsync(project.ProjectId, thread, null, 1, ct).ConfigureAwait(false) is { } chat
                && chat.ProjectId == project.ProjectId && chat.ThreadId == thread)
                return project;
        }
        return null;
    }

    /// <summary>Demo-only canned Project Bot reply, streamed through the coalescers like a real turn.</summary>
    private static void StartDemoReply(CommandContext c, ISeededDemoMutator mutator, ProjectBotSummary project, ThreadId thread)
    {
        NoeStreamPublisher publisher = c.Publisher;
        TimeProvider time = c.Services.GetRequiredService<TimeProvider>();
        ILogger logger = c.Services.GetRequiredService<ILoggerFactory>().CreateLogger(typeof(NoeAppEndpoints).FullName!);
        WorkspaceId workspace = c.WorkspaceId;

        NoeDemoState demo = c.Demo;
        CancellationTokenSource running = demo.BeginReply(workspace, thread, publisher.ShutdownToken);

        _ = Task.Run(async () =>
        {
            CancellationToken ct = running.Token;
            string? blockId = null;
            var streamed = new StringBuilder();
            try
            {
                const string Reply = "On it. I'll work through this in the sandbox and post the proof of work here when it verifies.";
                MessageBlockProjection block = mutator.AppendMessage(project.ProjectId, thread, "assistant", project.Name, Reply);
                blockId = block.BlockId;
                await publisher.PublishAsync(
                    NoeStreamKinds.MessageCreated,
                    new MessageCreatedPayload(thread.Value, block.BlockId, block.Seq, "assistant", project.Name, null, block.CreatedAt,
                        project.Slug, IsStreaming: true, AccentHex: project.AccentColor),
                    NoeStreamingJsonContext.Default.MessageCreatedPayload,
                    workspace, project.ProjectId, thread, ct: ct).ConfigureAwait(false);

                foreach (string word in Reply.Split(' '))
                {
                    publisher.AppendDelta(workspace, project.ProjectId, thread, block.BlockId, word + " ");
                    streamed.Append(word).Append(' ');
                    await Task.Delay(TimeSpan.FromMilliseconds(25), time, ct).ConfigureAwait(false);
                }

                await publisher.FinalizeBlockAsync(workspace, project.ProjectId, thread, block.BlockId, Reply, ct).ConfigureAwait(false);
                await publisher.CompleteTurnAsync(workspace, project.ProjectId, thread, ct: ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (!publisher.ShutdownToken.IsCancellationRequested)
            {
                // Interrupted by a newer message: close the partial block and the turn so viewers stop streaming.
                try
                {
                    CancellationToken shutdown = publisher.ShutdownToken;
                    if (blockId is not null)
                    {
                        await publisher.FinalizeBlockAsync(workspace, project.ProjectId, thread, blockId,
                            streamed.ToString().TrimEnd() + " — interrupted", shutdown).ConfigureAwait(false);
                    }
                    await publisher.CompleteTurnAsync(workspace, project.ProjectId, thread, ct: shutdown).ConfigureAwait(false);
                }
                catch (Exception ex) when (ex is OperationCanceledException or InvalidOperationException or KeyNotFoundException or IOException)
                {
                    logger.LogDebug(ex, "Closing the interrupted demo reply for thread {ThreadId} failed.", thread.Value);
                }
            }
            catch (OperationCanceledException)
            {
                // Host shutting down.
            }
            catch (Exception ex) when (ex is InvalidOperationException or KeyNotFoundException or IOException)
            {
                logger.LogWarning(ex, "Demo reply for thread {ThreadId} failed.", thread.Value);
            }
            finally
            {
                demo.EndReply(workspace, thread, running);
            }
        });
    }

    // ---- utilities ----------------------------------------------------------------------------------------------

    private static async Task ExportAuditAsync(HttpContext context)
    {
        IServiceProvider services = context.RequestServices;
        if (await ResolveAccessAsync(context).ConfigureAwait(false) is not { } identity)
            return;

        CancellationToken ct = context.RequestAborted;
        IReadOnlyList<AuditEntryProjection> entries = await services.GetRequiredService<INoeProjectionReader>()
            .GetAuditEntriesAsync(identity.WorkspaceId, AuditExportLimit, ct)
            .ConfigureAwait(false);

        HttpResponse response = context.Response;
        response.StatusCode = StatusCodes.Status200OK;
        response.ContentType = NdjsonContentType;
        response.Headers.CacheControl = "no-store";
        response.Headers.XContentTypeOptions = "nosniff";
        response.Headers.ContentDisposition = "attachment; filename=\"noe-audit.jsonl\"";

        var buffer = new ArrayBufferWriter<byte>(16 * 1024);
        using var writer = new Utf8JsonWriter(buffer);
        foreach (AuditEntryProjection entry in entries)
        {
            writer.Reset(buffer);
            writer.WriteStartObject();
            writer.WriteString("id", entry.EntryId);
            writer.WriteString("workspaceId", entry.WorkspaceId.Value);
            if (entry.ActorUserId is { } actor)
                writer.WriteString("actor", actor.Value);
            if (entry.RunAs is { } runAs)
                writer.WriteString("runAs", runAs);
            writer.WriteString("action", entry.Action);
            writer.WriteString("target", entry.TargetRef);
            writer.WriteString("outcome", entry.Outcome);
            writer.WriteNumber("authorityTerm", entry.AuthorityTerm.Value);
            writer.WriteString("occurredAt", entry.OccurredAt);
            writer.WriteEndObject();
            writer.Flush();
            buffer.Write("\n"u8);

            if (buffer.WrittenCount >= 32 * 1024)
            {
                await response.Body.WriteAsync(buffer.WrittenMemory, ct).ConfigureAwait(false);
                buffer.ResetWrittenCount();
            }
        }

        if (buffer.WrittenCount > 0)
            await response.Body.WriteAsync(buffer.WrittenMemory, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// <c>GET /api/analytics/export.csv</c> and <c>/api/analytics/export.jsonl</c>: the analytics summary and cost series
    /// of the last 14 days for the viewer's workspace, gated exactly like the audit export. CSV text cells that a
    /// spreadsheet would evaluate (<c>= + - @</c>, tab, CR) are neutralized with a leading apostrophe.
    /// </summary>
    private static async Task ExportAnalyticsAsync(HttpContext context, bool csv)
    {
        IServiceProvider services = context.RequestServices;
        if (await ResolveAccessAsync(context).ConfigureAwait(false) is not { } identity)
            return;

        CancellationToken ct = context.RequestAborted;
        DateTimeOffset now = (services.GetService<TimeProvider>() ?? TimeProvider.System).GetUtcNow();
        AnalyticsPageProjection analytics = await services.GetRequiredService<INoeProjectionReader>()
            .GetAnalyticsPageAsync(identity.WorkspaceId, now - AnalyticsExportWindow, now, ct)
            .ConfigureAwait(false);

        HttpResponse response = context.Response;
        response.StatusCode = StatusCodes.Status200OK;
        response.ContentType = csv ? CsvContentType : NdjsonContentType;
        response.Headers.CacheControl = "no-store";
        response.Headers.XContentTypeOptions = "nosniff";
        response.Headers.ContentDisposition = csv
            ? "attachment; filename=\"noe-analytics.csv\""
            : "attachment; filename=\"noe-analytics.jsonl\"";

        byte[] body = csv ? AnalyticsCsv(analytics) : AnalyticsJsonl(analytics);
        await response.Body.WriteAsync(body, ct).ConfigureAwait(false);
    }

    private static (string Metric, string Value)[] AnalyticsSummary(AnalyticsPageProjection a) =>
    [
        ("window_start", a.WindowStart.ToString("O", CultureInfo.InvariantCulture)),
        ("window_end", a.WindowEnd.ToString("O", CultureInfo.InvariantCulture)),
        ("total_runs", a.TotalRuns.ToString(CultureInfo.InvariantCulture)),
        ("merged_prs", a.MergedPrCount.ToString(CultureInfo.InvariantCulture)),
        ("auto_merged_prs", a.AutoMergedPrCount.ToString(CultureInfo.InvariantCulture)),
        ("input_tokens", a.TotalInputTokens.ToString(CultureInfo.InvariantCulture)),
        ("output_tokens", a.TotalOutputTokens.ToString(CultureInfo.InvariantCulture)),
        ("estimated_cost_usd", a.TotalEstimatedCostUsd.ToString(CultureInfo.InvariantCulture)),
        ("median_verify_to_merge_minutes", a.MedianVerifyToMergeMinutes.ToString("R", CultureInfo.InvariantCulture)),
    ];

    public static byte[] AnalyticsCsv(AnalyticsPageProjection analytics)
    {
        var builder = new StringBuilder(512).Append("section,metric,value\r\n");
        foreach ((string metric, string value) in AnalyticsSummary(analytics))
            builder.Append("summary,").Append(CsvCell(metric)).Append(',').Append(CsvCell(value)).Append("\r\n");
        foreach (AnalyticsSeriesPoint point in analytics.CostSeries)
        {
            builder.Append("cost_usd,").Append(CsvCell(point.Label)).Append(',')
                .Append(point.Value.ToString(CultureInfo.InvariantCulture)).Append("\r\n");
        }

        return Encoding.UTF8.GetBytes(builder.ToString());
    }

    public static byte[] AnalyticsJsonl(AnalyticsPageProjection analytics)
    {
        var buffer = new ArrayBufferWriter<byte>(1024);
        using var writer = new Utf8JsonWriter(buffer);
        writer.WriteStartObject();
        writer.WriteString("type", "summary");
        writer.WriteString("windowStart", analytics.WindowStart);
        writer.WriteString("windowEnd", analytics.WindowEnd);
        writer.WriteNumber("totalRuns", analytics.TotalRuns);
        writer.WriteNumber("mergedPrs", analytics.MergedPrCount);
        writer.WriteNumber("autoMergedPrs", analytics.AutoMergedPrCount);
        writer.WriteNumber("inputTokens", analytics.TotalInputTokens);
        writer.WriteNumber("outputTokens", analytics.TotalOutputTokens);
        writer.WriteNumber("estimatedCostUsd", analytics.TotalEstimatedCostUsd);
        writer.WriteNumber("medianVerifyToMergeMinutes", analytics.MedianVerifyToMergeMinutes);
        writer.WriteEndObject();
        writer.Flush();
        buffer.Write("\n"u8);
        foreach (AnalyticsSeriesPoint point in analytics.CostSeries)
        {
            writer.Reset(buffer);
            writer.WriteStartObject();
            writer.WriteString("type", "cost");
            writer.WriteString("label", point.Label);
            writer.WriteNumber("usd", point.Value);
            writer.WriteEndObject();
            writer.Flush();
            buffer.Write("\n"u8);
        }

        return buffer.WrittenSpan.ToArray();
    }

    /// <summary>One RFC 4180 CSV cell; text a spreadsheet would treat as a formula gets a leading apostrophe.</summary>
    public static string CsvCell(string? value)
    {
        value ??= string.Empty;
        if (value.Length > 0 && value[0] is '=' or '+' or '-' or '@' or '\t' or '\r')
            value = "'" + value;
        return value.AsSpan().IndexOfAny(",\"\r\n") >= 0 ? "\"" + value.Replace("\"", "\"\"", StringComparison.Ordinal) + "\"" : value;
    }

    private static async Task UploadAsync(HttpContext context)
    {
        HttpRequest request = context.Request;
        CancellationToken ct = context.RequestAborted;
        if (!NoeCommandRequest.HasAntiForgeryHeader(request))
        {
            await WriteJsonAsync(context, 403, Json(static w => w.WriteString("error", "csrf"))).ConfigureAwait(false);
            return;
        }

        if (await ResolveAccessAsync(context).ConfigureAwait(false) is not { } access)
            return;
        if (access.Actor.WorkspaceRole == WorkspaceRole.Viewer)
        {
            await WriteJsonAsync(context, 403, null).ConfigureAwait(false);
            return;
        }

        IServiceProvider services = context.RequestServices;
        var store = services.GetService<AttachmentCasStore>();
        if (store is null && !access.Demo)
        {
            await WriteJsonAsync(context, 503, Json(static w => w.WriteString("error", "storage_unavailable"))).ConfigureAwait(false);
            return;
        }
        if (!MediaTypeHeaderValue.TryParse(request.ContentType, out var mediaType)
            || !mediaType.MediaType.Equals("multipart/form-data", StringComparison.OrdinalIgnoreCase)
            || HeaderUtilities.RemoveQuotes(mediaType.Boundary).Value is not { Length: > 0 and <= 200 })
        {
            await WriteJsonAsync(context, 415, Json(static w => w.WriteString("error", "multipart_required"))).ConfigureAwait(false);
            return;
        }

        long maxBytes = services.GetRequiredService<IOptions<NoeWebStreamingOptions>>().Value.MaxUploadBytes;
        if (store is null)
            maxBytes = Math.Min(maxBytes, NoeDemoState.MaxStoredBytes);
        long cap = Math.Min(maxBytes, long.MaxValue - 65536) + 65536;
        NoeDemoState.Attachment upload;
        ThreadId? thread = null;
        try
        {
            var form = await ReadFormBoundedAsync(request, cap, ct).ConfigureAwait(false);
            if (form.Files.Count != 1 || form.Files["file"] is not { } file
                || !ContentDispositionHeaderValue.TryParse(file.ContentDisposition, out var disposition)
                || UnsafeFileName(file.FileName)
                || UnsafeFileName(HeaderUtilities.RemoveQuotes(disposition.FileName).Value)
                || UnsafeFileName(HeaderUtilities.RemoveQuotes(disposition.FileNameStar).Value))
            {
                await WriteJsonAsync(context, 400, Json(static w => w.WriteString("error", "invalid_file"))).ConfigureAwait(false);
                return;
            }

            if (form.TryGetValue("threadId", out var threadId))
            {
                if (!ThreadId.TryParse(threadId.ToString(), out var parsed)
                    || await FindThreadProjectAsync(services.GetRequiredService<INoeProjectionReader>(), access.WorkspaceId, parsed, ct).ConfigureAwait(false) is null)
                {
                    await WriteJsonAsync(context, 400, Json(static w => w.WriteString("error", "invalid_thread"))).ConfigureAwait(false);
                    return;
                }
                thread = parsed;
            }

            if (file.Length > maxBytes)
                throw TooLarge();
            using Stream stream = file.OpenReadStream();
            byte[]? bytes = null;
            Sha256Digest digest;
            if (store is not null)
            {
                var staged = await store.StageAsync(stream, maxBytes, ct).ConfigureAwait(false);
                digest = staged.Digest;
            }
            else
            {
                bytes = new byte[checked((int)file.Length)];
                await stream.ReadExactlyAsync(bytes, ct).ConfigureAwait(false);
                digest = Sha256Digest.Compute(bytes);
            }

            upload = new(digest.Value, SanitizeFileName(file.FileName), file.Length, SanitizeContentType(file.ContentType));
            if (!services.GetRequiredService<NoeDemoState>().StoreUpload(access.WorkspaceId, access.UserId, thread, upload, bytes, store?.CasRootPath))
            {
                await WriteJsonAsync(context, 503, Json(static w => w.WriteString("error", "storage_full"))).ConfigureAwait(false);
                return;
            }
        }
        catch (Exception ex) when (ex is AttachmentTooLargeException or BadHttpRequestException { StatusCode: 413 })
        {
            await WriteJsonAsync(context, 413, Json(static w => w.WriteString("error", "too_large"))).ConfigureAwait(false);
            return;
        }
        catch (InvalidDataException)
        {
            await WriteJsonAsync(context, 400, Json(static w => w.WriteString("error", "bad_multipart"))).ConfigureAwait(false);
            return;
        }
        catch (IOException)
        {
            await WriteJsonAsync(context, 503, Json(static w => w.WriteString("error", "storage_unavailable"))).ConfigureAwait(false);
            return;
        }

        await WriteJsonAsync(context, StatusCodes.Status201Created, Json(w =>
        {
            w.WriteString("attachmentId", upload.Id);
            w.WriteString("id", upload.Id);
            w.WriteString("name", upload.Name);
            w.WriteNumber("size", upload.Size);
            w.WriteString("contentType", upload.ContentType);
            w.WriteString("sha256", upload.Digest);
            if (thread is { } tid)
                w.WriteString("threadId", tid.Value);
        })).ConfigureAwait(false);
    }

    private const string BootstrapScript =
        "(function(){var s=document.getElementById('s');var m=/^#c=([^&]{8,1024})$/.exec(location.hash);"
        + "history.replaceState(null,'',location.pathname);"
        + "if(!m){s.textContent='This sign-in link is missing its code.';return;}"
        + "var code;try{code=decodeURIComponent(m[1]);}catch(e){s.textContent='This sign-in link is malformed.';return;}"
        + "fetch('/auth/bootstrap',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','X-Noe-Csrf':'1'},body:JSON.stringify({code:code})})"
        + ".then(function(r){if(r.ok){location.replace('/');}else{s.textContent='This sign-in link has expired or was already used.';}},"
        + "function(){s.textContent='Could not reach Noe. Check the connection and reload.';});})();";

    private static readonly string BootstrapScriptHash = Convert.ToBase64String(SHA256.HashData(Encoding.UTF8.GetBytes(BootstrapScript)));

    /// <summary>
    /// The loopback sign-in landing page. The one-use code travels in the URL fragment (<c>#c=</c>), which browsers
    /// never send to servers or put in Referer headers; the page strips it from history and POSTs it once.
    /// </summary>
    private static Task WriteBootstrapPageAsync(HttpContext context)
    {
        HttpResponse response = context.Response;
        response.StatusCode = StatusCodes.Status200OK;
        response.ContentType = "text/html; charset=utf-8";
        response.Headers.CacheControl = "no-store";
        response.Headers.XContentTypeOptions = "nosniff";
        response.Headers["Referrer-Policy"] = "no-referrer";
        response.Headers.XFrameOptions = "DENY";
        response.Headers.ContentSecurityPolicy =
            $"default-src 'none'; script-src 'sha256-{BootstrapScriptHash}'; connect-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

        string html = "<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"robots\" content=\"noindex\">"
            + "<meta name=\"referrer\" content=\"no-referrer\"><title>Signing in · Noe</title>"
            + "<style>body{font:15px system-ui,sans-serif;background:#000;color:#e6e6e6;display:grid;place-items:center;min-height:100vh;margin:0}</style>"
            + "</head><body><p id=\"s\" role=\"status\">Signing you in…</p><script>" + BootstrapScript + "</script></body></html>";
        return response.WriteAsync(html, context.RequestAborted);
    }

    /// <summary>Exchanges a one-use bootstrap code for a device session cookie. The code is never logged or echoed.</summary>
    private static async Task ExchangeBootstrapCodeAsync(HttpContext context)
    {
        HttpRequest request = context.Request;
        CancellationToken ct = context.RequestAborted;
        context.Response.Headers.CacheControl = "no-store";
        if (!NoeCommandRequest.HasAntiForgeryHeader(request))
        {
            await WriteJsonAsync(context, StatusCodes.Status403Forbidden, Json(static w => w.WriteString("error", "csrf"))).ConfigureAwait(false);
            return;
        }

        IServiceProvider services = context.RequestServices;
        if (services.GetService<IDeviceSessionTokenService>() is not { } sessions)
        {
            await WriteJsonAsync(context, StatusCodes.Status503ServiceUnavailable, Json(static w => w.WriteString("error", "identity_unavailable"))).ConfigureAwait(false);
            return;
        }

        byte[]? body = await ReadBoundedAsync(request, MaxBootstrapBodyBytes, ct).ConfigureAwait(false);
        if (body is null)
        {
            await WriteJsonAsync(context, StatusCodes.Status413PayloadTooLarge, Json(static w => w.WriteString("error", "too_large"))).ConfigureAwait(false);
            return;
        }

        string? code = null;
        string? deviceId = null;
        try
        {
            using JsonDocument document = JsonDocument.Parse(body);
            if (document.RootElement.ValueKind == JsonValueKind.Object)
            {
                if (document.RootElement.TryGetProperty("code", out JsonElement c) && c.ValueKind == JsonValueKind.String)
                    code = c.GetString();
                if (document.RootElement.TryGetProperty("deviceId", out JsonElement d) && d.ValueKind == JsonValueKind.String)
                    deviceId = d.GetString();
            }
        }
        catch (JsonException)
        {
            code = null;
        }

        if (code is null || code.Length is < 8 or > 1024 || code.Any(char.IsControl))
        {
            await WriteJsonAsync(context, StatusCodes.Status400BadRequest, Json(static w => w.WriteString("error", "invalid_code"))).ConfigureAwait(false);
            return;
        }

        deviceId = ValidDeviceId(deviceId) ?? ValidDeviceId(request.Cookies[DeviceCookieName]) ?? NoeConnectionIds.New();
        Sha256Digest userAgent = IdentityTokens.ComputeUserAgentDigest(request.Headers.UserAgent.ToString());
        NoeResult<IssuedDeviceSession> result = await sessions
            .ExchangeBootstrapCodeWithTokenAsync(new BootstrapCodeExchange(code, deviceId, userAgent), ct)
            .ConfigureAwait(false);

        if (!result.IsSuccess)
        {
            await WriteJsonAsync(context, StatusCodes.Status401Unauthorized, Json(static w => w.WriteString("error", "invalid_or_expired"))).ConfigureAwait(false);
            return;
        }

        IssuedDeviceSession issued = result.Value;
        NoeHostGuardOptions options = GuardOptions(services);
        bool secure = request.IsHttps;
        context.Response.Cookies.Append(DeviceCookieName, deviceId, new CookieOptions
        {
            HttpOnly = true,
            SameSite = SameSiteMode.Strict,
            Secure = secure,
            Path = "/",
            IsEssential = true,
            MaxAge = TimeSpan.FromDays(400),
        });
        NoeHostGuards.AppendSessionCookie(context, issued, options);
        // HostOriginCsrfGuard expects a nonempty custom header, not a second bearer credential.
        context.Response.Headers[options.CsrfHeaderName] = "1";
        await WriteJsonAsync(context, StatusCodes.Status200OK, Json(w =>
        {
            w.WriteString("csrf", "1");
            w.WriteString("expiresAt", issued.AbsoluteExpiresAt);
            if (issued.WorkspaceId is { } workspace)
                w.WriteString("workspaceId", workspace.Value);
        })).ConfigureAwait(false);
    }

    private static NoeHostGuardOptions GuardOptions(IServiceProvider services) =>
        services.GetService<HostOriginCsrfGuard>()?.Options ?? services.GetRequiredService<IOptions<NoeHostGuardOptions>>().Value;

    private static string? ValidDeviceId(string? value) =>
        value is { Length: >= 8 and <= 128 } && value.All(static ch => char.IsAsciiLetterOrDigit(ch) || ch is '-' or '_') ? value : null;

    // ---- shared helpers -----------------------------------------------------------------------------------------

    private static string ApplyThemeSelection(HttpContext context)
    {
        if (NoeThemeSelection.FromQuery(context.Request) is { } chosen)
            context.Response.Cookies.Append(NoeThemeSelection.CookieName, chosen, ThemeCookieOptions(context.Request));

        return NoeThemeSelection.Resolve(context.Request);
    }

    /// <summary>Not HttpOnly: the client theme toggle may rewrite it.</summary>
    private static CookieOptions ThemeCookieOptions(HttpRequest request) => new()
    {
        Path = "/",
        SameSite = SameSiteMode.Lax,
        Secure = request.IsHttps,
        IsEssential = true,
        MaxAge = TimeSpan.FromDays(365),
    };

    private static void ApplyPageHeaders(HttpResponse response)
    {
        IHeaderDictionary headers = response.Headers;
        headers.CacheControl = "no-store";
        headers.TryAdd(HeaderNames.XContentTypeOptions, "nosniff");
        headers.TryAdd("Referrer-Policy", "same-origin");
        headers.TryAdd(HeaderNames.XFrameOptions, "DENY");
    }

    private static string StateName(NeedsYouState state) => state.ToString().ToLowerInvariant();

    private static bool IsValidSecretName(string? name) =>
        name is { Length: > 0 and <= 128 }
        && (char.IsAsciiLetter(name[0]) || name[0] == '_')
        && name.All(static ch => char.IsAsciiLetterOrDigit(ch) || ch is '_' or '-' or '.');

    private static string? Truncate(string? value, int maxLength) =>
        value is null ? null : value.Length <= maxLength ? value : value[..maxLength];

    private static bool UnsafeFileName(string? name) =>
        name is not null && (name.Trim() is "." or ".." || name.AsSpan().IndexOfAny('/', '\\', '\0') >= 0);

    private static string SanitizeFileName(string? name)
    {
        string candidate = (name ?? string.Empty).Trim();
        var builder = new StringBuilder(Math.Min(candidate.Length, 255));
        foreach (char ch in candidate)
        {
            if (builder.Length == 255)
                break;
            if (!char.IsControl(ch) && ch is not ('"' or '\\' or '/' or '<' or '>'))
                builder.Append(ch);
        }

        return builder.Length == 0 ? "upload.bin" : builder.ToString();
    }

    private static string SanitizeContentType(string? contentType) =>
        MediaTypeHeaderValue.TryParse(contentType, out MediaTypeHeaderValue? parsed)
        && parsed.MediaType.Value is { Length: > 0 and <= 127 } media
        && media.All(static ch => char.IsAsciiLetterOrDigit(ch) || ch is '/' or '.' or '+' or '-')
            ? media.ToLowerInvariant()
            : "application/octet-stream";

    private static string JsString(string value) => "'" + JavaScriptEncoder.Default.Encode(value) + "'";

    private static string Json(Action<Utf8JsonWriter> write) => Encoding.UTF8.GetString(NoeStreamDom.WriteSignals(write));

    private static async Task WriteJsonAsync(HttpContext context, int statusCode, string? json)
    {
        HttpResponse response = context.Response;
        response.StatusCode = statusCode;
        response.Headers.CacheControl = "no-store";
        if (json is null || statusCode == StatusCodes.Status204NoContent)
            return;

        response.ContentType = "application/json; charset=utf-8";
        await response.WriteAsync(json, context.RequestAborted).ConfigureAwait(false);
    }

    private static Task WritePlainAsync(HttpContext context, int statusCode, string body)
    {
        HttpResponse response = context.Response;
        response.StatusCode = statusCode;
        response.ContentType = "text/plain; charset=utf-8";
        response.Headers.CacheControl = "no-store";
        return response.WriteAsync(body, context.RequestAborted);
    }

    private static long LimitBody(HttpRequest request, long cap)
    {
        if (request.HttpContext.Features.Get<IHttpMaxRequestBodySizeFeature>() is { } feature)
        {
            if (feature.MaxRequestBodySize is { } existing && existing <= cap)
                return existing;
            if (!feature.IsReadOnly)
                feature.MaxRequestBodySize = cap;
        }
        return cap;
    }

    private static BadHttpRequestException TooLarge() => new("Request body too large.", StatusCodes.Status413PayloadTooLarge);

    // Multipart section limits alone do not constrain the sum of fields or chunked transfers.
    private sealed class LimitedBody(Stream inner, long cap) : Stream
    {
        private long _remaining = cap;
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override int Read(byte[] buffer, int offset, int count) => Count(inner.Read(buffer, offset, count));
        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) =>
            Count(await inner.ReadAsync(buffer, cancellationToken).ConfigureAwait(false));
        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
            ReadAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();

        private int Count(int read) => (_remaining -= read) < 0 ? throw TooLarge() : read;
    }

    private static async Task<IFormCollection> ReadFormBoundedAsync(HttpRequest request, long cap, CancellationToken ct)
    {
        cap = LimitBody(request, cap);
        if (request.ContentLength > cap)
            throw TooLarge();

        Stream original = request.Body;
        using var counted = new LimitedBody(original, cap);
        request.Body = counted;
        try
        {
            IFormCollection form = await request.ReadFormAsync(new FormOptions
            {
                ValueCountLimit = 64,
                KeyLengthLimit = 256,
                ValueLengthLimit = (int)Math.Min(cap, int.MaxValue),
                MultipartBodyLengthLimit = cap,
                MultipartHeadersLengthLimit = 16 * 1024,
                BufferBodyLengthLimit = cap,
            }, ct).ConfigureAwait(false);
            await counted.CopyToAsync(Stream.Null, ct).ConfigureAwait(false);
            return form;
        }
        finally
        {
            request.Body = original;
        }
    }

    /// <summary>Reads at most <paramref name="maxBytes"/>; <see langword="null"/> when the body is larger.</summary>
    private static async ValueTask<byte[]?> ReadBoundedAsync(HttpRequest request, int maxBytes, CancellationToken ct)
    {
        maxBytes = (int)LimitBody(request, maxBytes);
        if (request.ContentLength > maxBytes)
            return null;

        byte[] rented = ArrayPool<byte>.Shared.Rent(Math.Min(maxBytes, 16 * 1024));
        var buffer = new ArrayBufferWriter<byte>(rented.Length);
        try
        {
            int read;
            while ((read = await request.Body.ReadAsync(rented, ct).ConfigureAwait(false)) > 0)
            {
                if (buffer.WrittenCount + read > maxBytes)
                    return null;
                buffer.Write(rented.AsSpan(0, read));
            }

            return buffer.WrittenSpan.ToArray();
        }
        catch (BadHttpRequestException ex) when (ex.StatusCode == 413)
        {
            return null;
        }
        finally
        {
            buffer.Clear();
            ArrayPool<byte>.Shared.Return(rented, clearArray: true);
        }
    }

    /// <summary>A command body: JSON (Datastar signals, <c>noe.js</c>) or a form post (Datastar <c>contentType: 'form'</c>).</summary>
    private sealed class CommandInput : IDisposable
    {
        private readonly JsonDocument? _json;
        private readonly IFormCollection? _form;

        private CommandInput(JsonDocument? json, IFormCollection? form)
        {
            _json = json;
            _form = form;
        }

        public static async ValueTask<(CommandInput? Input, int FailureStatus)> ReadAsync(HttpRequest request, int maxBytes, CancellationToken ct)
        {
            if (request.ContentLength > maxBytes)
                return (null, StatusCodes.Status413PayloadTooLarge);

            if (request.HasFormContentType)
            {
                try
                {
                    IFormCollection form = await ReadFormBoundedAsync(request, maxBytes, ct).ConfigureAwait(false);
                    return (new CommandInput(null, form), 0);
                }
                catch (Exception ex) when (ex is InvalidDataException or BadHttpRequestException { StatusCode: 413 })
                {
                    return (null, StatusCodes.Status413PayloadTooLarge);
                }
            }

            byte[]? body = await ReadBoundedAsync(request, maxBytes, ct).ConfigureAwait(false);
            if (body is null)
                return (null, StatusCodes.Status413PayloadTooLarge);
            if (body.AsSpan().Trim(" \t\r\n"u8).IsEmpty)
                return (new CommandInput(null, null), 0);

            try
            {
                return (new CommandInput(JsonDocument.Parse(body, new JsonDocumentOptions { MaxDepth = 32 }), null), 0);
            }
            catch (JsonException)
            {
                return (null, StatusCodes.Status400BadRequest);
            }
        }

        public IFormFile? FileField(string name) => _form?.Files[name];

        public string? Get(string name)
        {
            if (_form is not null && _form.TryGetValue(name, out StringValues values) && !StringValues.IsNullOrEmpty(values))
                return values.ToString();

            if (TryGetProperty(name, out JsonElement value))
            {
                return value.ValueKind switch
                {
                    JsonValueKind.String => value.GetString(),
                    JsonValueKind.Number => value.GetRawText(),
                    JsonValueKind.True => "true",
                    JsonValueKind.False => "false",
                    _ => null,
                };
            }

            return null;
        }

        public bool? GetBool(string name) => Get(name)?.Trim().ToLowerInvariant() switch
        {
            "true" or "1" or "on" or "yes" => true,
            "false" or "0" or "off" or "no" => false,
            _ => null,
        };

        public void Dispose() => _json?.Dispose();

        /// <summary>
        /// The body in a stable form: form fields or top-level JSON properties sorted by name, with their raw values.
        /// Two requests that mean the same command produce the same bytes regardless of field order.
        /// </summary>
        public byte[] CanonicalBody()
        {
            var buffer = new ArrayBufferWriter<byte>();
            using (var writer = new Utf8JsonWriter(buffer))
            {
                writer.WriteStartArray();
                if (_form is not null)
                {
                    foreach (KeyValuePair<string, StringValues> field in _form.OrderBy(static f => f.Key, StringComparer.Ordinal))
                    {
                        writer.WriteStringValue(field.Key);
                        writer.WriteStartArray();
                        foreach (string? value in field.Value)
                            writer.WriteStringValue(value);
                        writer.WriteEndArray();
                    }

                    foreach (IFormFile file in _form.Files.OrderBy(static f => f.Name, StringComparer.Ordinal).ThenBy(static f => f.FileName, StringComparer.Ordinal))
                    {
                        writer.WriteStringValue("file:" + file.Name);
                        writer.WriteStringValue(file.FileName);
                        writer.WriteNumberValue(file.Length);
                    }
                }
                else if (_json?.RootElement is { } root)
                {
                    if (root.ValueKind == JsonValueKind.Object)
                    {
                        foreach (JsonProperty property in root.EnumerateObject().OrderBy(static p => p.Name, StringComparer.Ordinal))
                        {
                            writer.WriteStringValue(property.Name);
                            property.Value.WriteTo(writer);
                        }
                    }
                    else
                    {
                        root.WriteTo(writer);
                    }
                }

                writer.WriteEndArray();
            }

            return buffer.WrittenSpan.ToArray();
        }

        public bool TryGetProperty(string name, out JsonElement value)
        {
            if (_json?.RootElement is { ValueKind: JsonValueKind.Object } root)
            {
                foreach (JsonProperty property in root.EnumerateObject())
                {
                    if (string.Equals(property.Name, name, StringComparison.OrdinalIgnoreCase))
                    {
                        value = property.Value;
                        return true;
                    }
                }
            }

            value = default;
            return false;
        }
    }
}
