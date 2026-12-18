using Microsoft.Extensions.Time.Testing;
using Noe.Git.Evidence;
using Noe.Git.Runner;
using Noe.Git.Worktrees;
using Noe.Primitives;

namespace Noe.UnitTests.Git;

public sealed class WorktreeManagerTests : IDisposable
{
    private static readonly TimeSpan Generous = TimeSpan.FromSeconds(30);
    private readonly DirectoryInfo _temp = Directory.CreateTempSubdirectory("noe worktree tests ");
    private readonly GitProcessRunner _runner = new();
    private string Repo => Path.Combine(_temp.FullName, "repo");
    private string Root => Path.Combine(_temp.FullName, "root");

    public void Dispose() => _temp.Delete(recursive: true);

    [Fact]
    public void DirectorySyncFlushesExistingDirectoriesAndReportsOpenFailures()
    {
        var sync = DirectorySync.Default;
        if (!(OperatingSystem.IsLinux() || OperatingSystem.IsMacOS() || OperatingSystem.IsFreeBSD() || OperatingSystem.IsWindows()))
        {
            Assert.Throws<PlatformNotSupportedException>(() => sync.SyncDirectory(_temp.FullName));
            return;
        }

        sync.SyncDirectory(_temp.FullName);
        var error = Assert.Throws<IOException>(() => sync.SyncDirectory(Root));
        Assert.Contains(Root, error.Message);
        Assert.NotEqual(0, Assert.IsType<System.ComponentModel.Win32Exception>(error.InnerException).NativeErrorCode);
    }

    [Fact]
    public void DirectorySyncRequiresTheVolumeRootForAnUnboundedNewChild()
    {
        var root = Path.GetPathRoot(_temp.FullName)!;
        var child = Path.Combine(root, "new-workspace");
        // Model a drive root outside the profile without needing elevated permissions.
        var sync = new RecordingSync(denied: root);
        var error = Assert.Throws<IOException>(() => sync.SyncAncestors(child));
        Assert.Equal(5, Assert.IsType<System.ComponentModel.Win32Exception>(error.InnerException).NativeErrorCode);
        Assert.Equal([child, root], sync.Synced);

        var bounded = new RecordingSync(child, root);
        bounded.SyncAncestors(child);
        Assert.Equal([child], bounded.Synced);
    }

    [Fact]
    public void DirectorySyncStopsAtDurableBoundaryAndPropagatesFailuresInsideIt()
    {
        var target = Directory.CreateDirectory(Path.Combine(Root, "staging")).FullName;
        var child = Directory.CreateDirectory(Path.Combine(target, "journal")).FullName;
        var sync = new RecordingSync(_temp.FullName + Path.DirectorySeparatorChar, _temp.Parent!.FullName);
        sync.SyncTree(target, default);
        Assert.Equal([child, target, Root, _temp.FullName], sync.Synced);
        foreach (var required in sync.Synced)
        {
            var failing = new RecordingSync(_temp.FullName, required);
            Assert.Throws<IOException>(() => failing.SyncTree(target, default));
            Assert.Equal(required, failing.Synced.Last());
        }
        var atBoundary = new RecordingSync(target, Root);
        atBoundary.SyncAncestors(target);
        Assert.Equal([target], atBoundary.Synced);
        Assert.Throws<ArgumentException>(() => atBoundary.SyncAncestors(Root));
        Assert.Equal([target], atBoundary.Synced);
    }

    private sealed class RecordingSync : DirectorySync
    {
        private readonly string _denied;

        public RecordingSync(string denied) => _denied = denied;
        public RecordingSync(string boundary, string denied) : base(boundary) => _denied = denied;

        public List<string> Synced { get; } = [];

        public override void SyncDirectory(string directory)
        {
            Synced.Add(directory);
            if (directory == _denied) throw new IOException("Access denied.", new System.ComponentModel.Win32Exception(5));
        }
    }

    private async Task<string> GitAsync(string repo, params string[] args)
    {
        var result = await _runner.RunAsync(repo, args);
        Assert.True(result.ExitCode == 0, $"git {string.Join(' ', args)}: {result.Stderr}");
        return result.Stdout.TrimEnd('\r', '\n');
    }

    private async Task InitAsync(string repo)
    {
        Directory.CreateDirectory(repo);
        await GitAsync(repo, "init", "-q", "-b", "main");
        await GitAsync(repo, "config", "user.name", "Noe Tests");
        await GitAsync(repo, "config", "user.email", "noe@example.invalid");
        await GitAsync(repo, "config", "commit.gpgSign", "false");
        File.WriteAllText(Path.Combine(repo, "a.txt"), "a1");
        File.WriteAllText(Path.Combine(repo, "b.txt"), "b1");
        File.WriteAllText(Path.Combine(repo, ".gitignore"), "*.log\n");
        await GitAsync(repo, "add", "-A");
        await GitAsync(repo, "commit", "-q", "-m", "initial");
    }

    private static string Read(string root, string path) => File.ReadAllText(Path.Combine(root, path));

    private static WorktreeLeaseRequest Request(string path, string thread, long epoch = 1, LeaseMode mode = LeaseMode.Write,
        TimeSpan? ttl = null) =>
        new(path, new ThreadId(thread), epoch, "test") { Mode = mode, Ttl = ttl ?? TimeSpan.FromMinutes(5) };

    // ---- Worktree manager ----------------------------------------------------------------------

