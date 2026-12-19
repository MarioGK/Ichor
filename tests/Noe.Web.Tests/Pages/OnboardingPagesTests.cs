using System.Text.RegularExpressions;
using System.Xml.Linq;
using Noe.Primitives;
using Noe.Web.Pages.Onboarding;
using Noe.Web.Projections;
using Noe.Web.Tests.Components;

namespace Noe.Web.Tests.Pages;

public sealed partial class OnboardingPagesTests
{
    [Fact]
    public async Task OnboardingWizardView_Step1_RendersAuthorityModeNodeNameAndOledDefault()
    {
        var html = await RazorTestHarness.RenderAsync<OnboardingWizardView>(new Dictionary<string, object?>
        {
            ["Step"] = 1,
            ["NodeName"] = "homelab",
            ["AuthorityMode"] = AuthorityMode.AnchorAuthoritative,
            ["Theme"] = "oled"
        });
        var decoded = RazorTestHarness.Decode(html);

        AssertCleanStaticSsr(html, decoded);
        AssertNoForbiddenSecretPrefixes(decoded);
        AssertNoStaleDiskPrice(decoded);

        Assert.Contains("data-view=\"onboarding\"", html, StringComparison.Ordinal);
        Assert.Contains("data-step=\"1\"", html, StringComparison.Ordinal);
        Assert.Contains("Step 1 of 6", decoded, StringComparison.Ordinal);
        Assert.Contains("Mode A (Anchor-Authoritative)", decoded, StringComparison.Ordinal);
        Assert.Contains("2-node safe", decoded, StringComparison.Ordinal);
        Assert.Contains("Mode B (3-Voter Quorum Raft)", decoded, StringComparison.Ordinal);
        Assert.Contains("value=\"homelab\"", html, StringComparison.Ordinal);
        Assert.Contains("OLED #000000", decoded, StringComparison.Ordinal);
        Assert.Contains("Light", decoded, StringComparison.Ordinal);
        Assert.Contains("aria-current=\"step\"", html, StringComparison.Ordinal);
        Assert.Contains("@get('/frag/onboarding?step=2')", decoded, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/onboarding/step-1')", decoded, StringComparison.Ordinal);
        Assert.Contains("Skip", decoded, StringComparison.Ordinal);
        Assert.Contains("Continue", decoded, StringComparison.Ordinal);
    }

    [Fact]
    public async Task OnboardingWizardView_Step2_RendersNetBirdModesHostnamesAndDoctorPreview()
    {
        var html = await RazorTestHarness.RenderAsync<OnboardingWizardView>(new Dictionary<string, object?>
        {
            ["Step"] = 2,
            ["NetBirdMode"] = "self-hosted",
            ["NetBirdManagementUrl"] = "https://nb.mesh.internal",
            ["PrivateUiHost"] = "noe.mesh.internal",
            ["PublicWebhookHost"] = "hooks.example.com"
        });
        var decoded = RazorTestHarness.Decode(html);

        AssertCleanStaticSsr(html, decoded);
        AssertNoForbiddenSecretPrefixes(decoded);
        AssertNoStaleDiskPrice(decoded);

        Assert.Contains("NetBird Mesh", decoded, StringComparison.Ordinal);
        Assert.Contains("Cloud + BYOP", decoded, StringComparison.Ordinal);
        Assert.Contains("Self-Hosted Embedded Proxy", decoded, StringComparison.Ordinal);
        Assert.Contains("Direct Private HTTPS", decoded, StringComparison.Ordinal);
        Assert.Contains("https://nb.mesh.internal", decoded, StringComparison.Ordinal);
        Assert.Contains("noe.mesh.internal", decoded, StringComparison.Ordinal);
        Assert.Contains("hooks.example.com", decoded, StringComparison.Ordinal);
        Assert.Contains("private_listen", decoded, StringComparison.Ordinal);
        Assert.Contains("public_listen", decoded, StringComparison.Ordinal);
        Assert.Contains("Validate deployment", decoded, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/onboarding/netbird/validate')", decoded, StringComparison.Ordinal);
        Assert.Contains("Private check pending", decoded, StringComparison.Ordinal);
        Assert.Contains("noe doctor --check netbird", decoded, StringComparison.Ordinal);
        Assert.Contains("@get('/frag/onboarding?step=1')", decoded, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/onboarding/step-2')", decoded, StringComparison.Ordinal);

        // Collision state
        var collisionHtml = await RazorTestHarness.RenderAsync<OnboardingWizardView>(new Dictionary<string, object?>
        {
            ["Step"] = 2,
            ["PrivateUiHost"] = "same.example.com",
            ["PublicWebhookHost"] = "same.example.com",
            ["NetBirdValidationPassed"] = false
        });
        Assert.Contains("must differ", RazorTestHarness.Decode(collisionHtml), StringComparison.Ordinal);
    }

    [Fact]
    public async Task OnboardingWizardView_Step3_RendersPasswordInputsPoolPricingAndBudgetCap()
    {
        var html = await RazorTestHarness.RenderAsync<OnboardingWizardView>(new Dictionary<string, object?>
        {
            ["Step"] = 3,
            ["Agent37KeyConfigured"] = true,
            ["MonthlyBudgetUsd"] = 60m,
            ["Agent37TestMessage"] = "Connected to Agent 37 management API (US region)."
        });
        var decoded = RazorTestHarness.Decode(html);

        AssertCleanStaticSsr(html, decoded);
        AssertNoForbiddenSecretPrefixes(decoded);
        AssertNoStaleDiskPrice(decoded);
        AssertSecretInputsArePasswordAndEmpty(html);

        Assert.Contains("Agent 37 &amp; Vault", html, StringComparison.Ordinal);
        Assert.Contains("type=\"password\"", html, StringComparison.Ordinal);
        Assert.Contains("name=\"agent37ApiKey\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("vaultPassphrase", html, StringComparison.Ordinal);
        Assert.Contains("NOE_VAULT_KEY_FILE", html, StringComparison.Ordinal);
        Assert.Contains("Stored in vault", decoded, StringComparison.Ordinal);
        Assert.Contains("4×16", decoded, StringComparison.Ordinal);
        Assert.Contains("40 GB", decoded, StringComparison.Ordinal);
        Assert.Contains("$0.08/GB-mo", decoded, StringComparison.Ordinal);
        Assert.Contains("auto_wake=false", decoded, StringComparison.Ordinal);
        Assert.Contains("auto_delete=null", decoded, StringComparison.Ordinal);
        Assert.Contains("value=\"60\"", html, StringComparison.Ordinal);
        Assert.Contains("80% soft cap", decoded, StringComparison.Ordinal);
        Assert.Contains("$48.00", decoded, StringComparison.Ordinal);
        Assert.Contains("Test connection", decoded, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/onboarding/agent37/test')", decoded, StringComparison.Ordinal);
        Assert.Contains("Connected to Agent 37 management API", decoded, StringComparison.Ordinal);
    }

    [Fact]
    public async Task OnboardingWizardView_Step4_RendersGitHubAppSecretsMaskedAndNoBypassBadge()
    {
        var html = await RazorTestHarness.RenderAsync<OnboardingWizardView>(new Dictionary<string, object?>
        {
            ["Step"] = 4,
            ["GitHubAppId"] = "424242",
            ["GitHubInstallationId"] = "990011",
            ["GitHubSecretsConfigured"] = true,
            ["GitHubProtectionVerified"] = true,
            ["MergeQueueDetected"] = true
        });
        var decoded = RazorTestHarness.Decode(html);

        AssertCleanStaticSsr(html, decoded);
        AssertNoForbiddenSecretPrefixes(decoded);
        AssertNoStaleDiskPrice(decoded);
        AssertSecretInputsArePasswordAndEmpty(html);

        Assert.Contains("GitHub App", decoded, StringComparison.Ordinal);
        Assert.Contains("424242", decoded, StringComparison.Ordinal);
        Assert.Contains("990011", decoded, StringComparison.Ordinal);
        Assert.Contains("name=\"githubWebhookSecret\"", html, StringComparison.Ordinal);
        Assert.Contains("name=\"githubPrivateKey\"", html, StringComparison.Ordinal);
        Assert.Contains("type=\"file\"", html, StringComparison.Ordinal);
        Assert.Contains("Strict up-to-date branch protection", decoded, StringComparison.Ordinal);
        Assert.Contains("Merge Queue enabled", decoded, StringComparison.Ordinal);
        Assert.Contains("App NOT in bypass", decoded, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/onboarding/github/verify')", decoded, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/onboarding/github/manifest')", decoded, StringComparison.Ordinal);
    }

    [Fact]
    public async Task OnboardingWizardView_Step5_RendersTenSwatchesPolicyTomlAndFlashProfiles()
    {
        var html = await RazorTestHarness.RenderAsync<OnboardingWizardView>(new Dictionary<string, object?>
        {
            ["Step"] = 5,
            ["SelectedRepository"] = "MarioGK/Noe",
            ["SelectedAccentHex"] = "#22d3ee",
            ["SelectedFlashProfile"] = "flash-code"
        });
        var decoded = RazorTestHarness.Decode(html);

        AssertCleanStaticSsr(html, decoded);
        AssertNoForbiddenSecretPrefixes(decoded);
        AssertNoStaleDiskPrice(decoded);

        Assert.Contains("First Project &amp; Policy", html, StringComparison.Ordinal);
        Assert.Contains("MarioGK/Noe", decoded, StringComparison.Ordinal);
        Assert.Contains("flash-default", decoded, StringComparison.Ordinal);
        Assert.Contains("flash-code", decoded, StringComparison.Ordinal);

        // Verify all 10 OLED swatches from tokens.css
        Assert.Equal(10, OnboardingCatalog.AccentSwatches.Count);
        foreach (var swatch in OnboardingCatalog.AccentSwatches)
        {
            Assert.Contains($"data-accent-swatch=\"{swatch.Key}\"", html, StringComparison.Ordinal);
            Assert.Contains(swatch.Hex, decoded, StringComparison.OrdinalIgnoreCase);
        }

        // Policy preview
        Assert.Contains(".noe/policy.toml", decoded, StringComparison.Ordinal);
        Assert.Contains("schema = 2", decoded, StringComparison.Ordinal);
        Assert.Contains("required_checks", decoded, StringComparison.Ordinal);
        Assert.Contains(".github/workflows/**", decoded, StringComparison.Ordinal);
        Assert.Contains("default_flash_profile = \"flash-code\"", decoded, StringComparison.Ordinal);
    }

    [Fact]
    public async Task OnboardingWizardView_Step6_RendersReadinessChecklistDoctorAndLaunchLink()
    {
        var reader = new SeededNoeProjectionReader();
        var shell = await reader.GetShellAsync(SeededIds.Workspace);
        var project = shell.Sidebar.Projects[0];

        var html = await RazorTestHarness.RenderAsync<OnboardingWizardView>(new Dictionary<string, object?>
        {
            ["Step"] = 6,
            ["SelectedProjectSlug"] = project.Slug,
            ["SelectedAccentHex"] = project.AccentColor,
            ["NodeName"] = "homelab"
        });
        var decoded = RazorTestHarness.Decode(html);

        AssertCleanStaticSsr(html, decoded);
        AssertNoForbiddenSecretPrefixes(decoded);
        AssertNoStaleDiskPrice(decoded);

        Assert.Contains("Setup status", html, StringComparison.Ordinal);
        Assert.Contains("data-readiness-item=\"netbird\"", html, StringComparison.Ordinal);
        Assert.Contains("data-readiness-item=\"vault\"", html, StringComparison.Ordinal);
        Assert.Contains("data-readiness-item=\"agent37\"", html, StringComparison.Ordinal);
        Assert.Contains("data-readiness-item=\"github-app\"", html, StringComparison.Ordinal);
        Assert.Contains("data-readiness-item=\"sqlite-wal\"", html, StringComparison.Ordinal);
        Assert.Contains("data-readiness-item=\"golden-image\"", html, StringComparison.Ordinal);
        Assert.Contains("SQLite", decoded, StringComparison.Ordinal);
        Assert.Contains("Golden Image", decoded, StringComparison.Ordinal);
        Assert.Equal(6, Regex.Matches(decoded, ">Not configured<").Count);
        Assert.DoesNotContain(">Ready<", decoded, StringComparison.Ordinal);
        Assert.Contains("noe doctor --all --project noe", decoded, StringComparison.Ordinal);
        Assert.Contains("Launch Project Bot", decoded, StringComparison.Ordinal);
        Assert.Contains($"href=\"/p/{project.Slug}\"", html, StringComparison.Ordinal);
        Assert.Contains($"@get('/frag/p/{project.Slug}')", decoded, StringComparison.Ordinal);
    }

    [Fact]
    public async Task OnboardingSummary_OnlyMarksSuccessfulChecksReady()
    {
        INoeRichProjectionReader reader = new SeededNoeProjectionReader();
        var html = await RazorTestHarness.RenderAsync<OnboardingWizardView>(new Dictionary<string, object?>
        {
            ["Step"] = 6,
            ["Readiness"] = reader.GetOnboardingReadiness() with { Vault = false }
        });
        Assert.Equal(5, Regex.Matches(html, ">Ready<").Count);
        Assert.Single(Regex.Matches(html, ">Not configured<"));
        Assert.DoesNotContain("/p/noe", html, StringComparison.Ordinal);
        Assert.Contains("Open workspace", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task CommandPaletteOverlay_RendersSeededGroupsHintsAndEmptyState()
    {
        var reader = new SeededNoeProjectionReader();
        var allItems = await reader.SearchCommandPaletteAsync(SeededIds.Workspace, string.Empty, limit: 50);

        var html = await RazorTestHarness.RenderAsync<CommandPaletteOverlay>(new Dictionary<string, object?>
        {
            ["Items"] = allItems,
            ["Open"] = true
        });
        var decoded = RazorTestHarness.Decode(html);

        AssertCleanStaticSsr(html, decoded);
        AssertNoForbiddenSecretPrefixes(decoded);

        Assert.Contains("<dialog id=\"noe-palette\"", html, StringComparison.Ordinal);
        Assert.Contains("data-preserve-attr=\"open\"", html, StringComparison.Ordinal);
        Assert.Contains("@get('/frag/palette?q='", decoded, StringComparison.Ordinal);
        Assert.Contains("Projects", decoded, StringComparison.Ordinal);
        Assert.Contains("Quick Actions", decoded, StringComparison.Ordinal);
        Assert.Contains("Views", decoded, StringComparison.Ordinal);
        Assert.Contains("Threads", decoded, StringComparison.Ordinal);
        Assert.Contains("noe-kbd", html, StringComparison.Ordinal);
        Assert.Contains("Open Project: Noe", decoded, StringComparison.Ordinal);
        Assert.Contains("Toggle OLED / Light theme", decoded, StringComparison.Ordinal);

        // Filtered order check: Projects appears before Quick Actions before Views before Threads
        var projectsIdx = decoded.IndexOf("aria-label=\"Projects\"", StringComparison.Ordinal);
        var actionsIdx = decoded.IndexOf("aria-label=\"Quick Actions\"", StringComparison.Ordinal);
        var viewsIdx = decoded.IndexOf("aria-label=\"Views\"", StringComparison.Ordinal);
        var threadsIdx = decoded.IndexOf("aria-label=\"Threads\"", StringComparison.Ordinal);
        Assert.True(projectsIdx >= 0 && projectsIdx < actionsIdx && actionsIdx < viewsIdx && viewsIdx < threadsIdx);

        // Filtered empty state
        var emptyMatches = await reader.SearchCommandPaletteAsync(SeededIds.Workspace, "zzznomatch999", limit: 20);
        Assert.Empty(emptyMatches);

        var emptyHtml = await RazorTestHarness.RenderAsync<CommandPaletteOverlay>(new Dictionary<string, object?>
        {
            ["Items"] = emptyMatches,
            ["Query"] = "zzznomatch999",
            ["Open"] = true
        });
        Assert.Contains("No matching commands, projects, or threads.", RazorTestHarness.Decode(emptyHtml), StringComparison.Ordinal);

        // Local filtering when caller supplies full items with unmatched query
        var localEmptyHtml = await RazorTestHarness.RenderAsync<CommandPaletteOverlay>(new Dictionary<string, object?>
        {
            ["Items"] = allItems,
            ["Query"] = "nonexistent-palette-query",
            ["Open"] = true
        });
        Assert.Contains("No matching commands, projects, or threads.", RazorTestHarness.Decode(localEmptyHtml), StringComparison.Ordinal);
    }

    [Fact]
    public async Task KeyboardMapModal_RendersAllShortcutsMatchingNoeKbdJs()
    {
        var html = await RazorTestHarness.RenderAsync<KeyboardMapModal>(new Dictionary<string, object?>
        {
            ["Open"] = true
        });
        var decoded = RazorTestHarness.Decode(html);

        AssertCleanStaticSsr(html, decoded);
        AssertNoForbiddenSecretPrefixes(decoded);

        Assert.Contains("<dialog id=\"noe-kbd-modal\"", html, StringComparison.Ordinal);
        Assert.Contains("data-preserve-attr=\"open\"", html, StringComparison.Ordinal);
        Assert.Contains("Command Palette &amp; Help", html, StringComparison.Ordinal);
        Assert.Contains("Navigation", decoded, StringComparison.Ordinal);
        Assert.Contains("Chat &amp; Composer", html, StringComparison.Ordinal);
        Assert.Contains("Triage", decoded, StringComparison.Ordinal);
        Assert.Contains("Side Pane &amp; Layout", html, StringComparison.Ordinal);
        Assert.Contains("⌘K", decoded, StringComparison.Ordinal);
        Assert.Contains("Ctrl+K", decoded, StringComparison.Ordinal);
        Assert.Contains("Esc", decoded, StringComparison.Ordinal);
        Assert.Contains("?", decoded, StringComparison.Ordinal);
        Assert.Contains("Alt+1", decoded, StringComparison.Ordinal);
        Assert.Contains("Cmd+Enter", decoded, StringComparison.Ordinal);
        Assert.Contains("Alt+Enter", decoded, StringComparison.Ordinal);
        Assert.Contains("Shift+Enter", decoded, StringComparison.Ordinal);
        Assert.Contains("aside", decoded, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("noe-kbd", html, StringComparison.Ordinal);
        Assert.Contains("[", decoded, StringComparison.Ordinal);
        Assert.Contains("]", decoded, StringComparison.Ordinal);
        Assert.Contains("Customize in Settings", decoded, StringComparison.Ordinal);
    }

    [Fact]
    public void OnboardingPagesSource_HasNoForbiddenPatternsAndAllIconsExistInSpriteSvg()
    {
        var root = FindRepoRoot();
        var onboardingDir = Path.Combine(root, "src", "Noe.Web", "Pages", "Onboarding");
        Assert.True(Directory.Exists(onboardingDir));

        var spritePath = Path.Combine(root, "src", "Noe.Web", "wwwroot", "icons", "sprite.svg");
        var doc = XDocument.Parse(File.ReadAllText(spritePath));
        XNamespace svgNs = "http://www.w3.org/2000/svg";
        var availableSymbols = doc.Descendants(svgNs + "symbol")
            .Select(el => el.Attribute("id")?.Value)
            .Where(id => !string.IsNullOrEmpty(id))
            .ToHashSet(StringComparer.Ordinal);

        var files = Directory.EnumerateFiles(onboardingDir, "*.*", SearchOption.AllDirectories)
            .Where(f => f.EndsWith(".razor", StringComparison.OrdinalIgnoreCase) || f.EndsWith(".cs", StringComparison.OrdinalIgnoreCase))
            .ToArray();
        Assert.True(files.Length >= 4);

        var missing = new List<string>();
        foreach (var file in files)
        {
            var text = File.ReadAllText(file);
            Assert.DoesNotContain("@page ", text, StringComparison.Ordinal);
            Assert.DoesNotContain("@page\n", text, StringComparison.Ordinal);
            Assert.DoesNotContain("@page\r", text, StringComparison.Ordinal);
            Assert.DoesNotContain("@rendermode", text, StringComparison.Ordinal);
            Assert.DoesNotContain("@onclick", text, StringComparison.Ordinal);
            Assert.DoesNotContain("blazor.web.js", text, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("SignalR", text, StringComparison.OrdinalIgnoreCase);
            AssertNoStaleDiskPrice(text);
            AssertNoForbiddenSecretPrefixes(text);

            foreach (Match m in SpriteHrefRegex().Matches(text))
            {
                var symbol = "icon-" + m.Groups[1].Value;
                if (!availableSymbols.Contains(symbol))
                {
                    missing.Add($"{Path.GetFileName(file)}: {symbol}");
                }
            }

            foreach (Match m in IconAttrRegex().Matches(text))
            {
                var symbol = "icon-" + m.Groups[1].Value;
                if (!availableSymbols.Contains(symbol))
                {
                    missing.Add($"{Path.GetFileName(file)}: {symbol}");
                }
            }

            foreach (Match m in ReadinessIconArgRegex().Matches(text))
            {
                var symbol = "icon-" + m.Groups[1].Value;
                if (!availableSymbols.Contains(symbol))
                {
                    missing.Add($"{Path.GetFileName(file)}: {symbol}");
                }
            }
        }

        Assert.True(missing.Count == 0, $"Missing sprite.svg symbols in Pages/Onboarding: {string.Join(", ", missing)}");
    }

    private static void AssertCleanStaticSsr(string rawHtml, string decodedHtml)
    {
        Assert.DoesNotContain("blazor.web.js", rawHtml, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("@rendermode", decodedHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("@onclick", decodedHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("@@get(", decodedHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("@@post(", decodedHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("@@patch(", decodedHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("@@delete(", decodedHtml, StringComparison.Ordinal);
    }

    private static void AssertNoStaleDiskPrice(string text)
    {
        Assert.DoesNotContain("$0.09", text, StringComparison.Ordinal);
    }

    private static void AssertSecretInputsArePasswordAndEmpty(string html)
    {
        foreach (Match match in InputTagRegex().Matches(html))
        {
            var tag = match.Value;
            if (!SecretInputNameRegex().IsMatch(tag))
            {
                continue;
            }

            var isFile = tag.Contains("type=\"file\"", StringComparison.OrdinalIgnoreCase);
            var isPassword = tag.Contains("type=\"password\"", StringComparison.OrdinalIgnoreCase);
            Assert.True(isPassword || isFile, $"Secret input must use type=\"password\" (or type=\"file\" for upload): {tag}");

            var valueMatch = ValueAttrRegex().Match(tag);
            if (valueMatch.Success)
            {
                Assert.True(string.IsNullOrEmpty(valueMatch.Groups[1].Value), $"Secret input must never echo a value back: {tag}");
            }
        }
    }

    private static void AssertNoForbiddenSecretPrefixes(string text)
    {
        string[] prefixes =
        [
            string.Concat("sk", "-ant-"),
            string.Concat("sk", "-proj-"),
            string.Concat("gh", "p_"),
            string.Concat("github", "_pat_"),
            string.Concat("xox", "b-"),
            string.Concat("AK", "IA")
        ];

        foreach (var prefix in prefixes)
        {
            Assert.DoesNotContain(prefix, text, StringComparison.Ordinal);
        }

        Assert.False(OpenAiStyleKeyRegex().IsMatch(text), "Output matched forbidden token prefix pattern.");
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

    [GeneratedRegex(@"new\([^;]*?""([a-z0-9-]+)"",\s*(?:true|false|HostnamesDistinct|GitHubProtectionVerified)", RegexOptions.Singleline)]
    private static partial Regex ReadinessIconArgRegex();

    [GeneratedRegex(@"<input\b[^>]*>", RegexOptions.IgnoreCase)]
    private static partial Regex InputTagRegex();

    [GeneratedRegex(@"name=""[^""]*(?:secret|key|passphrase|token|password)[^""]*""", RegexOptions.IgnoreCase)]
    private static partial Regex SecretInputNameRegex();

    [GeneratedRegex(@"\bvalue=""([^""]*)""", RegexOptions.IgnoreCase)]
    private static partial Regex ValueAttrRegex();

    [GeneratedRegex(@"\bsk-[A-Za-z0-9]{16,}\b")]
    private static partial Regex OpenAiStyleKeyRegex();
}
