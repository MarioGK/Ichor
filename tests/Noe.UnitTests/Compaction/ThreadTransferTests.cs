using System.Collections.Concurrent;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Sandboxes;
using Noe.Authority;
using Noe.Authority.ModeA;
using Noe.Compaction.Handoff;
using Noe.Compaction.Transfer;
using Noe.Contracts.Mesh;
using Noe.Contracts.Policy;
using Noe.Contracts.Providers;
using Noe.Contracts.Sandboxes;
using Noe.Data.Journals;
using Noe.Data.Writers;
using Noe.Execution.Admission;
using Noe.Git.Runner;
using Noe.Git.Worktrees;
using Noe.Ledger;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using NSubstitute;

namespace Noe.UnitTests.Compaction;

public sealed class ThreadTransferTests : IDisposable
{
    private readonly DirectoryInfo _temp = Directory.CreateTempSubdirectory("noe-k06-");
    private readonly InMemoryTransferAgent _agent = new();
    private readonly TransferRequest _request = new(TransferId.New(), CommandId.New(), ThreadId.New(),
        new("source"), new(9), new("destination"), TransferTrigger.UserRequest, false, DateTimeOffset.UtcNow);
    private static readonly PeerId Anchor = new("anchor");
    private ThreadOwnership InitialOwner => new(_request.ThreadId, _request.FromPeer, _request.FromEpoch);
    private TransferId Id => _request.TransferId;
    private string PathFor(string name) => Path.Combine(_temp.FullName, name);
    public void Dispose() => _temp.Delete(true);

    private async Task<ServiceProvider> OpenAsync(Action<IServiceCollection>? configure = null,
        bool workspace = false, bool coCommit = true, bool bootstrap = true)
    {
        var services = new ServiceCollection().AddNoeSqliteWriters(PathFor("anchor"))
            .AddNoeAuthorityModeA(new(Anchor, NodeRole.Anchor, Anchor, _ => NodeRole.Worker,
                coCommit ? SqliteTransferStore.CoCommitAsync : null))
            .AddNoeLedger();
        configure?.Invoke(services);
        if (!workspace)
        {
            if (!services.Any(s => s.ServiceType == typeof(ITransferSourceAgent)))
                services.AddSingleton<ITransferSourceAgent>(_agent);
            if (!services.Any(s => s.ServiceType == typeof(ITransferDestinationAgent)))
                services.AddSingleton<ITransferDestinationAgent>(_agent);
        }
        var provider = services.AddNoeThreadTransfer(PathFor("spool")).BuildServiceProvider();
        foreach (var service in provider.GetServices<IHostedService>()) await service.StartAsync(default);
        if (bootstrap)
            await provider.GetRequiredService<ITransferStore>().BootstrapOwnershipAsync(InitialOwner, AuthorityTerm.New(), _request.RequestedAt);
        return provider;
    }

    private static ThreadTransferOrchestrator Service(IServiceProvider provider) =>
        Assert.IsType<ThreadTransferOrchestrator>(provider.GetRequiredService<IThreadTransferService>());

    private static ThreadTransferRecord Ok(NoeResult<ThreadTransferRecord> result)
    {
        Assert.True(result.IsSuccess, result.Error?.Message);
        return result.Value;
    }

    private static async Task<EffectRecord> DispatchTransferAsync(SqliteExecutionLedger ledger, ThreadTransferRecord row,
        AuthorityTerm term)
    {
        var payload = JsonSerializer.Serialize(new { row.TransferId, row.PackageDigest }, NoeJsonConventions.Options);
        var effect = await ledger.PlanAsync(new(new($"xfer:{row.TransferId}"), ThreadTransferReconciler.Kind,
            default, payload, row.TransferId.Value));
        return await ledger.MarkDispatchedAsync(effect.EffectId, term);
    }

    private async Task<ThreadTransferRecord> ReachAsync(ThreadTransferOrchestrator service, TransferState boundary)
    {
        var row = Ok(await service.RequestAsync(_request));
        foreach (var state in TransferStateMachine.ForwardStates)
        {
            Assert.Equal(state, row.State);
            Assert.Equal(row, await service.GetAsync(Id));
            if (row.State == boundary) return row;
            var digest = row.PackageDigest;
            row = Ok(await service.AdvanceAsync(Id));
            if (digest != null) Assert.Equal(digest, row.PackageDigest);
        }
        throw new InvalidOperationException();
    }

