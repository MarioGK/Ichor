using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Ui;

namespace Noe.Web.Voice;

public static class NoeWebVoiceServiceCollectionExtensions
{
    public static IServiceCollection AddNoeWebVoice(this IServiceCollection services, string dataDir, VoiceOptions? options = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(dataDir);
        services.TryAddSingleton(options ?? new VoiceOptions());
        services.TryAddSingleton(sp => new VoiceSnippetStore(dataDir, sp.GetRequiredService<VoiceOptions>()));
        services.AddHttpClient<HomeLabSttProxyClient>(client => client.Timeout = Timeout.InfiniteTimeSpan)
            .ConfigurePrimaryHttpMessageHandler(() => new SocketsHttpHandler { AllowAutoRedirect = false, UseCookies = false })
            .RemoveAllLoggers();
        services.TryAddScoped<INoeVoiceCapabilityService, VoiceCapabilityService>();
        return services;
    }
}