    [Fact]
    public async Task WorktreeManager_CreatesListsAndRemovesLinkedWorktrees()
    {
        await InitAsync(Repo);
        var manager = new GitWorktreeManager(_runner);
        var reserver = new WorktreePathReserver(Root);

        GitWorktreeInfo branched;
        using (var reservation = reserver.Reserve("wt/branched"))
            branched = await manager.AddAsync(Repo, reservation, "HEAD", "noe/feature");
        GitWorktreeInfo detached;
        using (var reservation = reserver.Reserve("wt/detached"))
            detached = await manager.AddAsync(Repo, reservation, "main");

        var head = await GitAsync(Repo, "rev-parse", "HEAD");
        Assert.Equal("refs/heads/noe/feature", branched.Branch);
        Assert.False(branched.IsMain);
        Assert.True(detached.IsDetached);
        Assert.Equal(head, detached.HeadSha);
        Assert.Equal("a1", Read(detached.Path, "a.txt"));

        var list = await manager.ListAsync(Repo);
        Assert.Equal(3, list.Count);
        Assert.True(list[0].IsMain);
        Assert.Equal(WorktreePath.Canonicalize(Repo), list[0].Path);
        Assert.Contains(list, w => w.Path == branched.Path);

        // Dirty (untracked file and tracked change): refused without force, removed with it.
        File.WriteAllText(Path.Combine(branched.Path, "untracked.txt"), "x");
        File.WriteAllText(Path.Combine(branched.Path, "a.txt"), "changed");
        var dirty = await manager.GetDirtyStateAsync(branched.Path);
        Assert.Equal(new[] { "a.txt" }, dirty.TrackedChanges);
        Assert.Equal(new[] { "untracked.txt" }, dirty.UntrackedPaths);
        var refused = await Assert.ThrowsAsync<WorktreeDirtyException>(() => manager.RemoveAsync(Repo, branched.Path));
        Assert.True(refused.State.IsDirty);
        Assert.True(Directory.Exists(branched.Path));
        await manager.RemoveAsync(Repo, branched.Path, force: true);
        Assert.False(Directory.Exists(branched.Path));

        // An ignored file does not make a worktree dirty.
        File.WriteAllText(Path.Combine(detached.Path, "build.log"), "x");
        Assert.False((await manager.GetDirtyStateAsync(detached.Path)).IsDirty);
        await manager.RemoveAsync(Repo, detached.Path);

        Assert.Single(await manager.ListAsync(Repo));
        await Assert.ThrowsAsync<InvalidOperationException>(() => manager.RemoveAsync(Repo, Repo, force: true));
    }

    [Fact]
    public async Task WorktreeManager_RejectsDashOperandsAndUnknownRevisions()
    {
        await InitAsync(Repo);
        var manager = new GitWorktreeManager(_runner);
        var target = Path.Combine(Root, "wt");
        await Assert.ThrowsAsync<ArgumentException>(() => manager.AddAsync(Repo, target, "--orphan"));
        await Assert.ThrowsAsync<ArgumentException>(() => manager.AddAsync(Repo, target, "HEAD", "-b"));
        await Assert.ThrowsAsync<ArgumentException>(() => manager.AddAsync(Repo, target, "HEAD", "bad..name"));
        await Assert.ThrowsAsync<ArgumentException>(() => manager.AddAsync(Repo, target, "no-such-revision"));
        await Assert.ThrowsAsync<ArgumentException>(() => manager.AddAsync(Repo, "relative/path", "HEAD"));
        Assert.False(Directory.Exists(target));
    }

    [Fact]
    public async Task WorktreeManager_RefusesRemovingWorktreeLeasedByAnotherHolder()
    {
        await InitAsync(Repo);
        var leases = new WorktreeMutationLeaseManager();
        var manager = new GitWorktreeManager(_runner, leases: leases);
        var path = Path.Combine(Root, "leased");
        await manager.AddAsync(Repo, path, "HEAD");
        var lease = await leases.TryAcquireAsync(Request(path, "owner"));
        Assert.NotNull(lease);

        var refused = await Assert.ThrowsAsync<WorktreeLeaseException>(() => manager.RemoveAsync(Repo, path, force: true));
        Assert.Equal(WorktreeLeaseFailure.Conflict, refused.Failure);
        await manager.RemoveAsync(Repo, path, lease: lease);
        Assert.False(Directory.Exists(path));
    }

