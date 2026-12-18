using System.Text.RegularExpressions;
using System.Xml.Linq;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Components.Models;
using Noe.Web.Pages.Settings;
using Noe.Web.Projections;
using Noe.Web.Tests.Components;

namespace Noe.Web.Tests.Pages;

public sealed partial class SettingsPagesTests
{
    private readonly SeededNoeProjectionReader _reader = new();

    private static ViewerContext OwnerViewer => new(
        SeededIds.UserMario,
        "Mario Karaziaki",
        "mario",
        SeededIds.Workspace,
        WorkspaceRole.Owner,
        StepUpActive: true);

    private static ViewerContext CollaboratorViewer => new(
        SeededIds.UserElena,
        "Elena Vance",
        "elena",
        SeededIds.Workspace,
        WorkspaceRole.Collaborator,
        StepUpActive: false);

    private async Task<Dictionary<string, object?>> BuildBaseParametersAsync(
        string tab,
        ViewerContext? viewer = null)
    {
        var settings = await _reader.GetSettingsPageAsync(SeededIds.Workspace);
        return new Dictionary<string, object?>
        {
            ["ActiveTab"] = tab,
            ["Settings"] = settings,
            ["WorkspaceDetail"] = _reader.GetWorkspaceDetail(),
            ["MeshPeers"] = _reader.GetMeshPeers(),
            ["Viewer"] = viewer ?? OwnerViewer
        };
    }

