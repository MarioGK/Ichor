using System.Buffers;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Http.HttpResults;
using Microsoft.AspNetCore.Routing;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Microsoft.Extensions.Primitives;
using Microsoft.Net.Http.Headers;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Ui;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Identity.Shares;
using Noe.Primitives;
using Noe.Web.Pages.Host;
using Noe.Web.Pages.Onboarding;
using Noe.Web.Projections;
using Noe.Web.Sse;
using Noe.Web.Streaming;
using SameSiteMode = Microsoft.AspNetCore.Http.SameSiteMode;

namespace Noe.Web.Endpoints;

/// <summary>
/// U05 application endpoints: full-page SSR routes, their <c>/frag/*</c> Datastar twins, <c>/cmd/*</c> mutations,
/// the share snapshot page and a few utilities. The base transport (<c>/sse/app</c>, <c>/cmd/ui/*</c>,
/// <c>/_noe/livez</c>, <c>/_noe/readyz</c>) is mapped by <see cref="NoeWebEndpoints.MapNoeWebCore"/>.
/// </summary>
public static class NoeAppEndpoints
{
    public const string AuditExportPattern = "/api/audit/export.jsonl";
    public const string BootstrapPattern = "/auth/bootstrap";
    public const string NdjsonContentType = "application/x-ndjson";
    public const string DeviceCookieName = "noe_device";

    private const int MaxMessageChars = 32_000;
    private const int MaxAnswerChars = 8_000;
    private const int MaxClientCommandIdLength = 128;
    private const int MaxBootstrapBodyBytes = 4 * 1024;
    private const int MaxInlineCssBytes = 1024 * 1024;
    private const int AuditExportLimit = 10_000;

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

        endpoints.MapGet("/s/{token}", static context => RenderSharedSnapshotAsync(context)).WithDisplayName("Noe share snapshot");

        foreach (string pattern in MainFragmentPatterns)
            endpoints.MapGet(pattern, static context => RenderMainFragmentAsync(context)).WithDisplayName("Noe fragment " + pattern);

        endpoints.MapGet("/frag/p/{slug}/pane/{tab}", static context => RenderPaneFragmentAsync(context)).WithDisplayName("Noe fragment pane");
        endpoints.MapGet("/frag/needs-you", static context => RenderNeedsYouFragmentAsync(context)).WithDisplayName("Noe fragment needs-you");
        endpoints.MapGet("/frag/palette", static context => RenderPaletteFragmentAsync(context)).WithDisplayName("Noe fragment palette");

        MapCommands(endpoints);

        endpoints.MapGet(AuditExportPattern, static context => ExportAuditAsync(context)).WithDisplayName("Noe audit export");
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
        if (services.GetRequiredService<NoeSseViewerResolver>().ResolveIdentity(context) is not { } identity)
        {
            await WritePlainAsync(context, StatusCodes.Status401Unauthorized, "Sign in required").ConfigureAwait(false);
            return;
        }

        string theme = ApplyThemeSelection(context);
        NoeAppViewComposer composer = services.GetRequiredService<NoeAppViewComposer>();
        ViewerContext viewer = composer.CreateViewer(identity.WorkspaceId, identity.UserId, theme);
        string cid = NoeConnectionIds.New();
        NoeAppPageModel page = await composer.ComposePageAsync(route, viewer, cid, context.RequestAborted).ConfigureAwait(false);

        // The tab's SSE connection (/sse/app?cid=) starts focused on what this page shows.
        services.GetRequiredService<NoeTabRouteRegistry>().Record(cid, route, page.Main.ProjectId, page.Main.ThreadId);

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
        if (ResolveShareId(context.Request.RouteValues["token"] as string) is { } snapshotId
            && await reader.GetShareSnapshotAsync(snapshotId, ct).ConfigureAwait(false) is { } found)
        {
            bool live = !found.Revoked && (found.ExpiresAt is not { } expires || expires > now);
            status = live ? StatusCodes.Status200OK : StatusCodes.Status410Gone;
            snapshot = live ? found : null;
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
        var sheets = new SharedSnapshotPage.Stylesheet[hrefs.Length];
        for (int i = 0; i < hrefs.Length; i++)
            sheets[i] = new SharedSnapshotPage.Stylesheet(hrefs[i], files is null ? null : await ReadInlineCssAsync(files, hrefs[i], ct).ConfigureAwait(false));

        return sheets;
    }

