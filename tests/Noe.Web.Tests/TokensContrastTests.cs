using System.Globalization;
using System.Text.RegularExpressions;

namespace Noe.Web.Tests;

public sealed partial class TokensContrastTests
{
    private const double NormalTextMinContrast = 4.5;
    private const double UiAccentAndLargeTextMinContrast = 3.0;

    private static readonly string[] SurfaceTokens =
    [
        "--noe-bg",
        "--noe-surface-1",
        "--noe-surface-2",
        "--noe-surface-3",
        "--noe-surface-hover"
    ];

    private static readonly string[] ProjectAccentNames =
    [
        "cobalt",
        "blue",
        "cyan",
        "mint",
        "lime",
        "yellow",
        "orange",
        "red",
        "pink",
        "coral"
    ];

    private static readonly string[] SemanticForegroundTokens =
    [
        "--noe-status-working",
        "--noe-status-waiting",
        "--noe-status-failed",
        "--noe-status-idle",
        "--noe-needs-you",
        "--noe-role-pm",
        "--noe-role-coding",
        "--noe-role-qa",
        "--noe-role-review",
        "--noe-swarm",
        "--noe-verified",
        "--noe-diff-add-fg",
        "--noe-diff-del-fg",
        "--noe-diff-hunk-fg"
    ];

    [Fact]
    public void Theme_UsesOneGraphiteCanvasWithDistinctSurfaces()
    {
        var tokens = LoadThemeTokens();

        Assert.Equal("#111113", ResolveHex(tokens, "--noe-bg"));
        Assert.Equal("#18181b", ResolveHex(tokens, "--noe-surface-1"));
        Assert.Equal("#202023", ResolveHex(tokens, "--noe-surface-2"));
        Assert.Equal("#28282d", ResolveHex(tokens, "--noe-surface-3"));
        Assert.Equal("#2c2c31", ResolveHex(tokens, "--noe-border"));
        Assert.Equal("#414147", ResolveHex(tokens, "--noe-border-strong"));
        Assert.Equal("#eeeef0", ResolveHex(tokens, "--noe-text"));
        Assert.Equal("#b1b1bb", ResolveHex(tokens, "--noe-text-muted"));
        Assert.Equal("#9898a2", ResolveHex(tokens, "--noe-text-faint"));
    }

    /// <summary>
    /// Dialogs, menus, sign-in and the 404 page render outside <c>.noe-app</c>. A sheet that redefines the palette on a
    /// container gives those a different set of colors from the page behind them.
    /// </summary>
    [Fact]
    public void FeatureSheets_DoNotRedefineThePalette()
    {
        var folder = Path.Combine(FindRepoRoot(), "src", "Noe.Web", "wwwroot", "css");
        var palette = new Regex(@"(?m)^\s*--noe-(bg|rail|surface-[123]|surface-hover|border|border-subtle|border-strong|text|text-muted|text-faint|action|needs-you|verified|status-[a-z]+)\s*:");
        foreach (var sheet in Directory.EnumerateFiles(folder, "*.css").Where(static f => Path.GetFileName(f) != "tokens.css"))
            Assert.False(palette.IsMatch(CommentRegex().Replace(File.ReadAllText(sheet), string.Empty)), $"{Path.GetFileName(sheet)} redefines a palette token; change tokens.css instead.");
    }

    [Fact]
    public void OledTheme_TextTokens_MeetWcagAcrossAllSurfaces()
    {
        var tokens = LoadThemeTokens();

        foreach (var surface in SurfaceTokens)
        {
            var bg = ResolveHex(tokens, surface);

            AssertContrast(
                "OLED --noe-text",
                ResolveHex(tokens, "--noe-text"),
                surface,
                bg,
                NormalTextMinContrast);

            AssertContrast(
                "OLED --noe-text-muted",
                ResolveHex(tokens, "--noe-text-muted"),
                surface,
                bg,
                NormalTextMinContrast);

            AssertContrast(
                "OLED --noe-text-faint (metadata/UI)",
                ResolveHex(tokens, "--noe-text-faint"),
                surface,
                bg,
                NormalTextMinContrast);
        }
    }

