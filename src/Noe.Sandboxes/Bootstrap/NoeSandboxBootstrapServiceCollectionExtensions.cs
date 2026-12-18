using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Sandboxes;
using Noe.Primitives;
using Noe.Sandboxes.Agent37;
using Noe.Sandboxes.StaticHost;
using Noe.Vpn;

namespace Noe.Sandboxes.Bootstrap;

/// <summary>
/// Dependency injection registration for guest bootstrap, four-stage readiness, wake-before-dial,
/// Agent 37 webhooks, reconciliation, and BYO <see cref="StaticHostProvider"/> (S02).
/// </summary>
public static class NoeSandboxBootstrapServiceCollectionExtensions
{
    public static IServiceCollection AddNoeSandboxBootstrap(
        this IServiceCollection services,
        Action<SandboxBootstrapOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var options = new SandboxBootstrapOptions();
        configure?.Invoke(options);
        return services.AddNoeSandboxBootstrap(options);
    }

    public static IServiceCollection AddNoeSandboxBootstrap(
        this IServiceCollection services,
        SandboxBootstrapOptions options)
    {
        ArgumentNullException.ThrowIfNull(services);
        ArgumentNullException.ThrowIfNull(options);

        NoeResult<SandboxBootstrapOptions> validation = options.Validate();
        if (!validation.IsSuccess)
            throw new ArgumentException(validation.Error.Message, nameof(options));

        services.TryAddSingleton(TimeProvider.System);
        services.AddSingleton(options);

        services.TryAddSingleton(sp => new SqliteBootstrapStore(sp.GetRequiredService<ISqliteWriteExecutor>()));
        services.TryAddSingleton<IBootstrapTokenStore>(sp => sp.GetService<ISqliteWriteExecutor>() is null
            ? new InMemoryBootstrapTokenStore() : sp.GetRequiredService<SqliteBootstrapStore>());
        services.TryAddSingleton<ISandboxStateTracker>(sp => sp.GetService<ISqliteWriteExecutor>() is null
            ? new InMemorySandboxStateTracker() : sp.GetRequiredService<SqliteBootstrapStore>());
        services.TryAddSingleton<IAgent37InboxReceiptStore>(sp => sp.GetService<ISqliteWriteExecutor>() is null
            ? new InMemoryAgent37InboxReceiptStore() : sp.GetRequiredService<SqliteBootstrapStore>());

        services.TryAddSingleton<IBootstrapEnvCleaner>(sp =>
        {
            Agent37ManagementClient? managementClient = sp.GetService<Agent37ManagementClient>();
            return managementClient is not null
                ? new Agent37BootstrapEnvCleaner(managementClient)
                : new UnconfiguredBootstrapEnvCleaner();
        });

        services.TryAddSingleton(sp => new Agent37WebhookVerifier(sp.GetRequiredService<TimeProvider>()));

        services.TryAddSingleton(sp =>
        {
            IMeshSetupKeyRevoker? meshRevoker = sp.GetService<IMeshSetupKeyRevoker>()
                ?? (sp.GetService<NetBirdMeshProvider>() is { } netBird
                    ? new NetBirdMeshSetupKeyRevoker(netBird)
                    : null);

            return new SandboxBootstrapCoordinator(
                ResolvePrimarySandboxProvider(sp),
                sp.GetRequiredService<IBootstrapTokenStore>(),
                sp.GetRequiredService<IBootstrapEnvCleaner>(),
                sp.GetRequiredService<ISandboxStateTracker>(),
                sp.GetRequiredService<SandboxBootstrapOptions>(),
                meshRevoker,
                sp.GetService<IColdWakeResyncHandler>(),
                sp.GetRequiredService<TimeProvider>(),
                sp.GetService<ILogger<SandboxBootstrapCoordinator>>(),
                arbiter: sp.GetService<ISandboxLifecycleArbiter>(),
                currentTerm: sp.GetService<Func<AuthorityTerm>>());
        });

        services.TryAddSingleton(sp => new Agent37WebhookHandler(
            sp.GetRequiredService<Agent37WebhookVerifier>(),
            sp.GetRequiredService<IAgent37InboxReceiptStore>(),
            sp.GetRequiredService<ISandboxStateTracker>(),
            sp.GetRequiredService<SandboxBootstrapOptions>(),
            sp.GetRequiredService<TimeProvider>(),
            sp.GetService<ILogger<Agent37WebhookHandler>>()));

        services.TryAddSingleton(sp => new SandboxReconciler(
            ResolvePrimarySandboxProvider(sp),
            sp.GetRequiredService<IMeshProvider>(),
            sp.GetRequiredService<ISandboxRegistryReader>(),
            sp.GetService<IDeletionReceiptVerifier>(),
            sp.GetRequiredService<TimeProvider>(),
            sp.GetService<ILogger<SandboxReconciler>>()));

        if (options.StaticHosts is not null)
            services.AddNoeStaticHosts(options.StaticHosts);

        return services;
    }

