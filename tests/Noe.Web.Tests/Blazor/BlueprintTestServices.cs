using BlazorBlueprint.Components;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.JSInterop;

namespace Noe.Web.Tests.Blazor;

/// <summary>
/// Services that static <see cref="Microsoft.AspNetCore.Components.Web.HtmlRenderer"/> tests need to render
/// BlazorBlueprint components: the Bb services plus an inert <see cref="IJSRuntime"/> (BbInput, BbDialog and other
/// interactive parts inject one even though prerendering never calls it).
/// </summary>
internal static class BlueprintTestServices
{
    public static IServiceCollection AddBlueprintTestServices(this IServiceCollection services)
    {
        services.TryAddSingleton<IJSRuntime, InertJsRuntime>();
        if (!services.Any(static d => d.ServiceType.FullName == "BlazorBlueprint.Primitives.Services.IPortalService"))
            services.AddBlazorBlueprintComponents();
        return services;
    }

    private sealed class InertJsRuntime : IJSRuntime
    {
        public ValueTask<TValue> InvokeAsync<TValue>(string identifier, object?[]? args) => ValueTask.FromResult(default(TValue)!);

        public ValueTask<TValue> InvokeAsync<TValue>(string identifier, CancellationToken cancellationToken, object?[]? args) =>
            ValueTask.FromResult(default(TValue)!);
    }
}