    [Fact]
    public void OledTheme_AllTenAccentsAndContrastPairs_MeetWcag()
    {
        var tokens = LoadThemeTokens();

        AssertAccentSet(tokens, "OLED");
    }

    [Fact]
    public void OledTheme_SemanticStatusRoleAndDiffTokens_MeetWcag()
    {
        var tokens = LoadThemeTokens();
        var bg = ResolveHex(tokens, "--noe-bg");

        foreach (var token in SemanticForegroundTokens)
        {
            var fg = ResolveHex(tokens, token);
            AssertContrast($"OLED {token}", fg, "--noe-bg", bg, NormalTextMinContrast);

            foreach (var surface in SurfaceTokens)
            {
                AssertContrast(
                    $"OLED {token} (UI)",
                    fg,
                    surface,
                    ResolveHex(tokens, surface),
                    UiAccentAndLargeTextMinContrast);
            }
        }
    }

    [Fact]
    public void ActionsAndFocus_AreThemeOwnedAndLegibleAcrossSurfaces()
    {
        var theme = LoadThemeTokens();
        const string action = "#3d9cff";
        const string ink = "#000000";
        Assert.Equal(action, ResolveHex(theme, "--noe-action"));
        Assert.Equal(action, ResolveHex(theme, "--noe-accent"));
        Assert.Equal(ink, ResolveHex(theme, "--noe-action-contrast"));
        AssertContrast("Button", ink, "action", action, NormalTextMinContrast);
        theme["--noe-accent"] = "#808080";
        Assert.Equal(action, ResolveHex(theme, "--noe-focus-ring"));
        foreach (var surface in SurfaceTokens)
        {
            var bg = ResolveHex(theme, surface);
            AssertContrast("Link", action, surface, bg, NormalTextMinContrast);
            AssertContrast("Focus", ResolveHex(theme, "--noe-focus-ring"), surface, bg, UiAccentAndLargeTextMinContrast);
        }
    }

    [Fact]
    public void OledPalette_ExactlyMatchesAssignableProjectBotColors()
    {
        var tokens = LoadThemeTokens();
        var palette = Noe.Agents.Bot.OledAccentPalette.All;
        Assert.Equal(ProjectAccentNames.Select(name => $"--noe-accent-{name}"), palette.Select(entry => entry.Token));
        foreach (var entry in palette)
        {
            Assert.Equal(entry.Hex, ResolveHex(tokens, entry.Token));
            Assert.Equal(entry.ContrastHex, ResolveHex(tokens, $"{entry.Token}-contrast"));
        }
    }

    [Fact]
    public void SpriteSvg_ContainsAllRequiredIconsAndValidSymbols()
    {
        var spritePath = Path.Combine(FindRepoRoot(), "src", "Noe.Web", "wwwroot", "icons", "sprite.svg");
        Assert.True(File.Exists(spritePath), $"Missing SVG sprite at {spritePath}");

        var xml = File.ReadAllText(spritePath);
        var requiredIcons = new[]
        {
            "bot", "plus", "search", "settings", "server", "zap", "key", "plug", "sparkles",
            "bell", "check", "check-circle", "x", "alert-triangle", "clock", "git-branch",
            "git-pull-request", "git-merge", "terminal", "file-code", "folder", "eye",
            "share-2", "shield", "send", "square", "panel-right", "panel-left", "menu",
            "refresh-cw", "trash-2", "copy", "sun", "moon", "cpu", "activity", "users",
            "lock", "unlock", "arrow-up", "undo-2", "layers", "external-link", "play", "pause"
        };

        var doc = System.Xml.Linq.XDocument.Parse(xml);
        System.Xml.Linq.XNamespace svgNs = "http://www.w3.org/2000/svg";
        var ids = doc.Descendants(svgNs + "symbol")
            .Select(element => element.Attribute("id")?.Value)
            .Where(id => !string.IsNullOrEmpty(id))
            .ToHashSet(StringComparer.Ordinal);

        foreach (var name in requiredIcons)
        {
            Assert.Contains($"icon-{name}", ids);
        }
    }

