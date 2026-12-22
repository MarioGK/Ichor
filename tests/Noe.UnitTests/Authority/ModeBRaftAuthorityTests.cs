using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Text.Json;
using DotNext.Net.Cluster.Consensus.Raft;
using DotNext.Net.Cluster.Consensus.Raft.StateMachine;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Authority;
using Noe.Authority.ModeB;
using Noe.Contracts.Mesh;
using Noe.Contracts.Policy;
using Noe.Contracts.Queues;
using Noe.Data.Writers;
using Noe.Ledger;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.UnitTests.Authority;

public sealed class ModeBRaftAuthorityTests
{
    private sealed class CustomNotifier : ICommitNotifier
    {
        private readonly CommitNotifier _inner = new();

        public void Publish(ReadOnlySpan<TopicKey> topics, long commitSeq) => _inner.Publish(topics, commitSeq);
        public ValueTask<long> WaitAsync(TopicSet topics, long afterSeq, CancellationToken ct) =>
            _inner.WaitAsync(topics, afterSeq, ct);
    }

    [Fact]
    public async Task Custom_commit_notifier_shares_a_single_sequence_across_sqlite_and_raft()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var ct = timeout.Token;
        var root = Directory.CreateTempSubdirectory("noe-notifier-");
        try
        {
            var notifier = new CustomNotifier();
            var other = new TopicKey("queue:other");
            var topics = TopicSet.From(other, new TopicKey("authority:log"));
            await using var writer = new MainSqliteWriterActor(Path.Combine(root.FullName, "noe.db"), notifier);
            var directory = root.CreateSubdirectory("raft");
            await using var machine = new NoeRaftStateMachine(directory.CreateSubdirectory("snapshots"), 100, notifier, null, null);
            await using var wal = new WriteAheadLog(new() { Location = directory.FullName }, machine);
            await wal.InitializeAsync(ct);

            long sequence = 0;
            for (int i = 1; i <= 3; i++)
            {
                await writer.ExecuteAsync((unit, _) =>
                {
                    unit.RegisterPostCommitTopic(other);
                    return ValueTask.FromResult(true);
                }, ct);
                Assert.Equal(sequence + 1, await notifier.WaitAsync(topics, sequence, ct));
                sequence++;
                var wake = notifier.WaitAsync(topics, sequence, ct);
                var bytes = NoeRaftStateMachine.Encode(new("anchor"), Command(i), i);
                long index = await wal.AppendAsync(new BinaryLogEntry { Term = 1, Content = bytes }, ct);
                await wal.CommitAsync(index, ct);
                await wal.WaitForApplyAsync(index, ct);
                Assert.Equal(sequence + 1, await wake);
                sequence++;
            }
        }
        finally
        {
            root.Delete(recursive: true);
        }
    }

    [Fact]
    public void Membership_requires_three_or_five_distinct_voters_and_never_allows_sandboxes()
    {
        var voters = Enumerable.Range(1, 5).Select(i => new QuorumVoter(PeerId.New(),
            new IPEndPoint(IPAddress.Loopback, 8000 + i), NodeRole.Worker, i != 3)).ToArray();
        var options = new QuorumAuthorityOptions(voters[0].PeerId, voters, "voter");
        options.Validate();
        (options with { Voters = voters[..3] }).Validate();
        foreach (int count in new[] { 0, 1, 2, 4 })
            Assert.Throws<ArgumentException>(() => (options with { Voters = voters[..count] }).Validate());

        foreach (var invalid in new[]
        {
            voters[2] with { Role = NodeRole.Sandbox },
            voters[2] with { PeerId = voters[0].PeerId },
            voters[2] with { EndPoint = voters[1].EndPoint }
        })
            Assert.Throws<ArgumentException>(() => (options with { Voters = [voters[0], voters[1], invalid] }).Validate());
        Assert.Throws<ArgumentException>(() => (options with { LocalPeerId = PeerId.New() }).Validate());
    }

    [Fact]
    public async Task Majority_applies_once_streams_replay_and_live_and_refuses_minority_operations()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(12));
        var ct = timeout.Token;
        await using var cluster = new Cluster();
        await cluster.StartAsync(ct);
        var leader = await cluster.ElectAsync(ct);
        var term = leader.Log.CurrentTerm;
        Assert.Equal(AuthorityMode.Quorum, leader.Log.Mode);
        Assert.True(await leader.Log.EnsureReadIndexAsync(term, ct));
        Assert.False(await leader.Log.EnsureReadIndexAsync(new AuthorityTerm(term.Value - 1), ct));

        var other = new TopicKey("queue:other");
        leader.Notifier.Publish([other], 100);
        var wake = leader.Notifier.WaitAsync(TopicSet.From(other, new TopicKey("authority:log")), 100, ct);
        var first = Command(1);
        var one = await CommitAsync(leader, first, ct);
        long firstSequence = await wake;
        Assert.True(firstSequence > 100);
        Assert.True(one.Index < 100);
        foreach (var voter in cluster.Voters)
        {
            await voter.AssertAppliedAsync(one, 0, ct);
            Assert.Equal(leader.Log.LocalPeerId, voter.Log.LeaderPeerId);
            if (voter == leader)
                continue;
            Assert.False(await voter.Log.EnsureReadIndexAsync(term, ct));
            Assert.Equal(CommandStatus.PendingAuthority, (await voter.Log.SubmitAsync(first, ct)).Status);
        }

        var witness = cluster.Voters[2];
        Assert.False(witness.Log.IsAuthority);
        await using var stream = witness.Log.FollowAsync(0, ct).GetAsyncEnumerator();
        Assert.True(await stream.MoveNextAsync());
        AssertSameCommit(one, stream.Current);
        var next = stream.MoveNextAsync().AsTask();
        Assert.False(next.IsCompleted);
        var retry = await leader.Log.SubmitAsync(first, ct);
        Assert.Equal(one, retry.Commit);
        var conflict = await leader.Log.SubmitAsync(Command(2) with { CommandId = first.CommandId }, ct);
        Assert.Equal(CommandStatus.Rejected, conflict.Status);
        Assert.Equal(NoeErrorCode.IdempotencyConflict, conflict.Error?.Code);

        var second = Command(2);
        var simultaneous = await Task.WhenAll(Enumerable.Range(0, 4)
            .Select(_ => leader.Log.SubmitAsync(second, ct).AsTask()));
        var two = Assert.IsType<CommittedCommand>(simultaneous[0].Commit);
        Assert.All(simultaneous, result => Assert.Equal(two, result.Commit));
        Assert.Equal(one.Index + 1, two.Index);
        long secondSequence = await leader.Notifier.WaitAsync(AuthorityTopics, firstSequence, ct);
        Assert.True(await next);
        AssertSameCommit(two, stream.Current);
        foreach (var voter in cluster.Voters)
            await voter.AssertAppliedAsync(two, one.Index, ct);

        leader.Log.IsQuarantined = true;
        Assert.False(leader.Log.IsAuthority);
        Assert.False(await leader.Log.EnsureReadIndexAsync(term, ct));
        Assert.Equal(CommandStatus.PendingAuthority, (await leader.Log.SubmitAsync(first, ct)).Status);
        leader.Log.IsQuarantined = false;
        Assert.True(leader.Log.IsAuthority);

        var waiting = stream.MoveNextAsync().AsTask();
        await Task.WhenAll(cluster.Voters.Where(v => v != leader).Select(v => v.Log.StopAsync(ct)));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => waiting);
        // Exercise the last leader immediately, before its local leadership token necessarily expires.
        using var minority = CancellationTokenSource.CreateLinkedTokenSource(ct);
        minority.CancelAfter(TimeSpan.FromSeconds(3));
        Assert.Equal(CommandStatus.PendingAuthority, (await leader.Log.SubmitAsync(Command(3), minority.Token)).Status);
        Assert.False(await leader.Log.EnsureReadIndexAsync(term, minority.Token));
        Assert.Equal(CommandStatus.PendingAuthority, (await leader.Log.SubmitAsync(first, minority.Token)).Status);
        Assert.False(minority.IsCancellationRequested);
        var unpublished = leader.Notifier.WaitAsync(AuthorityTopics, secondSequence, minority.Token).AsTask();
        Assert.False(unpublished.IsCompleted);
        minority.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => unpublished);
    }

    [Fact]
    public async Task Witness_elects_successor_and_resumed_old_leader_cannot_dispatch_a_paused_intent()
    {
        // About 2 s alone, up to 10 s when the full suite takes the CPU.
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var ct = timeout.Token;
        await using var cluster = new Cluster(snapshotInterval: 2);
        await cluster.StartAsync(ct);
        var old = await cluster.ElectAsync(ct);
        var oldTerm = old.Log.CurrentTerm;
        var first = await CommitAsync(old, Command(1), ct);
        foreach (var voter in cluster.Voters)
            await voter.AssertAppliedAsync(first, 0, ct);

        var intent = new EffectIntent(IntentKey.New(), "merge", ProjectId.New(), "{}", "paused");
        var paused = await old.Ledger.PlanAsync(intent, ct);
        Assert.Equal(oldTerm, paused.PlannedTerm);
        await old.DisposeAsync();

        var successor = await cluster.ElectAsync(ct);
        Assert.NotSame(old, successor);
        Assert.NotSame(cluster.Voters[2], successor);
        var newTerm = successor.Log.CurrentTerm;
        Assert.True(newTerm > oldTerm);
        Assert.True(await successor.Log.EnsureReadIndexAsync(newTerm, ct));
        Assert.False(await successor.Log.EnsureReadIndexAsync(oldTerm, ct));
        var second = await CommitAsync(successor, Command(2), ct);
        await cluster.Voters[2].AssertAppliedAsync(second, first.Index, ct);
        // A busy machine can miss one leadership check; PendingAuthority asks the caller to submit the same command again.
        var repeated = await successor.Log.SubmitAsync(first.Command, ct);
        while (repeated.Status == CommandStatus.PendingAuthority)
        {
            await Task.Delay(20, ct);
            repeated = await successor.Log.SubmitAsync(first.Command, ct);
        }
        AssertSameCommit(first, repeated.Commit!);
        // Finalize a snapshot beyond the stopped node's last entry, then leave a WAL tail.
        var third = await CommitAsync(successor, Command(3), ct);
        await cluster.Voters[2].AssertAppliedAsync(third, second.Index, ct);

        var current = await successor.Ledger.PlanAsync(intent, ct);
        var dispatched = await successor.Ledger.MarkDispatchedAsync(current.EffectId, newTerm, ct);
        Assert.Equal(EffectState.Dispatched, dispatched.EffectState);

        // Resume the old dispatch with the original WAL, ledger, effect ID and captured term.
        var resumed = await cluster.RestartAsync(old, ct);
        await resumed.AssertAppliedAsync(first, 0, ct);
        await resumed.AssertAppliedAsync(second, first.Index, ct);
        await resumed.AssertAppliedAsync(third, second.Index, ct);
        Assert.Equal(newTerm, resumed.Log.CurrentTerm);
        Assert.Equal(successor.Log.LocalPeerId, resumed.Log.LeaderPeerId);
        Assert.False(resumed.Log.IsAuthority);
        Assert.False(await resumed.Log.EnsureReadIndexAsync(oldTerm, ct));
        Assert.False(await resumed.Log.EnsureReadIndexAsync(newTerm, ct));
        await Assert.ThrowsAsync<StaleAuthorityTermException>(() =>
            resumed.Ledger.MarkDispatchedAsync(paused.EffectId, oldTerm, ct).AsTask());
        Assert.Equal(EffectState.Planned, (await resumed.Sqlite.GetEffectAsync(paused.EffectId, ct)).EffectState);
    }

    [Fact]
    public async Task Snapshot_plus_WAL_tail_preserve_order_and_dedupe_after_cold_restart()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var ct = timeout.Token;
        await using var cluster = new Cluster(snapshotInterval: 2);
        await cluster.StartAsync(ct);
        var original = await cluster.ElectAsync(ct);
        var commits = new List<CommittedCommand>();
        for (int i = 1; i <= 3; i++)
        {
            // Cross a snapshot chunk boundary and retain the exact submitted JSON bytes.
            var command = Command(i);
            if (i == 2)
                command = command with { Kind = "xfer.commit" };
            if (i == 1)
            {
                string raw = $$"""{"text": "{{new string('x', 70000)}}", "symbol": "<"}""";
                command = command with { Payload = JsonElement.Parse(raw), PayloadDigest = Sha256Digest.Compute(raw) };
            }
            var commit = await CommitAsync(original, command, ct);
            foreach (var voter in cluster.Voters)
                await voter.AssertAppliedAsync(commit, commits.LastOrDefault()?.Index ?? 0, ct);
            commits.Add(commit);
        }

        foreach (var voter in cluster.Voters)
        {
            while (voter.Projection.Applied.Count < commits.Count || voter.Log.AppliedProjectionIndex < commits[^1].Index)
                await Task.Delay(5, ct);
            Assert.Equal(commits.Select(c => c.Index), voter.Projection.Applied);
            Assert.Equal(commits[^1].Index, voter.Log.AppliedProjectionIndex);
        }
        await Task.WhenAll(cluster.Voters.Select(v => v.DisposeAsync().AsTask()));
        foreach (var voter in cluster.Voters)
            Assert.NotEmpty(Directory.GetFiles(Path.Combine(voter.Options.WalDirectory, "snapshots"), "*-*"));
        var changed = original.Options with { LocalPeerId = cluster.Voters[2].Options.LocalPeerId };
        await using (var wrong = new QuorumAuthorityLog(changed))
            await Assert.ThrowsAsync<InvalidDataException>(() => wrong.StartAsync(ct));

        await Task.WhenAll(cluster.Voters.ToArray().Select(v => cluster.RestartAsync(v, ct)));
        foreach (var voter in cluster.Voters)
        {
            await using var reader = voter.Log.FollowAsync(0, ct).GetAsyncEnumerator();
            foreach (var commit in commits)
            {
                Assert.True(await reader.MoveNextAsync());
                AssertSameCommit(commit, reader.Current);
            }
            await voter.Log.CatchUpProjectionsAsync(ct);
            Assert.True(voter.Log.ProjectionsReady);
            Assert.Equal(commits[^1].Index, voter.Log.AppliedProjectionIndex);
            Assert.Equal(commits.Select(c => c.Index), voter.Projection.Applied);
        }
        var leader = await cluster.ElectAsync(ct);
        Assert.True(leader.Log.CurrentTerm > commits[^1].Term);
        foreach (var commit in commits)
            AssertSameCommit(commit, (await leader.Log.SubmitAsync(commit.Command, ct)).Commit!);
        var conflict = await leader.Log.SubmitAsync(Command(9) with { CommandId = commits[0].Command.CommandId }, ct);
        Assert.Equal(NoeErrorCode.IdempotencyConflict, conflict.Error?.Code);
        var next = await CommitAsync(leader, Command(4), ct);
        Assert.True(next.Index > commits[^1].Index);
    }

    [Theory]
    [InlineData("manual")]
    [InlineData("database")]
    [InlineData("marker")]
    [InlineData("corrupt-marker")]
    public async Task Restarted_voter_loads_quarantine_before_leadership(string source)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(12));
        var ct = timeout.Token;
        await using var cluster = new Cluster();
        await cluster.StartAsync(ct);
        var old = await cluster.ElectAsync(ct);
        if (source == "manual")
            old.Log.IsQuarantined = true;
        else if (source == "database")
            await old.Writer.ExecuteAsync((unit, _) =>
            {
                using var command = unit.Connection.CreateCommand();
                command.Transaction = unit.Transaction;
                command.CommandText = """
                    CREATE TABLE IF NOT EXISTS authority_local_state(key TEXT PRIMARY KEY, value TEXT NOT NULL);
                    INSERT OR REPLACE INTO authority_local_state VALUES ('quarantined','true');
                    """;
                return ValueTask.FromResult(command.ExecuteNonQuery());
            }, ct);
        else
            await File.WriteAllTextAsync(Path.Combine(old.Options.WalDirectory, "quarantine.json"),
                source == "marker" ? """{"quarantined":true}""" : "{", ct);

        await old.DisposeAsync();
        var resumed = await cluster.RestartAsync(old, ct);
        Assert.True(resumed.Log.IsQuarantined);
        if (source != "manual")
        {
            resumed.Log.IsQuarantined = false;
            Assert.True(resumed.Log.IsQuarantined);
        }
        Assert.NotSame(resumed, await cluster.ElectAsync(ct));
        Assert.False(resumed.Log.IsAuthority);
        Assert.False(await resumed.Log.EnsureReadIndexAsync(resumed.Log.CurrentTerm, ct));
        Assert.Equal(CommandStatus.PendingAuthority, (await resumed.Log.SubmitAsync(Command(1), ct)).Status);
    }

    [Fact]
    public async Task Quorum_ledger_rejects_delayed_authorizations_and_settlements_after_retry()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var ct = timeout.Token;
        await using var cluster = new Cluster();
        await cluster.StartAsync(ct);
        var leader = await cluster.ElectAsync(ct);
        Assert.Same(leader.Ledger, leader.Get<IAttemptSettlement>());
        await AttemptFencing.AssertPinnedAsync(leader.Ledger, leader.Sqlite, leader.Log.CurrentTerm, ct);
    }

    [Fact]
    public async Task Concrete_dispatch_and_wrapped_retry_require_a_majority_even_with_a_valid_local_ticket()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var ct = timeout.Token;
        // Keep the local guard open to isolate the majority check from election timing.
        await using var cluster = new Cluster(assumeLocalTicket: true);
        await cluster.StartAsync(ct);
        var leader = await cluster.ElectAsync(ct);
        var term = leader.Log.CurrentTerm;
        var planner = Assert.IsAssignableFrom<ITransactionalEffectPlanner>(leader.Ledger);
        var retries = Assert.IsAssignableFrom<IDispatchRetryAuthorizer>(leader.Ledger);
        var calls = Assert.IsAssignableFrom<IRunScopedCallLedger>(leader.Ledger);
        Assert.Same(planner, leader.Get<ITransactionalEffectPlanner>());
        Assert.Same(retries, leader.Get<IDispatchRetryAuthorizer>());
        Assert.Same(calls, leader.Get<IRunScopedCallLedger>());
        Assert.Same(leader.Log, leader.Get<IAsyncAuthorityDispatchGuard>());
        var plan = await leader.Writer.ExecuteAsync((unit, _) =>
            ValueTask.FromResult(planner.Plan(unit, new(IntentKey.New(), "delete", default, "{}", ""))), ct);
        Assert.Equal(plan, await leader.Sqlite.GetEffectAsync(plan.EffectId, ct));
        var run = HandlerRunId.New();
        var validation = new StoredValidation("delete", Sha256Digest.New(), Sha256Digest.New(), Sha256Digest.New(), Sha256Digest.New());
        var call = await calls.BeginCallAsync(run, "step", "item", validation, false, ct);
        Assert.Equal(CallIdentity.Create(run, "step", "item"), call.Identity);
        Assert.Equal(run.Value, await leader.Writer.ExecuteAsync((unit, _) =>
        {
            using var query = unit.Connection.CreateCommand();
            query.Transaction = unit.Transaction;
            query.CommandText = "SELECT handler_run_id FROM handler_calls";
            return ValueTask.FromResult((string)query.ExecuteScalar()!);
        }, ct));

        await leader.Sqlite.MarkDispatchedAsync(plan.EffectId, term, ct);
        await leader.Ledger.MarkOutcomeUnknownAsync(plan.EffectId, "timeout", ct);
        var second = await retries.AuthorizeDispatchRetryAsync(plan.EffectId, term, ct);
        Assert.Equal(2, second.Attempts);
        var unknown = await leader.Get<IAttemptSettlement>().MarkOutcomeUnknownAsync(plan.EffectId, "timeout", second.Attempts, ct);
        var paused = await leader.Ledger.PlanAsync(new(IntentKey.New(), "delete", default, "{}", ""), ct);

        await Task.WhenAll(cluster.Voters.Where(v => v != leader).Select(v => v.Log.StopAsync(ct)));
        await Assert.ThrowsAsync<StaleAuthorityTermException>(() =>
            leader.Sqlite.MarkDispatchedAsync(paused.EffectId, term, ct).AsTask());
        await Assert.ThrowsAsync<StaleAuthorityTermException>(() =>
            retries.AuthorizeDispatchRetryAsync(plan.EffectId, term, ct).AsTask());
        await Assert.ThrowsAsync<StaleAuthorityTermException>(() =>
            retries.AuthorizeDispatchRetryAsync(plan.EffectId, unknown.Attempts, term, ct).AsTask());
        Assert.Equal(paused, await leader.Sqlite.GetEffectAsync(paused.EffectId, ct));
        Assert.Equal(unknown, await leader.Sqlite.GetEffectAsync(plan.EffectId, ct));
    }

    [Fact]
    public async Task Failed_projection_fences_a_committed_raft_leader_until_catch_up()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(12));
        var ct = timeout.Token;
        await using var cluster = new Cluster();
        await cluster.StartAsync(ct);
        var leader = await cluster.ElectAsync(ct);
        var term = leader.Log.CurrentTerm;
        var plan = await leader.Ledger.PlanAsync(new(IntentKey.New(), "merge", default, "{}", ""), ct);
        var command = Command(1) with { Kind = "xfer.commit" };
        leader.Projection.Fail = true;
        Assert.Equal(CommandStatus.PendingAuthority, (await leader.Log.SubmitAsync(command, ct)).Status);
        Assert.IsType<IOException>(leader.Log.ProjectionFailure);
        Assert.False(leader.Log.ProjectionsReady);
        Assert.False(leader.Log.IsAuthority);
        Assert.False(await leader.Log.EnsureReadIndexAsync(term, ct));
        await Assert.ThrowsAsync<StaleAuthorityTermException>(() =>
            leader.Sqlite.MarkDispatchedAsync(plan.EffectId, term, ct).AsTask());
        leader.Projection.Fail = false;
        await leader.Log.CatchUpProjectionsAsync(ct);
        Assert.True(leader.Log.IsAuthority);
        Assert.Null(leader.Log.ProjectionFailure);
        var commit = await CommitAsync(leader, command, ct);
        Assert.Equal(commit.Index, leader.Log.AppliedProjectionIndex);
        Assert.Equal(commit.Index, Assert.Single(leader.Projection.Applied));
    }

    [Fact]
    public async Task Mismatched_payload_digest_and_invalid_ownership_are_rejected_before_proposal()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(12));
        var ct = timeout.Token;
        await using var cluster = new Cluster();
        await cluster.StartAsync(ct);
        var leader = await cluster.ElectAsync(ct);
        var first = await CommitAsync(leader, Command(1), ct);
        var wrongDigest = Sha256Digest.Compute("wrong");

        AuthoritativeCommand[] invalid =
        [
            Command(2) with { PayloadDigest = wrongDigest },
            Command(2) with { PayloadDigest = default },
            Command(2) with { CommandId = first.Command.CommandId, PayloadDigest = wrongDigest },
            Command(2) with { Ownership = new ThreadOwnership(default, PeerId.New(), OwnerEpoch.New()) },
            Command(2) with { Ownership = new ThreadOwnership(ThreadId.New(), default, OwnerEpoch.New()) }
        ];

        foreach (var command in invalid)
        {
            var result = await leader.Log.SubmitAsync(command, ct);
            Assert.Equal(CommandStatus.Rejected, result.Status);
            Assert.Equal(NoeErrorCode.ValidationFailed, result.Error?.Code);
        }

        // None of the invalid commands were proposed or committed to the Raft log.
        var second = await CommitAsync(leader, Command(2), ct);
        Assert.Equal(first.Index + 1, second.Index);
    }

    [Fact]
    public async Task Duplicate_command_id_with_same_digest_but_different_kind_or_ownership_is_rejected()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(12));
        var ct = timeout.Token;
        await using var cluster = new Cluster();
        await cluster.StartAsync(ct);
        var leader = await cluster.ElectAsync(ct);
        var first = await CommitAsync(leader, Command(1), ct);
        var owner = first.Command.Ownership!;

        var retry = await leader.Log.SubmitAsync(first.Command, ct);
        Assert.Equal(CommandStatus.Committed, retry.Status);
        AssertSameCommit(first, Assert.IsType<CommittedCommand>(retry.Commit));

        AuthoritativeCommand[] conflicts =
        [
            first.Command with { Kind = "other" },
            first.Command with { Ownership = owner with { ThreadId = ThreadId.New() } },
            first.Command with { Ownership = owner with { OwnerPeerId = PeerId.New() } },
            first.Command with { Ownership = owner with { OwnerEpoch = owner.OwnerEpoch.Next() } },
            first.Command with { Ownership = null }
        ];

        foreach (var conflict in conflicts)
        {
            var result = await leader.Log.SubmitAsync(conflict, ct);
            Assert.Equal(CommandStatus.Rejected, result.Status);
            Assert.Equal(NoeErrorCode.IdempotencyConflict, result.Error?.Code);
        }

        var second = await CommitAsync(leader, Command(2), ct);
        Assert.Equal(first.Index + 1, second.Index);
    }

    [Fact]
    public async Task Corrupted_snapshot_payload_digest_is_rejected_on_restore()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(12));
        var ct = timeout.Token;
        await using var cluster = new Cluster(snapshotInterval: 2);
        await cluster.StartAsync(ct);
        var leader = await cluster.ElectAsync(ct);
        var commits = new List<CommittedCommand>();
        for (int i = 1; i <= 3; i++)
        {
            var commit = await CommitAsync(leader, Command(i), ct);
            foreach (var voter in cluster.Voters)
                await voter.AssertAppliedAsync(commit, commits.LastOrDefault()?.Index ?? 0, ct);
            commits.Add(commit);
        }
        var first = commits[0];

        await Task.WhenAll(cluster.Voters.Select(v => v.DisposeAsync().AsTask()));
        var target = cluster.Voters[0];
        var snapshotPath = Directory.GetFiles(Path.Combine(target.Options.WalDirectory, "snapshots"), "*-*")
            .OrderByDescending(File.GetLastWriteTimeUtc)
            .First();
        string originalJson = await File.ReadAllTextAsync(snapshotPath, ct);
        string tamperedDigest = Sha256Digest.Compute("tampered").Value;
        string tamperedJson = originalJson.Replace(first.Command.PayloadDigest.Value, tamperedDigest, StringComparison.Ordinal);
        Assert.NotEqual(originalJson, tamperedJson);
        await File.WriteAllTextAsync(snapshotPath, tamperedJson, ct);

        var error = await Assert.ThrowsAsync<InvalidDataException>(() => cluster.RestartAsync(target, ct));
        Assert.Contains("payload digest", error.Message, StringComparison.OrdinalIgnoreCase);

        var notifier = new CommitNotifier();
        notifier.Publish([new TopicKey("queue:other")], 100);
        await using var state = new NoeRaftStateMachine(new FileInfo(snapshotPath).Directory!, 2, notifier, null, null);
        await Assert.ThrowsAsync<InvalidDataException>(() => state.RestoreAsync(ct).AsTask());
        Assert.True(state.ProjectionsReady);
        Assert.Equal(100, notifier.CurrentSequence);
        await File.WriteAllTextAsync(snapshotPath, originalJson, ct);
        await state.RestoreAsync(ct);
        Assert.True(state.ProjectionsReady);
        Assert.Equal(101, await notifier.WaitAsync(AuthorityTopics, 100, ct));
        Assert.Equal(commits[1].Index, state.AppliedProjectionIndex);
    }

    [Fact]
    public async Task Corrupted_wal_entry_payload_digest_is_rejected_on_replay()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(12));
        var ct = timeout.Token;
        await using var cluster = new Cluster(snapshotInterval: 1024);
        await cluster.StartAsync(ct);
        var leader = await cluster.ElectAsync(ct);
        var first = await CommitAsync(leader, Command(1), ct);
        foreach (var voter in cluster.Voters)
            await voter.AssertAppliedAsync(first, 0, ct);

        var term = leader.Log.CurrentTerm.Value;
        var leaderPeerId = leader.Log.LocalPeerId;
        await Task.WhenAll(cluster.Voters.Select(v => v.DisposeAsync().AsTask()));
        var target = cluster.Voters[0];

        var tampered = Command(2) with { PayloadDigest = Sha256Digest.Compute("tampered") };
        var bytes = JsonSerializer.SerializeToUtf8Bytes(new
        {
            holderPeerId = leaderPeerId,
            command = new
            {
                commandId = tampered.CommandId,
                kind = tampered.Kind,
                payloadDigest = tampered.PayloadDigest,
                payload = tampered.Payload.GetRawText(),
                ownership = tampered.Ownership
            },
            committedAtMs = first.CommittedAtMs + 1
        }, NoeJsonConventions.Options);

        await using (var wal = new WriteAheadLog(new() { Location = target.Options.WalDirectory },
            IStateMachine.CreateNoOp(long.MaxValue)))
        {
            await wal.InitializeAsync(ct);
            long index = await wal.AppendAsync(new BinaryLogEntry { Term = term, Content = bytes }, ct);
            await wal.CommitAsync(index, ct);
            await wal.WaitForApplyAsync(index, ct);
        }

        var error = await Assert.ThrowsAnyAsync<Exception>(() => cluster.RestartAsync(target, ct));
        var invalid = error as InvalidDataException;
        for (var current = error; invalid is null && current is not null; current = current.InnerException)
            invalid = current as InvalidDataException;
        Assert.NotNull(invalid);
        Assert.Contains("payload digest", invalid.Message, StringComparison.OrdinalIgnoreCase);
    }

    private static readonly TopicSet AuthorityTopics = TopicSet.From(new TopicKey("authority:log"));

    private static AuthoritativeCommand Command(int number)
    {
        var payload = JsonSerializer.SerializeToElement(new { number });
        return new(CommandId.New(), "test", Sha256Digest.Compute(payload.GetRawText()), payload,
            new ThreadOwnership(ThreadId.New(), PeerId.New(), OwnerEpoch.New()));
    }

    private static async Task<CommittedCommand> CommitAsync(Voter leader, AuthoritativeCommand command, CancellationToken ct)
    {
        var result = await leader.Log.SubmitAsync(command, ct);
        Assert.Equal(CommandStatus.Committed, result.Status);
        var commit = Assert.IsType<CommittedCommand>(result.Commit);
        Assert.Equal(leader.Log.CurrentTerm, commit.Term);
        Assert.Equal(leader.Log.LocalPeerId, commit.AuthorityPeerId);
        Assert.True(commit.CommittedAtMs > 0);
        Assert.Equal(command.CommandId, commit.Command.CommandId);
        Assert.Equal(command.Payload.GetRawText(), commit.Command.Payload.GetRawText());
        Assert.Equal(command.Ownership, commit.Command.Ownership);
        return commit;
    }

    private static void AssertSameCommit(CommittedCommand expected, CommittedCommand actual)
    {
        Assert.Equal(expected.Command.Payload.GetRawText(), actual.Command.Payload.GetRawText());
        Assert.Equal(expected.Command, actual.Command with { Payload = expected.Command.Payload });
        Assert.Equal(expected.Index, actual.Index);
        Assert.Equal(expected.Term, actual.Term);
        Assert.Equal(expected.AuthorityPeerId, actual.AuthorityPeerId);
        Assert.Equal(expected.CommittedAtMs, actual.CommittedAtMs);
    }

    private sealed class TestProjection : IAuthorityEntryProjectionHook
    {
        public ConcurrentQueue<long> Applied { get; } = new();
        public bool Fail { get; set; }

        public ValueTask ApplyAsync(IWriteUnit unit, CommittedCommand entry, CancellationToken ct)
        {
            if (Fail)
                throw new IOException("projection offline");
            using var command = unit.Connection.CreateCommand();
            command.Transaction = unit.Transaction;
            command.CommandText = """
                CREATE TABLE IF NOT EXISTS projected(log_index INTEGER PRIMARY KEY);
                INSERT OR IGNORE INTO projected VALUES ($index);
                """;
            var index = command.CreateParameter();
            index.ParameterName = "$index";
            index.Value = entry.Index;
            command.Parameters.Add(index);
            command.ExecuteNonQuery();
            Applied.Enqueue(entry.Index);
            return ValueTask.CompletedTask;
        }
    }

    private sealed class Voter(QuorumAuthorityOptions options, bool assumeLocalTicket = false) : IAsyncDisposable
    {
        private readonly ServiceProvider _services = BuildProvider(options, assumeLocalTicket);

        private static ServiceProvider BuildProvider(QuorumAuthorityOptions options, bool assumeLocalTicket)
        {
            var services = new ServiceCollection()
                .AddNoeSqliteWriters(options.WalDirectory).AddNoeLedger().AddNoeAuthorityModeB(options)
                .AddSingleton<IAuthorityEntryProjectionHook, TestProjection>();
            if (assumeLocalTicket)
                services.AddSingleton<Func<IWriteUnit, AuthorityTerm, bool>>((_, _) => true);
            return services.BuildServiceProvider();
        }

        public T Get<T>() where T : notnull => _services.GetRequiredService<T>();
        public TestProjection Projection => (TestProjection)_services.GetRequiredService<IAuthorityEntryProjectionHook>();
        public ISqliteWriteExecutor Writer => _services.GetRequiredService<ISqliteWriteExecutor>();
        public QuorumAuthorityOptions Options => options;
        public QuorumAuthorityLog Log => _services.GetRequiredService<QuorumAuthorityLog>();
        public ICommitNotifier Notifier => _services.GetRequiredService<ICommitNotifier>();
        public IExecutionLedger Ledger => _services.GetRequiredService<IExecutionLedger>();
        public SqliteExecutionLedger Sqlite => _services.GetRequiredService<SqliteExecutionLedger>();
        public bool Stopped { get; private set; }

        public async Task StartAsync(CancellationToken ct)
        {
            foreach (var service in _services.GetServices<IHostedService>())
                await service.StartAsync(ct);
            Assert.Same(Log, _services.GetRequiredService<IAuthorityLog>());
        }

        public async Task AssertAppliedAsync(CommittedCommand expected, long afterIndex, CancellationToken ct)
        {
            // One snapshot publication can cover several historical entries.
            Assert.True(await Notifier.WaitAsync(AuthorityTopics, 0, ct) > 0);
            await using var reader = Log.FollowAsync(afterIndex, ct).GetAsyncEnumerator();
            Assert.True(await reader.MoveNextAsync());
            AssertSameCommit(expected, reader.Current);
        }

        public ValueTask DisposeAsync()
        {
            Stopped = true;
            return _services.DisposeAsync();
        }
    }

    private sealed class Cluster : IAsyncDisposable
    {
        private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("noe-mode-b-");
        public Voter[] Voters { get; }

        public Cluster(int snapshotInterval = 1024, bool assumeLocalTicket = false)
        {
            using var first = new TcpListener(IPAddress.Loopback, 0);
            using var second = new TcpListener(IPAddress.Loopback, 0);
            using var witness = new TcpListener(IPAddress.Loopback, 0);
            first.Start();
            second.Start();
            witness.Start();
            QuorumVoter[] peers =
            [
                new(new("anchor"), (IPEndPoint)first.LocalEndpoint, NodeRole.Anchor, true),
                new(new("desktop"), (IPEndPoint)second.LocalEndpoint, NodeRole.Desktop, true),
                new(new("witness"), (IPEndPoint)witness.LocalEndpoint, NodeRole.Worker, false)
            ];
            Voters = peers.Select(p => new Voter(new QuorumAuthorityOptions(p.PeerId, peers,
                Path.Combine(_root.FullName, p.PeerId.Value))
            {
                LowerElectionTimeoutMs = 250, UpperElectionTimeoutMs = 500,
                OperationTimeout = TimeSpan.FromSeconds(2), SnapshotInterval = snapshotInterval
            }, assumeLocalTicket)).ToArray();
        }

        public Task StartAsync(CancellationToken ct) => Task.WhenAll(Voters.Select(v => v.StartAsync(ct)));

        public async Task<Voter> ElectAsync(CancellationToken ct)
        {
            while (!Voters.Any(v => !v.Stopped && v.Log.IsAuthority))
                await Task.Delay(10, ct);
            return Assert.Single(Voters, v => !v.Stopped && v.Log.IsAuthority);
        }

        public async Task<Voter> RestartAsync(Voter old, CancellationToken ct)
        {
            var replacement = new Voter(old.Options);
            Voters[Array.IndexOf(Voters, old)] = replacement;
            await replacement.StartAsync(ct);
            return replacement;
        }

        public async ValueTask DisposeAsync()
        {
            try
            {
                await Task.WhenAll(Voters.Select(v => v.DisposeAsync().AsTask()));
            }
            finally
            {
                _root.Delete(recursive: true);
            }
        }
    }
}
