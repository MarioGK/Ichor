using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

namespace Noe.Web.Tests.Assets;

/// <summary>
/// Audits <c>tokens.css</c>, <c>noe.css</c>, and <c>blazor-app.css</c> for Noe design-taste compliance:
/// zero violet hues (OKLCH 270–330° with chroma &gt; 0.03), blue action tokens (<c>#3d9cff</c> OLED / <c>#0960bd</c> Light),
/// self-hosted Instrument Sans + JetBrains Mono typography, balanced CSS delimiters, and zero Datastar selectors in
/// <c>blazor-app.css</c>.
/// </summary>
public sealed partial class DesignSystemAuditTests
{
    private const double VioletHueMin = 270.0;
    private const double VioletHueMax = 330.0;
    private const double VioletChromaThreshold = 0.03;

    private static readonly string[] AuditedStylesheets =
    [
        "tokens.css",
        "noe.css",
        "blazor-app.css"
    ];

    private static readonly string[] BannedVioletNamedColors =
    [
        "violet",
        "purple",
        "indigo",
        "lavender",
        "magenta",
        "fuchsia",
        "orchid",
        "plum",
        "rebeccapurple",
        "blueviolet",
        "darkviolet",
        "mediumpurple",
        "mediumorchid",
        "darkorchid",
        "darkmagenta",
        "mediumslateblue",
        "slateblue",
        "darkslateblue",
        "thistle"
    ];

    public static TheoryData<string> StylesheetNames()
    {
        var data = new TheoryData<string>();
        foreach (var file in AuditedStylesheets)
        {
            data.Add(file);
        }

        return data;
    }

    [Theory]
    [MemberData(nameof(StylesheetNames))]
    public void AuditedStylesheet_ExistsAndHasBalancedBracesAndDelimiters(string fileName)
    {
        var rawCss = ReadStylesheet(fileName);
        Assert.False(string.IsNullOrWhiteSpace(rawCss), $"{fileName} must not be empty.");

        var braceDepth = 0;
        var parenDepth = 0;
        var bracketDepth = 0;
        var ruleBlocks = 0;
        var line = 1;

        for (var i = 0; i < rawCss.Length; i++)
        {
            var ch = rawCss[i];
            if (ch == '\n')
            {
                line++;
                continue;
            }

            // Skip CSS block comments and fail on unclosed comments.
            if (ch == '/' && i + 1 < rawCss.Length && rawCss[i + 1] == '*')
            {
                var startLine = line;
                var end = rawCss.IndexOf("*/", i + 2, StringComparison.Ordinal);
                Assert.True(end >= 0, $"{fileName}:{startLine} has an unclosed block comment.");
                for (var k = i + 2; k < end; k++)
                {
                    if (rawCss[k] == '\n')
                    {
                        line++;
                    }
                }

                i = end + 1;
                continue;
            }

            // Skip quoted string literals (respecting backslash escapes) and fail on unclosed strings.
            if (ch is '"' or '\'')
            {
                var quote = ch;
                var startLine = line;
                var closed = false;
                for (i++; i < rawCss.Length; i++)
                {
                    if (rawCss[i] == '\\' && i + 1 < rawCss.Length)
                    {
                        if (rawCss[i + 1] == '\n')
                        {
                            line++;
                        }

                        i++;
                        continue;
                    }

                    if (rawCss[i] == '\n')
                    {
                        line++;
                    }

                    if (rawCss[i] == quote)
                    {
                        closed = true;
                        break;
                    }
                }

                Assert.True(closed, $"{fileName}:{startLine} has an unclosed {quote} string literal.");
                continue;
            }

            switch (ch)
            {
                case '{':
                    braceDepth++;
                    ruleBlocks++;
                    break;
                case '}':
                    braceDepth--;
                    Assert.True(braceDepth >= 0, $"{fileName}:{line} has an unmatched closing '}}'.");
                    break;
                case '(':
                    parenDepth++;
                    break;
                case ')':
                    parenDepth--;
                    Assert.True(parenDepth >= 0, $"{fileName}:{line} has an unmatched closing ')'.");
                    break;
                case '[':
                    bracketDepth++;
                    break;
                case ']':
                    bracketDepth--;
                    Assert.True(bracketDepth >= 0, $"{fileName}:{line} has an unmatched closing ']'.");
                    break;
            }
        }

        Assert.True(ruleBlocks > 0, $"{fileName} must contain at least one CSS rule block.");
        Assert.True(braceDepth == 0, $"{fileName} has {braceDepth} unclosed '{{' brace(s).");
        Assert.True(parenDepth == 0, $"{fileName} has {parenDepth} unclosed '(' parenthesis(es).");
        Assert.True(bracketDepth == 0, $"{fileName} has {bracketDepth} unclosed '[' bracket(s).");
    }

