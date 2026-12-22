using System.Diagnostics;
using Noe.Primitives;

namespace Noe.Host.Agents.Providers;

/// <summary>A subscription CLI that Noe can drive for text-only inference.</summary>
public enum NativeCliKind
{
    Codex,
    ClaudeCode,
    Antigravity,
    OpenCode,
}

/// <summary>
/// Workspace-scoped auth homes for subscription CLIs, stored beside the workspace's agent journals:
/// <c>&lt;data&gt;/agents/&lt;workspace&gt;/accounts/{codex|claude}</c>. A CLI process only ever sees its own
/// workspace's home as <c>HOME</c>, <c>CODEX_HOME</c> or <c>CLAUDE_CONFIG_DIR</c>; the host user's
/// <c>~/.codex</c> and <c>~/.claude</c> are never read.
/// </summary>
public sealed class NativeCliAccountHomes
{
    private static readonly string[] DefaultAntigravityInherited =
    [
        "PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
        "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy",
        "TMPDIR", "TMP", "TEMP", "SystemRoot", "SYSTEMROOT", "WINDIR",
    ];

    private readonly Func<WorkspaceId, string> _workspaceRoot;

    /// <summary>Homes under the native agent store's workspace folders.</summary>
    public NativeCliAccountHomes(NoeAgentSessionStore store)
        : this(ArgumentNullThrow(store).WorkspaceRoot)
    {
    }

    /// <param name="workspaceRoot">Maps a workspace to its private, already traversal-safe folder.</param>
    public NativeCliAccountHomes(Func<WorkspaceId, string> workspaceRoot)
    {
        ArgumentNullException.ThrowIfNull(workspaceRoot);
        _workspaceRoot = workspaceRoot;
    }

    private static NoeAgentSessionStore ArgumentNullThrow(NoeAgentSessionStore store)
    {
        ArgumentNullException.ThrowIfNull(store);
        return store;
    }

    public string AccountsRoot(WorkspaceId workspace) =>
        Path.Combine(Path.GetFullPath(_workspaceRoot(workspace)), "accounts");

    internal static string FolderName(NativeCliKind kind) => kind switch
    {
        NativeCliKind.Codex => "codex",
        NativeCliKind.ClaudeCode => "claude",
        NativeCliKind.Antigravity => "antigravity",
        NativeCliKind.OpenCode => "opencode",
        _ => throw new ArgumentOutOfRangeException(nameof(kind))
    };

