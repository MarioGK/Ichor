using System.Collections.Concurrent;
using System.Net;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Playwright;
using Noe.Host.Hosting;

namespace Noe.E2E;

/// <summary>
/// Real Playwright/Chromium end-to-end verification suite for the Blazor Interactive Server + SignalR app.
/// Opt-in via <c>NOE_RUN_BROWSER_E2E=1</c> (matching <see cref="ClientResilienceTests"/>) so standard
/// <c>dotnet test</c> stays fast and green when headless Chromium is absent or browser QA is not requested.
/// Set <c>NOE_E2E_SCREENSHOT_DIR</c> to persist visual QA PNG screenshots, and optionally <c>NOE_E2E_BASE_URL</c>
/// to target an already-running server instead of booting an ephemeral loopback demo host.
/// </summary>
public sealed class BlazorSignalRBrowserTests
{
    public const string ScreenshotDirEnvVar = "NOE_E2E_SCREENSHOT_DIR";
    public const string BaseUrlEnvVar = "NOE_E2E_BASE_URL";

    private const string DefaultProjectSlug = "noe";
    private const string DefaultProjectPath = "/p/" + DefaultProjectSlug;
    private const string AutoCapturePrompt = "Always run dotnet test before committing.";

    private static readonly TimeSpan DefaultTimeout = TimeSpan.FromSeconds(15);
    private static readonly TimeSpan NavigationTimeout = TimeSpan.FromSeconds(30);

    // -------------------------------------------------------------------------
    // 1. Blazor SignalR + Zero Datastar + PWA Check
    // -------------------------------------------------------------------------

    [PlaywrightFact]
    public async Task BlazorSignalR_ZeroDatastar_AndPwaContracts_AreVerified()
    {
        await using BrowserTestTarget target = await BrowserTestTarget.StartAsync();
        using IPlaywright playwright = await Playwright.CreateAsync();
        await using IBrowser browser = await LaunchChromiumAsync(playwright);
        await using IBrowserContext context = await browser.NewContextAsync(new BrowserNewContextOptions
        {
            ViewportSize = new ViewportSize { Width = 1440, Height = 900 },
        });

        IPage page = await context.NewPageAsync();
        using var tracker = new BrowserSessionTracker(page);

        IResponse? response = await page.GotoAsync(
            target.Url("/"),
            new PageGotoOptions
            {
                WaitUntil = WaitUntilState.Load,
                Timeout = (float)NavigationTimeout.TotalMilliseconds,
            });

        Assert.NotNull(response);
        Assert.Equal(200, response!.Status);

        // Verify Blazor Interactive Server SignalR negotiation (200) and live WebSocket transport.
        await tracker.WaitForBlazorSignalRAsync(DefaultTimeout);
        Assert.True(tracker.BlazorNegotiateSucceeded, "Expected /_blazor/negotiate to return HTTP 200.");
        Assert.Contains(tracker.WebSocketUrls, static u => u.Contains("/_blazor", StringComparison.OrdinalIgnoreCase));
        Assert.Empty(tracker.WebSocketErrors);

        // Verify zero Datastar / legacy SSE network requests or DOM artifacts.
        Assert.Empty(tracker.ForbiddenDatastarRequests);
        Assert.Equal(0, await page.Locator("script[src*='datastar' i]").CountAsync());
        Assert.Equal(0, await page.Locator("#noe-sse").CountAsync());

        int legacyDatastarAttrCount = await page.EvaluateAsync<int>("""
            () => {
                let count = 0;
                for (const el of document.querySelectorAll('*')) {
                    for (const attr of el.getAttributeNames()) {
                        if (attr.startsWith('data-on:') || attr === 'data-signals' || attr === 'data-init') {
                            count++;
                        }
                    }
                }
                return count;
            }
            """);
        Assert.Equal(0, legacyDatastarAttrCount);

        // Verify GET /_noe/version returns 200 + Cache-Control: no-store.
        using (HttpResponseMessage versionResp = await target.HttpClient.GetAsync("/_noe/version"))
        {
            Assert.Equal(HttpStatusCode.OK, versionResp.StatusCode);
            string cacheControl = versionResp.Headers.CacheControl?.ToString() ?? string.Empty;
            Assert.Contains("no-store", cacheControl, StringComparison.OrdinalIgnoreCase);

            string versionBody = await versionResp.Content.ReadAsStringAsync();
            Assert.False(string.IsNullOrWhiteSpace(versionBody));
            using JsonDocument versionJson = JsonDocument.Parse(versionBody);
            Assert.Equal(JsonValueKind.Object, versionJson.RootElement.ValueKind);
        }

        // Verify GET /manifest.webmanifest returns valid PWA manifest with 192x192 & 512x512 PNG icons.
        using (HttpResponseMessage manifestResp = await target.HttpClient.GetAsync("/manifest.webmanifest"))
        {
            Assert.Equal(HttpStatusCode.OK, manifestResp.StatusCode);
            string manifestBody = await manifestResp.Content.ReadAsStringAsync();
            using JsonDocument manifestDoc = JsonDocument.Parse(manifestBody);
            JsonElement root = manifestDoc.RootElement;

            Assert.True(root.TryGetProperty("name", out JsonElement nameEl) && !string.IsNullOrWhiteSpace(nameEl.GetString()),
                "PWA manifest must declare a non-empty name.");
            Assert.True(root.TryGetProperty("start_url", out JsonElement startUrlEl) && !string.IsNullOrWhiteSpace(startUrlEl.GetString()),
                "PWA manifest must declare a non-empty start_url.");
            Assert.True(root.TryGetProperty("display", out JsonElement displayEl) && !string.IsNullOrWhiteSpace(displayEl.GetString()),
                "PWA manifest must declare a display mode.");
            Assert.True(root.TryGetProperty("icons", out JsonElement iconsEl) && iconsEl.ValueKind == JsonValueKind.Array,
                "PWA manifest must declare an icons array.");

            string? icon192Src = null;
            string? icon512Src = null;
            foreach (JsonElement icon in iconsEl.EnumerateArray())
            {
                string src = icon.TryGetProperty("src", out JsonElement s) ? s.GetString() ?? string.Empty : string.Empty;
                string sizes = icon.TryGetProperty("sizes", out JsonElement sz) ? sz.GetString() ?? string.Empty : string.Empty;
                string type = icon.TryGetProperty("type", out JsonElement t) ? t.GetString() ?? string.Empty : string.Empty;

                bool isPng = string.Equals(type, "image/png", StringComparison.OrdinalIgnoreCase)
                    || src.EndsWith(".png", StringComparison.OrdinalIgnoreCase);
                if (!isPng || string.IsNullOrWhiteSpace(src))
                    continue;

                if (sizes.Contains("192x192", StringComparison.OrdinalIgnoreCase))
                    icon192Src ??= src;
                if (sizes.Contains("512x512", StringComparison.OrdinalIgnoreCase))
                    icon512Src ??= src;
            }

            Assert.False(string.IsNullOrWhiteSpace(icon192Src), "PWA manifest must include a 192x192 PNG icon.");
            Assert.False(string.IsNullOrWhiteSpace(icon512Src), "PWA manifest must include a 512x512 PNG icon.");

            await AssertPngAssetAsync(target.HttpClient, icon192Src!);
            await AssertPngAssetAsync(target.HttpClient, icon512Src!);
        }

        // Verify GET /sw.js is served cleanly and registers in Chromium.
        using (HttpResponseMessage swResp = await target.HttpClient.GetAsync("/sw.js"))
        {
            Assert.Equal(HttpStatusCode.OK, swResp.StatusCode);
            string mediaType = swResp.Content.Headers.ContentType?.MediaType ?? string.Empty;
            Assert.Contains("javascript", mediaType, StringComparison.OrdinalIgnoreCase);

            string swScript = await swResp.Content.ReadAsStringAsync();
            Assert.False(string.IsNullOrWhiteSpace(swScript));
            Assert.DoesNotContain("datastar", swScript, StringComparison.OrdinalIgnoreCase);
        }

        ServiceWorkerProbeResult swProbe = await page.EvaluateAsync<ServiceWorkerProbeResult>("""
            async () => {
                if (!('serviceWorker' in navigator)) {
                    return { supported: false, scriptUrl: '', state: 'unsupported', error: 'navigator.serviceWorker unavailable' };
                }
                try {
                    const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
                    const ready = await Promise.race([
                        navigator.serviceWorker.ready,
                        new Promise((_, reject) => setTimeout(() => reject(new Error('service_worker_ready_timeout')), 10000))
                    ]);
                    const worker = ready.active || reg.active || reg.waiting || reg.installing;
                    return {
                        supported: true,
                        scriptUrl: worker ? worker.scriptURL : '',
                        state: worker ? worker.state : 'unknown',
                        error: null
                    };
                } catch (err) {
                    return { supported: true, scriptUrl: '', state: 'error', error: String(err) };
                }
            }
            """);

        Assert.True(swProbe.Supported, "Expected Service Worker API to be supported on loopback origin.");
        Assert.Null(swProbe.Error);
        Assert.EndsWith("/sw.js", swProbe.ScriptUrl, StringComparison.Ordinal);
        Assert.Contains(swProbe.State, new[] { "activated", "activating", "installed" });

        tracker.AssertNoClientErrors();
    }

    // -------------------------------------------------------------------------
    // 2. Monaco Editor C# & Markdown Check
    // -------------------------------------------------------------------------

