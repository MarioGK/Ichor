using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Providers;
using Noe.Providers.Claude.Compaction;
using Noe.Providers.Claude.Protocol;
using Noe.Providers.Claude.Transport;

namespace Noe.Providers.Claude;

/// <summary>DI registration for the Claude Code <c>stream-json</c> provider adapter (E06b).</summary>
public static class ClaudeCodeServiceCollectionExtensions
{
    /// <summary>Keyed-service name under which the adapter is registered as <see cref="INoeProviderAdapter"/>.</summary>
    public const string ServiceKey = "claude-code";

    private static readonly System.Reflection.MethodInfo ResolveAdapterMethod =
        ((Func<IServiceProvider, INoeProviderAdapter>)ResolveAdapter).Method;

    /// <summary>
    /// Registers <see cref="ClaudeCodeProviderAdapter"/> as a singleton, as the keyed <see cref="INoeProviderAdapter"/>
    /// <c>"claude-code"</c>, and as one more unkeyed <see cref="INoeProviderAdapter"/>. An
    /// <see cref="IClaudeTranscriptCompactionSeam"/> or <see cref="IClaudeToolPermissionHandler"/> registered elsewhere
    /// (for example by <c>Noe.Compaction</c>) is picked up; without one the adapter fails closed.
    /// </summary>
    public static IServiceCollection AddNoeClaudeCodeProvider(
        this IServiceCollection services,
        Action<ClaudeCodeProviderOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var optionsBuilder = services.AddOptions<ClaudeCodeProviderOptions>();
        if (configure is not null)
            optionsBuilder.Configure(configure);
        optionsBuilder.Validate(options =>
        {
            options.Validate();
            return true;
        });

        services.TryAddSingleton<IClaudeStreamTransportFactory>(sp =>
            new ProcessClaudeStreamTransportFactory(sp.GetService<TimeProvider>()));
        services.TryAddSingleton<IClaudeCliVersionRunner, ProcessClaudeCliVersionRunner>();

        services.TryAddSingleton(sp => new ClaudeCodeProviderAdapter(
            sp.GetRequiredService<IOptions<ClaudeCodeProviderOptions>>().Value,
            sp.GetRequiredService<IClaudeStreamTransportFactory>(),
            sp.GetRequiredService<IClaudeCliVersionRunner>(),
            sp.GetService<TimeProvider>(),
            sp.GetService<IClaudeTranscriptCompactionSeam>(),
            sp.GetService<IClaudeToolPermissionHandler>()));
        services.TryAddKeyedSingleton<INoeProviderAdapter>(ServiceKey, (sp, _) => sp.GetRequiredService<ClaudeCodeProviderAdapter>());
        // Identified by this extension's own factory, so a ClaudeCodeProviderAdapter registered directly beforehand still
        // joins IEnumerable<INoeProviderAdapter>, and repeated calls add it only once.
        if (!services.Any(d =>
                !d.IsKeyedService
                && d.ServiceType == typeof(INoeProviderAdapter)
                && d.ImplementationFactory?.Method == ResolveAdapterMethod))
            services.AddSingleton<INoeProviderAdapter>(ResolveAdapter);
        return services;
    }

    private static INoeProviderAdapter ResolveAdapter(IServiceProvider sp) => sp.GetRequiredService<ClaudeCodeProviderAdapter>();
}
