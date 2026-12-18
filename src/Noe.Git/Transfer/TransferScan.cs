using Noe.Git.Guards;

namespace Noe.Git.Transfer;

internal sealed class TransferScan(TransferGit git, string root, GitTransferOptions options, CancellationToken token)
{
    private readonly HashSet<GitTransferCheckpointGap> _gaps = [];
    private readonly List<string> _files = [];
    private long _bytes;
    public string[] Files => _files.Order(StringComparer.Ordinal).ToArray();
    public List<string> Omitted { get; } = [];
    public List<string> KeepIndex { get; } = [];
    public GitTransferCheckpointGap[] Gaps => _gaps.OrderBy(g => g.Path, StringComparer.Ordinal)
        .ThenBy(g => g.Reason, StringComparer.Ordinal).ToArray();

    public async Task ScanAsync(TreeEntry[] entries)
    {
        var tracked = entries.ToDictionary(e => e.Path, StringComparer.Ordinal);
        // Git omits sockets, devices and FIFOs, even from --others. Compare the walk with
        // an empty-index listing (including ignored files) before opening any regular file.
        var all = await git.RunWithAsync(root, new() { ["GIT_INDEX_FILE"] = Path.Combine(git.Temp, "empty-index") },
            "ls-files", "-z", "--others");
        var ordinary = TransferGit.Records(all.RequireOutput()).ToHashSet(StringComparer.Ordinal);
        var untracked = options.IncludeIgnored ? ordinary : TransferGit.Records(
            await git.OutputAsync(root, "ls-files", "-z", "--others", "--exclude-standard")).ToHashSet(StringComparer.Ordinal);

        var lfs = await git.OptionalAsync(root, "grep", "--cached", "-l", "-z", "--no-textconv",
            "-e", "^version https://git-lfs[.]github[.]com/spec/v1", "--");
        if (lfs != null)
            foreach (var path in TransferGit.Records(lfs)) _gaps.Add(new(path, "LfsPointer"));

        Walk(new DirectoryInfo(root), "");

        void Walk(DirectoryInfo directory, string prefix)
        {
            foreach (var item in directory.EnumerateFileSystemInfos().OrderBy(i => i.Name, StringComparer.Ordinal))
            {
                token.ThrowIfCancellationRequested();
                if (item.Name.Equals(".git", StringComparison.OrdinalIgnoreCase)) continue;
                var path = prefix + item.Name;
                bool indexed = tracked.TryGetValue(path, out var entry);
                if (entry?.Gitlink == true) continue;
                if (item.LinkTarget is { } target)
                {
                    if ((indexed && !HardenedTarArchive.SafePath(target, 4096)) || (!indexed && untracked.Contains(path)))
                        Omit(path, "SymbolicLink", indexed);
                    continue;
                }
                if (item is DirectoryInfo child)
                {
                    if (Path.Exists(Path.Combine(child.FullName, ".git")) || ordinary.Contains(path + "/"))
                        _gaps.Add(new(path, "NestedRepository"));
                    else Walk(child, path + "/");
                    continue;
                }
                if (!ordinary.Contains(path))
                {
                    Omit(path, "SpecialFile", indexed);
                    continue;
                }
                if (!indexed && !untracked.Contains(path)) continue;
                var file = (FileInfo)item;
                if (indexed && file.Length > options.Limits.MaxFileBytes && entry!.Mode != "120000")
                {
                    // Keep the staged blob in place. A skipped disk edit is not a tracked deletion.
                    _gaps.Add(new(path, "Oversized"));
                    KeepIndex.Add(path);
                }
                else if (!indexed && !HardenedTarArchive.SafePath(path, options.Limits.MaxPathLength))
                    Omit(path, "UnsupportedPath", false);
                else if (!indexed && path.Split('/').Any(HardenedTarArchive.Confidential))
                    Omit(path, "Confidential", false);
                else if (file.Length > options.Limits.MaxFileBytes || (!indexed &&
                    (_files.Count >= options.Limits.MaxFiles || file.Length > options.Limits.MaxTotalBytes - _bytes)))
                    Omit(path, "Oversized", indexed);
                else if (!indexed)
                {
                    using var stream = file.OpenRead();
                    if (IsLfsPointer(stream)) _gaps.Add(new(path, "LfsPointer"));
                    _files.Add(path);
                    _bytes += file.Length;
                }
            }
        }
    }

    private static bool IsLfsPointer(Stream input)
    {
        ReadOnlySpan<byte> marker = "version https://git-lfs.github.com/spec/v1"u8;
        Span<byte> buffer = stackalloc byte[marker.Length];
        return input.ReadAtLeast(buffer, buffer.Length, throwOnEndOfStream: false) == marker.Length && buffer.SequenceEqual(marker);
    }

    private void Omit(string path, string reason, bool indexed)
    {
        _gaps.Add(new(path, reason));
        if (indexed) Omitted.Add(path);
    }

    public async Task<GitTransferSubmodule[]> SubmodulesAsync(TreeEntry[] entries)
    {
        var modules = new List<GitTransferSubmodule>();
        var config = entries.FirstOrDefault(e => e.Path == ".gitmodules");
        var settings = new Dictionary<string, string>(StringComparer.Ordinal);
        if (config != null)
        {
            var result = await git.RunAsync(git.Store, "config", "--no-includes", "--null",
                "--blob", config.ObjectId, "--get-regexp", "^submodule[.].*[.](path|url)$");
            if (result.ExitCode == 0)
            {
                foreach (var line in TransferGit.Records(result.RequireOutput()))
                {
                    var split = line.IndexOf('\n');
                    settings[line[..split]] = line[(split + 1)..];
                }
            }
            else if (result.ExitCode != 1) _gaps.Add(new(".gitmodules", "InvalidSubmoduleConfig"));
        }
        foreach (var entry in entries.Where(e => e.Gitlink))
        {
            var key = settings.FirstOrDefault(p => p.Key.EndsWith(".path", StringComparison.Ordinal) && p.Value == entry.Path).Key;
            var url = key == null ? null : settings.GetValueOrDefault(key[..^4] + "url");
            if (Uri.TryCreate(url, UriKind.Absolute, out var uri) && (uri.UserInfo != "" || uri.Query != ""))
                url = new UriBuilder(uri) { UserName = "", Password = "", Query = "", Fragment = "" }.Uri.AbsoluteUri;

            string? actual = null;
            bool dirty = false;
            var child = Path.Combine(root, entry.Path);
            if (Path.Exists(Path.Combine(child, ".git")))
            {
                SymlinkGuard.EnsureNoEscapingSymlinks(root, child);
                var head = await git.RunAsync(child, "rev-parse", "--verify", "-q", "HEAD");
                var status = await git.RunAsync(child, "status", "--porcelain=v2", "-z", "--ignore-submodules=none");
                if (head.ExitCode == 0) actual = head.RequireOutput().Trim();
                dirty = actual != entry.ObjectId || status.ExitCode != 0 || status.Stdout.Length != 0;
                if ((await git.RunAsync(child, "cat-file", "-e", entry.ObjectId + "^{commit}")).ExitCode != 0)
                    _gaps.Add(new(entry.Path, "MissingSubmoduleObject"));
            }
            if (actual == null) _gaps.Add(new(entry.Path, "UninitializedSubmodule"));
            if (dirty) _gaps.Add(new(entry.Path, "DirtySubmodule"));
            modules.Add(new(entry.Path, entry.ObjectId, url, actual, dirty));
        }
        return modules.ToArray();
    }
}
