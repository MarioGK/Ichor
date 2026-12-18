namespace Noe.Git.Guards;

public static class SymlinkGuard
{
    // Like WorkflowFiles.NotLinked, refuse links at any level, including a dangling leaf.
    public static void EnsureNoEscapingSymlinks(string root, string targetPath)
    {
        // Do not normalize away "link/.." before checking the link.
        if (targetPath.Split([Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar]).Contains(".."))
            throw new UnauthorizedAccessException("Parent traversal is not allowed.");
        root = Path.GetFullPath(root);
        var relative = Path.GetRelativePath(root, Path.GetFullPath(targetPath, root));
        if (Path.IsPathRooted(relative) || relative == ".." ||
            relative.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal))
            throw new UnauthorizedAccessException("Path is outside the root.");

        RejectLink(root);
        var current = root;
        foreach (var part in relative.Split(Path.DirectorySeparatorChar))
        {
            current = Path.Combine(current, part);
            RejectLink(current);
        }
    }

    private static void RejectLink(string path)
    {
        FileSystemInfo entry = Directory.Exists(path) ? new DirectoryInfo(path) : new FileInfo(path);
        if (entry.LinkTarget != null || (entry.Exists && entry.Attributes.HasFlag(FileAttributes.ReparsePoint)))
            throw new UnauthorizedAccessException($"Refusing to follow a link at '{path}'.");
    }
}
