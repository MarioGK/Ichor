using System.IO.Enumeration;
using System.Text;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor.State;
using Noe.Web.Projections.Live;

namespace Noe.Web.Blazor.Adapters;

public sealed partial class LiveProjectFileService(
    SqliteLiveWorkspaceStore store, LiveProjectRepoStore repos, LiveWorkspaceMutator mutator) : INoeProjectFileService
{
    public const string BotFilesAlias = "@bot";
    private const int MaxFiles = 1_000;
    private const int MaxBytes = 2 * 1024 * 1024;
    private static readonly UTF8Encoding Utf8 = new(false, true);
    private static readonly HashSet<string> Excluded = new(StringComparer.OrdinalIgnoreCase)
    {
        ".git", "bin", "obj", "node_modules", "artifacts"
    };

    /// <summary>Walks the checkouts on the thread pool, so a large or slow repository never freezes the caller's circuit.</summary>
    public Task<IReadOnlyList<string>> ListFilesAsync(ViewerContext viewer, ProjectId projectId, CancellationToken ct = default) =>
        Task.Run(() => ListFiles(viewer, projectId, ct), ct);

    private IReadOnlyList<string> ListFiles(ViewerContext viewer, ProjectId projectId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var files = new List<string>();
        // Take turns so that a large primary checkout cannot crowd out every other repository.
        var sources = Repositories(viewer, projectId)
            .Where(repo => repo.Alias != "drive")
            .Select(repo => EnumerateFiles(repo, ct).GetEnumerator()).ToList();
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
                        // An unavailable checkout should not hide other repositories or Drive.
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

        using var db = store.Open();
        var docs = db.Query("""
            SELECT path FROM app_drive_docs WHERE workspace_id=$0 AND project_id=$1 ORDER BY path LIMIT $2
            """, r => r.GetString(0), viewer.WorkspaceId.Value, projectId.Value, MaxFiles);
        try
        {
            if (BotFiles(viewer, projectId) is { } bot)
                files.AddRange(EnumerateFiles(bot, ct).Take(MaxFiles));
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            // Bot storage may be unavailable while repository and Drive files are still readable.
        }
        files.AddRange(docs.Where(ValidDrivePath).Select(path => $"drive/{path}"));
        files.Sort(StringComparer.Ordinal);
        return files;
    }

    private static IEnumerable<string> EnumerateFiles(ProjectRepoSummary repo, CancellationToken ct)
    {
        if (Root(repo) is not { } root) yield break;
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
            if (ValidPath(relative)) yield return $"{repo.Alias}/{relative}";
        }
    }

    public async Task<string?> ReadFileAsync(ViewerContext viewer, ProjectId projectId, string path, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (!TrySplit(path, out var alias, out var relative)) return null;
        if (alias == "drive")
        {
            using var db = store.Open();
            return db.Text("""
                SELECT content FROM app_drive_docs WHERE workspace_id=$0 AND project_id=$1 AND path=$2
                    AND length(CAST(content AS BLOB)) <= $3
                """, viewer.WorkspaceId.Value, projectId.Value, relative, MaxBytes);
        }

        try
        {
            if (Resolve(viewer, projectId, alias, relative) is not { } file) return null;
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

    public async Task<bool> WriteFileAsync(ViewerContext viewer, ProjectId projectId, string path, string content,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (viewer.Role == WorkspaceRole.Viewer || !TrySplit(path, out var alias, out var relative)
            || alias == BotFilesAlias || content.Length > MaxBytes || content.Contains('\0')) return false;
        try
        {
            if (Utf8.GetByteCount(content) > MaxBytes) return false;
            if (alias == "drive")
            {
                // Document looks up globally unique project IDs. Verify workspace ownership before the upsert.
                using var db = store.Open();
                if (db.Text("SELECT project_id FROM app_projects WHERE workspace_id=$0 AND project_id=$1",
                    viewer.WorkspaceId.Value, projectId.Value) is null) return false;
                mutator.Document(viewer, projectId, "save", null, relative, null, content, null, null);
                return true;
            }

            if (Resolve(viewer, projectId, alias, relative) is not { } file) return false;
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
                if (Resolve(viewer, projectId, alias, relative) != file) return false;
                File.Move(temp, file, overwrite: true);
                return true;
            }
            finally
            {
                File.Delete(temp);
            }
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException or LiveCommandException)
        {
            return false;
        }
    }

    private List<ProjectRepoSummary> Repositories(ViewerContext viewer, ProjectId projectId) =>
        repos.Find(viewer.WorkspaceId, projectId);

    private ProjectRepoSummary? BotFiles(ViewerContext viewer, ProjectId projectId)
    {
        using var db = store.Open();
        if (db.Text("SELECT project_id FROM app_projects WHERE workspace_id=$0 AND project_id=$1",
            viewer.WorkspaceId.Value, projectId.Value) is null) return null;
        return new ProjectRepoSummary("", projectId, BotFilesAlias,
            BotFilePaths.Resolve(store.DataDirectory, viewer.WorkspaceId, projectId), null, "", false, default);
    }

    private static bool TrySplit(string path, out string alias, out string relative)
    {
        int split = path.IndexOf('/');
        alias = split > 0 ? path[..split] : "";
        relative = path[(split + 1)..];
        return split > 0 && ValidPath(alias) && (alias == "drive" ? ValidDrivePath(relative) : ValidPath(relative));
    }

    private static bool ValidDrivePath(string path) => path.Length <= 512 && path == path.Trim() && ValidPath(path);

    private static bool ValidPath(string path) =>
        !path.Contains('\\') && !path.Contains(':') && !path.Any(char.IsControl) &&
        path.Split('/').All(part => part is not ("" or "." or "..") &&
            !part.Equals(".git", StringComparison.OrdinalIgnoreCase) &&
            (!OperatingSystem.IsWindows() || (!part.EndsWith('.') && !part.EndsWith(' '))));

    private static string? Root(ProjectRepoSummary repo)
    {
        if (!Path.IsPathFullyQualified(repo.LocalPath)) return null;
        var root = new DirectoryInfo(Path.GetFullPath(repo.LocalPath));
        for (var dir = root; dir is not null; dir = dir.Parent)
            if (!dir.Exists || dir.Attributes.HasFlag(FileAttributes.ReparsePoint)) return null;
        return Path.TrimEndingDirectorySeparator(root.FullName);
    }

    private string? Resolve(ViewerContext viewer, ProjectId projectId, string alias, string relative)
    {
        var repo = alias == BotFilesAlias ? BotFiles(viewer, projectId) : Repositories(viewer, projectId).Find(r => r.Alias == alias);
        return repo is null ? null : Resolve(repo, relative);
    }

    private static string? Resolve(ProjectRepoSummary repo, string relative)
    {
        if (Root(repo) is not { } root) return null;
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
