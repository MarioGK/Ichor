using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Blazor.State;

/// <summary>
/// Optional seam behind the Diffs tab's Git panel. Every call is scoped to one Project's attached repositories: callers
/// name a repository by alias and a worktree by the opaque id the service returned, never by a filesystem path, and
/// file paths must be ones the latest status reported as changed. Mutations re-check <see cref="NoeGitPolicy"/>.
/// </summary>
public interface INoeProjectGitService
{
    Task<IReadOnlyList<NoeGitRepository>> ListRepositoriesAsync(ViewerContext viewer, ProjectId projectId, CancellationToken ct = default);

    Task<NoeGitStatus?> GetStatusAsync(ViewerContext viewer, ProjectId projectId, NoeGitTarget target, CancellationToken ct = default);

    Task<NoeGitFileDiff?> GetFileDiffAsync(ViewerContext viewer, ProjectId projectId, NoeGitTarget target, string path,
        CancellationToken ct = default);

    Task<IReadOnlyList<NoeGitBranch>> ListBranchesAsync(ViewerContext viewer, ProjectId projectId, NoeGitTarget target,
        CancellationToken ct = default);

    Task<IReadOnlyList<NoeGitWorktree>> ListWorktreesAsync(ViewerContext viewer, ProjectId projectId, string repo,
        CancellationToken ct = default);

    Task<NoeGitActionResult> RunAsync(ViewerContext viewer, ProjectId projectId, NoeGitActionRequest request,
        CancellationToken ct = default);
}

/// <summary>A repository alias plus an optional worktree id (null = the attached checkout itself).</summary>
public sealed record NoeGitTarget(string Repo, string? Worktree = null);

public sealed record NoeGitRepository(string Alias, string DefaultBranch, bool IsPrimary, bool Available);

public sealed record NoeGitStatus(
    string Repo,
    string? WorktreeId,
    string? Branch,
    string? HeadOid,
    string DefaultBranch,
    string? Upstream,
    int Ahead,
    int Behind,
    bool HasRemote,
    IReadOnlyList<NoeGitChange> Changes,
    bool Truncated = false)
{
    public bool IsDetached => Branch is null;
    public bool IsDefaultBranch => Branch is not null && string.Equals(Branch, DefaultBranch, StringComparison.Ordinal);
    public bool HasStaged => Changes.Any(static c => c.Staged);
    public bool HasChanges => Changes.Count > 0;
    public bool HasConflicts => Changes.Any(static c => c.Kind == NoeGitChangeKind.Conflicted);
}

public enum NoeGitChangeKind { Modified, Added, Deleted, Renamed, Copied, TypeChanged, Untracked, Conflicted }

/// <param name="IndexCode">Porcelain X column ('.' when unchanged in the index).</param>
/// <param name="WorktreeCode">Porcelain Y column ('.' when unchanged in the worktree).</param>
public sealed record NoeGitChange(
    string Path,
    string? OriginalPath,
    NoeGitChangeKind Kind,
    char IndexCode,
    char WorktreeCode,
    int? Additions = null,
    int? Deletions = null)
{
    public bool Staged => Kind is not (NoeGitChangeKind.Untracked or NoeGitChangeKind.Conflicted) && IndexCode != '.';
    public bool Unstaged => Kind is NoeGitChangeKind.Untracked || WorktreeCode != '.';

    public string Letter => Kind switch
    {
        NoeGitChangeKind.Added => "A",
        NoeGitChangeKind.Deleted => "D",
        NoeGitChangeKind.Renamed => "R",
        NoeGitChangeKind.Copied => "C",
        NoeGitChangeKind.TypeChanged => "T",
        NoeGitChangeKind.Untracked => "U",
        NoeGitChangeKind.Conflicted => "!",
        _ => "M"
    };
}

/// <summary>HEAD and working-tree text for one changed file plus its unified patch; Binary/TooLarge leave texts empty.</summary>
public sealed record NoeGitFileDiff(
    string Path,
    string Original,
    string Modified,
    string Patch,
    bool Binary = false,
    bool TooLarge = false);

public sealed record NoeGitBranch(string Name, string? Upstream, bool IsCurrent, bool IsDefault, bool CheckedOutElsewhere = false);

/// <param name="Id">Opaque id used to target the worktree; never a path.</param>
/// <param name="Name">Directory name, for display.</param>
/// <param name="Managed">True when Noe created it under its managed worktree root.</param>
public sealed record NoeGitWorktree(
    string Id,
    string Name,
    string? Branch,
    string? HeadOid,
    bool IsMain,
    bool Managed,
    bool Locked = false,
    bool Prunable = false);

