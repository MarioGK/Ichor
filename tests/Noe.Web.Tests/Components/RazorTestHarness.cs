using System.Net;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Web;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Noe.Web.Tests.Components;

internal static class RazorTestHarness
{
    public static async Task<string> RenderAsync<TComponent>(IReadOnlyDictionary<string, object?>? parameters = null)
        where TComponent : IComponent
    {
        var services = new ServiceCollection();
        services.AddLogging();
        await using var provider = services.BuildServiceProvider();
        var loggerFactory = provider.GetRequiredService<ILoggerFactory>();
        await using var renderer = new HtmlRenderer(provider, loggerFactory);

        var html = await renderer.Dispatcher.InvokeAsync(async () =>
        {
            var paramView = parameters is null
                ? ParameterView.Empty
                : ParameterView.FromDictionary(new Dictionary<string, object?>(parameters, StringComparer.Ordinal));
            var root = await renderer.RenderComponentAsync<TComponent>(paramView);
            return root.ToHtmlString();
        });

        return html;
    }

    public static RenderFragment TextFragment(string text) => builder => builder.AddContent(0, text);

    public static string Decode(string html) => WebUtility.HtmlDecode(html);
}
