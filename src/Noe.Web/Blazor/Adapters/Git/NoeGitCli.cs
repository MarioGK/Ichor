using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;
using Noe.Web.Blazor.State;

namespace Noe.Web.Blazor.Adapters;

public sealed record NoeGitProcessResult(int ExitCode, string Stdout, string Stderr, bool Truncated)
{
    public bool Ok => ExitCode == 0 && !Truncated;
}

/// <summary>
/// Runs fixed <c>git</c> argument vectors (no shell) in a scoped checkout: repository-redirecting environment variables
/// are cleared, prompts are disabled, pathspecs are literal and output is capped.
/// </summary>
public static class NoeGitCli
{
    private const int MaxOutputBytes = 4 * 1024 * 1024;

    private static readonly string[] ClearedEnvironmentVariables =
    [
        "GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS", "GIT_PREFIX",
        "GIT_EXTERNAL_DIFF", "GIT_PAGER", "GIT_EDITOR"
    ];

    /// <param name="environment">Set after the redirecting variables are cleared.</param>
    /// <param name="input">Standard input. Empty by default.</param>
    /// <param name="output">Receives the whole standard output instead of the result.</param>
    public static async Task<NoeGitProcessResult> RunAsync(string workingDirectory, IReadOnlyList<string> arguments,
        TimeSpan timeout, CancellationToken ct, bool readOnly = false, IReadOnlyDictionary<string, string>? environment = null,
        Stream? input = null, Stream? output = null, int maxOutputBytes = MaxOutputBytes)
    {
        ct.ThrowIfCancellationRequested();
        var start = new ProcessStartInfo("git")
        {
            WorkingDirectory = workingDirectory,
            UseShellExecute = false,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8
        };
        // Global options first: no pager, no colour, verbatim (unquoted) paths. Diff commands add --no-ext-diff/--no-textconv.
        foreach (var argument in (string[])["--no-pager", "-c", "core.quotepath=false", "-c", "color.ui=false"])
            start.ArgumentList.Add(argument);
        foreach (var argument in arguments)
        {
            if (argument.Contains('\0'))
                throw new ArgumentException("Git arguments cannot contain NUL.", nameof(arguments));
            start.ArgumentList.Add(argument);
        }

        foreach (var name in ClearedEnvironmentVariables)
            start.Environment.Remove(name);
        start.Environment["GIT_TERMINAL_PROMPT"] = "0";
        start.Environment["GIT_LITERAL_PATHSPECS"] = "1";
        start.Environment["GCM_INTERACTIVE"] = "never";
        start.Environment["LC_ALL"] = "C";
        if (!start.Environment.ContainsKey("GIT_SSH_COMMAND") && !start.Environment.ContainsKey("GIT_SSH"))
            start.Environment["GIT_SSH_COMMAND"] = "ssh -o BatchMode=yes";
        if (readOnly)
            start.Environment["GIT_OPTIONAL_LOCKS"] = "0";
        foreach (var (name, value) in environment ?? new Dictionary<string, string>())
            start.Environment[name] = value;

        using var deadline = new CancellationTokenSource(timeout);
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(ct, deadline.Token);
        using var process = Process.Start(start) ?? throw new InvalidOperationException("Cannot start git.");
        var stdin = FeedAsync(process.StandardInput, input, stop.Token);
        var stdout = output is null ? DrainAsync(process.StandardOutput.BaseStream, maxOutputBytes, stop.Token)
            : CopyAsync(process.StandardOutput.BaseStream, output, stop.Token);
        var stderr = DrainAsync(process.StandardError.BaseStream, MaxOutputBytes, stop.Token);
        var completion = Task.WhenAll(stdin, stdout, stderr, process.WaitForExitAsync());
        int code;
        try
        {
            await completion.WaitAsync(stop.Token);
            code = process.ExitCode;
        }
        catch (OperationCanceledException)
        {
            try { process.Kill(entireProcessTree: true); }
            catch (InvalidOperationException) { }
            try { await completion; }
            catch (OperationCanceledException) { }
            ct.ThrowIfCancellationRequested();
            code = 124;
        }

        var (text, truncated) = await stdout;
        var (error, _) = await stderr;
        return new NoeGitProcessResult(code, text, error, truncated);
    }

    private static async Task FeedAsync(StreamWriter stdin, Stream? input, CancellationToken token)
    {
        try
        {
            if (input is not null) await input.CopyToAsync(stdin.BaseStream, token);
            stdin.Close();
        }
        // Git may exit before it has read everything. Its exit code says whether that is a problem.
        catch (Exception ex) when (ex is IOException || ex is OperationCanceledException && token.IsCancellationRequested) { }
    }