    [Theory]
    [MemberData(nameof(StylesheetNames))]
    public void AuditedStylesheet_ContainsZeroBannedVioletColorsInDeclarations(string fileName)
    {
        var rawCss = ReadStylesheet(fileName);
        var parsed = ParseCss(rawCss);
        Assert.NotEmpty(parsed.Declarations);

        var violations = new List<string>();
        foreach (var decl in parsed.Declarations)
        {
            FindVioletViolations(decl.Value, $"{fileName}:{decl.Line} ({decl.Property}: {decl.Value})", violations);
        }

        Assert.True(
            violations.Count == 0,
            $"Banned violet colors (OKLCH {VioletHueMin:0}–{VioletHueMax:0}°, chroma > {VioletChromaThreshold:0.00}) found in {fileName}:{Environment.NewLine}{string.Join(Environment.NewLine, violations)}");
    }

    [Theory]
    [InlineData("tokens.css")]
    [InlineData("blazor-app.css")]
    public void TokensAndBlazorStylesheets_ContainZeroBannedVioletLiteralsAnywhere(string fileName)
    {
        var stripped = StripComments(ReadStylesheet(fileName));
        var violations = new List<string>();
        FindVioletViolations(stripped, fileName, violations);

        Assert.True(
            violations.Count == 0,
            $"Banned violet literals found in {fileName}:{Environment.NewLine}{string.Join(Environment.NewLine, violations)}");
    }

    [Fact]
    public void NoeCss_AnyVioletHexInSelectors_IsStrictlyLegacyAccentMigrationOverride()
    {
        var parsed = ParseCss(ReadStylesheet("noe.css"));

        var selectorBlocksWithViolet = new List<CssBlock>();
        foreach (var block in parsed.Blocks)
        {
            var violetHits = new List<string>();
            FindVioletViolations(block.Selector, $"noe.css:{block.Line}", violetHits);
            if (violetHits.Count > 0)
            {
                selectorBlocksWithViolet.Add(block);
            }
        }

        foreach (var block in selectorBlocksWithViolet)
        {
            Assert.Matches(LegacyAccentOverrideSelectorRegex(), block.Selector);
            Assert.NotEmpty(block.Declarations);
            Assert.Contains(
                block.Declarations,
                d => d.Property.Equals("--noe-accent", StringComparison.OrdinalIgnoreCase)
                     && d.Value.Contains("var(--noe-accent-", StringComparison.OrdinalIgnoreCase));
        }
    }

    [Fact]
    public void VioletOklchClassifier_FlagsVioletRangeAndAllowsDesignPaletteBluesAndNeutrals()
    {
        // Known banned violet / lavender / purple / fuchsia shades (OKLCH hue 270–330°, chroma > 0.03).
        Assert.True(IsBannedVioletHex("#7c5cff"));
        Assert.True(IsBannedVioletHex("#8b5cf6"));
        Assert.True(IsBannedVioletHex("#a855f7"));
        Assert.True(IsBannedVioletHex("#e879f9"));
        Assert.True(IsBannedVioletHex("#9333ea"));
        Assert.True(IsBannedVioletOklch(0.22, 295.0));

        // Allowed Noe action blues, cobalt, pink, and neutral grays.
        Assert.False(IsBannedVioletHex("#3d9cff"));
        Assert.False(IsBannedVioletHex("#0960bd"));
        Assert.False(IsBannedVioletHex("#588bff"));
        Assert.False(IsBannedVioletHex("#2453bc"));
        Assert.False(IsBannedVioletHex("#ff3ea5"));
        Assert.False(IsBannedVioletHex("#b51566"));
        Assert.False(IsBannedVioletHex("#000000"));
        Assert.False(IsBannedVioletHex("#161616"));
        Assert.False(IsBannedVioletHex("#858585"));
        Assert.False(IsBannedVioletHex("#ededed"));
        Assert.False(IsBannedVioletHex("#ffffff"));
        Assert.False(IsBannedVioletOklch(0.02, 295.0)); // Below chroma threshold (neutral)
    }