    [PlaywrightFact]
    public async Task TranscriptCopy_CopiesSourceAndInlineCode()
    {
        await using BrowserTestTarget target = await BrowserTestTarget.StartAsync();
        using IPlaywright playwright = await Playwright.CreateAsync();
        await using IBrowser browser = await LaunchChromiumAsync(playwright);
        await using IBrowserContext context = await browser.NewContextAsync();
        await context.GrantPermissionsAsync(["clipboard-read", "clipboard-write"]);
        var page = await context.NewPageAsync();
        using var tracker = new BrowserSessionTracker(page);
        await GotoAndWaitForBlazorAsync(page, target, DefaultProjectPath, tracker);

        var block = page.Locator(".noe-codeblock").First;
        var source = await block.Locator("pre code").TextContentAsync();
        Assert.False(string.IsNullOrEmpty(source));
        var button = block.GetByRole(AriaRole.Button, new() { NameRegex = new System.Text.RegularExpressions.Regex("^Copy .* code$") });
        await button.ClickAsync();
        await Assertions.Expect(button).ToHaveAttributeAsync("data-copy-feedback", "Copied");
        Assert.Equal(source, await page.EvaluateAsync<string>("navigator.clipboard.readText()"));

        var inline = page.Locator(".noe-mdcode__text code + button.noe-copy--inline").First;
        var inlineSource = await inline.EvaluateAsync<string>("button => button.previousElementSibling.textContent");
        Assert.False(string.IsNullOrEmpty(inlineSource));
        // The button floats over the text, so it only shows (and takes clicks) while the snippet is hovered or focused.
        await page.Locator(".noe-mdcode__text code:has(+ button.noe-copy--inline)").First.HoverAsync();
        await inline.ClickAsync();
        await Assertions.Expect(inline).ToHaveAttributeAsync("data-copy-feedback", "Copied");
        Assert.Equal(inlineSource, await page.EvaluateAsync<string>("navigator.clipboard.readText()"));
    }

    [PlaywrightFact]
    public async Task MonacoEditor_RendersCSharpAndMarkdownTokens_WithJetBrainsMonoAndZeroErrors()
    {
        await using BrowserTestTarget target = await BrowserTestTarget.StartAsync();
        using IPlaywright playwright = await Playwright.CreateAsync();
        await using IBrowser browser = await LaunchChromiumAsync(playwright);
        await using IBrowserContext context = await browser.NewContextAsync(new BrowserNewContextOptions
        {
            ViewportSize = new ViewportSize { Width = 1440, Height = 900 },
        });

        IPage page = await context.NewPageAsync();
        using var tracker = new BrowserSessionTracker(page);

        await GotoAndWaitForBlazorAsync(page, target, DefaultProjectPath, tracker);

        // Navigate to the Code editor and verify Monaco mounts with JetBrains Mono + C# syntax tokens.
        bool codeEditorMounted = await TryOpenMonacoEditorAsync(
            page,
            target,
            triggerSelectors:
            [
                "[data-testid='tab-code']",
                "[data-tab='code']",
                "button:has-text('Code')",
                "a:has-text('Code')",
                "button:has-text('Files')",
                "a:has-text('Files')",
                "button:has-text('Diffs')",
            ],
            candidatePaths:
            [
                $"{DefaultProjectPath}/pane/code",
                $"{DefaultProjectPath}/code",
                $"{DefaultProjectPath}/pane/files",
                $"{DefaultProjectPath}/pane/diffs",
            ]);

        // Navigate to the Soul editor if Code editor was not directly mounted yet, or after verifying C#.
        bool csharpVerified = false;
        bool markdownVerified = false;

        if (codeEditorMounted)
        {
            await AssertMonacoMountedWithJetBrainsMonoAsync(page);

            // If a C# file entry is visible in the file tree, select it before inspecting tokens.
            ILocator csFileEntry = page.Locator("button:has-text('.cs'), a:has-text('.cs'), [role='treeitem']:has-text('.cs')").First;
            if (await csFileEntry.CountAsync() > 0 && await csFileEntry.IsVisibleAsync())
            {
                await csFileEntry.ClickAsync();
                await page.WaitForTimeoutAsync(250);
            }

            MonacoTokenReport codeTokens = await InspectMonacoTokensAsync(page, "csharp");
            if (codeTokens.SpanCount > 0 && codeTokens.DistinctTokenClasses >= 2)
                csharpVerified = true;

            await Assertions.Expect(page.Locator(".noe-botpage__tools")).ToBeHiddenAsync();
            var codeTab = page.Locator("#noe-sp-tab-Code");
            await codeTab.PressAsync("ArrowRight");
            await Assertions.Expect(page.Locator("#noe-sp-tab-Diffs")).ToHaveAttributeAsync("aria-selected", "true");
            await page.Locator("#noe-sp-tab-Diffs").PressAsync("ArrowLeft");
            await Assertions.Expect(codeTab).ToHaveAttributeAsync("aria-selected", "true");
            await AssertMonacoMountedWithJetBrainsMonoAsync(page);
            await CaptureScreenshotIfEnabledAsync(page, "monaco-code-editor-oled.png");
        }

        bool soulEditorMounted = await TryOpenMonacoEditorAsync(
            page,
            target,
            triggerSelectors:
            [
                "#noe-sp-tab-Soul",
                "[data-testid='tab-soul']",
                "[data-tab='soul']",
                "button:has-text('Soul')",
                "a:has-text('Soul')",
                "button:has-text('Bot Soul')",
                "button:has-text('Instructions')",
                "button:has-text('Drive')",
            ],
            candidatePaths:
            [
                $"{DefaultProjectPath}/pane/soul",
                $"{DefaultProjectPath}/soul",
                $"{DefaultProjectPath}/bot",
                $"{DefaultProjectPath}/pane/drive",
            ]);

        Assert.True(codeEditorMounted || soulEditorMounted,
            "Expected .monaco-editor to mount in either the Code editor or Soul editor view.");

        if (soulEditorMounted)
        {
            await AssertMonacoMountedWithJetBrainsMonoAsync(page);

            MonacoTokenReport markdownTokens = await InspectMonacoTokensAsync(page, "markdown");
            if (markdownTokens.SpanCount > 0 && markdownTokens.DistinctTokenClasses >= 2)
                markdownVerified = true;

            var soulTab = page.Locator("#noe-soul-tab");
            var instructionsTab = page.Locator("#noe-instructions-tab");
            await soulTab.ClickAsync();
            await Assertions.Expect(page.Locator("#noe-soul-content")).ToBeVisibleAsync();
            await Assertions.Expect(page.Locator("#noe-instructions-content")).ToBeHiddenAsync();
            await soulTab.PressAsync("ArrowRight");
            await Assertions.Expect(instructionsTab).ToBeFocusedAsync();
            await Assertions.Expect(page.Locator("#noe-instructions-content")).ToBeVisibleAsync();
            await Assertions.Expect(page.Locator("#noe-soul-content")).ToBeHiddenAsync();
            await instructionsTab.PressAsync("ArrowLeft");
            await Assertions.Expect(soulTab).ToBeFocusedAsync();
            await CaptureScreenshotIfEnabledAsync(page, "monaco-soul-editor-oled.png");

            // Both files stay mounted: a shortcut must act on the focused editor, not on the last one created.
            var wrap = page.Locator("#noe-soul-content .noe-monaco__statusitem[aria-pressed]");
            await page.Locator("#noe-soul-content .monaco-editor").ClickAsync();
            await page.Keyboard.PressAsync("Alt+z");
            await Assertions.Expect(wrap).ToHaveAttributeAsync("aria-pressed", "false");
            await page.Keyboard.PressAsync("Alt+z");
            await Assertions.Expect(wrap).ToHaveAttributeAsync("aria-pressed", "true");

            const string unsaved = "# Unsaved copy test\n\n  Preserve indentation.";
            var copy = page.GetByRole(AriaRole.Button, new() { Name = "Copy file contents", Exact = true }).First;
            await Assertions.Expect(copy).ToBeVisibleAsync();
            await copy.EvaluateAsync("""
                (button, unsaved) => {
                    const container = button.closest('[data-noe-monaco="editor"]');
                    const editor = window.monaco.editor.getEditors()
                        .find(editor => container.contains(editor.getDomNode()));
                    editor.getModel().setValue(unsaved);
                    Object.defineProperty(navigator, 'clipboard', {
                        configurable: true,
                        value: { writeText: async value => { window.noeCopiedEditor = value; } }
                    });
                }
                """, unsaved);
            await copy.ClickAsync();
            await Assertions.Expect(copy).ToHaveAttributeAsync("data-copy-feedback", "Copied");
            Assert.Equal(unsaved, await page.EvaluateAsync<string>("window.noeCopiedEditor"));
        }

        // Ensure both C# and Markdown syntax tokenization (.mtk*) are verified against the live mounted Monaco bundle.
        if (!csharpVerified)
        {
            MonacoTokenReport csharpReport = await VerifyMonacoLanguageTokenizationAsync(
                page,
                "csharp",
                """
                namespace Noe.E2E;

                public sealed class MissionRunner
                {
                    public async Task<int> RunAsync(string missionId) => await Task.FromResult(missionId.Length);
                }
                """);
            Assert.True(csharpReport.SpanCount > 0 && csharpReport.DistinctTokenClasses >= 2,
                $"Expected C# syntax token spans (.mtk*) in Monaco, observed {csharpReport.SpanCount} spans across {csharpReport.DistinctTokenClasses} classes.");
        }

        if (!markdownVerified)
        {
            MonacoTokenReport mdReport = await VerifyMonacoLanguageTokenizationAsync(
                page,
                "markdown",
                """
                # Project Bot Soul

                - **Always** run `dotnet test` before committing.
                - Never force-push `main`.
                """);
            Assert.True(mdReport.SpanCount > 0 && mdReport.DistinctTokenClasses >= 2,
                $"Expected Markdown syntax token spans (.mtk*) in Monaco, observed {mdReport.SpanCount} spans across {mdReport.DistinctTokenClasses} classes.");
        }

        Assert.Empty(tracker.ForbiddenDatastarRequests);
        tracker.AssertNoClientErrors();
    }

