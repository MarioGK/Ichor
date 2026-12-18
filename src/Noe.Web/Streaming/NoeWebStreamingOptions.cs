using Microsoft.AspNetCore.Http;
using Noe.Identity.Sessions;
using Noe.Web.Projections;

namespace Noe.Web.Streaming;

/// <summary>Streaming engine, page host and demo-command settings (packet U05).</summary>
public sealed class NoeWebStreamingOptions
{
    /// <summary>Hot-token tail coalescing window, 30–60 ms (plan §18.6).</summary>
    public TimeSpan TailWindow { get; set; } = TailDeltaCoalescer.DefaultWindow;

    /// <summary>Background swarm badge coalescing window, 250–1000 ms (plan §18.6).</summary>
    public TimeSpan BadgeWindow { get; set; } = BadgeSignalCoalescer.DefaultWindow;

    public int FrameCacheMaxEntries { get; set; } = SharedSseFrameCache.DefaultMaxEntries;
    public long FrameCacheMaxBytes { get; set; } = SharedSseFrameCache.DefaultMaxBytes;

    /// <summary>
    /// Workspace and user served to anonymous requests when <see cref="NoeWebOptions.AllowAnonymousLocalViewer"/> is on.
    /// Defaults to the seeded demo workspace and its owner (<c>mario</c>), so the seeded UI and live demo work locally.
    /// </summary>
    public string DemoWorkspaceId { get; set; } = SeededIds.Workspace.Value;

    public string DemoUserId { get; set; } = SeededIds.UserMario.Value;

    /// <summary>Human-readable slug of the workspace (drafts, composer <c>workspace-id</c>).</summary>
    public string WorkspaceSlug { get; set; } = "karaziaki-lab";

    /// <summary>
    /// <see cref="Microsoft.AspNetCore.Http.HttpContext.Items"/> key under which the host guards may place the
    /// authenticated <see cref="Noe.Web.Sse.NoeSseViewer"/> or <see cref="Noe.Contracts.Policy.DeviceSession"/>.
    /// </summary>
    public string ViewerItemKey { get; set; } = "noe.viewer";

    /// <summary>Host listener tags for share capabilities. Unknown remote listeners are public.</summary>
    public Func<HttpContext, NoeRequestSurface>? ResolveSurface { get; set; }

    /// <summary>Session cookie set by <c>POST /auth/bootstrap</c>.</summary>
    public string SessionCookieName { get; set; } = "noe_session";

    /// <summary>Tabs whose current route is tracked for focus checks and fat morphs (oldest dropped first).</summary>
    public int MaxTrackedTabs { get; set; } = 16_384;

    public TimeSpan TabRouteTtl { get; set; } = TimeSpan.FromMinutes(30);

    /// <summary>Upper bound for a <c>/cmd/*</c> JSON body.</summary>
    public int MaxCommandBodyBytes { get; set; } = 64 * 1024;

    /// <summary>Upload size limit (plan §18.5 rule 8, default 50 MB).</summary>
    public long MaxUploadBytes { get; set; } = 50L * 1024 * 1024;

    /// <summary>
    /// Demo mode: after a non-aside human message the Project Bot streams a short acknowledgement through the real
    /// pipeline (tail coalescer → <c>token.delta</c> entries → <c>block.final</c>). Off by default.
    /// </summary>
    public bool DemoBotReplies { get; set; }

    internal void Validate()
    {
        if (TailWindow < TailDeltaCoalescer.MinWindow || TailWindow > TailDeltaCoalescer.MaxWindow)
            throw new ArgumentOutOfRangeException(nameof(TailWindow), TailWindow, "Must be 30–60 ms.");
        if (BadgeWindow < BadgeSignalCoalescer.MinWindow || BadgeWindow > BadgeSignalCoalescer.MaxWindow)
            throw new ArgumentOutOfRangeException(nameof(BadgeWindow), BadgeWindow, "Must be 250–1000 ms.");
        if (FrameCacheMaxEntries <= 0 || FrameCacheMaxBytes <= 0)
            throw new ArgumentOutOfRangeException(nameof(FrameCacheMaxEntries), "Frame cache limits must be positive.");
        if (MaxTrackedTabs <= 0 || TabRouteTtl <= TimeSpan.Zero)
            throw new ArgumentOutOfRangeException(nameof(MaxTrackedTabs), "Tab tracking limits must be positive.");
        if (MaxCommandBodyBytes <= 0 || MaxUploadBytes <= 0)
            throw new ArgumentOutOfRangeException(nameof(MaxCommandBodyBytes), "Body limits must be positive.");
        ArgumentException.ThrowIfNullOrWhiteSpace(DemoWorkspaceId);
        ArgumentException.ThrowIfNullOrWhiteSpace(DemoUserId);
        ArgumentException.ThrowIfNullOrWhiteSpace(ViewerItemKey);
        ArgumentException.ThrowIfNullOrWhiteSpace(SessionCookieName);
    }
}
