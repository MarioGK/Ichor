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
    public void WebPlatformUsesBlazorInteractiveServerAndSelfHostedMonacoWithZeroDatastar()
    {
        var root = FindRepoRoot();
        var webRoot = Path.Combine(root, "src", "Noe.Web");
        var forbiddenDatastarAsset = string.Concat("datastar", "-1.0.5.js");

        // Confirm Blazor Interactive Server root component and self-hosted Monaco assets exist.
        Assert.Equal("Noe.Web.Blazor.App", typeof(Noe.Web.Blazor.App).FullName);

        var appRazorPath = Path.Combine(webRoot, "Blazor", "App.razor");
        Assert.True(File.Exists(appRazorPath), "Missing Blazor root component App.razor.");
        var appRazor = File.ReadAllText(appRazorPath);
        Assert.Contains("_framework/blazor.web.js", appRazor, StringComparison.Ordinal);
        Assert.Contains("@rendermode=\"InteractiveServer\"", appRazor, StringComparison.Ordinal);

        var monacoLoaderPath = Path.Combine(webRoot, "wwwroot", "vendor", "monaco", "vs", "loader.js");
        Assert.True(File.Exists(monacoLoaderPath), "Missing self-hosted Monaco loader at wwwroot/vendor/monaco/vs/loader.js.");
        Assert.False(File.Exists(Path.Combine(webRoot, "wwwroot", "js", forbiddenDatastarAsset)),
            "Legacy Datastar script must not exist in wwwroot/js.");

        // Guard Blazor UI, shared Components, and client JS against any Datastar or legacy /sse/app references.
        string[] guardedDirs =
        [
            Path.Combine(webRoot, "Components"),
            Path.Combine(webRoot, "Blazor"),
            Path.Combine(webRoot, "wwwroot", "js"),
        ];

        foreach (var dir in guardedDirs)
        {
            if (!Directory.Exists(dir))
                continue;

            foreach (var file in Directory.EnumerateFiles(dir, "*.*", SearchOption.AllDirectories))
            {
                if (!(file.EndsWith(".razor", StringComparison.OrdinalIgnoreCase)
                    || file.EndsWith(".cs", StringComparison.OrdinalIgnoreCase)
                    || file.EndsWith(".js", StringComparison.OrdinalIgnoreCase)))
                {
                    continue;
                }

                var text = File.ReadAllText(file);
                Assert.DoesNotContain(forbiddenDatastarAsset, text, StringComparison.OrdinalIgnoreCase);
                Assert.DoesNotContain("data-on:", text, StringComparison.OrdinalIgnoreCase);
                Assert.DoesNotContain("/sse/app", text, StringComparison.OrdinalIgnoreCase);
            }
        }
    }

    // NoeIcon draws sprite symbols by reference and every other Lucide name inline (NoeIconTests), so an icon
    // literal is valid when it is a sprite symbol or a Lucide icon; direct sprite.svg#icon-x hrefs must be in the sprite.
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
                if (!availableSymbols.Contains(symbol) && !IsLucide(symbol))
                {
                    missing.Add($"{Path.GetFileName(file)}: {symbol}");
                }
            }

            foreach (Match block in IconSwitchBlockRegex().Matches(content))
            {
                foreach (Match literal in SwitchArrowLiteralRegex().Matches(block.Groups[1].Value))
                {
                    var symbol = "icon-" + literal.Groups[1].Value;
                    if (!availableSymbols.Contains(symbol) && !IsLucide(symbol))
                    {
                        missing.Add($"{Path.GetFileName(file)}: {symbol}");
                    }
                }
            }
        }

        Assert.True(missing.Count == 0, $"Missing sprite.svg symbols: {string.Join(", ", missing)}");
    }

    private static bool IsLucide(string symbol) =>
        BlazorBlueprint.Icons.Lucide.Data.LucideIconData.GetIcon(symbol["icon-".Length..]) is not null;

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
