using Markdig;
using Markdig.Syntax;
using Noe.Web.Components.Rendering;

namespace Noe.Web.Blazor.State;

/// <summary>A rendered Markdown run (<see cref="Html"/>) or a top-level fenced code block (<see cref="Code"/>).</summary>
public sealed record NoeMarkdownSegment(bool IsCode, string Html, string Code, string Language, string Info);

/// <summary>
/// Splits chat Markdown into sanitized HTML runs (via <see cref="NoeMarkdownRenderer"/>) and top-level fenced code
/// blocks, so Blazor can render each code block with Copy / Open in Monaco actions and Monaco colorization.
/// </summary>
public static class NoeMarkdownSegments
{
    public static IReadOnlyList<NoeMarkdownSegment> Split(string? markdown)
    {
        if (string.IsNullOrEmpty(markdown))
            return [];

        var document = Markdown.Parse(markdown, NoeMarkdownRenderer.Pipeline);
        if (document.Count == 0)
            return [];

        var segments = new List<NoeMarkdownSegment>();
        var runStart = 0;
        for (int i = 0; i < document.Count; i++)
        {
            if (document[i] is not FencedCodeBlock fenced)
                continue;

            AddHtmlSegment(segments, document, runStart, i);
            var info = fenced.Info ?? string.Empty;
            segments.Add(new NoeMarkdownSegment(true, string.Empty, fenced.Lines.ToString(), NoeLanguages.FromFenceInfo(info), info));
            runStart = i + 1;
        }

        AddHtmlSegment(segments, document, runStart, document.Count);
        return segments;
    }

    private static void AddHtmlSegment(List<NoeMarkdownSegment> segments, MarkdownDocument document, int startIndex, int endIndex)
    {
        if (startIndex >= endIndex)
            return;

        var html = NoeMarkdownRenderer.RenderBlocksToHtml(document, startIndex, endIndex);
        if (!string.IsNullOrWhiteSpace(html))
            segments.Add(new NoeMarkdownSegment(false, html, string.Empty, string.Empty, string.Empty));
    }
}
