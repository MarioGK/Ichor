namespace Noe.Host.Config;

/// <summary>
/// The on-disk layout under the Noe home directory (<c>NOE_HOME</c>, default <c>~/.noe</c>).
/// Pure path arithmetic: nothing touches the disk until <see cref="EnsureCreated"/>.
/// </summary>
public sealed class NoePaths
{
    public const string DataDirEnvironmentVariable = "NOE_DATA_DIR";
    public const string HomeEnvironmentVariable = "NOE_HOME";
    public const string DefaultHomeDirectoryName = ".noe";
    public const string ConfigFileName = "noe.toml";
    public const string MainDatabaseFileName = "noe.db";
    public const string StreamDatabaseFileName = "noe-stream.db";
    public const string LockFileName = "noe.lock";

    public NoePaths(string root)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(root);
        if (!System.IO.Path.IsPathFullyQualified(root))
        {
            throw new ArgumentException($"The Noe home directory must be an absolute path, got '{root}'.", nameof(root));
        }

        Root = System.IO.Path.TrimEndingDirectorySeparator(System.IO.Path.GetFullPath(root));
    }

    /// <summary>The Noe home directory.</summary>
    public string Root { get; }

    public string ConfigFile => Combine(ConfigFileName);

    /// <summary>Authoritative database (WAL, <c>synchronous=FULL</c>).</summary>
    public string MainDatabase => Combine(MainDatabaseFileName);

    /// <summary>Real-time stream database (WAL, <c>synchronous=NORMAL</c>).</summary>
    public string StreamDatabase => Combine(StreamDatabaseFileName);

    /// <summary>OS advisory lock held by the single DB-owning process.</summary>
    public string LockFile => Combine(LockFileName);

    public string Backups => Combine("backups");

    /// <summary>Thread journals: <c>journals/&lt;threadId&gt;/&lt;generation&gt;.jsonl</c>.</summary>
    public string Journals => Combine("journals");

    public string Attachments => Combine("attachments");

    public string Blobs => Combine("blobs");

    public string Worktrees => Combine("worktrees");

    public string Repos => Combine("repos");

    public string Logs => Combine("logs");

    public string Tmp => Combine("tmp");

    /// <summary>Every directory Noe owns under <see cref="Root"/>, the root first.</summary>
    public IReadOnlyList<string> Directories =>
        [Root, Backups, Journals, Attachments, Blobs, Worktrees, Repos, Logs, Tmp];

    /// <summary>Journal directory of one thread. Rejects identifiers that could escape <see cref="Journals"/>.</summary>
    public string ThreadJournalDirectory(string threadId)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(threadId);
        if (threadId is "." or ".." || threadId.AsSpan().IndexOfAny(['/', '\\', ':', '\0']) >= 0)
        {
            throw new ArgumentException($"'{threadId}' is not a valid thread id for a path.", nameof(threadId));
        }

        return System.IO.Path.Combine(Journals, threadId);
    }

    /// <summary>Creates every directory in <see cref="Directories"/>. On Unix directories are tightened to owner-only (0700).</summary>
    public void EnsureCreated()
    {
        foreach (var directory in Directories)
        {
            if (OperatingSystem.IsWindows())
            {
                Directory.CreateDirectory(directory);
            }
            else
            {
                const UnixFileMode ownerOnly = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute;
                Directory.CreateDirectory(directory, ownerOnly);

                try
                {
                    var info = new DirectoryInfo(directory);
                    var attributes = info.Attributes;
                    if (info.LinkTarget is null
                        && (attributes == (FileAttributes)(-1) || (attributes & FileAttributes.ReparsePoint) == 0)
                        && File.GetUnixFileMode(directory) != ownerOnly)
                    {
                        File.SetUnixFileMode(directory, ownerOnly);
                    }
                }
                catch (Exception ex) when (ex is UnauthorizedAccessException or IOException)
                {
                    // Directory may not be owned/writable by this user; leave existing mode untouched.
                }
            }
        }
    }

    /// <summary>Paths for <see cref="NoeNodeConfig.DataDir"/>, or the default home when it is unset.</summary>
    public static NoePaths FromConfig(NoeConfig config)
    {
        ArgumentNullException.ThrowIfNull(config);
        return string.IsNullOrWhiteSpace(config.Node.DataDir) ? new NoePaths(ResolveHome()) : new NoePaths(config.Node.DataDir);
    }

    /// <summary>
    /// <c>NOE_HOME</c> if set (with <c>~</c> expanded), otherwise <c>~/.noe</c>.
    /// </summary>
    /// <param name="environment">Environment reader; defaults to the process environment.</param>
    /// <param name="userHome">User profile directory; defaults to the current user's.</param>
    public static string ResolveHome(Func<string, string?>? environment = null, string? userHome = null)
    {
        environment ??= Environment.GetEnvironmentVariable;
        userHome ??= Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var fromEnvironment = environment(DataDirEnvironmentVariable);
        if (string.IsNullOrWhiteSpace(fromEnvironment))
            fromEnvironment = environment(HomeEnvironmentVariable);
        if (!string.IsNullOrWhiteSpace(fromEnvironment))
        {
            return System.IO.Path.GetFullPath(ExpandHome(fromEnvironment.Trim(), userHome));
        }

        return System.IO.Path.Combine(userHome, DefaultHomeDirectoryName);
    }

    /// <summary>Expands a leading <c>~</c> or <c>~/</c> to <paramref name="userHome"/>.</summary>
    public static string ExpandHome(string path, string userHome)
    {
        ArgumentNullException.ThrowIfNull(path);
        if (path == "~")
        {
            return userHome;
        }

        if (path.StartsWith("~/", StringComparison.Ordinal) || path.StartsWith("~\\", StringComparison.Ordinal))
        {
            return System.IO.Path.Combine(userHome, path[2..]);
        }

        return path;
    }

    private string Combine(string name) => System.IO.Path.Combine(Root, name);
}
