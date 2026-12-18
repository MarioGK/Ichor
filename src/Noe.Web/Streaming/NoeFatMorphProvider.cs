using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Pages.Host;
using Noe.Web.Sse;

namespace Noe.Web.Streaming;

/// <summary>
/// Production <see cref="IFatMorphProvider"/> (plan §5.8, §18.5 rule 5; replaces U01b's reload signal): when replay
/// cannot bridge a gap, re-renders the tab's regions from <see cref="Noe.Abstractions.Ui.INoeProjectionReader"/> at the
/// current revision and morphs them in place, tagged with the resume cursor:
/// <list type="number">
/// <item><c>#main</c> for the tab's current route (<c>outer</c> morph; the conversation island is re-synced, the
/// composer island keeps its draft and focus);</item>
/// <item><c>#needs-you-drawer</c> (its open state is preserved client-side, so an open drawer stays open);</item>
/// <item><c>datastar-patch-signals {"_resync":false,"_rev":head}</c>.</item>
/// </list>
/// If the regions cannot be rendered it falls back to the shell's <c>{"_resync":true}</c> full reload.
/// The regions render with the connection's verified workspace role (re-checked against the membership authority, so a
/// demoted member is re-rendered with the lesser role); when it cannot be verified they render as a viewer.
/// </summary>
public sealed class NoeFatMorphProvider(
    NoeAppViewComposer composer,
    NoeTabRouteRegistry tabs,
    NoeSseFrameWriter frames,
    ILogger<NoeFatMorphProvider> logger,
    NoeSseViewerResolver? access = null) : IFatMorphProvider
{
    private static readonly ReadOnlyMemory<byte> ReloadSignals = """{"_resync":true}"""u8.ToArray();

    public async ValueTask WriteFatMorphAsync(FatMorphContext context, IDatastarFrameStream stream, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(context);
        ArgumentNullException.ThrowIfNull(stream);
        long head = context.ResumeCursor;

        byte[] frames;
        try
        {
            frames = await RenderAsync(context, head, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogWarning(ex, "SSE {ConnectionId}: fat morph render failed; asking the tab to reload.", context.ConnectionId);
            await stream.PatchSignalsAsync(ReloadSignals, onlyIfMissing: false, head, ct).ConfigureAwait(false);
            return;
        }

        await stream.WriteRawFrameAsync(frames, head, ct).ConfigureAwait(false);
    }

    /// <summary>The complete fat-morph frames for one connection (exposed for tests and diagnostics).</summary>
    public async ValueTask<byte[]> RenderAsync(FatMorphContext context, long head, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(context);
        if (!tabs.TryGet(context.Viewer.UserId, context.ConnectionId, out NoeTabFocus focus))
        {
            logger.LogInformation(
                "SSE {ConnectionId}: unknown route on fat morph at {Head} ({Reason}); requesting client reload.",
                context.ConnectionId, head, context.Reason);
            return DatastarSseFormatter.FormatPatchSignals(ReloadSignals.Span, onlyIfMissing: false, head);
        }

        NoeAppRoute route = focus.Route;
        string theme = NoeThemeSelection.Resolve(context.HttpContext.Request);
        ViewerContext viewer = await ResolveViewerAsync(context, theme, ct).ConfigureAwait(false);

        NoeMainModel main = await composer.ComposeMainAsync(route, viewer, ct).ConfigureAwait(false);
        byte[] mainPatch = await frames.RenderMainPatchAsync(main, head, refreshStream: true, ct).ConfigureAwait(false);

        string filter = tabs.GetNeedsYouFilter(context.Viewer.UserId, context.ConnectionId) ?? route.Get("filter") ?? "all";
        RenderFragment drawer = await composer.ComposeNeedsYouDrawerAsync(viewer, filter, open: false, preserveOpenState: true, ct).ConfigureAwait(false);
        byte[] drawerPatch = await frames.RenderFragmentPatchAsync(drawer, "#needs-you-drawer", PatchMode.Outer, head, ct).ConfigureAwait(false);

        byte[] signals = DatastarSseFormatter.FormatPatchSignals(NoeStreamDom.WriteSignals(w =>
        {
            w.WriteBoolean("_resync", false);
            w.WriteNumber("_rev", head);
        }), onlyIfMissing: false, head);

        logger.LogDebug("SSE {ConnectionId}: fat morph of {Route} at {Head} ({Reason}).", context.ConnectionId, route.PathAndQuery, head, context.Reason);
        return NoeSseFrameWriter.Concat(mainPatch, drawerPatch, signals);
    }

    private async ValueTask<ViewerContext> ResolveViewerAsync(FatMorphContext context, string theme, CancellationToken ct)
    {
        if (access is not null)
        {
            var verified = await access.EvaluateAccessAsync(context.HttpContext, ct).ConfigureAwait(false);
            if (verified.Access is { } granted
                && granted.WorkspaceId == context.Viewer.WorkspaceId && granted.UserId == context.Viewer.UserId)
            {
                return composer.CreateViewer(granted, theme);
            }

            logger.LogDebug("SSE {ConnectionId}: fat morph without a verified role ({Denial}); rendering as a viewer.",
                context.ConnectionId, verified.Denial);
        }

        // Least privilege: nothing role-gated is rendered without a verified role.
        return composer.CreateViewer(context.Viewer.WorkspaceId, context.Viewer.UserId, theme);
    }
}

/// <summary>Theme selection shared by pages, fragments and the fat morph: <c>?theme=light|oled</c>, else the
/// <c>noe_theme</c> cookie, else <c>oled</c> (OLED black is the default, never <c>prefers-color-scheme</c>).</summary>
public static class NoeThemeSelection
{
    public const string CookieName = "noe_theme";

    /// <summary>The explicitly requested theme (<c>?theme=</c>), or <see langword="null"/>.</summary>
    public static string? FromQuery(HttpRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);
        string? requested = request.Query["theme"];
        return requested is "light" or "oled" ? requested : null;
    }

    public static string Resolve(HttpRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);
        return FromQuery(request) ?? NoeAppViewComposer.NormalizeTheme(request.Cookies[CookieName]);
    }
}
