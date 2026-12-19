using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Queues;
using Noe.Web.Realtime;

namespace Noe.Web.Streaming;

public static class NoeWebStreamingServiceCollectionExtensions
{
    /// <summary>
    /// Registers the streaming engine: the coalescing <see cref="NoeStreamPublisher"/>, <see cref="NoeProjectDirectory"/>,
    /// <see cref="NoeDemoState"/>, and <see cref="NoeCircuitContext"/>.
    /// The host must also register an <see cref="IEventStream"/> (see <see cref="AddNoeInMemoryEventStream"/>) and an
    /// <c>INoeProjectionReader</c> (<c>AddNoeSeededProjections()</c> in demo mode).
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
        services.TryAddSingleton<NoeProjectDirectory>();
        services.TryAddSingleton<NoeDemoState>();
        services.TryAddSingleton<NoeStreamPublisher>();
        services.TryAddScoped<NoeCircuitContext>();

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