    private sealed class PausingReservationStore : IMutationLeaseStore
    {
        private readonly InMemoryMutationLeaseStore _inner = new();
        public TaskCompletionSource Reserved { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource Resume { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public ValueTask<WorktreeLeaseState> GetAsync(string path, CancellationToken ct) => _inner.GetAsync(path, ct);

        public async ValueTask<bool> TryCommitAsync(WorktreeLeaseState next, CancellationToken ct)
        {
            if (!await _inner.TryCommitAsync(next, ct)) return false;
            if ((next.RemovalInProgress || next.MutationLeaseId != null) && Reserved.TrySetResult())
                await Resume.Task.WaitAsync(Generous);
            return true;
        }
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task RemovalBlocksEvenTakeoverUntilGitFinishes(bool force)
    {
        await InitAsync(Repo);
        var store = new PausingReservationStore();
        var manager = new GitWorktreeManager(_runner, leases: new(store));
        var other = new WorktreeMutationLeaseManager(store);
        var path = Path.Combine(Root, "removing");
        await manager.AddAsync(Repo, path, "HEAD");
        File.WriteAllText(Path.Combine(path, "dirty"), "edits");
        var removal = manager.RemoveAsync(Repo, path, force);
        try
        {
            await store.Reserved.Task.WaitAsync(Generous);
            Assert.True(Directory.Exists(path));
            Assert.Null(await other.TryAcquireAsync(Request(path, "reader", mode: LeaseMode.Read)));
            Assert.Null(await other.TryAcquireAsync(Request(path, "other") with { TakeOver = true }));
        }
        finally { store.Resume.SetResult(); }
        if (force) await removal;
        else await Assert.ThrowsAsync<WorktreeDirtyException>(() => removal);
        Assert.Equal(!force, Directory.Exists(path));
        Assert.False((await store.GetAsync(path, default)).RemovalInProgress);
        Assert.NotNull(await other.TryAcquireAsync(Request(path, "after")));
    }

    [Fact]
    public void WorktreeManager_ParsesPorcelainRecords()
    {
        var output = "worktree /srv/repo.git\0bare\0\0" +
            "worktree /srv/wt/a\0HEAD 1111111111111111111111111111111111111111\0branch refs/heads/feature\0locked moving disks\0\0" +
            "worktree /srv/wt/b\0HEAD 2222222222222222222222222222222222222222\0detached\0prunable gitdir file points to non-existent location\0\0";
        var list = GitWorktreeManager.ParsePorcelain(output);
        Assert.Equal(3, list.Count);
        Assert.True(list[0].IsMain);
        Assert.True(list[0].IsBare);
        Assert.Equal("refs/heads/feature", list[1].Branch);
        Assert.True(list[1].IsLocked);
        Assert.Equal("moving disks", list[1].LockReason);
        Assert.True(list[2].IsDetached);
        Assert.True(list[2].IsPrunable);
        Assert.Equal("2222222222222222222222222222222222222222", list[2].HeadSha);
    }

    [Fact]
    public async Task WorktreeManager_TaskFoldersCreateAndCleanUpCoordinatedWorktrees()
    {
        var web = Path.Combine(_temp.FullName, "web");
        var api = Path.Combine(_temp.FullName, "api");
        await InitAsync(web);
        await InitAsync(api);
        var manager = new GitWorktreeManager(_runner);
        var folders = new MultiRepoTaskFolders(manager, Root);

        await Assert.ThrowsAsync<ArgumentException>(() =>
            folders.CreateAsync("../escape", [new("web", web, "HEAD")]));
        await Assert.ThrowsAsync<ArgumentException>(() =>
            folders.CreateAsync("task-1", [new("../web", web, "HEAD")]));
        await Assert.ThrowsAsync<ArgumentException>(() =>
            folders.CreateAsync("task-1", [new("web", web, "HEAD"), new("web", api, "HEAD")]));

        var folder = await folders.CreateAsync("task-1",
            [new("web", web, "HEAD", "noe/task-1"), new("api", api, "HEAD", "noe/task-1")]);
        Assert.Equal(Path.Combine(folders.Root, "tasks", "task-1"), folder.Path);
        Assert.Equal(new[] { "api", "web" }, folder.Repositories.Select(r => r.RepoSlug));
        Assert.Equal(folders.GetRepoPath("task-1", "web"), folder.Repositories[1].WorktreePath);
        Assert.Equal("a1", Read(folders.GetRepoPath("task-1", "api"), "a.txt"));

        // A failing repository rolls back the ones created before it.
        await Assert.ThrowsAsync<ArgumentException>(() => folders.CreateAsync("task-2",
            [new("api", api, "HEAD"), new("web", web, "no-such-revision")]));
        Assert.False(Directory.Exists(folders.GetTaskPath("task-2")));
        Assert.Equal(2, (await manager.ListAsync(api)).Count);

        // Combined lease over the whole task folder.
        var leases = new WorktreeMutationLeaseManager();
        await using (var group = await folders.AcquireCombinedLeaseAsync(leases, folder, new ThreadId("t"), 1, "task"))
        {
            Assert.Equal(2, group.Leases.Count);
            Assert.Null(await leases.TryAcquireAsync(Request(folder.Repositories[0].WorktreePath, "other")));
        }
        Assert.NotNull(await leases.TryAcquireAsync(Request(folder.Repositories[0].WorktreePath, "other")));

        // One dirty repository stops a non-forced cleanup before anything is removed.
        File.WriteAllText(Path.Combine(folders.GetRepoPath("task-1", "web"), "a.txt"), "dirty");
        await Assert.ThrowsAsync<WorktreeDirtyException>(() => folders.CleanupAsync("task-1"));
        Assert.True(Directory.Exists(folders.GetRepoPath("task-1", "api")));

        var removed = await folders.CleanupAsync("task-1", force: true);
        Assert.Equal(2, removed.Count);
        Assert.False(Directory.Exists(folder.Path));
        Assert.Single(await manager.ListAsync(web));
        Assert.Single(await manager.ListAsync(api));
        Assert.Empty(await folders.CleanupAsync("task-1"));
    }

    // ---- Clone lock & path reservation ---------------------------------------------------------

    [Fact]
    public async Task WorktreeManager_CloneLockSerializesSameKeyAndAllowsOtherKeys()
    {
        var locks = new CloneLockRegistry();
        var inside = 0;
        var maxInside = 0;
        await Task.WhenAll(Enumerable.Range(0, 16).Select(async _ =>
        {
            await using var held = await locks.AcquireAsync("repo-key");
            var now = Interlocked.Increment(ref inside);
            InterlockedMax(ref maxInside, now);
            await Task.Delay(2);
            Interlocked.Decrement(ref inside);
        }));
        Assert.Equal(1, maxInside);
        Assert.Equal(0, locks.ActiveKeyCount);

        // Different keys are independent: holding one does not block another.
        await using (await locks.AcquireAsync("a"))
        await using (await locks.AcquireAsync("b").WaitAsync(Generous))
            Assert.Equal(2, locks.ActiveKeyCount);

        // The lock file excludes holders that share no registry (as separate processes would).
        var lockFile = Path.Combine(_temp.FullName, "locks", "clone.noe-lock");
        var other = new CloneLockRegistry(TimeSpan.FromMilliseconds(5));
        var first = await locks.AcquireAsync("x", lockFile);
        Assert.True(first.HoldsLockFile);
        var second = other.AcquireAsync("x", lockFile);
        await Task.Delay(100);
        Assert.False(second.IsCompleted);
        first.Dispose();
        (await second.WaitAsync(Generous)).Dispose();

        using var cancelled = new CancellationTokenSource();
        await using (await locks.AcquireAsync("y"))
        {
            var waiting = locks.AcquireAsync("y", cancellationToken: cancelled.Token);
            await cancelled.CancelAsync();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => waiting);
        }
        Assert.Equal(0, locks.ActiveKeyCount);
    }

    [Fact]
    public async Task WorktreeManager_ConcurrentClonesOfOneTargetCloneOnceAndFetchPrunes()
    {
        await InitAsync(Repo);
        await GitAsync(Repo, "branch", "doomed");
        var coordinator = new GitCloneCoordinator(_runner, new CloneLockRegistry());
        var clone = Path.Combine(_temp.FullName, "clones", "repo.git");

        var results = await Task.WhenAll(Enumerable.Range(0, 4).Select(_ =>
            coordinator.EnsureBareCloneAsync(Repo, clone)));
        Assert.Single(results, performed => performed);
        Assert.Equal("true", await GitAsync(clone, "rev-parse", "--is-bare-repository"));
        Assert.True(File.Exists(GitCloneCoordinator.LockFileFor(WorktreePath.Canonicalize(clone))));
        await coordinator.FetchPruneAsync(clone);
        Assert.NotEqual("", await GitAsync(clone, "for-each-ref", "refs/remotes/origin/doomed"));

        File.WriteAllText(Path.Combine(Repo, "a.txt"), "a2");
        await GitAsync(Repo, "commit", "-q", "-am", "second");
        await GitAsync(Repo, "branch", "-D", "doomed");
        await coordinator.FetchPruneAsync(clone);
        Assert.Equal(await GitAsync(Repo, "rev-parse", "HEAD"), await GitAsync(clone, "rev-parse", "refs/remotes/origin/main"));
        Assert.Equal("", await GitAsync(clone, "for-each-ref", "refs/remotes/origin/doomed"));
        await Assert.ThrowsAsync<ArgumentException>(() => coordinator.FetchPruneAsync(clone, "--upload-pack=evil"));
        await Assert.ThrowsAsync<ArgumentException>(() => coordinator.EnsureBareCloneAsync("--upload-pack=evil", clone));
    }

    [Fact]
    public void WorktreeManager_PathReservationRejectsTraversalAndSymlinkEscapes()
    {
        var reserver = new WorktreePathReserver(Root);
        var outside = Directory.CreateDirectory(Path.Combine(_temp.FullName, "outside")).FullName;

        Assert.Throws<UnauthorizedAccessException>(() => reserver.Reserve("../outside/wt"));
        Assert.Throws<UnauthorizedAccessException>(() => reserver.Reserve("tasks/../../outside"));
        Assert.Throws<UnauthorizedAccessException>(() => reserver.Reserve(Path.Combine(outside, "wt")));
        Assert.Throws<UnauthorizedAccessException>(() => reserver.Reserve(".noe-locks/x"));
        Assert.Throws<ArgumentException>(() => reserver.Reserve("."));

        Directory.CreateSymbolicLink(Path.Combine(reserver.Root, "link"), outside);
        Assert.Throws<UnauthorizedAccessException>(() => reserver.Reserve("link/wt"));
        Assert.Throws<UnauthorizedAccessException>(() => reserver.Reserve("link"));

        using var held = reserver.Reserve("tasks/t1/web");
        Assert.Equal(Path.Combine(reserver.Root, "tasks", "t1", "web"), held.Path);
        Assert.True(reserver.IsReserved("tasks/t1/web/"));
        Assert.Throws<WorktreePathConflictException>(() => reserver.Reserve("tasks/t1/web"));
        Assert.False(reserver.TryReserve("tasks/t1", out _));
        Assert.False(reserver.TryReserve("tasks/t1/web/nested", out _));

        // A second reserver over the same root (another process) is excluded by the lock file.
        var other = new WorktreePathReserver(Root);
        Assert.False(other.TryReserve("tasks/t1/web", out _));
        Assert.True(other.TryReserve("tasks/t1/api", out var api));
        api.Dispose();

        held.Dispose();
        Assert.True(other.TryReserve("tasks/t1/web", out var again));
        again.Dispose();
    }

    // ---- Mutation lease ------------------------------------------------------------------------

    [Fact]
    public async Task WorktreeManager_LeaseWriterIsExclusiveAndReadersShare()
    {
        var leases = new WorktreeMutationLeaseManager();
        var path = Path.Combine(_temp.FullName, "wt");

        var writer = await leases.TryAcquireAsync(Request(path, "t1") with { RunId = new RunId("run-1") });
        Assert.NotNull(writer);
        Assert.Equal(new RunId("run-1"), writer.RunId);
        Assert.Equal(WorktreePath.Canonicalize(path), writer.WorktreePath);
        Assert.Null(await leases.TryAcquireAsync(Request(path, "t2")));
        Assert.Null(await leases.TryAcquireAsync(Request(path, "t2", mode: LeaseMode.Read)));
        Assert.True(await leases.ReleaseAsync(writer));
        Assert.False(await leases.ReleaseAsync(writer));

        var reader1 = await leases.TryAcquireAsync(Request(path, "r1", mode: LeaseMode.Read));
        var reader2 = await leases.TryAcquireAsync(Request(path, "r2", mode: LeaseMode.Read));
        Assert.NotNull(reader1);
        Assert.NotNull(reader2);
        Assert.Equal(2, (await leases.GetActiveLeasesAsync(path)).Count);
        Assert.Null(await leases.TryAcquireAsync(Request(path, "w")));
        await Assert.ThrowsAsync<WorktreeLeaseException>(() => leases.RequireValidLeaseAsync(reader1, path));

        // A waiting writer is admitted once the last reader leaves.
        var waiting = leases.AcquireAsync(Request(path, "w"), Generous);
        await leases.ReleaseAsync(reader1);
        await Task.Delay(20);
        Assert.False(waiting.IsCompleted);
        await leases.ReleaseAsync(reader2);
        var admitted = await waiting.WaitAsync(Generous);
        Assert.True(admitted.FenceToken > writer.FenceToken);
        Assert.True(await leases.ValidateLeaseAsync(admitted.LeaseId, admitted.OwnerEpoch, path));

        await Assert.ThrowsAsync<TimeoutException>(() =>
            leases.AcquireAsync(Request(path, "late", mode: LeaseMode.Read), TimeSpan.FromMilliseconds(50)));
    }

    [Fact]
    public async Task WorktreeManager_LeaseRenewAndReleaseAreFencedByOwnerEpoch()
    {
        var time = new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 0, 0, 0, TimeSpan.Zero));
        var leases = new WorktreeMutationLeaseManager(timeProvider: time);
        var path = Path.Combine(_temp.FullName, "wt");
        var lease = (await leases.TryAcquireAsync(Request(path, "t1", epoch: 5, ttl: TimeSpan.FromMinutes(1))))!;
        Assert.Equal(time.GetUtcNow(), lease.AcquiredAt);
        Assert.Equal(time.GetUtcNow().AddMinutes(1), lease.ExpiresAt);