    // -------------------------------------------------------------------------
    // 3. Live Mission Checklist, Soul Auto-Capture, Team Switcher & 3-Tier Voice UI
    //    + Desktop (1440x900 OLED) & Mobile (390x844, zero overflow) QA Screenshots
    // -------------------------------------------------------------------------

    [PlaywrightFact]
    public async Task LiveMissionChecklist_SoulAutoCapture_TeamSwitcher_VoiceUi_AndResponsiveScreenshots_AreVerified()
    {
        await using BrowserTestTarget target = await BrowserTestTarget.StartAsync();
        using IPlaywright playwright = await Playwright.CreateAsync();
        await using IBrowser browser = await LaunchChromiumAsync(playwright);
        await using IBrowserContext context = await browser.NewContextAsync(new BrowserNewContextOptions
        {
            ViewportSize = new ViewportSize { Width = 1440, Height = 900 },
        });

        IPage page = await context.NewPageAsync();
        using var tracker = new BrowserSessionTracker(page);

        await GotoAndWaitForBlazorAsync(page, target, DefaultProjectPath, tracker);

        // 3a. Team Switcher renders and displays the current team name.
        ILocator? teamSwitcher = await FindFirstVisibleAsync(page,
        [
            "[data-team-switcher]",
            "[data-testid='team-switcher']",
            ".noe-team-switcher",
            ".noe-team",
            ".noe-team__current",
            "select[aria-label*='Team' i]",
            "button[aria-label*='Team' i]",
            "button[aria-label*='Switch team' i]",
            "[role='combobox'][aria-label*='Team' i]",
        ]);
        Assert.NotNull(teamSwitcher);
        string teamText = (await teamSwitcher!.InnerTextAsync()).Trim();
        if (string.IsNullOrWhiteSpace(teamText))
            teamText = (await teamSwitcher.GetAttributeAsync("aria-label"))?.Trim() ?? string.Empty;
        Assert.False(string.IsNullOrWhiteSpace(teamText), "Expected Team Switcher to display the current team.");

        // 3b. 3-Tier Voice Composer shows tier indicator & auto-send toggle.
        await page.Locator(".noe-vcomposer__morebtn").ClickAsync();
        await page.Locator("[data-compact-menu=true]").WaitForAsync();
        ILocator? voiceTierIndicator = await FindFirstVisibleAsync(page,
        [
            "[data-voice-choice=auto]",
            "[data-voice-tier]",
            "[data-testid='voice-tier']",
            ".noe-voice-tier",
            ".noe-voice__tier",
            ".noe-vcomposer__tier",
            "[aria-label*='Voice tier' i]",
            "text=/Tier\\s*[123]|Model\\s*Audio|Browser\\s*(STT|Speech)|HomeLab\\s*STT/i",
        ]);
        Assert.NotNull(voiceTierIndicator);

        ILocator? voiceAutoSendToggle = await FindFirstVisibleAsync(page,
        [
            "[data-compact-menu=true] [role=switch]",
            "[data-voice-auto-send]",
            "[data-testid='voice-auto-send']",
            "input[type='checkbox'][aria-label*='auto-send' i]",
            "input[type='checkbox'][aria-label*='auto send' i]",
            "button[role='switch'][aria-label*='auto-send' i]",
            "button[role='switch'][aria-label*='auto send' i]",
            "label:has-text('Auto-send')",
            "label:has-text('Auto send')",
            "button:has-text('Auto-send')",
        ]);
        Assert.NotNull(voiceAutoSendToggle);
        await page.Locator("[aria-label='Close controls menu']").ClickAsync();

        // 3c. Live Mission Checklist renders with ZERO Kanban columns.
        ILocator? checklist = await FindOrRevealMissionChecklistAsync(page, target);
        Assert.NotNull(checklist);
        await AssertZeroKanbanColumnsAsync(page);

        // 3d. Soul Auto-Capture verification (via composer rule phrasing or Soul pane inspection).
        await VerifySoulAutoCaptureSurfaceAsync(page, target);

        // Capture Home & Fleet & Spend & Settings screenshots before returning to main project view.
        await page.SetViewportSizeAsync(1440, 900);
        Assert.Equal("oled", await page.Locator("html").GetAttributeAsync("data-theme"));
        await GotoAndWaitForBlazorAsync(page, target, "/", tracker);
        await page.WaitForTimeoutAsync(200);
        await CaptureScreenshotIfEnabledAsync(page, "home-1440x900-oled.png");

        await GotoAndWaitForBlazorAsync(page, target, "/fleet", tracker);
        await page.WaitForTimeoutAsync(250);
        await CaptureScreenshotIfEnabledAsync(page, "fleet-1440x900-oled.png");

        await GotoAndWaitForBlazorAsync(page, target, "/settings", tracker);
        await page.WaitForTimeoutAsync(200);
        await CaptureScreenshotIfEnabledAsync(page, "settings-1440x900-oled.png");

        // Return to main project view for clean desktop OLED and mobile visual QA screenshots.
        await GotoAndWaitForBlazorAsync(page, target, DefaultProjectPath, tracker);
        await page.WaitForTimeoutAsync(200);

        await Assertions.Expect(page.Locator("textarea[data-composer-ready]")).ToHaveValueAsync(string.Empty);
        // The previous step may have opened Soul. Restoring it after navigation is intentional.
        if (await page.Locator(".noe-sidepane").IsVisibleAsync())
        {
            await page.GetByRole(AriaRole.Button, new() { Name = "Close side pane", Exact = true }).ClickAsync();
            await Assertions.Expect(page.Locator(".noe-sidepane")).ToBeHiddenAsync();
        }
        await page.GetByRole(AriaRole.Button, new() { Name = "Conversation actions", Exact = true }).ClickAsync();
        await Assertions.Expect(page.Locator(".noe-turn-actions")).ToBeVisibleAsync();
        await page.Keyboard.PressAsync("Escape");
        await Assertions.Expect(page.Locator(".noe-turn-actions")).ToBeHiddenAsync();

        var panels = page.GetByRole(AriaRole.Button, new() { Name = "Open project panel" });
        await panels.ClickAsync();
        var menu = page.Locator("#noe-panel-menu");
        // The panel list is a BbDropdownMenu now, so its entries are menu items rather than buttons.
        await Assertions.Expect(menu.GetByRole(AriaRole.Menuitem)).ToHaveCountAsync(6);
        await menu.GetByRole(AriaRole.Menuitem, new() { Name = "Diffs" }).ClickAsync();
        await Assertions.Expect(page.Locator("#noe-sp-tab-Diffs")).ToHaveAttributeAsync("aria-selected", "true");
        await page.GetByRole(AriaRole.Button, new() { Name = "Close side pane", Exact = true }).ClickAsync();
        await Assertions.Expect(panels).ToBeVisibleAsync();

        // Desktop 1440x900 — OLED theme screenshot.
        await page.SetViewportSizeAsync(1440, 900);
        Assert.Equal("oled", await page.Locator("html").GetAttributeAsync("data-theme"));
        await CaptureScreenshotIfEnabledAsync(page, "desktop-1440x900-oled.png");

        // Mobile 390x844 — verify the document fits the viewport.
        await page.SetViewportSizeAsync(390, 844);
        await page.WaitForTimeoutAsync(200);

        OverflowMeasurement mobileOverflow = await page.EvaluateAsync<OverflowMeasurement>("""
            () => ({
                innerWidth: window.innerWidth,
                docScrollWidth: document.documentElement.scrollWidth,
                bodyScrollWidth: document.body ? document.body.scrollWidth : 0
            })
            """);

        Assert.True(
            mobileOverflow.DocScrollWidth <= mobileOverflow.InnerWidth,
            $"Mobile 390x844 horizontal overflow on documentElement: scrollWidth={mobileOverflow.DocScrollWidth} > innerWidth={mobileOverflow.InnerWidth}.");
        Assert.True(
            mobileOverflow.BodyScrollWidth <= mobileOverflow.InnerWidth,
            $"Mobile 390x844 horizontal overflow on body: scrollWidth={mobileOverflow.BodyScrollWidth} > innerWidth={mobileOverflow.InnerWidth}.");

        await CaptureScreenshotIfEnabledAsync(page, "mobile-390x844-oled.png");

        var projectTools = page.GetByRole(AriaRole.Button, new() { Name = "Project tools", Exact = true });
        await projectTools.ClickAsync();
        await page.Locator("#noe-chat-mobile-tools").GetByRole(AriaRole.Button, new() { Name = "Find in conversation" }).ClickAsync();
        await Assertions.Expect(page.Locator(".noe-chat-find__input")).ToBeVisibleAsync();
        await page.Locator("[data-chat-action=find-close]").ClickAsync();
        await projectTools.ClickAsync();
        await page.Locator("#noe-chat-mobile-tools").GetByRole(AriaRole.Button, new() { Name = "Code", Exact = true }).ClickAsync();
        await page.Locator(".noe-sidepane[data-open='true'][data-tab='code']").WaitForAsync();
        await AssertPageFitsAsync(page);
        await CaptureScreenshotIfEnabledAsync(page, "mobile-editor-390x844.png");
        await page.GetByRole(AriaRole.Button, new() { Name = "Close side pane", Exact = true }).ClickAsync();
        await page.Locator(".noe-sidepane").WaitForAsync(new() { State = WaitForSelectorState.Hidden });

        Assert.Empty(tracker.ForbiddenDatastarRequests);
        tracker.AssertNoClientErrors();
    }

