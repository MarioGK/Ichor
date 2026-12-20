using Noe.Contracts.Ui;
using Noe.Policy.Engine;
using Noe.Primitives;

namespace Noe.Web.Blazor.Adapters;

public sealed record ProjectContentMatch(string Path, int Line, string Text);

public sealed partial class LiveProjectFileService
{
    public async Task<IReadOnlyList<ProjectContentMatch>> SearchContentsAsync(ViewerContext viewer, ProjectId projectId,
        string query, CancellationToken ct)
    {
        query = query.Trim();
        if (query.Length is < 1 or > 120 || query.Any(char.IsControl)) return [];
        var matches = new List<ProjectContentMatch>();
        int remaining = 400;
        long bytesRemaining = 12 * 1024 * 1024;
        var deadline = System.Diagnostics.Stopwatch.StartNew();

        foreach (var path in await ListFilesAsync(viewer, projectId, ct))
        {
            ct.ThrowIfCancellationRequested();
            if (deadline.Elapsed > TimeSpan.FromSeconds(4) || matches.Count == 40 || remaining == 0 || bytesRemaining <= 0)
                break;
            if (!TrySplit(path, out var alias, out var relative) || alias == "drive" || !CanSearch(relative))
                continue;
            remaining--;
            var content = await ReadFileAsync(viewer, projectId, path, ct);
            if (content is null) continue;
            bytesRemaining -= Utf8.GetByteCount(content);
            using var reader = new StringReader(content);
            for (int line = 1; reader.ReadLine() is { } text && matches.Count < 40; line++)
            {
                int match = text.IndexOf(query, StringComparison.OrdinalIgnoreCase);
                if (match < 0) continue;
                int start = Math.Max(0, match - 30);
                matches.Add(new(path, line, text.Substring(start, Math.Min(160, text.Length - start))));
            }
        }
        return matches;
    }

    private static bool CanSearch(string relative) =>
        !ProtectedPathEvaluator.Default.IsProtected(relative, out _) &&
        !relative.Split('/').Any(part =>
            part.StartsWith(".", StringComparison.Ordinal) ||
            part.Contains("credential", StringComparison.OrdinalIgnoreCase) ||
            part.Contains("secret", StringComparison.OrdinalIgnoreCase) ||
            Path.GetExtension(part).ToLowerInvariant() is ".pem" or ".key" or ".p12" or ".pfx" or ".kdbx");
}
