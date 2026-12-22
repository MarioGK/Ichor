using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Sandboxes;

namespace Noe.Sandboxes.Agent37;

/// <summary>
/// Dependency injection registration for Agent 37 dual HTTP clients, webhook verifier, and <see cref="ISandboxProvider"/>.
/// </summary>
public static class Agent37ServiceCollectionExtensions
{
    /// <summary>
    /// Registers <see cref="Agent37ManagementClient"/>, <see cref="Agent37GuestClient"/>,
    /// <see cref="Agent37WebhookVerifier"/>, and <see cref="Agent37SandboxProvider"/> (as <see cref="ISandboxProvider"/>)
    /// with two strictly separated <see cref="HttpClient"/>s configured with <c>AllowAutoRedirect = false</c>
    /// and HTTP/2 keepalive pings to avoid Agent 37's 15-minute silence timeout (F03 §4.1).
    /// </summary>
    public static IServiceCollection AddNoeAgent37(
        this IServiceCollection services,
        Action<Agent37ClientOptions> configure)
    {
        ArgumentNullException.ThrowIfNull(services);
        ArgumentNullException.ThrowIfNull(configure);

        var options = new Agent37ClientOptions();
        configure(options);

        return services.AddNoeAgent37(options);
    }

    /// <summary>
    /// Registers Agent 37 clients and <see cref="ISandboxProvider"/> using a pre-configured <see cref="Agent37ClientOptions"/> instance.
    /// </summary>
    public static IServiceCollection AddNoeAgent37(
        this IServiceCollection services,
        Agent37ClientOptions options)
    {
        ArgumentNullException.ThrowIfNull(services);
        ArgumentNullException.ThrowIfNull(options);

        var validation = options.Validate();
        if (!validation.IsSuccess)
            throw new ArgumentException(validation.Error.Message, nameof(options));

        services.TryAddSingleton(TimeProvider.System);
        services.AddSingleton(options);

        services.AddHttpClient(Agent37ManagementClient.HttpClientName, client =>
        {
            client.BaseAddress = options.GetManagementBaseUri();
        })
        .ConfigurePrimaryHttpMessageHandler(CreateNoRedirectSocketsHandler);

        services.AddHttpClient(Agent37ManagementClient.UploadHttpClientName)
            .ConfigurePrimaryHttpMessageHandler(CreateNoRedirectSocketsHandler);

        services.AddHttpClient(Agent37GuestClient.HttpClientName)
            .ConfigurePrimaryHttpMessageHandler(CreateNoRedirectSocketsHandler);

        services.AddSingleton(sp =>
        {
            var factory = sp.GetRequiredService<IHttpClientFactory>();
            var opts = sp.GetRequiredService<Agent37ClientOptions>();
            var timeProvider = sp.GetRequiredService<TimeProvider>();
            return new Agent37ManagementClient(
                factory.CreateClient(Agent37ManagementClient.HttpClientName),
                opts,
                factory.CreateClient(Agent37ManagementClient.UploadHttpClientName),
                timeProvider);
        });

        services.AddSingleton(sp =>
        {
            var factory = sp.GetRequiredService<IHttpClientFactory>();
            var opts = sp.GetRequiredService<Agent37ClientOptions>();
            var timeProvider = sp.GetRequiredService<TimeProvider>();
            return new Agent37GuestClient(
                factory.CreateClient(Agent37GuestClient.HttpClientName),
                opts,
                timeProvider);
        });

        services.AddSingleton(sp =>
        {
            var opts = sp.GetRequiredService<Agent37ClientOptions>();
            var timeProvider = sp.GetRequiredService<TimeProvider>();
            return new Agent37WebhookVerifier(timeProvider, opts.WebhookReplayWindow);
        });

        // The lifecycle verifier also depends on the writer. Neither should take noe.db.lock before migration.
        services.AddSingleton(sp => new Agent37SandboxProvider(
            sp.GetRequiredService<Agent37ManagementClient>(),
            sp.GetRequiredService<Agent37GuestClient>(),
            sp.GetRequiredService<Agent37ClientOptions>(),
            () => ResolveDeletionReceiptVerifier(sp),
            sp.GetRequiredService<TimeProvider>(),
            sp.GetService<ISqliteWriteExecutor>));

        services.AddSingleton<ISandboxProvider>(sp => sp.GetRequiredService<Agent37SandboxProvider>());

        return services;
    }

    private static IDeletionReceiptVerifier ResolveDeletionReceiptVerifier(IServiceProvider sp)
    {
        var verifiers = new List<IDeletionReceiptVerifier>();

        foreach (IDeletionReceiptVerifier primary in sp.GetServices<IDeletionReceiptVerifier>())
        {
            if (primary is not null && primary is not RejectAllDeletionReceiptVerifier && !verifiers.Contains(primary))
                verifiers.Add(primary);
        }

        foreach (ISupplementalDeletionReceiptVerifier supplemental in sp.GetServices<ISupplementalDeletionReceiptVerifier>())
        {
            if (supplemental is not null && !verifiers.Contains(supplemental))
                verifiers.Add(supplemental);
        }

        return verifiers.Count switch
        {
            0 => RejectAllDeletionReceiptVerifier.Instance,
            1 => verifiers[0],
            _ => new CompositeDeletionReceiptVerifier(verifiers)
        };
    }

    public static SocketsHttpHandler CreateNoRedirectSocketsHandler() =>
        new()
        {
            AllowAutoRedirect = false,
            KeepAlivePingDelay = TimeSpan.FromSeconds(60),
            KeepAlivePingTimeout = TimeSpan.FromSeconds(15),
            KeepAlivePingPolicy = HttpKeepAlivePingPolicy.Always,
            PooledConnectionLifetime = TimeSpan.FromMinutes(10)
        };
}
