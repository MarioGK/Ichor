using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Web.Blazor.State;

namespace Noe.Web.Blazor;

/// <summary>
/// Wave 2 wiring entry point for the Blazor Interactive Server UI:
/// <code>
/// services.AddRazorComponents().AddInteractiveServerComponents();
/// services.AddNoeBlazorUi();
/// app.MapRazorComponents&lt;Noe.Web.Blazor.App&gt;().AddInteractiveServerRenderMode();
/// </code>
/// </summary>
public static class NoeBlazorServiceCollectionExtensions
{
    public static IServiceCollection AddNoeBlazorUi(this IServiceCollection services)
    {
        ArgumentNullException.ThrowIfNull(services);
        services.TryAddScoped<NoeAppState>();
        return services;
    }
}

/// <summary>Build identity rendered into <c>&lt;meta name="noe-build-version"&gt;</c> for the auto-refresh watcher.</summary>
public static class NoeBuildInfo
{
    public static string Version => Noe.Web.Endpoints.NoeBuildVersion.Current;
}
