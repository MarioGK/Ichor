using Markdig;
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

        // Uses Markdig's built-in pooled HtmlRenderer + StringWriter cache attached to Pipeline.
        return Markdown.ToHtml(document, Pipeline);
    }

    public static MarkupString RenderToMarkupString(string? markdown) =>
        new(RenderToHtml(markdown));

    private static void SanitizeLinks(MarkdownDocument document) =>
        SanitizeBlock(document);

    private static void SanitizeBlock(ContainerBlock container)
    {
        int count = container.Count;
        for (int i = 0; i < count; i++)
        {
            Block block = container[i];
            if (block is ContainerBlock nested)
            {
                SanitizeBlock(nested);
            }
            else if (block is LeafBlock { Inline: { } inline })
            {
                SanitizeInline(inline);
            }
        }
    }

    private static void SanitizeInline(ContainerInline container)
    {
        for (Inline? child = container.FirstChild; child is not null; child = child.NextSibling)
        {
            if (child is LinkInline link)
            {
                SanitizeLinkInline(link);
                if (link.FirstChild is not null)
                    SanitizeInline(link);
            }
            else if (child is AutolinkInline autoLink)
            {
                SanitizeAutolinkInline(autoLink);
            }
            else if (child is ContainerInline nested)
            {
                SanitizeInline(nested);
            }
        }
    }

    private static void SanitizeLinkInline(LinkInline link)
    {
        var sanitized = NoeDisplayHelpers.SanitizeUrl(link.Url);
        if (sanitized is null)
        {
            link.Url = "#";
            return;
        }

        link.Url = sanitized;
        if (!link.IsImage && IsExternalHttpLink(sanitized))
        {
            var attrs = link.GetAttributes();
            attrs.AddPropertyIfNotExist("rel", "noopener noreferrer");
        }
    }

    private static void SanitizeAutolinkInline(AutolinkInline autoLink)
    {
        var sanitized = NoeDisplayHelpers.SanitizeUrl(autoLink.Url);
        if (sanitized is null)
        {
            autoLink.Url = "#";
            return;
        }

        autoLink.Url = sanitized;
        if (IsExternalHttpLink(sanitized))
        {
            var attrs = autoLink.GetAttributes();
            attrs.AddPropertyIfNotExist("rel", "noopener noreferrer");
        }
    }

    private static bool IsExternalHttpLink(string url) =>
        url.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
        url.StartsWith("https://", StringComparison.OrdinalIgnoreCase);
}