    public static IServiceCollection AddNoeStaticHosts(
        this IServiceCollection services,
        Action<StaticHostProviderOptions> configure)
    {
        ArgumentNullException.ThrowIfNull(services);
        ArgumentNullException.ThrowIfNull(configure);

        var options = new StaticHostProviderOptions();
        configure(options);
        return services.AddNoeStaticHosts(options);
    }

    public static IServiceCollection AddNoeStaticHosts(
        this IServiceCollection services,
        StaticHostProviderOptions options)
    {
        ArgumentNullException.ThrowIfNull(services);
        ArgumentNullException.ThrowIfNull(options);

        NoeResult<StaticHostProviderOptions> validation = options.Validate();
        if (!validation.IsSuccess)
            throw new ArgumentException(validation.Error.Message, nameof(options));

        services.TryAddSingleton(TimeProvider.System);
        services.AddSingleton(options);

        services.TryAddSingleton<IStaticHostRegistry>(sp =>
        {
            StaticHostProviderOptions opts = sp.GetRequiredService<StaticHostProviderOptions>();
            return new InMemoryStaticHostRegistry(opts.Hosts, opts.SupportsUnixUidIsolation);
        });

        services.AddHttpClient(StaticHostProvider.HttpClientName, static client =>
            {
                client.Timeout = TimeSpan.FromSeconds(10);
            })
            .ConfigurePrimaryHttpMessageHandler(() => new SocketsHttpHandler
            {
                AllowAutoRedirect = false,
                UseCookies = false,
                ConnectTimeout = TimeSpan.FromSeconds(5),
                KeepAlivePingDelay = TimeSpan.FromSeconds(60),
                KeepAlivePingTimeout = TimeSpan.FromSeconds(15),
                KeepAlivePingPolicy = HttpKeepAlivePingPolicy.Always,
                PooledConnectionLifetime = TimeSpan.FromMinutes(10)
            });

        services.TryAddSingleton(sp => new StaticHostProvider(
            sp.GetRequiredService<IStaticHostRegistry>(),
            sp.GetRequiredService<IHttpClientFactory>().CreateClient(StaticHostProvider.HttpClientName),
            sp.GetRequiredService<StaticHostProviderOptions>(),
            sp.GetRequiredService<TimeProvider>()));

        services.TryAddKeyedSingleton<ISandboxProvider>("static", (sp, _) => sp.GetRequiredService<StaticHostProvider>());

        return services;
    }

    internal static ISandboxProvider ResolvePrimarySandboxProvider(IServiceProvider sp)
    {
        var managed = sp.GetKeyedService<ISandboxProvider>("agent37");
        if (managed is not null && managed is not StaticHostProvider)
            return managed;

        Agent37SandboxProvider? agent37 = sp.GetService<Agent37SandboxProvider>();
        if (agent37 is not null)
            return agent37;

        foreach (ISandboxProvider provider in sp.GetServices<ISandboxProvider>())
        {
            if (provider is not StaticHostProvider)
                return provider;
        }

        throw new InvalidOperationException("A managed sandbox provider is required.");
    }

    private sealed class UnconfiguredBootstrapEnvCleaner : IBootstrapEnvCleaner
    {
        public Task UnsetBootstrapTokenAsync(SandboxExternalId externalId, CancellationToken ct) =>
            Task.FromException(new InvalidOperationException("No bootstrap environment cleaner is configured."));
    }
}
