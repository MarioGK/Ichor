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
        var segments = new List<NoeMarkdownSegment>();
        var cursor = 0;
        foreach (var block in document)
        {
            if (block is not FencedCodeBlock fenced)
                continue;

            var start = Math.Clamp(fenced.Span.Start, cursor, markdown.Length);
            AddText(segments, markdown[cursor..start]);
            var info = fenced.Info ?? string.Empty;
            segments.Add(new NoeMarkdownSegment(true, string.Empty, fenced.Lines.ToString(), NoeLanguages.FromFenceInfo(info), info));
            cursor = Math.Clamp(fenced.Span.End + 1, start, markdown.Length);
        }

        AddText(segments, markdown[cursor..]);
        return segments;
    }

    private static void AddText(List<NoeMarkdownSegment> segments, string text)
    {
        if (string.IsNullOrWhiteSpace(text))
            return;

        segments.Add(new NoeMarkdownSegment(false, NoeMarkdownRenderer.RenderToHtml(text), string.Empty, string.Empty, string.Empty));
    }
}
