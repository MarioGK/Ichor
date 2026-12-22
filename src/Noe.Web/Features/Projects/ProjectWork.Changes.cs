using Noe.Web.Projections;

namespace Noe.Web.Features.Projects;

public sealed partial class ProjectWork
{
    /// <summary>What changed since the last commit, for the side pane.</summary>
    private static async Task<IReadOnlyList<SeededDiffFile>> ChangesAsync(string path, CancellationToken ct)
    {
        var files = new Dictionary<string, SeededDiffFile>(StringComparer.Ordinal);
        if (!Path.Exists(Path.Combine(path, ".git"))) return [];
        var status = await Git(path, ["status", "--porcelain=v1", "--no-renames", "-z"], ReadTimeout, ct, readOnly: true);
        foreach (var item in status.Stdout.Split('\0', StringSplitOptions.RemoveEmptyEntries).Take(300))
            if (item.Length > 3) files[item[3..]] = new(item[3..], 0, 0, [], []);
        if (files.Count == 0) return [];
        string[] options = ["--no-ext-diff", "--no-textconv", "--no-renames", "--no-color"];
        var diff = await Git(path, ["diff", .. options, "HEAD", "--"], ReadTimeout, ct, readOnly: true);
        if (diff.Stdout.Length == 0) diff = await Git(path, ["diff", "--cached", .. options, "--"], ReadTimeout, ct, readOnly: true);
        Parse(diff.Stdout[..Math.Min(diff.Stdout.Length, MaxPatchChars)], files);
        return [.. files.Values];
    }

    private const int MaxPatchChars = 512 * 1024;

    private static void Parse(string patch, Dictionary<string, SeededDiffFile> files)
    {
        string? path = null;
        List<SeededDiffHunk> hunks = [];
        List<SeededDiffLine>? lines = null;
        int added = 0, removed = 0, old = 0, current = 0;
        void Flush()
        {
            if (path is not null && files.ContainsKey(path)) files[path] = new(path, added, removed, hunks, []);
        }
        foreach (string line in patch.Split('\n').Take(20000))
        {
            if (line.StartsWith("diff --git ", StringComparison.Ordinal))
            {
                Flush();
                path = null; hunks = []; lines = null; added = removed = 0;
            }
            else if (lines is null && (line.StartsWith("--- a/", StringComparison.Ordinal) || line.StartsWith("+++ b/", StringComparison.Ordinal)))
                path = line[6..].TrimEnd('\t');
            else if (line.StartsWith("@@ ", StringComparison.Ordinal))
            {
                var parts = line.Split(' ', 4);
                if (parts.Length < 4 || !int.TryParse(parts[1][1..].Split(',')[0], out old)
                    || !int.TryParse(parts[2][1..].Split(',')[0], out current)) continue;
                lines = [];
                hunks.Add(new(line, lines));
            }
            else if (lines is not null && line.Length > 0 && line[0] is '+' or '-' or ' ')
            {
                if (line[0] == '+') added++;
                if (line[0] == '-') removed++;
                lines.Add(new(line[0], line[0] == '+' ? null : old++, line[0] == '-' ? null : current++, line[1..]));
            }
        }
        Flush();
    }
}