    [Fact]
    public async Task MissingOwnershipFailsClosedAndBootstrapRequiresAnEmptyHistory()
    {
        await using var provider = await OpenAsync(bootstrap: false);
        var store = provider.GetRequiredService<ITransferStore>();
        var service = Service(provider);
        Assert.Equal(NoeErrorCode.StaleEpoch, (await service.RequestAsync(_request)).Error!.Code);
        Assert.Null(await service.GetAsync(Id));
        Assert.True(await store.BootstrapOwnershipAsync(InitialOwner, AuthorityTerm.New(), _request.RequestedAt));
        Assert.False(await store.BootstrapOwnershipAsync(InitialOwner with { OwnerEpoch = _request.FromEpoch.Next() },
            AuthorityTerm.New(), _request.RequestedAt));
        Ok(await service.RequestAsync(_request));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task HistoricalRepairReplaysEarlierLocalTransferWithoutExplicitCoCommit(bool resetCursor)
    {
        var second = _request with { TransferId = TransferId.New(), CommandId = CommandId.New(),
            FromPeer = _request.ToPeer, FromEpoch = _request.FromEpoch.Next(), ToPeer = new("third") };
        ThreadTransferRecord first;
        ThreadTransferRecord latest;
        await using (var provider = await OpenAsync(coCommit: false))
        {
            var service = Service(provider);
            first = await ReachAsync(service, TransferState.SourceRetired);
            Ok(await service.RequestAsync(second));
            latest = Ok(await service.RunAsync(second.TransferId));
            // Repair of the applied prefix and catch-up with a lost cursor both
            // encounter transfer one after ownership has already moved twice.
            await provider.GetRequiredService<ISqliteWriteExecutor>().ExecuteAsync((unit, _) =>
            {
                using var reset = unit.Connection.CreateCommand();
                reset.Transaction = unit.Transaction;
                reset.CommandText = resetCursor
                    ? "DELETE FROM authority_local_state WHERE key='applied_projection_index'"
                    : "DELETE FROM authority_local_state WHERE key='projection_repair_version'";
                return ValueTask.FromResult(reset.ExecuteNonQuery());
            });
        }

        await using var repaired = await OpenAsync(coCommit: false);
        Assert.Equal(first, await Service(repaired).GetAsync(Id));
        Assert.Equal(latest, await Service(repaired).GetAsync(second.TransferId));
        var owner = await repaired.GetRequiredService<ISqliteWriteExecutor>().ExecuteAsync((unit, _) =>
            ValueTask.FromResult(new SqliteThreadOwnershipProvider().GetOwnership(unit, latest.ThreadId)));
        Assert.Equal((latest.ToPeer, latest.DestinationEpoch, false), owner);
    }

    [Fact]
    public async Task TransferProjectionComposesExistingHooksForSingleAndEnumerableConsumers()
    {
        var first = Substitute.For<IAuthorityEntryProjectionHook>();
        var second = Substitute.For<IAuthorityEntryProjectionHook>();
        int factories = 0;
        var services = new ServiceCollection()
            .AddSingleton<ISqliteWriteExecutor>(_ => throw new InvalidOperationException("Writer opened before startup."))
            .AddSingleton(first)
            .AddSingleton<IAuthorityEntryProjectionHook>(_ => { factories++; return second; })
            .AddNoeThreadTransfer().AddNoeThreadTransfer();
        await using var provider = services.BuildServiceProvider();
        Assert.Equal(0, factories);
        var hook = provider.GetRequiredService<IAuthorityEntryProjectionHook>();
        Assert.Same(hook, Assert.Single(provider.GetServices<IAuthorityEntryProjectionHook>()));
        Assert.Equal(1, factories);

        await using var anchor = await OpenAsync();
        var committed = await ReachAsync(Service(anchor), TransferState.OwnershipCommitted);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        await using var entries = anchor.GetRequiredService<AnchorAuthorityLog>().FollowAsync(0, timeout.Token).GetAsyncEnumerator();
        Assert.True(await entries.MoveNextAsync());
        var entry = entries.Current;
        await using var follower = new ServiceCollection().AddNoeSqliteWriters(PathFor("follower")).BuildServiceProvider();
        var writer = follower.GetRequiredService<ISqliteWriteExecutor>();
        var store = new SqliteTransferStore(writer);
        Assert.True(await store.BootstrapOwnershipAsync(InitialOwner, entry.Term, _request.RequestedAt));
        await writer.ExecuteAsync(async (unit, token) =>
        {
            await hook.ApplyAsync(unit, entry, token);
            Received.InOrder(() =>
            {
                first.ApplyAsync(unit, entry, token);
                second.ApplyAsync(unit, entry, token);
            });
            return true;
        });
        Assert.Equal(committed, (await store.ReadAsync(Id, default))!.Record);
    }

    [Fact]
    public void TransferProjectionPreservesScopedHooksAndExplicitTransferRegistration()
    {
        var transfer = new SqliteTransferAuthorityProjectionHook();
        var services = new ServiceCollection().AddSingleton<IAuthorityEntryProjectionHook>(transfer)
            .AddNoeThreadTransfer().AddNoeThreadTransfer();
        using (var direct = services.BuildServiceProvider())
            Assert.Same(transfer, Assert.Single(direct.GetServices<IAuthorityEntryProjectionHook>()));

        int created = 0;
        services.AddScoped(_ => { created++; return Substitute.For<IAuthorityEntryProjectionHook>(); });
        using var provider = services.AddNoeThreadTransfer().AddNoeThreadTransfer().BuildServiceProvider(validateScopes: true);
        for (int i = 1; i <= 2; i++)
        {
            using var scope = provider.CreateScope();
            var hook = scope.ServiceProvider.GetRequiredService<IAuthorityEntryProjectionHook>();
            Assert.Same(hook, Assert.Single(scope.ServiceProvider.GetServices<IAuthorityEntryProjectionHook>()));
            Assert.Equal(i, created);
        }
    }

    [Fact]
    public async Task FollowerReplaysOwnershipWithoutLocalPreparationOrRegression()
    {
        await using var provider = await OpenAsync();
        var service = Service(provider);
        var first = await ReachAsync(service, TransferState.SourceRetired);
        var second = _request with { TransferId = TransferId.New(), CommandId = CommandId.New(),
            FromPeer = first.ToPeer, FromEpoch = first.DestinationEpoch, ToPeer = new("third") };
        Ok(await service.RequestAsync(second));
        Ok(await service.RunAsync(second.TransferId));

        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        await using var stream = provider.GetRequiredService<AnchorAuthorityLog>().FollowAsync(0, timeout.Token).GetAsyncEnumerator();
        Assert.True(await stream.MoveNextAsync());
        var one = stream.Current;
        Assert.True(await stream.MoveNextAsync());
        var two = stream.Current;

        await using var follower = new ServiceCollection().AddNoeSqliteWriters(PathFor("follower"))
            .AddNoeThreadTransfer().BuildServiceProvider();
        var writer = follower.GetRequiredService<ISqliteWriteExecutor>();
        var store = follower.GetRequiredService<ITransferStore>();
        var hook = follower.GetRequiredService<IAuthorityEntryProjectionHook>();
        Assert.True(await store.BootstrapOwnershipAsync(InitialOwner, AuthorityTerm.New(), _request.RequestedAt));
        foreach (var entry in new[] { one, one, two, one, two })
            await writer.ExecuteAsync(async (unit, token) =>
            {
                await hook.ApplyAsync(unit, entry, token);
                Assert.True(new SqliteThreadOwnershipProvider().GetOwnership(unit, _request.ThreadId).IsFrozenForTransfer);
                return true;
            });
        Assert.Equal(TransferState.SourceRetired, (await store.ReadAsync(Id, default))!.Record.State);
        var pending = (await store.ReadAsync(second.TransferId, default))!;
        Assert.Equal(TransferState.OwnershipCommitted, pending.Record.State);
        Assert.Equal(second.CommandId, pending.Request.CommandId);
        Assert.Equal(0, pending.Version);
        await using var db = await follower.GetRequiredService<SqliteReadConnectionPool>().OpenAsync();
        using var query = db.CreateCommand();
        query.CommandText = """
            SELECT owner_epoch,owner_peer_id,authority_log_index,(SELECT COUNT(*) FROM thread_owners)
            FROM thread_owners WHERE superseded_at_ms IS NULL
            """;
        using var reader = query.ExecuteReader();
        Assert.True(reader.Read());
        Assert.Equal(second.FromEpoch.Next().Value, reader.GetInt64(0));
        Assert.Equal(second.ToPeer.Value, reader.GetString(1));
        Assert.Equal(two.Index, reader.GetInt64(2));
        Assert.Equal(3, reader.GetInt64(3));
        Assert.False(reader.Read());
    }

    private async Task<ServiceProvider> OpenFollowerAsync(PeerId peer)
    {
        var follower = new ServiceCollection().AddNoeSqliteWriters(PathFor("promoted"))
            .AddNoeAuthorityModeA(new(peer, NodeRole.Worker, Anchor, _ => NodeRole.Anchor, SqliteTransferStore.CoCommitAsync))
            .AddNoeLedger().AddSingleton<ITransferSourceAgent>(_agent).AddSingleton<ITransferDestinationAgent>(_agent)
            .AddNoeThreadTransfer().BuildServiceProvider();
        try
        {
            foreach (var hosted in follower.GetServices<IHostedService>()) await hosted.StartAsync(default);
            var store = follower.GetRequiredService<ITransferStore>();
            Assert.True(await store.BootstrapOwnershipAsync(InitialOwner, AuthorityTerm.New(), _request.RequestedAt));
            return follower;
        }
        catch
        {
            await follower.DisposeAsync();
            throw;
        }
    }

    [Fact]
    public async Task FailedFollowerInitializationReleasesTheWriterForRetry()
    {
        await Assert.ThrowsAsync<InvalidOperationException>(() => OpenFollowerAsync(default));
        await using var follower = await OpenFollowerAsync(_request.ToPeer);
        Assert.False(follower.GetRequiredService<AnchorAuthorityLog>().IsAuthority);
    }

    private async Task<(CommittedCommand Entry, ThreadTransferRecord Record)> CommitOnSuccessorAsync(AnchorAuthorityLog anchor,
        bool returnAuthority = false)
    {
        var peer = _request.ToPeer;
        var promotion = (await anchor.TransferAsync(new(anchor.CurrentTerm, Anchor, peer), true, true, 0)).Value;
        await using var successor = await OpenFollowerAsync(peer);
        var log = successor.GetRequiredService<AnchorAuthorityLog>();
        Assert.True((await log.ApplyReplicatedEntriesAsync([promotion])).IsSuccess);
        var committed = await ReachAsync(Service(successor), TransferState.OwnershipCommitted);

        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        await using var entries = log.FollowAsync(promotion.Index, timeout.Token).GetAsyncEnumerator();
        Assert.True(await entries.MoveNextAsync());
        if (returnAuthority)
        {
            var handback = (await log.TransferAsync(new(log.CurrentTerm, peer, Anchor), true, true, entries.Current.Index)).Value;
            Assert.True((await anchor.ApplyReplicatedEntriesAsync([entries.Current, handback])).IsSuccess);
            Assert.True(anchor.IsAuthority);
        }
        return (entries.Current, committed);
    }

    [Fact]
    public async Task DirectReservationNeedsProofOfTheLocalHolderEvenAtTheCurrentTerm()
    {
        await using var follower = await OpenFollowerAsync(_request.ToPeer);
        var term = follower.GetRequiredService<IAuthorityLog>().CurrentTerm;
        var store = follower.GetRequiredService<ITransferStore>();
        Assert.Equal(NoeErrorCode.StaleTerm, (await store.ReserveAsync(_request, term, default)).Error!.Code);
        var unguarded = new SqliteTransferStore(follower.GetRequiredService<ISqliteWriteExecutor>());
        Assert.Equal(NoeErrorCode.AuthorityUnavailable, (await unguarded.ReserveAsync(_request, term, default)).Error!.Code);
        Assert.Null(await store.ReadAsync(Id, default));
    }

    [Fact]
    public async Task ReservationChecksQuorumOutsideWriterThenRechecksLocalTicket()
    {
        var guard = Substitute.For<IAuthorityDispatchGuard, IAsyncAuthorityDispatchGuard>();
        var majority = (IAsyncAuthorityDispatchGuard)guard;
        var term = AuthorityTerm.New();
        await using var provider = await OpenAsync(s => s.AddSingleton(guard));
        var service = Service(provider);
        var store = provider.GetRequiredService<ITransferStore>();
        var quorum = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        majority.EnsureCanDispatchAsync(term, Arg.Any<CancellationToken>()).Returns(_ => new ValueTask<bool>(quorum.Task));
        guard.CanDispatch(Arg.Any<IWriteUnit>(), term).Returns(true);
        var reservation = service.RequestAsync(_request);
        try
        {
            Assert.False(reservation.IsCompleted);
            Assert.Null(await store.ReadAsync(Id, default).AsTask().WaitAsync(TimeSpan.FromSeconds(5)));
        }
        finally { quorum.SetResult(false); }
        Assert.Equal(NoeErrorCode.StaleTerm, (await reservation).Error!.Code);
        guard.DidNotReceive().CanDispatch(Arg.Any<IWriteUnit>(), term);
        majority.EnsureCanDispatchAsync(term, Arg.Any<CancellationToken>()).Returns(true);
        guard.CanDispatch(Arg.Any<IWriteUnit>(), term).Returns(false);
        Assert.Equal(NoeErrorCode.StaleTerm, (await store.ReserveAsync(_request, term, default)).Error!.Code);
        guard.Received(1).CanDispatch(Arg.Any<IWriteUnit>(), term);
        Assert.Null(await service.GetAsync(Id));
    }

    [Fact]
    public async Task ReservationBehindDemotionChecksTheWriterEvenWithStaleCachedAuthority()
    {
        // Keep the caller's cache stale until after the reservation. Only the
        // transaction can see the change of holder queued immediately ahead of it.
        var cached = Substitute.For<IAuthorityLog>();
        cached.CurrentTerm.Returns(AuthorityTerm.New());
        cached.IsAuthority.Returns(true);
        await using var former = await OpenAsync(s => s.AddSingleton(cached));
        var anchor = former.GetRequiredService<AnchorAuthorityLog>();
        var service = Service(former);
        var stale = _request with { TransferId = TransferId.New(), CommandId = CommandId.New() };
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var barrier = former.GetRequiredService<MainSqliteWriterActor>().RunWithBarrierAsync(
            (_, token) => new(release.Task.WaitAsync(TimeSpan.FromSeconds(10), token)));
        var successor = CommitOnSuccessorAsync(anchor);
        var reservation = service.RequestAsync(stale);
        release.SetResult();
        await barrier;
        var (entry, committed) = await successor;
        Assert.Equal(NoeErrorCode.StaleTerm, (await reservation).Error!.Code);
        Assert.Null(await service.GetAsync(stale.TransferId));
        Assert.True((await anchor.ApplyReplicatedEntriesAsync([entry])).IsSuccess);
        Assert.Equal(committed, await service.GetAsync(Id));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task TermChangeDuringAuthorityCheckCannotStampTheSuccessorsTerm(bool memory)
    {
        var log = Substitute.For<IAuthorityLog>();
        var term = AuthorityTerm.New();
        log.CurrentTerm.Returns(_ => term);
        log.IsAuthority.Returns(_ => { term = term.Next(); return true; });
        await using var provider = await OpenAsync(s =>
        {
            s.AddSingleton(log);
            if (memory) s.AddSingleton<ITransferStore, InMemoryTransferStore>();
        });
        var service = Service(provider);
        Assert.Equal(NoeErrorCode.StaleTerm, (await service.RequestAsync(_request)).Error!.Code);
        Assert.Null(await service.GetAsync(Id));
    }

    [Fact]
    public async Task FormerAuthorityReplaysCommitOverPrivateRequestedTransfer()
    {
        await using var former = await OpenAsync();
        var service = Service(former);
        var stale = Ok(await service.RequestAsync(_request with
            { TransferId = TransferId.New(), CommandId = CommandId.New(), ToPeer = new("other") }));
        Assert.Equal(TransferState.Requested, stale.State);

        var anchor = former.GetRequiredService<AnchorAuthorityLog>();
        var (entry, committed) = await CommitOnSuccessorAsync(anchor);
        Assert.True(entry.Term > stale.AuthorityTerm);
        Assert.True((await anchor.ApplyReplicatedEntriesAsync([entry])).IsSuccess);
        var superseded = (await service.GetAsync(stale.TransferId))!;
        Assert.Equal(TransferState.RolledBack, superseded.State);
        Assert.Contains(Id.Value, superseded.Reason);
        Assert.Equal(NoeErrorCode.AuthorityUnavailable, Assert.Single(await service.RecoverAsync()).Error!.Code);
        Assert.Equal(committed, await service.GetAsync(Id));
        var owner = await former.GetRequiredService<ISqliteWriteExecutor>().ExecuteAsync((unit, _) =>
            ValueTask.FromResult(new SqliteThreadOwnershipProvider().GetOwnership(unit, committed.ThreadId)));
        Assert.Equal((committed.ToPeer, committed.DestinationEpoch, true), owner);
    }

    [Fact]
    public async Task FormerAuthorityCannotSupersedeAnUnresolvedSubmission()
    {
        var request = _request with { TransferId = TransferId.New(), CommandId = CommandId.New() };
        var proxy = Substitute.For<IAuthorityLog>();
        proxy.CurrentTerm.Returns(AuthorityTerm.New());
        proxy.IsAuthority.Returns(true);
        proxy.SubmitAsync(Arg.Any<AuthoritativeCommand>(), Arg.Any<CancellationToken>())
            .Returns(new CommandResult(request.CommandId, CommandStatus.PendingAuthority));
        var agent = new InMemoryTransferAgent();
        await using var former = await OpenAsync(s => s.AddSingleton(proxy)
            .AddSingleton<ITransferSourceAgent>(agent).AddSingleton<ITransferDestinationAgent>(agent));
        var service = Service(former);
        Ok(await service.RequestAsync(request));
        Assert.Equal(NoeErrorCode.AuthorityUnavailable, (await service.RunAsync(request.TransferId)).Error!.Code);

        var anchor = former.GetRequiredService<AnchorAuthorityLog>();
        var (entry, _) = await CommitOnSuccessorAsync(anchor);
        await Assert.ThrowsAsync<InvalidDataException>(() => anchor.ApplyReplicatedEntriesAsync([entry]).AsTask());
        var pending = (await former.GetRequiredService<ITransferStore>().ReadAsync(request.TransferId, default))!;
        Assert.True(pending.CommitPending);
        Assert.Equal(TransferState.DestinationPrepared, pending.Record.State);
        Assert.Null(await service.GetAsync(Id));
    }

    private static async Task InterruptFreezeAsync(ServiceProvider former, TransferId id, InMemoryTransferAgent agent)
    {
        var interrupted = Substitute.For<ITransferSourceAgent>();
        interrupted.FreezeAsync(Arg.Any<TransferFence>(), Arg.Any<CancellationToken>())
            .Returns(call => FreezeThenCrashAsync(call.Arg<TransferFence>()));
        async ValueTask<NoeResult<JournalReference>> FreezeThenCrashAsync(TransferFence fence)
        {
            Assert.True((await agent.FreezeAsync(fence, default)).IsSuccess);
            throw new IOException("Lost the freeze reply before saving SourceFrozen.");
        }
        var crash = new ThreadTransferOrchestrator(former.GetRequiredService<ITransferStore>(), interrupted,
            agent, former.GetRequiredService<IAuthorityLog>(), former.GetRequiredService<IExecutionLedger>(), TimeProvider.System);
        await Assert.ThrowsAsync<IOException>(() => crash.AdvanceAsync(id).AsTask());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task SameIdsAfterFreezeCatchUpAndRecoverTheCommittedTransfer(bool interrupted)
    {
        var otherHook = Substitute.For<IAuthorityEntryProjectionHook>();
        ThreadTransferRecord winner;
        await using (var former = await OpenAsync(s => s.AddSingleton(otherHook)))
        {
            var service = Service(former);
            var requested = Ok(await service.RequestAsync(_request));
            if (interrupted)
            {
                await InterruptFreezeAsync(former, Id, _agent);
                Assert.Equal(requested, await service.GetAsync(Id));
            }
            else
                Assert.Equal(TransferState.SourceFrozen, Ok(await service.AdvanceAsync(Id)).State);
            Assert.True(_agent.IsFrozen(_request.ThreadId));

            var anchor = former.GetRequiredService<AnchorAuthorityLog>();
            CommittedCommand entry;
            (entry, winner) = await CommitOnSuccessorAsync(anchor, returnAuthority: true);
            Assert.True(anchor.ProjectionsReady);
            await otherHook.Received(1).ApplyAsync(Arg.Any<IWriteUnit>(),
                Arg.Is<CommittedCommand>(e => e.Command.CommandId == _request.CommandId), Arg.Any<CancellationToken>());
            Assert.Equal(winner, await service.GetAsync(Id));
            await former.GetRequiredService<ISqliteWriteExecutor>().ExecuteAsync((unit, _) =>
            {
                SqliteTransferStore.ApplyCommittedTransferProjection(unit, entry);
                Assert.Equal((winner.ToPeer, winner.DestinationEpoch, true),
                    new SqliteThreadOwnershipProvider().GetOwnership(unit, winner.ThreadId));
                return ValueTask.FromResult(true);
            });
        }

        await using var restarted = await OpenAsync();
        Assert.True(_agent.IsFrozen(winner.ThreadId));
        Assert.False(_agent.IsActivated(Id));
        var recovered = Ok(Assert.Single(await Service(restarted).RecoverAsync()));
        Assert.Equal(TransferState.SourceRetired, recovered.State);
        Assert.Equal(winner.PackageDigest, recovered.PackageDigest);
        Assert.True(_agent.IsActivated(Id));
        Assert.False(_agent.IsFrozen(winner.ThreadId));
        Assert.Empty(await Service(restarted).RecoverAsync());
    }

    [Theory]
    [InlineData(TransferState.PackageDurable, "package_durable")]
    [InlineData(TransferState.DestinationPrepared, "destination_prepared")]
    public async Task SameIdsAfterExportRetainThePackageAndRecoverToRetirement(TransferState stage, string priorState)
    {
        ThreadTransferRecord winner;
        await using (var former = await OpenAsync())
        {
            var prior = await ReachAsync(Service(former), stage);
            var store = former.GetRequiredService<ITransferStore>();
            var snapshot = (await store.ReadAsync(Id, default))!;
            Assert.False(snapshot.CommitPending);
            Assert.NotNull(snapshot.Package);

            var anchor = former.GetRequiredService<AnchorAuthorityLog>();
            (_, winner) = await CommitOnSuccessorAsync(anchor, returnAuthority: true);
            Assert.True(anchor.ProjectionsReady);
            Assert.Equal(prior.PackageDigest, winner.PackageDigest);
            var projected = (await store.ReadAsync(Id, default))!;
            Assert.Equal(winner, projected.Record);
            Assert.Equal(snapshot.Frozen, projected.Frozen);
            Assert.True(projected.Package?.Matches(winner));
            await using var db = await former.GetRequiredService<SqliteReadConnectionPool>().OpenAsync();
            using var query = db.CreateCommand();
            query.CommandText = "SELECT prior_state FROM transfer_cleanup_obligations WHERE transfer_id=$id";
            query.Parameters.AddWithValue("$id", Id.Value);
            Assert.Equal(priorState, query.ExecuteScalar());
        }

        await using var restarted = await OpenAsync();
        Assert.True(_agent.IsFrozen(winner.ThreadId));
        Assert.False(_agent.IsActivated(Id));
        var service = Service(restarted);
        var recovered = Ok(Assert.Single(await service.RecoverAsync()));
        Assert.Equal(TransferState.SourceRetired, recovered.State);
        Assert.Equal(winner.PackageDigest, (await service.GetManifestAsync(Id))!.PackageDigest);
        Assert.True(_agent.IsActivated(Id));
        Assert.False(_agent.IsFrozen(winner.ThreadId));
        Assert.Empty(await service.RecoverAsync());
        Assert.Empty(await restarted.GetRequiredService<IExecutionLedger>().ListUnsettledAsync(default).ToListAsync());
    }

    [Theory]
    [InlineData(TransferState.PackageDurable)]
    [InlineData(TransferState.DestinationPrepared)]
    public async Task SameIdsAfterExportRejectAConflictingPackageDigest(TransferState stage)
    {
        var oldAgent = new InMemoryTransferAgent();
        await using var former = await OpenAsync(s => s.AddSingleton<ITransferSourceAgent>(oldAgent)
            .AddSingleton<ITransferDestinationAgent>(oldAgent));
        var service = Service(former);
        // The in-memory exporter seals the request timestamp into the package.
        var prior = Ok(await service.RequestAsync(_request with { RequestedAt = _request.RequestedAt.AddSeconds(-1) }));
        while (prior.State != stage) prior = Ok(await service.AdvanceAsync(Id));
        var anchor = former.GetRequiredService<AnchorAuthorityLog>();
        var (entry, winner) = await CommitOnSuccessorAsync(anchor);
        Assert.NotEqual(prior.PackageDigest, winner.PackageDigest);
        await Assert.ThrowsAsync<InvalidDataException>(() => anchor.ApplyReplicatedEntriesAsync([entry]).AsTask());
        Assert.Equal(prior, await service.GetAsync(Id));
        Assert.Empty(await service.RecoverAsync());
    }

    [Fact]
    public async Task SameIdsAfterExportRejectConflictingLocalReceiptDuringRecovery()
    {
        await using var former = await OpenAsync();
        var service = Service(former);
        var prior = await ReachAsync(service, TransferState.DestinationPrepared);
        var ledger = former.GetRequiredService<SqliteExecutionLedger>();
        var effect = await DispatchTransferAsync(ledger, prior, prior.AuthorityTerm);
        var conflicting = new DestinationReceipt(Id, prior.PackageDigest!.Value, UsedFallback: true);
        await ledger.ConfirmAsync(effect.EffectId,
            new(JsonSerializer.Serialize(conflicting, NoeJsonConventions.Options)), effect.Attempts);

        var (_, winner) = await CommitOnSuccessorAsync(former.GetRequiredService<AnchorAuthorityLog>(), returnAuthority: true);
        Assert.Equal(NoeErrorCode.IdempotencyConflict, Assert.Single(await service.RecoverAsync()).Error!.Code);
        Assert.Equal(winner, await service.GetAsync(Id));
        Assert.False(_agent.IsActivated(Id));
        Assert.True(_agent.IsFrozen(winner.ThreadId));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ReplayCannotReuseAnUnpreparedIdForADifferentCommandOrDestination(bool changeDestination)
    {
        await using var former = await OpenAsync();
        var service = Service(former);
        var prior = Ok(await service.RequestAsync(changeDestination
            ? _request with { ToPeer = new("other") }
            : _request with { CommandId = CommandId.New() }));
        var anchor = former.GetRequiredService<AnchorAuthorityLog>();
        var (entry, _) = await CommitOnSuccessorAsync(anchor);
        await Assert.ThrowsAsync<InvalidDataException>(() => anchor.ApplyReplicatedEntriesAsync([entry]).AsTask());
        Assert.Equal(prior, await service.GetAsync(Id));
        Assert.Empty(await service.RecoverAsync());
    }

    [Fact]
    public async Task LegacySupersededRequestIsBackfilledOnceAndOrdinaryRollbackIsIgnored()
    {
        var stale = _request with { TransferId = TransferId.New(), CommandId = CommandId.New() };
        var oldAgent = new InMemoryTransferAgent();
        void UseOldAgent(IServiceCollection services) => services.AddSingleton<ITransferSourceAgent>(oldAgent);
        await using (var former = await OpenAsync(UseOldAgent))
        {
            var service = Service(former);
            var cancelled = Ok(await service.RequestAsync(_request with
                { TransferId = TransferId.New(), CommandId = CommandId.New() }));
            // Even a user-supplied reason identical to a replay reason is an ordinary abort.
            Ok(await service.AbortAsync(cancelled.TransferId, $"Superseded by committed transfer {Id}."));
            Ok(await service.RequestAsync(stale));
            await InterruptFreezeAsync(former, stale.TransferId, oldAgent);
            await CommitOnSuccessorAsync(former.GetRequiredService<AnchorAuthorityLog>(), returnAuthority: true);
            Assert.Equal(TransferState.RolledBack, (await service.GetAsync(stale.TransferId))!.State);
            // Legacy replay rolled back Requested without recording the interrupted freeze.
            await former.GetRequiredService<ISqliteWriteExecutor>().ExecuteAsync((unit, _) =>
            {
                using var command = unit.Connection.CreateCommand();
                command.Transaction = unit.Transaction;
                command.CommandText = "DELETE FROM transfer_cleanup_obligations";
                return ValueTask.FromResult(command.ExecuteNonQuery());
            });
        }

        await using (var upgraded = await OpenAsync(UseOldAgent))
        {
            Assert.True(oldAgent.IsFrozen(stale.ThreadId));
            Assert.Equal(stale.TransferId, Ok(Assert.Single(await Service(upgraded).RecoverAsync())).TransferId);
            Assert.False(oldAgent.IsFrozen(stale.ThreadId));
            Assert.True(_agent.IsFrozen(stale.ThreadId));
        }
        await using var restarted = await OpenAsync(UseOldAgent);
        Assert.Empty(await Service(restarted).RecoverAsync());
    }

    [Fact]
    public async Task CleanupBackfillSkipsMalformedRollbackSnapshotsAndServesOtherTransfers()
    {
        var other = _request with { TransferId = TransferId.New(), CommandId = CommandId.New() };
        ThreadTransferRecord active;
        await using (var provider = await OpenAsync())
        {
            var service = Service(provider);
            Ok(await service.RequestAsync(_request));
            var rolledBack = Ok(await service.AbortAsync(Id, $"Superseded by committed transfer {other.TransferId}."));
            Assert.Equal(TransferState.RolledBack, rolledBack.State);
            Assert.Null(rolledBack.PackageDigest);
            var corrupted = await provider.GetRequiredService<ISqliteWriteExecutor>().ExecuteAsync((unit, _) =>
            {
                using var command = unit.Connection.CreateCommand();
                command.Transaction = unit.Transaction;
                command.CommandText = "UPDATE thread_transfer_snapshots SET snapshot_json='{'";
                return ValueTask.FromResult(command.ExecuteNonQuery());
            });
            Assert.Equal(1, corrupted);
            active = Ok(await service.RequestAsync(other));
        }

        await using var restarted = await OpenAsync();
        var recovered = Service(restarted);
        Assert.Equal(active, await recovered.GetAsync(other.TransferId));
        Assert.Empty(await recovered.RecoverAsync());
        Assert.Equal(TransferState.SourceFrozen, Ok(await recovered.AdvanceAsync(other.TransferId)).State);
    }

    [Theory]
    [InlineData(TransferState.Requested)]
    [InlineData(TransferState.SourceFrozen)]
    [InlineData(TransferState.PackageDurable)]
    [InlineData(TransferState.DestinationPrepared)]
    public async Task ReplayReleasesTheSlotAndRecoversOnlyTheSupersededParticipants(TransferState stage)
    {
        var stale = _request with { TransferId = TransferId.New(), CommandId = CommandId.New(), ToPeer = new("other") };
        var oldAgent = new InMemoryTransferAgent();
        void UseOldAgent(IServiceCollection services) => services.AddSingleton<ITransferSourceAgent>(oldAgent)
            .AddSingleton<ITransferDestinationAgent>(oldAgent);
        ThreadTransferRecord winner;
        ThreadTransferRecord prior;
        EffectId effectId = default;
        await using (var former = await OpenAsync(UseOldAgent))
        {
            var service = Service(former);
            prior = Ok(await service.RequestAsync(stale));
            while (prior.State != stage) prior = Ok(await service.AdvanceAsync(stale.TransferId));
            if (stage == TransferState.Requested)
            {
                await InterruptFreezeAsync(former, stale.TransferId, oldAgent);
                Assert.Equal(prior, await service.GetAsync(stale.TransferId));
            }
            if (stage == TransferState.DestinationPrepared)
            {
                // A crash after dispatch but before the commit reservation leaves an unsettled effect.
                var ledger = former.GetRequiredService<SqliteExecutionLedger>();
                effectId = (await DispatchTransferAsync(ledger, prior, prior.AuthorityTerm)).EffectId;
            }
            var anchor = former.GetRequiredService<AnchorAuthorityLog>();
            (_, winner) = await CommitOnSuccessorAsync(anchor, returnAuthority: true);
            Assert.True(anchor.ProjectionsReady);
            Assert.Equal(winner, await service.GetAsync(Id));
            Assert.Equal(TransferState.RolledBack, (await service.GetAsync(stale.TransferId))!.State);
            Assert.True(oldAgent.IsFrozen(stale.ThreadId));
            if (stage == TransferState.DestinationPrepared)
                Assert.NotNull(await service.LookupReceiptAsync(stale.TransferId, prior.PackageDigest!.Value));
        }

        // A partial cleanup must be retried, even though replay has already
        // published the rollback and the successor's ownership.
        var fault = Substitute.For<ITransferSourceAgent>();
        fault.UnfreezeAsync(Arg.Is<TransferFence>(f => f.Request == stale), Arg.Any<CancellationToken>())
            .Returns(_ => ValueTask.FromException(new IOException("Interrupted cleanup.")));
        await using (var interrupted = await OpenAsync(s => { UseOldAgent(s); s.AddSingleton(fault); }))
        {
            await Assert.ThrowsAsync<IOException>(() => Service(interrupted).RecoverTransferAsync(stale.TransferId).AsTask());
            Assert.True(oldAgent.IsFrozen(stale.ThreadId));
            if (effectId != default)
                Assert.Equal(EffectState.Dispatched, (await interrupted.GetRequiredService<SqliteExecutionLedger>()
                    .GetEffectAsync(effectId)).EffectState);
        }

        await using var restarted = await OpenAsync(UseOldAgent);
        var recovered = Service(restarted);
        Assert.Equal(stale.TransferId, Ok(Assert.Single(await recovered.RecoverAsync())).TransferId);
        Assert.Empty(await recovered.RecoverAsync());
        Assert.False(oldAgent.IsFrozen(stale.ThreadId));
        if (effectId != default)
        {
            Assert.Null(await recovered.LookupReceiptAsync(stale.TransferId, prior.PackageDigest!.Value));
            Assert.Equal(EffectState.Failed, (await restarted.GetRequiredService<SqliteExecutionLedger>()
                .GetEffectAsync(effectId)).EffectState);
        }
        Assert.Equal(winner, await recovered.GetAsync(Id));
        Assert.True(_agent.IsFrozen(winner.ThreadId));
        Assert.NotNull(await _agent.LookupReceiptAsync(Id, winner.PackageDigest!.Value, default));
        var owner = await restarted.GetRequiredService<ISqliteWriteExecutor>().ExecuteAsync((unit, _) =>
            ValueTask.FromResult(new SqliteThreadOwnershipProvider().GetOwnership(unit, winner.ThreadId)));
        Assert.Equal((winner.ToPeer, winner.DestinationEpoch, true), owner);
    }

    [Fact]
    public async Task CleanupSweepIsolatesFailuresRetriesOnlyOutstandingIdsAndHonorsCancellation()
    {
        var oldAgent = new InMemoryTransferAgent();
        await using var former = await OpenAsync(s => s.AddSingleton<ITransferSourceAgent>(oldAgent));
        var stale = new[] { _request, _request with { TransferId = TransferId.New(), CommandId = CommandId.New(),
            ThreadId = ThreadId.New() } }.OrderBy(r => r.TransferId.Value, StringComparer.Ordinal).ToArray();
        var anchor = former.GetRequiredService<AnchorAuthorityLog>();
        foreach (var request in stale)
        {
            await former.GetRequiredService<ITransferStore>().BootstrapOwnershipAsync(
                new(request.ThreadId, request.FromPeer, request.FromEpoch), anchor.CurrentTerm, request.RequestedAt);
            Ok(await Service(former).RequestAsync(request));
            Ok(await Service(former).AdvanceAsync(request.TransferId));
        }
        var peer = _request.ToPeer;
        var promotion = (await anchor.TransferAsync(new(anchor.CurrentTerm, Anchor, peer), true, true, 0)).Value;
        await using var successor = await OpenFollowerAsync(peer);
        var log = successor.GetRequiredService<AnchorAuthorityLog>();
        Assert.True((await log.ApplyReplicatedEntriesAsync([promotion])).IsSuccess);
        foreach (var request in stale)
        {
            await successor.GetRequiredService<ITransferStore>().BootstrapOwnershipAsync(
                new(request.ThreadId, request.FromPeer, request.FromEpoch), log.CurrentTerm, request.RequestedAt);
            var winner = request with { TransferId = TransferId.New(), CommandId = CommandId.New() };
            Ok(await Service(successor).RequestAsync(winner));
            Ok(await Service(successor).RunAsync(winner.TransferId));
        }
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        await using var entries = log.FollowAsync(promotion.Index, timeout.Token).GetAsyncEnumerator();
        Assert.True(await entries.MoveNextAsync());
        var first = entries.Current;
        Assert.True(await entries.MoveNextAsync());
        var handback = (await log.TransferAsync(new(log.CurrentTerm, peer, Anchor), true, true, entries.Current.Index)).Value;
        Assert.True((await anchor.ApplyReplicatedEntriesAsync([first, entries.Current, handback])).IsSuccess);

        using var cancellation = new CancellationTokenSource();
        var fault = Substitute.For<ITransferSourceAgent>();
        fault.UnfreezeAsync(Arg.Any<TransferFence>(), Arg.Any<CancellationToken>()).Returns(call =>
        {
            var fence = call.Arg<TransferFence>();
            if (fence.TransferId != stale[0].TransferId) return oldAgent.UnfreezeAsync(fence, default);
            if (!call.Arg<CancellationToken>().CanBeCanceled) throw new IOException("Participant offline.");
            cancellation.Cancel();
            throw new OperationCanceledException(cancellation.Token);
        });
        var sweep = new ThreadTransferOrchestrator(former.GetRequiredService<ITransferStore>(), fault, _agent,
            anchor, former.GetRequiredService<IExecutionLedger>(), TimeProvider.System);
        var results = await sweep.RecoverAsync();
        Assert.Contains(stale[0].TransferId.Value, results[0].Error!.Message);
        Assert.Equal(stale[1].TransferId, Ok(results[1]).TransferId);
        Assert.True(oldAgent.IsFrozen(stale[0].ThreadId));
        Assert.False(oldAgent.IsFrozen(stale[1].ThreadId));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => sweep.RecoverAsync(cancellation.Token).AsTask());
        Assert.Equal(stale[0].TransferId, Ok(Assert.Single(await Service(former).RecoverAsync())).TransferId);
        Assert.Empty(await Service(former).RecoverAsync());
    }

    [Theory]
    [InlineData(null, true)]
    [InlineData(EffectState.Confirmed, true)]
    [InlineData(EffectState.Confirmed, false)]
    [InlineData(EffectState.Failed, false)]
    public async Task PromotedFollowerKeepsAdmissionFrozenUntilReceiptBackedActivation(EffectState? settled, bool matching)
    {
        await using var provider = await OpenAsync();
        var committed = await ReachAsync(Service(provider), TransferState.OwnershipCommitted);
        var anchor = provider.GetRequiredService<AnchorAuthorityLog>();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        await using var entries = anchor.FollowAsync(0, timeout.Token).GetAsyncEnumerator();
        Assert.True(await entries.MoveNextAsync());
        var entry = entries.Current;
        var peer = _request.ToPeer;
        var promotion = (await anchor.TransferAsync(new(anchor.CurrentTerm, Anchor, peer), true, true, entry.Index)).Value;
        await using var follower = await OpenFollowerAsync(peer);
        var log = follower.GetRequiredService<AnchorAuthorityLog>();
        Assert.True((await log.ApplyReplicatedEntriesAsync([entry, promotion])).IsSuccess);
        Assert.True(log.IsAuthority);
        var service = Service(follower);
        Assert.Equal(committed, await service.GetAsync(Id));
        var writer = follower.GetRequiredService<ISqliteWriteExecutor>();
        var hook = follower.GetRequiredService<IAuthorityEntryProjectionHook>();
        async Task CheckReplay(bool frozen)
        {
            await writer.ExecuteAsync(async (unit, token) =>
            {
                await hook.ApplyAsync(unit, entry, token);
                Assert.Equal((peer, committed.DestinationEpoch, frozen),
                    new SqliteThreadOwnershipProvider().GetOwnership(unit, committed.ThreadId));
                return true;
            });
        }
        await CheckReplay(true);
        Assert.False(_agent.IsActivated(Id));
        var ledger = follower.GetRequiredService<SqliteExecutionLedger>();
        if (settled != null)
        {
            var effect = await DispatchTransferAsync(ledger, committed, log.CurrentTerm);
            if (settled == EffectState.Failed)
                await ledger.FailAsync(effect.EffectId, new("Previously failed."), effect.Attempts);
            else
            {
                var receipt = new DestinationReceipt(Id, committed.PackageDigest!.Value, UsedFallback: !matching);
                await ledger.ConfirmAsync(effect.EffectId,
                    new(JsonSerializer.Serialize(receipt, NoeJsonConventions.Options)), effect.Attempts);
            }
        }
        if (!matching)
        {
            Assert.Equal(NoeErrorCode.IdempotencyConflict, (await service.RecoverTransferAsync(Id)).Error!.Code);
            Assert.False(_agent.IsActivated(Id));
            Assert.Equal(committed, await service.GetAsync(Id));
            await CheckReplay(true);
            return;
        }
        Assert.Equal(TransferState.SourceRetired, Ok(await service.RecoverTransferAsync(Id)).State);
        Assert.True(_agent.IsActivated(Id));
        await CheckReplay(false);
        Assert.Equal(TransferState.SourceRetired, (await service.GetAsync(Id))!.State);
        Assert.Empty(await follower.GetRequiredService<IExecutionLedger>().ListUnsettledAsync(default).ToListAsync());
    }

    [Fact]
    public async Task AuthorityLossAfterDiscardKeepsSourceFrozenUntilFreshRecovery()
    {
        var log = Substitute.For<IAuthorityLog>();
        log.IsAuthority.Returns(true);
        log.CurrentTerm.Returns(AuthorityTerm.New());
        var dest = Substitute.For<ITransferDestinationAgent>();
        dest.DiscardAsync(Arg.Any<TransferFence>(), Arg.Any<CancellationToken>()).Returns(call =>
        {
            var fence = call.Arg<TransferFence>();
            Assert.Equal(InitialOwner, fence.ExpectedOwner);
            if (fence.ExpectedTerm == AuthorityTerm.New()) log.IsAuthority.Returns(false);
            return ValueTask.CompletedTask;
        });
        await using var provider = await OpenAsync(s => s.AddSingleton(log).AddSingleton(dest));
        var service = Service(provider);
        var before = await ReachAsync(service, TransferState.PackageDurable);
        Assert.Equal(NoeErrorCode.StaleTerm, (await service.AbortAsync(Id, "cancel")).Error!.Code);
        Assert.Equal(before, await service.GetAsync(Id));
        Assert.True(_agent.IsFrozen(before.ThreadId));
        log.CurrentTerm.Returns(AuthorityTerm.New().Next());
        log.IsAuthority.Returns(true);
        Assert.Equal(TransferState.RolledBack, Ok(await service.RecoverTransferAsync(Id)).State);
        Assert.False(_agent.IsFrozen(before.ThreadId));
    }

    [Fact]
    public async Task OwnerChangedDuringActivationRejectsParticipantMutationAndTransition()
    {
        var dest = Substitute.For<ITransferDestinationAgent>();
        dest.PrepareAsync(Arg.Any<TransferFence>(), Arg.Any<TransferPackage>(), Arg.Any<CancellationToken>())
            .Returns(call => _agent.PrepareAsync(call.Arg<TransferFence>(), call.Arg<TransferPackage>(), default));
        dest.LookupReceiptAsync(Id, Arg.Any<Sha256Digest>(), Arg.Any<CancellationToken>())
            .Returns(call => _agent.LookupReceiptAsync(Id, call.Arg<Sha256Digest>(), default));
        await using var provider = await OpenAsync(s => s.AddSingleton(dest));
        var service = Service(provider);
        var committed = await ReachAsync(service, TransferState.OwnershipCommitted);
        dest.ActivateAsync(Arg.Any<TransferFence>(), Arg.Any<DestinationReceipt>(), Arg.Any<CancellationToken>())
            .Returns(call => ChangeOwnerAsync(call.Arg<TransferFence>(), call.Arg<DestinationReceipt>()));

        async ValueTask<NoeResult<HandoffState>> ChangeOwnerAsync(TransferFence fence, DestinationReceipt receipt)
        {
            Assert.Equal(new ThreadOwnership(committed.ThreadId, committed.ToPeer, committed.DestinationEpoch), fence.ExpectedOwner);
            Assert.Equal(committed.AuthorityTerm, fence.ExpectedTerm);
            await provider.GetRequiredService<ISqliteWriteExecutor>().ExecuteAsync((unit, _) =>
            {
                using var change = unit.Connection.CreateCommand();
                change.Transaction = unit.Transaction;
                change.CommandText = "UPDATE thread_owners SET owner_epoch=owner_epoch+1 WHERE superseded_at_ms IS NULL";
                return ValueTask.FromResult(change.ExecuteNonQuery());
            });
            return await _agent.ActivateAsync(fence, receipt, default);
        }

        Assert.Equal(NoeErrorCode.StaleEpoch, (await service.AdvanceAsync(Id)).Error!.Code);
        Assert.Equal(committed, await service.GetAsync(Id));
        Assert.False(_agent.IsActivated(Id));
        Assert.True(_agent.IsFrozen(_request.ThreadId));
    }

    [Theory]
    [InlineData(TransferState.Requested)]
    [InlineData(TransferState.SourceFrozen)]
    [InlineData(TransferState.PackageDurable)]
    [InlineData(TransferState.DestinationPrepared)]
    [InlineData(TransferState.OwnershipCommitted)]
    [InlineData(TransferState.DestinationActivated)]
    [InlineData(TransferState.SourceRetired)]
    public async Task RestartAtEveryBoundaryHonorsTheOwnershipCommit(TransferState boundary)
    {
        ThreadTransferRecord row;
        await using (var before = await OpenAsync())
            row = await ReachAsync(Service(before), boundary);

        await using var after = await OpenAsync();
        var service = Service(after);
        Assert.Equal(row, await service.GetAsync(Id));
        if (TransferStateMachine.CanAbort(boundary))
        {
            Assert.Equal(boundary != TransferState.Requested, _agent.IsFrozen(row.ThreadId));
            if (boundary == TransferState.DestinationPrepared)
                Assert.NotNull(await service.LookupReceiptAsync(Id, row.PackageDigest!.Value));
            Assert.Equal(TransferState.RolledBack, Ok(await service.RecoverTransferAsync(Id)).State);
            Assert.False(_agent.IsActivated(Id));
            if (row.PackageDigest is { } digest) Assert.Null(await service.LookupReceiptAsync(Id, digest));
            var retry = _request with { TransferId = TransferId.New(), CommandId = CommandId.New() };
            Ok(await service.RequestAsync(retry));
            Assert.Equal(TransferState.SourceFrozen, Ok(await service.AdvanceAsync(retry.TransferId)).State);
            Ok(await service.AbortAsync(retry.TransferId, "cleanup"));
        }
        else
        {
            Assert.Equal("PointOfNoReturnPassed", (await service.AbortAsync(Id, "refused")).Error!.Message);
            var recovered = Ok(await service.RecoverTransferAsync(Id));
            Assert.Equal(TransferState.SourceRetired, recovered.State);
            Assert.Equal(new OwnerEpoch(10), recovered.DestinationEpoch);
            Assert.Equal(row.PackageDigest, recovered.PackageDigest);
            Assert.True(_agent.IsActivated(Id));
            Assert.Equal(NoeErrorCode.StaleEpoch, (await service.RequestAsync(_request with
                { TransferId = TransferId.New(), CommandId = CommandId.New() })).Error!.Code);
        }
        Assert.False(_agent.IsFrozen(row.ThreadId));
        var terminal = await service.GetAsync(Id);
        Assert.Equal(terminal, Ok(await service.RecoverTransferAsync(Id)));
    }

    [Fact]
    public async Task AnchorAndLedgerCommitOneOwnerAndOneConfirmedEffect()
    {
        await using var provider = await OpenAsync();
        var service = Service(provider);
        var row = await ReachAsync(service, TransferState.SourceRetired);
        var log = provider.GetRequiredService<AnchorAuthorityLog>();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        await using var stream = log.FollowAsync(0, timeout.Token).GetAsyncEnumerator();
        Assert.True(await stream.MoveNextAsync());
        var entry = stream.Current;
        Assert.Equal("xfer.commit", entry.Command.Kind);
        Assert.Equal(_request.CommandId, entry.Command.CommandId);
        Assert.Equal(new ThreadOwnership(row.ThreadId, row.ToPeer, row.FromEpoch.Next()), entry.Command.Ownership);
        Assert.Equal(row.PackageDigest!.Value.Value, entry.Command.Payload.GetProperty("packageDigest").GetString());
        Assert.Equal(Id.Value, entry.Command.Payload.GetProperty("transferId").GetString());
        await using var db = await provider.GetRequiredService<SqliteReadConnectionPool>().OpenAsync();
        using var query = db.CreateCommand();
        query.CommandText = """
            SELECT e.effect_id,o.owner_peer_id,o.owner_epoch,o.authority_log_index,(SELECT count(*) FROM authority_log)
            FROM effects e CROSS JOIN thread_owners o WHERE o.superseded_at_ms IS NULL
            """;
        using var reader = query.ExecuteReader();
        Assert.True(reader.Read());
        var id = new EffectId(reader.GetString(0));
        Assert.Equal(row.ToPeer.Value, reader.GetString(1));
        Assert.Equal(10, reader.GetInt64(2));
        Assert.Equal(entry.Index, reader.GetInt64(3));
        Assert.Equal(1, reader.GetInt64(4));
        Assert.False(reader.Read());
        var effect = await provider.GetRequiredService<SqliteExecutionLedger>().GetEffectAsync(id);
        Assert.Equal($"xfer:{Id}", effect.IntentKey.Value);
        Assert.Equal("thread.transfer", effect.EffectKind);
        Assert.Equal(EffectState.Confirmed, effect.EffectState);
        Assert.Equal(1, effect.Attempts);
        Assert.Equal(row.PackageDigest, JsonSerializer.Deserialize<DestinationReceipt>(
            effect.ReceiptJson!, NoeJsonConventions.Options)!.PackageDigest);
    }

    private Task<ServiceProvider> OpenLosingCommitReplyAsync(bool coCommit = true)
    {
        return OpenAsync(services => services.AddSingleton<IAuthorityLog>(sp =>
        {
            var log = sp.GetRequiredService<AnchorAuthorityLog>();
            var proxy = Substitute.For<IAuthorityLog>();
            proxy.CurrentTerm.Returns(_ => log.CurrentTerm);
            proxy.IsAuthority.Returns(_ => log.IsAuthority);
            proxy.SubmitAsync(Arg.Any<AuthoritativeCommand>(), Arg.Any<CancellationToken>())
                .Returns(call => LoseReplyAsync(log, call.Arg<AuthoritativeCommand>()));
            return proxy;
        }), coCommit: coCommit);

        static async ValueTask<CommandResult> LoseReplyAsync(AnchorAuthorityLog log, AuthoritativeCommand command)
        {
            Assert.Equal(CommandStatus.Committed, (await log.SubmitAsync(command)).Status);
            throw new TimeoutException("Lost after commit.");
        }
    }

    [Theory]
    [InlineData(true, true)]
    [InlineData(false, true)]
    [InlineData(false, false)]
    public async Task LostAuthorityReplyNeverRevivesSourceAndReconcilesViaOriginalReceipt(bool coCommit, bool reconcileFirst)
    {
        await using (var provider = await OpenLosingCommitReplyAsync(coCommit))
        {
            var service = Service(provider);
            await ReachAsync(service, TransferState.DestinationPrepared);
            await Assert.ThrowsAsync<TimeoutException>(() => service.AdvanceAsync(Id).AsTask());
            // AddNoeThreadTransfer supplies the transactional projection even without an explicit CoCommit.
            Assert.Equal(TransferState.OwnershipCommitted, (await service.GetAsync(Id))!.State);
            Assert.False((await service.AbortAsync(Id, "unsafe")).IsSuccess);
            Assert.True(_agent.IsFrozen(_request.ThreadId));
        }
        await using var after = await OpenAsync(coCommit: coCommit);
        var ledger = after.GetRequiredService<SqliteExecutionLedger>();
        var unknown = new List<EffectRecord>();
        await foreach (var effect in ledger.ListUnsettledAsync()) unknown.Add(effect);
        var outstanding = Assert.Single(unknown);
        Assert.Equal(EffectState.OutcomeUnknown, outstanding.EffectState);
        if (reconcileFirst)
            Assert.Equal(ReconcileOutcome.Confirmed, (await ledger.ReconcileAsync(outstanding.EffectId)).Outcome);
        var recovered = Ok(await Service(after).RecoverTransferAsync(Id));
        Assert.Equal(TransferState.SourceRetired, recovered.State);
        Assert.True(_agent.IsActivated(Id));
        Assert.False(_agent.IsFrozen(_request.ThreadId));
        var settled = await ledger.GetEffectAsync(outstanding.EffectId);
        Assert.Equal(EffectState.Confirmed, settled.EffectState);
        Assert.Equal(1, settled.Attempts);
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(false, true)]
    [InlineData(true, false)]
    public async Task SubmissionCannotSettleOrAcceptANewerAttempt(bool loseReply, bool confirmRetry)
    {
        await using var provider = await OpenAsync();
        var service = Service(provider);
        var prepared = await ReachAsync(service, TransferState.DestinationPrepared);
        var log = provider.GetRequiredService<AnchorAuthorityLog>();
        var ledger = provider.GetRequiredService<SqliteExecutionLedger>();
        var original = await DispatchTransferAsync(ledger, prepared, log.CurrentTerm);
        var proxy = Substitute.For<IAuthorityLog>();
        proxy.IsAuthority.Returns(true);
        proxy.CurrentTerm.Returns(log.CurrentTerm);
        proxy.SubmitAsync(Arg.Any<AuthoritativeCommand>(), Arg.Any<CancellationToken>())
            .Returns(call => RetryBeforeReplyAsync(call.Arg<AuthoritativeCommand>()));

        async ValueTask<CommandResult> RetryBeforeReplyAsync(AuthoritativeCommand command)
        {
            var result = await log.SubmitAsync(command);
            Assert.Equal(CommandStatus.Committed, result.Status);
            await ledger.MarkOutcomeUnknownAsync(original.EffectId, "Interrupted.", original.Attempts);
            var retry = await ledger.AuthorizeDispatchRetryAsync(original.EffectId, original.Attempts, log.CurrentTerm);
            if (loseReply) throw new TimeoutException("Lost reply.");
            if (confirmRetry)
            {
                var receipt = new DestinationReceipt(Id, prepared.PackageDigest!.Value);
                await ledger.ConfirmAsync(retry.EffectId,
                    new(JsonSerializer.Serialize(receipt, NoeJsonConventions.Options)), retry.Attempts);
            }
            return result;
        }

        var racing = new ThreadTransferOrchestrator(provider.GetRequiredService<ITransferStore>(), _agent, _agent,
            proxy, ledger, TimeProvider.System);
        if (loseReply)
            await Assert.ThrowsAsync<InvalidOperationException>(() => racing.AdvanceAsync(Id).AsTask());
        else
            Assert.Equal(NoeErrorCode.IdempotencyConflict, (await racing.AdvanceAsync(Id)).Error!.Code);
        var latest = await ledger.GetEffectAsync(original.EffectId);
        Assert.Equal(2, latest.Attempts);
        Assert.Equal(confirmRetry ? EffectState.Confirmed : EffectState.Dispatched, latest.EffectState);
        Assert.False(_agent.IsActivated(Id));
        Assert.Equal(TransferState.OwnershipCommitted, (await service.GetAsync(Id))!.State);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task CleanupFailsOnlyTheObservedAttemptAndLegacyLedgersCannotSettleRetries(bool pinned)
    {
        await using var provider = await OpenAsync();
        var service = Service(provider);
        var prepared = await ReachAsync(service, TransferState.DestinationPrepared);
        var ledger = provider.GetRequiredService<SqliteExecutionLedger>();
        var original = await DispatchTransferAsync(ledger, prepared, prepared.AuthorityTerm);
        await ledger.MarkOutcomeUnknownAsync(original.EffectId, "Interrupted.", original.Attempts);
        var retry = await ledger.AuthorizeDispatchRetryAsync(original.EffectId, original.Attempts, prepared.AuthorityTerm);
        var proxy = pinned ? Substitute.For<IExecutionLedger, IAttemptSettlement>() : Substitute.For<IExecutionLedger>();
        // A stale enumeration returns attempt one after a retry has started. A
        // legacy ledger sees attempt two directly and cannot safely settle it.
        proxy.ListUnsettledAsync(Arg.Any<CancellationToken>()).Returns(new[] { pinned ? original : retry }.ToAsyncEnumerable());
        proxy.PlanAsync(Arg.Any<EffectIntent>(), Arg.Any<CancellationToken>()).Returns(retry);
        if (proxy is IAttemptSettlement settlement)
            settlement.FailAsync(original.EffectId, Arg.Any<EffectFailure>(), Arg.Any<int>(), Arg.Any<CancellationToken>())
                .Returns(call => ledger.FailAsync(original.EffectId, call.Arg<EffectFailure>(), call.Arg<int>()));
        var racing = new ThreadTransferOrchestrator(provider.GetRequiredService<ITransferStore>(), _agent, _agent,
            provider.GetRequiredService<IAuthorityLog>(), proxy, TimeProvider.System);
        if (pinned)
            await Assert.ThrowsAsync<InvalidOperationException>(() => racing.AbortAsync(Id, "cancel").AsTask());
        else
        {
            Assert.Equal(NoeErrorCode.CapabilityNotSupported, (await racing.AdvanceAsync(Id)).Error!.Code);
            Assert.Equal(NoeErrorCode.CapabilityNotSupported, (await racing.AbortAsync(Id, "cancel")).Error!.Code);
        }
        await proxy.DidNotReceive().FailAsync(Arg.Any<EffectId>(), Arg.Any<EffectFailure>(), Arg.Any<CancellationToken>());
        Assert.Equal(retry, await ledger.GetEffectAsync(original.EffectId));
        Assert.Equal(TransferState.DestinationPrepared, (await service.GetAsync(Id))!.State);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task RecoveryAcceptsOnlyMatchingEvidenceWhenReconciliationWinsConfirmation(bool matching)
    {
        await using var provider = await OpenLosingCommitReplyAsync();
        var service = Service(provider);
        await ReachAsync(service, TransferState.DestinationPrepared);
        await Assert.ThrowsAsync<TimeoutException>(() => service.AdvanceAsync(Id).AsTask());
        var ledger = provider.GetRequiredService<SqliteExecutionLedger>();
        var unsettled = Assert.Single(await ledger.ListUnsettledAsync().ToListAsync());
        var racing = Substitute.For<IExecutionLedger>();
        racing.ListUnsettledAsync(Arg.Any<CancellationToken>()).Returns(_ => ledger.ListUnsettledAsync());
        racing.PlanAsync(Arg.Any<EffectIntent>(), Arg.Any<CancellationToken>())
            .Returns(call => ledger.PlanAsync(call.Arg<EffectIntent>()));
        racing.ConfirmAsync(unsettled.EffectId, Arg.Any<ExternalReceipt>(), Arg.Any<CancellationToken>())
            .Returns(call => ConfirmAfterReconciliationAsync(call.Arg<ExternalReceipt>()));

        async ValueTask<EffectRecord> ConfirmAfterReconciliationAsync(ExternalReceipt evidence)
        {
            if (matching)
                Assert.Equal(ReconcileOutcome.Confirmed, (await ledger.ReconcileAsync(unsettled.EffectId)).Outcome);
            else
                await ledger.ConfirmAsync(unsettled.EffectId, new("{}"));
            return await ledger.ConfirmAsync(unsettled.EffectId, evidence);
        }

        var recovery = new ThreadTransferOrchestrator(provider.GetRequiredService<ITransferStore>(), _agent, _agent,
            provider.GetRequiredService<IAuthorityLog>(), racing, TimeProvider.System);
        var result = await recovery.RecoverTransferAsync(Id);
        if (matching) Assert.Equal(TransferState.SourceRetired, Ok(result).State);
        else
        {
            Assert.Equal(NoeErrorCode.IdempotencyConflict, result.Error!.Code);
            Assert.Equal(NoeErrorCode.IdempotencyConflict, (await service.RecoverTransferAsync(Id)).Error!.Code);
        }
        Assert.Equal(matching, _agent.IsActivated(Id));
        Assert.Equal(EffectState.Confirmed, (await ledger.GetEffectAsync(unsettled.EffectId)).EffectState);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ConfirmedReceiptMustMatchBeforeOwnershipSubmission(bool matching)
    {
        await using var provider = await OpenAsync();
        var service = Service(provider);
        var prepared = await ReachAsync(service, TransferState.DestinationPrepared);
        var ledger = provider.GetRequiredService<SqliteExecutionLedger>();
        var effect = await DispatchTransferAsync(ledger, prepared, prepared.AuthorityTerm);
        var receipt = new DestinationReceipt(Id, prepared.PackageDigest!.Value, UsedFallback: !matching);
        await ledger.ConfirmAsync(effect.EffectId,
            new(JsonSerializer.Serialize(receipt, NoeJsonConventions.Options)), effect.Attempts);

        var result = await service.AdvanceAsync(Id);
        if (matching)
        {
            Assert.Equal(TransferState.OwnershipCommitted, Ok(result).State);
            Assert.Equal(TransferState.SourceRetired, Ok(await service.RecoverTransferAsync(Id)).State);
            return;
        }
        Assert.Equal(NoeErrorCode.IdempotencyConflict, result.Error!.Code);
        var snapshot = (await provider.GetRequiredService<ITransferStore>().ReadAsync(Id, default))!;
        Assert.Equal(prepared, snapshot.Record);
        Assert.False(snapshot.CommitPending);
        var owner = await provider.GetRequiredService<ISqliteWriteExecutor>().ExecuteAsync((unit, _) =>
            ValueTask.FromResult(new SqliteThreadOwnershipProvider().GetOwnership(unit, prepared.ThreadId)));
        Assert.Equal((prepared.FromPeer, prepared.FromEpoch, true), owner);
        Assert.Equal(TransferState.RolledBack, Ok(await service.RecoverTransferAsync(Id)).State);
        Assert.False(_agent.IsFrozen(prepared.ThreadId));
        Assert.False(_agent.IsActivated(Id));
        Assert.Null(await _agent.LookupReceiptAsync(Id, receipt.PackageDigest, default));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task RejectsTamperedReceiptAtPrepareAndCommit(bool atCommit)
    {
        var dest = Substitute.For<ITransferDestinationAgent>();
        var incorrect = new DestinationReceipt(Id, Sha256Digest.New());
        dest.PrepareAsync(Arg.Any<TransferFence>(), Arg.Any<TransferPackage>(), Arg.Any<CancellationToken>())
            .Returns(call => ValueTask.FromResult(NoeResult<DestinationReceipt>.Success(atCommit
                ? new DestinationReceipt(Id, call.Arg<TransferPackage>().Manifest.PackageDigest) : incorrect)));
        dest.LookupReceiptAsync(Id, Arg.Any<Sha256Digest>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult<DestinationReceipt?>(incorrect));
        await using var provider = await OpenAsync(s => s.AddSingleton(dest));
        var service = Service(provider);
        var prior = await ReachAsync(service, atCommit ? TransferState.DestinationPrepared : TransferState.PackageDurable);
        Assert.Equal(NoeErrorCode.IdempotencyConflict, (await service.AdvanceAsync(Id)).Error!.Code);
        Assert.Equal(prior, await service.GetAsync(Id));
        Assert.Null(await service.LookupReceiptAsync(Id, incorrect.PackageDigest));
        Assert.Equal(TransferState.RolledBack, Ok(await service.AbortAsync(Id, "tampering")).State);
        Assert.False(_agent.IsFrozen(_request.ThreadId));
    }

    [Fact]
    public async Task CrashBeforeSubmissionCanBeProvedUncommittedByTheAnchor()
    {
        var holds = new Holds();
        var proxy = Substitute.For<IAuthorityLog>();
        proxy.CurrentTerm.Returns(AuthorityTerm.New());
        proxy.IsAuthority.Returns(true);
        proxy.SubmitAsync(Arg.Any<AuthoritativeCommand>(), Arg.Any<CancellationToken>())
            .Returns(_ => ValueTask.FromException<CommandResult>(new TimeoutException()));
        await using (var before = await OpenAsync(s => s.AddSingleton(proxy).AddSingleton(holds.Arbiter)))
        {
            var service = Service(before);
            Ok(await service.RequestAsync(_request));
            await Assert.ThrowsAsync<TimeoutException>(() => service.RunAsync(Id).AsTask());
            Assert.Empty(holds.Active);
            Assert.Equal(TransferState.DestinationPrepared, (await service.GetAsync(Id))!.State);
        }
        await using var after = await OpenAsync();
        var recovered = Ok(await Service(after).RecoverTransferAsync(Id));
        Assert.Equal(TransferState.RolledBack, recovered.State);
        Assert.False(_agent.IsFrozen(recovered.ThreadId));
        Assert.False(_agent.IsActivated(Id));
        Assert.Null(await Service(after).LookupReceiptAsync(Id, recovered.PackageDigest!.Value));
        await foreach (var effect in after.GetRequiredService<IExecutionLedger>().ListUnsettledAsync(default))
            Assert.NotEqual($"xfer:{Id}", effect.IntentKey.Value);
    }

    [Fact]
    public async Task OlderTermCannotFreezeOrAbort()
    {
        var log = Substitute.For<IAuthorityLog>();
        log.IsAuthority.Returns(true);
        log.CurrentTerm.Returns(new AuthorityTerm(4));
        var guard = Substitute.For<IAuthorityDispatchGuard>();
        guard.CanDispatch(Arg.Any<IWriteUnit>(), new AuthorityTerm(4)).Returns(true);
        await using var provider = await OpenAsync(s => s.AddSingleton(log).AddSingleton(guard));
        var service = Service(provider);
        var requested = Ok(await service.RequestAsync(_request));
        log.CurrentTerm.Returns(new AuthorityTerm(3));
        Assert.Equal(NoeErrorCode.StaleTerm, (await service.AdvanceAsync(Id)).Error!.Code);
        Assert.Equal(NoeErrorCode.StaleTerm, (await service.AbortAsync(Id, "stale")).Error!.Code);
        Assert.Equal(requested, await service.GetAsync(Id));
        Assert.False(_agent.IsFrozen(_request.ThreadId));
    }

    [Fact]
    public async Task LostPrepareReplyUsesReceiptAndUnsentHandoffOnlyRetriesActivation()
    {
        var dest = Substitute.For<ITransferDestinationAgent>();
        DestinationReceipt? receipt = null;
        dest.PrepareAsync(Arg.Any<TransferFence>(), Arg.Any<TransferPackage>(), Arg.Any<CancellationToken>())
            .Returns(call =>
            {
                receipt = new(Id, call.Arg<TransferPackage>().Manifest.PackageDigest);
                return ValueTask.FromException<NoeResult<DestinationReceipt>>(new TimeoutException());
            });
        dest.LookupReceiptAsync(Id, Arg.Any<Sha256Digest>(), Arg.Any<CancellationToken>())
            .Returns(call => ValueTask.FromResult(call.Arg<Sha256Digest>() == receipt?.PackageDigest ? receipt : null));
        dest.ActivateAsync(Arg.Any<TransferFence>(), Arg.Any<DestinationReceipt>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(NoeResult<HandoffState>.Success(HandoffState.ConfirmedUnsent)),
                ValueTask.FromResult(NoeResult<HandoffState>.Success(HandoffState.Inline)));
        await using var provider = await OpenAsync(s => s.AddSingleton(dest));
        var service = Service(provider);
        var committed = await ReachAsync(service, TransferState.OwnershipCommitted);
        Assert.False((await service.AdvanceAsync(Id)).IsSuccess);
        Assert.Equal(committed, await service.GetAsync(Id));
        Assert.True(_agent.IsFrozen(_request.ThreadId));
        Assert.Equal("PointOfNoReturnPassed", (await service.AbortAsync(Id, "unsafe")).Error!.Message);
        Assert.Equal(TransferState.SourceRetired, Ok(await service.RecoverTransferAsync(Id)).State);
        await dest.Received(1).PrepareAsync(Arg.Any<TransferFence>(), Arg.Any<TransferPackage>(), Arg.Any<CancellationToken>());
        await dest.Received(2).ActivateAsync(Arg.Is<TransferFence>(f => f.Record == committed), receipt!, Arg.Any<CancellationToken>());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ConcurrentReservationIsUniqueAndSamePeerIsInvalid(bool memory)
    {
        await using var provider = await OpenAsync(s =>
        {
            if (memory) s.AddSingleton<ITransferStore, InMemoryTransferStore>();
        });
        var service = Service(provider);
        Assert.Equal(NoeErrorCode.ValidationFailed, (await service.RequestAsync(_request with { ToPeer = _request.FromPeer })).Error!.Code);
        var results = await Task.WhenAll(Enumerable.Range(0, 12).Select(_ => Task.Run(async () =>
            await service.RequestAsync(_request with { TransferId = TransferId.New(), CommandId = CommandId.New() }))));
        var winner = Assert.Single(results, r => r.IsSuccess).Value;
        Assert.All(results.Where(r => !r.IsSuccess), r => Assert.Equal(NoeErrorCode.Conflict, r.Error!.Code));
        Ok(await service.AbortAsync(winner.TransferId, "cancel"));
        Ok(await service.RequestAsync(_request));
    }

    private sealed class Holds
    {
        public ISandboxLifecycleArbiter Arbiter { get; } = Substitute.For<ISandboxLifecycleArbiter>();
        public ConcurrentDictionary<LeaseId, LifecycleHold> Active { get; } = new();
        public ConcurrentQueue<HoldRequest> Requests { get; } = new();

        public Holds(bool refuseDestination = false)
        {
            Arbiter.AcquireHoldAsync(Arg.Any<HoldRequest>(), Arg.Any<CancellationToken>()).Returns(call =>
            {
                var r = call.Arg<HoldRequest>();
                Requests.Enqueue(r);
                if (refuseDestination && r.SandboxId.Value == "destination")
                    return ValueTask.FromResult(NoeResult<LifecycleHold>.Failure(NoeErrorCode.Conflict, "draining"));
                var hold = new LifecycleHold(LeaseId.New(), r.SandboxId, r.Kind, r.OwnerRef, r.AuthorityTerm, DateTimeOffset.UtcNow);
                Assert.True(Active.TryAdd(hold.HoldId, hold));
                return ValueTask.FromResult(NoeResult<LifecycleHold>.Success(hold));
            });
            Arbiter.ReleaseHoldAsync(Arg.Any<LeaseId>(), CancellationToken.None)
                .Returns(call => ValueTask.FromResult(Active.TryRemove(call.Arg<LeaseId>(), out _)));
        }
    }

    [Fact]
    public async Task PartialHoldFailureDoesNotFreezeOrLeak()
    {
        var holds = new Holds(refuseDestination: true);
        await using var provider = await OpenAsync(s => s.AddSingleton(holds.Arbiter));
        var service = Service(provider);
        Ok(await service.RequestAsync(_request));
        Assert.False((await service.RunAsync(Id)).IsSuccess);
        Assert.Empty(holds.Active);
        Assert.False(_agent.IsFrozen(_request.ThreadId));
        Assert.Equal(TransferState.Requested, (await service.GetAsync(Id))!.State);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task VisibleMarkerCannotAdvanceUntilDirectorySyncSucceeds(bool destination)
    {
        var sync = new FaultingSync();
        await using var provider = await WorkspaceAsync(Substitute.For<ITransferDestinationRuntime>(), sync);
        var service = Service(provider);
        var spool = provider.GetRequiredService<TransferSpool>();
        var root = destination ? spool.DestinationPath(Id) : spool.PackagePath(Id);
        var marker = Path.Combine(root, destination ? "prepared.json" : "package.json");
        var before = await ReachAsync(service, destination ? TransferState.PackageDurable : TransferState.SourceFrozen);
        sync.FailOnMarker = marker;
        await Assert.ThrowsAsync<IOException>(() => service.AdvanceAsync(Id).AsTask());
        Assert.True(File.Exists(marker));
        Assert.Equal(before, await service.GetAsync(Id));
        Assert.Equal(destination ? 2 : 1, sync.Failures); // Prepare also attempts immediate receipt lookup.
        if (destination)
            await Assert.ThrowsAsync<IOException>(() => service.LookupReceiptAsync(Id, before.PackageDigest!.Value).AsTask());
        else
            await Assert.ThrowsAsync<IOException>(() => service.AdvanceAsync(Id).AsTask());
        Assert.Equal(before, await service.GetAsync(Id));
        var git = destination ? Path.Combine(root, "worktree", ".git") : Path.Combine(root, "git");
        var child = sync.Synced.IndexOf(git);
        var parent = sync.Synced.IndexOf(root);
        Assert.True(child >= 0 && child < parent);
        Assert.True(parent < sync.Synced.IndexOf(Path.GetDirectoryName(root)!));
        sync.FailOnMarker = null;
        Assert.Equal(destination ? TransferState.DestinationPrepared : TransferState.PackageDurable,
            Ok(await service.AdvanceAsync(Id)).State);
    }

    [Theory]
    [InlineData(TransferState.PackageDurable)]
    [InlineData(TransferState.DestinationPrepared)]
    [InlineData(TransferState.DestinationActivated)]
    public async Task CleanupRequiresParentSyncEvenWhenStagingWasAlreadyDeleted(TransferState stage)
    {
        var sync = new FaultingSync();
        var destination = Substitute.For<ITransferDestinationRuntime>();
        destination.ActivateAsync(Arg.Any<TransferActivation>(), Arg.Any<CancellationToken>()).Returns(true);
        await using var provider = await WorkspaceAsync(destination, sync);
        var service = Service(provider);
        var before = await ReachAsync(service, stage);
        var spool = provider.GetRequiredService<TransferSpool>();
        var path = stage == TransferState.DestinationPrepared ? spool.DestinationPath(Id) : spool.PackagePath(Id);
        Assert.True(Directory.Exists(path));
        var parent = Path.GetDirectoryName(path)!;
        sync.FailDirectory = parent;
        for (int attempt = 1; attempt <= 2; attempt++)
        {
            await Assert.ThrowsAsync<IOException>(() => service.RecoverTransferAsync(Id).AsTask());
            Assert.False(Directory.Exists(path));
            if (stage == TransferState.DestinationPrepared) Assert.True(Directory.Exists(spool.PackagePath(Id)));
            Assert.Equal(attempt, sync.Failures);
            Assert.Equal(before, await service.GetAsync(Id));
        }
        sync.FailDirectory = null;
        sync.Synced.Clear();
        Assert.Equal(stage == TransferState.DestinationActivated ? TransferState.SourceRetired : TransferState.RolledBack,
            Ok(await service.RecoverTransferAsync(Id)).State);
        Assert.Contains(parent, sync.Synced);
    }

    private sealed class FaultingSync : DirectorySync
    {
        public string? FailOnMarker { get; set; }
        public string? FailDirectory { get; set; }
        public int Failures { get; private set; }
        public List<string> Synced { get; } = [];

        public override void SyncDirectory(string directory)
        {
            if (FailDirectory == directory || (Path.GetDirectoryName(FailOnMarker) == directory && File.Exists(FailOnMarker)))
            {
                Failures++;
                throw new IOException("Visible rename without a durable directory entry.");
            }
            base.SyncDirectory(directory);
            Synced.Add(directory);
        }
    }

    private async Task<ServiceProvider> WorkspaceAsync(ITransferDestinationRuntime destination, DirectorySync sync)
    {
        var repo = Directory.CreateDirectory(PathFor("source")).FullName;
        var init = await new GitProcessRunner().RunAsync(repo, ["init", "-b", "main"]);
        Assert.True(init.ExitCode == 0, init.Stderr);
        File.WriteAllText(Path.Combine(repo, "note"), "staged");
        var source = Substitute.For<ITransferSourceRuntime>();
        source.FreezeAdmissionAsync(Arg.Any<TransferFence>(), Arg.Any<CancellationToken>())
            .Returns(NoeResult<bool>.Success(true));
        source.SnapshotAsync(_request, Arg.Any<CancellationToken>())
            .Returns(new FrozenWorkspace(repo, JournalGeneration.New(), [], new("resume"), [], []));
        destination.EnsureAwakeAsync(Arg.Any<TransferFence>(), Arg.Any<CancellationToken>())
            .Returns(new GuestReadiness(new("guest"), GuestReadinessStage.ExecutionReady,
                true, true, true, true, DateTimeOffset.UtcNow));
        return await OpenAsync(s => s.AddSingleton(sync).AddSingleton(source).AddSingleton(destination)
            .AddNoeJournals(o => o.DataDirectory = PathFor("source-data")), workspace: true);
    }

    [Fact]
    public async Task LostActivationReplyRollsForwardAfterRuntimeEditsWithoutReactivation()
    {
        var runtime = Substitute.For<ITransferDestinationRuntime>();
        await using var provider = await WorkspaceAsync(runtime, DirectorySync.Default);
        var service = Service(provider);
        var row = await ReachAsync(service, TransferState.OwnershipCommitted);
        var digest = row.PackageDigest!.Value;
        var root = provider.GetRequiredService<TransferSpool>().DestinationPath(Id);
        var marker = Path.Combine(root, "activated.json");
        var note = Path.Combine(root, "worktree", "note");
        runtime.ActivateAsync(Arg.Any<TransferActivation>(), Arg.Any<CancellationToken>()).Returns(_ =>
        {
            File.WriteAllText(note, "live changes");
            return ValueTask.FromException<bool>(new TimeoutException("Lost after durable activation."));
        });
        await Assert.ThrowsAsync<TimeoutException>(() => service.AdvanceAsync(Id).AsTask());
        Assert.False(File.Exists(marker));
        Assert.Null(await service.LookupReceiptAsync(Id, digest));
        Assert.Equal(row, await service.GetAsync(Id));
        runtime.IsActivatedAsync(Id, row.DestinationEpoch, digest, Arg.Any<CancellationToken>()).Returns(true);
        Assert.Equal(TransferState.SourceRetired, Ok(await service.RecoverTransferAsync(Id)).State);
        Assert.True(File.Exists(marker));
        Assert.Equal("live changes", File.ReadAllText(note));
        await runtime.Received(1).ActivateAsync(Arg.Any<TransferActivation>(), Arg.Any<CancellationToken>());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task EmptyDestinationFallsBackWithOneSealedDigestAndVerifiedJournal(bool abort)
    {
        var repo = Directory.CreateDirectory(PathFor("source")).FullName;
        var runner = new Noe.Git.Runner.GitProcessRunner();
        async Task<string> Git(string root, params string[] args)
        {
            var result = await runner.RunAsync(root, args);
            Assert.True(result.ExitCode == 0, result.Stderr);
            return result.Stdout.TrimEnd('\r', '\n');
        }
        await Git(repo, "init", "-b", "main");
        await Git(repo, "config", "user.name", "K06");
        await Git(repo, "config", "user.email", "transfer@noe.invalid");
        var file = Path.Combine(repo, "tracked");
        File.WriteAllText(file, "base");
        await Git(repo, "add", ".");
        await Git(repo, "-c", "commit.gpgsign=false", "commit", "-m", "base");
        var head = await Git(repo, "rev-parse", "HEAD");
        File.WriteAllText(file, "index");
        await Git(repo, "add", "tracked");
        File.WriteAllText(file, "worktree");
        File.WriteAllText(Path.Combine(repo, "untracked"), "new");

        var holds = new Holds();
        var source = Substitute.For<ITransferSourceRuntime>();
        var dest = Substitute.For<ITransferDestinationRuntime>();
        var events = new List<string>();
        source.FreezeAdmissionAsync(Arg.Is<TransferFence>(f => f.Request == _request && f.ExpectedOwner == InitialOwner), Arg.Any<CancellationToken>()).Returns(_ =>
        {
            Assert.Equal(2, holds.Active.Count);
            events.Add("freeze");
            return ValueTask.FromResult(NoeResult<bool>.Success(true));
        });
        source.CancelCompactionAsync(Arg.Is<TransferFence>(f => f.ExpectedOwner == InitialOwner), Arg.Any<CancellationToken>()).Returns(_ =>
        {
            events.Add("cancel");
            return ValueTask.CompletedTask;
        });
        source.DrainAsync(Arg.Is<TransferFence>(f => f.Request == _request && f.ExpectedOwner == InitialOwner), Arg.Any<CancellationToken>()).Returns(_ =>
        {
            events.Add("drain");
            return ValueTask.CompletedTask;
        });
        dest.EnsureAwakeAsync(Arg.Any<TransferFence>(), Arg.Any<CancellationToken>()).Returns(call =>
        {
            var row = call.Arg<TransferFence>().Record;
            Assert.NotNull(row.PackageDigest);
            events.Add(row.State.ToString());
            return ValueTask.FromResult(new GuestReadiness(new("guest"), GuestReadinessStage.ExecutionReady,
                true, true, true, true, DateTimeOffset.UtcNow));
        });
        TransferActivation? activation = null;
        dest.ActivateAsync(Arg.Any<TransferActivation>(), Arg.Any<CancellationToken>()).Returns(call =>
        {
            activation = call.Arg<TransferActivation>();
            events.Add("activate");
            return ValueTask.FromResult(true);
        });
        source.RetireAsync(Arg.Is<TransferFence>(f => f.ExpectedOwner.OwnerEpoch == new OwnerEpoch(10)), Arg.Any<CancellationToken>()).Returns(_ =>
        {
            events.Add("retire");
            return ValueTask.CompletedTask;
        });
        await using var provider = await OpenAsync(s => s.AddSingleton(holds.Arbiter).AddSingleton(source)
            .AddSingleton(dest).AddNoeJournals(o => o.DataDirectory = PathFor("source-data")), workspace: true);
        var journals = provider.GetRequiredService<ThreadJournalStore>();
        var generation = new JournalGeneration(3);
        var appended = await journals.AppendAsync(_request.ThreadId, generation, _request.FromEpoch, """{"message":"hello"}""");
        var cas = provider.GetRequiredService<AttachmentCasStore>();
        var attachment = await cas.StageAsync(new MemoryStream([1, 2, 3]));
        var history = new ContextHandoff("handoff", _request.ThreadId.Value, HandoffStrategy.FullThreadSummary,
            [new("user", 1, HandoffItemKind.User, "carry this context"), new("secret", 2, HandoffItemKind.User, "omit this", Authorized: false)]);
        source.SnapshotAsync(_request, Arg.Any<CancellationToken>()).Returns(ValueTask.FromResult(
            new FrozenWorkspace(repo, generation, [history], new("resume"), [head], [attachment.Digest])));
        var spool = provider.GetRequiredService<TransferSpool>();
        var service = Service(provider);
        ThreadTransferRecord row;
        if (abort) row = await ReachAsync(service, TransferState.DestinationPrepared);
        else
        {
            Ok(await service.RequestAsync(_request));
            row = Ok(await service.RunAsync(Id));
            Assert.Equal(TransferState.SourceRetired, row.State);
            Assert.Equal(new OwnerEpoch(10), row.DestinationEpoch);
            Assert.Equal(["freeze", "cancel", "drain", "PackageDurable", "OwnershipCommitted", "activate", "retire"], events);
            Assert.Equal(["source", "destination"], holds.Requests.Select(r => r.SandboxId.Value));
        }
        Assert.All(holds.Requests, r => Assert.Equal(HoldKind.Migration, r.Kind));
        Assert.Empty(holds.Active);
        var manifest = Assert.IsType<TransferPackageManifest>(await service.GetManifestAsync(Id));
        Assert.False(manifest.Git.SelfContained);
        Assert.Equal(row.PackageDigest, manifest.PackageDigest);
        var agent = provider.GetRequiredService<ITransferDestinationAgent>();
        var receipt = Assert.IsType<DestinationReceipt>(await agent.LookupReceiptAsync(Id, manifest.PackageDigest, default));
        Assert.True(receipt.UsedFallback);
        var root = spool.DestinationPath(Id);
        var work = Path.Combine(root, "worktree");
        Assert.Equal(head, await Git(work, "rev-parse", "HEAD"));
        Assert.Equal("index", await Git(work, "show", ":tracked"));
        Assert.Equal("worktree", File.ReadAllText(Path.Combine(work, "tracked")));
        Assert.Equal("new", File.ReadAllText(Path.Combine(work, "untracked")));
        var options = new JournalStorageOptions { DataDirectory = root };
        var staged = new ThreadJournalStore(options, new InMemoryJournalReferenceStore());
        var frames = await staged.ReadFramesAsync(row.ThreadId, generation, appended.Reference.ByteEnd);
        Assert.Equal(appended.Frames.Single(), Assert.Single(frames));
        Assert.True((await new AttachmentCasStore(options).VerifyIntegrityAsync(attachment.Digest)).IsValid);
        if (abort)
        {
            // Re-open staging through a fresh participant. Each same-length change leaves
            // prepared.json and the advertised package digest untouched.
            var restarted = ActivatorUtilities.CreateInstance<WorkspaceTransferDestinationAgent>(provider);
            var paths = new[]
            {
                staged.GetJournalPath(row.ThreadId, generation),
                new AttachmentCasStore(options).GetObjectPath(attachment.Digest),
                Path.Combine(work, "tracked"), Path.Combine(work, "untracked")
            };
            foreach (var path in paths)
            {
                var original = File.ReadAllBytes(path);
                var changed = original.ToArray();
                changed[0] ^= 1;
                File.WriteAllBytes(path, changed);
                Assert.Null(await restarted.LookupReceiptAsync(Id, manifest.PackageDigest, default));
                File.WriteAllBytes(path, original);
            }
            Assert.Equal(receipt, await restarted.LookupReceiptAsync(Id, manifest.PackageDigest, default));
            File.Delete(Path.Combine(work, "untracked"));
            Assert.False((await service.AdvanceAsync(Id)).IsSuccess);
            Assert.Equal(row, await service.GetAsync(Id));
            Assert.Null(activation);
            Ok(await service.AbortAsync(Id, "test"));
            Assert.False(Directory.Exists(root));
            await source.Received(1).UnfreezeAsync(Arg.Is<TransferFence>(f => f.Request == _request && f.ExpectedOwner == InitialOwner), Arg.Any<CancellationToken>());
            Assert.Equal("worktree", File.ReadAllText(file));
            Assert.Equal(appended.Frames.Single(), Assert.Single(await journals.ReadFramesAsync(row.ThreadId, generation)));
        }
        else
        {
            Assert.NotNull(activation);
            Assert.Equal(appended.Reference, activation.Journal);
            Assert.Equal(HandoffState.Inline, activation.Handoff.State);
            Assert.Equal(row.DestinationEpoch, activation.Handoff.OwnerEpoch);
            Assert.Contains("carry this context", activation.Handoff.Payload);
            Assert.DoesNotContain("omit this", activation.Handoff.Payload);
            Assert.Equal(manifest.Session.HandoffDigest, activation.Handoff.PayloadDigest);
        }
        Assert.False(Directory.Exists(spool.PackagePath(Id)));
    }
}
