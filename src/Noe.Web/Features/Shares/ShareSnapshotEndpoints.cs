using System.Globalization;
using System.Net;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.HttpResults;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Options;
using Microsoft.Extensions.Primitives;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Ui;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Identity.Shares;
using Noe.Primitives;
using Noe.Web.Pages.Host;
using Noe.Web.Projections;
using Noe.Web.Streaming;

namespace Noe.Web.Endpoints;

public static partial class NoeAppEndpoints
{
    private const int MaxInlineCssBytes = 1024 * 1024;
    private const string FrozenFontRules = "body{font-family:var(--noe-font-sans)}pre,code{font-family:var(--noe-font-mono)}";

    private static readonly IReadOnlyList<SharedSnapshotPage.Stylesheet> EmptySnapshotStylesheets =
    [
        new("/css/tokens.css", string.Empty),
        new("/css/noe.css", string.Empty),
    ];

    private sealed record PreparedSnapshotAssets(
        string? FrozenStyleTag,
        IReadOnlyList<SharedSnapshotPage.Stylesheet> Stylesheets,
        IChangeToken? ChangeToken);

    private sealed class SnapshotAssetSlot
    {
        public readonly SemaphoreSlim Gate = new(1, 1);
        public PreparedSnapshotAssets? Prepared;
        public IDisposable? WatchRegistration;
    }

    private static readonly ConditionalWeakTable<IFileProvider, SnapshotAssetSlot> SnapshotAssetCache = new();

    private static void MapShareSnapshotEndpoints(IEndpointRouteBuilder endpoints)
    {
        endpoints.MapMethods("/s/{token}", ["GET", "HEAD"], RenderSharedSnapshotAsync).WithDisplayName("Noe share snapshot");
    }

    private static void MapShareCommands(IEndpointRouteBuilder endpoints)
    {
        Command(endpoints, "/cmd/share/create", ShareCreateAsync, WorkspaceRole.Collaborator);
        Command(endpoints, "/cmd/share/revoke", ShareRevokeAsync);
    }

    private static void MapLiveShareCommands(IEndpointRouteBuilder endpoints)
    {
        Command(endpoints, "/cmd/shares/create", ShareCreateAsync, WorkspaceRole.Collaborator);
        Command(endpoints, "/cmd/shares/revoke", ShareRevokeAsync);
        Command(endpoints, "/cmd/shares/{snapshotId}/revoke", ShareRevokeAsync);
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
        bool demo = surface is not NoeRequestSurface.Public && reader is SeededNoeProjectionReader
            && services.GetRequiredService<IOptions<NoeWebOptions>>().Value.AllowAnonymousLocalViewer
            && context.Connection.RemoteIpAddress is { } remote && IPAddress.IsLoopback(remote);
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
                        // adds the same cached local typefaces as the Razor snapshot.
                        string html = content.FrozenHtml;
                        int head = html.IndexOf("</head>", StringComparison.OrdinalIgnoreCase);
                        if (head >= 0 && services.GetService<IWebHostEnvironment>()?.WebRootFileProvider is { } files)
                        {
                            PreparedSnapshotAssets assets = await GetPreparedSnapshotAssetsAsync(files, ct).ConfigureAwait(false);
                            if (assets.FrozenStyleTag is { } styleTag)
                                html = html.Insert(head, styleTag);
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

    /// <summary>The snapshot CSP forbids external stylesheets, so the CSS and Latin fonts are inlined and cached per web root.</summary>
    private static async ValueTask<IReadOnlyList<SharedSnapshotPage.Stylesheet>> SnapshotStylesheetsAsync(IServiceProvider services, CancellationToken ct)
    {
        IFileProvider? files = services.GetService<IWebHostEnvironment>()?.WebRootFileProvider;
        if (files is null)
            return EmptySnapshotStylesheets;

        return (await GetPreparedSnapshotAssetsAsync(files, ct).ConfigureAwait(false)).Stylesheets;
    }

    private static async ValueTask<PreparedSnapshotAssets> GetPreparedSnapshotAssetsAsync(IFileProvider files, CancellationToken ct)
    {
        if (SnapshotAssetCache.TryGetValue(files, out var existing)
            && Volatile.Read(ref existing.Prepared) is { } cached
            && cached.ChangeToken is not { HasChanged: true })
        {
            return cached;
        }

        SnapshotAssetSlot slot = SnapshotAssetCache.GetOrCreateValue(files);
        await slot.Gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (Volatile.Read(ref slot.Prepared) is { } ready && ready.ChangeToken is not { HasChanged: true })
                return ready;

            IChangeToken? watchToken = files.Watch("/css/*.css");
            string? tokensCss = await ReadInlineCssAsync(files, "/css/tokens.css", ct).ConfigureAwait(false);
            string? noeCss = await ReadInlineCssAsync(files, "/css/noe.css", ct).ConfigureAwait(false);

            string? frozenStyleTag = tokensCss is not null
                && Encoding.UTF8.GetByteCount(tokensCss) + FrozenFontRules.Length < MaxInlineCssBytes
                    ? $"<style>{tokensCss}{FrozenFontRules}</style>"
                    : null;

            var sheets = new List<SharedSnapshotPage.Stylesheet>(2);
            int remaining = MaxInlineCssBytes;
            foreach (var (href, rawCss) in ((string, string?)[])[("/css/tokens.css", tokensCss), ("/css/noe.css", noeCss)])
            {
                string css = rawCss ?? string.Empty;
                int bytes = Encoding.UTF8.GetByteCount(css);
                if (bytes > remaining) continue;
                remaining -= bytes;
                // An empty style avoids falling back to a stylesheet link blocked by the sandbox.
                sheets.Add(new(href, css));
            }

            PreparedSnapshotAssets prepared = new(frozenStyleTag, sheets, watchToken);
            if (tokensCss is null && noeCss is null)
            {
                Interlocked.Exchange(ref slot.WatchRegistration, null)?.Dispose();
                Volatile.Write(ref slot.Prepared, null);
                return prepared;
            }

            Interlocked.Exchange(ref slot.WatchRegistration, null)?.Dispose();
            if (watchToken is { HasChanged: true })
            {
                Volatile.Write(ref slot.Prepared, null);
                return prepared;
            }

            Volatile.Write(ref slot.Prepared, prepared);
            if (watchToken is { ActiveChangeCallbacks: true })
            {
                IDisposable? registration = watchToken.RegisterChangeCallback(static state =>
                {
                    var (targetSlot, targetPrepared) = ((SnapshotAssetSlot, PreparedSnapshotAssets))state!;
                    Interlocked.CompareExchange(ref targetSlot.Prepared, null, targetPrepared);
                }, (slot, prepared));
                Interlocked.Exchange(ref slot.WatchRegistration, registration)?.Dispose();
                if (watchToken.HasChanged)
                {
                    Interlocked.CompareExchange(ref slot.Prepared, null, prepared);
                    Interlocked.Exchange(ref slot.WatchRegistration, null)?.Dispose();
                }
            }

            return prepared;
        }
        finally
        {
            slot.Gate.Release();
        }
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

    private static bool IsPublicShare(CommandContext c) =>
        c.Input.GetBool("publicRoute") == true || c.Query("publicRoute") is "true" or "1";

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
        }));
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
}
