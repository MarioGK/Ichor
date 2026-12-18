using Lib.Net.Http.WebPush;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Ui;

namespace Noe.Web.Push;

public static class NoeWebPushServiceCollectionExtensions
{
    public static IServiceCollection AddNoeWebPush(
        this IServiceCollection services,
        Action<WebPushOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var options = new WebPushOptions();
        configure?.Invoke(options);
        options.Validate();

        services.TryAddSingleton(options);
        services.TryAddSingleton(TimeProvider.System);

        services.TryAddSingleton<IVapidKeyProvider>(sp =>
        {
            WebPushOptions opts = sp.GetRequiredService<WebPushOptions>();
            if (!string.IsNullOrWhiteSpace(opts.PublicKey) && !string.IsNullOrWhiteSpace(opts.PrivateKey))
            {
                return new InMemoryVapidKeyProvider(new VapidKeyPair(opts.PublicKey, opts.PrivateKey));
            }

            return new InMemoryVapidKeyProvider();
        });

        services.TryAddSingleton<IPushSubscriptionStore, InMemoryPushSubscriptionStore>();

        services.TryAddSingleton<IActiveViewerChecker>(sp =>
        {
            ITopicConnectionManager? connections = sp.GetService<ITopicConnectionManager>();
            if (connections is null)
            {
                return NoActiveViewerChecker.Instance;
            }

            return new TopicConnectionActiveViewerChecker(connections, sp.GetService<TimeProvider>());
        });

        services.TryAddSingleton<INeedsYouStatusChecker>(AlwaysOpenNeedsYouStatusChecker.Instance);

        services.AddHttpClient(LibNetWebPushSender.HttpClientName);
        services.TryAddSingleton<IWebPushSender>(sp =>
        {
            IHttpClientFactory httpClientFactory = sp.GetRequiredService<IHttpClientFactory>();
            HttpClient httpClient = httpClientFactory.CreateClient(LibNetWebPushSender.HttpClientName);
            var pushClient = new PushServiceClient(httpClient)
            {
                AutoRetryAfter = false
            };

            return new LibNetWebPushSender(
                pushClient,
                sp.GetRequiredService<IVapidKeyProvider>(),
                sp.GetRequiredService<WebPushOptions>(),
                sp.GetService<ILogger<LibNetWebPushSender>>());
        });

        services.TryAddSingleton<WebPushNotificationService>();
        services.TryAddSingleton<IPushNotificationService>(sp => sp.GetRequiredService<WebPushNotificationService>());

        return services;
    }
}