        var renewFailure = await Assert.ThrowsAsync<WorktreeLeaseException>(() => leases.RenewAsync(lease, 4));
        Assert.Equal(WorktreeLeaseFailure.StaleOwnerEpoch, renewFailure.Failure);
        var releaseFailure = await Assert.ThrowsAsync<WorktreeLeaseException>(() =>
            leases.ReleaseAsync(lease.LeaseId, path, 4));
        Assert.Equal(WorktreeLeaseFailure.StaleOwnerEpoch, releaseFailure.Failure);
        Assert.False(await leases.ValidateLeaseAsync(lease.LeaseId, 4, path));
        Assert.False(await leases.ValidateLeaseAsync(lease.LeaseId, 5, Path.Combine(_temp.FullName, "other")));
        Assert.True(await leases.ValidateLeaseAsync(lease.LeaseId, 5, path));

        time.Advance(TimeSpan.FromSeconds(30));
        var renewed = await leases.RenewAsync(lease, 5);
        Assert.Equal(time.GetUtcNow().AddMinutes(1), renewed.ExpiresAt);
        Assert.Equal(lease.FenceToken, renewed.FenceToken);

        // Same thread, older epoch: refused. Newer epoch (ownership moved): the old grant is revoked.
        var stale = await Assert.ThrowsAsync<WorktreeLeaseException>(() => leases.TryAcquireAsync(Request(path, "t1", epoch: 4)));
        Assert.Equal(WorktreeLeaseFailure.StaleOwnerEpoch, stale.Failure);
        var successor = (await leases.TryAcquireAsync(Request(path, "t1", epoch: 6)))!;
        Assert.False(await leases.ValidateLeaseAsync(lease.LeaseId, 5, path));
        var revoked = await Assert.ThrowsAsync<WorktreeLeaseException>(() => leases.RenewAsync(lease, 5));
        Assert.Equal(WorktreeLeaseFailure.StaleOwnerEpoch, revoked.Failure);
        Assert.False(await leases.ReleaseAsync(lease));

