using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Web;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Noe.Web.Blazor;
using Noe.Web.Blazor.Components;
using Noe.Web.Blazor.State;
using Noe.Web.Projections.Live;

namespace Noe.Web.Tests.Blazor;

public sealed class UiStabilityTests
{
    [Theory]
    [InlineData(null, null, "Hello", "Hello")]            // nothing stored yet
    [InlineData("Hello", "Hello", "Hello wor", "Hello wor")] // the live copy is ahead
    [InlineData("Hello wor", "Hel", "Hello world", "Hello world")]
    [InlineData("Hello wor", null, " world", "Hello world")] // deltas that began while the reply loaded overlap the stored text
    [InlineData("Hello", null, " world", "Hello world")]     // no overlap: the deltas continue the stored text
    [InlineData("Hello", null, "", "Hello")]
    public void MergeStreamed_NeitherLosesNorRepeatsText(string? stored, string? before, string? current, string expected) =>
        Assert.Equal(expected, NoeAppState.MergeStreamed(stored, before, current));

    [Fact]
    public void RoutineErrors_AreExplained_WithoutRawCodesOrExceptionText()
    {
        Assert.Contains("cron schedule", SoulRoutinesPanel.Explain(new BotIntelligenceException("invalid_schedule")), StringComparison.Ordinal);
        Assert.Contains("role", SoulRoutinesPanel.Explain(new BotIntelligenceException("forbidden", 403)), StringComparison.Ordinal);
        Assert.Contains("too long", SoulRoutinesPanel.Explain(new BotIntelligenceException("rule_text_too_long")), StringComparison.Ordinal);
        Assert.DoesNotContain("secret detail", SoulRoutinesPanel.Explain(new InvalidOperationException("secret detail")), StringComparison.Ordinal);
    }

    [Fact]
    public async Task ErrorBoundary_ReplacesTheFailedRegionInsteadOfEndingTheCircuit()
    {
        await using var services = new ServiceCollection().AddLogging().BuildServiceProvider();
        await using var renderer = new HtmlRenderer(services, services.GetRequiredService<ILoggerFactory>());

        var html = await renderer.Dispatcher.InvokeAsync(async () => (await renderer.RenderComponentAsync<NoeErrorBoundary>(
            ParameterView.FromDictionary(new Dictionary<string, object?>
            {
                [nameof(NoeErrorBoundary.ChildContent)] = (RenderFragment)(b =>
                {
                    b.OpenComponent<Broken>(0);
                    b.CloseComponent();
                }),
                [nameof(NoeErrorBoundary.ErrorContent)] = (RenderFragment<Exception>)(_ => b => b.AddContent(0, "This page hit a problem"))
            }))).ToHtmlString());

        Assert.Equal("This page hit a problem", html);
    }

    private sealed class Broken : ComponentBase
    {
        protected override void OnInitialized() => throw new InvalidOperationException("boom");
    }
}
