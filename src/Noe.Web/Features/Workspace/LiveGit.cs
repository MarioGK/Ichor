using System.Diagnostics;
using System.Text;
using Noe.Primitives;
using static Noe.Web.Projections.Live.SqliteLiveWorkspaceStore;

namespace Noe.Web.Projections.Live;

internal static class LiveGit
{
    internal static bool Has(this Unit db, string table) => db.HasTable(table);

    internal static IReadOnlyList<SeededDiffFile> Read(LiveThread t, Unit db) =>
        ReadWorkingTree(t, ReadFindings(db, t.Project));

    internal static IReadOnlyList<SeededReviewFinding> ReadFindings(Unit db, ProjectId project)
    {
        if (!db.Has("review_findings") || !db.Has("verification_rounds"))
            return [];

        return db.Query("""
            SELECT f.finding_id,f.file_path,f.line,f.severity,coalesce(a.status,f.triage),f.summary,f.suggestion,f.updated_at_ms
            FROM review_findings f JOIN verification_rounds v USING(round_key)
            LEFT JOIN app_diff_triages a ON a.project_id=v.project_id AND a.finding_id=f.finding_id
            WHERE v.project_id=$0 AND v.superseded_at_ms IS NULL LIMIT 500
            """, r => new SeededReviewFinding(new(r.GetString(0)), r.GetString(1), r.GetInt32(2), Enum.Parse<FindingSeverity>(r.GetString(3), true),
                Enum.Parse<FindingTriage>(r.GetString(4), true), r.GetString(5), r.Optional(6) ?? "", "Review", r.Date(7)), project.Value);
    }

    internal static IReadOnlyList<SeededDiffFile> ReadWorkingTree(LiveThread t, IReadOnlyList<SeededReviewFinding> findings)
    {
        var files = new Dictionary<string, SeededDiffFile>(StringComparer.Ordinal);
        if (t.Repo is { } path && Path.Exists(Path.Combine(path, ".git")))
        {
            try
            {
                string status = Run(path, "status", "--porcelain=v1", "--no-renames", "-z");
                foreach (string item in status.Split('\0', StringSplitOptions.RemoveEmptyEntries).Take(300))
                    if (item.Length > 3) files[item[3..]] = new(item[3..], 0, 0, [], []);
                if (files.Count > 0)
                {
                    string diff = Run(path, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "HEAD", "--");
                    if (diff.Length == 0) diff = Run(path, "diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--");
                    Parse(diff, files);
                }
            }
            catch (Exception e) when (e is IOException or System.ComponentModel.Win32Exception or OperationCanceledException) { }
        }
        if (findings.Count > 0)
        {
            foreach (var group in findings.GroupBy(f => f.FilePath))
            {
                var file = files.GetValueOrDefault(group.Key) ?? new(group.Key, 0, 0, [], []);
                files[group.Key] = file with { Findings = group.ToArray() };
            }
        }
        return files.Values.ToArray();
    }

    private static string Run(string path, params string[] args)
    {
        var info = new ProcessStartInfo("git") { WorkingDirectory = path, UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true };
        foreach (string arg in (string[])["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.quotePath=false", .. args])
            info.ArgumentList.Add(arg);
        info.Environment["GIT_TERMINAL_PROMPT"] = "0";
        using var process = Process.Start(info)!;
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        using var kill = timeout.Token.Register(() => { try { process.Kill(true); } catch (InvalidOperationException) { } });
        var errors = process.StandardError.BaseStream.CopyToAsync(Stream.Null);
        try
        {
            var output = new StringBuilder();
            char[] buffer = new char[8192];
            while (process.StandardOutput.Read(buffer) is > 0 and var n)
            {
                output.Append(buffer, 0, n);
                if (output.Length >= 512 * 1024) break;
            }
            return output.ToString();
        }
        finally
        {
            if (!process.HasExited) process.Kill(true);
            process.WaitForExit();
            errors.GetAwaiter().GetResult();
        }
    }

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
