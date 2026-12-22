using System.Text.RegularExpressions;
using System.Text.Encodings.Web;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Web;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Noe.Web.Blazor.Components;
using Noe.Web.Blazor.State;
using Noe.Web.Projections;

namespace Noe.Web.Tests.Blazor;

public sealed class MonacoAndMarkdownViewTests
{
    public static TheoryData<string, string, string> Languages => new()
    {
        { "csharp", "C#", "public record Entry(int Id);" },
        { "markdown", "Markdown", "# Release notes" },
        { "razor", "Razor", "<h1>@Title</h1>" },
        { "json", "JSON", """{"enabled": true}""" },
        { "yaml", "YAML", "enabled: true" }
    };

    [Theory]
    [InlineData("src/App.CS", " C# title=App.cs ", "csharp")]
    [InlineData("scripts/init.csx", "cs", "csharp")]
    [InlineData("docs/README.MD", "md", "markdown")]
    [InlineData("Pages/Index.razor", "cshtml", "razor")]
    [InlineData("settings.json", "JSONC", "json")]
    [InlineData("deploy/config.yml", "yml", "yaml")]
    [InlineData("tools/build.py", "python", "python")]
    [InlineData("Noe.Web.csproj", "xml", "xml")]
    [InlineData("Cargo.toml", "toml", "ini")]
    [InlineData("infra/main.tf", "terraform", "hcl")]
    [InlineData("unknown.xyz", "unknown", "plaintext")]
    [InlineData(null, null, "plaintext")]
    public void Languages_MapPathsAndFenceAliasesToMonacoIds(string? path, string? info, string expected)
    {
        Assert.Equal(expected, NoeLanguages.FromPath(path));
        Assert.Equal(expected, NoeLanguages.FromFenceInfo(info));
    }

    [Theory]
    [MemberData(nameof(Languages))]
    public async Task Editor_SelectsLanguageAndRendersReadOnlySource(string language, string label, string source)
    {
        var html = await RenderAsync<NoeMonacoEditor>(new()
        {
            [nameof(NoeMonacoEditor.Language)] = language,
            [nameof(NoeMonacoEditor.Value)] = source,
            [nameof(NoeMonacoEditor.ReadOnly)] = true
        });

        Assert.Contains($"data-language=\"{language}\"", html);
        Assert.Contains($"<option value=\"{language}\" selected>{label}</option>", html);
        AssertCopySource(html, "Copy file contents", "<code", $" class=\"language-{language}\">{HtmlEncoder.Default.Encode(source)}</code>");
        Assert.DoesNotContain("title=\"Save ", html);
    }

    [Theory]
    [MemberData(nameof(Languages))]
    public async Task DiffEditor_LabelsBothSidesOfInlineDiff(string language, string label, string source)
    {
        var html = await RenderAsync<NoeMonacoDiffEditor>(new()
        {
            [nameof(NoeMonacoDiffEditor.Language)] = language,
            [nameof(NoeMonacoDiffEditor.Original)] = source,
            [nameof(NoeMonacoDiffEditor.Modified)] = source + "\n",
            [nameof(NoeMonacoDiffEditor.SideBySide)] = false
        });

        Assert.Contains("data-layout=\"inline\"", html);
        Assert.Contains($"<option value=\"{language}\" selected>{label}</option>", html);
        var original = HtmlEncoder.Default.Encode(source);
        var modified = HtmlEncoder.Default.Encode(source + "\n");
        AssertCopySource(html, "Copy original file", "<pre", $" aria-label=\"Original\"><code class=\"language-{language}\">{original}</code>");
        AssertCopySource(html, "Copy modified file", "<pre", $" aria-label=\"Modified\"><code class=\"language-{language}\">{modified}</code>");
    }

    [Theory]
    [MemberData(nameof(Languages))]
    public async Task MarkdownCodeView_UsesFenceLanguageForColorizationAndActions(string language, string label, string source)
    {
        var html = await RenderAsync<NoeMarkdownCodeView>(new()
        {
            [nameof(NoeMarkdownCodeView.Markdown)] = $"```{language}\n{source}\n```"
        });

        Assert.Equal(label, NoeLanguages.Label(language));
        Assert.Contains($"data-noe-colorize=\"{language}\"", html);
        Assert.Contains($"aria-label=\"Copy {label} code\"", html);
        Assert.Contains("aria-label=\"Open in Monaco editor\"", html);
        AssertCopySource(html, $"Copy {label} code", "<code", $" class=\"language-{language}\" data-lang=\"{language}\">{HtmlEncoder.Default.Encode(source)}</code>");
    }