    [Fact]
    public void SettingsComponentsFollowPureStaticSsrZeroSecretsAndValidSpriteIcons()
    {
        var root = FindRepoRoot();
        var settingsDir = Path.Combine(root, "src", "Noe.Web", "Pages", "Settings");
        var spritePath = Path.Combine(root, "src", "Noe.Web", "wwwroot", "icons", "sprite.svg");

        var doc = XDocument.Parse(File.ReadAllText(spritePath));
        XNamespace svgNs = "http://www.w3.org/2000/svg";
        var availableSymbols = doc.Descendants(svgNs + "symbol")
            .Select(el => el.Attribute("id")?.Value)
            .Where(id => !string.IsNullOrEmpty(id))
            .ToHashSet(StringComparer.Ordinal);

        var files = Directory.EnumerateFiles(settingsDir, "*.razor", SearchOption.AllDirectories)
            .Concat(Directory.EnumerateFiles(settingsDir, "*.cs", SearchOption.AllDirectories))
            .ToList();
        Assert.NotEmpty(files);

        var missingIcons = new List<string>();
        foreach (var file in files)
        {
            var text = File.ReadAllText(file);
            Assert.DoesNotContain("@page", text, StringComparison.Ordinal);
            Assert.DoesNotContain("@rendermode", text, StringComparison.Ordinal);
            Assert.DoesNotContain("@onclick", text, StringComparison.Ordinal);
            Assert.DoesNotContain("blazor.web.js", text, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("SignalR", text, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("RazorSlices", text, StringComparison.OrdinalIgnoreCase);

            // Zero credential prefixes anywhere in source or placeholders.
            Assert.DoesNotContain("sk-", text, StringComparison.Ordinal);
            Assert.DoesNotContain("ghp_", text, StringComparison.Ordinal);
            Assert.DoesNotContain("AKIA", text, StringComparison.Ordinal);

            foreach (Match m in IconAttrRegex().Matches(text))
            {
                var symbol = "icon-" + m.Groups[1].Value;
                if (!availableSymbols.Contains(symbol))
                {
                    missingIcons.Add($"{Path.GetFileName(file)}: {symbol}");
                }
            }
        }

        Assert.True(missingIcons.Count == 0, $"Missing sprite.svg symbols: {string.Join(", ", missingIcons)}");
    }

    [Theory]
    [InlineData("vault", "noe-settings-vault")]
    [InlineData("mcp", "noe-settings-mcp")]
    [InlineData("skills", "noe-settings-skills")]
    [InlineData("policy", "noe-settings-policy")]
    [InlineData("members", "noe-settings-members")]
    [InlineData("general", "noe-settings-general")]
    public async Task SettingsHubViewRoutesAllSixTabsWithDatastarGetAndPureSsr(string tab, string expectedClass)
    {
        var parameters = await BuildBaseParametersAsync(tab);
        var html = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<SettingsHubView>(parameters));

        Assert.Contains("Workspace & Vault", html, StringComparison.Ordinal);
        Assert.Contains($"data-active-tab=\"{tab}\"", html, StringComparison.Ordinal);
        Assert.Contains(expectedClass, html, StringComparison.Ordinal);

        foreach (var candidate in SettingsTabs.All)
        {
            Assert.Contains($"@get('/frag/settings/{candidate.Id}')", html, StringComparison.Ordinal);
        }

        Assert.DoesNotContain("blazor.web.js", html, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("@onclick", html, StringComparison.Ordinal);
        Assert.DoesNotContain("sk-", html, StringComparison.Ordinal);
        Assert.DoesNotContain("ghp_", html, StringComparison.Ordinal);
        Assert.DoesNotContain("AKIA", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task VaultTabRendersAllFiveScopesMaskedValuesRotationAndPeerTiers()
    {
        var parameters = await BuildBaseParametersAsync(SettingsTabs.Vault, OwnerViewer);
        var html = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<SettingsHubView>(parameters));

        foreach (var scope in new[] { "global", "project", "provider", "mcp", "webhook" })
        {
            Assert.Contains($"data-secret-scope=\"{scope}\"", html, StringComparison.Ordinal);
            Assert.Contains($"<option value=\"{scope}\">{scope}</option>", html, StringComparison.Ordinal);
        }

        Assert.Contains("••••••••", html, StringComparison.Ordinal);
        Assert.Contains("type=\"password\"", html, StringComparison.Ordinal);
        Assert.Contains("Never sent to sandboxes", html, StringComparison.Ordinal);
        Assert.Contains("72h overlap", html, StringComparison.Ordinal);
        Assert.Contains("Rotate vault key", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/secrets/set', {contentType: 'form'})", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/secrets/rotate')", html, StringComparison.Ordinal);
        // Deletes carry their scope (FX-WEB-AUTH #4): secrets in qualified scopes cannot be found from the id alone.
        Assert.Contains("@post('/cmd/secrets/sec-gh-app-key/delete?scope=global')", html, StringComparison.Ordinal);
        Assert.Contains("vk-2026-q4-01", html, StringComparison.Ordinal);
        Assert.Contains("fmt v1", html, StringComparison.Ordinal);
        Assert.Contains("TrustedAdmin", html, StringComparison.Ordinal);
        Assert.Contains("Worker", html, StringComparison.Ordinal);
        Assert.Contains("Sandbox", html, StringComparison.Ordinal);

        // Explicitly render rows across all 5 scopes to verify per-row badges.
        var allScopeRows = new[]
        {
            new SecretRowView("s1", "GLOBAL_KEY", SecretScope.Global, null, "vk-1", 1, 1, true, "1d ago", "anchor"),
            new SecretRowView("s2", "PROJECT_KEY", SecretScope.Project, "prj-noe", "vk-1", 2, 1, false, "2d ago", "runner"),
            new SecretRowView("s3", "PROVIDER_KEY", SecretScope.Provider, "deepseek", "vk-1", 3, 1, false, "3d ago", "router"),
            new SecretRowView("s4", "MCP_KEY", SecretScope.Mcp, "mcp-github", "vk-1", 1, 1, false, "4d ago", "mcp"),
            new SecretRowView("s5", "WEBHOOK_KEY", SecretScope.Webhook, "github", "vk-1", 4, 1, false, "5d ago", "ingress")
        };

        var fiveScopeHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<VaultTab>(new Dictionary<string, object?>
        {
            ["Secrets"] = allScopeRows,
            ["ViewerRole"] = WorkspaceRole.Owner,
            ["IsOwner"] = true
        }));

        foreach (var row in allScopeRows)
        {
            Assert.Contains($"data-secret-id=\"{row.SecretId}\"", fiveScopeHtml, StringComparison.Ordinal);
            Assert.Contains(row.Name, fiveScopeHtml, StringComparison.Ordinal);
        }
    }

    [Fact]
    public async Task McpTabRendersSevenHarnessMatrixTransportsOAuthAuthorityAndDialog()
    {
        var parameters = await BuildBaseParametersAsync(SettingsTabs.Mcp, OwnerViewer);
        var html = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<SettingsHubView>(parameters));

        Assert.Contains("stdio", html, StringComparison.Ordinal);
        Assert.Contains("streamable-http", html, StringComparison.Ordinal);
        Assert.Contains("sse", html, StringComparison.Ordinal);
        Assert.Contains("anchor homelab", html, StringComparison.Ordinal);
        Assert.Contains("Add / Import .mcp.json", html, StringComparison.Ordinal);
        Assert.Contains("<dialog id=\"mcp-import-dialog\"", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/mcp/add', {contentType: 'form'})", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/mcp/import', {contentType: 'form'})", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/mcp/mcp-github/auth')", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/mcp/mcp-github/sync')", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/mcp/mcp-github/remove')", html, StringComparison.Ordinal);

        foreach (var harness in SettingsDefaults.AllHarnesses)
        {
            Assert.Contains($"data-harness=\"{harness}\"", html, StringComparison.Ordinal);
        }

        Assert.Equal(7, SettingsDefaults.AllHarnesses.Count);
        Assert.Contains("data-harness=\"Pi\" data-supported=\"false\"", html, StringComparison.Ordinal);
        Assert.Contains("data-harness=\"OpenCode v1\" data-supported=\"false\"", html, StringComparison.Ordinal);
        Assert.Contains("18", html, StringComparison.Ordinal);
        Assert.Contains("tool_search", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task SkillsTabRendersOriginsMerkleDigestsAndPrivilegedShadowPendingApproval()
    {
        var parameters = await BuildBaseParametersAsync(SettingsTabs.Skills, OwnerViewer);
        var seededHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<SettingsHubView>(parameters));

        Assert.Contains("BuiltIn", seededHtml, StringComparison.Ordinal);
        Assert.Contains("Workspace", seededHtml, StringComparison.Ordinal);
        Assert.Contains("Repository", seededHtml, StringComparison.Ordinal);
        Assert.Contains("LocalImport", seededHtml, StringComparison.Ordinal);
        Assert.Contains("Pending owner approval", seededHtml, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/skills/sync')", seededHtml, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/skills/add', {contentType: 'form'})", seededHtml, StringComparison.Ordinal);
        Assert.Contains("<code class=\"noe-mono\"", seededHtml, StringComparison.Ordinal);

        var shadowSkills = new[]
        {
            new SkillRowView("skl-shadow", "git-push-helper", "Repository", "deadbeef0123456789", "0.2.0", ["fs:read", "git:write"], PendingOwnerApproval: true, ShadowsPrivilegedBuiltIn: true),
            new SkillRowView("skl-builtin", "stacked-pr-restack", "BuiltIn", "aabbccddeeff001122", "2.0.1", ["git:write"], PendingOwnerApproval: false, ShadowsPrivilegedBuiltIn: false)
        };

        var ownerShadowHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<SkillsTab>(new Dictionary<string, object?>
        {
            ["Skills"] = shadowSkills,
            ["ViewerRole"] = WorkspaceRole.Owner,
            ["IsOwner"] = true,
            ["StepUpActive"] = true
        }));

        Assert.Contains("Pending owner approval", ownerShadowHtml, StringComparison.Ordinal);
        Assert.Contains("Shadows privileged built-in", ownerShadowHtml, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/skills/skl-shadow/approve')", ownerShadowHtml, StringComparison.Ordinal);
        Assert.Contains("deadbeef0123", ownerShadowHtml, StringComparison.Ordinal);

        var collabShadowHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<SkillsTab>(new Dictionary<string, object?>
        {
            ["Skills"] = shadowSkills,
            ["ViewerRole"] = WorkspaceRole.Collaborator,
            ["IsOwner"] = false
        }));

        Assert.Contains("Owner only", collabShadowHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("/approve", collabShadowHtml, StringComparison.Ordinal);
    }

    [Fact]
    public async Task PolicyTabRendersTrustedBaseProtectedPathsFreezeUnfreezeSsrfAndCapabilities()
    {
        var parameters = await BuildBaseParametersAsync(SettingsTabs.Policy, OwnerViewer);
        var html = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<SettingsHubView>(parameters));

        Assert.Contains(".noe/policy.toml", html, StringComparison.Ordinal);
        Assert.Contains("schema = 2", html, StringComparison.Ordinal);
        Assert.Contains("PolicyDigest", html, StringComparison.Ordinal);
        Assert.Contains("PR heads never authorize themselves", html, StringComparison.Ordinal);
        Assert.Contains("Merge Queue", html, StringComparison.Ordinal);
        Assert.Contains("Strict Up-to-Date Checks", html, StringComparison.Ordinal);
        Assert.Contains("External Checks (name + app)", html, StringComparison.Ordinal);
        Assert.Contains(".github/workflows/**", html, StringComparison.Ordinal);
        Assert.Contains(".github/actions/**", html, StringComparison.Ordinal);
        Assert.Contains(".github/dependabot.yml", html, StringComparison.Ordinal);
        Assert.Contains("**/CODEOWNERS", html, StringComparison.Ordinal);
        Assert.Contains(".noe/events/**", html, StringComparison.Ordinal);
        Assert.Contains(".noe/agents/**", html, StringComparison.Ordinal);
        Assert.Contains(".noe/skills/**", html, StringComparison.Ordinal);
        Assert.Contains("repositories cannot clear default protected paths", html, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("Emergency freeze auto-merge", html, StringComparison.Ordinal);
        Assert.Contains("noe-btn--danger", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/policy/freeze')", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/policy/auto-merge/toggle')", html, StringComparison.Ordinal);
        Assert.Contains("api.github.com", html, StringComparison.Ordinal);
        Assert.Contains("merge.request", html, StringComparison.Ordinal);
        Assert.Contains("github.mergePr", html, StringComparison.Ordinal);

        var frozenPolicy = SettingsFormatting.BuildPolicyView(
            (await _reader.GetSettingsPageAsync(SeededIds.Workspace)) with { AutoMergeFrozen = true },
            _reader.GetWorkspaceDetail());

        var frozenHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<PolicyTab>(new Dictionary<string, object?>
        {
            ["Policy"] = frozenPolicy,
            ["ViewerRole"] = WorkspaceRole.Owner,
            ["IsOwner"] = true,
            ["StepUpActive"] = false
        }));

        Assert.Contains("Auto-merge is frozen", frozenHtml, StringComparison.Ordinal);
        Assert.Contains("Unfreeze", frozenHtml, StringComparison.Ordinal);
        Assert.Contains("Step-up", frozenHtml, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/policy/unfreeze')", frozenHtml, StringComparison.Ordinal);
    }

    [Fact]
    public async Task MembersSharesTabEnforcesLastOwnerGuardDigestInvitesAndPublicRouteOffDefault()
    {
        var parameters = await BuildBaseParametersAsync(SettingsTabs.Members, OwnerViewer);
        var html = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<SettingsHubView>(parameters));

        Assert.Contains("Mario Karaziaki", html, StringComparison.Ordinal);
        Assert.Contains("Elena Vance", html, StringComparison.Ordinal);
        Assert.Contains("Kai Tanaka", html, StringComparison.Ordinal);
        Assert.Contains("100.88.1.10", html, StringComparison.Ordinal);

        // Last-owner guard on Mario (only owner in seeded workspace).
        Assert.Contains("data-member-id=\"usr-mario\" data-last-owner=\"true\"", html, StringComparison.Ordinal);
        Assert.Contains("Last owner", html, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Remove Mario Karaziaki\"", html, StringComparison.Ordinal);
        Assert.Matches(new Regex("disabled[^>]*aria-label=\"Remove Mario Karaziaki\"|aria-label=\"Remove Mario Karaziaki\"[^>]*disabled"), html);

        // Collaborator is editable by owner.
        Assert.Contains("@post('/cmd/workspace/members/usr-elena/role', {contentType: 'form'})", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/workspace/members/usr-elena/remove')", html, StringComparison.Ordinal);

        // Digest-only invites (never raw tokens).
        Assert.Contains("sha256:", html, StringComparison.Ordinal);
        Assert.Contains("inv-902", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/workspace/invite', {contentType: 'form'})", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/workspace/invites/inv-902/revoke')", html, StringComparison.Ordinal);

        // Shared snapshot links: public route off by default + revoke command.
        Assert.Contains("hmac-9f41c8", html, StringComparison.Ordinal);
        Assert.Contains("data-public-route=\"false\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-pressed=\"false\"", html, StringComparison.Ordinal);
        Assert.Contains("Public route: off by default", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/share/revoke', {contentType: 'form'})", html, StringComparison.Ordinal);

        // Multiplayer toggles and consumer CLI login note.
        Assert.Contains("Drive learning requires owner approval", html, StringComparison.Ordinal);
        Assert.Contains("checked", html, StringComparison.Ordinal);
        Assert.Contains("claude /login", html, StringComparison.Ordinal);
        Assert.Contains("codex login", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task GeneralTabRendersNodeIdentityThemePaletteProfilesPushAndSessions()
    {
        var parameters = await BuildBaseParametersAsync(SettingsTabs.General, CollaboratorViewer);
        var html = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<SettingsHubView>(parameters));

        Assert.Contains("id=\"authority\"", html, StringComparison.Ordinal);
        Assert.Contains("anchor", html, StringComparison.Ordinal);
        Assert.Contains("homelab", html, StringComparison.Ordinal);
        Assert.Contains("OLED #000000", html, StringComparison.Ordinal);
        Assert.Contains("data-theme-choice=\"oled\"", html, StringComparison.Ordinal);
        Assert.Contains("data-theme-choice=\"light\"", html, StringComparison.Ordinal);
        Assert.Contains("data-theme-value=\"oled\"", html, StringComparison.Ordinal);
        Assert.Contains("data-theme-value=\"light\"", html, StringComparison.Ordinal);
        Assert.Contains("data-noe-theme-toggle", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/settings/theme?theme=oled')", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/settings/theme?theme=light')", html, StringComparison.Ordinal);

        // All 10 accent swatches from tokens.css.
        Assert.Equal(10, SettingsDefaults.AccentPalette.Count);
        foreach (var swatch in SettingsDefaults.AccentPalette)
        {
            Assert.Contains($"data-accent-swatch=\"{swatch.Name.ToLowerInvariant()}\"", html, StringComparison.Ordinal);
            Assert.Contains(swatch.Hex, html, StringComparison.Ordinal);
        }

        // Default FlashRouter model profiles.
        foreach (var profile in new[] { "flash-default", "flash-code", "flash-fast", "frontier-opus-astra" })
        {
            Assert.Contains($"data-model-profile=\"{profile}\"", html, StringComparison.Ordinal);
        }

        // Web Push user gesture + 3-minute escalation note (handled via noe.js, no duplicate empty Datastar POST).
        Assert.Contains("data-noe-push-subscribe", html, StringComparison.Ordinal);
        Assert.Contains("3-minute escalation", html, StringComparison.Ordinal);
        Assert.Contains("iOS", html, StringComparison.Ordinal);
        Assert.DoesNotContain("@post('/cmd/push/subscribe')", html, StringComparison.Ordinal);

        // Active device sessions & revoke.
        Assert.Contains("Workstation Desktop", html, StringComparison.Ordinal);
        Assert.Contains("Browser Session", html, StringComparison.Ordinal);
        Assert.Contains("Mobile PWA", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/sessions/ses-browser-02/revoke')", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/sessions/ses-pwa-03/revoke')", html, StringComparison.Ordinal);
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

    [GeneratedRegex(@"(?:<NoeIcon[^>]*\bName|\bIcon|\bEmptyIcon)\s*=\s*""([a-z0-9-]+)""")]
    private static partial Regex IconAttrRegex();
}