    [Fact]
    public void TokensCss_DeclaresBlueActionTokensForOledAndLightThemes()
    {
        var (oled, light) = LoadThemeCustomProperties();

        // OLED theme (#3d9cff blue action, #000000 contrast)
        Assert.Equal("#3d9cff", ResolveToken(oled, "--noe-action"));
        Assert.Equal("#3d9cff", ResolveToken(oled, "--noe-accent"));
        Assert.Equal("#3d9cff", ResolveToken(oled, "--noe-accent-blue"));
        Assert.Equal("#3d9cff", ResolveToken(oled, "--noe-status-working"));
        Assert.Equal("#3d9cff", ResolveToken(oled, "--noe-focus-ring"));
        Assert.Equal("#000000", ResolveToken(oled, "--noe-action-contrast"));

        // Light theme (#0960bd blue action, #ffffff contrast)
        Assert.Equal("#0960bd", ResolveToken(light, "--noe-action"));
        Assert.Equal("#0960bd", ResolveToken(light, "--noe-accent"));
        Assert.Equal("#0960bd", ResolveToken(light, "--noe-accent-blue"));
        Assert.Equal("#0960bd", ResolveToken(light, "--noe-status-working"));
        Assert.Equal("#0960bd", ResolveToken(light, "--noe-focus-ring"));
        Assert.Equal("#ffffff", ResolveToken(light, "--noe-action-contrast"));

        // Confirm both action colors are chromatic blues strictly outside the 270–330° violet band.
        foreach (var actionHex in new[] { "#3d9cff", "#0960bd" })
        {
            var (chroma, hue) = HexToOklch(actionHex);
            Assert.True(chroma > 0.10, $"Action color {actionHex} expected chroma > 0.10, got {chroma:F3}.");
            Assert.InRange(hue, 240.0, 265.0);
            Assert.False(IsBannedVioletOklch(chroma, hue));
        }
    }

    [Fact]
    public void NoeAndBlazorCss_ConsumeThemeActionTokensWithoutOverridingBlueActions()
    {
        foreach (var fileName in new[] { "noe.css", "blazor-app.css" })
        {
            var parsed = ParseCss(ReadStylesheet(fileName));

            Assert.Contains(
                parsed.Declarations,
                d => d.Value.Contains("var(--noe-action", StringComparison.Ordinal));

            Assert.DoesNotContain(
                parsed.Declarations,
                d => d.Property.Equals("--noe-action", StringComparison.OrdinalIgnoreCase));
        }
    }

    [Fact]
    public void TokensCss_DeclaresSelfHostedInstrumentSansAndJetBrainsMonoFonts()
    {
        var rawCss = ReadStylesheet("tokens.css");
        var parsed = ParseCss(rawCss);
        var (oled, _) = LoadThemeCustomProperties();

        Assert.True(oled.TryGetValue("--noe-font-sans", out var fontSans), "Missing --noe-font-sans in tokens.css.");
        Assert.True(oled.TryGetValue("--noe-font-mono", out var fontMono), "Missing --noe-font-mono in tokens.css.");
        Assert.StartsWith("\"Instrument Sans\"", fontSans.Trim(), StringComparison.Ordinal);
        Assert.StartsWith("\"JetBrains Mono\"", fontMono.Trim(), StringComparison.Ordinal);

        var fontFaceBlocks = parsed.Blocks
            .Where(b => b.Selector.Equals("@font-face", StringComparison.OrdinalIgnoreCase))
            .ToList();
        Assert.True(fontFaceBlocks.Count >= 4, "Expected @font-face declarations for Instrument Sans and JetBrains Mono.");

        var wwwroot = Path.Combine(FindRepoRoot(), "src", "Noe.Web", "wwwroot");
        var familiesWithNormal = new HashSet<string>(StringComparer.Ordinal);
        var familiesWithItalic = new HashSet<string>(StringComparer.Ordinal);

        foreach (var block in fontFaceBlocks)
        {
            var family = GetDeclaration(block, "font-family")?.Trim().Trim('"', '\'');
            var style = GetDeclaration(block, "font-style")?.Trim();
            var display = GetDeclaration(block, "font-display")?.Trim();
            var src = GetDeclaration(block, "src");

            Assert.False(string.IsNullOrWhiteSpace(family), $"@font-face at line {block.Line} missing font-family.");
            Assert.Equal("swap", display);
            Assert.False(string.IsNullOrWhiteSpace(src), $"@font-face for {family} missing src.");

            if (string.Equals(style, "normal", StringComparison.OrdinalIgnoreCase))
            {
                familiesWithNormal.Add(family!);
            }
            else if (string.Equals(style, "italic", StringComparison.OrdinalIgnoreCase))
            {
                familiesWithItalic.Add(family!);
            }

            var urlMatch = FontUrlRegex().Match(src!);
            Assert.True(urlMatch.Success, $"@font-face for {family} must reference a local .woff2 font URL: {src}");
            var relativePath = urlMatch.Groups[1].Value.TrimStart('/').Replace('/', Path.DirectorySeparatorChar);
            var fullPath = Path.Combine(wwwroot, relativePath);
            Assert.True(File.Exists(fullPath), $"Referenced font asset does not exist: {fullPath}");
        }

        Assert.Contains("Instrument Sans", familiesWithNormal);
        Assert.Contains("Instrument Sans", familiesWithItalic);
        Assert.Contains("JetBrains Mono", familiesWithNormal);
        Assert.Contains("JetBrains Mono", familiesWithItalic);
    }

