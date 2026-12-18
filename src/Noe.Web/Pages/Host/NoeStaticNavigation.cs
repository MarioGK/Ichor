using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Routing;
using Microsoft.Extensions.DependencyInjection;

namespace Noe.Web.Pages.Host;

/// <summary>
/// The pooled fragment renderer runs outside any HTTP request, so the <see cref="NavigationManager"/> in its scope is
/// never initialized; the static HTML renderer still reads it to emit an <c>action</c> for every <c>&lt;form&gt;</c>
/// without one (e.g. <c>&lt;form method="dialog"&gt;</c>) and throws. Render roots call
/// <see cref="EnsureInitialized"/> first; full-page renders (already initialized by the endpoint) are unaffected.
/// </summary>
internal static class NoeStaticNavigation
{
    private const string FragmentBaseUri = "http://noe.invalid/";

    public static void EnsureInitialized(IServiceProvider services)
    {
        if (services.GetService<NavigationManager>() is not { } navigation)
            return;

        try
        {
            _ = navigation.Uri;
        }
        catch (InvalidOperationException) when (navigation is IHostEnvironmentNavigationManager host)
        {
            // Form actions become "/", which no dialog form uses; real form posts carry explicit actions.
            host.Initialize(FragmentBaseUri, FragmentBaseUri);
        }
    }
}
