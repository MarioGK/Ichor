using System.Collections.Concurrent;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;

namespace Noe.Host.Agents.Servers;

/// <summary>
/// The files of one project checkout, by content id. In a Git checkout this is every tracked file plus new files that are
/// not ignored, so build output and ignored secrets such as <c>.env</c> are never sent. Links are left out.
/// </summary>
internal sealed class ProjectSnapshot
{
    private const int MaxCachedIds = 50_000;
    private static readonly ConcurrentDictionary<string, (long Length, DateTime Written, string Id)> s_ids = new(StringComparer.Ordinal);

    /// <summary>Files written through the tools. An ignored file the agent created stays visible to it.</summary>
    private static readonly ConcurrentDictionary<string, ConcurrentDictionary<string, byte>> s_written = new(StringComparer.Ordinal);

    private readonly string _root;
    private readonly Dictionary<string, string> _paths = new(StringComparer.Ordinal);

    private ProjectSnapshot(string root) => _root = root;

    public byte[] Manifest { get; private set; } = [];
    public string Id { get; private set; } = "";

    public static async Task<ProjectSnapshot> CaptureAsync(string root, CancellationToken ct)
    {
        root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(root));
        var snapshot = new ProjectSnapshot(root);
        var files = new SortedDictionary<string, FileEntry>(StringComparer.Ordinal);
        if (InsideGit(root)) await snapshot.AddGitFilesAsync(files, ct);
        if (files.Count == 0)
            foreach (var path in Walk(root, ct)) snapshot.Add(files, path, null);
        if (s_written.TryGetValue(root, out var written))
            foreach (var path in written.Keys) snapshot.Add(files, path, null);
        snapshot.Manifest = new FileManifest([.. files.Values]).ToBytes();
        snapshot.Id = ServerProtocol.Hash(snapshot.Manifest);
        return snapshot;
    }

    public static void Remember(string root, string relative)
    {
        root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(root));
        if (s_written.Count > 500)
            foreach (var gone in s_written.Keys.Where(r => !Directory.Exists(r))) s_written.TryRemove(gone, out _);
        s_written.GetOrAdd(root, _ => new(StringComparer.Ordinal))[relative] = 0;
    }

    public async ValueTask<ReadOnlyMemory<byte>?> ReadAsync(string id, CancellationToken ct)
    {
        if (id == Id) return Manifest;
        if (!_paths.TryGetValue(id, out var relative)) return null;
        try { return await File.ReadAllBytesAsync(Path.Combine(_root, relative), ct); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return null; }
    }

    /// <summary>The file still has the content a server saw. A file too large to send is compared by its size.</summary>
    public static bool Matches(string full, string? seen) => (new FileInfo(full) is { Exists: true, Length: > ServerProtocol.MaxSyncedFileBytes } large
        ? SizeKey(large.Length) : IdOf(full)) == seen;

    public static string SizeKey(long size) => "size:" + size;

    /// <summary>The current id of a file, or <see langword="null"/> when it does not exist.</summary>
    public static string? IdOf(string full)
    {
        var info = new FileInfo(full);
        if (!info.Exists || info.LinkTarget is not null) return null;
        if (s_ids.TryGetValue(full, out var known) && known.Length == info.Length && known.Written == info.LastWriteTimeUtc) return known.Id;
        var id = BlobId(File.ReadAllBytes(full));
        if (s_ids.Count > MaxCachedIds) s_ids.Clear();
        s_ids[full] = (info.Length, info.LastWriteTimeUtc, id);
        return id;
    }

    /// <summary>Git's own object id, so an unchanged tracked file never has to be read to be named.</summary>
    internal static string BlobId(ReadOnlySpan<byte> content)
    {
        using var sha = IncrementalHash.CreateHash(HashAlgorithmName.SHA1);
        sha.AppendData(Encoding.ASCII.GetBytes($"blob {content.Length}\0"));
        sha.AppendData(content);
        return Convert.ToHexStringLower(sha.GetHashAndReset());
    }

    private void Add(SortedDictionary<string, FileEntry> files, string relative, string? trackedId)
    {
        try
        {
            var full = Path.Combine(_root, relative);
            var info = new FileInfo(full);
            if (!info.Exists || info.LinkTarget is not null)
            {
                files.Remove(relative);
                return;
            }
            if (info.Length > ServerProtocol.MaxSyncedFileBytes)
            {
                files[relative] = new(relative, null, info.Length);
                return;
            }
            var id = trackedId ?? IdOf(full);
            if (id is null) return;
            files[relative] = new(relative, id);
            _paths[id] = relative;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
    }

    private async Task AddGitFilesAsync(SortedDictionary<string, FileEntry> files, CancellationToken ct)
    {
        var tracked = GitAsync(["ls-files", "-s", "-z"], ct);
        // Modified, deleted and new files relative to the index. Git compares timestamps first, so this is fast.
        var changed = GitAsync(["ls-files", "-m", "-d", "-o", "--exclude-standard", "-z"], ct);
        foreach (var row in (await tracked).Split('\0', StringSplitOptions.RemoveEmptyEntries))
        {
            // <mode> <id> <stage>\t<path>. Links (120000) and submodules (160000) are left out.
            var tab = row.IndexOf('\t');
            var fields = row[..Math.Max(tab, 0)].Split(' ');
            if (tab < 0 || fields.Length != 3 || !fields[0].StartsWith("100", StringComparison.Ordinal)) continue;
            Add(files, row[(tab + 1)..], fields[1].Length == 40 ? fields[1] : null);
        }
        foreach (var path in (await changed).Split('\0', StringSplitOptions.RemoveEmptyEntries))
            Add(files, path, null);
    }

    private static bool InsideGit(string root)
    {
        for (var at = new DirectoryInfo(root); at is not null; at = at.Parent)
            if (Path.Exists(Path.Combine(at.FullName, ".git"))) return true;
        return false;
    }

    private async Task<string> GitAsync(string[] arguments, CancellationToken ct)
    {
        var start = new ProcessStartInfo("git")
        {
            WorkingDirectory = _root, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardOutput = true, RedirectStandardError = true, StandardOutputEncoding = new UTF8Encoding(false),
        };
        start.Environment["GIT_OPTIONAL_LOCKS"] = "0";
        start.ArgumentList.Add("--no-pager");
        start.ArgumentList.Add("-c");
        start.ArgumentList.Add("core.fsmonitor=false");
        foreach (var argument in arguments) start.ArgumentList.Add(argument);
        try
        {
            using var process = Process.Start(start);
            if (process is null) return "";
            try
            {
                var errors = process.StandardError.ReadToEndAsync(ct);
                var output = await process.StandardOutput.ReadToEndAsync(ct);
                await errors;
                await process.WaitForExitAsync(ct);
                return process.ExitCode == 0 ? output : "";
            }
            finally
            {
                try { if (!process.HasExited) process.Kill(entireProcessTree: true); }
                catch (InvalidOperationException) { }
            }
        }
        catch (System.ComponentModel.Win32Exception) { return ""; }
    }

    private static IEnumerable<string> Walk(string root, CancellationToken ct)
    {
        var pending = new Stack<string>([root]);
        while (pending.TryPop(out var directory))
        {
            ct.ThrowIfCancellationRequested();
            FileSystemInfo[] entries;
            try { entries = new DirectoryInfo(directory).GetFileSystemInfos(); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { continue; }
            foreach (var entry in entries)
            {
                if (entry.LinkTarget is not null) continue;
                if (entry is DirectoryInfo)
                {
                    if (!NoeAgentTools.SkippedDirectories.Contains(entry.Name, StringComparer.OrdinalIgnoreCase)) pending.Push(entry.FullName);
                }
                else yield return Path.GetRelativePath(root, entry.FullName).Replace('\\', '/');
            }
        }
    }
}
