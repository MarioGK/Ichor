using System.Diagnostics;
using System.Net;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Web;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Noe.Web.Blazor.Components;
using Noe.Web.Blazor.State;

namespace Noe.Web.Tests.Blazor;

/// <summary>
/// Conversation parity (docs/t3-feature-parity.md §3.4–3.6, 3.16, 3.20): BotStream find bar, previous/next turn,
/// copy/quote selection bar, browser read-aloud and open-in-new-tab, plus the chat-actions.js helpers under Node
/// and the chat-actions.css contract.
/// </summary>
public sealed class ChatActionsTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 19, 14, 0, 0, TimeSpan.Zero);

    private static List<NoeStreamEntry> Conversation() =>
    [
        new("u-1", NoeStreamEntryKind.Message, Now.AddMinutes(-5), "user", "Mario", "First question"),
        new("b-1", NoeStreamEntryKind.Message, Now.AddMinutes(-4), "bot", "Noe Bot", "First answer"),
        new("u-2", NoeStreamEntryKind.Message, Now.AddMinutes(-3), "user", "Mario", "Second question"),
        new("e-1", NoeStreamEntryKind.Message, Now.AddMinutes(-2), "error", "Noe Bot", "Tool failed"),
        new("b-live", NoeStreamEntryKind.Message, Now, "bot", "Noe Bot", "Streaming…", IsStreaming: true)
    ];

    [Fact]
    public async Task BotStream_RendersConversationTools_FindBar_SelectionBar_AndKeepsStream()
    {
        var html = await RenderAsync(new Dictionary<string, object?>
        {
            ["Items"] = Conversation(),
            ["ConversationHref"] = "https://noe.test/p/alpha"
        });

        // Root wrapper owns the tools; the stream log and its sticky-scroll target are unchanged.
        Assert.StartsWith("<div class=\"noe-chat\" data-chat-actions=\"true\">", html.TrimStart(), StringComparison.Ordinal);
        Assert.Contains("class=\"noe-stream\" role=\"log\" aria-live=\"polite\"", html, StringComparison.Ordinal);
        Assert.Contains("data-copy-message=\"b-1\"", html, StringComparison.Ordinal);
        Assert.Contains("data-streaming-badge=\"true\"", html, StringComparison.Ordinal);

        // Labelled tool buttons with keyboard hints.
        Assert.Contains("role=\"toolbar\" aria-label=\"Conversation tools\"", html, StringComparison.Ordinal);
        Assert.Matches(new Regex("data-chat-action=\"find\" aria-expanded=\"false\" aria-controls=\"noe-chat-find-[0-9a-f]{8}\""), html);
        Assert.Contains("aria-label=\"Find in conversation\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-keyshortcuts=\"Control+F Meta+F\"", WebUtility.HtmlDecode(html), StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Previous turn\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Next turn\"", html, StringComparison.Ordinal);
        Assert.DoesNotMatch(DisabledAction("turn-(prev|next)"), html);

        // Find bar: search role, input, live count, prev/next (disabled until matches), close.
        Assert.Contains("class=\"noe-chat-find\"", html, StringComparison.Ordinal);
        Assert.Contains("role=\"search\"", html, StringComparison.Ordinal);
        Assert.Contains("type=\"search\" class=\"noe-chat-find__input\" maxlength=\"200\"", html, StringComparison.Ordinal);
        Assert.Contains("class=\"noe-chat-find__count\"", html, StringComparison.Ordinal);
        Assert.Matches(DisabledAction("find-prev"), html);
        Assert.Matches(DisabledAction("find-next"), html);
        Assert.Contains("aria-label=\"Close find\"", html, StringComparison.Ordinal);

        // Selection bar: copy + quote.
        Assert.Contains("class=\"noe-chat-selbar\" role=\"toolbar\" aria-label=\"Selected text\"", html, StringComparison.Ordinal);
        Assert.Contains("data-chat-action=\"copy-selection\"", html, StringComparison.Ordinal);
        Assert.Contains("data-chat-action=\"quote-selection\" aria-label=\"Quote selection in composer\"", html, StringComparison.Ordinal);
        Assert.Contains("class=\"noe-chat-status\" role=\"status\"", html, StringComparison.Ordinal);

        // Open in new tab.
        // BbButton renders the link as an <a>; the attribute order is its own, so match each one on the same tag.
        Assert.Matches(new Regex("""<a(?=[^>]*\shref="https://noe\.test/p/alpha")(?=[^>]*\starget="_blank")(?=[^>]*\srel="noopener noreferrer")(?=[^>]*\sdata-open-new-tab="true")[^>]*>"""), html);
        Assert.Contains("aria-label=\"Open conversation in new tab\"", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task BotStream_MarksUserTurns_AndOffersReadAloudOnCompletedBotRepliesOnly()
    {
        var html = await RenderAsync(new Dictionary<string, object?> { ["Items"] = Conversation() });

        Assert.Equal(2, Regex.Matches(html, "data-turn=\"true\" tabindex=\"-1\" aria-label=\"Turn by Mario\"").Count);

        Assert.Contains("data-read-aloud=\"b-1\" aria-pressed=\"false\" aria-label=\"Read message aloud\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("data-read-aloud=\"u-1\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("data-read-aloud=\"e-1\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("data-read-aloud=\"b-live\"", html, StringComparison.Ordinal);
        Assert.Single(Regex.Matches(html, "data-chat-action=\"read-aloud\""));

        // Isolated render has no initialized NavigationManager and no explicit href: no new-tab link.
        Assert.DoesNotContain("data-open-new-tab", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task BotStream_WithoutUserTurns_DisablesTurnNavigation()
    {
        var html = await RenderAsync(new Dictionary<string, object?>
        {
            ["Items"] = new List<NoeStreamEntry> { new("b-1", NoeStreamEntryKind.Message, Now, "bot", "Noe Bot", "Hello") }
        });

        Assert.Matches(DisabledAction("turn-prev"), html);
        Assert.Matches(DisabledAction("turn-next"), html);
        Assert.DoesNotContain("data-turn=", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task BotStream_EmptyStream_HidesToolsRow()
    {
        var html = WebUtility.HtmlDecode(await RenderAsync(new Dictionary<string, object?> { ["Items"] = Array.Empty<NoeStreamEntry>() }));

        Assert.Contains("class=\"noe-chat\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("Conversation tools", html, StringComparison.Ordinal);
        Assert.Contains("class=\"noe-stream__empty\"", html, StringComparison.Ordinal);
    }

    // ------------------------------------------------------------------ chat-actions.js

    [Fact]
    public async Task ChatActionsModulePassesNodeSyntaxCheck()
        => await RunNodeAsync("--check", "wwwroot/js/chat-actions.js");

    [Fact]
    public async Task ChatActionsModuleHelpers_FindTurnsQuoteSpeechAndKeys()
    {
        await RunNodeAsync("--input-type=module", "--eval", """
            import assert from "node:assert/strict";
            const m = await import("./wwwroot/js/chat-actions.js");

            // Find: case-insensitive, non-overlapping, capped; counter labels.
            assert.deepEqual(m.findOffsets("Foo foo FOO", "foo"), [0, 4, 8]);
            assert.deepEqual(m.findOffsets("aaaa", "aa"), [0, 2]);
            assert.deepEqual(m.findOffsets("abc", ""), []);
            assert.deepEqual(m.findOffsets("x x x x", "x", 2), [0, 2]);
            assert.equal(m.formatCount(1, 7, "q"), "2/7");
            assert.equal(m.formatCount(-1, 0, "q"), "No results");
            assert.equal(m.formatCount(-1, 0, ""), "");
            assert.equal(m.stepIndex(2, 3, true), 0);
            assert.equal(m.stepIndex(0, 3, false), 2);
            assert.equal(m.stepIndex(-1, 3, false), 2);
            assert.equal(m.stepIndex(0, 0, true), -1);

            // Turns: offsets relative to the viewport top.
            assert.equal(m.turnTarget([-400, -10, 300], true), 2);
            assert.equal(m.turnTarget([-400, -10, 300], false), 1);
            assert.equal(m.turnTarget([-400, 4, 300], false), 0);
            assert.equal(m.turnTarget([-400, -100], true), -1);
            assert.equal(m.turnTarget([20, 300], false), -1);

            // Quote: block quote appended after existing composer text.
            assert.equal(m.quoteMarkdown("line one\nline two"), "> line one\n> line two\n\n");
            assert.equal(m.quoteMarkdown("a\n\nb\n", "Please fix  "), "Please fix\n\n> a\n>\n> b\n\n");
            assert.equal(m.quoteMarkdown("   ", "keep"), "keep");
            assert.equal(m.quoteMarkdown("x\r\ny"), "> x\n> y\n\n");

            // Speech text.
            assert.equal(m.spokenText("  Hello\n\n world  "), "Hello world");
            assert.equal(m.spokenText("abcdef", 3), "abc");

            // Keys: Mod+F (not in Monaco/xterm), Alt+Shift+arrows (not in editable), F3 only while find is open.
            const plain = { closest: () => null };
            const input = { closest: sel => sel.includes("textarea") ? {} : null };
            const monaco = { closest: sel => sel.includes(".monaco-editor") ? {} : null };
            const ev = (key, o = {}) => ({ key, code: o.code ?? "", ctrlKey: !!o.ctrl, metaKey: !!o.meta, altKey: !!o.alt,
              shiftKey: !!o.shift, isComposing: false, keyCode: 0, target: o.target ?? plain });
            assert.equal(m.keyAction(ev("f", { ctrl: true }), false, false), "find");
            assert.equal(m.keyAction(ev("f", { meta: true }), true, false), "find");
            assert.equal(m.keyAction(ev("f", { meta: true }), false, false), null);
            assert.equal(m.keyAction(ev("f", { ctrl: true, target: input }), false, false), "find");
            assert.equal(m.keyAction(ev("f", { ctrl: true, target: monaco }), false, false), null);
            assert.equal(m.keyAction(ev("f", { ctrl: true, shift: true }), false, false), null);
            assert.equal(m.keyAction(ev("ArrowUp", { alt: true, shift: true }), false, false), "turn-prev");
            assert.equal(m.keyAction(ev("ArrowDown", { alt: true, shift: true }), false, false), "turn-next");
            assert.equal(m.keyAction(ev("ArrowDown", { alt: true }), false, false), null);
            assert.equal(m.keyAction(ev("ArrowDown", { alt: true, shift: true, target: input }), false, false), null);
            assert.equal(m.keyAction(ev("F3"), false, true), "find-next");
            assert.equal(m.keyAction(ev("F3", { shift: true }), false, true), "find-prev");
            assert.equal(m.keyAction(ev("F3"), false, false), null);
            assert.equal(m.keyAction({ ...ev("f", { ctrl: true }), isComposing: true }, false, false), null);

            // Copy link: the page without query or fragment, plus the message anchor; Scroll-to-Latest count.
            assert.equal(m.messageLink("https://noe.test/p/alpha?x=1#old", "noe-msg-b-1"), "https://noe.test/p/alpha#noe-msg-b-1");
            assert.equal(m.messageLink("https://noe.test/p/alpha", ""), "https://noe.test/p/alpha");
            assert.equal(m.newCountLabel(0), "");
            assert.equal(m.newCountLabel(3), "3");
            assert.equal(m.newCountLabel(120), "99+");
            assert.equal(m.composerText("", "Plan it"), "Plan it");
            assert.equal(m.composerText("Keep this  \n", "Plan it"), "Keep this\n\nPlan it");
            assert.equal(m.fillComposer("x"), false); // no composer outside a page

            // attach/detach are safe no-ops without a root.
            m.attach(null);
            m.detach(null);
            """);
    }

    // ------------------------------------------------------------------ chat-actions.css

    [Fact]
    public void ChatActionsCss_IsBalanced_ScopesRules_AndCoversFindSelectionSpeechAndTouch()
    {
        var css = File.ReadAllText(Path.Combine(RepoRoot(), "src", "Noe.Web", "wwwroot", "css", "chat-actions.css"));
        var stripped = Regex.Replace(css, @"/\*.*?\*/", string.Empty, RegexOptions.Singleline);

        Assert.Equal(stripped.Count(c => c == '{'), stripped.Count(c => c == '}'));
        Assert.Equal(stripped.Count(c => c == '('), stripped.Count(c => c == ')'));

        foreach (var selector in new[]
        {
            ".noe-chat[data-find-open] .noe-chat-find", ".noe-chat[data-selection] .noe-chat-selbar",
            "::highlight(noe-chat-find)", "::highlight(noe-chat-find-active)",
            ".noe-chat:not([data-tts]) .noe-bmsg__speak", ".noe-bmsg__speak[aria-pressed=\"true\"] .noe-bmsg__speak-stop",
            "@media (pointer: coarse)", "@media (prefers-reduced-motion: reduce)", "@media (max-width: 640px)", ":focus-visible"
        })
        {
            Assert.Contains(selector, stripped, StringComparison.Ordinal);
        }

        Assert.Contains("min-height: 44px;", stripped, StringComparison.Ordinal);
        Assert.DoesNotMatch(new Regex(@"#[0-9a-fA-F]{3,8}\b|\brgba?\(|\b(violet|purple|indigo|magenta)\b"), stripped);

        // Every rule targets the chat scope, the message read-aloud button or the find highlights.
        foreach (Match rule in Regex.Matches(stripped, @"(?m)^([^@{}\s][^{}]*)\{"))
        {
            foreach (var selector in rule.Groups[1].Value.Split(','))
            {
                var s = selector.Trim();
                Assert.True(s.StartsWith(".noe-chat", StringComparison.Ordinal) || s.StartsWith(".noe-bmsg__", StringComparison.Ordinal)
                    || s.StartsWith("::highlight(", StringComparison.Ordinal), $"Unscoped selector: {s}");
            }
        }
    }

    // ------------------------------------------------------------------ helpers

    // A <button> carrying both the given data-chat-action and a bare disabled attribute, in either order
    // (BbButton renders disabled before the pass-through data attributes).
    private static Regex DisabledAction(string action) =>
        new($$"""<button(?=[^>]*\sdata-chat-action="{{action}}")(?=[^>]*\sdisabled[\s>=])[^>]*>""");

    private static async Task<string> RenderAsync(IReadOnlyDictionary<string, object?> parameters)
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddBlueprintTestServices();
        await using var provider = services.BuildServiceProvider();
        var loggerFactory = provider.GetRequiredService<ILoggerFactory>();
        await using var renderer = new HtmlRenderer(provider, loggerFactory);
        return await renderer.Dispatcher.InvokeAsync(async () =>
        {
            var root = await renderer.RenderComponentAsync<BotStream>(ParameterView.FromDictionary(new Dictionary<string, object?>(parameters)));
            return root.ToHtmlString();
        });
    }

    private static string RepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "Noe.slnx")))
            dir = dir.Parent;
        Assert.NotNull(dir);
        return dir.FullName;
    }

    private static async Task RunNodeAsync(params string[] arguments)
    {
        var start = new ProcessStartInfo("node")
        {
            WorkingDirectory = Path.Combine(RepoRoot(), "src", "Noe.Web"),
            UseShellExecute = false,
            RedirectStandardError = true
        };
        foreach (var argument in arguments)
            start.ArgumentList.Add(argument);
        using var process = Process.Start(start)!;
        var errors = process.StandardError.ReadToEndAsync();
        await process.WaitForExitAsync();
        Assert.True(process.ExitCode == 0, await errors);
    }
}
