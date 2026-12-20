using BlazorBlueprint.Components;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Web.Blazor.State;
using Noe.Web.Blazor.State.Persistence;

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
    public static IServiceCollection AddNoeBlazorUi(this IServiceCollection services) => services.AddNoeBlazorUi(null);

    public static IServiceCollection AddNoeBlazorUi(this IServiceCollection services, Action<NoeUiStateOptions>? configureUiState)
    {
        ArgumentNullException.ThrowIfNull(services);
        services.AddOptions<NoeUiStateOptions>();
        if (configureUiState is not null)
            services.Configure(configureUiState);
        // Durable per-user UI state (drafts, pane, transcript cache): SQLite next to the live workspace database when
        // one is registered, otherwise process memory. Resolved lazily so isolated renders never open a database.
        services.TryAddSingleton<INoeUiStateStore>(static sp => NoeUiStateStoreFactory.Create(sp));
        services.TryAddScoped<NoeAppState>();
        // Personal sidebar preferences (pin, unread, snooze, archive, rename) per viewer/workspace/project.
        services.TryAddSingleton<INoeThreadPreferenceStore>(NoeThreadPreferenceStoreFactory.Create);
        // BlazorBlueprint (shadcn-style components): portal, focus trap, positioning, toast and dialog services.
        // Registered once; isolated renders in tests that never call AddNoeBlazorUi stay unaffected.
        if (!services.Any(static d => d.ServiceType.FullName == "BlazorBlueprint.Primitives.Services.IPortalService"))
            services.AddBlazorBlueprintComponents();
        return services;
    }
}

/// <summary>Build identity rendered into <c>&lt;meta name="noe-build-version"&gt;</c> for the auto-refresh watcher.</summary>
public static class NoeBuildInfo
{
    public static string Version => Noe.Web.Endpoints.NoeBuildVersion.Current;
}
