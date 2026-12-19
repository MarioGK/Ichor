using Noe.Primitives;

namespace Noe.Host.Agents.Providers;

/// <summary>A subscription CLI that Noe can drive for text-only inference.</summary>
public enum NativeCliKind
{
    Codex,
    ClaudeCode,
}

/// <summary>
/// Workspace-scoped auth homes for subscription CLIs, stored beside the workspace's agent journals:
/// <c>&lt;data&gt;/agents/&lt;workspace&gt;/accounts/{codex|claude}</c>. A CLI process only ever sees its own
/// workspace's home as <c>HOME</c>, <c>CODEX_HOME</c> or <c>CLAUDE_CONFIG_DIR</c>; the host user's
/// <c>~/.codex</c> and <c>~/.claude</c> are never read.
/// </summary>
public sealed class NativeCliAccountHomes
{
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

    /// <summary>The CLI's auth home for <paramref name="workspace"/>. Sign in there out of band, e.g.
    /// <c>CODEX_HOME=&lt;home&gt; codex login</c> or <c>CLAUDE_CONFIG_DIR=&lt;home&gt; claude auth login</c>.</summary>
    public string Home(WorkspaceId workspace, NativeCliKind kind) =>
        Path.Combine(AccountsRoot(workspace), kind == NativeCliKind.Codex ? "codex" : "claude");

    /// <summary>The file the CLI writes after an interactive sign-in.</summary>
    public static string LoginFileName(NativeCliKind kind) =>
        kind == NativeCliKind.Codex ? "auth.json" : ".credentials.json";

    /// <summary>Whether a signed-in session exists in this workspace's home. Never looks anywhere else.</summary>
    public bool HasLogin(WorkspaceId workspace, NativeCliKind kind)
    {
        var file = new FileInfo(Path.Combine(Home(workspace, kind), LoginFileName(kind)));
        return file.Exists && file.Length > 0 && (file.Attributes & FileAttributes.ReparsePoint) == 0;
    }

    internal string EnsureHome(WorkspaceId workspace, NativeCliKind kind)
    {
        var home = Home(workspace, kind);
        CreatePrivateDirectory(AccountsRoot(workspace));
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
