using System.Text.Encodings.Web;
using System.Text.Unicode;
using Microsoft.AspNetCore.ResponseCompression;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.WebEncoders;
using Noe.Abstractions.Ui;
using Noe.Web.Rendering;
using Noe.Web.Sse;

namespace Noe.Web;

/// <summary>Web host transport settings (<c>noe.toml</c> <c>[web.sse]</c>, plan §24.1, plus renderer pool sizing).</summary>
public sealed class NoeWebOptions
{
    public static readonly TimeSpan DefaultKeepaliveInterval = TimeSpan.FromSeconds(15);
    public static readonly TimeSpan DefaultReplayCursorTtl = TimeSpan.FromSeconds(600);
    public static readonly TimeSpan DefaultFlushTimeout = TimeSpan.FromSeconds(10);
    public const int DefaultRecycleAfterRenders = 512;
    public const int DefaultMaxLagEvents = 10_000;
    public const long DefaultMaxLagBytes = 4 * 1024 * 1024;
    public const long DefaultFragmentCacheMaxBytes = 32 * 1024 * 1024;
    public const int DefaultFragmentCacheMaxEntries = 8_192;

    public static int DefaultRendererPoolSize => Math.Max(2, Environment.ProcessorCount / 2);

    /// <summary>Pooled <c>HtmlRenderer</c> instances (default <c>max(2, cores / 2)</c>).</summary>
    public int RendererPoolSize { get; set; } = DefaultRendererPoolSize;

    /// <summary>Renders after which a pooled renderer is disposed and recreated (F01: renderers pin every root component).</summary>
    public int RecycleAfterRenders { get; set; } = DefaultRecycleAfterRenders;

    public long FragmentCacheMaxBytes { get; set; } = DefaultFragmentCacheMaxBytes;
    public int FragmentCacheMaxEntries { get; set; } = DefaultFragmentCacheMaxEntries;

    /// <summary><c>keepalive_seconds</c>: cadence of <c>: keepalive</c> plus the <c>_hb</c> heartbeat signal.</summary>
    public TimeSpan KeepaliveInterval { get; set; } = DefaultKeepaliveInterval;

    /// <summary><c>replay_cursor_ttl_seconds</c>: how long a disconnected tab's cursor and focus are kept.</summary>
    public TimeSpan ReplayCursorTtl { get; set; } = DefaultReplayCursorTtl;

    /// <summary>Upper bound on retained cursors (oldest dropped first).</summary>
    public int MaxRetainedCursors { get; set; } = 16_384;

    /// <summary><c>max_lag_events</c>: backlog beyond which a connection skips ahead to a fat morph.</summary>
    public int MaxLagEvents { get; set; } = DefaultMaxLagEvents;

    /// <summary><c>max_lag_bytes</c>: payload backlog beyond which a connection skips ahead to a fat morph.</summary>
    public long MaxLagBytes { get; set; } = DefaultMaxLagBytes;

    /// <summary><c>flush_timeout_seconds</c>: a flush blocked longer than this closes the connection.</summary>
    public TimeSpan FlushTimeout { get; set; } = DefaultFlushTimeout;

    /// <summary>Stream entries requested per subscription batch.</summary>
    public int ReplayBatchSize { get; set; } = 256;

    /// <summary>Claim carrying the workspace id of an authenticated viewer.</summary>
    public string WorkspaceClaimType { get; set; } = "noe:workspace";

    /// <summary>
    /// When true, unauthenticated requests are served as the local viewer below. Off by default: only enable it on a
    /// loopback-only listener that is already guarded by the host.
    /// </summary>
    public bool AllowAnonymousLocalViewer { get; set; }

    public string LocalWorkspaceId { get; set; } = "local";
    public string LocalUserId { get; set; } = "local";

