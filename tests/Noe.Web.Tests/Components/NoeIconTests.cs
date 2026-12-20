using System.Text.RegularExpressions;
using Noe.Web.Components.Models;
using Noe.Web.Components.Primitives;

namespace Noe.Web.Tests.Components;

/// <summary>NoeIcon draws sprite symbols by reference and every other Lucide icon inline with the same stroke.</summary>
public sealed partial class NoeIconTests
{
    [Fact]
    public void SpriteNameList_MatchesSpriteSymbols()
    {
        var sprite = File.ReadAllText(Path.Combine(FindRepoRoot(), "src", "Noe.Web", "wwwroot", "icons", "sprite.svg"));
        var symbols = SymbolId().Matches(sprite).Select(static m => m.Groups[1].Value).ToHashSet(StringComparer.Ordinal);

        Assert.Equal(symbols.Order(StringComparer.Ordinal), NoeIcon.SpriteNames.Order(StringComparer.Ordinal));
    }

    [Fact]
    public async Task NonSpriteLucideName_RendersInlineSvgWithSpriteStroke()
    {
        var html = await RazorTestHarness.RenderAsync<NoeIcon>(new Dictionary<string, object?>
        {
            ["Name"] = "chevron-right",
            ["Size"] = NoeSize.Sm
        });

        Assert.Contains("class=\"noe-icon noe-icon--sm\"", html, StringComparison.Ordinal);
        Assert.Contains("viewBox=\"0 0 24 24\"", html, StringComparison.Ordinal);
        Assert.Contains("stroke-width=\"1.75\"", html, StringComparison.Ordinal);
        Assert.Contains("data-icon=\"chevron-right\"", html, StringComparison.Ordinal);
        Assert.Contains("<path", html, StringComparison.Ordinal);
        Assert.DoesNotContain("<use", html, StringComparison.Ordinal);
        Assert.Contains("aria-hidden=\"true\"", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task UnknownName_FallsBackToSpriteReference()
    {
        var html = await RazorTestHarness.RenderAsync<NoeIcon>(new Dictionary<string, object?> { ["Name"] = "not-an-icon-name" });

        Assert.Contains("href=\"/icons/sprite.svg#icon-not-an-icon-name\"", html, StringComparison.Ordinal);
    }

    [GeneratedRegex("<symbol id=\"icon-([a-z0-9-]+)\"")]
    private static partial Regex SymbolId();

    private static string FindRepoRoot()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir is not null; dir = dir.Parent)
        {
            if (File.Exists(Path.Combine(dir.FullName, "Noe.slnx")))
                return dir.FullName;
        }

        throw new DirectoryNotFoundException("Could not locate repository root containing Noe.slnx.");
    }
}