    [Fact]
    public void NoeAndBlazorCss_UseDeclaredFontTokensWithoutUnauthorizedFontFamilies()
    {
        var noeParsed = ParseCss(ReadStylesheet("noe.css"));
        var blazorParsed = ParseCss(ReadStylesheet("blazor-app.css"));

        Assert.Contains(
            noeParsed.Declarations,
            d => d.Property.Equals("font-family", StringComparison.OrdinalIgnoreCase)
                 && d.Value.Contains("var(--noe-font-sans)", StringComparison.Ordinal));
        Assert.Contains(
            noeParsed.Declarations,
            d => d.Property.Equals("font-family", StringComparison.OrdinalIgnoreCase)
                 && d.Value.Contains("var(--noe-font-mono)", StringComparison.Ordinal));
        Assert.Contains(
            blazorParsed.Declarations,
            d => d.Property.Equals("font-family", StringComparison.OrdinalIgnoreCase)
                 && d.Value.Contains("var(--noe-font-mono)", StringComparison.Ordinal));

        foreach (var (fileName, parsed) in new[] { ("noe.css", noeParsed), ("blazor-app.css", blazorParsed) })
        {
            foreach (var decl in parsed.Declarations.Where(d => d.Property.Equals("font-family", StringComparison.OrdinalIgnoreCase)))
            {
                var normalized = decl.Value.Replace("!important", string.Empty, StringComparison.OrdinalIgnoreCase).Trim();
                Assert.True(
                    normalized is "var(--noe-font-sans)" or "var(--noe-font-mono)" or "inherit",
                    $"{fileName}:{decl.Line} declares unauthorized font-family '{decl.Value}'. Use var(--noe-font-sans), var(--noe-font-mono), or inherit.");
            }
        }
    }

    [Fact]
    public void BlazorAppCss_ContainsZeroDatastarAttributeSelectorsOrReferences()
    {
        var rawCss = ReadStylesheet("blazor-app.css");
        Assert.DoesNotContain("datastar", rawCss, StringComparison.OrdinalIgnoreCase);

        var parsed = ParseCss(rawCss);
        var datastarSelectors = new List<string>();
        foreach (var block in parsed.Blocks)
        {
            foreach (Match match in DatastarAttributeSelectorRegex().Matches(block.Selector))
            {
                datastarSelectors.Add($"blazor-app.css:{block.Line}: {match.Value} in '{block.Selector}'");
            }
        }

        Assert.True(
            datastarSelectors.Count == 0,
            $"Datastar attribute selectors are forbidden in blazor-app.css:{Environment.NewLine}{string.Join(Environment.NewLine, datastarSelectors)}");

        // Double-check the entire comment-stripped stylesheet for any Datastar attribute selector token.
        var stripped = StripComments(rawCss);
        var rawMatches = DatastarAttributeSelectorRegex().Matches(stripped);
        Assert.Empty(rawMatches);
    }

    // ------------------------------------------------------------------ CSS parsing & inspection helpers

    private sealed record CssDeclaration(string Property, string Value, int Line);
    private sealed record CssBlock(string Selector, int Line, IReadOnlyList<CssDeclaration> Declarations);
    private sealed record ParsedCss(IReadOnlyList<CssBlock> Blocks, IReadOnlyList<CssDeclaration> Declarations);

