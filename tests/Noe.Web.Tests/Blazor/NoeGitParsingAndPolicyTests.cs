using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor.Adapters;
using Noe.Web.Blazor.State;

namespace Noe.Web.Tests.Blazor;

public sealed class NoeGitParsingAndPolicyTests
{
    private static readonly ViewerContext Owner = new(new("user"), "Ada", "ada", new("ws"), WorkspaceRole.Owner);

    [Fact]
    public void ParseStatus_ReadsBranchHeaderAndEveryRecordKind()
    {
        const string oid = "0123456789abcdef0123456789abcdef01234567";
        var output = string.Join('\0',
            $"# branch.oid {oid}",
            "# branch.head feature/x",
            "# branch.upstream origin/feature/x",
            "# branch.ab +2 -1",
            $"1 .M N... 100644 100644 100644 {oid} {oid} src/app file.cs",
            $"1 A. N... 000000 100644 100644 {oid} {oid} new.cs",
            $"1 .D N... 100644 100644 000000 {oid} {oid} gone.cs",
            $"2 R. N... 100644 100644 100644 {oid} {oid} R100 renamed.cs",
            "old name.cs",
            $"u UU N... 100644 100644 100644 100644 {oid} {oid} {oid} conflict.cs",
            "? untracked dir/notes.md",
            "! ignored.log",
            "");

        var (header, changes, truncated) = NoeGitParsing.ParseStatus(output);

        Assert.Equal(new NoeGitParsing.StatusHeader("feature/x", oid, "origin/feature/x", 2, 1), header);
        Assert.False(truncated);
        Assert.Equal(
            [
                ("src/app file.cs", NoeGitChangeKind.Modified, false, true),
                ("new.cs", NoeGitChangeKind.Added, true, false),
                ("gone.cs", NoeGitChangeKind.Deleted, false, true),
                ("renamed.cs", NoeGitChangeKind.Renamed, true, false),
                ("conflict.cs", NoeGitChangeKind.Conflicted, false, true),
                ("untracked dir/notes.md", NoeGitChangeKind.Untracked, false, true)
            ],
            changes.Select(static c => (c.Path, c.Kind, c.Staged, c.Unstaged)));
        Assert.Equal("old name.cs", changes[3].OriginalPath);
    }

    [Fact]
    public void ParseStatus_DetachedInitialRepositoryHasNoBranchOrHead()
    {
        var (header, changes, _) = NoeGitParsing.ParseStatus("# branch.oid (initial)\0# branch.head (detached)\0");
        Assert.Null(header.Branch);
        Assert.Null(header.HeadOid);
        Assert.Empty(changes);
    }

    [Fact]
    public void ParseNumstat_HandlesRenamesAndBinaryFiles()
    {
        var counts = NoeGitParsing.ParseNumstat("3\t1\ta.cs\0-\t-\timage.png\00\t0\t\0old.cs\0new.cs\0");
        Assert.Equal<(int?, int?)>((3, 1), counts["a.cs"]);
        Assert.Equal<(int?, int?)>((null, null), counts["image.png"]);
        Assert.Equal<(int?, int?)>((0, 0), counts["new.cs"]);
        Assert.False(counts.ContainsKey("old.cs"));
    }

    [Fact]
    public void ParseWorktrees_ReadsMainLinkedDetachedAndPrunableEntries()
    {
        var entries = NoeGitParsing.ParseWorktrees(
            "worktree /repo\0HEAD aaa\0branch refs/heads/main\0\0" +
            "worktree /wt/one\0HEAD bbb\0detached\0locked\0\0" +
            "worktree /wt/gone\0HEAD ccc\0branch refs/heads/old\0prunable gitdir file points to non-existent location\0\0");
        Assert.Equal(3, entries.Count);
        Assert.Equal(new NoeGitParsing.WorktreeEntry("/repo", "aaa", "main", false, false, false, false), entries[0]);
        Assert.True(entries[1].Detached);
        Assert.True(entries[1].Locked);
        Assert.Null(entries[1].Branch);
        Assert.True(entries[2].Prunable);
    }

    [Theory]
    [InlineData("feature/git-panel", true)]
    [InlineData("noe/wt_1.2", true)]
    [InlineData("-delete", false)]
    [InlineData("a..b", false)]
    [InlineData("a//b", false)]
    [InlineData("a/.hidden", false)]
    [InlineData("topic.lock", false)]
    [InlineData("trailing/", false)]
    [InlineData("trailing.", false)]
    [InlineData("has space", false)]
    [InlineData("at@{1}", false)]
    [InlineData("HEAD", false)]
    [InlineData("", false)]
    public void BranchNamesAreValidatedConservatively(string name, bool valid) =>
        Assert.Equal(valid, NoeGitParsing.IsValidBranchName(name));

