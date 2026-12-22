using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace Noe.Web.Pty;

public static class NoeWebPtyServiceCollectionExtensions
{
    /// <summary>
    /// Registers the single-use PTY ticket issuer, fail-closed access authorizer, and default
    /// <see cref="UnavailablePtySessionBridge"/> (which never spawns a local shell).
    /// All registrations use <c>TryAddSingleton</c> so host/domain layers can supply custom implementations.
    /// </summary>
    public static IServiceCollection AddNoeWebPty(
        this IServiceCollection services,
        Action<PtyTicketOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var options = new PtyTicketOptions();
        configure?.Invoke(options);
        options.Validate();

        services.TryAddSingleton(options);
        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton<IPtyTicketStore, InMemoryPtyTicketStore>();
        services.TryAddSingleton<PtyTicketService>();
        services.TryAddSingleton<IPtyAccessAuthorizer, DefaultPtyAccessAuthorizer>();
        services.TryAddSingleton<IPtySessionBridge, UnavailablePtySessionBridge>();

        return services;
    }

    /// <summary>Terminals on the servers of projects. The host registers an <see cref="IProjectTerminals"/>.</summary>
    public static IServiceCollection AddNoeProjectWebPty(this IServiceCollection services, Action<PtyTicketOptions>? configure = null)
    {
        services.AddNoeWebPty(configure);
        services.TryAddSingleton<DefaultPtyAccessAuthorizer>();
        services.Replace(ServiceDescriptor.Singleton<IPtyAccessAuthorizer, ProjectTerminalAuthorizer>());
        services.Replace(ServiceDescriptor.Singleton<IPtySessionBridge, ProjectPtySessionBridge>());
        return services;
    }

    /// <summary>
    /// Registers PTY ticket services with <see cref="DemoReadOnlyPtySessionBridge"/> (deterministic ANSI OLED banner,
    /// zero OS process execution, anonymous loopback demo enabled, strictly read-only).
    /// </summary>
    public static IServiceCollection AddNoeDemoWebPty(
        this IServiceCollection services,
        Action<PtyTicketOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        PtyTicketOptions? existing = null;
        for (int i = services.Count - 1; i >= 0; i--)
        {
            if (services[i].ServiceType == typeof(PtyTicketOptions)
                && services[i].ImplementationInstance is PtyTicketOptions instance)
            {
                existing = instance;
                break;
            }
        }

        if (existing is not null)
        {
            existing.AllowAnonymousLoopbackDemo = true;
            existing.ForceReadOnly = true;
            configure?.Invoke(existing);
            existing.AllowAnonymousLoopbackDemo = true;
            existing.ForceReadOnly = true;
            existing.Validate();
            services.AddNoeWebPty();
        }
        else
        {
            services.AddNoeWebPty(options =>
            {
                options.AllowAnonymousLoopbackDemo = true;
                options.ForceReadOnly = true;
                configure?.Invoke(options);
                options.AllowAnonymousLoopbackDemo = true;
                options.ForceReadOnly = true;
            });
        }

        services.Replace(ServiceDescriptor.Singleton<IPtySessionBridge, DemoReadOnlyPtySessionBridge>());

        return services;
    }
}
