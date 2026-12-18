namespace Noe.Providers.Claude.Transport;

/// <summary>
/// The isolated <c>CLAUDE_CONFIG_DIR</c> of one adapter instance. The host's <c>$HOME/.claude</c> is never used:
/// <list type="bullet">
/// <item>Without an explicit directory, a private per-instance directory is created under the temp root (mode
/// <c>0700</c> on Unix) on first use and deleted when the adapter is disposed.</item>
/// <item>An explicit directory is created with mode <c>0700</c> when missing. An existing one is accepted only when it
/// is a real directory (no symlink or reparse point) and, on Unix, grants nothing to group or others.</item>
/// </list>
/// The adapter itself writes no files here; credentials reach the CLI only through its environment. Files the CLI
/// writes are reachable only through this owner-only directory.
/// </summary>
internal sealed class ClaudeConfigDirectory : IDisposable
{
    internal const string OwnedPrefix = "noe-claude-config-";

    private const UnixFileMode OwnerOnly = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute;

    private const UnixFileMode GroupOrOther = UnixFileMode.GroupRead | UnixFileMode.GroupWrite | UnixFileMode.GroupExecute
        | UnixFileMode.OtherRead | UnixFileMode.OtherWrite | UnixFileMode.OtherExecute;

    private readonly string? _explicitPath;
    private readonly Lock _lock = new();
    private string? _path;
    private bool _owned;
    private bool _disposed;

    public ClaudeConfigDirectory(string? explicitPath)
    {
        _explicitPath = explicitPath;
    }

    /// <summary>The prepared directory, created and verified on first use.</summary>
    public string Resolve()
    {
        lock (_lock)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (_path is not null)
                return _path;
            if (_explicitPath is not null)
            {
                _path = PrepareExplicit(_explicitPath);
            }
            else
            {
                _path = CreatePrivate();
                _owned = true;
            }
            return _path;
        }
    }

    /// <summary>Deletes the directory when this instance created it. An explicit directory is never touched.</summary>
    public void Dispose()
    {
        string? owned;
        lock (_lock)
        {
            if (_disposed)
                return;
            _disposed = true;
            owned = _owned ? _path : null;
        }
        if (owned is null)
            return;
        try
        {
            // Directory.Delete removes symlinks found inside instead of following them.
            Directory.Delete(owned, recursive: true);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Best effort: a CLI that is still exiting may hold a file open; the temp root is scavenged by the OS.
        }
    }

    /// <summary>Creates a missing directory owner-only, or verifies an existing one. Throws when it is unsafe.</summary>
    public static string PrepareExplicit(string path)
    {
        string full = Path.GetFullPath(ClaudeArgumentGuard.RequireAbsolutePath(path, "ConfigDirectory"));
        var info = new DirectoryInfo(full);
        RejectLink(info, full);
        if (!info.Exists)
        {
            if (File.Exists(full))
                throw new InvalidOperationException($"ConfigDirectory '{full}' is a file, not a directory.");
            if (OperatingSystem.IsWindows())
                Directory.CreateDirectory(full);
            else
            {
                Directory.CreateDirectory(full, OwnerOnly);
                File.SetUnixFileMode(full, OwnerOnly);
            }
            info.Refresh();
            RejectLink(info, full);
        }

        if (!OperatingSystem.IsWindows())
        {
            var mode = File.GetUnixFileMode(full);
            if ((mode & GroupOrOther) != 0)
                throw new InvalidOperationException(
                    $"ConfigDirectory '{full}' is accessible by group or others (mode {Octal(mode)}); it must be 0700.");
            if ((mode & OwnerOnly) != OwnerOnly)
                throw new InvalidOperationException(
                    $"ConfigDirectory '{full}' is not readable, writable and searchable by its owner (mode {Octal(mode)}); it must be 0700.");
        }
        return full;
    }

    private static string CreatePrivate()
    {
        // mkdtemp: a fresh, unpredictable name created with mode 0700 on Unix; the explicit chmod pins it regardless.
        var created = Directory.CreateTempSubdirectory(OwnedPrefix);
        if (!OperatingSystem.IsWindows())
            File.SetUnixFileMode(created.FullName, OwnerOnly);
        return created.FullName;
    }

    private static void RejectLink(DirectoryInfo info, string full)
    {
        if (info.LinkTarget is not null || (info.Exists && info.Attributes.HasFlag(FileAttributes.ReparsePoint)))
            throw new InvalidOperationException($"ConfigDirectory '{full}' is a symbolic link or reparse point; use a real directory.");
    }

    private static string Octal(UnixFileMode mode) =>
        "0" + Convert.ToString((int)mode & 0x1FF, 8).PadLeft(3, '0');
}
