using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Web;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Noe.Web.Blazor.Components;
using Noe.Web.Blazor.State;

namespace Noe.Web.Tests.Blazor;

public sealed class CodeWorkspaceTests
{
    [Fact]
    public async Task SmallProject_ShowsTreeTabsAndStatusBar()
    {
        var active = Document("src/App/Program.cs");
        var html = await RenderAsync(new()
        {
            [nameof(CodeWorkspace.Files)] = new[] { "README.md", "src/App/Program.cs", "tests/App/Program.cs" },
            [nameof(CodeWorkspace.Documents)] = new[] { active, Document("tests/App/Program.cs") },
            [nameof(CodeWorkspace.Active)] = active,
            [nameof(CodeWorkspace.Changed)] = new[] { "README.md" },
            [nameof(CodeWorkspace.ReadOnlyNote)] = (Func<NoeEditorDocument, string?>)(d => d == active ? "Written by the bot" : null)
        });

        // Folders with a single subfolder share one row, and two open files with the same name show their folders.
        Assert.Contains("title=\"src/App\" aria-expanded=\"true\"", html);
        Assert.Contains("title=\"src/App/Program.cs\" aria-current=\"true\"", html);
        Assert.Contains("<span class=\"noe-ide__dir\">src/App</span>", html);
        Assert.Contains("aria-label=\"Close Program.cs\"", html);
        Assert.Contains("title=\"README.md\" data-changed=\"true\"", html);
        Assert.Contains("Ln 1, Col 1", html);
        Assert.Contains("Written by the bot", html);
        // Without the matching callbacks there is nothing to create, refresh or search.
        Assert.DoesNotContain("New file", html);
        Assert.DoesNotContain("Refresh files", html);
        Assert.DoesNotContain("Search in files", html);
    }

    [Fact]
    public async Task LargeProject_OpensOnlyTheFoldersOfTheCurrentFile()
    {
        var files = Enumerable.Range(0, 50).SelectMany(i => new[] { $"lib{i}/a.cs", $"lib{i}/sub/b.cs" }).ToArray();
        var active = Document("lib7/sub/b.cs");
        var html = await RenderAsync(new()
        {
            [nameof(CodeWorkspace.Files)] = files,
            [nameof(CodeWorkspace.Documents)] = new[] { active },
            [nameof(CodeWorkspace.Active)] = active
        });

        Assert.Contains("title=\"lib7/sub/b.cs\"", html);
        Assert.Contains("title=\"lib7/a.cs\"", html);
        Assert.Contains("title=\"lib8\" aria-expanded=\"false\"", html);
        Assert.DoesNotContain("title=\"lib8/a.cs\"", html);
    }

    [Fact]
    public async Task OpenFiles_KeepTheirTabs_AndClosingOneShowsItsNeighbour()
    {
        await using var state = new NoeAppState(new ServiceCollection().BuildServiceProvider());
        foreach (var path in new[] { "a.cs", "b.cs", "c.cs" })
            state.OpenInEditor(Document(path));
        state.OpenInEditor(Document("b.cs") with { Content = "new" });

        Assert.Equal(["a.cs", "b.cs", "c.cs"], state.OpenDocuments.Select(d => d.Path));
        Assert.Equal("new", state.ActiveDocument?.Content);

        Assert.Null(state.CloseDocument("a.cs"));
        Assert.Equal("b.cs", state.ActiveDocument?.Path);
        Assert.Equal("c.cs", state.CloseDocument("b.cs")?.Path);
        Assert.Null(state.CloseDocument("c.cs"));
        Assert.Null(state.ActiveDocument);

        // Instructions belong to the Soul tool, so they never become a code tab.
        state.OpenInEditor(new("INSTRUCTIONS.md", "markdown", "", "soul"));
        Assert.Empty(state.OpenDocuments);
        Assert.Equal(NoeSidePaneTab.Soul, state.SidePaneTab);
    }

    private static NoeEditorDocument Document(string path) => new(path, NoeLanguages.FromPath(path), "// " + path, "drive");

    private static async Task<string> RenderAsync(Dictionary<string, object?> parameters)
    {
        await using var services = new ServiceCollection().AddLogging().AddBlueprintTestServices().BuildServiceProvider();
        await using var renderer = new HtmlRenderer(services, services.GetRequiredService<ILoggerFactory>());
        return await renderer.Dispatcher.InvokeAsync(async () =>
            (await renderer.RenderComponentAsync<CodeWorkspace>(ParameterView.FromDictionary(parameters))).ToHtmlString());
    }
}
