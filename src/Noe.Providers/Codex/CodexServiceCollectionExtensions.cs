using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Providers;
using Noe.Providers.Codex.Transport;

namespace Noe.Providers.Codex;

/// <summary>DI registration helpers for the Noe Codex app-server provider adapter (E06a).</summary>
public static class CodexServiceCollectionExtensions
{
    public const string ProviderKey = "codex";

    public static IServiceCollection AddNoeCodexProvider(
        this IServiceCollection services,
        Action<CodexProviderOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var optionsBuilder = services.AddOptions<CodexProviderOptions>();
        if (configure is not null)
        {
            optionsBuilder.Configure(configure);
        }

        services.TryAddSingleton(sp => sp.GetRequiredService<IOptions<CodexProviderOptions>>().Value);
        services.TryAddSingleton<ICodexAppServerTransportFactory>(sp =>
            new ProcessCodexAppServerTransportFactory(sp.GetService<TimeProvider>()));
        services.TryAddSingleton<ICodexCliVersionRunner, ProcessCodexCliVersionRunner>();
        services.TryAddSingleton<ICodexInteractionHandler>(FailClosedCodexInteractionHandler.Instance);
        services.TryAddSingleton<CodexNativeCompactionObserver>();

        services.TryAddSingleton<CodexProviderAdapter>(sp => new CodexProviderAdapter(
            sp.GetRequiredService<CodexProviderOptions>(),
            sp.GetRequiredService<ICodexAppServerTransportFactory>(),
            sp.GetRequiredService<ICodexCliVersionRunner>(),
            sp.GetRequiredService<ICodexInteractionHandler>(),
            sp.GetService<TimeProvider>(),
            hostEnvironment: null,
            sp.GetRequiredService<CodexNativeCompactionObserver>()));

        services.TryAddSingleton<CodexBackgroundCompactionService>(sp => new CodexBackgroundCompactionService(
            sp.GetRequiredService<CodexProviderAdapter>(),
            sp.GetRequiredService<CodexNativeCompactionObserver>()));

        services.TryAddKeyedSingleton<IBackgroundCompactionService>(
            ProviderKey,
            (sp, _) => sp.GetRequiredService<CodexBackgroundCompactionService>());

        services.TryAddKeyedSingleton<INoeProviderAdapter>(
            ProviderKey,
            (sp, _) => sp.GetRequiredService<CodexProviderAdapter>());

        if (!services.Any(d =>
                !d.IsKeyedService
                && d.ServiceType == typeof(INoeProviderAdapter)
                && d.ImplementationFactory?.Method == ResolveCodexAdapterMethod))
        {
            services.AddSingleton<INoeProviderAdapter>(ResolveCodexAdapter);
        }

        return services;
    }

    private static readonly System.Reflection.MethodInfo ResolveCodexAdapterMethod =
        ((Func<IServiceProvider, INoeProviderAdapter>)ResolveCodexAdapter).Method;

    private static INoeProviderAdapter ResolveCodexAdapter(IServiceProvider sp) =>
        sp.GetRequiredKeyedService<INoeProviderAdapter>(ProviderKey);
}
