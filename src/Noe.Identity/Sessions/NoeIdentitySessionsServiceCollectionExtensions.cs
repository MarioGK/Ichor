using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Policy;

namespace Noe.Identity.Sessions;

public static class NoeIdentitySessionsServiceCollectionExtensions
{
    /// <summary>
    /// Registers <see cref="IdentitySessionService"/> (as <see cref="IIdentitySessionService"/> and
    /// <see cref="IDeviceSessionTokenService"/> and the vault's membership checker), <see cref="HostOriginCsrfGuard"/>, <see cref="TimeProvider.System"/>
    /// and the in-memory <see cref="IIdentityStore"/>. Each uses <c>TryAdd</c>, so a durable store (D03/D04) or a test
    /// clock registered earlier wins.
    /// </summary>
    public static IServiceCollection AddNoeIdentitySessions(
        this IServiceCollection services,
        Action<IdentitySessionOptions>? configureSessions = null,
        Action<NoeHostGuardOptions>? configureGuards = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var sessions = services.AddOptions<IdentitySessionOptions>();
        if (configureSessions is not null)
            sessions.Configure(configureSessions);

        var guards = services.AddOptions<NoeHostGuardOptions>();
        if (configureGuards is not null)
            guards.Configure(configureGuards);

        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton<IIdentityStore>(sp => new InMemoryIdentityStore(sp.GetService<IIdentityStorePersistence>()));
        services.TryAddSingleton<IdentitySessionService>();
        services.TryAddSingleton<IIdentitySessionService>(sp => sp.GetRequiredService<IdentitySessionService>());
        services.TryAddSingleton<IDeviceSessionTokenService>(sp => sp.GetRequiredService<IdentitySessionService>());
        // Lets the vault re-verify workspace claims against live memberships.
        services.TryAddSingleton<Noe.Secrets.Service.IWorkspaceMembershipChecker>(sp => sp.GetRequiredService<IdentitySessionService>());
        services.TryAddSingleton(sp => new HostOriginCsrfGuard(sp.GetRequiredService<IOptions<NoeHostGuardOptions>>().Value));
        return services;
    }

    /// <summary>Persists the in-memory identity store to <paramref name="path"/> with atomic JSON replacement (single-node desktop/anchor before D04).</summary>
    public static IServiceCollection AddNoeIdentityJsonStore(this IServiceCollection services, string path)
    {
        ArgumentNullException.ThrowIfNull(services);
        var persistence = new AtomicJsonIdentityStorePersistence(path);
        services.Replace(ServiceDescriptor.Singleton<IIdentityStore>(new SharedJsonIdentityStore(path)));
        services.Replace(ServiceDescriptor.Singleton<IIdentityStorePersistence>(persistence));
        return services;
    }
}
