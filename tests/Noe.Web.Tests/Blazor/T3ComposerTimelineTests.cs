using System.Globalization;
using System.Net;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Web;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using NSubstitute;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor;
using Noe.Web.Blazor.Components;
using Noe.Web.Blazor.State;
using Noe.Web.Projections;

namespace Noe.Web.Tests.Blazor;

/// <summary>
/// Verification suite for Track U2 (T3-COMPOSER-TIMELINE-POLISH):
/// T3 Code floating composer card, interactive Model/Effort picker, compact mobile controls menu (&lt;= 640px),
/// 3-tier voice pipeline, / @ $ quick triggers, BotStream grouped tool accordions, message copy actions,
/// streaming indicator, floating Scroll-to-Latest pill, and t3-motion.css design/motion audit.
/// </summary>
public sealed partial class T3ComposerTimelineTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 19, 14, 0, 0, TimeSpan.Zero);
    private static readonly ViewerContext Viewer = new(SeededIds.UserMario, "Mario Karaziaki", "mario", SeededIds.Workspace, WorkspaceRole.Owner);

    private static readonly string[] BannedVioletNamedColors =
    [
        "violet", "purple", "indigo", "lavender", "magenta", "fuchsia",
        "orchid", "plum", "rebeccapurple", "blueviolet", "darkviolet",
        "mediumpurple", "mediumorchid", "darkorchid", "darkmagenta",
        "mediumslateblue", "slateblue", "darkslateblue", "thistle"
    ];

    // ------------------------------------------------------------------ VoiceComposer tests

    [Fact]
    public async Task VoiceComposer_RendersFloatingCard_ThreeTierVoice_AndSendOrStopAction()
    {
        var caps = new VoiceCapabilitiesDto(true, "openai", "gpt-5.5-audio", true, "whisper-large-v3", 10_000_000, ["audio/webm"], VoiceInputTier.ModelAudio);

        var idleHtml = await RenderIsolatedAsync<VoiceComposer>(new Dictionary<string, object?>
        {
            ["Capabilities"] = caps,
            ["BrowserSttAvailable"] = true
        });
        var idleText = Text(idleHtml);

        AssertClean(idleHtml);
        Assert.Contains("data-composer-surface=\"floating\"", idleHtml, StringComparison.Ordinal);
        Assert.Contains("class=\"noe-vcomposer__box\"", idleHtml, StringComparison.Ordinal);
        // BbTextarea (auto-growing) and a round BbButton send action with its keyboard hint.
        Assert.Matches(new Regex("<textarea [^>]*class=\"[^\"]*\\bnoe-vcomposer__input\\b[^\"]*\"[^>]*data-slot=\"textarea-control\""), idleHtml);
        Assert.Matches(new Regex("class=\"[^\"]*\\bnoe-vcomposer__send\\b[^\"]*\"[^>]*data-action=\"send\""), idleHtml);
        Assert.Contains("aria-label=\"Send (Enter)\"", idleHtml, StringComparison.Ordinal);
        Assert.Contains("data-compact-menu-trigger=\"true\"", idleHtml, StringComparison.Ordinal);
        Assert.Contains(">Model voice</span>", idleHtml, StringComparison.Ordinal);
        // Effort shows as "· Medium" on desktop and the short "Med" in narrow columns.
        Assert.Matches(new Regex("noe-vcomposer__effortsep\"[^>]*>· </span><span class=\"noe-vcomposer__effortfull\">Medium</span><span class=\"noe-vcomposer__effortshort\"[^>]*>Med</span>"), idleText);
        // Icon-led toolbar: attach paperclip, commands square-slash, Build hammer, more ellipsis, mic, send arrow-up,
        // and effort as gauge bars (Medium = level 2 of 4).
        foreach (var icon in new[] { "paperclip", "square-slash", "hammer", "ellipsis", "mic", "chevron-down" })
            Assert.Contains($"data-icon=\"{icon}\"", idleHtml, StringComparison.Ordinal);
        Assert.Contains("#icon-arrow-up", idleHtml, StringComparison.Ordinal);
        Assert.Contains("class=\"noe-effort-gauge\" data-level=\"2\"", idleHtml, StringComparison.Ordinal);

        // Strict 1 -> 2 -> 3 voice pipeline order preserved.
        var modelIdx = idleText.IndexOf("Model Audio", StringComparison.Ordinal);
        var browserIdx = idleText.IndexOf("Browser STT", StringComparison.Ordinal);
        var proxyIdx = idleText.IndexOf("HomeLab Proxy", StringComparison.Ordinal);
        Assert.True(modelIdx >= 0 && modelIdx < browserIdx && browserIdx < proxyIdx);
        Assert.Contains("Auto-send voice", idleText, StringComparison.Ordinal);

        // When streaming with empty draft, primary circular action flips to Stop.
        var streamingHtml = await RenderIsolatedAsync<VoiceComposer>(new Dictionary<string, object?>
        {
            ["Capabilities"] = caps,
            ["BrowserSttAvailable"] = true,
            ["IsStreamingOverride"] = true
        });
        AssertClean(streamingHtml);
        Assert.Contains("data-streaming=\"true\"", streamingHtml, StringComparison.Ordinal);
        Assert.Contains("data-action=\"stop\"", streamingHtml, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Stop generation\"", streamingHtml, StringComparison.Ordinal);
        Assert.Matches(new Regex("data-action=\"stop\"[\\s\\S]*?#icon-square"), streamingHtml);
    }

    [Fact]
    public async Task VoiceComposer_RendersInteractiveModelAndEffortPicker()
    {
        await using var provider = CreateStateProvider();
        var state = provider.GetRequiredService<NoeAppState>();
        await state.FocusProjectAsync("noe");

        var html = await RenderAsync<VoiceComposer>(provider, new Dictionary<string, object?>
        {
            ["PickerInitiallyOpen"] = true,
            ["DefaultEffort"] = "High"
        });
        var text = Text(html);

        AssertClean(html);
        Assert.Contains("noe-vcomposer__popover--model", html, StringComparison.Ordinal);
        Assert.Contains("role=\"dialog\" aria-label=\"Model and reasoning effort\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Find a model\"", html, StringComparison.Ordinal);
        Assert.Contains("role=\"radiogroup\" aria-label=\"Reasoning effort\"", html, StringComparison.Ordinal);
        foreach (var level in new[] { "Low", "Medium", "High", "XHigh" })
            Assert.Contains($"data-effort=\"{level.ToLowerInvariant()}\"", html, StringComparison.Ordinal);
        Assert.Contains("data-effort=\"high\"", html, StringComparison.Ordinal);
        Assert.Contains("data-icon=\"brain\"", html, StringComparison.Ordinal);
        for (var level = 1; level <= 4; level++)
            Assert.Contains($"class=\"noe-effort-gauge\" data-level=\"{level}\"", html, StringComparison.Ordinal);
        Assert.Contains("data-cap=\"audio\"", html, StringComparison.Ordinal);
        Assert.Contains("#icon-search", html, StringComparison.Ordinal);
        Assert.Contains("GPT-5.5 Audio", text, StringComparison.Ordinal);
        Assert.Contains("Claude Opus 5.5", text, StringComparison.Ordinal);
        Assert.Contains("href=\"/settings/team\"", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task VoiceComposer_ListsCodexModelsAndOffersRefresh()
    {
        await using var provider = CreateStateProvider();
        TeamModelOptionDto automatic = new("codex", "auto", "Codex CLI default", true, true, false);
        TeamModelOptionDto discovered = new("codex", "discovered-model", "Discovered model", true, false, false);
        TeamSubscriptionSummaryDto subscription = new("codex-id", SeededIds.Workspace, "codex", "codex-cli",
            "Codex CLI", TeamSubscriptionKind.CodexCli, null, "auto", false, null, true, [automatic, discovered], 1, Now, Now);
        provider.GetRequiredService<INoeTeamSubscriptionService>()
            .GetTeamCatalogAsync(Arg.Any<ViewerContext>(), Arg.Any<CancellationToken>())
            .Returns(new TeamModelCatalogSnapshot(SeededIds.Workspace, "Karaziaki Lab", "codex", "auto", null, null,
                [subscription], [automatic, discovered], 1));
        await provider.GetRequiredService<NoeAppState>().FocusProjectAsync("noe");

        var html = await RenderAsync<VoiceComposer>(provider);
        Assert.Contains("data-model=\"discovered-model\"", html, StringComparison.Ordinal);
        Assert.Contains("data-model=\"auto\"", html, StringComparison.Ordinal);
        Assert.Contains("Refresh Codex models", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task VoiceComposer_EmptyWorkspaceLinksToProviderSetupWithoutOfferingModelControls()
    {
        await using var provider = CreateStateProvider();
        var teams = provider.GetRequiredService<INoeTeamSubscriptionService>();
        teams.GetTeamCatalogAsync(Arg.Any<ViewerContext>(), Arg.Any<CancellationToken>())
            .Returns(new TeamModelCatalogSnapshot(SeededIds.Workspace, "Karaziaki Lab", null, null, null, null, [], [], 1));
        await provider.GetRequiredService<NoeAppState>().FocusProjectAsync("noe");

        var html = await RenderAsync<VoiceComposer>(provider);
        Assert.Contains("No models enabled", html, StringComparison.Ordinal);
        Assert.Contains("href=\"/settings/team#noe-settings-providers\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("Find a model", html, StringComparison.Ordinal);
        Assert.DoesNotContain("Selecting a model pins it", html, StringComparison.Ordinal);
        Assert.DoesNotContain("noe-vcomposer__effortopt", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task VoiceComposer_RendersCompactBuildPlanToggle()
    {
        var caps = new VoiceCapabilitiesDto(true, "openai", "gpt-5.5-audio", true, "whisper-large-v3", 10_000_000, ["audio/webm"], VoiceInputTier.ModelAudio);

        var build = await RenderIsolatedAsync<VoiceComposer>(new Dictionary<string, object?> { ["Capabilities"] = caps });
        AssertClean(build);
        Assert.Contains("data-mode=\"build\"", build, StringComparison.Ordinal);
        Assert.Contains("aria-pressed=\"false\"", build, StringComparison.Ordinal);
        Assert.Contains("Switch to Plan", build, StringComparison.Ordinal);

        var plan = await RenderIsolatedAsync<VoiceComposer>(new Dictionary<string, object?>
        {
            ["Capabilities"] = caps,
            ["PlanModeInitially"] = true
        });
        AssertClean(plan);
        Assert.Contains("data-mode=\"plan\"", plan, StringComparison.Ordinal);
        Assert.Matches(new Regex("noe-vcomposer__modebtn is-active\"[^>]*aria-pressed=\"true\""), plan);
        Assert.Contains(">Plan</span>", plan, StringComparison.Ordinal);
        Assert.Contains("data-icon=\"notebook-pen\"", plan, StringComparison.Ordinal);
        Assert.DoesNotContain("data-icon=\"hammer\"", plan, StringComparison.Ordinal);
    }

    [Fact]
    public async Task VoiceComposer_RendersCompactMobileControlsMenu_WithTurnActionsVoiceSwitcherAndQuickTriggers()
    {
        var caps = new VoiceCapabilitiesDto(false, "anthropic", "claude-opus-5-5", true, "whisper-large-v3", 10_000_000, ["audio/webm"], VoiceInputTier.BrowserStt);

        var html = await RenderIsolatedAsync<VoiceComposer>(new Dictionary<string, object?>
        {
            ["Capabilities"] = caps,
            ["BrowserSttAvailable"] = true,
            ["CompactMenuInitiallyOpen"] = true
        });
        var text = Text(html);

        AssertClean(html);
        Assert.Contains("data-compact-menu-trigger=\"true\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-expanded=\"true\"", html, StringComparison.Ordinal);
        Assert.Contains(">Browser voice</span>", html, StringComparison.Ordinal);
        Assert.Contains("data-compact-menu=\"true\"", html, StringComparison.Ordinal);
        Assert.Contains("Controls & voice", text, StringComparison.Ordinal);
        Assert.Contains("Turn actions", text, StringComparison.Ordinal);
        Assert.Contains("Stop", text, StringComparison.Ordinal);
        Assert.Contains("Steer", text, StringComparison.Ordinal);
        Assert.Contains("Compact", text, StringComparison.Ordinal);
        Assert.Contains("data-voice-choice=\"auto\"", html, StringComparison.Ordinal);
        Assert.Contains("data-voice-choice=\"model-audio\"", html, StringComparison.Ordinal);
        Assert.Contains("data-voice-choice=\"browser-stt\"", html, StringComparison.Ordinal);
        Assert.Contains("data-voice-choice=\"homelab-proxy\"", html, StringComparison.Ordinal);
        Assert.Contains("Insert context", text, StringComparison.Ordinal);
        Assert.Contains("Commands", text, StringComparison.Ordinal);
        Assert.Contains("Repos", text, StringComparison.Ordinal);
        Assert.Contains("Skills", text, StringComparison.Ordinal);
    }

    [Fact]
    public async Task VoiceComposer_RendersSlashAtDollarQuickTriggers()
    {
        await using var provider = CreateStateProvider();
        var state = provider.GetRequiredService<NoeAppState>();
        await state.FocusProjectAsync("noe");

        var html = await RenderAsync<VoiceComposer>(provider, new Dictionary<string, object?>
        {
            ["QuickBarInitiallyOpen"] = true
        });
        var text = Text(html);

        AssertClean(html);
        Assert.Contains("noe-vcomposer__quickbar", html, StringComparison.Ordinal);
        Assert.Contains("/compact", text, StringComparison.Ordinal);
        Assert.Contains("/mission", text, StringComparison.Ordinal);
        Assert.Contains("/soul", text, StringComparison.Ordinal);
        Assert.Contains("/fleet", text, StringComparison.Ordinal);
        Assert.Contains("@api", text, StringComparison.Ordinal);
        Assert.Contains("@web", text, StringComparison.Ordinal);
        Assert.Contains("$flaky-test-triage", text, StringComparison.Ordinal);
    }

    // ------------------------------------------------------------------ BotStream tests

    [Fact]
    public async Task BotStream_RendersGroupedToolSummary_CopyButtons_StreamingIndicator_AndScrollToLatest()
    {
        var entries = new List<NoeStreamEntry>
        {
            new("m-user", NoeStreamEntryKind.Message, Now.AddSeconds(-40), "user", "Mario", "Audit `VoiceComposer.razor` and polish mobile."),
            new("t-1", NoeStreamEntryKind.Message, Now.AddSeconds(-30), "file_read", "Read", "Inspected `src/Noe.Web/Blazor/Components/VoiceComposer.razor`."),
            new("t-2", NoeStreamEntryKind.Message, Now.AddSeconds(-22), "shell", "Shell", "Ran `dotnet test` against `tests/Noe.Web.Tests/Blazor/T3ComposerTimelineTests.cs`."),
            new("t-3", NoeStreamEntryKind.Message, Now.AddSeconds(-16), "file_edit", "Edit", "Updated `src/Noe.Web/wwwroot/css/t3-motion.css`."),
            new("m-bot", NoeStreamEntryKind.Message, Now.AddSeconds(-10), "bot", "Noe Bot", "Updated the floating composer card and timeline polish."),
            new("m-live", NoeStreamEntryKind.Message, Now, "bot", "Noe Bot", "Running verification checks…", IsStreaming: true)
        };

        var html = await RenderIsolatedAsync<BotStream>(new Dictionary<string, object?>
        {
            ["Items"] = entries,
            ["ScrollToLatestVisible"] = true
        });
        var text = Text(html);

        AssertClean(html);

        // Grouped tool-call accordion with chevron, JetBrains Mono badges, count & duration pill
        Assert.Contains("class=\"noe-tool-group noe-motion-rise\" data-count=\"3\"", html, StringComparison.Ordinal);
        Assert.Contains("class=\"noe-tool-group__chevron\"", html, StringComparison.Ordinal);
        Assert.Contains("Ran 3 actions · 3 files", text, StringComparison.Ordinal);
        // Each tool badge leads with its tool icon (read → file-text, shell → terminal, edit → file-pen).
        Assert.Matches(ToolBadge("read", "data-icon=\"file-text\""), html);
        Assert.Matches(ToolBadge("shell", "#icon-terminal"), html);
        Assert.Matches(ToolBadge("edit", "data-icon=\"file-pen\""), html);
        Assert.Contains("class=\"noe-tool-group__pill noe-blz-mono\">3 steps · 14s</span>", text, StringComparison.Ordinal);

        // Hover/focus Copy buttons on user & completed assistant messages, omitted while streaming
        Assert.Contains("data-copy-message=\"m-user\"", html, StringComparison.Ordinal);
        Assert.Contains("data-copy-message=\"m-bot\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("data-copy-message=\"m-live\"", html, StringComparison.Ordinal);

        // Streaming indicator badge + caret
        Assert.Contains("data-streaming-badge=\"true\"", html, StringComparison.Ordinal);
        Assert.Contains("Streaming", text, StringComparison.Ordinal);
        Assert.Contains("class=\"noe-bmsg__caret\"", html, StringComparison.Ordinal);

        // Floating Scroll-to-Latest pill
        Assert.Contains("data-scroll-to-latest=\"true\"", html, StringComparison.Ordinal);
        Assert.Matches(new Regex("""<svg class="noe-icon noe-icon--sm noe-stream__jumparrow"[^>]*data-icon="arrow-down"""), html);
        Assert.Contains("Latest", text, StringComparison.Ordinal);
        Assert.Contains("class=\"noe-stream__jumpcount noe-num\"", html, StringComparison.Ordinal);
        Assert.Contains("class=\"noe-stream__jumpdot\"", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task BotStream_EmptyStream_OmitsScrollToLatestControl()
    {
        var html = await RenderIsolatedAsync<BotStream>(new Dictionary<string, object?>
        {
            ["Items"] = Array.Empty<NoeStreamEntry>()
        });

        AssertClean(html);
        Assert.Contains("class=\"noe-stream__empty\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("data-scroll-to-latest", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task BotStream_IconConventions_AuthorTilesStatusIconsHoverActionsAndRetry()
    {
        var running = new WorkItemSummary("wi-run", SeededIds.ProjectNoe, "Implement passkeys", "Implement passkeys", WorkItemStatus.Running,
            ["api"], [], null, null, false, null, null, 1, Now, Now);
        var waiting = running with { WorkItemId = "wi-wait", Title = "Add fixtures", Status = WorkItemStatus.NeedsYou };
        var entries = new List<NoeStreamEntry>
        {
            new("u-1", NoeStreamEntryKind.Message, Now.AddSeconds(-50), "user", "@reviewer", "Ship the passkey flow."),
            new("w-1", NoeStreamEntryKind.WorkerPulse, Now.AddSeconds(-40), WorkItem: running),
            new("w-2", NoeStreamEntryKind.WorkerPulse, Now.AddSeconds(-35), WorkItem: waiting),
            new("s-1", NoeStreamEntryKind.Message, Now.AddSeconds(-30), "system", "merge-executor", "Verified round 3."),
            new("e-1", NoeStreamEntryKind.Message, Now.AddSeconds(-20), "error", "Noe Bot", "The provider timed out."),
            new("p-1", NoeStreamEntryKind.Message, Now.AddSeconds(-15), "peer", "API bot", "Added the email field."),
            new("b-1", NoeStreamEntryKind.Message, Now.AddSeconds(-10), "bot", "Noe Bot", "Retried and passed."),
            new("b-live", NoeStreamEntryKind.Message, Now, "bot", "Noe Bot", "Checking…", IsStreaming: true)
        };

        var html = await RenderIsolatedAsync<BotStream>(new Dictionary<string, object?> { ["Items"] = entries });

        // Author tiles: people keep a monogram (without the handle's "@"); roles show their icon.
        Assert.Matches(new Regex("""data-author="user" aria-hidden="true">\s*RE\s*</span>"""), html);
        Assert.Matches(new Regex("""data-author="bot" aria-hidden="true">\s*<svg[^>]*><use href="/icons/sprite.svg#icon-bot"""), html);
        Assert.Matches(new Regex("""data-author="system" aria-hidden="true">\s*<svg[^>]*data-icon="server-cog"""), html);
        Assert.Matches(new Regex("""data-author="error" aria-hidden="true">\s*<svg[^>]*data-icon="circle-x"""), html);
        Assert.Matches(new Regex("""data-author="worker" aria-hidden="true"><svg[^>]*><use href="/icons/sprite.svg#icon-cpu"""), html);
        Assert.Contains("class=\"noe-bmsg__role\" data-author=\"system\">System</span>", html, StringComparison.Ordinal);
        Assert.Contains("class=\"noe-bmsg__role\" data-author=\"peer\">Bot to bot</span>", html, StringComparison.Ordinal);

        // Status badges carry their status icon; running states spin.
        Assert.Matches(new Regex("""noe-status-badge"[^>]*data-state="running"><svg class="noe-icon noe-icon--xs noe-chat-spin"[^>]*data-icon="loader-circle"[^>]*data-status-icon="running"""), html);
        Assert.Matches(new Regex("""noe-status-badge"[^>]*data-state="needs-you"><svg class="noe-icon noe-icon--xs"[^>]*data-icon="circle-alert"[^>]*data-status-icon="needs-you"""), html);
        Assert.Matches(new Regex("""data-streaming-badge="true"[^>]*>\s*<svg class="noe-icon noe-icon--xs noe-chat-spin"[^>]*data-icon="loader-circle"""), html);

        // Hover actions are icon buttons named for assistive tech: copy, read aloud, copy link, retry on failures only.
        Assert.Contains("id=\"noe-msg-b-1\"", html, StringComparison.Ordinal);
        Assert.Contains("data-chat-action=\"share-message\" data-message-anchor=\"noe-msg-b-1\" aria-label=\"Copy link to message\"", html, StringComparison.Ordinal);
        Assert.Matches(new Regex("""data-read-aloud="b-1"[^>]*>\s*<svg[^>]*data-icon="volume-2"""), html);
        Assert.Single(Regex.Matches(html, "data-retry-message="));
        Assert.Contains("data-retry-message=\"e-1\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Retry the last message\"", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task BotStream_EmptyThread_OffersSuggestionsThatFillTheComposer()
    {
        var html = await RenderIsolatedAsync<BotStream>(new Dictionary<string, object?> { ["Items"] = Array.Empty<NoeStreamEntry>() });

        Assert.Contains("Start a conversation", html, StringComparison.Ordinal);
        Assert.Matches(new Regex("""noe-stream__emptyicon"><svg[^>]*><use href="/icons/sprite.svg#icon-bot"""), html);
        Assert.Equal(4, Regex.Matches(html, "data-chat-action=\"suggest\" data-suggestion=\"").Count);
        Assert.Contains("aria-label=\"Ask: Summarize the latest changes\"", html, StringComparison.Ordinal);
    }

    // A tool badge whose leading icon matches marker (data-icon="…" for inline Lucide, #icon-… for sprite glyphs).
    private static Regex ToolBadge(string tool, string marker) =>
        new($$"""class="noe-tool-group__badge noe-blz-mono" data-tool="{{tool}}"><svg(?:(?!</svg>).)*{{Regex.Escape(marker)}}(?:(?!</svg>).)*</svg>{{tool}}</span>""", RegexOptions.Singleline);

    // ------------------------------------------------------------------ t3-motion.css audit

    [Fact]
    public void T3MotionCss_HasBalancedBraces_ComposerTimelineRules_ReducedMotion_ZeroViolet_ZeroDatastar()
    {
        var cssPath = Path.Combine(RepoRoot(), "src", "Noe.Web", "wwwroot", "css", "t3-motion.css");
        Assert.True(File.Exists(cssPath), $"Expected t3-motion.css at {cssPath}");
        var css = File.ReadAllText(cssPath);

        AssertBalancedDelimiters(css, "t3-motion.css");

        // Floating composer card & mobile compact controls now live with the composer in composer-context.css.
        var composerCss = File.ReadAllText(Path.Combine(RepoRoot(), "src", "Noe.Web", "wwwroot", "css", "composer-context.css"));
        AssertBalancedDelimiters(composerCss, "composer-context.css");
        Assert.Contains("border-radius: 16px;", composerCss, StringComparison.Ordinal);
        Assert.Contains("border-radius: 18px;", composerCss, StringComparison.Ordinal);
        Assert.Contains(".noe-vcomposer__box:focus-within", composerCss, StringComparison.Ordinal);
        Assert.Contains("@media (max-width: 640px)", composerCss, StringComparison.Ordinal);
        Assert.Contains("env(safe-area-inset-bottom)", composerCss, StringComparison.Ordinal);
        Assert.Contains("scale(0.94)", composerCss, StringComparison.Ordinal);
        Assert.Contains("field-sizing: content;", composerCss, StringComparison.Ordinal);
        Assert.DoesNotContain(".noe-vcomposer", css, StringComparison.Ordinal);
        Assert.Contains("@media (max-width: 640px)", css, StringComparison.Ordinal);
        Assert.Empty(FindVioletViolations(CommentRegex().Replace(composerCss, string.Empty)));

        // Timeline copy button, tool accordion chevron & Scroll-to-Latest pill
        Assert.Contains(".noe-bmsg__copy", css, StringComparison.Ordinal);
        Assert.Contains(".noe-tool-group__summary[aria-expanded=\"true\"] .noe-tool-group__chevron", css, StringComparison.Ordinal);
        Assert.Contains("rotate(90deg)", css, StringComparison.Ordinal);
        Assert.Contains(".noe-stream__jump", css, StringComparison.Ordinal);

        // Motion tokens & strict prefers-reduced-motion override
        Assert.Contains("cubic-bezier(0.22, 1, 0.36, 1)", css, StringComparison.Ordinal);
        Assert.Contains("@media (prefers-reduced-motion: reduce)", css, StringComparison.Ordinal);
        Assert.Contains("animation: none !important;", css, StringComparison.Ordinal);
        Assert.Contains("transition: none !important;", css, StringComparison.Ordinal);

        // Zero Datastar
        Assert.DoesNotContain("datastar", css, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotMatch(DatastarPattern(), css);

        // Only authorized font-family tokens
        var stripped = CommentRegex().Replace(css, string.Empty);
        foreach (Match match in FontFamilyRegex().Matches(stripped))
        {
            var value = match.Groups[1].Value.Replace("!important", string.Empty, StringComparison.OrdinalIgnoreCase).Trim();
            Assert.True(
                value is "var(--noe-font-sans)" or "var(--noe-font-mono)" or "inherit",
                $"Unauthorized font-family '{value}' in t3-motion.css.");
        }

        // Zero violet colors (hex, rgb, hsl, oklch, or named violet/purple)
        var violations = FindVioletViolations(stripped);
        Assert.True(
            violations.Count == 0,
            $"Violet colors are forbidden in t3-motion.css:{Environment.NewLine}{string.Join(Environment.NewLine, violations)}");
    }

    // ------------------------------------------------------------------ helpers

    private static ServiceProvider CreateStateProvider()
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddNoeSeededProjections();
        services.AddSingleton<INoeRichProjectionReader>(sp => sp.GetRequiredService<SeededNoeProjectionReader>());
        services.AddSingleton<INoeBlazorViewerAccessor>(new FixedViewer(Viewer));
        services.AddNoeBlazorUi().AddBlueprintTestServices();

        var workboard = Substitute.For<INoeWorkboardService>();
        workboard.GetWorkboardAsync(Arg.Any<ViewerContext>(), Arg.Any<ProjectId>(), Arg.Any<CancellationToken>())
            .Returns(ci => new WorkboardSnapshot(
                ci.ArgAt<ProjectId>(1), "noe", SeededIds.ThreadNoeBot,
                [
                    new ProjectRepoSummary("repo-api", ci.ArgAt<ProjectId>(1), "api", "/srv/git/api", null, "main", true, Now.AddDays(-1)),
                    new ProjectRepoSummary("repo-web", ci.ArgAt<ProjectId>(1), "web", "/srv/git/web", null, "develop", false, Now.AddDays(-1))
                ],
                [], 2, Now));

        var intel = Substitute.For<INoeBotIntelligenceService>();
        intel.GetSoulAsync(Arg.Any<ViewerContext>(), Arg.Any<ProjectId>(), Arg.Any<CancellationToken>())
            .Returns(new BotSoulSnapshot(SeededIds.ProjectNoe, "# Noe", "", [], 1, Now));
        intel.ListRoutinesAsync(Arg.Any<ViewerContext>(), Arg.Any<ProjectId>(), Arg.Any<CancellationToken>())
            .Returns(Array.Empty<BotRoutineSummary>());
        intel.ListSkillsAsync(Arg.Any<ViewerContext>(), Arg.Any<ProjectId>(), Arg.Any<CancellationToken>())
            .Returns(
            [
                new LearnedSkillSummary("sk-1", SeededIds.ProjectNoe, "flaky-test-triage", "Flaky test triage", "Triage flaky tests",
                    "# SKILL.md", null, true, true, 1, Now, Now)
            ]);

        var teams = Substitute.For<INoeTeamSubscriptionService>();
        teams.ListMyTeamsAsync(Arg.Any<ViewerContext>(), Arg.Any<CancellationToken>())
            .Returns([new TeamSummaryDto(SeededIds.Workspace, "Karaziaki Lab", WorkspaceRole.Owner, 2, 2, 2, "openai", "gpt-5.5-audio", true)]);
        teams.GetTeamCatalogAsync(Arg.Any<ViewerContext>(), Arg.Any<CancellationToken>())
            .Returns(new TeamModelCatalogSnapshot(
                SeededIds.Workspace, "Karaziaki Lab", "openai", "gpt-5.5-audio", "claude-opus-5-5", "gpt-5.5-mini",
                [],
                [
                    new TeamModelOptionDto("openai", "gpt-5.5-audio", "GPT-5.5 Audio", true, true, true),
                    new TeamModelOptionDto("anthropic", "claude-opus-5-5", "Claude Opus 5.5", true, false, false, IsCodingDefault: true)
                ],
                1));

        var voice = Substitute.For<INoeVoiceCapabilityService>();
        voice.GetCapabilitiesAsync(Arg.Any<ViewerContext>(), Arg.Any<ThreadId?>(), Arg.Any<CancellationToken>())
            .Returns(new VoiceCapabilitiesDto(true, "openai", "gpt-5.5-audio", true, "whisper", 10_000_000, ["audio/webm"], VoiceInputTier.ModelAudio));

        services.AddSingleton(workboard);
        services.AddSingleton(intel);
        services.AddSingleton(teams);
        services.AddSingleton(voice);
        return services.BuildServiceProvider();
    }

    private sealed class FixedViewer(ViewerContext? viewer) : INoeBlazorViewerAccessor
    {
        public ValueTask<ViewerContext?> GetViewerAsync(CancellationToken ct = default) => ValueTask.FromResult(viewer);
    }

    private static async Task<string> RenderAsync<TComponent>(IServiceProvider services, IReadOnlyDictionary<string, object?>? parameters = null)
        where TComponent : IComponent
    {
        var loggerFactory = services.GetRequiredService<ILoggerFactory>();
        await using var renderer = new HtmlRenderer(services, loggerFactory);
        return await renderer.Dispatcher.InvokeAsync(async () =>
        {
            var view = parameters is null ? ParameterView.Empty : ParameterView.FromDictionary(new Dictionary<string, object?>(parameters));
            var root = await renderer.RenderComponentAsync<TComponent>(view);
            return root.ToHtmlString();
        });
    }

    private static async Task<string> RenderIsolatedAsync<TComponent>(IReadOnlyDictionary<string, object?>? parameters = null)
        where TComponent : IComponent
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddBlueprintTestServices();
        await using var provider = services.BuildServiceProvider();
        return await RenderAsync<TComponent>(provider, parameters);
    }

    private static string Text(string html) => WebUtility.HtmlDecode(html);

    private static void AssertClean(string html)
    {
        Assert.DoesNotMatch(DatastarPattern(), html);
    }

    private static string RepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "Noe.slnx")))
            dir = dir.Parent;
        Assert.NotNull(dir);
        return dir.FullName;
    }

    private static void AssertBalancedDelimiters(string css, string fileName)
    {
        var braceDepth = 0;
        var parenDepth = 0;
        var bracketDepth = 0;
        var line = 1;

        for (var i = 0; i < css.Length; i++)
        {
            var ch = css[i];
            if (ch == '\n')
            {
                line++;
                continue;
            }

            if (ch == '/' && i + 1 < css.Length && css[i + 1] == '*')
            {
                var end = css.IndexOf("*/", i + 2, StringComparison.Ordinal);
                Assert.True(end >= 0, $"{fileName}:{line} has an unclosed block comment.");
                for (var k = i + 2; k < end; k++)
                {
                    if (css[k] == '\n')
                        line++;
                }

                i = end + 1;
                continue;
            }

            if (ch is '"' or '\'')
            {
                var quote = ch;
                var startLine = line;
                var closed = false;
                for (i++; i < css.Length; i++)
                {
                    if (css[i] == '\\' && i + 1 < css.Length)
                    {
                        if (css[i + 1] == '\n')
                            line++;
                        i++;
                        continue;
                    }

                    if (css[i] == '\n')
                        line++;
                    if (css[i] == quote)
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
                case '{': braceDepth++; break;
                case '}':
                    braceDepth--;
                    Assert.True(braceDepth >= 0, $"{fileName}:{line} has an unmatched '}}'.");
                    break;
                case '(': parenDepth++; break;
                case ')':
                    parenDepth--;
                    Assert.True(parenDepth >= 0, $"{fileName}:{line} has an unmatched ')'.");
                    break;
                case '[': bracketDepth++; break;
                case ']':
                    bracketDepth--;
                    Assert.True(bracketDepth >= 0, $"{fileName}:{line} has an unmatched ']'.");
                    break;
            }
        }

        Assert.Equal(0, braceDepth);
        Assert.Equal(0, parenDepth);
        Assert.Equal(0, bracketDepth);
    }

    private static List<string> FindVioletViolations(string css)
    {
        var violations = new List<string>();
        foreach (Match match in HexColorRegex().Matches(css))
        {
            var hex = match.Value;
            if (hex.Length - 1 is not (3 or 4 or 6 or 8))
                continue;

            var (chroma, hue) = HexToOklch(hex);
            if (chroma > 0.03 && hue is >= 270.0 and <= 330.0)
                violations.Add($"hex {hex} (OKLCH C={chroma:F3}, H={hue:F1}°)");
        }

        foreach (var named in BannedVioletNamedColors)
        {
            if (Regex.IsMatch(css, $@"(?<![a-z0-9_-]){named}(?![a-z0-9_-])", RegexOptions.IgnoreCase))
                violations.Add($"named violet color '{named}'");
        }

        return violations;
    }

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
        else
        {
            r = int.Parse(span[..2], NumberStyles.HexNumber, CultureInfo.InvariantCulture);
            g = int.Parse(span[2..4], NumberStyles.HexNumber, CultureInfo.InvariantCulture);
            b = int.Parse(span[4..6], NumberStyles.HexNumber, CultureInfo.InvariantCulture);
        }

        static double Linearize(double c) =>
            c <= 0.04045 ? c / 12.92 : Math.Pow((c + 0.055) / 1.055, 2.4);

        var lr = Linearize(r / 255.0);
        var lg = Linearize(g / 255.0);
        var lb = Linearize(b / 255.0);

        var l = Math.Cbrt((0.4122214708 * lr) + (0.5363325363 * lg) + (0.0514459929 * lb));
        var m = Math.Cbrt((0.2119034982 * lr) + (0.6806995451 * lg) + (0.1073969566 * lb));
        var s = Math.Cbrt((0.0883024619 * lr) + (0.2817188376 * lg) + (0.6299787005 * lb));

        var labA = (1.9779984951 * l) - (2.4285922050 * m) + (0.4505937099 * s);
        var labB = (0.0259040371 * l) + (0.7827717662 * m) - (0.8086757660 * s);

        var chroma = Math.Sqrt((labA * labA) + (labB * labB));
        var hue = Math.Atan2(labB, labA) * (180.0 / Math.PI);
        if (hue < 0.0)
            hue += 360.0;
        return (chroma, hue);
    }

    private static int ParseHexNibble(char ch) => ch switch
    {
        >= '0' and <= '9' => ch - '0',
        >= 'a' and <= 'f' => ch - 'a' + 10,
        >= 'A' and <= 'F' => ch - 'A' + 10,
        _ => throw new FormatException($"Invalid hex digit '{ch}'.")
    };

    [GeneratedRegex(@"data-on[:-]|data-bind|data-signals|datastar|/sse/app", RegexOptions.IgnoreCase)]
    private static partial Regex DatastarPattern();

    [GeneratedRegex(@"/\*.*?\*/", RegexOptions.Singleline)]
    private static partial Regex CommentRegex();

    [GeneratedRegex(@"font-family\s*:\s*([^;{}]+)", RegexOptions.IgnoreCase)]
    private static partial Regex FontFamilyRegex();

    [GeneratedRegex(@"#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![0-9a-fA-F])")]
    private static partial Regex HexColorRegex();
}
