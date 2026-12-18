using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Queues;
using Noe.Authority.ModeA;
using Noe.Contracts.Mesh;
using Noe.Data.Writers;
using Noe.Primitives;

namespace Noe.UnitTests.Authority;

public sealed class ModeAAuthorityTests : IDisposable
{
    private static readonly PeerId Anchor = new("anchor");
    private static readonly PeerId Laptop = new("laptop");
    private static readonly PeerId Sandbox = new("sandbox");
    private static readonly AuthorityTerm Initial = AuthorityTerm.New();
    private static readonly TimeSpan Timeout = TimeSpan.FromSeconds(10);
    private readonly DirectoryInfo _directory = Directory.CreateTempSubdirectory("noe-n05-");
    private readonly FakeTimeProvider _clock = new();

    public void Dispose() => _directory.Delete(recursive: true);

    private static NodeRole? Role(PeerId peer) =>
        peer == Anchor ? NodeRole.Anchor : peer == Laptop ? NodeRole.Desktop : peer == Sandbox ? NodeRole.Sandbox : null;

    private async Task<Node> OpenAsync(PeerId local,
        Func<IWriteUnit, CommittedCommand, ValueTask>? plan = null,
        Func<IWriteUnit, CommittedCommand, ValueTask>? recover = null, string? directory = null)
    {
        var provider = new ServiceCollection()
            .AddSingleton<TimeProvider>(_clock)
            .AddNoeSqliteWriters(Path.Combine(_directory.FullName, directory ?? local.Value))
            .AddNoeAuthorityModeA(new(local, Role(local)!.Value, Anchor, Role, plan, recover))
            .BuildServiceProvider();
        try
        {
            await provider.GetRequiredService<IHostedService>().StartAsync(default);
            return new(provider);
        }
        catch
        {
            await provider.DisposeAsync();
            throw;
        }
    }

    private sealed class Node(ServiceProvider provider) : IAsyncDisposable
    {
        public AnchorAuthorityLog Log { get; } = provider.GetRequiredService<AnchorAuthorityLog>();
        public MainSqliteWriterActor Writer => provider.GetRequiredService<MainSqliteWriterActor>();
        public T Get<T>() where T : notnull => provider.GetRequiredService<T>();
        public ValueTask DisposeAsync() => provider.DisposeAsync();

        public async Task<long> ScalarAsync(string sql)
        {
            await using var db = await Get<SqliteReadConnectionPool>().OpenAsync();
            using var query = db.CreateCommand();
            query.CommandText = sql;
            return (long)query.ExecuteScalar()!;
        }

        public ValueTask<bool> CanDispatchAsync(AuthorityTerm term) =>
            Writer.ExecuteAsync((unit, _) => ValueTask.FromResult(Log.CanDispatch(unit, term)));
    }

    private static AuthoritativeCommand Command(string json = """{ "merge": 1 }""", CommandId? id = null) =>
        new(id ?? CommandId.New(), "merge", Sha256Digest.Compute(json), JsonElement.Parse(json));

    private static AuthorityRecoverRequest Recovery(PeerId target, AuthorityTerm? term = null) =>
        new(term ?? Initial, Anchor, target, UserId.New(), RequestId.New(), true);

    private static void Execute(IWriteUnit unit, string sql)
    {
        using var command = unit.Connection.CreateCommand();
        command.Transaction = unit.Transaction;
        command.CommandText = sql;
        command.ExecuteNonQuery();
    }