    private static void AssertAccentSet(
        IReadOnlyDictionary<string, string> tokens,
        string themeLabel)
    {
        var defaultAccent = ResolveHex(tokens, "--noe-accent");
        var defaultContrast = ResolveHex(tokens, "--noe-accent-contrast");
        AssertContrast(
            $"{themeLabel} --noe-accent-contrast",
            defaultContrast,
            "--noe-accent",
            defaultAccent,
            NormalTextMinContrast);

        AssertContrast(
            $"{themeLabel} --noe-accent",
            defaultAccent,
            "--noe-bg",
            ResolveHex(tokens, "--noe-bg"),
            NormalTextMinContrast);

        foreach (var accentName in ProjectAccentNames)
        {
            var tokenName = $"--noe-accent-{accentName}";
            var contrastTokenName = $"{tokenName}-contrast";
            var accentHex = ResolveHex(tokens, tokenName);
            var contrastHex = ResolveHex(tokens, contrastTokenName);

            AssertContrast(
                $"{themeLabel} {contrastTokenName}",
                contrastHex,
                tokenName,
                accentHex,
                NormalTextMinContrast);

            foreach (var surface in SurfaceTokens)
            {
                AssertContrast(
                    $"{themeLabel} {tokenName}",
                    accentHex,
                    surface,
                    ResolveHex(tokens, surface),
                    NormalTextMinContrast);
            }
        }
    }

    private static void AssertContrast(
        string fgLabel,
        string fgHex,
        string bgLabel,
        string bgHex,
        double minRatio)
    {
        var ratio = ContrastRatio(fgHex, bgHex);
        Assert.True(
            ratio >= minRatio,
            $"{fgLabel} ({fgHex}) on {bgLabel} ({bgHex}) has contrast {ratio:F2}:1, expected >= {minRatio:F1}:1.");
    }

    private static double ContrastRatio(string hexA, string hexB)
    {
        var lumA = RelativeLuminance(hexA);
        var lumB = RelativeLuminance(hexB);
        var lighter = Math.Max(lumA, lumB);
        var darker = Math.Min(lumA, lumB);
        return (lighter + 0.05) / (darker + 0.05);
    }