    private static ParsedCss ParseCss(string rawCss)
    {
        var blocks = new List<CssBlock>();
        var allDeclarations = new List<CssDeclaration>();
        var activeBlocks = new Stack<(string Selector, int Line, List<CssDeclaration> Decls)>();

        var segment = new StringBuilder();
        var segmentLine = 1;
        var line = 1;
        var parenDepth = 0;

        for (var i = 0; i < rawCss.Length; i++)
        {
            var ch = rawCss[i];

            if (ch == '/' && i + 1 < rawCss.Length && rawCss[i + 1] == '*')
            {
                var end = rawCss.IndexOf("*/", i + 2, StringComparison.Ordinal);
                if (end < 0)
                {
                    break;
                }

                for (var k = i + 2; k < end; k++)
                {
                    if (rawCss[k] == '\n')
                    {
                        line++;
                    }
                }

                i = end + 1;
                continue;
            }

            if (ch is '"' or '\'')
            {
                if (segment.Length == 0)
                {
                    segmentLine = line;
                }

                var quote = ch;
                segment.Append(ch);
                for (i++; i < rawCss.Length; i++)
                {
                    var sc = rawCss[i];
                    segment.Append(sc);
                    if (sc == '\n')
                    {
                        line++;
                    }

                    if (sc == '\\' && i + 1 < rawCss.Length)
                    {
                        i++;
                        segment.Append(rawCss[i]);
                        if (rawCss[i] == '\n')
                        {
                            line++;
                        }

                        continue;
                    }

                    if (sc == quote)
                    {
                        break;
                    }
                }

                continue;
            }

            if (ch == '\n')
            {
                line++;
                if (segment.Length > 0)
                {
                    segment.Append(' ');
                }

                continue;
            }

            if (ch == '(')
            {
                parenDepth++;
                if (segment.Length == 0)
                {
                    segmentLine = line;
                }

                segment.Append(ch);
                continue;
            }

            if (ch == ')')
            {
                parenDepth = Math.Max(0, parenDepth - 1);
                segment.Append(ch);
                continue;
            }

            if (parenDepth == 0 && ch == '{')
            {
                var selector = NormalizeWhitespace(segment.ToString());
                activeBlocks.Push((selector, segmentLine, new List<CssDeclaration>()));
                segment.Clear();
                continue;
            }

            if (parenDepth == 0 && ch == ';')
            {
                TryRecordDeclaration(segment.ToString(), segmentLine, activeBlocks, allDeclarations);
                segment.Clear();
                continue;
            }

            if (parenDepth == 0 && ch == '}')
            {
                TryRecordDeclaration(segment.ToString(), segmentLine, activeBlocks, allDeclarations);
                segment.Clear();

                if (activeBlocks.Count > 0)
                {
                    var finished = activeBlocks.Pop();
                    blocks.Add(new CssBlock(finished.Selector, finished.Line, finished.Decls));
                }

                continue;
            }

            if (segment.Length == 0 && char.IsWhiteSpace(ch))
            {
                continue;
            }

            if (segment.Length == 0)
            {
                segmentLine = line;
            }

            segment.Append(ch);
        }

        return new ParsedCss(blocks, allDeclarations);
    }

    private static void TryRecordDeclaration(
        string rawSegment,
        int line,
        Stack<(string Selector, int Line, List<CssDeclaration> Decls)> activeBlocks,
        List<CssDeclaration> allDeclarations)
    {
        if (activeBlocks.Count == 0)
        {
            return;
        }

        var trimmed = rawSegment.Trim();
        if (trimmed.Length == 0 || trimmed.StartsWith('@'))
        {
            return;
        }

        var colon = trimmed.IndexOf(':');
        if (colon <= 0)
        {
            return;
        }

        var prop = trimmed[..colon].Trim();
        var value = NormalizeWhitespace(trimmed[(colon + 1)..]);
        if (prop.Length == 0 || value.Length == 0)
        {
            return;
        }

        var decl = new CssDeclaration(prop, value, line);
        activeBlocks.Peek().Decls.Add(decl);
        allDeclarations.Add(decl);
    }

    private static string? GetDeclaration(CssBlock block, string propertyName) =>
        block.Declarations.FirstOrDefault(d => d.Property.Equals(propertyName, StringComparison.OrdinalIgnoreCase))?.Value;

    private static string NormalizeWhitespace(string text) =>
        WhitespaceRegex().Replace(text.Trim(), " ");

    private static string StripComments(string css) =>
        CommentRegex().Replace(css, string.Empty);

    private static (Dictionary<string, string> Oled, Dictionary<string, string> Light) LoadThemeCustomProperties()
    {
        var parsed = ParseCss(ReadStylesheet("tokens.css"));

        var oledBlock = parsed.Blocks.FirstOrDefault(b =>
            b.Selector.Contains("[data-theme=\"oled\"]", StringComparison.Ordinal));
        var lightBlock = parsed.Blocks.FirstOrDefault(b =>
            b.Selector.Equals("[data-theme=\"light\"]", StringComparison.Ordinal));

        Assert.NotNull(oledBlock);
        Assert.NotNull(lightBlock);

        var oled = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var decl in oledBlock.Declarations)
        {
            if (decl.Property.StartsWith("--", StringComparison.Ordinal))
            {
                oled[decl.Property] = decl.Value;
            }
        }

        var light = new Dictionary<string, string>(oled, StringComparer.Ordinal);
        foreach (var decl in lightBlock.Declarations)
        {
            if (decl.Property.StartsWith("--", StringComparison.Ordinal))
            {
                light[decl.Property] = decl.Value;
            }
        }

