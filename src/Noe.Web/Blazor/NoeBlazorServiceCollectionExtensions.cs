using System.Reflection;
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
    private static readonly Lazy<string> Cached = new(static () =>
    {
        var assembly = typeof(NoeBuildInfo).Assembly;
        var informational = assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion;
        if (!string.IsNullOrWhiteSpace(informational))
            return informational.Trim();

        return assembly.ManifestModule.ModuleVersionId.ToString("N");
    });

    /// <summary>Assembly informational version (includes the commit hash when SourceLink stamps it), else the module MVID.</summary>
    public static string Version => Cached.Value;
}