    // WCAG 2.1 relative luminance (IEC 61966-2-1 threshold 0.04045)
    private static double RelativeLuminance(string hex)
    {
        var normalized = hex.TrimStart('#');
        if (normalized.Length == 3)
        {
            normalized = string.Create(6, normalized, static (span, src) =>
            {
                span[0] = src[0];
                span[1] = src[0];
                span[2] = src[1];
                span[3] = src[1];
                span[4] = src[2];
                span[5] = src[2];
            });
        }

        Assert.Equal(6, normalized.Length);

        var r = Linearize(int.Parse(normalized.AsSpan(0, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture) / 255.0);
        var g = Linearize(int.Parse(normalized.AsSpan(2, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture) / 255.0);
        var b = Linearize(int.Parse(normalized.AsSpan(4, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture) / 255.0);
        return (0.2126 * r) + (0.7152 * g) + (0.0722 * b);
    }

    private static double Linearize(double channel) =>
        channel <= 0.04045
            ? channel / 12.92
            : Math.Pow((channel + 0.055) / 1.055, 2.4);

    private static string ResolveHex(IReadOnlyDictionary<string, string> tokens, string tokenName)
    {
        var current = tokenName;
        for (var depth = 0; depth < 8; depth++)
        {
            Assert.True(tokens.TryGetValue(current, out var rawValue), $"Token {current} is missing from tokens.css.");
            var value = rawValue.Trim();

            if (value.StartsWith('#'))
            {
                return value.ToLowerInvariant();
            }

            var varMatch = VarRefRegex().Match(value);
            if (!varMatch.Success)
            {
                Assert.Fail($"Token {tokenName} resolved to non-hex value '{value}'.");
            }

            current = varMatch.Groups[1].Value;
        }

        throw new InvalidOperationException($"Cyclic var() reference detected while resolving {tokenName}.");
    }

    private static Dictionary<string, string> LoadThemeTokens()
    {
        var path = Path.Combine(FindRepoRoot(), "src", "Noe.Web", "wwwroot", "css", "tokens.css");
        var css = CommentRegex().Replace(File.ReadAllText(path), string.Empty);
        var tokens = ParseCustomProperties(ExtractRuleBlock(css, "[data-theme=\"oled\"]"));
        Assert.NotEmpty(tokens);
        return tokens;
    }

    private static string ExtractRuleBlock(string css, string selectorToken)
    {
        var depth = 0;
        var inSelector = false;
        var selectorStart = 0;
        for (var i = 0; i < css.Length; i++)
        {
            var ch = css[i];
            if (ch == '{')
            {
                if (depth == 0)
                {
                    var selector = css[selectorStart..i];
                    if (selector.Split(',', StringSplitOptions.TrimEntries).Contains(selectorToken, StringComparer.Ordinal))
                    {
                        var closeBrace = css.IndexOf('}', i + 1);
                        Assert.True(closeBrace > i, $"Missing '}}' for selector '{selectorToken}'.");
                        return css[(i + 1)..closeBrace];
                    }
                }

                depth++;
                inSelector = false;
            }
            else if (ch == '}')
            {
                depth = Math.Max(0, depth - 1);
                selectorStart = i + 1;
                inSelector = false;
            }
            else if (depth == 0 && !inSelector && !char.IsWhiteSpace(ch))
            {
                selectorStart = i;
                inSelector = true;
            }
        }

        throw new InvalidOperationException($"Top-level rule block for '{selectorToken}' not found.");
    }

    private static Dictionary<string, string> ParseCustomProperties(string blockBody)
    {
        var result = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (Match match in CustomPropertyRegex().Matches(blockBody))
        {
            result[match.Groups[1].Value.Trim()] = match.Groups[2].Value.Trim();
        }

        return result;
    }

    [Fact]
    public void NeedsYouBadgeContrast_MeetsWcagNormalText()
    {
        var oled = LoadThemeTokens();
        AssertContrast(
            "OLED --noe-needs-you-contrast",
            ResolveHex(oled, "--noe-needs-you-contrast"),
            "--noe-needs-you",
            ResolveHex(oled, "--noe-needs-you"),
            NormalTextMinContrast);
    }

    [Fact]
    public void InboxChrome_TextActionsAndFocus_MeetWcagAcrossSurfaces()
    {
        var tokens = LoadThemeTokens();
        var path = Path.Combine(FindRepoRoot(), "src", "Noe.Web", "wwwroot", "css", "inbox.css");
        var css = CommentRegex().Replace(File.ReadAllText(path), string.Empty);
        foreach (var (key, value) in ParseCustomProperties(ExtractRuleBlock(css, ".noe-app")))
        {
            tokens[key] = value;
        }

        var foregrounds = new[] { "--noe-text", "--noe-text-muted", "--noe-text-faint", "--noe-action", "--noe-status-failed" };
        foreach (var surface in SurfaceTokens)
        {
            var background = ResolveHex(tokens, surface);
            foreach (var foreground in foregrounds)
            {
                AssertContrast(foreground, ResolveHex(tokens, foreground), surface, background, NormalTextMinContrast);
            }

            AssertContrast("Focus", ResolveHex(tokens, "--noe-focus-ring"), surface, background, UiAccentAndLargeTextMinContrast);
        }

        var badgeBackground = Regex.Match(css, @"(?:^|})\s*\.noe-inbox-count\s*\{([^}]*)\}").Groups[1].Value;
        var badgeColor = Regex.Match(badgeBackground, @"background:\s*(#[0-9a-f]{6})\b").Groups[1].Value;
        AssertContrast("Inbox count", ResolveHex(tokens, "--noe-needs-you"), "Badge background", badgeColor, NormalTextMinContrast);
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

    [GeneratedRegex(@"/\*.*?\*/", RegexOptions.Singleline)]
    private static partial Regex CommentRegex();

    [GeneratedRegex(@"(--[a-z0-9-]+)\s*:\s*([^;]+);", RegexOptions.IgnoreCase)]
    private static partial Regex CustomPropertyRegex();

    [GeneratedRegex(@"^var\(\s*(--[a-z0-9-]+)\s*\)$", RegexOptions.IgnoreCase)]
    private static partial Regex VarRefRegex();
}
