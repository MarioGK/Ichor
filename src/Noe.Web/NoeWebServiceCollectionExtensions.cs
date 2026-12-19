using System.Text.Encodings.Web;
using System.Text.Unicode;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.WebEncoders;
using Noe.Abstractions.Ui;
using Noe.Web.Realtime;
using Noe.Web.Rendering;

namespace Noe.Web;

/// <summary>Rendering, caching and local viewer settings.</summary>
public sealed class NoeWebOptions
{
    public const int DefaultRecycleAfterRenders = 512;
    public const long DefaultFragmentCacheMaxBytes = 32 * 1024 * 1024;
    public const int DefaultFragmentCacheMaxEntries = 8_192;

    public static int DefaultRendererPoolSize => Math.Max(2, Environment.ProcessorCount / 2);

    /// <summary>Pooled <c>HtmlRenderer</c> instances (default <c>max(2, cores / 2)</c>).</summary>
    public int RendererPoolSize { get; set; } = DefaultRendererPoolSize;

    /// <summary>Renders after which a pooled renderer is disposed and recreated (F01: renderers pin every root component).</summary>
    public int RecycleAfterRenders { get; set; } = DefaultRecycleAfterRenders;

    public long FragmentCacheMaxBytes { get; set; } = DefaultFragmentCacheMaxBytes;
    public int FragmentCacheMaxEntries { get; set; } = DefaultFragmentCacheMaxEntries;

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
    }
}

public static class NoeWebServiceCollectionExtensions
{
    /// <summary>Shared rendering services and request-scoped viewer resolution for HTTP endpoints.</summary>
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
        services.TryAddScoped<NoeCircuitContext>();

        return services;
    }
}