    [Theory]
    [InlineData("fix-login", true)]
    [InlineData("a.b_c", true)]
    [InlineData("Upper", false)]
    [InlineData("../escape", false)]
    [InlineData("a/b", false)]
    [InlineData("-x", false)]
    public void WorktreeNamesAreSlugs(string name, bool valid) =>
        Assert.Equal(valid, NoeGitParsing.IsValidWorktreeName(name));

    [Theory]
    [InlineData(WorkspaceRole.Owner, NoeGitAction.Push, true)]
    [InlineData(WorkspaceRole.Owner, NoeGitAction.CreateWorktree, true)]
    [InlineData(WorkspaceRole.Collaborator, NoeGitAction.Commit, true)]
    [InlineData(WorkspaceRole.Collaborator, NoeGitAction.Checkout, true)]
    [InlineData(WorkspaceRole.Collaborator, NoeGitAction.Push, false)]
    [InlineData(WorkspaceRole.Collaborator, NoeGitAction.CreateWorktree, false)]
    [InlineData(WorkspaceRole.Viewer, NoeGitAction.Stage, false)]
    [InlineData(WorkspaceRole.Viewer, NoeGitAction.Fetch, false)]
    public void RoleGatesActions(WorkspaceRole role, NoeGitAction action, bool allowed)
    {
        var viewer = Owner with { Role = role };
        Assert.True(NoeGitPolicy.CanRead(viewer));
        Assert.Equal(allowed, NoeGitPolicy.CanRun(viewer, action));
    }

    [Fact]
    public void DefaultBranchCommitAndPushNeedConfirmationAndDisabledReasonsExplainWhy()
    {
        var change = new NoeGitChange("a.cs", null, NoeGitChangeKind.Modified, 'M', '.');
        var onMain = new NoeGitStatus("api", null, "main", "abc", "main", "origin/main", 1, 0, true, [change]);
        var onFeature = onMain with { Branch = "feature" };

        Assert.True(NoeGitPolicy.RequiresDefaultBranchConfirmation(NoeGitAction.Commit, onMain));
        Assert.True(NoeGitPolicy.RequiresDefaultBranchConfirmation(NoeGitAction.Push, onMain));
        Assert.False(NoeGitPolicy.RequiresDefaultBranchConfirmation(NoeGitAction.Pull, onMain));
        Assert.False(NoeGitPolicy.RequiresDefaultBranchConfirmation(NoeGitAction.Commit, onFeature));

        Assert.Null(NoeGitPolicy.DisabledReason(Owner, NoeGitAction.Commit, onFeature, busy: false));
        Assert.Equal("A Git action is in progress.", NoeGitPolicy.DisabledReason(Owner, NoeGitAction.Commit, onFeature, busy: true));
        Assert.Equal("Viewers can't change the repository.",
            NoeGitPolicy.DisabledReason(Owner with { Role = WorkspaceRole.Viewer }, NoeGitAction.Commit, onFeature, false));
        Assert.Equal("Only workspace owners can do this.",
            NoeGitPolicy.DisabledReason(Owner with { Role = WorkspaceRole.Collaborator }, NoeGitAction.Push, onFeature, false));
        Assert.Equal("Stage changes before committing.",
            NoeGitPolicy.DisabledReason(Owner, NoeGitAction.Commit, onFeature with { Changes = [change with { IndexCode = '.', WorktreeCode = 'M' }] }, false));
        Assert.Equal("Branch is behind upstream. Pull before pushing.",
            NoeGitPolicy.DisabledReason(Owner, NoeGitAction.Push, onFeature with { Behind = 2 }, false));
        Assert.Equal("No local commits to push.", NoeGitPolicy.DisabledReason(Owner, NoeGitAction.Push, onFeature with { Ahead = 0 }, false));
        Assert.Null(NoeGitPolicy.DisabledReason(Owner, NoeGitAction.Push, onFeature with { Upstream = null, Ahead = 0 }, false));
        Assert.Equal("Detached HEAD: check out a branch before pushing.",
            NoeGitPolicy.DisabledReason(Owner, NoeGitAction.Push, onFeature with { Branch = null }, false));
    }
}