    [PlaywrightFact]
    public async Task ClaimedInboxItem_OpensConversationAndWorkerTree()
    {
        await using BrowserTestTarget target = await BrowserTestTarget.StartAsync();
        using IPlaywright playwright = await Playwright.CreateAsync();
        await using IBrowser browser = await LaunchChromiumAsync(playwright);
        var page = await browser.NewPageAsync(new() { ViewportSize = new() { Width = 1440, Height = 900 } });
        using var tracker = new BrowserSessionTracker(page);
        await GotoAndWaitForBlazorAsync(page, target, "/", tracker);
        await page.Locator(".noe-needscard[data-kind=decision]:has(.noe-needscard__claimed) a.noe-needscard__project").ClickAsync();
        await page.WaitForURLAsync("**/p/noe");
        var worker = page.Locator(".noe-thread-row a[href='/p/noe/t/agt-02']");
        await worker.ClickAsync();
        await Assertions.Expect(worker).ToHaveAttributeAsync("aria-current", "page");
        var inspector = page.Locator(".noe-agent");
        await Assertions.Expect(inspector).ToHaveAttributeAsync("data-thread-id", "agt-02");
        await page.Keyboard.PressAsync("Alt+j");
        await Assertions.Expect(inspector).ToHaveAttributeAsync("data-thread-id", "agt-03");
        await page.Keyboard.PressAsync("Alt+k");
        await Assertions.Expect(inspector).ToHaveAttributeAsync("data-thread-id", "agt-02");
        await page.Keyboard.PressAsync("Alt+Shift+Digit3");
        await Assertions.Expect(inspector).ToHaveAttributeAsync("data-thread-id", "agt-04");
        await page.Keyboard.PressAsync("Alt+m");
        await Assertions.Expect(page.Locator(".noe-sidepane")).ToHaveAttributeAsync("data-expanded", "true");
        await page.Keyboard.PressAsync("Alt+b");
        await page.WaitForURLAsync("**/p/noe");
        await Assertions.Expect(page.Locator(".noe-sidepane")).ToHaveCountAsync(0);
        await page.Keyboard.PressAsync("Alt+b");
        await Assertions.Expect(page.Locator("#noe-sp-tab-Workers")).ToHaveAttributeAsync("aria-selected", "true");
    }

    [PlaywrightFact]
    public async Task NavigationBeforeHydration_DoesNotRestoreTheStaleInbox()
    {
        await using BrowserTestTarget target = await BrowserTestTarget.StartAsync();
        using IPlaywright playwright = await Playwright.CreateAsync();
        await using IBrowser browser = await LaunchChromiumAsync(playwright);
        var page = await browser.NewPageAsync();
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await page.RouteAsync("**/_blazor/negotiate*", async route =>
        {
            await gate.Task;
            await route.ContinueAsync();
        });
        try
        {
            await page.GotoAsync(target.Url("/"), new() { WaitUntil = WaitUntilState.DOMContentLoaded });
            await Assertions.Expect(page.Locator("body")).ToHaveAttributeAsync("data-enhance-nav", "false");
            await page.Locator($"a.noe-rail-row[href='{DefaultProjectPath}']").ClickAsync();
        }
        finally { gate.TrySetResult(); }
        await Assertions.Expect(page.Locator("textarea[data-composer-ready]")).ToBeVisibleAsync();
        Assert.Equal(DefaultProjectPath, new Uri(page.Url).AbsolutePath);
    }

    [PlaywrightFact]
    public async Task BotModel_ChangesInPlaceOnDesktopAndMobile()
    {
        await using BrowserTestTarget target = await BrowserTestTarget.StartAsync();
        using IPlaywright playwright = await Playwright.CreateAsync();
        await using IBrowser browser = await LaunchChromiumAsync(playwright);
        foreach (var (width, height) in new[] { (1440, 900), (390, 844) })
        {
            await using var context = await browser.NewContextAsync(new()
            {
                ViewportSize = new ViewportSize { Width = width, Height = height }
            });
            var page = await context.NewPageAsync();
            using var tracker = new BrowserSessionTracker(page);
            await GotoAndWaitForBlazorAsync(page, target, DefaultProjectPath, tracker);
            var field = page.Locator(".noe-vcomposer__input[data-composer-ready]");
            await field.FillAsync("Keep this draft across model changes");
            var reply = page.GetByRole(AriaRole.Button, new() { Name = "Reply to decision" }).First;
            await reply.ClickAsync();
            await Assertions.Expect(field).ToBeHiddenAsync();
            await page.Locator("#noe-decision-text").FillAsync("Separate answer");
            await page.GetByRole(AriaRole.Button, new() { Name = "Cancel reply" }).ClickAsync();
            await Assertions.Expect(field).ToHaveValueAsync("Keep this draft across model changes");
            var picker = page.Locator(".noe-vcomposer__modelbtn");
            if (width == 1440)
                await field.PressAsync("Control+Shift+m");
            else
                await picker.ClickAsync();
            var menu = page.Locator(".noe-vcomposer__popover--model");
            await Assertions.Expect(menu).ToBeVisibleAsync();
            await CaptureScreenshotIfEnabledAsync(page, $"model-picker-{width}x{height}.png");
            var search = menu.GetByRole(AriaRole.Searchbox);
            if (width == 390)
            {
                await page.SetViewportSizeAsync(width, 380);
                await Assertions.Expect(menu).ToBeInViewportAsync(new() { Ratio = 0.99f });
            }
            await search.FillAsync("anthropic opus");
            await Assertions.Expect(menu.Locator("[data-model]:visible")).ToHaveCountAsync(1);
            if (width == 1440)
            {
                await search.PressAsync("Enter");
                await Assertions.Expect(field).ToBeFocusedAsync();
            }
            else
            {
                await menu.Locator("[data-model]:visible").ClickAsync();
                await page.SetViewportSizeAsync(width, height);
            }
            await Assertions.Expect(menu).ToBeHiddenAsync();
            await Assertions.Expect(picker).ToContainTextAsync("Opus");
            await page.GetByRole(AriaRole.Button, new() { Name = "Undo bot model change" }).ClickAsync();
            await Assertions.Expect(picker).ToContainTextAsync("GPT");
            await picker.ClickAsync();
            await menu.Locator("[data-model-filter='provider:anthropic']").ClickAsync();
            await menu.Locator("[data-provider=anthropic]").ClickAsync();
            await Assertions.Expect(picker).ToContainTextAsync("Opus");
            await Assertions.Expect(field).ToHaveValueAsync("Keep this draft across model changes");
            await picker.ClickAsync();
            if (width == 1440)
                await menu.Locator("button[data-effort=medium]").PressAsync("ArrowRight");
            else
                await menu.Locator("button[data-effort=high]").ClickAsync();
            await Assertions.Expect(picker).ToHaveAttributeAsync("data-effort", "high");
            await menu.Locator("[data-workspace-default]").ClickAsync();
            await Assertions.Expect(menu).ToBeHiddenAsync();
            await Assertions.Expect(picker).ToContainTextAsync("GPT");
            if (width == 390)
            {
                await reply.ClickAsync();
                await page.Locator("#noe-decision-text").FillAsync("Use whichever threshold comes first.");
                await page.GetByRole(AriaRole.Button, new() { Name = "Send answer" }).ClickAsync();
                await Assertions.Expect(reply).ToHaveCountAsync(0);
                await Assertions.Expect(field).ToBeVisibleAsync();
                await Assertions.Expect(field).ToHaveValueAsync("Keep this draft across model changes");
            }
            await AssertPageFitsAsync(page);
            await field.FillAsync("");
        }
    }