    private static void AssertCopySource(string html, string label, string openingTag, string source)
    {
        var match = Regex.Match(html, Regex.Escape(openingTag) + " id=\"([a-z0-9-]+)\"" + Regex.Escape(source));
        Assert.True(match.Success, $"Expected the copy source with exact markup and contents: {source}");
        var target = match.Groups[1].Value;
        Assert.Contains($"data-copy-target=\"{target}\" aria-label=\"{label}\"", html);
    }

    [Fact]
    public void DiffText_ReconstructsContextEditsAndGapsAcrossHunks()
    {
        var file = new SeededDiffFile("src/App.cs", 2, 1,
        [
            new("@@ -1,2 +1,2 @@", [
                new(' ', 1, 1, "class App {"),
                new('-', 2, null, "    int oldValue;"),
                new('+', null, 2, "    int newValue;")
            ]),
            new("@@ -10 +10,2 @@", [
                new('+', null, 10, "    bool enabled;"),
                new(' ', 10, 11, "}")
            ])
        ], []);

        var (original, modified) = NoeDiffText.Reconstruct(file);

        Assert.Equal("class App {\n    int oldValue;\n⋯\n}\n", original);
        Assert.Equal("class App {\n    int newValue;\n⋯\n    bool enabled;\n}\n", modified);
    }

    [Fact]
    public async Task MarkdownProse_EscapesScriptsAndNeutralizesJavascriptLinksAroundFences()
    {
        const string markdown = """
            <script>alert(1)</script>

            ```cs
            int n = 1;
            ```

            [unsafe](javascript:alert(1)) and [docs](/docs)
            """;

        var segments = NoeMarkdownSegments.Split(markdown);
        Assert.Equal(3, segments.Count);
        Assert.Contains("&lt;script&gt;alert(1)&lt;/script&gt;", segments[0].Html);
        Assert.Equal(("csharp", "int n = 1;"), (segments[1].Language, segments[1].Code));
        Assert.Contains("<a href=\"#\">unsafe</a>", segments[2].Html);

        var html = await RenderAsync<NoeMarkdownCodeView>(new() { [nameof(NoeMarkdownCodeView.Markdown)] = markdown });
        Assert.DoesNotContain("<script", html, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("javascript:", html, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("&lt;script&gt;alert(1)&lt;/script&gt;", html);
        Assert.Contains("<a href=\"#\">unsafe</a>", html);
        Assert.Contains("<a href=\"/docs\">docs</a>", html);
    }

    [Theory]
    [InlineData("csharp", """var example = "<script>alert(1)</script> javascript:alert(1)";""")]
    [InlineData("markdown", "<script>alert(1)</script> [example](javascript:alert(1))")]
    public async Task FencedCode_PreservesPayloadAsInertSourceInAllViews(string language, string source)
    {
        var markdown = $"```{language}\n{source}\n```";
        var segment = Assert.Single(NoeMarkdownSegments.Split(markdown));
        Assert.True(segment.IsCode);
        Assert.Equal(language, segment.Language);
        Assert.Equal(source, segment.Code);
        Assert.Empty(segment.Html);

        var view = await RenderAsync<NoeMarkdownCodeView>(new() { [nameof(NoeMarkdownCodeView.Markdown)] = markdown });
        var editor = await RenderAsync<NoeMonacoEditor>(new()
        {
            [nameof(NoeMonacoEditor.Language)] = language,
            [nameof(NoeMonacoEditor.Value)] = source
        });
        var diff = await RenderAsync<NoeMonacoDiffEditor>(new()
        {
            [nameof(NoeMonacoDiffEditor.Language)] = language,
            [nameof(NoeMonacoDiffEditor.Original)] = source,
            [nameof(NoeMonacoDiffEditor.Modified)] = source
        });

        foreach (var html in new[] { view, editor, diff })
        {
            Assert.DoesNotContain("<script", html, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("href=\"javascript:", html, StringComparison.OrdinalIgnoreCase);
            Assert.Contains("&lt;script&gt;alert(1)&lt;/script&gt;", html);
            Assert.Contains($">{HtmlEncoder.Default.Encode(source)}</code>", html);
        }
    }

    private static async Task<string> RenderAsync<T>(Dictionary<string, object?> parameters) where T : IComponent
    {
        await using var services = new ServiceCollection().AddLogging().AddBlueprintTestServices().BuildServiceProvider();
        await using var renderer = new HtmlRenderer(services, services.GetRequiredService<ILoggerFactory>());
        return await renderer.Dispatcher.InvokeAsync(async () =>
        {
            var root = await renderer.RenderComponentAsync<T>(ParameterView.FromDictionary(parameters));
            return root.ToHtmlString();
        });
    }
}
