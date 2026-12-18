using Markdig;
using Markdig.Renderers;
using Markdig.Renderers.Html;
using Markdig.Syntax;
using Markdig.Syntax.Inlines;
using Microsoft.AspNetCore.Components;
using Noe.Web.Components.Models;

namespace Noe.Web.Components.Rendering;

/// <summary>
/// Thread-safe static Markdig renderer with <see cref="MarkdownExtensions.DisableHtml"/> enabled
/// and strict link URL sanitization so model-authored HTML or dangerous URI schemes never execute.
/// </summary>
public static class NoeMarkdownRenderer
{
    public static readonly MarkdownPipeline Pipeline = new MarkdownPipelineBuilder()
        .UsePipeTables()
        .UseEmphasisExtras()
        .UseTaskLists()
        .UseAutoLinks()
        .UseListExtras()
        .UseDefinitionLists()
        .DisableHtml()
        .Build();

    public static string RenderToHtml(string? markdown)
    {
        if (string.IsNullOrEmpty(markdown))
        {
            return string.Empty;
        }

        var document = Markdown.Parse(markdown, Pipeline);
        SanitizeLinks(document);

        using var writer = new StringWriter();
        var renderer = new HtmlRenderer(writer);
        Pipeline.Setup(renderer);
        renderer.Render(document);
        writer.Flush();
        return writer.ToString();
    }

    public static MarkupString RenderToMarkupString(string? markdown) =>
        new(RenderToHtml(markdown));

    private static void SanitizeLinks(MarkdownDocument document)
    {
        foreach (var link in document.Descendants<LinkInline>())
        {
            var sanitized = NoeDisplayHelpers.SanitizeUrl(link.Url);
            if (sanitized is null)
            {
                link.Url = "#";
                continue;
            }

            link.Url = sanitized;
            if (!link.IsImage && IsExternalHttpLink(sanitized))
            {
                var attrs = link.GetAttributes();
                attrs.AddPropertyIfNotExist("rel", "noopener noreferrer");
            }
        }

        foreach (var autoLink in document.Descendants<AutolinkInline>())
        {
            var sanitized = NoeDisplayHelpers.SanitizeUrl(autoLink.Url);
            if (sanitized is null)
            {
                autoLink.Url = "#";
                continue;
            }

            autoLink.Url = sanitized;
            if (IsExternalHttpLink(sanitized))
            {
                var attrs = autoLink.GetAttributes();
                attrs.AddPropertyIfNotExist("rel", "noopener noreferrer");
            }
        }
    }

    private static bool IsExternalHttpLink(string url) =>
        url.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
        url.StartsWith("https://", StringComparison.OrdinalIgnoreCase);
}
