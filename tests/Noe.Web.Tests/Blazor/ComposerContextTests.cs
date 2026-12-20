using System.Net;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Rendering;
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
/// T3 parity 3.10 / 3.11 / 3.14: @file mentions over the project's approved files, slash menu with skills, and
/// the per-project prompt stash (ComposerContext.razor + NoeComposerContext).
/// </summary>
public sealed class ComposerContextTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 19, 14, 0, 0, TimeSpan.Zero);
    private static readonly ViewerContext Viewer = new(SeededIds.UserMario, "Mario Karaziaki", "mario", SeededIds.Workspace, WorkspaceRole.Owner);

    private static readonly string[] ProjectFiles =
    [
        "api/src/Program.cs",
        "api/src/VoiceService.cs",
        "api/.env",
        "api/.env.local",
        "api/.env.example",
        "api/certs/server.pem",
        "api/.ssh/config",
        "web/src/components/VoiceComposer.razor",
        "web/src/components/voice.css",
        "web/README.md",
        "drive/notes/voice-plan.md"
    ];

    private static readonly NoeComposerSlashCommand[] Commands =
    [
        new("/compact", "Compact context", "layers"),
        new("/fleet", "Fleet & Spend view", "activity")
    ];

    // ------------------------------------------------------------------ trigger detection & insertion

    [Theory]
    [InlineData("@", NoeComposerTriggerKind.File, "", 0)]
    [InlineData("see @Voice", NoeComposerTriggerKind.File, "Voice", 4)]
    [InlineData("line one\n@api/src", NoeComposerTriggerKind.File, "api/src", 9)]
    [InlineData("/fla", NoeComposerTriggerKind.Slash, "fla", 0)]
    [InlineData("  /", NoeComposerTriggerKind.Slash, "", 2)]
    [InlineData("please /compact", NoeComposerTriggerKind.None, "", -1)]
    [InlineData("/usr/bin", NoeComposerTriggerKind.None, "", -1)]
    [InlineData("mail mario@example.com", NoeComposerTriggerKind.None, "", -1)]
    [InlineData("@api ", NoeComposerTriggerKind.None, "", -1)]
    [InlineData("", NoeComposerTriggerKind.None, "", -1)]
    public void Detect_FindsTriggerAtTheEndOfTheText(string text, NoeComposerTriggerKind kind, string query, int start)
    {
        var trigger = NoeComposerContext.Detect(text);

        Assert.Equal(kind, trigger.Kind);
        Assert.Equal(query, trigger.Query);
        Assert.Equal(start, trigger.StartIndex);
    }

    [Fact]
    public void Detect_IgnoresOverlongTokens()
    {
        Assert.Equal(NoeComposerTriggerKind.None, NoeComposerContext.Detect("@" + new string('a', NoeComposerContext.MaxQueryLength + 1)).Kind);
    }

    [Fact]
    public void Insert_ReplacesOnlyTheTriggerToken()
    {
        const string text = "review @Voi";
        var trigger = NoeComposerContext.Detect(text);

        Assert.Equal("review @web/src/components/VoiceComposer.razor ",
            NoeComposerContext.Insert(text, trigger, NoeComposerContext.MentionToken("web/src/components/VoiceComposer.razor")));
        Assert.Equal("hi $skill ", NoeComposerContext.Insert("hi", NoeComposerTrigger.None, "$skill"));
        Assert.Equal("@\"docs/My File.md\"", NoeComposerContext.MentionToken("docs/My File.md"));
    }

    // ------------------------------------------------------------------ secrets & approved files

    [Theory]
    [InlineData(".env", true)]
    [InlineData("api/.env.local", true)]
    [InlineData("api/prod.env", true)]
    [InlineData("api/.env.example", false)]
    [InlineData("ops/id_rsa.pub", true)]
    [InlineData("api/certs/server.pem", true)]
    [InlineData("api/deploy.key", true)]
    [InlineData("home/.aws/config", true)]
    [InlineData("api/.ssh/config", true)]
    [InlineData("web/.npmrc", true)]
    [InlineData("api/secrets.json", true)]
    [InlineData("infra/prod.tfvars", true)]
    [InlineData("api/src/SecretRedactor.cs", false)]
    [InlineData("api/appsettings.json", false)]
    [InlineData("web/README.md", false)]
    [InlineData("", true)]
    public void IsSecretPath_BlocksCredentialFiles(string path, bool secret)
    {
        Assert.Equal(secret, NoeComposerContext.IsSecretPath(path));
    }

    [Theory]
    [InlineData("-----BEGIN OPENSSH PRIVATE KEY-----\nabc", true)]
    [InlineData("key = AKIAABCDEFGHIJKLMNOP", true)]
    [InlineData("token ghp_abcdefghijklmnopqrstuvwxyz0123456789", true)]
    [InlineData("ANTHROPIC_API_KEY=sk-ant-REDACTEDREDACTEDREDACTED", true)]
    [InlineData("Please refactor the sk- prefix handling", false)]
    [InlineData("plain prompt about @api/src/Program.cs", false)]
    public void ContainsSecret_DetectsCredentials(string text, bool expected)
    {
        Assert.Equal(expected, NoeComposerContext.ContainsSecret(text));
    }

    [Fact]
    public void SearchFiles_RanksByFileNameAndDropsSecrets()
    {
        var results = NoeComposerContext.SearchFiles(ProjectFiles, "voice");

        Assert.Equal("api/src/VoiceService.cs", results[0]);
        Assert.Contains("web/src/components/VoiceComposer.razor", results);
        Assert.Contains("web/src/components/voice.css", results);
        Assert.Contains("drive/notes/voice-plan.md", results);
        Assert.DoesNotContain(results, NoeComposerContext.IsSecretPath);

        var all = NoeComposerContext.SearchFiles(ProjectFiles, "");
        Assert.DoesNotContain("api/.env", all);
        Assert.DoesNotContain("api/.env.local", all);
        Assert.DoesNotContain("api/certs/server.pem", all);
        Assert.DoesNotContain("api/.ssh/config", all);
        Assert.Contains("api/.env.example", all);

        Assert.Equal(["api/src/Program.cs"], NoeComposerContext.SearchFiles(ProjectFiles, "asprog"));
        Assert.Empty(NoeComposerContext.SearchFiles(ProjectFiles, "env.local"));
        Assert.Equal(3, NoeComposerContext.SearchFiles(ProjectFiles, "", 3).Count);
    }

    [Fact]
    public void SearchFiles_CapsResults()
    {
        var many = Enumerable.Range(0, 500).Select(i => $"api/src/File{i:000}.cs");

        Assert.Equal(NoeComposerContext.MaxFileResults, NoeComposerContext.SearchFiles(many, "file").Count);
    }

    [Fact]
    public void AttachRefusal_EnforcesSizeCapBinaryAndSecrets()
    {
        Assert.Null(NoeComposerContext.AttachRefusal("api/src/Program.cs", "Console.WriteLine();"));
        Assert.NotNull(NoeComposerContext.AttachRefusal("api/.env", "A=1"));
        Assert.NotNull(NoeComposerContext.AttachRefusal("api/src/Program.cs", null));
        Assert.NotNull(NoeComposerContext.AttachRefusal("api/src/Big.cs", new string('x', NoeComposerContext.MaxAttachBytes + 1)));
        Assert.NotNull(NoeComposerContext.AttachRefusal("api/src/Keys.cs", "var k = \"AKIAABCDEFGHIJKLMNOP\";"));
    }

    // ------------------------------------------------------------------ slash menu

    [Fact]
    public void SlashItems_ListsCommandsThenSkillsAndFilters()
    {
        var skills = new[] { ("flaky-test-triage", "Flaky test triage", "Triage flaky tests"), ("release-notes", "Release notes", "Draft notes") };

        var all = NoeComposerContext.SlashItems(Commands, skills, "");
        Assert.Equal(["/compact", "/fleet", "$flaky-test-triage", "$release-notes"], all.Select(i => i.Insert));
        Assert.True(all[2].IsSkill);
        Assert.Equal("/flaky-test-triage", all[2].Label);

        var fl = NoeComposerContext.SlashItems(Commands, skills, "fl");
        Assert.Equal(["/fleet", "$flaky-test-triage"], fl.Select(i => i.Insert));

        Assert.Equal(["$release-notes"], NoeComposerContext.SlashItems(Commands, skills, "draft").Select(i => i.Insert));
    }

    // ------------------------------------------------------------------ stash

    [Fact]
    public void Stash_PushDedupesKeepsNewestFirstAndCaps()
    {
        IReadOnlyList<NoePromptStashEntry> stash = [];
        for (int i = 0; i < NoeComposerContext.MaxStashEntries + 5; i++)
            stash = NoeComposerContext.Push(stash, $"prompt {i}", Now.AddMinutes(i), $"st-{i}");

        Assert.Equal(NoeComposerContext.MaxStashEntries, stash.Count);
        Assert.Equal($"prompt {NoeComposerContext.MaxStashEntries + 4}", stash[0].Prompt);

        stash = NoeComposerContext.Push(stash, "prompt 10", Now.AddHours(1), "st-again");
        Assert.Equal("st-again", stash[0].Id);
        Assert.Single(stash, e => e.Prompt == "prompt 10");
    }

    [Fact]
    public void Stash_RefusesEmptyOversizedAndSecretPrompts_AndSanitizesStorage()
    {
        Assert.NotNull(NoeComposerContext.StashRefusal("   "));
        Assert.NotNull(NoeComposerContext.StashRefusal(new string('a', NoeComposerContext.MaxStashChars + 1)));
        Assert.NotNull(NoeComposerContext.StashRefusal("use ghp_abcdefghijklmnopqrstuvwxyz0123456789"));
        Assert.Null(NoeComposerContext.StashRefusal("finish the refactor"));

        var sanitized = NoeComposerContext.Sanitize(
        [
            new NoePromptStashEntry("a", "ok", Now),
            null,
            new NoePromptStashEntry("", "no id", Now),
            new NoePromptStashEntry("a", "duplicate id", Now),
            new NoePromptStashEntry("b", "-----BEGIN RSA PRIVATE KEY-----", Now),
            new NoePromptStashEntry("c", "fine too", Now)
        ]);
        Assert.Equal(["a", "c"], sanitized.Select(e => e.Id));
        Assert.Equal("a b c", NoeComposerContext.Snippet("a\n  b\tc"));
    }

    // ------------------------------------------------------------------ rendering

    [Fact]
    public async Task Renders_FileMentionMenu_FromProjectFileService_WithoutSecrets()
    {
        var files = Substitute.For<INoeProjectFileService>();
        files.ListFilesAsync(Arg.Any<ViewerContext>(), Arg.Any<ProjectId>(), Arg.Any<CancellationToken>())
            .Returns(ProjectFiles);
        await using var provider = CreateProvider(files);
        var state = provider.GetRequiredService<NoeAppState>();
        await state.FocusProjectAsync("noe");

        var html = await RenderAsync(provider, new Dictionary<string, object?>
        {
            ["AppState"] = state,
            ["Text"] = "look at @",
            ["OnAttach"] = EventCallback.Factory.Create<NoeComposerAttachment>(new object(), _ => { })
        });

        Assert.Contains("data-noe-ctx-menu=\"open\"", html, StringComparison.Ordinal);
        Assert.Contains("data-kind=\"file\"", html, StringComparison.Ordinal);
        Assert.Contains("role=\"listbox\"", html, StringComparison.Ordinal);
        Assert.Contains("data-path=\"api/src/Program.cs\"", html, StringComparison.Ordinal);
        Assert.Contains("data-path=\"web/src/components/VoiceComposer.razor\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("data-path=\"api/.env\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("server.pem", html, StringComparison.Ordinal);
        Assert.DoesNotContain(".ssh", html, StringComparison.Ordinal);
        Assert.Contains("aria-selected=\"true\"", html, StringComparison.Ordinal);
        Assert.Contains("Attach contents of api/src/Program.cs", html, StringComparison.Ordinal);
        // Icon conventions: each row leads with its file-type icon, attach is a paperclip, the active row shows its Enter hint.
        Assert.Contains("#icon-file-code", html, StringComparison.Ordinal);
        Assert.Contains("data-icon=\"paperclip\"", html, StringComparison.Ordinal);
        Assert.Single(Regex.Matches(html, "noe-ctx__enter"));
        await files.Received(1).ListFilesAsync(Viewer, SeededIds.ProjectNoe, Arg.Any<CancellationToken>());
    }

    [Fact]
    public async Task Renders_SlashMenu_WithBuiltInsAndLearnedSkills()
    {
        await using var provider = CreateProvider();
        var state = provider.GetRequiredService<NoeAppState>();
        await state.FocusProjectAsync("noe");

        var html = await RenderAsync(provider, new Dictionary<string, object?>
        {
            ["AppState"] = state,
            ["Text"] = "/",
            ["Commands"] = Commands
        });
        var text = WebUtility.HtmlDecode(html);

        Assert.Contains("data-kind=\"slash\"", html, StringComparison.Ordinal);
        Assert.Contains("data-slash=\"/compact\"", html, StringComparison.Ordinal);
        Assert.Contains("data-slash=\"$flaky-test-triage\" data-skill=\"true\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("disabled-skill", html, StringComparison.Ordinal);
        Assert.Contains("Commands & skills", text, StringComparison.Ordinal);
        // Skills lead with wand-sparkles, the menu title with square-slash.
        Assert.Contains("data-icon=\"wand-sparkles\"", html, StringComparison.Ordinal);
        Assert.Contains("data-icon=\"square-slash\"", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Renders_StashStripAndDrawer_AndStaysClosedWhenDisabled()
    {
        await using var provider = CreateProvider();
        var state = provider.GetRequiredService<NoeAppState>();

        var html = await RenderAsync(provider, new Dictionary<string, object?>
        {
            ["AppState"] = state,
            ["InitialStash"] = new[] { new NoePromptStashEntry("st-1", "Finish the\nmigration plan", Now) },
            ["StashInitiallyOpen"] = true
        });

        Assert.Contains("data-kind=\"stash\"", html, StringComparison.Ordinal);
        Assert.Contains("data-stash-id=\"st-1\"", html, StringComparison.Ordinal);
        Assert.Contains("Finish the migration plan", html, StringComparison.Ordinal);
        Assert.Contains("data-prompt-stash-badge=\"true\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Stash this prompt\"", html, StringComparison.Ordinal);
        // Stash is an archive; the stashed (queued) count carries a clock.
        Assert.Contains("data-icon=\"archive\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"1 stashed prompt\"", html, StringComparison.Ordinal);
        Assert.Contains("#icon-clock", html, StringComparison.Ordinal);

        var disabled = await RenderAsync(provider, new Dictionary<string, object?>
        {
            ["AppState"] = state,
            ["Text"] = "@",
            ["Files"] = ProjectFiles,
            ["Disabled"] = true
        });
        Assert.DoesNotContain("data-noe-ctx-menu", disabled, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Keyboard_EnterInsertsSelectedFile_ArrowsMove_EscapeCloses()
    {
        await using var provider = CreateProvider();
        var state = provider.GetRequiredService<NoeAppState>();
        string? changed = null;

        await WithHostAsync(provider, new Dictionary<string, object?>
        {
            ["AppState"] = state,
            ["Text"] = "check @voice",
            ["Files"] = ProjectFiles,
            ["TextChanged"] = EventCallback.Factory.Create<string>(new object(), v => changed = v)
        }, async ctx =>
        {
            Assert.True(ctx.MenuOpen);
            Assert.True(await ctx.OnMenuKey("ArrowDown"));
            Assert.True(await ctx.OnMenuKey("ArrowUp"));
            Assert.True(await ctx.OnMenuKey("Enter"));
            Assert.Equal("check @api/src/VoiceService.cs ", changed);
            Assert.False(await ctx.OnMenuKey("x"));
        });

        await WithHostAsync(provider, new Dictionary<string, object?>
        {
            ["AppState"] = state,
            ["Text"] = "@voice",
            ["Files"] = ProjectFiles
        }, async ctx =>
        {
            Assert.True(await ctx.OnMenuKey("Escape"));
            Assert.False(ctx.MenuOpen);
        });
    }

    [Fact]
    public async Task Keyboard_EnterOnSlashSkillInsertsSkillToken()
    {
        await using var provider = CreateProvider();
        var state = provider.GetRequiredService<NoeAppState>();
        await state.FocusProjectAsync("noe");
        string? changed = null;

        await WithHostAsync(provider, new Dictionary<string, object?>
        {
            ["AppState"] = state,
            ["Text"] = "/flaky",
            ["Commands"] = Commands,
            ["TextChanged"] = EventCallback.Factory.Create<string>(new object(), v => changed = v)
        }, async ctx =>
        {
            Assert.True(await ctx.OnMenuKey("Enter"));
            Assert.Equal("$flaky-test-triage ", changed);
        });
    }

    [Fact]
    public async Task Stash_ClearsComposer_AndRestoreSwapsWithoutLosingText()
    {
        await using var provider = CreateProvider();
        var state = provider.GetRequiredService<NoeAppState>();
        var changes = new List<string>();

        await WithHostAsync(provider, new Dictionary<string, object?>
        {
            ["AppState"] = state,
            ["Text"] = "first draft",
            ["InitialStash"] = Array.Empty<NoePromptStashEntry>(),
            ["TextChanged"] = EventCallback.Factory.Create<string>(new object(), changes.Add)
        }, async ctx =>
        {
            await ctx.StashAsync();
            Assert.Equal("", changes[^1]);
            var stashed = Assert.Single(ctx.Stash);
            Assert.Equal("first draft", stashed.Prompt);

#pragma warning disable BL0005 // simulate the parent pushing new composer text
            ctx.Text = "second draft";
            await ctx.RestoreAsync(stashed.Id);
            Assert.Equal("first draft", changes[^1]);
            Assert.Equal("second draft", Assert.Single(ctx.Stash).Prompt);

            ctx.Text = "token ghp_abcdefghijklmnopqrstuvwxyz0123456789";
#pragma warning restore BL0005
            await ctx.StashAsync();
            Assert.Single(ctx.Stash);
        });
    }

    [Fact]
    public async Task VoiceComposer_HostsComposerContext()
    {
        await using var provider = CreateProvider();
        var state = provider.GetRequiredService<NoeAppState>();
        await state.FocusProjectAsync("noe");

        var html = await RenderComponentAsync<VoiceComposer>(provider, new Dictionary<string, object?>());

        Assert.Contains("data-noe-ctx", html, StringComparison.Ordinal);
        Assert.DoesNotContain("noe-vcomposer__quickbar", html, StringComparison.Ordinal);
    }

    [Fact]
    public void Stylesheet_UsesTokensAndMobileTargets()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "Noe.slnx")))
            dir = dir.Parent;
        Assert.NotNull(dir);
        var css = File.ReadAllText(Path.Combine(dir.FullName, "src", "Noe.Web", "wwwroot", "css", "composer-context.css"));

        Assert.Contains("@media (pointer: coarse)", css, StringComparison.Ordinal);
        Assert.Contains("min-height: 44px", css, StringComparison.Ordinal);
        Assert.Contains("prefers-reduced-motion", css, StringComparison.Ordinal);
        Assert.DoesNotMatch(@"#[0-9a-fA-F]{3,8}\b", css);
        Assert.Equal(css.Count(c => c == '{'), css.Count(c => c == '}'));
    }

    // ------------------------------------------------------------------ helpers

    private static ServiceProvider CreateProvider(INoeProjectFileService? files = null)
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddNoeSeededProjections();
        services.AddSingleton<INoeRichProjectionReader>(sp => sp.GetRequiredService<SeededNoeProjectionReader>());
        services.AddSingleton<INoeBlazorViewerAccessor>(new FixedViewer(Viewer));
        services.AddNoeBlazorUi().AddBlueprintTestServices();

        var intel = Substitute.For<INoeBotIntelligenceService>();
        intel.GetSoulAsync(Arg.Any<ViewerContext>(), Arg.Any<ProjectId>(), Arg.Any<CancellationToken>())
            .Returns(new BotSoulSnapshot(SeededIds.ProjectNoe, "# Noe", "", [], 1, Now));
        intel.ListRoutinesAsync(Arg.Any<ViewerContext>(), Arg.Any<ProjectId>(), Arg.Any<CancellationToken>())
            .Returns(Array.Empty<BotRoutineSummary>());
        intel.ListSkillsAsync(Arg.Any<ViewerContext>(), Arg.Any<ProjectId>(), Arg.Any<CancellationToken>())
            .Returns(
            [
                new LearnedSkillSummary("sk-1", SeededIds.ProjectNoe, "flaky-test-triage", "Flaky test triage", "Triage flaky tests",
                    "# SKILL.md", null, true, true, 1, Now, Now),
                new LearnedSkillSummary("sk-2", SeededIds.ProjectNoe, "disabled-skill", "Disabled", "Off",
                    "# SKILL.md", null, true, false, 1, Now, Now)
            ]);
        services.AddSingleton(intel);
        if (files is not null)
            services.AddSingleton(files);
        return services.BuildServiceProvider();
    }

    private sealed class FixedViewer(ViewerContext? viewer) : INoeBlazorViewerAccessor
    {
        public ValueTask<ViewerContext?> GetViewerAsync(CancellationToken ct = default) => ValueTask.FromResult(viewer);
    }

    [Theory]
    [InlineData("api/src/Program.cs", null, "file-code")]
    [InlineData("README.md", null, "file-text")]
    [InlineData("appsettings.json", null, "file-json")]
    [InlineData("docker/Dockerfile", null, "file-cog")]
    [InlineData("assets/logo.png", null, "file-image")]
    [InlineData("scripts/deploy.sh", null, "file-terminal")]
    [InlineData("web/src/", null, "folder")]
    [InlineData("https://example.com/spec", null, "link")]
    [InlineData("voice snippet", "audio", "file-audio")]
    [InlineData("Release notes", "thread", "message-square")]
    [InlineData("LICENSE", null, "file")]
    public void ContextIcon_MapsKindsAndFileTypesToOneIconEach(string name, string? kind, string expected) =>
        Assert.Equal(expected, NoeComposerContext.ContextIcon(name, kind));

    private static Task<string> RenderAsync(IServiceProvider services, IReadOnlyDictionary<string, object?> parameters) =>
        RenderComponentAsync<ComposerContext>(services, parameters);

    private static async Task<string> RenderComponentAsync<TComponent>(IServiceProvider services, IReadOnlyDictionary<string, object?> parameters)
        where TComponent : IComponent
    {
        await using var renderer = new HtmlRenderer(services, services.GetRequiredService<ILoggerFactory>());
        return await renderer.Dispatcher.InvokeAsync(async () =>
        {
            var root = await renderer.RenderComponentAsync<TComponent>(ParameterView.FromDictionary(new Dictionary<string, object?>(parameters)));
            return root.ToHtmlString();
        });
    }

    private static async Task WithHostAsync(IServiceProvider services, IReadOnlyDictionary<string, object?> parameters,
        Func<ComposerContext, Task> act)
    {
        await using var renderer = new HtmlRenderer(services, services.GetRequiredService<ILoggerFactory>());
        ComposerContext? captured = null;
        await renderer.Dispatcher.InvokeAsync(async () =>
        {
            await renderer.RenderComponentAsync<Host>(ParameterView.FromDictionary(new Dictionary<string, object?>
            {
                [nameof(Host.Parameters)] = parameters,
                [nameof(Host.Capture)] = (Action<ComposerContext>)(c => captured = c)
            }));
            Assert.NotNull(captured);
            await act(captured!);
        });
    }

    private sealed class Host : ComponentBase
    {
        [Parameter] public Action<ComposerContext>? Capture { get; set; }

        [Parameter] public IReadOnlyDictionary<string, object?> Parameters { get; set; } = new Dictionary<string, object?>();

        protected override void BuildRenderTree(RenderTreeBuilder builder)
        {
            builder.OpenComponent<ComposerContext>(0);
            foreach (var (name, value) in Parameters)
                builder.AddAttribute(1, name, value);
            builder.AddComponentReferenceCapture(2, r => Capture?.Invoke((ComposerContext)r));
            builder.CloseComponent();
        }
    }
}
