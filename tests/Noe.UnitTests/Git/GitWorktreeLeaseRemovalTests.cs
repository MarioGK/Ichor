using Noe.Git.Worktrees;
using Noe.Primitives;

namespace Noe.UnitTests.Git;

public sealed class GitWorktreeLeaseRemovalTests
{
    [Theory]
    [InlineData(LeaseMode.Read)]
    [InlineData(LeaseMode.Write)]
    public async Task ProvisioningHandoffLosesFirstGrantDuringSecondExchangeAndUnwinds(LeaseMode mode)
    {
        var shared = new InMemoryMutationLeaseStore();
        var hooked = new ExchangeHookStore(shared);
        var manager = new WorktreeMutationLeaseManager(hooked);
        var other = new WorktreeMutationLeaseManager(shared);
        var first = WorktreePath.Canonicalize(Path.Combine(Path.GetTempPath(), "task", "a"));
        var second = WorktreePath.Canonicalize(Path.Combine(Path.GetTempPath(), "task", "b"));
        var owner = ThreadId.New();
        await using var writes = await manager.AcquireAllAsync([new(first, owner, 1, "create"), new(second, owner, 1, "create")]);
        var ids = writes.Leases.ToDictionary(l => l.WorktreePath, _ => LeaseId.New());
        WorktreeMutationLease? replacement = null;
        hooked.BeforeCommit = async next =>
        {
            if (next.WorktreePath != second || !next.Leases.Any(l => l.LeaseId == ids[second].Value))
                return;
            Assert.Equal(ids[first].Value, Assert.Single(await other.GetActiveLeasesAsync(first)).LeaseId);
            replacement = await other.AcquireAsync(new WorktreeLeaseRequest(first, ThreadId.New(), 1, "replace") { TakeOver = true });
        };

        await Assert.ThrowsAsync<WorktreeLeaseException>(() => manager.CompleteProvisioningAsync(writes, ids, mode));
        Assert.NotNull(replacement);
        Assert.Equal(replacement, Assert.Single(await other.GetActiveLeasesAsync(first)));
        Assert.Empty(await other.GetActiveLeasesAsync(second));
        Assert.True(await other.ReleaseAsync(replacement));
    }

    private sealed class ExchangeHookStore(IMutationLeaseStore inner) : IMutationLeaseStore
    {
        public Func<WorktreeLeaseState, Task>? BeforeCommit { get; set; }

        public ValueTask<WorktreeLeaseState> GetAsync(string worktreePath, CancellationToken cancellationToken = default) =>
            inner.GetAsync(worktreePath, cancellationToken);

        public async ValueTask<bool> TryCommitAsync(WorktreeLeaseState next, CancellationToken cancellationToken = default)
        {
            if (BeforeCommit is { } hook)
                await hook(next);
            return await inner.TryCommitAsync(next, cancellationToken);
        }
    }

    [Theory]
    [InlineData(LeaseMode.Write)]
    [InlineData(LeaseMode.Read)]
    public async Task ProvisioningHandoffRevokesRollbackGrantAndActivatesPersistedLease(LeaseMode mode)
    {
        var manager = new WorktreeMutationLeaseManager();
        var path = WorktreePath.Canonicalize(Path.Combine(Path.GetTempPath(), "task", "api"));
        await using var writes = await manager.AcquireAllAsync([new(path, ThreadId.New(), 1, "provision")]);
        var rollback = writes.For(path);
        var id = LeaseId.New();
        await using var folder = await manager.CompleteProvisioningAsync(writes,
            new Dictionary<string, LeaseId> { [path] = id }, mode);
        var active = folder.For(path);
        Assert.Equal(id.Value, active.LeaseId);
        Assert.Equal(mode, active.Mode);
        Assert.True(active.FenceToken > rollback.FenceToken);
        await Assert.ThrowsAsync<WorktreeLeaseException>(() => manager.RequireValidLeaseAsync(rollback, path));
        Assert.False(await manager.ReleaseAsync(rollback));
        Assert.Equal(active, Assert.Single(await manager.GetActiveLeasesAsync(path)));
    }

    [Fact]
    public async Task ProvisioningHandoffCannotReclaimSupersededPathAfterTakeoverReleases()
    {
        var manager = new WorktreeMutationLeaseManager();
        var first = WorktreePath.Canonicalize(Path.Combine(Path.GetTempPath(), "task", "a"));
        var second = WorktreePath.Canonicalize(Path.Combine(Path.GetTempPath(), "task", "b"));
        var owner = ThreadId.New();
        await using var writes = await manager.AcquireAllAsync([new(first, owner, 1, "create"), new(second, owner, 1, "create")]);
        var other = await manager.AcquireAsync(new WorktreeLeaseRequest(second, ThreadId.New(), 1, "replace") { TakeOver = true });
        Assert.True(await manager.ReleaseAsync(other));

        var ids = writes.Leases.ToDictionary(l => l.WorktreePath, _ => LeaseId.New());
        await Assert.ThrowsAsync<WorktreeLeaseException>(() => manager.CompleteProvisioningAsync(writes, ids, LeaseMode.Write));
        Assert.Empty(await manager.GetActiveLeasesAsync(first));
        Assert.Empty(await manager.GetActiveLeasesAsync(second));
    }
}