    private static async Task<(string Text, bool Truncated)> CopyAsync(Stream stream, Stream output, CancellationToken token)
    {
        try { await stream.CopyToAsync(output, token); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        return ("", false);
    }

    private static async Task<(string Text, bool Truncated)> DrainAsync(Stream stream, int limit, CancellationToken token)
    {
        using var captured = new MemoryStream();
        var buffer = new byte[8192];
        var truncated = false;
        try
        {
            int count;
            while ((count = await stream.ReadAsync(buffer, token)) > 0)
            {
                var keep = Math.Min(count, limit - (int)captured.Length);
                captured.Write(buffer, 0, keep);
                truncated |= keep < count;
            }
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (IOException) { }
        return (Encoding.UTF8.GetString(captured.GetBuffer(), 0, (int)captured.Length), truncated);
    }

    /// <summary>First stderr lines, trimmed, for user-facing failure messages.</summary>
    public static string Summarize(NoeGitProcessResult result)
    {
        if (result.ExitCode == 124) return "Git timed out.";
        var text = (result.Stderr.Length > 0 ? result.Stderr : result.Stdout).Trim();
        var lines = text.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Where(static l => !l.StartsWith("hint:", StringComparison.Ordinal)).Take(3);
        var summary = string.Join(" ", lines);
        return summary.Length == 0 ? $"Git exited with code {result.ExitCode}." : summary.Length > 400 ? summary[..400] + "…" : summary;
    }
}

/// <summary>Pure parsers and validators for the Git panel; kept separate from process execution for testing.</summary>
public static partial class NoeGitParsing
{
    public const int MaxChanges = 2_000;

    public sealed record StatusHeader(string? Branch, string? HeadOid, string? Upstream, int Ahead, int Behind);

    /// <summary>Parses <c>git status --porcelain=v2 --branch -z</c>.</summary>
    public static (StatusHeader Header, List<NoeGitChange> Changes, bool Truncated) ParseStatus(string output)
    {
        string? branch = null, oid = null, upstream = null;
        int ahead = 0, behind = 0;
        var changes = new List<NoeGitChange>();
        var truncated = false;
        var records = output.Split('\0');
        for (int i = 0; i < records.Length; i++)
        {
            var record = records[i];
            if (record.Length == 0) continue;
            if (record.StartsWith("# ", StringComparison.Ordinal))
            {
                var parts = record.Split(' ', 3);
                if (parts.Length < 3) continue;
                switch (parts[1])
                {
                    case "branch.oid":
                        oid = parts[2] == "(initial)" ? null : parts[2];
                        break;
                    case "branch.head":
                        branch = parts[2] == "(detached)" ? null : parts[2];
                        break;
                    case "branch.upstream":
                        upstream = parts[2];
                        break;
                    case "branch.ab":
                        var ab = parts[2].Split(' ');
                        if (ab.Length == 2)
                        {
                            int.TryParse(ab[0].TrimStart('+'), NumberStyles.Integer, CultureInfo.InvariantCulture, out ahead);
                            int.TryParse(ab[1].TrimStart('-'), NumberStyles.Integer, CultureInfo.InvariantCulture, out behind);
                        }
                        break;
                }
                continue;
            }

            if (changes.Count >= MaxChanges)
            {
                truncated = true;
                if (record[0] == '2') i++;
                continue;
            }

            switch (record[0])
            {
                case '1':
                {
                    // 1 XY sub mH mI mW hH hI path
                    var fields = record.Split(' ', 9);
                    if (fields.Length == 9 && fields[1].Length == 2)
                        changes.Add(new NoeGitChange(fields[8], null, KindOf(fields[1]), fields[1][0], fields[1][1]));
                    break;
                }
                case '2':
                {
                    // 2 XY sub mH mI mW hH hI Xscore path NUL origPath
                    var fields = record.Split(' ', 10);
                    var original = i + 1 < records.Length ? records[++i] : null;
                    if (fields.Length == 10 && fields[1].Length == 2)
                    {
                        var kind = fields[8].StartsWith('C') ? NoeGitChangeKind.Copied : NoeGitChangeKind.Renamed;
                        changes.Add(new NoeGitChange(fields[9], original, kind, fields[1][0], fields[1][1]));
                    }
                    break;
                }
                case 'u':
                {
                    // u XY sub m1 m2 m3 mW h1 h2 h3 path
                    var fields = record.Split(' ', 11);
                    if (fields.Length == 11 && fields[1].Length == 2)
                        changes.Add(new NoeGitChange(fields[10], null, NoeGitChangeKind.Conflicted, fields[1][0], fields[1][1]));
                    break;
                }
                case '?':
                    if (record.Length > 2)
                        changes.Add(new NoeGitChange(record[2..], null, NoeGitChangeKind.Untracked, '?', '?'));
                    break;
            }
        }

        return (new StatusHeader(branch, oid, upstream, ahead, behind), changes, truncated);
    }

    private static NoeGitChangeKind KindOf(string xy)
    {
        char x = xy[0], y = xy[1];
        if (x == 'A') return NoeGitChangeKind.Added;
        if (x == 'D' || y == 'D') return NoeGitChangeKind.Deleted;
        if (x == 'T' || y == 'T') return NoeGitChangeKind.TypeChanged;
        return NoeGitChangeKind.Modified;
    }

    /// <summary>Parses <c>git diff --numstat -z</c> into path → (additions, deletions); binary files map to nulls.</summary>
    public static Dictionary<string, (int? Additions, int? Deletions)> ParseNumstat(string output)
    {
        var result = new Dictionary<string, (int?, int?)>(StringComparer.Ordinal);
        var records = output.Split('\0');
        for (int i = 0; i < records.Length; i++)
        {
            var record = records[i];
            if (record.Length == 0) continue;
            var fields = record.Split('\t', 3);
            if (fields.Length < 3) continue;
            string path = fields[2];
            if (path.Length == 0)
            {
                // Rename: "add\tdel\t" NUL old NUL new.
                if (i + 2 >= records.Length) break;
                i++;
                path = records[++i];
            }
            result[path] = (Number(fields[0]), Number(fields[1]));
        }
        return result;

        static int? Number(string s) => int.TryParse(s, NumberStyles.None, CultureInfo.InvariantCulture, out var n) ? n : null;
    }

    public sealed record WorktreeEntry(string Path, string? HeadOid, string? Branch, bool Bare, bool Detached, bool Locked, bool Prunable);

    /// <summary>Parses <c>git worktree list --porcelain -z</c>.</summary>
    public static List<WorktreeEntry> ParseWorktrees(string output)
    {
        var entries = new List<WorktreeEntry>();
        string? path = null, head = null, branch = null;
        bool bare = false, detached = false, locked = false, prunable = false;
        foreach (var record in output.Split('\0'))
        {
            if (record.Length == 0)
            {
                Flush();
                continue;
            }
            var space = record.IndexOf(' ');
            var key = space < 0 ? record : record[..space];
            var value = space < 0 ? "" : record[(space + 1)..];
            switch (key)
            {
                case "worktree":
                    Flush();
                    path = value;
                    break;
                case "HEAD":
                    head = value;
                    break;
                case "branch":
                    branch = value.StartsWith("refs/heads/", StringComparison.Ordinal) ? value["refs/heads/".Length..] : value;
                    break;
                case "bare":
                    bare = true;
                    break;
                case "detached":
                    detached = true;
                    break;
                case "locked":
                    locked = true;
                    break;
                case "prunable":
                    prunable = true;
                    break;
            }
        }
        Flush();
        return entries;

        void Flush()
        {
            if (path is not null)
                entries.Add(new WorktreeEntry(path, head, branch, bare, detached, locked, prunable));
            path = head = branch = null;
            bare = detached = locked = prunable = false;
        }
    }

    /// <summary>
    /// Conservative branch-name check (a subset of <c>git check-ref-format --branch</c>): ASCII word characters, '.', '-',
    /// '_' and '/' separators; no leading '-', '.', or '/'; no "..", "//", "@{", ".lock" components or trailing '.'/'/'.
    /// </summary>
    public static bool IsValidBranchName(string? name) =>
        name is { Length: > 0 and <= 200 }
        && BranchPattern().IsMatch(name)
        && !name.Contains("..", StringComparison.Ordinal)
        && !name.Contains("//", StringComparison.Ordinal)
        && !name.EndsWith('.') && !name.EndsWith('/')
        && !name.Split('/').Any(static part => part.StartsWith('.') || part.EndsWith(".lock", StringComparison.Ordinal))
        && name != "HEAD";

    public static bool IsValidWorktreeName(string? name) => name is not null && WorktreeNamePattern().IsMatch(name);

    public static bool IsValidCommitMessage(string? message) =>
        message is { Length: > 0 and <= 10_000 } && message.Trim().Length > 0 && !message.Contains('\0');

    [GeneratedRegex(@"\A[A-Za-z0-9_][A-Za-z0-9._/-]*\z", RegexOptions.CultureInvariant)]
    private static partial Regex BranchPattern();

    [GeneratedRegex(@"\A[a-z0-9][a-z0-9._-]{0,63}\z", RegexOptions.CultureInvariant)]
    private static partial Regex WorktreeNamePattern();
}
