using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Ui;

namespace Noe.Web.Projections;

public static class NoeProjectionsServiceCollectionExtensions
{
    public static IServiceCollection AddNoeSeededProjections(
        this IServiceCollection services,
        Action<TopicConnectionManagerOptions>? configureTopics = null,
        TimeProvider? timeProvider = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var options = new TopicConnectionManagerOptions();
        configureTopics?.Invoke(options);

        var effectiveTime = timeProvider ?? TimeProvider.System;

        services.TryAddSingleton(options);
        services.TryAddSingleton(sp =>
            new TopicConnectionManager(sp.GetService<TimeProvider>() ?? effectiveTime, sp.GetRequiredService<TopicConnectionManagerOptions>()));
        services.TryAddSingleton<ITopicConnectionManager>(sp => sp.GetRequiredService<TopicConnectionManager>());

        services.TryAddSingleton(sp =>
            new SeededNoeProjectionReader(sp.GetService<TimeProvider>() ?? effectiveTime));
        services.TryAddSingleton<INoeProjectionReader>(sp => sp.GetRequiredService<SeededNoeProjectionReader>());
        services.TryAddSingleton<ISeededDemoMutator>(sp => sp.GetRequiredService<SeededNoeProjectionReader>());

        return services;
    }
}