    [PlaywrightFact]
    public async Task InboxAndSettingsSections_AreUsableOnDesktopAndMobile()
    {
        await using BrowserTestTarget target = await BrowserTestTarget.StartAsync();
        using IPlaywright playwright = await Playwright.CreateAsync();
        await using IBrowser browser = await LaunchChromiumAsync(playwright);

        string[] settings = ["team", "voice", "repositories", "reviews", "vault", "skills", "mcp", "members", "fleet",
            "sandboxes", "recoverability", "events", "analytics", "audit", "onboarding"];
        string[] operations = ["sandboxes", "recoverability", "events", "analytics", "audit", "onboarding"];

        foreach (var (width, height) in new[] { (1440, 900), (390, 844) })
        {
            await using IBrowserContext context = await browser.NewContextAsync(new BrowserNewContextOptions
            {
                ViewportSize = new ViewportSize { Width = width, Height = height },
            });
            await context.AddCookiesAsync([new Microsoft.Playwright.Cookie { Name = "noe-theme", Value = "light", Url = target.Url("/") }]);
            await context.AddInitScriptAsync("localStorage.setItem('noe-theme', 'light');");
            IPage page = await context.NewPageAsync();
            using var tracker = new BrowserSessionTracker(page);
            page.SetDefaultTimeout((float)DefaultTimeout.TotalMilliseconds);

            await GotoAndWaitForBlazorAsync(page, target, "/", tracker);
            await AssertPageFitsAsync(page);
            Assert.True(await page.Locator(".noe-home").EvaluateAsync<bool>("""
                inbox => {
                    const main = inbox.closest(".noe-app__main");
                    return main !== null && Math.abs(inbox.getBoundingClientRect().width - main.clientWidth) <= 1;
                }
                """), $"The inbox should fill its content pane at {width}px.");
            var decision = page.Locator(".noe-needscard[data-kind=decision]").First;
            var answer = decision.GetByRole(AriaRole.Textbox, new() { Name = "Your answer" });
            await Assertions.Expect(answer).ToBeHiddenAsync();
            await decision.GetByRole(AriaRole.Button, new() { Name = "Reply", Exact = true }).ClickAsync();
            var send = decision.GetByRole(AriaRole.Button, new() { Name = "Send answer" });
            await Assertions.Expect(send).ToBeDisabledAsync();
            await answer.FillAsync("A draft answer");
            await Assertions.Expect(send).ToBeEnabledAsync();
            await decision.GetByRole(AriaRole.Button, new() { Name = "Hide reply" }).ClickAsync();
            await Assertions.Expect(answer).ToBeHiddenAsync();
            await decision.GetByRole(AriaRole.Button, new() { Name = "Continue reply" }).ClickAsync();
            await Assertions.Expect(answer).ToHaveValueAsync("A draft answer");
            await decision.GetByRole(AriaRole.Button, new() { Name = "Hide reply" }).ClickAsync();
            await Assertions.Expect(page.Locator(".noe-needscard[data-kind=approval], .noe-needscard[data-kind=policy]")).ToHaveCountAsync(0);
            await Assertions.Expect(decision).ToHaveCSSAsync("opacity", "1");
            await CaptureScreenshotIfEnabledAsync(page, $"inbox-{width}x{height}.png");
            if (width == 390)
                await page.GetByRole(AriaRole.Button, new() { Name = "Open navigation", Exact = true }).ClickAsync();
            await page.GetByRole(AriaRole.Link, new() { Name = "Settings", Exact = true }).ClickAsync();
            await Assertions.Expect(page.GetByRole(AriaRole.Heading, new() { Name = "Settings", Exact = true })).ToBeVisibleAsync();

            foreach (string section in settings)
            {
                if (width == 390)
                {
                    await page.GetByRole(AriaRole.Button, new() { NameRegex = new System.Text.RegularExpressions.Regex("Show all [0-9]+ settings sections") }).ClickAsync();
                    if (section == "events")
                    {
                        await Assertions.Expect(page.Locator(".noe-settings-sheet")).ToHaveCSSAsync("opacity", "1");
                        await CaptureScreenshotIfEnabledAsync(page, "all-settings-390x844.png");
                    }
                }
                // Phones pick sections from the bottom sheet; wider screens use the rail.
                var picker = page.GetByRole(AriaRole.Navigation, new() { Name = width == 390 ? "All settings sections" : "Settings sections", Exact = true });
                var tab = picker.Locator($"a[href='/settings/{section}']");
                if (width == 390)
                    await Assertions.Expect(tab).ToBeInViewportAsync(new() { Ratio = 0.95f });
                await tab.ClickAsync();
                await Assertions.Expect(page.Locator($"#noe-settings-sections a[href='/settings/{section}']")).ToHaveAttributeAsync("aria-current", "page");
                if (width == 390)
                    await Assertions.Expect(page.Locator(".noe-settings-sheet")).ToHaveCountAsync(0);
                await page.WaitForURLAsync($"**/settings/{section}");
                if (section == "analytics")
                {
                    var chart = page.Locator(".noe-cost");
                    await chart.Locator("summary").ClickAsync();
                    Assert.True(await chart.Locator("tbody tr").CountAsync() > 0);
                    await chart.Locator("summary").ClickAsync();
                }
                if (operations.Contains(section))
                    await AssertOperationsLoadedAsync(page, section);
                await AssertPageFitsAsync(page);
                if (section is "team" or "analytics" or "events" or "audit" or "fleet")
                {
                    await page.Mouse.MoveAsync(1, 1);
                    await page.EvaluateAsync("() => Promise.all(document.getAnimations().filter(a => a.timeline === document.timeline && a.effect?.getTiming().iterations === 1).map(a => a.finished.catch(() => {})))");
                    await CaptureScreenshotIfEnabledAsync(page, $"settings-{section}-{width}x{height}.png");
                }
                if (section == "events")
                    await Assertions.Expect(page.Locator(".noe-ops tbody")).ToContainTextAsync("Inactive · needs approval");
                if (width == 390 && section == "events")
                    Assert.True(await page.Locator(".noe-ops .noe-table-wrap").EvaluateAsync<bool>("e => e.scrollWidth <= e.clientWidth + 1"));
                if (section == "audit")
                {
                    var audit = page.GetByRole(AriaRole.Region, new() { Name = "Workspace audit activity" });
                    await Assertions.Expect(audit.Locator(".audit-entry").First).ToBeVisibleAsync();
                    var search = audit.GetByRole(AriaRole.Searchbox, new() { Name = "Search audit log" });
                    await search.FillAsync("unlikely-audit-search-01234");
                    await Assertions.Expect(audit.GetByText("No entries match these filters.")).ToBeVisibleAsync();
                    await audit.GetByRole(AriaRole.Button, new() { Name = "Clear filters" }).ClickAsync();
                    await Assertions.Expect(search).ToHaveValueAsync("");
                    var entry = audit.Locator(".audit-entry").First;
                    var actor = entry.Locator(".audit-actor");
                    await Assertions.Expect(actor).ToBeVisibleAsync();
                    Assert.True(await actor.EvaluateAsync<bool>("e => e.scrollWidth <= e.clientWidth + 1"));
                    await entry.Locator("summary").ClickAsync();
                    await Assertions.Expect(entry.GetByText("Action key")).ToBeVisibleAsync();
                    Assert.True(await audit.EvaluateAsync<bool>("e => e.scrollWidth <= e.clientWidth + 1"));
                }
                if (section == "team")
                {
                    var providers = page.Locator(".noe-providers");
                    await Assertions.Expect(providers.Locator("button")).ToHaveCountAsync(10);
                    await Assertions.Expect(providers.Locator("[data-provider=opencode]")).ToBeVisibleAsync();
                    await Assertions.Expect(providers.Locator("img[src^='/icons/providers/']:visible")).ToHaveCountAsync(4);
                    await Assertions.Expect(providers.Locator("[data-provider=antigravity]")).ToBeVisibleAsync();
                    var apiOptions = page.Locator("details.noe-models-options").Filter(new() { HasText = "Connect with an API key" });
                    await apiOptions.Locator("summary").ClickAsync();
                    await providers.GetByRole(AriaRole.Button, new() { Name = "OpenAI", Exact = true }).ClickAsync();
                    var form = page.Locator(".noe-connect");
                    await form.Locator("input[type=password]").FillAsync("fake-not-a-credential");
                    await form.GetByRole(AriaRole.Button, new() { Name = "Back" }).ClickAsync();
                    await apiOptions.Locator("summary").ClickAsync();
                    await providers.GetByRole(AriaRole.Button, new() { Name = "Custom endpoint" }).ClickAsync();
                    await Assertions.Expect(form.Locator("input[type=password]")).ToHaveValueAsync("");
                    await Assertions.Expect(form.Locator("input[type=url]")).ToBeVisibleAsync();
                    await AssertPageFitsAsync(page);
                    await form.GetByRole(AriaRole.Button, new() { Name = "Back" }).ClickAsync();
                }
            }

            foreach (string route in operations)
            {
                await GotoAndWaitForBlazorAsync(page, target, "/" + route, tracker);
                await AssertOperationsLoadedAsync(page, route);
                await AssertPageFitsAsync(page);
            }

            foreach (var (route, heading) in new[]
            {
                ("/fleet", "Fleet & Spend"),
                (DefaultProjectPath, "Noe Bot"),
                ("/not-found", "Page not found"),
            })
            {
                await GotoAndWaitForBlazorAsync(page, target, route, tracker);
                await Assertions.Expect(page.GetByRole(AriaRole.Heading, new() { Name = heading, Exact = true })).ToHaveCountAsync(1);
                await AssertPageFitsAsync(page);
            }

            tracker.AssertNoClientErrors();
        }
    }