    internal void Validate()
    {
        if (RendererPoolSize <= 0)
            throw new ArgumentOutOfRangeException(nameof(RendererPoolSize), RendererPoolSize, "Must be positive.");
        if (RecycleAfterRenders <= 0)
            throw new ArgumentOutOfRangeException(nameof(RecycleAfterRenders), RecycleAfterRenders, "Must be positive.");
        if (KeepaliveInterval <= TimeSpan.Zero)
            throw new ArgumentOutOfRangeException(nameof(KeepaliveInterval), KeepaliveInterval, "Must be positive.");
        if (FlushTimeout <= TimeSpan.Zero && FlushTimeout != Timeout.InfiniteTimeSpan)
            throw new ArgumentOutOfRangeException(nameof(FlushTimeout), FlushTimeout, "Must be positive or infinite.");
        if (ReplayBatchSize <= 0)
            throw new ArgumentOutOfRangeException(nameof(ReplayBatchSize), ReplayBatchSize, "Must be positive.");
        if (MaxLagEvents <= 0 || MaxLagBytes <= 0)
            throw new ArgumentOutOfRangeException(nameof(MaxLagEvents), "Lag limits must be positive.");
    }
}

public static class NoeWebServiceCollectionExtensions
{
    /// <summary>
    /// Registers the U01b web transport: the pooled <see cref="IRazorFragmentRenderer"/>, <see cref="NoeFragmentCache"/>,
    /// <see cref="IDatastarStreamFactory"/>, the <c>/sse/app</c> and <c>/cmd/ui/*</c> handlers and default (replaceable)
    /// <see cref="IFatMorphProvider"/>, <see cref="INoeSseFrameWriter"/> and <see cref="INoeSseViewerResolver"/>.
    /// The host must also register <c>AddRazorComponents()</c>, an <c>IEventStream</c> and an
    /// <see cref="ITopicConnectionManager"/>. Every registration uses <c>TryAdd</c>, so feature packets may register
    /// their own implementations before or after this call (later <c>Replace</c>/<c>Add</c> wins).
    /// </summary>
    public static IServiceCollection AddNoeWebCore(this IServiceCollection services, Action<NoeWebOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var options = services.AddOptions<NoeWebOptions>();
        if (configure is not null)
            options.Configure(configure);
        options.Validate(static o =>
        {
            o.Validate();
            return true;
        });

        services.TryAddSingleton(TimeProvider.System);

        // HtmlEncoder.Default entity-encodes everything outside Basic Latin ("é" becomes "&#xE9;"), which bloats every
        // non-English fragment 3-6x on the wire. Standalone HtmlRenderer and RazorComponentResult both take the DI
        // encoder; keep the host's explicit choice if it made one. Markup-significant characters stay encoded.
        services.AddWebEncoders();
        services.PostConfigure<WebEncoderOptions>(static o => o.TextEncoderSettings ??= new TextEncoderSettings(UnicodeRanges.All));

        services.TryAddSingleton<PooledFragmentRenderer>();
        services.TryAddSingleton<IRazorFragmentRenderer>(static sp => sp.GetRequiredService<PooledFragmentRenderer>());
        services.TryAddSingleton<NoeFragmentCache>();
        services.TryAddSingleton<IDatastarStreamFactory, DatastarStreamFactory>();

        services.TryAddSingleton<IFatMorphProvider, SignalResyncFatMorphProvider>();
        services.TryAddSingleton<INoeSseFrameWriter, CursorSignalFrameWriter>();
        services.TryAddSingleton<INoeSseViewerResolver, DefaultNoeSseViewerResolver>();
        services.TryAddSingleton<NoeSseConnectionRegistry>();
        services.TryAddSingleton<NoeSseAppHandler>();
        services.TryAddSingleton<NoeUiCommandHandler>();

        // Defense in depth next to HttpsCompressionMode.DoNotCompress: never compress event streams (plan §18.5 rule 3).
        services.PostConfigure<ResponseCompressionOptions>(static o =>
        {
            o.MimeTypes = [.. o.MimeTypes.Where(static m => !m.StartsWith(NoeSseResponse.ContentType, StringComparison.OrdinalIgnoreCase))];
            if (!o.ExcludedMimeTypes.Contains(NoeSseResponse.ContentType, StringComparer.OrdinalIgnoreCase))
                o.ExcludedMimeTypes = [.. o.ExcludedMimeTypes, NoeSseResponse.ContentType];
        });

        return services;
    }
}
