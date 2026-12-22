using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Rendering;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Noe.Web.Blazor;

/// <summary>
/// Contains an unhandled exception to one region of the app. Without a boundary, any exception that escapes an event
/// handler or a render ends the whole circuit and the user loses the page. Logging is optional, so isolated renders work
/// without the framework's <c>IErrorBoundaryLogger</c>.
/// </summary>
public sealed class NoeErrorBoundary : ErrorBoundaryBase
{
    [Inject] private IServiceProvider Services { get; set; } = default!;

    /// <summary>Names the region in the log.</summary>
    [Parameter] public string Region { get; set; } = "app";

    protected override async Task OnErrorAsync(Exception exception)
    {
        Services.GetService<ILoggerFactory>()?.CreateLogger<NoeErrorBoundary>()
            .LogError(exception, "Unhandled UI error in {Region}.", Region);

        // The renderer empties the boundary for every error. When two components fail in one batch, the second clearing
        // comes after the error content and leaves a blank page, so draw the error content once more.
        await Task.Yield();
        await InvokeAsync(StateHasChanged);
    }

    protected override void BuildRenderTree(RenderTreeBuilder builder)
    {
        ArgumentNullException.ThrowIfNull(builder);
        if (CurrentException is { } exception)
            builder.AddContent(0, ErrorContent?.Invoke(exception));
        else
            builder.AddContent(1, ChildContent);
    }
}
