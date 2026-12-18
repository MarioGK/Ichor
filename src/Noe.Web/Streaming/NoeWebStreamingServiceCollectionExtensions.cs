using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Queues;
using Noe.Web.Pages.Host;
using Noe.Web.Sse;

namespace Noe.Web.Streaming;

public static class NoeWebStreamingServiceCollectionExtensions
{
    /// <summary>
    /// Registers the U05 streaming engine and page composition: the shared SSE frame cache, the coalescing
    /// <see cref="NoeStreamPublisher"/>, tab focus tracking, the view composer, and the real
    /// <see cref="INoeSseFrameWriter"/> / <see cref="IFatMorphProvider"/> / <see cref="INoeSseViewerResolver"/>, which
    /// REPLACE the U01b defaults whether this runs before or after <c>AddNoeWebCore</c>.
    /// The host must also call <c>AddRazorComponents()</c>, <c>AddNoeWebCore(...)</c>, register an
    /// <see cref="IEventStream"/> (see <see cref="AddNoeInMemoryEventStream"/>) and an <c>INoeProjectionReader</c>
    /// (<c>AddNoeSeededProjections()</c> in demo mode).
    /// </summary>
    public static IServiceCollection AddNoeWebStreaming(this IServiceCollection services, Action<NoeWebStreamingOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var options = services.AddOptions<NoeWebStreamingOptions>();
        if (configure is not null)
            options.Configure(configure);
        options.Validate(static o =>
        {
            o.Validate();
            return true;
        });

        services.TryAddSingleton(TimeProvider.System);

        services.TryAddSingleton<NoeTabRouteRegistry>();
        services.TryAddSingleton<NoeProjectDirectory>();
        services.TryAddSingleton<NoeDemoState>();
        services.TryAddSingleton(static sp => new SharedSseFrameCache(sp.GetRequiredService<IOptions<NoeWebStreamingOptions>>()));
        services.TryAddSingleton<NoeAppViewComposer>();
        services.TryAddSingleton<NoeStreamPublisher>();
        services.TryAddSingleton<NoeSseFrameWriter>();
        services.TryAddSingleton<NoeFatMorphProvider>();
        services.TryAddSingleton<NoeSseViewerResolver>();

        // Replace (not TryAdd): AddNoeWebCore's placeholders must never win, regardless of registration order.
        services.RemoveAll<INoeSseFrameWriter>();
        services.AddSingleton<INoeSseFrameWriter>(static sp => sp.GetRequiredService<NoeSseFrameWriter>());
        services.RemoveAll<IFatMorphProvider>();
        services.AddSingleton<IFatMorphProvider>(static sp => sp.GetRequiredService<NoeFatMorphProvider>());
        services.RemoveAll<INoeSseViewerResolver>();
        services.AddSingleton<INoeSseViewerResolver>(static sp => sp.GetRequiredService<NoeSseViewerResolver>());

        return services;
    }

    /// <summary>
    /// Registers a bounded in-process <see cref="IEventStream"/> (demo mode, local dev and tests) unless one is already
    /// registered. Production hosts register the SQLite <c>stream_events</c> stream instead.
    /// </summary>
    public static IServiceCollection AddNoeInMemoryEventStream(this IServiceCollection services, int capacity = InMemoryNoeEventStream.DefaultCapacity)
    {
        ArgumentNullException.ThrowIfNull(services);
        services.TryAddSingleton(sp => new InMemoryNoeEventStream(capacity, sp.GetService<TimeProvider>()));
        services.TryAddSingleton<IEventStream>(static sp => sp.GetRequiredService<InMemoryNoeEventStream>());
        return services;
    }
}