    [Fact]
    public async Task Follow_replays_the_durable_prefix_then_wakes_for_a_live_replicated_commit()
    {
        await using var anchor = await OpenAsync(Anchor);
        await using var laptop = await OpenAsync(Laptop);
        Assert.Same(anchor.Log, anchor.Get<IAuthorityLog>());
        Assert.IsType<CommitNotifier>(laptop.Get<ICommitNotifier>());
        Assert.Equal(AuthorityMode.AnchorAuthoritative, anchor.Log.Mode);
        Assert.True(anchor.Log.IsAuthority);
        Assert.False(laptop.Log.IsAuthority);
        var first = (await anchor.Log.SubmitAsync(Command())).Commit!;
        var command = Command() with { Ownership = new(ThreadId.New(), Laptop, OwnerEpoch.New()) };
        var second = (await anchor.Log.SubmitAsync(command)).Commit!;
        Assert.Equal(2, (await laptop.Log.ApplyReplicatedEntriesAsync([first, second])).Value);

        using var stop = new CancellationTokenSource(Timeout);
        await using var stream = laptop.Log.FollowAsync(first.Index, stop.Token).GetAsyncEnumerator();
        Assert.True(await stream.MoveNextAsync());
        Assert.Equal(second.Index, stream.Current.Index);
        Assert.Equal(command.Ownership, stream.Current.Command.Ownership);
        Assert.Equal(command.Payload.GetRawText(), stream.Current.Command.Payload.GetRawText());
        var next = stream.MoveNextAsync().AsTask();
        Assert.False(next.IsCompleted);
        var third = (await anchor.Log.SubmitAsync(Command())).Commit!;
        Assert.True((await laptop.Log.ApplyReplicatedEntriesAsync([third])).IsSuccess);
        Assert.True(await next);
        Assert.Equal(third.Command.CommandId, stream.Current.Command.CommandId);
        Assert.Equal(Anchor, stream.Current.AuthorityPeerId);
        var idle = stream.MoveNextAsync().AsTask();
        stop.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => idle);
    }

    [Fact]
    public async Task Concurrent_replays_plan_once_and_a_different_digest_conflicts()
    {
        await using var anchor = await OpenAsync(Anchor, (unit, _) =>
        {
            Execute(unit, "CREATE TABLE plans(id INTEGER); INSERT INTO plans VALUES(1);");
            return ValueTask.CompletedTask;
        });
        var command = Command();
        var results = await Task.WhenAll(Enumerable.Range(0, 24).Select(_ => anchor.Log.SubmitAsync(command).AsTask()));
        Assert.All(results, r => Assert.Equal(1, r.Commit!.Index));
        Assert.Equal(1, await anchor.ScalarAsync("SELECT count(*) FROM plans"));
        var conflict = await anchor.Log.SubmitAsync(Command("false", command.CommandId));
        Assert.Equal(NoeErrorCode.IdempotencyConflict, conflict.Error?.Code);
        var invalid = await anchor.Log.SubmitAsync(Command() with { PayloadDigest = Sha256Digest.New() });
        Assert.Equal(NoeErrorCode.ValidationFailed, invalid.Error?.Code);
        Assert.Equal(1, await anchor.ScalarAsync("SELECT count(*) FROM authority_log"));
    }

    [Fact]
    public async Task Failed_co_commit_rolls_back_both_the_plan_and_log()
    {
        await using var anchor = await OpenAsync(Anchor, (unit, _) =>
        {
            Execute(unit, "CREATE TABLE plans(id INTEGER); INSERT INTO plans VALUES(1);");
            throw new InvalidOperationException("plan failed");
        });
        await Assert.ThrowsAsync<InvalidOperationException>(() => anchor.Log.SubmitAsync(Command()).AsTask());
        Assert.Equal(0, await anchor.ScalarAsync("SELECT count(*) FROM sqlite_schema WHERE name = 'plans'"));
        Assert.Equal(0, await anchor.ScalarAsync("SELECT count(*) FROM authority_log"));
    }

    [Fact]
    public async Task Partition_reboot_and_lost_acknowledgement_authorize_each_intent_once()
    {
        var effects = new List<CommandId>();
        ValueTask Plan(IWriteUnit unit, CommittedCommand entry)
        {
            effects.Add(entry.Command.CommandId);
            return ValueTask.CompletedTask;
        }

        await using var anchor = await OpenAsync(Anchor, Plan);
        var offline = Command() with { Ownership = new(ThreadId.New(), Laptop, OwnerEpoch.New()) };
        var actor = UserId.New();
        await using (var laptop = await OpenAsync(Laptop, Plan))
        {
            var queued = await laptop.Log.SubmitAsync(offline, allowQueue: true, actor);
            Assert.Equal(CommandStatus.PendingAuthority, queued.Status);
            Assert.Null(queued.Commit);
            Assert.Equal(CommandStatus.PendingAuthority, (await laptop.Log.SubmitAsync(offline)).Status);
            Assert.Equal(NoeErrorCode.IdempotencyConflict,
                (await laptop.Log.SubmitAsync(Command("false", offline.CommandId))).Error?.Code);
            Assert.Equal(CommandStatus.Rejected, (await laptop.Log.SubmitAsync(Command(), allowQueue: false)).Status);
            Assert.Equal(1, await laptop.ScalarAsync("SELECT count(*) FROM pending_authority_commands WHERE state='pending_authority'"));
            Assert.Equal(0, await laptop.ScalarAsync("SELECT count(*) FROM authority_log"));
            Assert.Empty(effects);
        }

        var online = (await anchor.Log.SubmitAsync(Command())).Commit!;
        Assert.Equal(online.Command.CommandId, Assert.Single(effects));
        await using var reconnected = await OpenAsync(Laptop, Plan);
        await Assert.ThrowsAsync<IOException>(() => reconnected.Log.DrainPendingAuthorityAsync(async (command, user, ct) =>
        {
            Assert.Equal(actor, user);
            Assert.Equal(offline.Ownership, command.Ownership);
            Assert.Equal(2, (await anchor.Log.SubmitAsync(command, ct)).Commit!.Index);
            throw new IOException("Connection lost before receipt");
        }).AsTask());
        Assert.Equal(1, await reconnected.ScalarAsync("SELECT count(*) FROM pending_authority_commands"));
        Assert.Equal(1, await reconnected.Log.DrainPendingAuthorityAsync((command, _, ct) => anchor.Log.SubmitAsync(command, ct)));
        Assert.Equal(0, await reconnected.Log.DrainPendingAuthorityAsync((command, _, ct) => anchor.Log.SubmitAsync(command, ct)));
        Assert.Equal(0, await reconnected.ScalarAsync("SELECT count(*) FROM pending_authority_commands"));
        Assert.Equal([online.Command.CommandId, offline.CommandId], effects);
        Assert.Equal(2, await anchor.ScalarAsync("SELECT count(*) FROM authority_log"));
    }

    [Fact]
    public async Task Drain_retains_unconfirmed_commands_and_observes_a_newer_remote_epoch()
    {
        await using var laptop = await OpenAsync(Laptop);
        var offline = Command();
        await laptop.Log.SubmitAsync(offline);

        static ValueTask<CommandResult> Receipt(AuthoritativeCommand command) =>
            ValueTask.FromResult(new CommandResult(command.CommandId, CommandStatus.Committed,
                new(1, Initial.Next(), Anchor, command, 42)));

        Assert.Equal(0, await laptop.Log.DrainPendingAuthorityAsync((command, _, _) =>
            ValueTask.FromResult(new CommandResult(command.CommandId, CommandStatus.PendingAuthority))));
        Assert.Equal(0, await laptop.Log.DrainPendingAuthorityAsync((_, _, _) => Receipt(Command())));
        Assert.Equal(0, await laptop.Log.DrainPendingAuthorityAsync((_, _, _) => Receipt(Command("false", offline.CommandId))));
        Assert.Equal(1, await laptop.ScalarAsync("SELECT count(*) FROM pending_authority_commands WHERE last_error IS NOT NULL"));
        Assert.Equal(1, await laptop.Log.DrainPendingAuthorityAsync((command, _, _) => Receipt(command)));
        Assert.Equal(Initial.Next(), laptop.Log.HighestObservedEpoch);
        Assert.False(laptop.Log.IsAuthority);
    }

    [Fact]
    public async Task Replicated_receipt_wins_over_a_conflicting_offline_draft_after_transfer()
    {
        await using var anchor = await OpenAsync(Anchor);
        await using var laptop = await OpenAsync(Laptop);
        var command = Command();
        var invalid = await laptop.Log.SubmitAsync(command, true, default(UserId));
        Assert.Equal(NoeErrorCode.ValidationFailed, invalid.Error?.Code);
        var draft = Command("false", command.CommandId);
        Assert.Equal(CommandStatus.PendingAuthority, (await laptop.Log.SubmitAsync(draft)).Status);
        var entry = (await anchor.Log.SubmitAsync(command)).Commit!;
        var ack = await laptop.Log.ApplyReplicatedEntriesAsync([entry]);
        var transfer = await anchor.Log.TransferAsync(new(Initial, Anchor, Laptop), true, true, ack.Value);
        Assert.True((await laptop.Log.ApplyReplicatedEntriesAsync([transfer.Value])).IsSuccess);
        Assert.Equal(0, await laptop.Log.DrainPendingAuthorityAsync());
        Assert.Equal(NoeErrorCode.IdempotencyConflict, (await laptop.Log.SubmitAsync(draft)).Error?.Code);
        Assert.Equal(entry.Index, (await laptop.Log.SubmitAsync(command)).Commit!.Index);
        Assert.Equal(2, await laptop.ScalarAsync("SELECT count(*) FROM authority_log"));
        Assert.Equal(1, await laptop.ScalarAsync("SELECT count(*) FROM pending_authority_commands WHERE last_error IS NOT NULL"));
    }

    [Fact]
    public async Task Submission_queued_behind_transfer_cannot_use_the_previous_holder_snapshot()
    {
        await using var anchor = await OpenAsync(Anchor);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var barrier = anchor.Writer.RunWithBarrierAsync(async (_, _) => await release.Task.WaitAsync(Timeout));
        var transfer = anchor.Log.TransferAsync(new(Initial, Anchor, Laptop), true, true, 0);
        var submission = anchor.Log.SubmitAsync(Command());
        release.SetResult();
        await barrier;
        Assert.True((await transfer).IsSuccess);
        Assert.Equal(CommandStatus.PendingAuthority, (await submission).Status);
        Assert.Equal(1, await anchor.ScalarAsync("SELECT count(*) FROM authority_log"));
        Assert.Equal(1, await anchor.ScalarAsync("SELECT count(*) FROM pending_authority_commands"));
    }

    [Fact]
    public async Task Transfer_requires_step_up_and_an_eligible_reachable_caught_up_target()
    {
        await using var anchor = await OpenAsync(Anchor);
        await using var laptop = await OpenAsync(Laptop);
        var first = (await anchor.Log.SubmitAsync(Command())).Commit!;
        var request = new AuthorityTransferRequest(Initial, Anchor, Laptop);
        Assert.False((await anchor.Log.TransferAsync(request, false, true, 1)).IsSuccess);
        Assert.False((await anchor.Log.TransferAsync(request, true, false, 1)).IsSuccess);
        Assert.False((await anchor.Log.TransferAsync(request, true, true, 0)).IsSuccess);
        Assert.False((await anchor.Log.TransferAsync(request, true, true, 2)).IsSuccess);
        foreach (var target in new[] { Anchor, Sandbox, PeerId.New() })
            Assert.False((await anchor.Log.TransferAsync(request with { Target = target }, true, true, 1)).IsSuccess);
        Assert.False((await anchor.Log.TransferAsync(request with { ExpectedTerm = Initial.Next() }, true, true, 1)).IsSuccess);
        Assert.False((await laptop.Log.TransferAsync(request, true, true, 0)).IsSuccess);
        Assert.True(anchor.Log.IsAuthority);
        var ack = await laptop.Log.ApplyReplicatedEntriesAsync([first]);
        var transfer = (await anchor.Log.TransferAsync(request, true, true, ack.Value)).Value;
        Assert.Equal(2, transfer.Index);
        Assert.Equal(Initial, transfer.Term);
        Assert.Equal("authority.transfer", transfer.Command.Kind);
        Assert.Equal(Initial.Next(), anchor.Log.CurrentTerm);
        Assert.Equal(Laptop, anchor.Log.HolderPeerId);
        Assert.False(anchor.Log.IsAuthority);
        Assert.False(laptop.Log.IsAuthority);
        Assert.True((await laptop.Log.ApplyReplicatedEntriesAsync([transfer])).IsSuccess);
        Assert.True(laptop.Log.IsAuthority);
        Assert.False(await laptop.CanDispatchAsync(Initial));
        Assert.True(await laptop.CanDispatchAsync(Initial.Next()));
        Assert.Equal(CommandStatus.Rejected, (await laptop.Log.SubmitAsync(transfer.Command)).Status);
        var next = (await laptop.Log.SubmitAsync(Command())).Commit!;
        Assert.Equal(Initial.Next(), next.Term);
        Assert.Equal(3, (await anchor.Log.ApplyReplicatedEntriesAsync([next])).Value);
        Assert.False(anchor.Log.IsAuthority);
        Assert.Equal(1, await anchor.ScalarAsync("SELECT count(*) FROM authority_terms WHERE ended_at_ms IS NULL"));
    }

    [Fact]
    public async Task Recovery_fences_a_paused_anchor_and_drains_the_new_holders_queue()
    {
        await using var anchor = await OpenAsync(Anchor);
        await using var laptop = await OpenAsync(Laptop, recover: (unit, entry) =>
        {
            Assert.Equal(Initial.Next(), entry.Term);
            Execute(unit, "UPDATE effects SET state='outcome_unknown' WHERE state='dispatched'");
            return ValueTask.CompletedTask;
        });
        await laptop.Writer.ExecuteAsync((unit, _) =>
        {
            Execute(unit, "CREATE TABLE effects(state TEXT); INSERT INTO effects VALUES('dispatched'), ('confirmed')");
            return ValueTask.FromResult(true);
        });

        var request = Recovery(Laptop);
        Assert.Throws<ArgumentException>(() => new AuthorityRecoverRequest(
            Initial, Anchor, Laptop, request.Owner, request.StepUpReceipt, false));
        Assert.False((await laptop.Log.ForceRecoverAsync(request, false)).IsSuccess);
        Assert.False((await laptop.Log.ForceRecoverAsync(request with { Target = Sandbox }, true)).IsSuccess);
        Assert.False((await laptop.Log.ForceRecoverAsync(request with { PreviousAnchor = Laptop }, true)).IsSuccess);
        Assert.False((await laptop.Log.ForceRecoverAsync(request with { ExpectedTerm = Initial.Next() }, true)).IsSuccess);
        Assert.Equal(0, await laptop.ScalarAsync("SELECT count(*) FROM effects WHERE state='outcome_unknown'"));
        var pending = Command();
        Assert.Equal(CommandStatus.PendingAuthority, (await laptop.Log.SubmitAsync(pending)).Status);
        Assert.True(await anchor.CanDispatchAsync(Initial));
        var recovery = (await laptop.Log.ForceRecoverAsync(request, true)).Value;
        Assert.Equal("authority.recover", recovery.Command.Kind);
        Assert.Equal(Initial.Next(), recovery.Term);
        Assert.True(laptop.Log.IsAuthority);
        Assert.Equal(1, await laptop.ScalarAsync("SELECT count(*) FROM effects WHERE state='outcome_unknown'"));
        Assert.Equal(1, await laptop.ScalarAsync("SELECT count(*) FROM effects WHERE state='confirmed'"));
        Assert.Equal(1, await laptop.Log.DrainPendingAuthorityAsync());
        Assert.Equal(2, (await laptop.Log.SubmitAsync(pending)).Commit!.Index);

        var paused = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var resume = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var barrier = anchor.Writer.RunWithBarrierAsync(async (_, _) =>
        {
            paused.SetResult();
            await resume.Task.WaitAsync(Timeout);
        });
        await paused.Task.WaitAsync(Timeout);
        var observed = anchor.Log.ObserveHigherTermAsync(recovery.Term);
        try
        {
            Assert.False(anchor.Log.IsAuthority);
        }
        finally
        {
            resume.SetResult();
        }
        await barrier;
        await observed;
        Assert.False(await anchor.CanDispatchAsync(Initial));
        Assert.Equal(CommandStatus.Rejected, (await anchor.Log.SubmitAsync(Command(), allowQueue: false)).Status);
        Assert.Equal(CommandStatus.PendingAuthority, (await anchor.Log.SubmitAsync(Command())).Status);
        Assert.True((await anchor.Log.ApplyReplicatedEntriesAsync([recovery])).IsSuccess);
        Assert.False(anchor.Log.IsAuthority);
        Assert.Equal(Laptop, anchor.Log.HolderPeerId);
        Assert.Equal(Initial.Next(), anchor.Log.CurrentTerm);
        Assert.Equal(1, await anchor.ScalarAsync("SELECT count(*) FROM authority_log"));
    }

    [Fact]
    public async Task Sandbox_cannot_recover_or_accept_a_forged_transfer()
    {
        await using var sandbox = await OpenAsync(Sandbox);
        Assert.False(sandbox.Log.IsAuthority);
        Assert.False((await sandbox.Log.ForceRecoverAsync(Recovery(Sandbox), true)).IsSuccess);
        var request = new AuthorityTransferRequest(Initial, Anchor, Sandbox);
        var payload = JsonSerializer.Serialize(request, Noe.Primitives.Serialization.NoeJsonConventions.Options);
        var forged = new CommittedCommand(1, Initial, Anchor, Command(payload) with { Kind = "authority.transfer" }, 1);
        Assert.False((await sandbox.Log.ApplyReplicatedEntriesAsync([forged])).IsSuccess);
        Assert.False(sandbox.Log.IsAuthority);
        Assert.Equal(Anchor, sandbox.Log.HolderPeerId);
        Assert.Equal(0, await sandbox.ScalarAsync("SELECT count(*) FROM authority_log"));
    }

    [Fact]
    public async Task Replication_rejects_gaps_bad_digests_duplicates_and_stale_terms_atomically()
    {
        await using var laptop = await OpenAsync(Laptop);
        var first = new CommittedCommand(1, Initial, Anchor, Command(), 42);
        var second = new CommittedCommand(2, Initial, Anchor, Command(), 43);
        var corrupt = new CommittedCommand(2, Initial, Anchor, second.Command with { PayloadDigest = Sha256Digest.New() }, 43);
        var duplicate = new CommittedCommand(2, Initial, Anchor, first.Command, 43);
        Assert.False((await laptop.Log.ApplyReplicatedEntriesAsync([second])).IsSuccess);
        Assert.False((await laptop.Log.ApplyReplicatedEntriesAsync([first, corrupt])).IsSuccess);
        Assert.False((await laptop.Log.ApplyReplicatedEntriesAsync([first, duplicate])).IsSuccess);
        Assert.False((await laptop.Log.ApplyReplicatedEntriesAsync([first, second with { Term = default }])).IsSuccess);
        Assert.False((await laptop.Log.ApplyReplicatedEntriesAsync([first with { AuthorityPeerId = Sandbox }])).IsSuccess);
        Assert.Equal(0, await laptop.ScalarAsync("SELECT count(*) FROM authority_log"));
        Assert.Equal(1, (await laptop.Log.ApplyReplicatedEntriesAsync([first])).Value);
        await laptop.Log.ObserveHigherTermAsync(Initial.Next());
        Assert.Equal(NoeErrorCode.StaleTerm, (await laptop.Log.ApplyReplicatedEntriesAsync([second])).Error?.Code);
        Assert.Equal(1, await laptop.ScalarAsync("SELECT count(*) FROM authority_log"));
    }

    [Fact]
    public async Task Higher_epoch_in_a_divergent_log_demotes_even_across_restart()
    {
        await using var laptop = await OpenAsync(Laptop);
        var recovery = (await laptop.Log.ForceRecoverAsync(Recovery(Laptop), true)).Value;
        await using (var anchor = await OpenAsync(Anchor))
        {
            await anchor.Log.SubmitAsync(Command());
            Assert.False((await anchor.Log.ApplyReplicatedEntriesAsync([recovery])).IsSuccess);
            Assert.False(anchor.Log.IsAuthority);
            Assert.Equal(Initial.Next(), anchor.Log.HighestObservedEpoch);
        }

        await using var reopened = await OpenAsync(Anchor);
        await reopened.Log.ObserveHigherTermAsync(Initial);
        Assert.Equal(Initial, reopened.Log.CurrentTerm);
        Assert.Equal(Initial.Next(), reopened.Log.HighestObservedEpoch);
        Assert.False(reopened.Log.IsAuthority);
        Assert.False(await reopened.CanDispatchAsync(Initial));
        Assert.Equal(CommandStatus.Rejected, (await reopened.Log.SubmitAsync(Command(), false)).Status);
        Assert.Equal(1, await reopened.ScalarAsync("SELECT count(*) FROM authority_log"));
    }

    [Fact]
    public async Task Quarantine_and_epoch_survive_restart_and_failed_recovery_until_verified_recovery()
    {
        var seen = new AuthorityTerm(9);
        await using (var anchor = await OpenAsync(Anchor))
        {
            await anchor.Log.QuarantineAsync("restored");
            await anchor.Log.ObserveHigherTermAsync(seen);
        }

        await using (var restored = await OpenAsync(Anchor, recover: (_, _) => throw new InvalidOperationException("ledger")))
        {
            Assert.True(restored.Log.IsQuarantined);
            Assert.Equal("restored", restored.Log.QuarantineReason);
            Assert.False(restored.Log.IsAuthority);
            Assert.Equal(CommandStatus.Rejected, (await restored.Log.SubmitAsync(Command())).Status);
            Assert.False((await restored.Log.ForceRecoverAsync(Recovery(Anchor, seen), false)).IsSuccess);
            await Assert.ThrowsAsync<InvalidOperationException>(() =>
                restored.Log.ForceRecoverAsync(Recovery(Anchor, seen), true).AsTask());
            Assert.True(restored.Log.IsQuarantined);
            Assert.Equal(0, await restored.ScalarAsync("SELECT count(*) FROM authority_log"));
        }
        await using (var restored = await OpenAsync(Anchor))
        {
            Assert.True(restored.Log.IsQuarantined);
            Assert.Equal(seen, restored.Log.HighestObservedEpoch);
            Assert.Equal(seen.Next(), (await restored.Log.ForceRecoverAsync(Recovery(Anchor, seen), true)).Value.Term);
            Assert.False(restored.Log.IsQuarantined);
            Assert.True(restored.Log.IsAuthority);
        }
        await using var recovered = await OpenAsync(Anchor);
        Assert.True(recovered.Log.IsAuthority);
        Assert.Equal(seen.Next(), recovered.Log.CurrentTerm);
        Assert.Equal(2, (await recovered.Log.SubmitAsync(Command())).Commit!.Index);
    }

    [Fact]
    public async Task Changed_local_peer_starts_in_quarantine_and_can_only_rejoin_a_matching_remote_prefix()
    {
        await using (var anchor = await OpenAsync(Anchor))
            await anchor.Log.SubmitAsync(Command());

        await using var restored = await OpenAsync(Laptop, directory: Anchor.Value);
        Assert.True(restored.Log.IsQuarantined);
        Assert.False(await restored.Log.RejoinAsync(Laptop, Initial, 1));
        Assert.False(await restored.Log.RejoinAsync(Anchor, Initial, 0));
        Assert.True(await restored.Log.RejoinAsync(Anchor, Initial, 1));
        Assert.False(restored.Log.IsQuarantined);
        Assert.False(restored.Log.IsAuthority);
    }

    [Fact]
    public async Task Fifteen_second_expiry_only_changes_the_ui_hint()
    {
        await using var laptop = await OpenAsync(Laptop);
        var detector = laptop.Get<AuthorityLivenessDetector>();
        Assert.Equal(AuthorityLiveness.Unreachable, detector.Status);
        detector.Heartbeat();
        _clock.Advance(TimeSpan.FromMilliseconds(14999));
        Assert.Equal(AuthorityLiveness.Healthy, detector.Status);
        _clock.Advance(TimeSpan.FromMilliseconds(1));
        Assert.Equal(AuthorityLiveness.Unreachable, detector.Status);
        Assert.False(laptop.Log.IsAuthority);
        Assert.Equal(Initial, laptop.Log.CurrentTerm);
        Assert.Equal(CommandStatus.PendingAuthority, (await laptop.Log.SubmitAsync(Command())).Status);
    }
}
