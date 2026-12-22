using System.IO.Enumeration;
using System.Text;
using Noe.Policy.Engine;

namespace Noe.Web.Features.Projects;

public sealed record ProjectContentMatch(string Path, int Line, string Text);

public sealed partial class ProjectWork
{
    internal const int MaxFiles = 1_000;
    internal const int MaxBytes = 2 * 1024 * 1024;
    internal const int MaxMatches = 40;
    private static readonly UTF8Encoding Utf8 = new(false, true);
    private static readonly HashSet<string> Excluded = new(StringComparer.OrdinalIgnoreCase)
    {
        ".git", "bin", "obj", "node_modules", "artifacts"
    };

    public List<string> ListFiles(CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var files = new List<string>();
        // Take turns so that a large primary checkout cannot crowd out every other repository.
        var sources = _folders.Select(folder => EnumerateFiles(folder, ct).GetEnumerator()).ToList();
        try
        {
            while (sources.Count > 0 && files.Count < MaxFiles)
            {
                for (int i = sources.Count - 1; i >= 0 && files.Count < MaxFiles; i--)
                {
                    var source = sources[i];
                    try
                    {
                        if (source.MoveNext())
                        {
                            files.Add(source.Current);
                            continue;
                        }
                    }
                    catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException)
                    {
                        // An unavailable checkout should not hide the other repositories.
                    }
                    source.Dispose();
                    sources.RemoveAt(i);
                }
            }
        }
        finally
        {
            foreach (var source in sources) source.Dispose();
        }

        files.Sort(StringComparer.Ordinal);
        return files;
    }

    private static IEnumerable<string> EnumerateFiles(ProjectFolder folder, CancellationToken ct)
    {
        if (Root(folder.Path) is not { } root) yield break;
        var entries = new FileSystemEnumerable<string>(root,
            (ref FileSystemEntry entry) => Path.GetRelativePath(root, entry.ToFullPath()).Replace(Path.DirectorySeparatorChar, '/'),
            new EnumerationOptions { RecurseSubdirectories = true, AttributesToSkip = FileAttributes.ReparsePoint })
        {
            ShouldRecursePredicate = (ref FileSystemEntry entry) => !Excluded.Contains(entry.FileName.ToString()),
            ShouldIncludePredicate = (ref FileSystemEntry entry) => !entry.IsDirectory
        };
        foreach (var relative in entries)
        {
            ct.ThrowIfCancellationRequested();
            if (ValidPath(relative)) yield return $"{folder.Alias}/{relative}";
        }
    }

    /// <summary>Null when it does not exist, is not text or is too large.</summary>
    public async Task<string?> ReadFileAsync(string path, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (!TrySplit(path, out var alias, out var relative)) return null;
        try
        {
            if (Resolve(alias, relative) is not { } file) return null;
            await using var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete,
                bufferSize: 4096, useAsync: true);
            long length = stream.Length;
            if (length > MaxBytes) return null;
            byte[] bytes = new byte[length];
            await stream.ReadExactlyAsync(bytes, ct);
            int offset = bytes.AsSpan().StartsWith(Encoding.UTF8.Preamble) ? Encoding.UTF8.Preamble.Length : 0;
            string text = Utf8.GetString(bytes, offset, bytes.Length - offset);
            return text.Contains('\0') ? null : text;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException)
        {
            return null;
        }
    }

    private async Task<bool> WriteFileAsync(string path, string content, CancellationToken ct)
    {
        if (!TrySplit(path, out var alias, out var relative) || !IsStorable(content)) return false;
        try
        {
            if (Resolve(alias, relative) is not { } file) return false;
            string temp = Path.Combine(Path.GetDirectoryName(file)!, Path.GetRandomFileName());
            var options = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write, Options = FileOptions.Asynchronous };
            if (!OperatingSystem.IsWindows() && File.Exists(file))
                options.UnixCreateMode = File.GetUnixFileMode(file) & (UnixFileMode)0x1FF;
            var stream = new FileStream(temp, options);
            try
            {
                await using (stream)
                    await stream.WriteAsync(Utf8.GetBytes(content), ct);
                ct.ThrowIfCancellationRequested();
                if (Resolve(alias, relative) != file) return false;
                File.Move(temp, file, overwrite: true);
                return true;
            }
            finally
            {
                File.Delete(temp);
            }
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException)
        {
            return false;
        }
    }

    /// <summary>Text of an acceptable size.</summary>
    internal static bool IsStorable(string content)
    {
        try { return content.Length <= MaxBytes && !content.Contains('\0') && Utf8.GetByteCount(content) <= MaxBytes; }
        catch (EncoderFallbackException) { return false; }
    }

    public async Task<List<ProjectContentMatch>> SearchAsync(string query, CancellationToken ct)
    {
        var matches = new List<ProjectContentMatch>();
        int remaining = 400;
        long bytesRemaining = 12 * 1024 * 1024;
        var deadline = System.Diagnostics.Stopwatch.StartNew();

        foreach (var path in ListFiles(ct))
        {
            ct.ThrowIfCancellationRequested();
            if (deadline.Elapsed > TimeSpan.FromSeconds(4) || matches.Count == MaxMatches || remaining == 0 || bytesRemaining <= 0)
                break;
            if (!TrySplit(path, out _, out var relative) || !CanSearch(relative))
                continue;
            remaining--;
            var content = await ReadFileAsync(path, ct);
            if (content is null) continue;
            bytesRemaining -= Utf8.GetByteCount(content);
            using var reader = new StringReader(content);
            for (int line = 1; reader.ReadLine() is { } text && matches.Count < MaxMatches; line++)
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

    /// <summary>Splits <c>alias/path</c>. False for anything that could leave the repository.</summary>
    internal static bool TrySplit(string path, out string alias, out string relative)
    {
        int split = path.IndexOf('/');
        alias = split > 0 ? path[..split] : "";
        relative = path[(split + 1)..];
        return split > 0 && ValidPath(alias) && ValidPath(relative);
    }

    internal static bool ValidPath(string path) =>
        !path.Contains('\\') && !path.Contains(':') && !path.Any(char.IsControl) &&
        path.Split('/').All(part => part is not ("" or "." or "..") &&
            !part.Equals(".git", StringComparison.OrdinalIgnoreCase) &&
            (!OperatingSystem.IsWindows() || (!part.EndsWith('.') && !part.EndsWith(' '))));

    private string? Resolve(string alias, string relative) =>
        Array.Find(_folders, f => f.Alias == alias) is { } folder ? Resolve(folder, relative) : null;

    private static string? Resolve(ProjectFolder folder, string relative)
    {
        if (Root(folder.Path) is not { } root) return null;
        string file = Path.GetFullPath(relative, root);
        string prefix = Path.EndsInDirectorySeparator(root) ? root : root + Path.DirectorySeparatorChar;
        if (!file.StartsWith(prefix, StringComparison.Ordinal)) return null;

        // Reject links at every component, including dangling links and links back into .git.
        var current = new DirectoryInfo(root);
        foreach (var segment in relative.Split('/')[..^1])
        {
            current = new DirectoryInfo(Path.Combine(current.FullName, segment));
            if (!current.Exists || current.Attributes.HasFlag(FileAttributes.ReparsePoint)) return null;
        }
        var leaf = new FileInfo(file);
        if (leaf.LinkTarget is not null || (leaf.Exists && leaf.Attributes.HasFlag(FileAttributes.ReparsePoint))) return null;
        return file;
    }
}
