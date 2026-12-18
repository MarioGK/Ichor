using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Mesh;

namespace Noe.Vpn;

public static class NoeVpnServiceCollectionExtensions
{
    public static IServiceCollection AddNoeVpn(
        this IServiceCollection services,
        Action<NetBirdOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var optionsBuilder = services.AddOptions<NetBirdOptions>();
        if (configure is not null)
            optionsBuilder.Configure(configure);

        services.TryAddSingleton(sp => sp.GetRequiredService<IOptions<NetBirdOptions>>().Value);
        services.TryAddSingleton(sp => sp.GetRequiredService<NetBirdOptions>().Client);
        services.TryAddSingleton<INetBirdCliRunner, ProcessNetBirdCliRunner>();
        services.TryAddSingleton<INetBirdIdentityBindingStore>(sp =>
            new NetBirdIdentityBindingStore(sp.GetRequiredService<NetBirdOptions>().StateDirectory));
        services.TryAddSingleton<INetBirdSetupKeyStore>(sp =>
            new NetBirdSetupKeyStore(sp.GetRequiredService<NetBirdOptions>().StateDirectory));
        services.AddHostedService<NetBirdSetupKeyRevocationWorker>();

        services.AddHttpClient<NetBirdApiClient>((sp, client) =>
            {
                var options = sp.GetRequiredService<NetBirdOptions>();
                client.BaseAddress = options.ManagementUrl.AbsoluteUri.EndsWith('/')
                    ? options.ManagementUrl
                    : new Uri(options.ManagementUrl.AbsoluteUri + "/");
            })
            .ConfigurePrimaryHttpMessageHandler(() => NetBirdApiClient.CreatePrimaryHandler());

        services.TryAddSingleton<NetBirdMeshProvider>();
        services.TryAddSingleton<TailscaleMeshProvider>();
        services.TryAddKeyedSingleton<IMeshProvider>("netbird", (sp, _) => sp.GetRequiredService<NetBirdMeshProvider>());
        services.TryAddKeyedSingleton<IMeshProvider>("tailscale", (sp, _) => sp.GetRequiredService<TailscaleMeshProvider>());
        services.TryAddSingleton<IMeshProvider>(sp => sp.GetRequiredService<NetBirdMeshProvider>());

        return services;
    }
}