    private static async ValueTask<string?> ReadInlineCssAsync(IFileProvider files, string href, CancellationToken ct)
    {
        IFileInfo file = files.GetFileInfo(href.TrimStart('/'));
        if (!file.Exists || file.IsDirectory || file.Length is <= 0 or > MaxInlineCssBytes)
            return null;

        Stream stream = file.CreateReadStream();
        await using (stream.ConfigureAwait(false))
        {
            using var text = new StreamReader(stream, Encoding.UTF8);
            string css = await text.ReadToEndAsync(ct).ConfigureAwait(false);

            // Never let stylesheet text close the <style> element it is inlined into.
            return css.Contains("</", StringComparison.Ordinal) ? null : css;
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

        string? cid = request.Query["cid"];
        if (NoeConnectionIds.IsValid(cid))
            services.GetRequiredService<NoeTabRouteRegistry>().Record(cid, route, main.ProjectId, main.ThreadId);

        // Navigation swaps in a fresh <main> (Replace): a morph would keep the previous thread's stream island and
        // composer, which carry data-ignore-morph.
        await DatastarFragmentResult.Create()
            .PatchComponent<MainRegion>(MainParameters(main, composer.CurrentStreamHead()), "#main", PatchMode.Replace)
            .ExecuteAsync(context)
            .ConfigureAwait(false);
    }

    private static async Task RenderPaneFragmentAsync(HttpContext context)
    {
        if (await ResolveViewerAsync(context).ConfigureAwait(false) is not { } viewer)
            return;

        HttpRequest request = context.Request;
        string slug = request.RouteValues["slug"] as string ?? string.Empty;
        string? tab = request.RouteValues["tab"] as string;
        NoeAppViewComposer composer = context.RequestServices.GetRequiredService<NoeAppViewComposer>();
        RenderFragment? pane = await composer.ComposePaneAsync(
                slug,
                tab,
                request.Query["threadId"],
                viewer,
                autoOpen: string.Equals(request.Query["open"], "1", StringComparison.Ordinal),
                context.RequestAborted)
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

    private static async Task RenderNeedsYouFragmentAsync(HttpContext context)
    {
        if (await ResolveViewerAsync(context).ConfigureAwait(false) is not { } viewer)
            return;

        NoeAppViewComposer composer = context.RequestServices.GetRequiredService<NoeAppViewComposer>();
        RenderFragment drawer = await composer
            .ComposeNeedsYouDrawerAsync(viewer, context.Request.Query["filter"], open: true, preserveOpenState: false, context.RequestAborted)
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
        if (services.GetRequiredService<NoeSseViewerResolver>().ResolveIdentity(context) is { } identity)
        {
            return services.GetRequiredService<NoeAppViewComposer>()
                .CreateViewer(identity.WorkspaceId, identity.UserId, NoeThemeSelection.Resolve(context.Request));
        }

        await WritePlainAsync(context, StatusCodes.Status401Unauthorized, "Sign in required").ConfigureAwait(false);
        return null;
    }

    private static ParameterView MainParameters(NoeMainModel main, long rev) =>
        ParameterView.FromDictionary(new Dictionary<string, object?>
        {
            [nameof(MainRegion.ChildContent)] = main.Content,
            [nameof(MainRegion.Route)] = main.Route.PathAndQuery,
            [nameof(MainRegion.Rev)] = (long?)rev,
        });

    private static ParameterView HostParameters(RenderFragment content) =>
        ParameterView.FromDictionary(new Dictionary<string, object?> { [nameof(FragmentHost.ChildContent)] = content });

    // ---- /cmd/* -------------------------------------------------------------------------------------------------

    private delegate ValueTask<CommandReply> CommandHandler(CommandContext command);

    /// <param name="Refresh">For Datastar requests: re-render <c>#main</c> (morph) and the Needs-you drawer.</param>
    /// <param name="Navigate">For Datastar requests: swap <c>#main</c> to this route and update the URL.</param>
    private sealed record CommandReply(
        int StatusCode,
        string? BodyJson = null,
        bool Refresh = false,
        NoeAppRoute? Navigate = null,
        string? SignalsJson = null,
        string? Script = null)
    {
        public static CommandReply Accepted(bool refresh = true, string? bodyJson = null) => new(StatusCodes.Status202Accepted, bodyJson, refresh);

        public static CommandReply Error(int statusCode, string code) => new(statusCode, Json(w => w.WriteString("error", code)));

        public static CommandReply NotFound => Error(StatusCodes.Status404NotFound, "not_found");

        public static CommandReply Unavailable => Error(StatusCodes.Status503ServiceUnavailable, "unavailable");
    }

    private sealed class CommandContext(HttpContext http, ViewerContext viewer, CommandInput input, string? clientCommandId)
    {
        public HttpContext Http => http;
        public ViewerContext Viewer => viewer;
        public CommandInput Input => input;
        public string? ClientCommandId => clientCommandId;
        public WorkspaceId WorkspaceId => viewer.WorkspaceId;
        public UserId UserId => viewer.UserId;
        public CancellationToken Ct => http.RequestAborted;
        public IServiceProvider Services => http.RequestServices;
        public INoeProjectionReader Reader => Services.GetRequiredService<INoeProjectionReader>();
        public SeededNoeProjectionReader? Seeded => Reader as SeededNoeProjectionReader;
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
    }

    private static void MapCommands(IEndpointRouteBuilder endpoints)
    {
        Command(endpoints, "/cmd/threads/{threadId}/messages", PostMessageAsync);
        Command(endpoints, "/cmd/threads/{threadId}/typing", TypingAsync);
        Command(endpoints, "/cmd/threads/{threadId}/takeover", static c => TakeoverAsync(c, takeOver: true));
        Command(endpoints, "/cmd/threads/{threadId}/handback", static c => TakeoverAsync(c, takeOver: false));
        Command(endpoints, "/cmd/threads/{threadId}/compact", CompactAsync);

        foreach (string action in (string[])["claim", "release", "answer", "approve", "dismiss"])
            Command(endpoints, "/cmd/needs-you/{requestId}/" + action, c => NeedsYouAsync(c, action));

        Command(endpoints, "/cmd/findings/{findingId}/triage", TriageFindingAsync);

        foreach (string action in (string[])["wake", "sleep", "evacuate", "delete"])
            Command(endpoints, "/cmd/sandboxes/{sandboxId}/" + action, c => SandboxAsync(c, action));

        Command(endpoints, "/cmd/backup/create", static c => AcknowledgeAsync(c, "backup.create"));
        Command(endpoints, "/cmd/backup/drill", static c => AcknowledgeAsync(c, "backup.drill"));
        Command(endpoints, "/cmd/ledger/reconcile", static c => ReconcileAsync(c, requireTile: false));
        Command(endpoints, "/cmd/ledger/resolve", static c => ReconcileAsync(c, requireTile: true));
        Command(endpoints, "/cmd/recoverability/reconcile", static c => ReconcileAsync(c, requireTile: false));
        Command(endpoints, "/cmd/recoverability/resolve", static c => ReconcileAsync(c, requireTile: true));
        Command(endpoints, "/cmd/events/dry-run", static c => AcknowledgeAsync(c, "events.dry_run", "deliveryId", "handlerId"));
        Command(endpoints, "/cmd/events/replay", static c => AcknowledgeAsync(c, "events.replay", "deliveryId", "handlerId"));
        Command(endpoints, "/cmd/events/emit", static c => AcknowledgeAsync(c, "events.emit", "kind"));
        Command(endpoints, "/cmd/webhooks/reconcile", static c => AcknowledgeAsync(c, "webhooks.reconcile"));
        Command(endpoints, "/cmd/drive/{slug}/save", DriveSaveAsync);
        Command(endpoints, "/cmd/share/create", ShareCreateAsync);
        Command(endpoints, "/cmd/share/revoke", ShareRevokeAsync);
        Command(endpoints, "/cmd/secrets/set", static c => SecretSetAsync(c, rotate: false));
        Command(endpoints, "/cmd/secrets/rotate", static c => SecretSetAsync(c, rotate: true));
        Command(endpoints, "/cmd/secrets/request-fulfill", SecretRequestFulfillAsync);
        Command(endpoints, "/cmd/workspace/invite", static c => AcknowledgeAsync(c, "workspace.invite", "role"));
        Command(endpoints, "/cmd/policy/freeze", static c => AcknowledgeAsync(c, "policy.freeze", "scope"));
        Command(endpoints, "/cmd/policy/unfreeze", static c => AcknowledgeAsync(c, "policy.unfreeze", "scope"));
        Command(endpoints, "/cmd/checkpoints/{checkpointId}/rollback", CheckpointRollbackAsync);
        Command(endpoints, "/cmd/settings/theme", ThemeAsync);
        Command(endpoints, "/cmd/onboarding/{**step}", OnboardingAsync);

        // Commands rendered by views whose backends land in later packets: authenticated, CSRF-checked, accepted.
        Command(endpoints, "/cmd/{**path}", static _ => ValueTask.FromResult(CommandReply.Accepted(refresh: false)));
    }

    private static void Command(IEndpointRouteBuilder endpoints, string pattern, CommandHandler handler) =>
        endpoints.MapPost(pattern, context => RunCommandAsync(context, handler)).WithDisplayName("Noe command " + pattern);

    private static async Task RunCommandAsync(HttpContext context, CommandHandler handler)
    {
        HttpRequest request = context.Request;
        CancellationToken ct = context.RequestAborted;
        if (!NoeCommandRequest.HasAntiForgeryHeader(request))
        {
            await WriteJsonAsync(context, StatusCodes.Status403Forbidden, Json(static w => w.WriteString("error", "csrf"))).ConfigureAwait(false);
            return;
        }

        IServiceProvider services = context.RequestServices;
        if (services.GetRequiredService<NoeSseViewerResolver>().ResolveIdentity(context) is not { } identity)
        {
            await WriteJsonAsync(context, StatusCodes.Status401Unauthorized, Json(static w => w.WriteString("error", "unauthenticated"))).ConfigureAwait(false);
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

            // Retries replay the first outcome (per user and route) instead of applying the mutation twice.
            NoeDemoState demo = services.GetRequiredService<NoeDemoState>();
            string? idempotencyKey = commandId is null ? null : string.Concat(identity.UserId.Value, "\n", request.Path.Value, "\n", commandId);
            if (idempotencyKey is not null && demo.TryGetCommand(idempotencyKey, out NoeDemoState.CommandOutcome prior))
            {
                await WriteJsonAsync(context, prior.StatusCode, prior.BodyJson).ConfigureAwait(false);
                return;
            }

            NoeAppViewComposer composer = services.GetRequiredService<NoeAppViewComposer>();
            ViewerContext viewer = composer.CreateViewer(identity.WorkspaceId, identity.UserId, NoeThemeSelection.Resolve(request));
            var command = new CommandContext(context, viewer, input, commandId);

            CommandReply reply;
            try
            {
                reply = await handler(command).ConfigureAwait(false);
            }
            catch (KeyNotFoundException)
            {
                reply = CommandReply.NotFound;
            }

            bool success = reply.StatusCode is >= 200 and < 300;
            if (success && idempotencyKey is not null && reply.StatusCode != StatusCodes.Status204NoContent)
                demo.RememberCommand(idempotencyKey, new NoeDemoState.CommandOutcome(reply.StatusCode, reply.BodyJson));

            if (success && IsDatastarRequest(request) && (reply.Refresh || reply.Navigate is not null || reply.SignalsJson is not null || reply.Script is not null))
            {
                await WriteCommandPatchesAsync(command, composer, reply).ConfigureAwait(false);
                return;
            }

            await WriteJsonAsync(context, reply.StatusCode, reply.BodyJson).ConfigureAwait(false);
        }
    }

    private static async Task WriteCommandPatchesAsync(CommandContext command, NoeAppViewComposer composer, CommandReply reply)
    {
        HttpContext context = command.Http;
        CancellationToken ct = command.Ct;
        DatastarFragmentResult result = DatastarFragmentResult.Create();

        NoeAppRoute? target = reply.Navigate ?? (reply.Refresh ? RouteFromReferer(context.Request) : null);
        if (target is not null)
        {
            NoeMainModel main = await composer.ComposeMainAsync(target, command.Viewer, ct).ConfigureAwait(false);

            // Refresh morphs (the live stream island and composer keep their state); navigation swaps.
            result.PatchComponent<MainRegion>(
                MainParameters(main, composer.CurrentStreamHead()),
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

        string text = c.Input.Get("text")?.Trim() ?? string.Empty;
        int attachments = c.Input.ArrayLength("attachments");
        if (text.Length == 0 && attachments == 0)
            return CommandReply.Error(StatusCodes.Status400BadRequest, "empty_message");
        if (text.Length > MaxMessageChars)
            return CommandReply.Error(StatusCodes.Status413PayloadTooLarge, "message_too_long");
        if (c.Mutator is not { } mutator)
            return CommandReply.Unavailable;
        if (await FindThreadProjectAsync(c, thread).ConfigureAwait(false) is not { } project)
            return CommandReply.NotFound;

        if (text.Length == 0)
            text = attachments == 1 ? "Attached 1 file." : $"Attached {attachments.ToString(CultureInfo.InvariantCulture)} files.";

        bool aside = c.Input.GetBool("aside") ?? false;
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
        await c.Publisher.PublishAsync(NoeStreamKinds.MessageCreated, payload, NoeStreamingJsonContext.Default.MessageCreatedPayload,
            c.WorkspaceId, project.ProjectId, thread, ct: c.Ct).ConfigureAwait(false);

        if (!aside && c.Services.GetRequiredService<IOptions<NoeWebStreamingOptions>>().Value.DemoBotReplies)
            StartDemoReply(c, mutator, project, thread);

        return new CommandReply(StatusCodes.Status202Accepted, Json(w =>
        {
            w.WriteString("blockId", block.BlockId);
            w.WriteNumber("seq", block.Seq);
            if (c.ClientCommandId is { } id)
                w.WriteString("clientCommandId", id);
        }));
    }

    private static async ValueTask<CommandReply> TypingAsync(CommandContext c)
    {
        if (!ThreadId.TryParse(c.Route("threadId"), out ThreadId thread)
            || await FindThreadProjectAsync(c, thread).ConfigureAwait(false) is not { } project)
        {
            return CommandReply.NotFound;
        }

        var payload = new TypingPayload(thread.Value, c.UserId.Value, c.Viewer.DisplayName, c.Input.GetBool("typing") ?? true, c.Input.GetBool("aside") ?? false);
        await c.Publisher.PublishAsync(NoeStreamKinds.Typing, payload, NoeStreamingJsonContext.Default.TypingPayload,
            c.WorkspaceId, project.ProjectId, thread, ct: c.Ct).ConfigureAwait(false);
        return new CommandReply(StatusCodes.Status204NoContent);
    }

    private static async ValueTask<CommandReply> TakeoverAsync(CommandContext c, bool takeOver)
    {
        if (!ThreadId.TryParse(c.Route("threadId"), out ThreadId thread)
            || await FindThreadProjectAsync(c, thread).ConfigureAwait(false) is not { } project)
        {
            return CommandReply.NotFound;
        }

        c.Demo.SetTakeover(thread, c.UserId, takeOver);
        var payload = new SwarmStatusPayload(ThreadId: thread.Value, Status: takeOver ? "taken-over" : "bot");
        await c.Publisher.PublishAsync(NoeStreamKinds.Status, payload, NoeStreamingJsonContext.Default.SwarmStatusPayload,
            c.WorkspaceId, project.ProjectId, thread, ct: c.Ct).ConfigureAwait(false);
        return CommandReply.Accepted();
    }

    private static async ValueTask<CommandReply> CompactAsync(CommandContext c)
    {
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

    private static async ValueTask<CommandReply> NeedsYouAsync(CommandContext c, string action)
    {
        if (!RequestId.TryParse(c.Route("requestId"), out RequestId requestId))
            return CommandReply.NotFound;
        if (c.Mutator is not { } mutator)
            return CommandReply.Unavailable;

        NeedsYouSummary? updated;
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
                string answer = (c.Input.Get("answer") ?? c.Input.Get("text") ?? c.Input.Get("answerText") ?? string.Empty).Trim();
                if (answer.Length == 0)
                    return CommandReply.Error(StatusCodes.Status400BadRequest, "empty_answer");
                if (answer.Length > MaxAnswerChars)
                    return CommandReply.Error(StatusCodes.Status413PayloadTooLarge, "answer_too_long");
                applied = mutator.TryAnswerNeedsYou(requestId, c.UserId, answer, out updated, out error);
                break;
            case "approve":
                applied = mutator.TryAnswerNeedsYou(requestId, c.UserId, "Approved.", out updated, out error);
                break;
            default: // dismiss
                applied = mutator.TryAnswerNeedsYou(requestId, c.UserId, "Dismissed.", out updated, out error);
                break;
        }

        if (!applied || updated is null)
            return NeedsYouFailure(error);

        await PublishNeedsYouAsync(c, updated).ConfigureAwait(false);
        return CommandReply.Accepted(bodyJson: Json(w =>
        {
            w.WriteString("requestId", updated.RequestId.Value);
            w.WriteString("state", StateName(updated.State));
        }));
    }

    private static CommandReply NeedsYouFailure(string? error) =>
        error is null || error.Contains("not found", StringComparison.OrdinalIgnoreCase)
            ? CommandReply.NotFound
            : new CommandReply(StatusCodes.Status409Conflict, Json(w =>
            {
                w.WriteString("error", "conflict");
                w.WriteString("message", error);
            }));

    private static async ValueTask PublishNeedsYouAsync(CommandContext c, NeedsYouSummary updated)
    {
        ShellProjection shell = await c.Reader.GetShellAsync(c.WorkspaceId, c.Ct).ConfigureAwait(false);
        var payload = new NeedsYouPayload(updated.RequestId.Value, StateName(updated.State), shell.OpenNeedsYouCount, updated.ProjectSlug, updated.ThreadId?.Value);
        await c.Publisher.PublishAsync(NoeStreamKinds.NeedsYou, payload, NoeStreamingJsonContext.Default.NeedsYouPayload,
            c.WorkspaceId, topic: NoeTopics.Workspace(c.WorkspaceId), ct: c.Ct).ConfigureAwait(false);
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
        if (c.Mutator is not { } mutator)
            return CommandReply.Unavailable;
        if (!mutator.TryTriageFinding(findingId, status, c.UserId, out _))
            return CommandReply.NotFound;

        string statusName = status.ToString().ToLowerInvariant();
        await c.PublishAsync("finding.triaged", Json(w =>
        {
            w.WriteString("findingId", findingId.Value);
            w.WriteString("status", statusName);
        })).ConfigureAwait(false);

        return CommandReply.Accepted(bodyJson: Json(w =>
        {
            w.WriteString("findingId", findingId.Value);
            w.WriteString("status", statusName);
        }));
    }

    private static async ValueTask<CommandReply> SandboxAsync(CommandContext c, string action)
    {
        if (!SandboxId.TryParse(c.Route("sandboxId"), out SandboxId sandboxId))
            return CommandReply.NotFound;

        SandboxesPageProjection page = await c.Reader.GetSandboxesPageAsync(c.WorkspaceId, c.Ct).ConfigureAwait(false);
        if (page.Sandboxes.FirstOrDefault(s => s.SandboxId == sandboxId) is not { } sandbox)
            return CommandReply.NotFound;

        SandboxState state = sandbox.State;
        bool toggle = action switch
        {
            "wake" => state is not (SandboxState.Running or SandboxState.Waking or SandboxState.Starting),
            "sleep" => state == SandboxState.Running,
            _ => false,
        };

        if (toggle)
        {
            if (c.Mutator is not { } mutator)
                return CommandReply.Unavailable;
            if (mutator.TryToggleSandboxSleep(sandboxId, out SandboxSummaryProjection? updated) && updated is not null)
                state = updated.State;
        }

        string stateName = state.ToString().ToLowerInvariant();
        await c.PublishAsync("sandbox." + action, Json(w =>
        {
            w.WriteString("sandboxId", sandboxId.Value);
            w.WriteString("state", stateName);
        })).ConfigureAwait(false);

        return CommandReply.Accepted(bodyJson: Json(w =>
        {
            w.WriteString("sandboxId", sandboxId.Value);
            w.WriteString("state", stateName);
        }));
    }

    private static async ValueTask<CommandReply> ReconcileAsync(CommandContext c, bool requireTile)
    {
        string? tile = c.Query("tile") ?? c.Input.Get("tile") ?? c.Input.Get("tileKey");
        if (tile is null && requireTile)
            return CommandReply.Error(StatusCodes.Status400BadRequest, "missing_tile");
        if (c.Mutator is not { } mutator)
            return CommandReply.Unavailable;

        List<string> reconciled = [];
        if (tile is not null)
        {
            if (!mutator.ReconcileTile(tile, out _))
                return CommandReply.NotFound;
            reconciled.Add(tile);
        }
        else
        {
            foreach (RecoverabilityTileProjection projection in await c.Reader.GetRecoverabilityTilesAsync(c.WorkspaceId, c.Ct).ConfigureAwait(false))
            {
                if (mutator.ReconcileTile(projection.Key, out _))
                    reconciled.Add(projection.Key);
            }
        }

        string json = Json(w =>
        {
            w.WriteStartArray("tiles");
            foreach (string key in reconciled)
                w.WriteStringValue(key);
            w.WriteEndArray();
        });
        await c.PublishAsync("recoverability.reconciled", json).ConfigureAwait(false);
        return CommandReply.Accepted(bodyJson: json);
    }

    private static async ValueTask<CommandReply> DriveSaveAsync(CommandContext c)
    {
        if (await c.Projects.FindBySlugAsync(c.WorkspaceId, c.Route("slug"), c.Ct).ConfigureAwait(false) is not { } project)
            return CommandReply.NotFound;

        string? path = Truncate(c.Input.Get("path") ?? c.Input.Get("docId"), 512);
        await c.PublishAsync("drive.saved", Json(w =>
        {
            w.WriteString("projectSlug", project.Slug);
            if (path is not null)
                w.WriteString("path", path);
        }), project.ProjectId).ConfigureAwait(false);
        return CommandReply.Accepted();
    }

    private static async ValueTask<CommandReply> ShareCreateAsync(CommandContext c)
    {
        if (c.Mutator is not { } mutator)
            return CommandReply.Unavailable;

        ProjectBotSummary? project = null;
        ThreadId thread = default;
        if (ThreadId.TryParse(c.Input.Get("threadId") ?? c.Query("threadId"), out ThreadId requested))
        {
            project = await FindThreadProjectAsync(c, requested).ConfigureAwait(false);
            thread = requested;
        }
        else
        {
            string? slug = c.Input.Get("projectSlug") ?? c.Input.Get("project") ?? c.Query("project") ?? RouteFromReferer(c.Http.Request)?.ProjectSlug;
            project = await c.Projects.FindBySlugAsync(c.WorkspaceId, slug, c.Ct).ConfigureAwait(false);
            if (project is not null)
                thread = project.BotThreadId;
        }

        if (project is null)
            return CommandReply.Error(StatusCodes.Status400BadRequest, "missing_thread");

        string title = Truncate(c.Input.Get("title")?.Trim(), 200) is { Length: > 0 } t ? t : $"{project.Name} snapshot";
        TimeSpan? ttl = int.TryParse(c.Input.Get("ttlHours"), NumberStyles.None, CultureInfo.InvariantCulture, out int hours) && hours is > 0 and <= 720
            ? TimeSpan.FromHours(hours)
            : null;

        SeededShareLinkMetadata share = mutator.CreateShareLink(project.ProjectId, thread, title, c.UserId, ttl);
        string json = Json(w =>
        {
            w.WriteString("snapshotId", share.SnapshotId.Value);
            w.WriteString("url", share.PublicPath);
            if (share.ExpiresAt is { } expires)
                w.WriteString("expiresAt", expires);
        });
        await c.PublishAsync("share.created", Json(w => w.WriteString("snapshotId", share.SnapshotId.Value)), project.ProjectId).ConfigureAwait(false);
        return new CommandReply(StatusCodes.Status201Created, json, Refresh: true);
    }

    private static async ValueTask<CommandReply> ShareRevokeAsync(CommandContext c)
    {
        string? raw = c.Input.Get("snapshotId") ?? c.Input.Get("shareId") ?? c.Input.Get("id") ?? c.Query("snapshotId") ?? c.Query("id");
        if (!ShareSnapshotId.TryParse(raw, out ShareSnapshotId snapshotId))
            return CommandReply.Error(StatusCodes.Status400BadRequest, "missing_snapshot");
        if (c.Mutator is not { } mutator)
            return CommandReply.Unavailable;
        if (!mutator.RevokeShareLink(snapshotId))
            return CommandReply.NotFound;

        await c.PublishAsync("share.revoked", Json(w => w.WriteString("snapshotId", snapshotId.Value))).ConfigureAwait(false);
        return CommandReply.Accepted();
    }

    /// <summary>Secret values are accepted once and never logged, echoed, published or remembered.</summary>
    private static async ValueTask<CommandReply> SecretSetAsync(CommandContext c, bool rotate)
    {
        string? name = (c.Input.Get("name") ?? c.Input.Get("secretName") ?? c.Input.Get("key"))?.Trim();
        if (!IsValidSecretName(name))
            return CommandReply.Error(StatusCodes.Status400BadRequest, "bad_secret_name");

        bool hasValue = !string.IsNullOrEmpty(c.Input.Get("value") ?? c.Input.Get("secretValue"));
        if (!rotate && !hasValue)
            return CommandReply.Error(StatusCodes.Status400BadRequest, "missing_value");

        string json = Json(w =>
        {
            w.WriteString("name", name);
            w.WriteString("status", rotate ? "rotation_requested" : "stored");
        });
        await c.PublishAsync(rotate ? "secret.rotated" : "secret.set", json).ConfigureAwait(false);
        return CommandReply.Accepted(bodyJson: json);
    }

    private static async ValueTask<CommandReply> SecretRequestFulfillAsync(CommandContext c)
    {
        if (!RequestId.TryParse(c.Query("requestId") ?? c.Input.Get("requestId"), out RequestId requestId))
            return CommandReply.Error(StatusCodes.Status400BadRequest, "missing_request");
        if (string.IsNullOrEmpty(c.Input.Get("secretValue") ?? c.Input.Get("value")))
            return CommandReply.Error(StatusCodes.Status400BadRequest, "missing_value");
        if (c.Mutator is not { } mutator)
            return CommandReply.Unavailable;

        // The answer text is a constant: the value goes to the vault, never into the request transcript.
        if (!mutator.TryAnswerNeedsYou(requestId, c.UserId, "Secret provided to the vault.", out NeedsYouSummary? updated, out string? error) || updated is null)
            return NeedsYouFailure(error);

        await PublishNeedsYouAsync(c, updated).ConfigureAwait(false);
        return CommandReply.Accepted(bodyJson: Json(w =>
        {
            w.WriteString("requestId", requestId.Value);
            w.WriteString("state", StateName(updated.State));
        }));
    }

    private static async ValueTask<CommandReply> CheckpointRollbackAsync(CommandContext c)
    {
        string? checkpoint = c.Route("checkpointId");
        if (string.IsNullOrWhiteSpace(checkpoint) || checkpoint.Length > 128)
            return CommandReply.NotFound;

        await c.PublishAsync("checkpoint.rollback", Json(w => w.WriteString("checkpointId", checkpoint))).ConfigureAwait(false);
        return CommandReply.Accepted();
    }

    private static ValueTask<CommandReply> ThemeAsync(CommandContext c)
    {
        string? requested = c.Query("theme") ?? c.Input.Get("theme");
        if (requested is not ("light" or "oled"))
            return ValueTask.FromResult(CommandReply.Error(StatusCodes.Status400BadRequest, "bad_theme"));

        c.Mutator?.SetDefaultTheme(requested);
        c.Http.Response.Cookies.Append(NoeThemeSelection.CookieName, requested, ThemeCookieOptions(c.Http.Request));
        return ValueTask.FromResult(new CommandReply(
            StatusCodes.Status200OK,
            Json(w => w.WriteString("theme", requested)),
            SignalsJson: Json(w => w.WriteString("_theme", requested)),
            Script: $"document.documentElement.dataset.theme={JsString(requested)};"));
    }

    private static async ValueTask<CommandReply> OnboardingAsync(CommandContext c)
    {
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

    /// <summary>Commands whose effects land in later packets: recorded on the stream and acknowledged.</summary>
    private static async ValueTask<CommandReply> AcknowledgeAsync(CommandContext c, string kind, params string[] echoFields)
    {
        string json = Json(w =>
        {
            w.WriteString("action", kind);
            foreach (string field in echoFields)
            {
                if (Truncate(c.Input.Get(field) ?? c.Query(field), 200) is { } value)
                    w.WriteString(field, value);
            }
        });
        await c.PublishAsync(kind, json).ConfigureAwait(false);
        return CommandReply.Accepted(bodyJson: Json(w => w.WriteString("status", "queued")));
    }

    private static async ValueTask<ProjectBotSummary?> FindThreadProjectAsync(CommandContext c, ThreadId thread)
    {
        ShellProjection shell = await c.Reader.GetShellAsync(c.WorkspaceId, c.Ct).ConfigureAwait(false);
        if (shell.Sidebar.Projects.FirstOrDefault(p => p.BotThreadId == thread) is { } bot)
            return bot;

        return c.Seeded?.GetThreadNavItems().FirstOrDefault(t => t.ThreadId == thread) is { } nav
            ? shell.Sidebar.Projects.FirstOrDefault(p => p.ProjectId == nav.ProjectId)
            : null;
    }

    /// <summary>Demo-only canned Project Bot reply, streamed through the coalescers like a real turn.</summary>
    private static void StartDemoReply(CommandContext c, ISeededDemoMutator mutator, ProjectBotSummary project, ThreadId thread)
    {
        NoeStreamPublisher publisher = c.Publisher;
        TimeProvider time = c.Services.GetRequiredService<TimeProvider>();
        ILogger logger = c.Services.GetRequiredService<ILoggerFactory>().CreateLogger(typeof(NoeAppEndpoints).FullName!);
        WorkspaceId workspace = c.WorkspaceId;

        _ = Task.Run(async () =>
        {
            CancellationToken ct = publisher.ShutdownToken;
            try
            {
                const string Reply = "On it. I'll work through this in the sandbox and post the proof of work here when it verifies.";
                MessageBlockProjection block = mutator.AppendMessage(project.ProjectId, thread, "assistant", project.Name, Reply);
                await publisher.PublishAsync(
                    NoeStreamKinds.MessageCreated,
                    new MessageCreatedPayload(thread.Value, block.BlockId, block.Seq, "assistant", project.Name, null, block.CreatedAt,
                        project.Slug, IsStreaming: true, AccentHex: project.AccentColor),
                    NoeStreamingJsonContext.Default.MessageCreatedPayload,
                    workspace, project.ProjectId, thread, ct: ct).ConfigureAwait(false);

                foreach (string word in Reply.Split(' '))
                {
                    publisher.AppendDelta(workspace, project.ProjectId, thread, block.BlockId, word + " ");
                    await Task.Delay(TimeSpan.FromMilliseconds(25), time, ct).ConfigureAwait(false);
                }

                await publisher.FinalizeBlockAsync(workspace, project.ProjectId, thread, block.BlockId, Reply, ct).ConfigureAwait(false);
                await publisher.CompleteTurnAsync(workspace, project.ProjectId, thread, ct: ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                // Host shutting down.
            }
            catch (Exception ex) when (ex is InvalidOperationException or KeyNotFoundException or IOException)
            {
                logger.LogWarning(ex, "Demo reply for thread {ThreadId} failed.", thread.Value);
            }
        });
    }

    // ---- utilities ----------------------------------------------------------------------------------------------

    private static async Task ExportAuditAsync(HttpContext context)
    {
        IServiceProvider services = context.RequestServices;
        if (services.GetRequiredService<NoeSseViewerResolver>().ResolveIdentity(context) is not { } identity)
        {
            await WritePlainAsync(context, StatusCodes.Status401Unauthorized, "Sign in required").ConfigureAwait(false);
            return;
        }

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
    /// Bounded multipart upload: streams the first <c>file</c> part through SHA-256 (the content address the CAS keys
    /// on) without buffering it, and answers the receipt the composer expects.
    /// </summary>
    private static async Task UploadAsync(HttpContext context)
    {
        HttpRequest request = context.Request;
        CancellationToken ct = context.RequestAborted;
        if (!NoeCommandRequest.HasAntiForgeryHeader(request))
        {
            await WriteJsonAsync(context, StatusCodes.Status403Forbidden, Json(static w => w.WriteString("error", "csrf"))).ConfigureAwait(false);
            return;
        }

        IServiceProvider services = context.RequestServices;
        if (services.GetRequiredService<NoeSseViewerResolver>().ResolveIdentity(context) is null)
        {
            await WriteJsonAsync(context, StatusCodes.Status401Unauthorized, Json(static w => w.WriteString("error", "unauthenticated"))).ConfigureAwait(false);
            return;
        }

        if (!MediaTypeHeaderValue.TryParse(request.ContentType, out MediaTypeHeaderValue? mediaType)
            || !mediaType.MediaType.Equals("multipart/form-data", StringComparison.OrdinalIgnoreCase)
            || HeaderUtilities.RemoveQuotes(mediaType.Boundary).Value is not { Length: > 0 and <= 200 } boundary)
        {
            await WriteJsonAsync(context, StatusCodes.Status415UnsupportedMediaType, Json(static w => w.WriteString("error", "multipart_required"))).ConfigureAwait(false);
            return;
        }

        long maxBytes = services.GetRequiredService<IOptions<NoeWebStreamingOptions>>().Value.MaxUploadBytes;
        if (request.ContentLength > maxBytes + (64 * 1024))
        {
            await WriteJsonAsync(context, StatusCodes.Status413PayloadTooLarge, Json(static w => w.WriteString("error", "too_large"))).ConfigureAwait(false);
            return;
        }

        if (context.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } limit)
            limit.MaxRequestBodySize = maxBytes + (64 * 1024);

        var reader = new MultipartReader(boundary, request.Body)
        {
            HeadersCountLimit = 16,
            HeadersLengthLimit = 16 * 1024,
            BodyLengthLimit = maxBytes,
        };

        string? fileName = null;
        string? contentType = null;
        string? digest = null;
        string? threadId = null;
        long size = 0;
        byte[] chunk = ArrayPool<byte>.Shared.Rent(64 * 1024);
        try
        {
            MultipartSection? section;
            while ((section = await reader.ReadNextSectionAsync(ct).ConfigureAwait(false)) is not null)
            {
                if (!ContentDispositionHeaderValue.TryParse(section.ContentDisposition, out ContentDispositionHeaderValue? disposition))
                    continue;

                string name = HeaderUtilities.RemoveQuotes(disposition.Name).Value ?? string.Empty;
                if (digest is null && name == "file" && disposition.IsFileDisposition())
                {
                    using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
                    int read;
                    while ((read = await section.Body.ReadAsync(chunk, ct).ConfigureAwait(false)) > 0)
                    {
                        size += read;
                        hash.AppendData(chunk, 0, read);
                    }

                    digest = Convert.ToHexStringLower(hash.GetHashAndReset());
                    fileName = SanitizeFileName(HeaderUtilities.RemoveQuotes(disposition.FileNameStar).Value
                        ?? HeaderUtilities.RemoveQuotes(disposition.FileName).Value);
                    contentType = SanitizeContentType(section.ContentType);
                }
                else if (threadId is null && name == "threadId" && disposition.IsFormDisposition())
                {
                    using var text = new StreamReader(section.Body, Encoding.UTF8);
                    char[] value = new char[129];
                    int length = await text.ReadBlockAsync(value, ct).ConfigureAwait(false);
                    threadId = length is > 0 and <= 128 && ThreadId.TryParse(new string(value, 0, length), out ThreadId parsed) ? parsed.Value : null;
                }
            }
        }
        catch (InvalidDataException)
        {
            // Section larger than BodyLengthLimit, or malformed multipart framing.
            await WriteJsonAsync(context, size > 0 ? StatusCodes.Status413PayloadTooLarge : StatusCodes.Status400BadRequest,
                Json(w => w.WriteString("error", size > 0 ? "too_large" : "bad_multipart"))).ConfigureAwait(false);
            return;
        }
        catch (BadHttpRequestException ex) when (ex.StatusCode == StatusCodes.Status413PayloadTooLarge)
        {
            await WriteJsonAsync(context, StatusCodes.Status413PayloadTooLarge, Json(static w => w.WriteString("error", "too_large"))).ConfigureAwait(false);
            return;
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(chunk);
        }

        if (digest is null)
        {
            await WriteJsonAsync(context, StatusCodes.Status400BadRequest, Json(static w => w.WriteString("error", "missing_file"))).ConfigureAwait(false);
            return;
        }

        string attachmentId = "att-" + digest[..24];
        await WriteJsonAsync(context, StatusCodes.Status201Created, Json(w =>
        {
            w.WriteString("attachmentId", attachmentId);
            w.WriteString("id", attachmentId);
            w.WriteString("name", fileName);
            w.WriteNumber("size", size);
            w.WriteString("contentType", contentType);
            w.WriteString("sha256", digest);
            if (threadId is not null)
                w.WriteString("threadId", threadId);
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
        if (services.GetService<IIdentitySessionService>() is not { } sessions)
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
        Sha256Digest userAgent = Sha256Digest.Compute(request.Headers.UserAgent.ToString());
        NoeResult<DeviceSession> result = await sessions
            .ExchangeBootstrapCodeAsync(new BootstrapCodeExchange(code, deviceId, userAgent), ct)
            .ConfigureAwait(false);

        if (!result.IsSuccess)
        {
            await WriteJsonAsync(context, StatusCodes.Status401Unauthorized, Json(static w => w.WriteString("error", "invalid_or_expired"))).ConfigureAwait(false);
            return;
        }

        DeviceSession session = result.Value;
        NoeWebStreamingOptions options = services.GetRequiredService<IOptions<NoeWebStreamingOptions>>().Value;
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
        context.Response.Cookies.Append(options.SessionCookieName, session.SessionId.Value, new CookieOptions
        {
            HttpOnly = true,
            SameSite = SameSiteMode.Strict,
            Secure = secure,
            Path = "/",
            IsEssential = true,
            Expires = session.ExpiresAt,
        });
        context.Response.StatusCode = StatusCodes.Status204NoContent;
    }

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

    private static string SanitizeFileName(string? name)
    {
        string candidate = Path.GetFileName(name ?? string.Empty).Trim();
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

    /// <summary>Reads at most <paramref name="maxBytes"/>; <see langword="null"/> when the body is larger.</summary>
    private static async ValueTask<byte[]?> ReadBoundedAsync(HttpRequest request, int maxBytes, CancellationToken ct)
    {
        if (request.ContentLength > maxBytes)
            return null;

        byte[] rented = ArrayPool<byte>.Shared.Rent(Math.Min(maxBytes + 1, 16 * 1024));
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
        finally
        {
            ArrayPool<byte>.Shared.Return(rented);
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
                    IFormCollection form = await request.ReadFormAsync(new FormOptions
                    {
                        ValueCountLimit = 64,
                        KeyLengthLimit = 256,
                        ValueLengthLimit = maxBytes,
                        MultipartBodyLengthLimit = maxBytes,
                        MultipartHeadersLengthLimit = 16 * 1024,
                        BufferBodyLengthLimit = maxBytes,
                    }, ct).ConfigureAwait(false);
                    return (new CommandInput(null, form), 0);
                }
                catch (InvalidDataException)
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

        public int ArrayLength(string name) =>
            TryGetProperty(name, out JsonElement value) && value.ValueKind == JsonValueKind.Array ? value.GetArrayLength() : 0;

        public void Dispose() => _json?.Dispose();

        private bool TryGetProperty(string name, out JsonElement value)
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