public enum NoeGitAction
{
    Fetch,
    Pull,
    Push,
    Stage,
    Unstage,
    StageAll,
    UnstageAll,
    Commit,
    Checkout,
    CreateBranch,
    CreateWorktree
}

/// <param name="Paths">For Stage/Unstage: changed paths from the latest status.</param>
/// <param name="Branch">Checkout target, or the new branch name for CreateBranch/CreateWorktree.</param>
/// <param name="BaseBranch">Optional existing local branch to start CreateBranch/CreateWorktree from.</param>
/// <param name="WorktreeName">Directory name for CreateWorktree (lowercase slug).</param>
/// <param name="ConfirmDefaultBranch">Explicit user intent to commit or push directly on the default branch.</param>
public sealed record NoeGitActionRequest(
    NoeGitAction Action,
    NoeGitTarget Target,
    IReadOnlyList<string>? Paths = null,
    string? Message = null,
    string? Branch = null,
    string? BaseBranch = null,
    string? WorktreeName = null,
    bool ConfirmDefaultBranch = false);

/// <param name="Code">Stable machine code: ok, forbidden, invalid_*, confirm_default_branch, git_failed, …</param>
public sealed record NoeGitActionResult(bool Ok, string Code, string Message, string? WorktreeId = null)
{
    public static NoeGitActionResult Success(string message, string? worktreeId = null) => new(true, "ok", message, worktreeId);
    public static NoeGitActionResult Fail(string code, string message) => new(false, code, message);
}

/// <summary>Role gates for Git panel actions. Reading is open to every workspace member.</summary>
public static class NoeGitPolicy
{
    public static bool CanRead(ViewerContext viewer) => viewer.Role is WorkspaceRole.Owner or WorkspaceRole.Collaborator or WorkspaceRole.Viewer;

    /// <summary>
    /// Local index/branch changes need a collaborator; publishing to a remote (push) and creating checkouts on the host's
    /// filesystem (worktrees) are owner-only, matching the owner-only rule for attaching local repository paths.
    /// </summary>
    public static bool CanRun(ViewerContext viewer, NoeGitAction action) => action switch
    {
        NoeGitAction.Push or NoeGitAction.CreateWorktree => viewer.Role == WorkspaceRole.Owner,
        _ => viewer.Role is WorkspaceRole.Owner or WorkspaceRole.Collaborator
    };

    /// <summary>Commit and push on the default branch require <see cref="NoeGitActionRequest.ConfirmDefaultBranch"/>.</summary>
    public static bool RequiresDefaultBranchConfirmation(NoeGitAction action, NoeGitStatus status) =>
        action is NoeGitAction.Commit or NoeGitAction.Push && status.IsDefaultBranch;

    public static string? DisabledReason(ViewerContext? viewer, NoeGitAction action, NoeGitStatus? status, bool busy)
    {
        if (viewer is null) return "Sign in to use Git actions.";
        if (!CanRun(viewer, action))
            return action is NoeGitAction.Push or NoeGitAction.CreateWorktree
                ? "Only workspace owners can do this."
                : "Viewers can't change the repository.";
        if (busy) return "A Git action is in progress.";
        if (status is null) return "Git status is unavailable.";
        return action switch
        {
            NoeGitAction.Commit when status.HasConflicts => "Resolve conflicts before committing.",
            NoeGitAction.Commit when !status.HasStaged => "Stage changes before committing.",
            NoeGitAction.StageAll when !status.Changes.Any(static c => c.Unstaged) => "Nothing to stage.",
            NoeGitAction.UnstageAll when !status.HasStaged => "Nothing staged.",
            NoeGitAction.Push when status.IsDetached => "Detached HEAD: check out a branch before pushing.",
            NoeGitAction.Push when status.Behind > 0 => "Branch is behind upstream. Pull before pushing.",
            NoeGitAction.Push when status.Upstream is null && !status.HasRemote => "Add an \"origin\" remote before pushing.",
            NoeGitAction.Push when status.Upstream is not null && status.Ahead == 0 => "No local commits to push.",
            NoeGitAction.Pull when status.IsDetached => "Detached HEAD: check out a branch before pulling.",
            NoeGitAction.Pull when status.Upstream is null => "Branch has no upstream to pull from.",
            NoeGitAction.Fetch when !status.HasRemote => "No remote configured.",
            _ => null
        };
    }
}