        return (oled, light);
    }

    private static string ResolveToken(IReadOnlyDictionary<string, string> tokens, string tokenName)
    {
        var current = tokenName;
        for (var depth = 0; depth < 8; depth++)
        {
            Assert.True(tokens.TryGetValue(current, out var rawValue), $"Token {current} is missing from tokens.css.");
            var value = rawValue.Trim();
            var varMatch = VarRefRegex().Match(value);
            if (!varMatch.Success)
            {
                return value.ToLowerInvariant();
            }

            current = varMatch.Groups[1].Value;
        }

        throw new InvalidOperationException($"Cyclic var() reference detected while resolving {tokenName}.");
    }

    // ------------------------------------------------------------------ OKLCH & color auditing helpers

    private static void FindVioletViolations(string text, string location, List<string> violations)
    {
        foreach (Match match in HexColorRegex().Matches(text))
        {
            var hex = match.Value;
            if (hex.Length - 1 is not (3 or 4 or 6 or 8))
            {
                continue;
            }

            var (chroma, hue) = HexToOklch(hex);
            if (IsBannedVioletOklch(chroma, hue))
            {
                violations.Add($"{location} -> hex {hex} (OKLCH C={chroma:F3}, H={hue:F1}°)");
            }
        }

        foreach (Match match in RgbFunctionRegex().Matches(text))
        {
            if (TryParseRgbFunction(match.Groups[1].Value, out var r, out var g, out var b))
            {
                var (chroma, hue) = SrgbToOklch(r, g, b);
                if (IsBannedVioletOklch(chroma, hue))
                {
                    violations.Add($"{location} -> {match.Value} (OKLCH C={chroma:F3}, H={hue:F1}°)");
                }
            }
        }

        foreach (Match match in HslFunctionRegex().Matches(text))
        {
            if (TryParseHslFunction(match.Groups[1].Value, out var r, out var g, out var b))
            {
                var (chroma, hue) = SrgbToOklch(r, g, b);
                if (IsBannedVioletOklch(chroma, hue))
                {
                    violations.Add($"{location} -> {match.Value} (OKLCH C={chroma:F3}, H={hue:F1}°)");
                }
            }
        }

        foreach (Match match in OklchFunctionRegex().Matches(text))
        {
            if (TryParseOklchFunction(match.Groups[1].Value, out var chroma, out var hue)
                && IsBannedVioletOklch(chroma, hue))
            {
                violations.Add($"{location} -> {match.Value} (OKLCH C={chroma:F3}, H={hue:F1}°)");
            }
        }

        foreach (Match match in OklabFunctionRegex().Matches(text))
        {
            if (TryParseOklabFunction(match.Groups[1].Value, out var chroma, out var hue)
                && IsBannedVioletOklch(chroma, hue))
            {
                violations.Add($"{location} -> {match.Value} (OKLCH C={chroma:F3}, H={hue:F1}°)");
            }
        }

        foreach (var named in BannedVioletNamedColors)
        {
            if (Regex.IsMatch(text, $@"(?<![a-z0-9_-]){named}(?![a-z0-9_-])", RegexOptions.IgnoreCase))
            {
                violations.Add($"{location} -> named violet color '{named}'");
            }
        }
    }

    private static bool IsBannedVioletHex(string hex)
    {
        var (chroma, hue) = HexToOklch(hex);
        return IsBannedVioletOklch(chroma, hue);
    }

    private static bool IsBannedVioletOklch(double chroma, double hue) =>
        chroma > VioletChromaThreshold && hue is >= VioletHueMin and <= VioletHueMax;

    private static (double Chroma, double Hue) HexToOklch(string hex)
    {
        var span = hex.AsSpan().TrimStart('#');
        int r, g, b;
        if (span.Length is 3 or 4)
        {
            r = ParseHexNibble(span[0]) * 17;
            g = ParseHexNibble(span[1]) * 17;
            b = ParseHexNibble(span[2]) * 17;
        }
        else if (span.Length is 6 or 8)
        {
            r = int.Parse(span[..2], NumberStyles.HexNumber, CultureInfo.InvariantCulture);
            g = int.Parse(span[2..4], NumberStyles.HexNumber, CultureInfo.InvariantCulture);
            b = int.Parse(span[4..6], NumberStyles.HexNumber, CultureInfo.InvariantCulture);
        }
        else
        {
            throw new FormatException($"Unsupported hex color '{hex}'.");
        }

        return SrgbToOklch(r / 255.0, g / 255.0, b / 255.0);
    }

    private static int ParseHexNibble(char ch) => ch switch
    {
        >= '0' and <= '9' => ch - '0',
        >= 'a' and <= 'f' => ch - 'a' + 10,
        >= 'A' and <= 'F' => ch - 'A' + 10,
        _ => throw new FormatException($"Invalid hex digit '{ch}'.")
    };

    private static (double Chroma, double Hue) SrgbToOklch(double r, double g, double b)
    {
        static double Linearize(double c)
        {
            var clamped = Math.Clamp(c, 0.0, 1.0);
            return clamped <= 0.04045
                ? clamped / 12.92
                : Math.Pow((clamped + 0.055) / 1.055, 2.4);
        }

        var lr = Linearize(r);
        var lg = Linearize(g);
        var lb = Linearize(b);

        var l = Math.Cbrt((0.4122214708 * lr) + (0.5363325363 * lg) + (0.0514459929 * lb));
        var m = Math.Cbrt((0.2119034982 * lr) + (0.6806995451 * lg) + (0.1073969566 * lb));
        var s = Math.Cbrt((0.0883024619 * lr) + (0.2817188376 * lg) + (0.6299787005 * lb));

        var labA = (1.9779984951 * l) - (2.4285922050 * m) + (0.4505937099 * s);
        var labB = (0.0259040371 * l) + (0.7827717662 * m) - (0.8086757660 * s);

        var chroma = Math.Sqrt((labA * labA) + (labB * labB));
        var hue = Math.Atan2(labB, labA) * (180.0 / Math.PI);
        if (hue < 0.0)
        {
            hue += 360.0;
        }

        return (chroma, hue);
    }

    private static bool TryParseRgbFunction(string args, out double r, out double g, out double b)
    {
        r = g = b = 0.0;
        var tokens = SplitColorChannels(args);
        if (tokens.Length < 3)
        {
            return false;
        }

        return TryParseRgbChannel(tokens[0], out r)
               && TryParseRgbChannel(tokens[1], out g)
               && TryParseRgbChannel(tokens[2], out b);
    }

    private static bool TryParseRgbChannel(string token, out double normalized)
    {
        normalized = 0.0;
        if (token.EndsWith('%'))
        {
            if (!double.TryParse(token[..^1], NumberStyles.Float, CultureInfo.InvariantCulture, out var pct))
            {
                return false;
            }

            normalized = pct / 100.0;
            return true;
        }

        if (!double.TryParse(token, NumberStyles.Float, CultureInfo.InvariantCulture, out var val))
        {
            return false;
        }

        normalized = val / 255.0;
        return true;
    }

    private static bool TryParseHslFunction(string args, out double r, out double g, out double b)
    {
        r = g = b = 0.0;
        var tokens = SplitColorChannels(args);
        if (tokens.Length < 3
            || !TryParseAngleDegrees(tokens[0], out var h)
            || !tokens[1].EndsWith('%')
            || !tokens[2].EndsWith('%')
            || !double.TryParse(tokens[1][..^1], NumberStyles.Float, CultureInfo.InvariantCulture, out var sPct)
            || !double.TryParse(tokens[2][..^1], NumberStyles.Float, CultureInfo.InvariantCulture, out var lPct))
        {
            return false;
        }

        var s = Math.Clamp(sPct / 100.0, 0.0, 1.0);
        var l = Math.Clamp(lPct / 100.0, 0.0, 1.0);
        var c = (1.0 - Math.Abs((2.0 * l) - 1.0)) * s;
        var x = c * (1.0 - Math.Abs(((h / 60.0) % 2.0) - 1.0));
        var m = l - (c / 2.0);

        var (rp, gp, bp) = h switch
        {
            < 60.0 => (c, x, 0.0),
            < 120.0 => (x, c, 0.0),
            < 180.0 => (0.0, c, x),
            < 240.0 => (0.0, x, c),
            < 300.0 => (x, 0.0, c),
            _ => (c, 0.0, x)
        };

        r = rp + m;
        g = gp + m;
        b = bp + m;
        return true;
    }

    private static bool TryParseOklchFunction(string args, out double chroma, out double hue)
    {
        chroma = hue = 0.0;
        var tokens = SplitColorChannels(args);
        if (tokens.Length < 3)
        {
            return false;
        }

        if (tokens[1].Equals("none", StringComparison.OrdinalIgnoreCase)
            || tokens[2].Equals("none", StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        if (tokens[1].EndsWith('%'))
        {
            if (!double.TryParse(tokens[1][..^1], NumberStyles.Float, CultureInfo.InvariantCulture, out var pct))
            {
                return false;
            }

            chroma = (pct / 100.0) * 0.4;
        }
        else if (!double.TryParse(tokens[1], NumberStyles.Float, CultureInfo.InvariantCulture, out chroma))
        {
            return false;
        }

        return TryParseAngleDegrees(tokens[2], out hue);
    }

    private static bool TryParseOklabFunction(string args, out double chroma, out double hue)
    {
        chroma = hue = 0.0;
        var tokens = SplitColorChannels(args);
        if (tokens.Length < 3
            || !TryParseOklabAxis(tokens[1], out var a)
            || !TryParseOklabAxis(tokens[2], out var b))
        {
            return false;
        }

        chroma = Math.Sqrt((a * a) + (b * b));
        hue = Math.Atan2(b, a) * (180.0 / Math.PI);
        if (hue < 0.0)
        {
            hue += 360.0;
        }

        return true;
    }

    private static bool TryParseOklabAxis(string token, out double axis)
    {
        axis = 0.0;
        if (token.EndsWith('%'))
        {
            if (!double.TryParse(token[..^1], NumberStyles.Float, CultureInfo.InvariantCulture, out var pct))
            {
                return false;
            }

            axis = (pct / 100.0) * 0.4;
            return true;
        }

        return double.TryParse(token, NumberStyles.Float, CultureInfo.InvariantCulture, out axis);
    }

    private static bool TryParseAngleDegrees(string token, out double degrees)
    {
        degrees = 0.0;
        double value;
        double scale;

        if (token.EndsWith("deg", StringComparison.OrdinalIgnoreCase))
        {
            scale = 1.0;
            if (!double.TryParse(token[..^3], NumberStyles.Float, CultureInfo.InvariantCulture, out value))
            {
                return false;
            }
        }
        else if (token.EndsWith("rad", StringComparison.OrdinalIgnoreCase))
        {
            scale = 180.0 / Math.PI;
            if (!double.TryParse(token[..^3], NumberStyles.Float, CultureInfo.InvariantCulture, out value))
            {
                return false;
            }
        }
        else if (token.EndsWith("grad", StringComparison.OrdinalIgnoreCase))
        {
            scale = 0.9;
            if (!double.TryParse(token[..^4], NumberStyles.Float, CultureInfo.InvariantCulture, out value))
            {
                return false;
            }
        }
        else if (token.EndsWith("turn", StringComparison.OrdinalIgnoreCase))
        {
            scale = 360.0;
            if (!double.TryParse(token[..^4], NumberStyles.Float, CultureInfo.InvariantCulture, out value))
            {
                return false;
            }
        }
        else
        {
            scale = 1.0;
            if (!double.TryParse(token, NumberStyles.Float, CultureInfo.InvariantCulture, out value))
            {
                return false;
            }
        }

        degrees = ((value * scale) % 360.0 + 360.0) % 360.0;
        return true;
    }

    private static string[] SplitColorChannels(string args)
    {
        var slash = args.IndexOf('/');
        var rgbPart = slash >= 0 ? args[..slash] : args;
        return rgbPart.Split([' ', ',', '\t', '\r', '\n'], StringSplitOptions.RemoveEmptyEntries);
    }

    // ------------------------------------------------------------------ filesystem helpers

    private static string ReadStylesheet(string fileName)
    {
        var path = Path.Combine(FindRepoRoot(), "src", "Noe.Web", "wwwroot", "css", fileName);
        Assert.True(File.Exists(path), $"Missing stylesheet: {path}");
        return File.ReadAllText(path);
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

    // ------------------------------------------------------------------ generated regexes

    [GeneratedRegex(@"/\*.*?\*/", RegexOptions.Singleline)]
    private static partial Regex CommentRegex();

    [GeneratedRegex(@"\s+")]
    private static partial Regex WhitespaceRegex();

    [GeneratedRegex(@"^var\(\s*(--[a-z0-9-]+)\s*\)$", RegexOptions.IgnoreCase)]
    private static partial Regex VarRefRegex();

    [GeneratedRegex(@"#[0-9a-fA-F]{3,8}\b")]
    private static partial Regex HexColorRegex();

    [GeneratedRegex(@"\brgba?\(\s*([^()]+)\)", RegexOptions.IgnoreCase)]
    private static partial Regex RgbFunctionRegex();

    [GeneratedRegex(@"\bhsla?\(\s*([^()]+)\)", RegexOptions.IgnoreCase)]
    private static partial Regex HslFunctionRegex();

    [GeneratedRegex(@"\boklch\(\s*([^()]+)\)", RegexOptions.IgnoreCase)]
    private static partial Regex OklchFunctionRegex();

    [GeneratedRegex(@"\boklab\(\s*([^()]+)\)", RegexOptions.IgnoreCase)]
    private static partial Regex OklabFunctionRegex();

    [GeneratedRegex(@"^\[style\*=""--noe-accent:#[0-9a-fA-F]{6}""\s*i?\]$", RegexOptions.IgnoreCase)]
    private static partial Regex LegacyAccentOverrideSelectorRegex();

    [GeneratedRegex(@"url\(\s*[""']?([^""')]+?\.woff2)[""']?\s*\)", RegexOptions.IgnoreCase)]
    private static partial Regex FontUrlRegex();

    [GeneratedRegex(
        @"\[\s*data-(?:on|signals|bind|show|text|attr|class|computed|effect|indicator|ref|init|preserve-attr|ignore(?:-morph)?|persist|query-string|replace-url|scroll-into-view|view-transition|custom-validity|json-signals|intersects|star|style)(?:\\?:|[-_]|__|\s*[=~|^$*]|\s*\])",
        RegexOptions.IgnoreCase)]
    private static partial Regex DatastarAttributeSelectorRegex();
}