        // A takeover revokes every holder.
        var human = (await leases.TryAcquireAsync(Request(path, "human") with { TakeOver = true }))!;
        Assert.False(await leases.ValidateLeaseAsync(successor.LeaseId, 6, path));
        Assert.True(human.FenceToken > successor.FenceToken);
        Assert.True(await leases.ReleaseAsync(human));
    }

    [Fact]
    public async Task WorktreeManager_ExpiredLeasesAreReclaimed()
    {
        var time = new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 0, 0, 0, TimeSpan.Zero));
        var leases = new WorktreeMutationLeaseManager(timeProvider: time);
        var path = Path.Combine(_temp.FullName, "wt");
        var stale = (await leases.TryAcquireAsync(Request(path, "t1", ttl: TimeSpan.FromMinutes(1))))!;

        // A waiter is admitted when the holder's lease runs out.
        var waiting = leases.AcquireAsync(Request(path, "t2", ttl: TimeSpan.FromMinutes(1)));
        for (var i = 0; i < 200 && !waiting.IsCompleted; i++)
        {
            time.Advance(TimeSpan.FromSeconds(1));
            await Task.Delay(1);
        }
        var successor = await waiting.WaitAsync(Generous);
        Assert.Equal(new ThreadId("t2"), successor.ThreadId);
        Assert.False(await leases.ValidateLeaseAsync(stale.LeaseId, stale.OwnerEpoch, path));
        var failure = await Assert.ThrowsAsync<WorktreeLeaseException>(() => leases.RenewAsync(stale, stale.OwnerEpoch));
        Assert.Equal(WorktreeLeaseFailure.NotFound, failure.Failure);

        time.Advance(TimeSpan.FromMinutes(2));
        Assert.Empty(await leases.GetActiveLeasesAsync(path));
        var expired = await Assert.ThrowsAsync<WorktreeLeaseException>(() =>
            leases.RenewAsync(successor, successor.OwnerEpoch));
        Assert.Equal(WorktreeLeaseFailure.Expired, expired.Failure);
        var reclaimed = await leases.ReclaimExpiredAsync(path);
        Assert.Equal(successor.LeaseId, Assert.Single(reclaimed).LeaseId);
        Assert.NotNull(await leases.TryAcquireAsync(Request(path, "t3")));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task StaleEpochRemainsFencedAcrossManagersAfterReleaseOrExpiry(bool expire)
    {
        var time = new FakeTimeProvider();
        var store = new InMemoryMutationLeaseStore();
        var leases = new WorktreeMutationLeaseManager(store, time);
        var current = await leases.AcquireAsync(Request(Repo, "owner", 8));
        if (expire)
        {
            time.Advance(current.Ttl);
            Assert.Single(await leases.ReclaimExpiredAsync(Repo));
        }
        else Assert.True(await leases.ReleaseAsync(current));
        var restarted = new WorktreeMutationLeaseManager(store, time);
        var stale = await Assert.ThrowsAsync<WorktreeLeaseException>(() =>
            restarted.TryAcquireAsync(Request(Repo, "owner", 7) with { TakeOver = true }));
        Assert.Equal(WorktreeLeaseFailure.StaleOwnerEpoch, stale.Failure);
        Assert.NotNull(await restarted.TryAcquireAsync(Request(Repo, "other", 1)));
    }

    [Fact]
    public async Task GroupRejectsAndReleasesGrantsThatExpiredWaitingForTheLastPath()
    {
        var time = new FakeTimeProvider();
        var leases = new WorktreeMutationLeaseManager(timeProvider: time);
        var last = await leases.AcquireAsync(Request(Root, "blocker"));
        var group = leases.AcquireAllAsync([Request(Repo, "group", ttl: TimeSpan.FromSeconds(1)), Request(Root, "group")]);
        Assert.Single(await leases.GetActiveLeasesAsync(Repo));
        time.Advance(TimeSpan.FromSeconds(2));
        await leases.ReleaseAsync(last);
        var failure = await Assert.ThrowsAsync<WorktreeLeaseException>(() => group.WaitAsync(Generous));
        Assert.Equal(WorktreeLeaseFailure.Expired, failure.Failure);
        Assert.Empty(await leases.GetActiveLeasesAsync(Repo));
        Assert.Empty(await leases.GetActiveLeasesAsync(Root));
    }

    [Fact]
    public async Task WorktreeManager_CombinedLeasesAcquireInSortedOrderWithoutDeadlock()
    {
        var leases = new WorktreeMutationLeaseManager(pollInterval: TimeSpan.FromMilliseconds(20));
        var paths = new[] { "c", "a", "d", "b" }.Select(name => Path.Combine(_temp.FullName, name)).ToArray();
        var sorted = paths.Select(WorktreePath.Canonicalize).Order(StringComparer.Ordinal).ToArray();

        await Assert.ThrowsAsync<ArgumentException>(() =>
            leases.AcquireAllAsync([Request(paths[0], "t"), Request(paths[0] + "/", "t")]));

        var random = new Random(1234);
        var orders = Enumerable.Range(0, 24).Select(_ => paths.OrderBy(_ => random.Next()).Take(random.Next(2, 5)).ToArray()).ToArray();
        var holders = new int[paths.Length];
        var violations = 0;
        await Task.WhenAll(orders.Select((order, n) => Task.Run(async () =>
        {
            await using var group = await leases.AcquireAllAsync(order.Select(p => Request(p, $"t{n}")), Generous);
            var acquired = group.Leases.Select(l => l.WorktreePath).ToArray();
            if (!acquired.SequenceEqual(acquired.Order(StringComparer.Ordinal)))
                Interlocked.Increment(ref violations);
            foreach (var lease in group.Leases)
                if (Interlocked.Increment(ref holders[Array.IndexOf(sorted, lease.WorktreePath)]) != 1)
                    Interlocked.Increment(ref violations);
            await Task.Delay(Random.Shared.Next(1, 4));
            foreach (var lease in group.Leases)
                Interlocked.Decrement(ref holders[Array.IndexOf(sorted, lease.WorktreePath)]);
        }))).WaitAsync(TimeSpan.FromSeconds(60));
        Assert.Equal(0, violations);

        // A group that cannot complete releases what it already holds.
        var blocker = (await leases.TryAcquireAsync(Request(sorted[1], "blocker")))!;
        await Assert.ThrowsAsync<TimeoutException>(() =>
            leases.AcquireAllAsync([Request(sorted[0], "g"), Request(sorted[1], "g")], TimeSpan.FromMilliseconds(100)));
        Assert.Empty(await leases.GetActiveLeasesAsync(sorted[0]));
        await leases.ReleaseAsync(blocker);
    }

    // ---- Checkpoints ---------------------------------------------------------------------------

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task WorktreeManager_CheckpointCapturesWorktreeWithoutTouchingIndexOrHead(bool linked)
    {
        await InitAsync(Repo);
        var work = Repo;
        if (linked)
        {
            work = Path.Combine(_temp.FullName, "linked tree");
            await new GitWorktreeManager(_runner).AddAsync(Repo, work, "HEAD");
        }
        var head = await GitAsync(work, "rev-parse", "HEAD");
        File.WriteAllText(Path.Combine(work, "a.txt"), "staged");
        await GitAsync(work, "add", "a.txt");
        File.WriteAllText(Path.Combine(work, "a.txt"), "worktree");
        File.Delete(Path.Combine(work, "b.txt"));
        Directory.CreateDirectory(Path.Combine(work, "dir"));
        File.WriteAllText(Path.Combine(work, "dir", "c.txt"), "c1");
        File.WriteAllText(Path.Combine(work, ".env"), "SECRET=1");
        File.WriteAllText(Path.Combine(work, "build.log"), "ignored");

        var index = await GitAsync(work, "rev-parse", "--path-format=absolute", "--git-path", "index");
        var indexBytes = File.ReadAllBytes(index);
        var status = await GitAsync(work, "--no-optional-locks", "status", "--porcelain");

        var time = new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 10, 0, 0, TimeSpan.Zero));
        var store = new InMemoryCheckpointStore();
        var checkpoints = new GitCheckpointManager(_runner, new WorktreeMutationLeaseManager(timeProvider: time), store, time);
        var thread = new ThreadId("thread/with:odd?chars");
        var first = await checkpoints.CreateAsync(new(work, thread, "turn 1") { RunId = new RunId("run-1") });

        Assert.Equal(indexBytes, File.ReadAllBytes(index));
        Assert.Equal(head, await GitAsync(work, "rev-parse", "HEAD"));
        Assert.Equal(status, await GitAsync(work, "--no-optional-locks", "status", "--porcelain"));

        Assert.StartsWith(GitCheckpointManager.RefRoot, first.RefName);
        Assert.EndsWith("/1", first.RefName);
        Assert.Equal(first.CommitSha, await GitAsync(work, "rev-parse", first.RefName));
        Assert.Equal(head, await GitAsync(work, "rev-parse", first.CommitSha + "^1"));
        Assert.Equal(head, first.HeadSha);
        Assert.Equal("worktree", await GitAsync(work, "show", first.CommitSha + ":a.txt"));
        Assert.Equal("c1", await GitAsync(work, "show", first.CommitSha + ":dir/c.txt"));
        var files = (await GitAsync(work, "ls-tree", "-r", "--name-only", first.CommitSha)).Split('\n');
        Assert.DoesNotContain("b.txt", files);
        Assert.DoesNotContain(".env", files);
        Assert.DoesNotContain("build.log", files);
        Assert.Equal(new CheckpointGap(".env", CheckpointGapKind.Confidential), Assert.Single(first.Gaps));

        time.Advance(TimeSpan.FromMinutes(1));
        File.WriteAllText(Path.Combine(work, "a.txt"), "turn 2");
        var second = await checkpoints.CreateAsync(new(work, thread, "turn 2"));
        Assert.Equal(2, second.Sequence);
        Assert.Equal(first.CommitSha, second.PreviousCheckpointSha);
        Assert.Equal(first.CommitSha, await GitAsync(work, "rev-parse", second.CommitSha + "^2"));

        var list = await checkpoints.ListAsync(work, thread);
        Assert.Equal(new long[] { 1, 2 }, list.Select(c => c.Sequence));
        Assert.Equal(first, list[0] with { Gaps = first.Gaps });
        Assert.Equal(first.Gaps, list[0].Gaps);
        Assert.Equal(new RunId("run-1"), list[0].RunId);
        Assert.Equal("turn 2", list[1].Reason);
        Assert.Equal(time.GetUtcNow(), list[1].CreatedAt);
        Assert.Equal(2, (await store.ListAsync(first.RepositoryKey, thread)).Count);
        Assert.Empty(await checkpoints.ListAsync(work, new ThreadId("another")));
    }

    [Fact]
    public async Task RollbackReservationBlocksTakeoverAndExpiryUntilCheckoutFinishes()
    {
        await InitAsync(Repo);
        var clock = new FakeTimeProvider();
        var store = new PausingReservationStore();
        var leases = new WorktreeMutationLeaseManager(store, clock);
        var other = new WorktreeMutationLeaseManager(store, clock);
        var checkpoints = new GitCheckpointManager(_runner, leases);
        var target = await checkpoints.CreateAsync(new(Repo, new("owner"), "before edits"));
        var holder = await leases.AcquireAsync(Request(Repo, "owner"));
        var file = Path.Combine(Repo, "a.txt");
        File.WriteAllText(file, "later");
        var request = new CheckpointRollbackRequest(Repo, target, holder) { CreateSafetyCheckpoint = false };
        await Assert.ThrowsAsync<WorktreeLeaseException>(() =>
            checkpoints.RollbackAsync(request with { Lease = holder with { FenceToken = holder.FenceToken + 1 } }));
        var rollback = checkpoints.RollbackAsync(request);
        var takeover = Request(Repo, "human") with { TakeOver = true };
        try
        {
            await store.Reserved.Task.WaitAsync(Generous);
            Assert.Equal(holder.LeaseId, (await store.GetAsync(holder.WorktreePath, default)).MutationLeaseId);
            Assert.Null(await other.TryAcquireAsync(takeover));
            Assert.Null(await other.TryAcquireAsync(Request(Repo, "owner", 2)));
            await Assert.ThrowsAsync<WorktreeLeaseException>(() => other.ReleaseAsync(holder));
            clock.Advance(holder.Ttl);
            Assert.Empty(await other.ReclaimExpiredAsync(Repo));
            Assert.Null(await other.TryAcquireAsync(takeover));
            Assert.Equal("later", File.ReadAllText(file));
        }
        finally { store.Resume.SetResult(); }
        Assert.True((await rollback).TreeMatches);
        Assert.Equal("a1", File.ReadAllText(file));
        Assert.NotNull(await other.TryAcquireAsync(takeover));
        File.WriteAllText(file, "new owner");
        await Assert.ThrowsAsync<WorktreeLeaseException>(() => checkpoints.RollbackAsync(request));
        Assert.Equal("new owner", File.ReadAllText(file));
    }

    [Fact]
    public async Task RollbackSkipsPreservedAndOversizedFilesEvenWhenTheyExistInTheCheckpointIndex()
    {
        await InitAsync(Repo);
        var leases = new WorktreeMutationLeaseManager();
        var checkpoints = new GitCheckpointManager(_runner, leases);
        var oversized = Path.Combine(Repo, "large.bin");
        File.WriteAllText(oversized, "small");
        var target = await checkpoints.CreateAsync(new(Repo, new("t1"), "before growth"));
        const long size = 51L * 1024 * 1024;
        using (var file = File.OpenWrite(oversized)) file.SetLength(size);
        File.WriteAllText(Path.Combine(Repo, "a.txt"), "keep me");
        File.WriteAllText(Path.Combine(Repo, "b.txt"), "restore me");
        var lease = await leases.AcquireAsync(Request(Repo, "t1"));
        await checkpoints.RollbackAsync(new(Repo, target, lease) { PreservePaths = ["a.txt"] });
        Assert.Equal(size, new FileInfo(oversized).Length);
        Assert.Equal("keep me", Read(Repo, "a.txt"));
        Assert.Equal("b1", Read(Repo, "b.txt"));
    }

    [Fact]
    public async Task WorktreeManager_RollbackRestoresExactStateAndKeepsSafetyCheckpoint()
    {
        await InitAsync(Repo);
        var leases = new WorktreeMutationLeaseManager();
        var checkpoints = new GitCheckpointManager(_runner, leases);
        var thread = new ThreadId("t1");
        File.WriteAllText(Path.Combine(Repo, "a.txt"), "checkpointed");
        File.WriteAllText(Path.Combine(Repo, "c.txt"), "untracked at checkpoint");
        File.WriteAllText(Path.Combine(Repo, ".env"), "SECRET=1");
        var target = await checkpoints.CreateAsync(new(Repo, thread, "before edits"));
        var head = await GitAsync(Repo, "rev-parse", "HEAD");
        var index = File.ReadAllBytes(Path.Combine(Repo, ".git", "index"));

        // Edits after the checkpoint: modify, delete, add files and directories.
        File.WriteAllText(Path.Combine(Repo, "a.txt"), "later");
        File.Delete(Path.Combine(Repo, "c.txt"));
        File.Delete(Path.Combine(Repo, "b.txt"));
        File.WriteAllText(Path.Combine(Repo, "d.txt"), "added later");
        Directory.CreateDirectory(Path.Combine(Repo, "e", "f"));
        File.WriteAllText(Path.Combine(Repo, "e", "f", "g.txt"), "nested");
        File.WriteAllText(Path.Combine(Repo, "keep.txt"), "preserved");
        File.WriteAllText(Path.Combine(Repo, "build.log"), "ignored");
        File.WriteAllText(Path.Combine(Repo, ".env"), "SECRET=2");

        // No lease, a read lease, or a released lease: refused, nothing changes.
        var reader = (await leases.TryAcquireAsync(Request(Repo, "t1", mode: LeaseMode.Read)))!;
        var wrongMode = await Assert.ThrowsAsync<WorktreeLeaseException>(() =>
            checkpoints.RollbackAsync(new(Repo, target, reader)));
        Assert.Equal(WorktreeLeaseFailure.WrongMode, wrongMode.Failure);
        await leases.ReleaseAsync(reader);
        var released = await Assert.ThrowsAsync<WorktreeLeaseException>(() =>
            checkpoints.RollbackAsync(new(Repo, target, reader)));
        Assert.Equal(WorktreeLeaseFailure.NotFound, released.Failure);
        Assert.Equal("later", Read(Repo, "a.txt"));

        var lease = (await leases.TryAcquireAsync(Request(Repo, "t1")))!;
        var result = await checkpoints.RollbackAsync(new(Repo, target, lease) { PreservePaths = ["keep.txt"] });

        Assert.True(result.TreeMatches);
        Assert.Equal(target.TreeSha, result.ResultTreeSha);
        Assert.Equal("checkpointed", Read(Repo, "a.txt"));
        Assert.Equal("untracked at checkpoint", Read(Repo, "c.txt"));
        Assert.Equal("b1", Read(Repo, "b.txt"));
        Assert.False(File.Exists(Path.Combine(Repo, "d.txt")));
        Assert.False(Directory.Exists(Path.Combine(Repo, "e")));
        Assert.Equal("preserved", Read(Repo, "keep.txt"));
        Assert.Equal("ignored", Read(Repo, "build.log"));
        Assert.Equal("SECRET=2", Read(Repo, ".env"));
        Assert.Equal(head, await GitAsync(Repo, "rev-parse", "HEAD"));
        Assert.Equal(index, File.ReadAllBytes(Path.Combine(Repo, ".git", "index")));
        Assert.Equal(target.Gaps, result.NotRestorable);

        // The safety checkpoint holds the pre-rollback state, so the rollback can be undone.
        var safety = Assert.IsType<GitCheckpoint>(result.SafetyCheckpoint);
        Assert.Equal(2, safety.Sequence);
        Assert.Equal("later", await GitAsync(Repo, "show", safety.CommitSha + ":a.txt"));
        Assert.Equal("nested", await GitAsync(Repo, "show", safety.CommitSha + ":e/f/g.txt"));
        var undo = await checkpoints.RollbackAsync(new(Repo, safety, lease) { CreateSafetyCheckpoint = false });
        Assert.True(undo.TreeMatches);
        Assert.Null(undo.SafetyCheckpoint);
        Assert.Equal("later", Read(Repo, "a.txt"));
        Assert.Equal("added later", Read(Repo, "d.txt"));
        Assert.False(File.Exists(Path.Combine(Repo, "c.txt")));
        Assert.False(File.Exists(Path.Combine(Repo, "b.txt")));
        Assert.Equal(2, (await checkpoints.ListAsync(Repo, thread)).Count);

        // A takeover fences out the old holder.
        await leases.TryAcquireAsync(Request(Repo, "human") with { TakeOver = true });
        await Assert.ThrowsAsync<WorktreeLeaseException>(() => checkpoints.RollbackAsync(new(Repo, target, lease)));
    }

    [Fact]
    public async Task WorktreeManager_CheckpointDeleteIsCompareAndSwap()
    {
        await InitAsync(Repo);
        var leases = new WorktreeMutationLeaseManager();
        var checkpoints = new GitCheckpointManager(_runner, leases);
        var thread = new ThreadId("t1");
        var first = await checkpoints.CreateAsync(new(Repo, thread, "one"));
        File.WriteAllText(Path.Combine(Repo, "a.txt"), "two");
        var second = await checkpoints.CreateAsync(new(Repo, thread, "two"));
        File.WriteAllText(Path.Combine(Repo, "a.txt"), "three");
        var third = await checkpoints.CreateAsync(new(Repo, thread, "three"));

        Assert.False(await checkpoints.DeleteAsync(Repo, first.RefName, second.CommitSha));
        Assert.Equal(first.CommitSha, await GitAsync(Repo, "rev-parse", first.RefName));
        await Assert.ThrowsAsync<ArgumentException>(() => checkpoints.DeleteAsync(Repo, "refs/heads/main", first.CommitSha));
        await Assert.ThrowsAsync<ArgumentException>(() => checkpoints.DeleteAsync(Repo, first.RefName, "HEAD"));

        Assert.True(await checkpoints.DeleteAsync(Repo, first));
        Assert.False(await checkpoints.DeleteAsync(Repo, first));
        Assert.Equal(new long[] { 2, 3 }, (await checkpoints.ListAsync(Repo, thread)).Select(c => c.Sequence));

        // A rollback to a checkpoint whose ref moved or vanished is refused.
        var lease = (await leases.TryAcquireAsync(Request(Repo, "t1")))!;
        await Assert.ThrowsAsync<InvalidOperationException>(() => checkpoints.RollbackAsync(new(Repo, first, lease)));

        var pruned = await checkpoints.PruneAsync(Repo, thread, keepLatest: 1);
        Assert.Equal(second.RefName, Assert.Single(pruned).RefName);
        Assert.Equal(third.RefName, Assert.Single(await checkpoints.ListAsync(Repo, thread)).RefName);

        // Sequences keep growing after deletes; the next checkpoint does not reuse a live number.
        var fourth = await checkpoints.CreateAsync(new(Repo, thread, "four"));
        Assert.Equal(4, fourth.Sequence);
        Assert.Equal(third.CommitSha, fourth.PreviousCheckpointSha);
    }

    private static void InterlockedMax(ref int target, int value)
    {
        int current;
        while ((current = Volatile.Read(ref target)) < value &&
            Interlocked.CompareExchange(ref target, value, current) != current)
        {
        }
    }
}
