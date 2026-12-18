using System.Text.RegularExpressions;
using System.Xml.Linq;

namespace Noe.Web.Tests.Components;

public sealed partial class SpriteAndArchitectureTests
{
    private static readonly string[] ExpectedPrimitives =
    [
        "NoeCard.razor",
        "NoeBadge.razor",
        "NoeStatusDot.razor",
        "NoeDialog.razor",
        "NoeDrawer.razor",
        "NoeToast.razor",
        "NoeTabs.razor",
        "NoeTable.razor",
        "NoeKbd.razor",
        "NoeEmptyState.razor",
        "NoeAvatar.razor",
        "NoeAvatarStack.razor",
        "NoeTooltip.razor"
    ];

    private static readonly string[] ExpectedDomain =
    [
        "NoeSidebar.razor",
        "NoeProjectBotRow.razor",
        "NoeMessageRow.razor",
        "NoeMarkdownBlock.razor",
        "NoeCrewStrip.razor",
        "NoeSwarmCard.razor",
        "NoePowCard.razor",
        "NoeVerifiedChip.razor",
        "NoeNeedsYouCard.razor",
        "NoeSpecialistBadge.razor",
        "NoeStackChip.razor",
        "NoeWakeBanner.razor",
        "NoeCostChip.razor",
        "NoePresenceBar.razor",
        "NoeTypingIndicator.razor",
        "NoeCommandPalette.razor",
        "NoeRecoverabilityTile.razor",
        "NoeSparkline.razor"
    ];

    [Fact]
    public void AllThirtyOneComponentsExist()
    {
        var root = FindRepoRoot();
        var primitivesDir = Path.Combine(root, "src", "Noe.Web", "Components", "Primitives");
        var domainDir = Path.Combine(root, "src", "Noe.Web", "Components", "Domain");

        foreach (var file in ExpectedPrimitives)
        {
            Assert.True(File.Exists(Path.Combine(primitivesDir, file)), $"Missing primitive component {file}");
        }

        foreach (var file in ExpectedDomain)
        {
            Assert.True(File.Exists(Path.Combine(domainDir, file)), $"Missing domain component {file}");
        }
    }

    [Fact]
    public void ComponentsContainNoInteractiveRenderModesOrLegacyBlazorPatterns()
    {
        var componentsDir = Path.Combine(FindRepoRoot(), "src", "Noe.Web", "Components");
        var files = Directory.EnumerateFiles(componentsDir, "*.razor", SearchOption.AllDirectories)
            .Concat(Directory.EnumerateFiles(componentsDir, "*.cs", SearchOption.AllDirectories));

        foreach (var file in files)
        {
            var text = File.ReadAllText(file);
            Assert.DoesNotContain("@rendermode", text, StringComparison.Ordinal);
            Assert.DoesNotContain("@onclick", text, StringComparison.Ordinal);
            Assert.DoesNotContain("blazor.web.js", text, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("RazorSlices", text, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("SignalR", text, StringComparison.OrdinalIgnoreCase);
        }
    }

    [Fact]
    public void AllIconsReferencedInComponentsExistInSpriteSvg()
    {
        var root = FindRepoRoot();
        var spritePath = Path.Combine(root, "src", "Noe.Web", "wwwroot", "icons", "sprite.svg");
        var doc = XDocument.Parse(File.ReadAllText(spritePath));
        XNamespace svgNs = "http://www.w3.org/2000/svg";
        var availableSymbols = doc.Descendants(svgNs + "symbol")
            .Select(el => el.Attribute("id")?.Value)
            .Where(id => !string.IsNullOrEmpty(id))
            .ToHashSet(StringComparer.Ordinal);

        var componentsDir = Path.Combine(root, "src", "Noe.Web", "Components");
        var missing = new List<string>();

        foreach (var file in Directory.EnumerateFiles(componentsDir, "*.*", SearchOption.AllDirectories))
        {
            if (!(file.EndsWith(".razor", StringComparison.OrdinalIgnoreCase) || file.EndsWith(".cs", StringComparison.OrdinalIgnoreCase)))
            {
                continue;
            }

            var content = File.ReadAllText(file);
            foreach (Match m in SpriteHrefRegex().Matches(content))
            {
                var symbol = "icon-" + m.Groups[1].Value;
                if (!availableSymbols.Contains(symbol))
                {
                    missing.Add($"{Path.GetFileName(file)}: {symbol}");
                }
            }

            foreach (Match m in IconAttrRegex().Matches(content))
            {
                var symbol = "icon-" + m.Groups[1].Value;
                if (!availableSymbols.Contains(symbol))
                {
                    missing.Add($"{Path.GetFileName(file)}: {symbol}");
                }
            }

            foreach (Match block in IconSwitchBlockRegex().Matches(content))
            {
                foreach (Match literal in SwitchArrowLiteralRegex().Matches(block.Groups[1].Value))
                {
                    var symbol = "icon-" + literal.Groups[1].Value;
                    if (!availableSymbols.Contains(symbol))
                    {
                        missing.Add($"{Path.GetFileName(file)}: {symbol}");
                    }
                }
            }
        }

        Assert.True(missing.Count == 0, $"Missing sprite.svg symbols: {string.Join(", ", missing)}");
    }

    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (File.Exists(Path.Combine(dir.FullName, "Noe.slnx")))
            {
                return dir.FullName;
            }

            dir = dir.Parent;
        }

        throw new DirectoryNotFoundException("Could not locate repository root containing Noe.slnx.");
    }

    [GeneratedRegex(@"sprite\.svg#icon-([a-z0-9-]+)")]
    private static partial Regex SpriteHrefRegex();

    [GeneratedRegex(@"(?:<NoeIcon[^>]*\bName|\bIcon|\bEmptyIcon)\s*=\s*""([a-z0-9-]+)""")]
    private static partial Regex IconAttrRegex();

    [GeneratedRegex(@"(?:Icon|IconName|StateIcon|OutcomeIcon|ResolvedIcon|SpecialistIcon)\b[^{};]*switch\s*\{([^}]*)\}", RegexOptions.Singleline)]
    private static partial Regex IconSwitchBlockRegex();

    [GeneratedRegex(@"=>\s*""([a-z0-9-]+)""")]
    private static partial Regex SwitchArrowLiteralRegex();
}
