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

    /// <summary>
    /// Registers PTY ticket services with <see cref="DemoReadOnlyPtySessionBridge"/> (deterministic ANSI OLED banner,
    /// zero OS process execution, read-only).
    /// </summary>
    public static IServiceCollection AddNoeDemoWebPty(
        this IServiceCollection services,
        Action<PtyTicketOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        services.AddNoeWebPty(configure);
        services.Replace(ServiceDescriptor.Singleton<IPtySessionBridge, DemoReadOnlyPtySessionBridge>());

        return services;
    }
}