    [PlaywrightFact]
    public async Task SharedLimits_ShowPacingScheduleAndAgenda_OnDesktopAndMobile()
    {
        await using BrowserTestTarget target = await BrowserTestTarget.StartAsync();
        using IPlaywright playwright = await Playwright.CreateAsync();
        await using IBrowser browser = await LaunchChromiumAsync(playwright);

        foreach (var (width, height) in new[] { (1440, 900), (390, 844) })
        {
            await using IBrowserContext context = await browser.NewContextAsync(new BrowserNewContextOptions
            {
                ViewportSize = new ViewportSize { Width = width, Height = height },
            });
            IPage page = await context.NewPageAsync();
            using var tracker = new BrowserSessionTracker(page);
            page.SetDefaultTimeout((float)DefaultTimeout.TotalMilliseconds);
            var missing = new System.Collections.Concurrent.ConcurrentQueue<string>();
            page.Response += (_, response) => { if (response.Status >= 400) missing.Enqueue($"{response.Status} {response.Url}"); };

            await GotoAndWaitForBlazorAsync(page, target, "/settings/analytics", tracker);
            await page.Locator("body[data-noe-interactive]").WaitForAsync();
            ILocator limits = page.Locator(".noe-quota");
            await Assertions.Expect(limits.GetByRole(AriaRole.Heading, new() { Name = "Shared account limits" })).ToBeVisibleAsync();
            await Assertions.Expect(limits.GetByText("Use next", new() { Exact = true })).ToBeVisibleAsync();
            await Assertions.Expect(limits.GetByText("Shift suggested", new() { Exact = true })).ToBeVisibleAsync();
            await Assertions.Expect(limits.Locator(".noe-quota__pace-badge", new() { HasText = "USE LESS" })).ToBeVisibleAsync();
            Assert.True(await limits.Locator(".noe-quota__tick").CountAsync() >= 4);
            await Assertions.Expect(limits.GetByRole(AriaRole.Region, new() { Name = "Antigravity limits" })).ToBeVisibleAsync();
            await Assertions.Expect(limits.Locator(".noe-quota__note[data-kind='reset']")).ToHaveCountAsync(2);
            await AssertPageFitsAsync(page);
            await limits.Locator(".noe-quota__matrix").ScrollIntoViewIfNeededAsync();
            await CaptureScreenshotIfEnabledAsync(page, $"limits-overview-{width}x{height}.png");

            await limits.GetByRole(AriaRole.Button, new() { Name = "Show details for Claude · Opus" }).ClickAsync();
            await Assertions.Expect(limits.GetByText("Pacing analysis", new() { Exact = true })).ToBeVisibleAsync();
            await AssertPageFitsAsync(page);

            await limits.GetByRole(AriaRole.Button, new() { Name = "Reset schedule", Exact = true }).ClickAsync();
            await Assertions.Expect(limits.GetByRole(AriaRole.Heading, new() { Name = "Reset schedule and quota windows" })).ToBeVisibleAsync();
            if (width >= 1024)
            {
                await Assertions.Expect(limits.Locator(".noe-quota__timeline")).ToBeVisibleAsync();
                await Assertions.Expect(limits.Locator(".noe-quota__exhaust")).ToHaveCountAsync(1);
                await Assertions.Expect(limits.Locator(".noe-quota__agenda")).ToBeHiddenAsync();
            }
            else
            {
                await Assertions.Expect(limits.Locator(".noe-quota__timeline")).ToBeHiddenAsync();
                await Assertions.Expect(limits.Locator(".noe-quota__agenda-item")).ToHaveCountAsync(4);
                await Assertions.Expect(limits.Locator(".noe-quota__agenda-alert")).ToHaveCountAsync(1);
            }
            await AssertPageFitsAsync(page);
            await limits.Locator(".noe-quota__schedule").ScrollIntoViewIfNeededAsync();
            await CaptureScreenshotIfEnabledAsync(page, $"limits-schedule-{width}x{height}.png");

            await limits.GetByRole(AriaRole.Button, new() { Name = "Session (5h)", Exact = true }).ClickAsync();
            await Assertions.Expect(limits.GetByText("three days", new() { Exact = false })).ToBeVisibleAsync();
            await limits.GetByRole(AriaRole.Button, new() { Name = "Overview", Exact = true }).ClickAsync();
            await Assertions.Expect(limits.Locator(".noe-quota__headline-sub", new() { HasText = "5h left" }).First).ToBeVisibleAsync();

            Assert.True(missing.IsEmpty, string.Join(", ", missing));
            tracker.AssertNoClientErrors();
        }
    }

    private static async Task AssertOperationsLoadedAsync(IPage page, string section)
    {
        ILocator operations = page.Locator($".noe-ops[data-section='{section}']");
        await Assertions.Expect(operations).ToBeVisibleAsync();
        await Assertions.Expect(operations.GetByText($"Loading {section}…", new() { Exact = true })).ToHaveCountAsync(0);
        // Sample data may raise its own warnings; only the load failure is a problem here.
        await Assertions.Expect(operations.Locator(".noe-ops__retry")).ToHaveCountAsync(0);
    }

