using Microsoft.Extensions.Time.Testing;
using Noe.Git.Worktrees;
using Noe.Primitives;

namespace Noe.UnitTests.Git;

public sealed class GitWorktreeLeaseRemovalTests
{
    [Theory]
    [InlineData(LeaseMode.Read)]
    [InlineData(LeaseMode.Write)]
    public async Task ProvisioningPinsFirstGrantWhileValidatingLastGrant(LeaseMode mode)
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
        var attempted = false;
        hooked.AfterRead = async state =>
        {
            if (attempted || state.WorktreePath != second || !state.Leases.Any(l => l.LeaseId == ids[second].Value))
                return;
            attempted = true;
            Assert.Null(await other.TryAcquireAsync(new WorktreeLeaseRequest(first, ThreadId.New(), 1, "late takeover")
                { TakeOver = true }));
        };

        await using var exchanged = await manager.CompleteProvisioningAsync(writes, ids, mode);
        Assert.True(attempted);
        foreach (var grant in exchanged.Leases)
        {
            Assert.Equal(grant, await other.RequireValidLeaseAsync(grant, grant.WorktreePath, mode));
            Assert.Null((await shared.GetAsync(grant.WorktreePath)).MutationLeaseId);
        }
    }

    [Theory]
    [InlineData(LeaseMode.Read, false)]
    [InlineData(LeaseMode.Write, false)]
    [InlineData(LeaseMode.Write, true)]
    public async Task ProvisioningHandoffLosesFirstGrantDuringSecondExchangeAndUnwinds(LeaseMode mode, bool reuseId)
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
            if (reuseId)
            {
                var state = await shared.GetAsync(first);
                replacement = state.Leases.Single() with { FenceToken = state.LastFenceToken + 1 };
                Assert.True(await shared.TryCommitAsync(state with
                {
                    Version = state.Version + 1, LastFenceToken = replacement.FenceToken, Leases = [replacement]
                }));
            }
            else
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
        public Func<WorktreeLeaseState, Task>? AfterRead { get; set; }
        public Func<WorktreeLeaseState, Task>? BeforeCommit { get; set; }

        public async ValueTask<WorktreeLeaseState> GetAsync(string worktreePath, CancellationToken cancellationToken = default)
        {
            var state = await inner.GetAsync(worktreePath, cancellationToken);
            if (AfterRead is { } hook)
                await hook(state);
            return state;
        }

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

    [Theory]
    [InlineData(1)]
    [InlineData(16)]
    public async Task ProvisioningPinRetriesWhileReadersJoinTheSharedPath(int joins)
    {
        var shared = new InMemoryMutationLeaseStore();
        var hooked = new ExchangeHookStore(shared);
        var manager = new WorktreeMutationLeaseManager(hooked);
        var other = new WorktreeMutationLeaseManager(shared);
        var path = WorktreePath.Canonicalize(Path.Combine(Path.GetTempPath(), "task", "pin"));
        await using var writes = await manager.AcquireAllAsync([new(path, ThreadId.New(), 1, "create")]);
        var ids = new Dictionary<string, LeaseId> { [path] = LeaseId.New() };
        var readers = new List<WorktreeMutationLease>();
        hooked.AfterRead = async state =>
        {
            // Another reader joins between each pin read and its compare-and-swap.
            if (readers.Count < joins && state.MutationLeaseId is null && state.Leases.Any(l => l.LeaseId == ids[path].Value))
                readers.Add((await other.TryAcquireAsync(new WorktreeLeaseRequest(path, ThreadId.New(), 1, "observe")
                    { Mode = LeaseMode.Read }))!);
        };
        IReadOnlyList<WorktreeMutationLease>? confirmed = null;
        var handoff = manager.CompleteProvisioningAsync(writes, ids, LeaseMode.Read, (grants, validate) =>
        {
            validate();
            confirmed = grants;
            return Task.CompletedTask;
        }, CancellationToken.None);

        if (joins < 16)
        {
            await using var folder = await handoff;
            var grant = folder.For(path);
            Assert.Equal(grant, Assert.Single(confirmed!));
            Assert.Equal(grant, await other.RequireValidLeaseAsync(grant, path, LeaseMode.Read));
        }
        else
        {
            // A path that never settles is still a conflict, and the handoff unwinds.
            Assert.Equal(WorktreeLeaseFailure.Conflict, (await Assert.ThrowsAsync<WorktreeLeaseException>(() => handoff)).Failure);
            Assert.Null(confirmed);
        }
        Assert.Equal(joins, readers.Count);
        Assert.All(readers, reader => Assert.NotNull(reader));
        Assert.Null((await shared.GetAsync(path)).MutationLeaseId);
        Assert.Equal(readers.Select(r => r.LeaseId).Order(), (await other.GetActiveLeasesAsync(path)).Select(l => l.LeaseId).Order());
    }

    [Fact]
    public async Task RemovalUpgradeLeavesEveryReaderInPlaceWhileAnotherReaderHoldsAnyPath()
    {
        var store = new InMemoryMutationLeaseStore();
        var manager = new WorktreeMutationLeaseManager(store);
        var first = WorktreePath.Canonicalize(Path.Combine(Path.GetTempPath(), "task", "a"));
        var second = WorktreePath.Canonicalize(Path.Combine(Path.GetTempPath(), "task", "b"));
        var owner = ThreadId.New();
        await using var writes = await manager.AcquireAllAsync([new(first, owner, 1, "create"), new(second, owner, 1, "create")]);
        await using var readers = await manager.CompleteProvisioningAsync(writes,
            writes.Leases.ToDictionary(l => l.WorktreePath, _ => LeaseId.New()), LeaseMode.Read);
        var observer = await manager.AcquireAsync(new WorktreeLeaseRequest(second, ThreadId.New(), 1, "observe") { Mode = LeaseMode.Read });

        var refused = await Assert.ThrowsAsync<WorktreeLeaseException>(() => manager.UpgradeForRemovalAsync(readers, CancellationToken.None));
        Assert.Equal(WorktreeLeaseFailure.Conflict, refused.Failure);
        foreach (var reader in readers.Leases)
        {
            Assert.Equal(reader, await manager.RequireValidLeaseAsync(reader, reader.WorktreePath, LeaseMode.Read));
            Assert.Null(await manager.CheckOwnershipAsync(reader));
            Assert.Null((await store.GetAsync(reader.WorktreePath)).MutationLeaseId);
        }

        Assert.True(await manager.ReleaseAsync(observer));
        await using var cleanup = await manager.UpgradeForRemovalAsync(readers, CancellationToken.None);
        foreach (var reader in readers.Leases)
        {
            var writer = cleanup.For(reader.WorktreePath);
            Assert.Equal(LeaseMode.Write, writer.Mode);
            Assert.True(writer.FenceToken > reader.FenceToken);
            Assert.Equal(writer, Assert.Single(await manager.GetActiveLeasesAsync(reader.WorktreePath)));
            Assert.Equal(WorktreeLeaseFailure.NotFound, await manager.CheckOwnershipAsync(reader));
        }
    }

    [Theory]
    [InlineData(LeaseMode.Write, false)]
    [InlineData(LeaseMode.Write, true)]
    [InlineData(LeaseMode.Read, false)]
    [InlineData(LeaseMode.Read, true)]
    public async Task RestoreRenewsLapsedGrantUntilALaterGrantSupersedesIt(LeaseMode mode, bool reclaimed)
    {
        var time = new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 18, 0, 0, TimeSpan.Zero));
        var manager = new WorktreeMutationLeaseManager(timeProvider: time);
        var path = WorktreePath.Canonicalize(Path.Combine(Path.GetTempPath(), "task", "restore"));
        var grant = await manager.AcquireAsync(new WorktreeLeaseRequest(path, ThreadId.New(), 1, "folder") { Mode = mode });
        time.Advance(TimeSpan.FromMinutes(6));
        Assert.Equal(WorktreeLeaseFailure.Expired, (await Assert.ThrowsAsync<WorktreeLeaseException>(
            () => manager.RequireValidLeaseAsync(grant, path, mode))).Failure);
        if (reclaimed)
            Assert.Equal(grant, Assert.Single(await manager.ReclaimExpiredAsync(path)));

        // Nothing was granted on the path since, so the TTL lapse alone did not lose it.
        Assert.Null(await manager.CheckOwnershipAsync(grant));
        await using (var restored = await manager.RestoreAsync([grant]))
        {
            var held = restored.For(path);
            Assert.Equal((grant.LeaseId, grant.FenceToken, grant.Mode), (held.LeaseId, held.FenceToken, held.Mode));
            Assert.Equal(held, await manager.RequireValidLeaseAsync(grant, path, mode));
        }

        // A takeover supersedes it, and still does after the takeover holder leaves.
        var grantAgain = await manager.AcquireAsync(new WorktreeLeaseRequest(path, grant.ThreadId, 1, "folder") { Mode = mode });
        var takeover = await manager.AcquireAsync(new WorktreeLeaseRequest(path, ThreadId.New(), 1, "replace") { TakeOver = true });
        Assert.Equal(WorktreeLeaseFailure.NotFound, await manager.CheckOwnershipAsync(grantAgain));
        Assert.True(await manager.ReleaseAsync(takeover));
        Assert.Equal(WorktreeLeaseFailure.NotFound, await manager.CheckOwnershipAsync(grantAgain));
        Assert.Equal(WorktreeLeaseFailure.NotFound, (await Assert.ThrowsAsync<WorktreeLeaseException>(
            () => manager.RestoreAsync([grantAgain]))).Failure);
        Assert.Empty(await manager.GetActiveLeasesAsync(path));

        // So does a newer owner epoch of the same thread.
        var older = await manager.AcquireAsync(new WorktreeLeaseRequest(path, grant.ThreadId, 1, "folder") { Mode = mode });
        Assert.True(await manager.ReleaseAsync(await manager.AcquireAsync(new WorktreeLeaseRequest(path, grant.ThreadId, 2, "newer"))));
        Assert.Equal(WorktreeLeaseFailure.StaleOwnerEpoch, await manager.CheckOwnershipAsync(older));
    }
}
