using System.Net;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Events;
using Noe.Abstractions.Queues;
using Noe.Ledger;
using Noe.Primitives;

namespace Noe.GitHub.Ingress;

public static class NoeGitHubIngressServiceCollectionExtensions
{
    /// <summary>
    /// Registers GitHub webhook ingress, one-shot delivery reconciliation and the App client. Requires the
    /// <c>noe.db</c> writer (D04), the queue engine (D05) and the ledger (D07). Register an
    /// <see cref="IGitHubAppPrivateKeySource"/> (vault-backed) for App calls; webhook secrets default to
    /// <see cref="GitHubIngressOptions.WebhookSecrets"/> unless an <see cref="IGitHubWebhookSecretSource"/> is registered.
    /// </summary>
    public static IServiceCollection AddNoeGitHubIngress(
        this IServiceCollection services,
        Action<GitHubIngressOptions>? configureIngress = null,
        Action<GitHubAppClientOptions>? configureClient = null)
    {
        ArgumentNullException.ThrowIfNull(services);
        var ingressOptions = new GitHubIngressOptions();
        configureIngress?.Invoke(ingressOptions);
        ingressOptions.Validate();
        var clientOptions = new GitHubAppClientOptions();
        configureClient?.Invoke(clientOptions);
        clientOptions.Validate();

        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton(ingressOptions);
        services.TryAddSingleton(clientOptions);
        services.TryAddSingleton<IGitHubWebhookSecretSource>(sp =>
            new StaticGitHubWebhookSecretSource(sp.GetRequiredService<GitHubIngressOptions>().WebhookSecrets));
        services.TryAddSingleton<IGitHubAppPrivateKeySource, MissingGitHubAppPrivateKeySource>();

        services.AddHttpClient(GitHubAppClient.HttpClientName)
            .ConfigurePrimaryHttpMessageHandler(static () => new SocketsHttpHandler
            {
                AllowAutoRedirect = false,
                AutomaticDecompression = DecompressionMethods.All,
                PooledConnectionLifetime = TimeSpan.FromMinutes(5),
            });
        services.TryAddSingleton(sp => new GitHubAppClient(
            sp.GetRequiredService<IHttpClientFactory>().CreateClient(GitHubAppClient.HttpClientName),
            sp.GetRequiredService<GitHubAppClientOptions>(),
            sp.GetRequiredService<IGitHubAppPrivateKeySource>(),
            sp.GetRequiredService<TimeProvider>(),
            sp.GetService<ILogger<GitHubAppClient>>()));
        services.TryAddSingleton<IGitHubAppClient>(sp => sp.GetRequiredService<GitHubAppClient>());
        services.TryAddSingleton<IGitHubHookDeliveryApi>(sp => sp.GetRequiredService<GitHubAppClient>());

        services.TryAddSingleton(sp => new GitHubPayloadStore(
            sp.GetRequiredService<GitHubIngressOptions>(),
            sp.GetRequiredService<TimeProvider>()));
        services.TryAddSingleton(sp => new GitHubEventNormalizer(sp.GetRequiredService<GitHubIngressOptions>()));
        services.TryAddSingleton(sp => new GitHubInboxStore(
            sp.GetRequiredService<ISqliteWriteExecutor>(),
            sp.GetRequiredService<SqliteExecutionLedger>(),
            sp.GetRequiredService<INoeQueue>(),
            sp.GetService<Func<AuthorityTerm>>(),
            sp.GetRequiredService<GitHubPayloadStore>(),
            sp.GetRequiredService<TimeProvider>(),
            sp.GetRequiredService<GitHubIngressOptions>().PayloadRetention));
        services.TryAddSingleton(sp => new GitHubDeliveryReconciler(
            sp.GetRequiredService<IGitHubHookDeliveryApi>(),
            sp.GetRequiredService<GitHubInboxStore>(),
            sp.GetRequiredService<GitHubIngressOptions>(),
            sp.GetRequiredService<TimeProvider>(),
            () => sp.GetService<GitHubWebhookIngress>(),
            sp.GetService<ILogger<GitHubDeliveryReconciler>>()));
        services.TryAddSingleton(sp => new GitHubWebhookIngress(
            sp.GetRequiredService<GitHubIngressOptions>(),
            sp.GetRequiredService<IGitHubWebhookSecretSource>(),
            sp.GetRequiredService<GitHubPayloadStore>(),
            sp.GetRequiredService<GitHubInboxStore>(),
            sp.GetRequiredService<GitHubEventNormalizer>(),
            sp.GetRequiredService<TimeProvider>(),
            sp.GetRequiredService<GitHubDeliveryReconciler>(),
            sp.GetService<ILogger<GitHubWebhookIngress>>()));
        services.TryAddSingleton<IWebhookIngress>(sp => sp.GetRequiredService<GitHubWebhookIngress>());
        services.TryAddSingleton(sp => new GitHubCollaboratorAuthorizer(
            sp.GetRequiredService<IGitHubAppClient>(),
            sp.GetRequiredService<GitHubIngressOptions>(),
            sp.GetRequiredService<TimeProvider>()));

        services.AddHostedService(sp => new GitHubIngressSchemaInitializer(
            sp.GetRequiredService<GitHubInboxStore>(), sp.GetRequiredService<GitHubPayloadStore>(), sp.GetRequiredService<TimeProvider>()));
        services.AddHostedService(sp => new GitHubStartupReconciliation(
            sp.GetRequiredService<GitHubDeliveryReconciler>(),
            sp.GetRequiredService<GitHubIngressOptions>(),
            sp.GetService<ILogger<GitHubStartupReconciliation>>()));
        services.AddHostedService(sp => new GitHubPayloadRetentionWorker(
            sp,
            sp.GetService<ILogger<GitHubPayloadRetentionWorker>>(),
            sp.GetService<TimeProvider>()));
        return services;
    }

    private sealed class MissingGitHubAppPrivateKeySource : IGitHubAppPrivateKeySource
    {
        public ValueTask<string> GetPrivateKeyPemAsync(CancellationToken ct) =>
            throw new GitHubAppAuthenticationException("No GitHub App private key source is registered.");
    }
}