    internal static string ValidateAccountId(string accountId)
    {
        if (string.IsNullOrWhiteSpace(accountId) || accountId.Length > 64 || !char.IsAsciiLetterOrDigit(accountId[0]) ||
            accountId.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not ('-' or '_')))
            throw new ArgumentException("Invalid CLI account identifier.", nameof(accountId));
        return accountId;
    }

    /// <summary>The CLI's auth home for <paramref name="workspace"/> (and optional <paramref name="accountId"/>).
    /// Legacy single-account homes live at <c>accounts/{kind}</c>; multi-account homes live at
    /// <c>accounts/subscriptions/{accountId}/{kind}</c>.</summary>
    public string Home(WorkspaceId workspace, NativeCliKind kind, string? accountId = null) =>
        string.IsNullOrWhiteSpace(accountId)
            ? Path.Combine(AccountsRoot(workspace), FolderName(kind))
            : Path.Combine(AccountsRoot(workspace), "subscriptions", ValidateAccountId(accountId), FolderName(kind));

    /// <summary>The file the CLI writes after an interactive sign-in.</summary>
    public static string LoginFileName(NativeCliKind kind) =>
        kind switch
        {
            NativeCliKind.Codex => "auth.json",
            NativeCliKind.ClaudeCode => ".credentials.json",
            _ => throw new ArgumentOutOfRangeException(nameof(kind))
        };

    /// <summary>Whether a signed-in session exists in this workspace/account home. Never looks anywhere else.</summary>
    public bool HasLogin(WorkspaceId workspace, NativeCliKind kind, string? accountId = null)
    {
        var file = new FileInfo(Path.Combine(Home(workspace, kind, accountId), LoginFileName(kind)));
        return file.Exists && file.Length > 0 && (file.Attributes & FileAttributes.ReparsePoint) == 0;
    }

    /// <summary>Removes an isolated multi-account CLI home. Refuses to delete legacy homes or symlinks.</summary>
    public void DeleteAccountHome(WorkspaceId workspace, NativeCliKind kind, string accountId)
    {
        var safeId = ValidateAccountId(accountId);
        var subsRoot = Path.Combine(AccountsRoot(workspace), "subscriptions");
        var accountDir = Path.Combine(subsRoot, safeId);
        var home = Path.Combine(accountDir, FolderName(kind));
        if (Directory.Exists(home))
        {
            var info = new DirectoryInfo(home);
            if ((info.Attributes & FileAttributes.ReparsePoint) != 0)
                throw new InvalidOperationException("Refusing to delete a symlinked CLI account home.");
            Directory.Delete(home, recursive: true);
        }
        if (Directory.Exists(accountDir) && (new DirectoryInfo(accountDir).Attributes & FileAttributes.ReparsePoint) == 0 &&
            !Directory.EnumerateFileSystemEntries(accountDir).Any())
        {
            Directory.Delete(accountDir, recursive: false);
        }
    }

    // Avoid shared desktop keyrings and inherited application-default credentials while preserving
    // allowlisted proxy, temp, locale, and TLS certificate variables.
    internal static void BuildAntigravityEnvironment(IDictionary<string, string?> env, string home, NativeCliOptions? options = null)
    {
        var inherited = options?.InheritedEnvironment ?? DefaultAntigravityInherited;
        var lookup = options?.EnvironmentLookup ?? Environment.GetEnvironmentVariable;
        env.TryGetValue("TMPDIR", out var existingTmpDir);
        env.TryGetValue("TMP", out var existingTmp);
        env.TryGetValue("TEMP", out var existingTemp);

        env.Clear();
        foreach (var name in inherited)
        {
            if (lookup(name) is { Length: > 0 } value)
            {
                env[name] = value;
            }
        }

        if (!string.IsNullOrEmpty(existingTmpDir)) env["TMPDIR"] = existingTmpDir;
        if (!string.IsNullOrEmpty(existingTmp)) env["TMP"] = existingTmp;
        if (!string.IsNullOrEmpty(existingTemp)) env["TEMP"] = existingTemp;

        env["HOME"] = home;
        env["USERPROFILE"] = home;
        env["XDG_CONFIG_HOME"] = Path.Combine(home, ".config");
        env["XDG_DATA_HOME"] = Path.Combine(home, ".local", "share");
        env["XDG_STATE_HOME"] = Path.Combine(home, ".local", "state");
        env["XDG_CACHE_HOME"] = Path.Combine(home, ".cache");
        env["NO_COLOR"] = "1";
    }

    internal bool AntigravitySignedIn(string executable, WorkspaceId workspace, string? accountId = null, NativeCliOptions? options = null) =>
        AntigravitySignedInAt(executable, Home(workspace, NativeCliKind.Antigravity, accountId), options);

    internal static bool AntigravitySignedInAt(string executable, string home, NativeCliOptions? options = null)
    {
        if (!Directory.Exists(home) || new DirectoryInfo(home).Attributes.HasFlag(FileAttributes.ReparsePoint))
            return false;
        try
        {
            var start = new ProcessStartInfo(executable)
            {
                WorkingDirectory = home,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };
            BuildAntigravityEnvironment(start.Environment, home, options);
            start.ArgumentList.Add("login");
            start.ArgumentList.Add("--status");
            using var process = Process.Start(start);
            if (process is null) return false;
            // The on-demand wrapper verifies the binary before starting AGY. Drain both
            // pipes concurrently so CLI diagnostics cannot stall the status check.
            var stdout = process.StandardOutput.BaseStream.CopyToAsync(Stream.Null);
            var stderr = process.StandardError.BaseStream.CopyToAsync(Stream.Null);
            if (process.WaitForExit(10_000))
            {
                Task.WhenAll(stdout, stderr).WaitAsync(TimeSpan.FromSeconds(2)).GetAwaiter().GetResult();
                return process.ExitCode == 0;
            }
            NativeCliProcessRunner.Kill(process);
            _ = stdout.ContinueWith(static t => _ = t.Exception, TaskContinuationOptions.OnlyOnFaulted);
            _ = stderr.ContinueWith(static t => _ = t.Exception, TaskContinuationOptions.OnlyOnFaulted);
            return false;
        }
        catch (Exception ex) when (ex is System.ComponentModel.Win32Exception or IOException or TimeoutException or NoeModelException)
        {
            return false;
        }
    }

    internal string EnsureHome(WorkspaceId workspace, NativeCliKind kind, string? accountId = null)
    {
        var home = Home(workspace, kind, accountId);
        CreatePrivateDirectory(AccountsRoot(workspace));
        if (!string.IsNullOrWhiteSpace(accountId))
        {
            var subs = Path.Combine(AccountsRoot(workspace), "subscriptions");
            CreatePrivateDirectory(subs);
            CreatePrivateDirectory(Path.Combine(subs, ValidateAccountId(accountId)));
        }
        CreatePrivateDirectory(home);
        if ((new DirectoryInfo(home).Attributes & FileAttributes.ReparsePoint) != 0)
        {
            throw new NoeModelException(NoeModelErrorKind.Auth, "The workspace CLI account home is not a plain directory.");
        }

        return home;
    }

    /// <summary>A fresh, empty, private working directory for one call. The caller deletes it.</summary>
    internal string CreateRunDirectory(WorkspaceId workspace)
    {
        var runs = Path.Combine(AccountsRoot(workspace), "runs");
        CreatePrivateDirectory(AccountsRoot(workspace));
        CreatePrivateDirectory(runs);
        var dir = Path.Combine(runs, Guid.NewGuid().ToString("N"));
        CreatePrivateDirectory(dir);
        return dir;
    }

    private static void CreatePrivateDirectory(string path)
    {
        if (OperatingSystem.IsWindows())
        {
            Directory.CreateDirectory(path);
        }
        else
        {
            Directory.CreateDirectory(path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        }
    }
}