    private static async Task AssertPageFitsAsync(IPage page)
    {
        await Assertions.Expect(page.Locator("main")).ToBeVisibleAsync();
        Assert.Equal("oled", await page.Locator("html").GetAttributeAsync("data-theme"));
        bool fits = await page.EvaluateAsync<bool>("""
            () => document.documentElement.scrollWidth <= innerWidth && document.body.scrollWidth <= innerWidth
            """);
        Assert.True(fits, $"Horizontal overflow at {page.Url} ({page.ViewportSize?.Width}px).");
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    private static Task<IBrowser> LaunchChromiumAsync(IPlaywright playwright)
    {
        var options = new BrowserTypeLaunchOptions { Headless = true };
        string? discovered = PlaywrightFactAttribute.FindChromiumExecutable();
        if (!string.IsNullOrWhiteSpace(discovered))
            options.ExecutablePath = discovered;

        return playwright.Chromium.LaunchAsync(options);
    }

    private static async Task GotoAndWaitForBlazorAsync(
        IPage page,
        BrowserTestTarget target,
        string relativePath,
        BrowserSessionTracker tracker)
    {
        IResponse? response = await page.GotoAsync(
            target.Url(relativePath),
            new PageGotoOptions
            {
                WaitUntil = WaitUntilState.Load,
                Timeout = (float)NavigationTimeout.TotalMilliseconds,
            });

        Assert.NotNull(response);
        Assert.Equal(200, response!.Status);
        await tracker.WaitForBlazorSignalRAsync(DefaultTimeout);
        // The socket opens before the prerendered markup is live; clicks made in between are lost.
        await page.Locator("body[data-noe-interactive]").WaitForAsync(new() { Timeout = (float)DefaultTimeout.TotalMilliseconds });
    }

    private static async Task AssertPngAssetAsync(HttpClient httpClient, string iconSrc)
    {
        using HttpResponseMessage resp = await httpClient.GetAsync(iconSrc);
        Assert.True(resp.StatusCode == HttpStatusCode.OK, $"Expected GET {iconSrc} to return 200, got {(int)resp.StatusCode}.");

        string mediaType = resp.Content.Headers.ContentType?.MediaType ?? string.Empty;
        Assert.Equal("image/png", mediaType);

        byte[] bytes = await resp.Content.ReadAsByteArrayAsync();
        Assert.True(bytes.Length >= 8, $"PNG icon {iconSrc} is unexpectedly empty.");
        Assert.Equal((byte)0x89, bytes[0]);
        Assert.Equal((byte)0x50, bytes[1]);
        Assert.Equal((byte)0x4E, bytes[2]);
        Assert.Equal((byte)0x47, bytes[3]);
    }

    private static async Task<bool> TryOpenMonacoEditorAsync(
        IPage page,
        BrowserTestTarget target,
        IReadOnlyList<string> triggerSelectors,
        IReadOnlyList<string> candidatePaths)
    {
        foreach (string selector in triggerSelectors)
        {
            ILocator trigger = page.Locator(selector).First;
            if (await trigger.CountAsync() > 0 && await trigger.IsVisibleAsync())
            {
                await trigger.ClickAsync();
                await page.WaitForTimeoutAsync(350);
                if (await WaitForMonacoVisibleAsync(page, TimeSpan.FromSeconds(8)))
                    return true;
            }
        }

        foreach (string path in candidatePaths)
        {
            IResponse? resp = await page.GotoAsync(
                target.Url(path),
                new PageGotoOptions
                {
                    WaitUntil = WaitUntilState.Load,
                    Timeout = (float)NavigationTimeout.TotalMilliseconds,
                });

            if (resp is { Status: >= 200 and < 400 } && await WaitForMonacoVisibleAsync(page, TimeSpan.FromSeconds(6)))
                return true;
        }

        // Restore the project page if candidate sub-paths returned 404 so subsequent pane triggers stay on /p/noe.
        await page.GotoAsync(target.Url(DefaultProjectPath), new PageGotoOptions
        {
            WaitUntil = WaitUntilState.Load,
            Timeout = (float)NavigationTimeout.TotalMilliseconds,
        });
        return await WaitForMonacoVisibleAsync(page, TimeSpan.FromSeconds(2));
    }

    private static async Task<bool> WaitForMonacoVisibleAsync(IPage page, TimeSpan timeout)
    {
        try
        {
            await page.Locator(".monaco-editor").First.WaitForAsync(new LocatorWaitForOptions
            {
                State = WaitForSelectorState.Visible,
                Timeout = (float)timeout.TotalMilliseconds,
            });
            return true;
        }
        catch (TimeoutException)
        {
            return false;
        }
    }

    private static async Task AssertMonacoMountedWithJetBrainsMonoAsync(IPage page)
    {
        ILocator editor = page.Locator(".monaco-editor").First;
        await editor.WaitForAsync(new LocatorWaitForOptions
        {
            State = WaitForSelectorState.Visible,
            Timeout = 8000,
        });
        Assert.True(await editor.IsVisibleAsync(), "Expected .monaco-editor to be visible.");

        string fontFamily = await page.EvaluateAsync<string>("""
            async () => {
                if (document.fonts && document.fonts.ready) {
                    await document.fonts.ready;
                }
                const target = document.querySelector('.monaco-editor .view-lines')
                    || document.querySelector('.monaco-editor');
                return target ? getComputedStyle(target).fontFamily : '';
            }
            """);

        Assert.Contains("JetBrains Mono", fontFamily, StringComparison.OrdinalIgnoreCase);
    }

    private static async Task<MonacoTokenReport> InspectMonacoTokensAsync(IPage page, string expectedLanguage)
    {
        try
        {
            await page.Locator(".monaco-editor .view-lines span[class*='mtk']").First.WaitForAsync(new LocatorWaitForOptions
            {
                State = WaitForSelectorState.Attached,
                Timeout = 5000,
            });
        }
        catch (TimeoutException)
        {
            return new MonacoTokenReport(0, 0, string.Empty);
        }

        return await page.EvaluateAsync<MonacoTokenReport>("""
            (expectedLang) => {
                const spans = document.querySelectorAll('.monaco-editor .view-lines span[class*="mtk"]');
                const classes = new Set();
                for (const span of spans) {
                    for (const cls of span.classList) {
                        if (/^mtk\d+$/.test(cls)) classes.add(cls);
                    }
                }
                let language = '';
                const monacoApi = globalThis.monaco;
                if (monacoApi?.editor?.getModels) {
                    const models = monacoApi.editor.getModels();
                    const matched = models.find(m => m.getLanguageId && m.getLanguageId() === expectedLang) || models[0];
                    if (matched && matched.getLanguageId) {
                        language = matched.getLanguageId();
                    }
                }
                return { spanCount: spans.length, distinctTokenClasses: classes.size, language };
            }
            """, expectedLanguage);
    }

    private static async Task<MonacoTokenReport> VerifyMonacoLanguageTokenizationAsync(
        IPage page,
        string languageId,
        string sampleCode)
    {
        return await page.EvaluateAsync<MonacoTokenReport>("""
            async ([lang, code]) => {
                const monacoApi = globalThis.monaco;
                if (!monacoApi?.editor) {
                    return { spanCount: 0, distinctTokenClasses: 0, language: '' };
                }

                // Prefer updating an existing mounted model so we observe live .monaco-editor DOM spans.
                const models = monacoApi.editor.getModels ? monacoApi.editor.getModels() : [];
                if (models.length > 0 && monacoApi.editor.setModelLanguage) {
                    const model = models[0];
                    monacoApi.editor.setModelLanguage(model, lang);
                    model.setValue(code);
                    await new Promise(resolve => setTimeout(resolve, 250));

                    const spans = document.querySelectorAll('.monaco-editor .view-lines span[class*="mtk"]');
                    const classes = new Set();
                    for (const span of spans) {
                        for (const cls of span.classList) {
                            if (/^mtk\d+$/.test(cls)) classes.add(cls);
                        }
                    }
                    if (spans.length > 0 && classes.size >= 2) {
                        return { spanCount: spans.length, distinctTokenClasses: classes.size, language: lang };
                    }
                }

                if (monacoApi.editor.colorize) {
                    const html = await monacoApi.editor.colorize(code, lang, {});
                    const container = document.createElement('div');
                    container.innerHTML = html;
                    const spans = container.querySelectorAll('span[class*="mtk"]');
                    const classes = new Set();
                    for (const span of spans) {
                        for (const cls of span.classList) {
                            if (/^mtk\d+$/.test(cls)) classes.add(cls);
                        }
                    }
                    return { spanCount: spans.length, distinctTokenClasses: classes.size, language: lang };
                }

                return { spanCount: 0, distinctTokenClasses: 0, language: '' };
            }
            """, new object[] { languageId, sampleCode });
    }

    private static async Task<ILocator?> FindOrRevealMissionChecklistAsync(IPage page, BrowserTestTarget target)
    {
        string[] checklistSelectors =
        [
            "[data-noe-checklist]",
            ".noe-checklist",
            "[data-mission-checklist]",
            "[data-testid='mission-checklist']",
            ".noe-mission-checklist",
            ".noe-missions",
            "[aria-label*='Mission Checklist' i]",
            "[aria-label*='Missions' i]",
            "section:has-text('Up Next')",
        ];

        ILocator? visible = await FindFirstVisibleAsync(page, checklistSelectors);
        if (visible is not null)
            return visible;

        string[] triggers =
        [
            "[data-testid='tab-missions']",
            "[data-tab='missions']",
            "button:has-text('Missions')",
            "a:has-text('Missions')",
            "button:has-text('Checklist')",
            "a:has-text('Checklist')",
            "button:has-text('Workboard')",
            "a:has-text('Workboard')",
        ];

        foreach (string triggerSelector in triggers)
        {
            ILocator trigger = page.Locator(triggerSelector).First;
            if (await trigger.CountAsync() > 0 && await trigger.IsVisibleAsync())
            {
                await trigger.ClickAsync();
                await page.WaitForTimeoutAsync(250);
                visible = await FindFirstVisibleAsync(page, checklistSelectors);
                if (visible is not null)
                    return visible;
            }
        }

        string[] candidatePaths =
        [
            $"{DefaultProjectPath}/missions",
            $"{DefaultProjectPath}/pane/missions",
            $"{DefaultProjectPath}/workboard",
            $"{DefaultProjectPath}/pane/workboard",
        ];

        foreach (string path in candidatePaths)
        {
            IResponse? resp = await page.GotoAsync(
                target.Url(path),
                new PageGotoOptions
                {
                    WaitUntil = WaitUntilState.Load,
                    Timeout = (float)NavigationTimeout.TotalMilliseconds,
                });

            if (resp is { Status: >= 200 and < 400 })
            {
                visible = await FindFirstVisibleAsync(page, checklistSelectors);
                if (visible is not null)
                    return visible;
            }
        }

        return null;
    }

    private static async Task AssertZeroKanbanColumnsAsync(IPage page)
    {
        int kanbanElements = await page.Locator(
            ".kanban, .kanban-board, .kanban-column, .noe-kanban, .noe-kanban-column, [data-kanban], [data-kanban-column], [data-board-column]")
            .CountAsync();
        Assert.Equal(0, kanbanElements);

        bool hasKanbanColumnTriplet = await page.EvaluateAsync<bool>("""
            () => {
                const headings = Array.from(document.querySelectorAll('h1, h2, h3, h4, [role="columnheader"]'))
                    .map(el => (el.textContent || '').trim().toLowerCase());
                const markers = ['backlog', 'to do', 'in progress', 'in review'];
                const hits = markers.filter(m => headings.includes(m));
                return hits.length >= 3;
            }
            """);
        Assert.False(hasKanbanColumnTriplet, "Live Mission Checklist must never render Kanban board columns.");
    }

    private static async Task VerifySoulAutoCaptureSurfaceAsync(IPage page, BrowserTestTarget target)
    {
        // Try sending a standing-rule phrase through the interactive composer when available.
        ILocator? composerInput = await FindFirstVisibleAsync(page,
        [
            "[data-testid='composer-input']",
            ".noe-composer textarea",
            "noe-composer textarea",
            "textarea[placeholder*='Message' i]",
            "textarea[aria-label*='Message' i]",
        ]);

        if (composerInput is not null)
        {
            await composerInput.FillAsync(AutoCapturePrompt);
            await composerInput.PressAsync("Enter");
            await Assertions.Expect(composerInput).ToHaveValueAsync(string.Empty);
        }

        // Check for an auto-capture confirmation banner/badge or open the Soul panel to verify rules UI.
        ILocator? captureIndicator = await FindFirstVisibleAsync(page,
        [
            "[data-soul-autocapture]",
            "[data-testid='soul-autocapture']",
            "[data-soul-rules]",
            "[data-testid='soul-rules']",
            "text=/Auto-captured|Bot Soul|Soul rule|Saved to Soul/i",
        ]);

        if (captureIndicator is not null)
            return;

        // Open the Soul tab/route and confirm the Soul & Rules UI renders cleanly.
        var panels = page.GetByRole(AriaRole.Button, new() { Name = "Open project panel" });
        if (await panels.IsVisibleAsync())
        {
            await panels.ClickAsync();
            await page.GetByRole(AriaRole.Menuitem, new() { Name = "Soul" }).ClickAsync();
            await page.Locator("#noe-sp-tab-Soul").WaitForAsync();
        }
        string[] soulTriggers =
        [
            "#noe-sp-tab-Soul",
            "[data-testid='tab-soul']",
            "[data-tab='soul']",
            "button:has-text('Soul')",
            "a:has-text('Soul')",
            "button:has-text('Bot Soul')",
        ];
        foreach (string selector in soulTriggers)
        {
            ILocator trigger = page.Locator(selector).First;
            if (await trigger.CountAsync() > 0 && await trigger.IsVisibleAsync())
            {
                await trigger.ClickAsync();
                await page.WaitForTimeoutAsync(300);
                break;
            }
        }

        ILocator? soulSurface = await FindFirstVisibleAsync(page,
        [
            "[data-soul-editor]",
            "[data-soul-rules]",
            "[data-soul-autocapture]",
            "[data-testid='soul-panel']",
            "text=/Bot Soul|Auto-capture|Standing Rules|Instructions/i",
        ]);

        if (soulSurface is null)
        {
            await page.GotoAsync(
                target.Url($"{DefaultProjectPath}/soul"),
                new PageGotoOptions
                {
                    WaitUntil = WaitUntilState.Load,
                    Timeout = (float)NavigationTimeout.TotalMilliseconds,
                });

            soulSurface = await FindFirstVisibleAsync(page,
            [
                "[data-soul-editor]",
                "[data-soul-rules]",
                "[data-soul-autocapture]",
                ".monaco-editor",
                "text=/Bot Soul|Auto-capture|Standing Rules|Instructions/i",
            ]);
        }

        Assert.NotNull(soulSurface);
    }

    private static async Task<ILocator?> FindFirstVisibleAsync(IPage page, IReadOnlyList<string> selectors)
    {
        foreach (string selector in selectors)
        {
            ILocator locator = page.Locator(selector).First;
            try
            {
                if (await locator.CountAsync() > 0 && await locator.IsVisibleAsync())
                    return locator;
            }
            catch (PlaywrightException)
            {
                // Ignore unsupported pseudo-selector combinations and continue checking fallbacks.
            }
        }

        return null;
    }

    private static async Task CaptureScreenshotIfEnabledAsync(IPage page, string fileName)
    {
        string? screenshotDir = Environment.GetEnvironmentVariable(ScreenshotDirEnvVar)?.Trim();
        if (string.IsNullOrWhiteSpace(screenshotDir))
            return;

        Directory.CreateDirectory(screenshotDir);
        string destination = Path.Combine(screenshotDir, fileName);
        await page.ScreenshotAsync(new PageScreenshotOptions
        {
            Path = destination,
            Animations = ScreenshotAnimations.Disabled,
            FullPage = false,
            Type = ScreenshotType.Png,
        });
    }

    // -------------------------------------------------------------------------
    // Ephemeral loopback test server / external base URL target
    // -------------------------------------------------------------------------

    private sealed class BrowserTestTarget : IAsyncDisposable
    {
        private readonly WebApplication? _app;
        private readonly string? _tempDataDir;

        private BrowserTestTarget(Uri baseUri, WebApplication? app, string? tempDataDir)
        {
            BaseUri = baseUri;
            _app = app;
            _tempDataDir = tempDataDir;
            HttpClient = new HttpClient { BaseAddress = baseUri, Timeout = DefaultTimeout };
        }

        public Uri BaseUri { get; }
        public HttpClient HttpClient { get; }

        public string Url(string relativePath) => new Uri(BaseUri, relativePath).ToString();

        public static async Task<BrowserTestTarget> StartAsync()
        {
            string? externalBaseUrl = Environment.GetEnvironmentVariable(BaseUrlEnvVar)?.Trim();
            if (!string.IsNullOrWhiteSpace(externalBaseUrl)
                && Uri.TryCreate(externalBaseUrl, UriKind.Absolute, out Uri? externalUri))
            {
                return new BrowserTestTarget(externalUri, app: null, tempDataDir: null);
            }

            string tempDir = NoeServerRunner.CreatePrivateTempDirectory();
            WebApplication? app = null;
            try
            {
                var config = NoeServerRunner.CreateDemoConfig("127.0.0.1", port: 0, tempDir);
                app = NoeServerRunner.BuildDemoApplication(config);
                await app.StartAsync();

                IServerAddressesFeature addresses = app.Services.GetRequiredService<IServer>()
                    .Features.Get<IServerAddressesFeature>()!;
                Uri boundUri = new(addresses.Addresses.Single());
                return new BrowserTestTarget(boundUri, app, tempDir);
            }
            catch
            {
                if (app is not null)
                    await app.DisposeAsync();
                TryDeleteDirectory(tempDir);
                throw;
            }
        }

        public async ValueTask DisposeAsync()
        {
            HttpClient.Dispose();
            if (_app is not null)
            {
                await _app.StopAsync();
                await _app.DisposeAsync();
            }

            if (_tempDataDir is not null)
                TryDeleteDirectory(_tempDataDir);
        }

        private static void TryDeleteDirectory(string path)
        {
            if (!Directory.Exists(path))
                return;

            for (int attempt = 0; attempt < 5; attempt++)
            {
                try
                {
                    Directory.Delete(path, recursive: true);
                    return;
                }
                catch (IOException) when (attempt < 4)
                {
                    Thread.Sleep(25);
                }
                catch (UnauthorizedAccessException) when (attempt < 4)
                {
                    Thread.Sleep(25);
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // Per-page SignalR, network & error telemetry tracker
    // -------------------------------------------------------------------------

    private sealed class BrowserSessionTracker : IDisposable
    {
        private readonly IPage _page;
        private readonly ConcurrentQueue<string> _consoleErrors = new();
        private readonly ConcurrentQueue<string> _pageErrors = new();
        private readonly ConcurrentQueue<string> _forbiddenRequests = new();
        private readonly ConcurrentQueue<string> _webSocketUrls = new();
        private readonly ConcurrentQueue<string> _webSocketErrors = new();
        private readonly TaskCompletionSource _negotiateTcs = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly TaskCompletionSource _blazorWsTcs = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private int _negotiateOk;

        public BrowserSessionTracker(IPage page)
        {
            _page = page;
            _page.Console += OnConsole;
            _page.PageError += OnPageError;
            _page.Request += OnRequest;
            _page.Response += OnResponse;
            _page.WebSocket += OnWebSocket;
        }

        public bool BlazorNegotiateSucceeded => Volatile.Read(ref _negotiateOk) == 1;
        public IReadOnlyList<string> ForbiddenDatastarRequests => [.. _forbiddenRequests];
        public IReadOnlyList<string> WebSocketUrls => [.. _webSocketUrls];
        public IReadOnlyList<string> WebSocketErrors => [.. _webSocketErrors];

        public async Task WaitForBlazorSignalRAsync(TimeSpan timeout)
        {
            using var cts = new CancellationTokenSource(timeout);
            try
            {
                await Task.WhenAll(_negotiateTcs.Task, _blazorWsTcs.Task).WaitAsync(cts.Token);
            }
            catch (OperationCanceledException) when (cts.IsCancellationRequested)
            {
                Assert.Fail(
                    $"Timed out waiting for Blazor Interactive Server SignalR connection. " +
                    $"Negotiate200={BlazorNegotiateSucceeded}, WebSockets=[{string.Join(", ", _webSocketUrls)}], " +
                    $"ConsoleErrors=[{string.Join(" | ", _consoleErrors)}], PageErrors=[{string.Join(" | ", _pageErrors)}].");
            }
        }

        public void AssertNoClientErrors()
        {
            string[] consoleErrors = [.. _consoleErrors];
            string[] pageErrors = [.. _pageErrors];
            Assert.True(consoleErrors.Length == 0,
                $"Expected zero browser console errors, observed: {string.Join(" | ", consoleErrors)}");
            Assert.True(pageErrors.Length == 0,
                $"Expected zero uncaught page errors, observed: {string.Join(" | ", pageErrors)}");
        }

        public void Dispose()
        {
            _page.Console -= OnConsole;
            _page.PageError -= OnPageError;
            _page.Request -= OnRequest;
            _page.Response -= OnResponse;
            _page.WebSocket -= OnWebSocket;
        }

        private void OnConsole(object? sender, IConsoleMessage message)
        {
            if (string.Equals(message.Type, "error", StringComparison.OrdinalIgnoreCase))
                _consoleErrors.Enqueue(message.Text);
        }

        private void OnPageError(object? sender, string error) => _pageErrors.Enqueue(error);

        private void OnRequest(object? sender, IRequest request)
        {
            string url = request.Url;
            if (url.Contains("/sse/app", StringComparison.OrdinalIgnoreCase)
                || url.Contains("datastar", StringComparison.OrdinalIgnoreCase))
            {
                _forbiddenRequests.Enqueue($"{request.Method} {url}");
            }
        }

        private void OnResponse(object? sender, IResponse response)
        {
            if (response.Url.Contains("/_blazor/negotiate", StringComparison.OrdinalIgnoreCase)
                && response.Status == 200)
            {
                Volatile.Write(ref _negotiateOk, 1);
                _negotiateTcs.TrySetResult();
            }
        }

        private void OnWebSocket(object? sender, IWebSocket webSocket)
        {
            string url = webSocket.Url;
            _webSocketUrls.Enqueue(url);
            webSocket.SocketError += (_, err) => _webSocketErrors.Enqueue($"{url}: {err}");

            if (url.Contains("/_blazor", StringComparison.OrdinalIgnoreCase))
                _blazorWsTcs.TrySetResult();
        }
    }

    private sealed class ServiceWorkerProbeResult
    {
        public bool Supported { get; set; }
        public string ScriptUrl { get; set; } = string.Empty;
        public string State { get; set; } = string.Empty;
        public string? Error { get; set; }
    }

    private sealed class MonacoTokenReport
    {
        public MonacoTokenReport() { }
        public MonacoTokenReport(int spanCount, int distinctTokenClasses, string language)
        {
            SpanCount = spanCount;
            DistinctTokenClasses = distinctTokenClasses;
            Language = language;
        }
        public int SpanCount { get; set; }
        public int DistinctTokenClasses { get; set; }
        public string Language { get; set; } = string.Empty;
    }

    private sealed class OverflowMeasurement
    {
        public int InnerWidth { get; set; }
        public int DocScrollWidth { get; set; }
        public int BodyScrollWidth { get; set; }
    }
}
