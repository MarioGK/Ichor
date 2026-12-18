using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Queues;
using Noe.Authority.ModeA;
using Noe.Contracts.Providers;
using Noe.Contracts.Queues;
using Noe.Data;
using Noe.Data.Configurations;
using Noe.Data.Entities;
using Noe.Data.Writers;
using Noe.Execution.Admission;
using Noe.Execution.Concurrency;
using Noe.Execution.Events;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Queues.Engine;

namespace Noe.UnitTests.Execution;

public sealed class CommandAdmissionTests : IDisposable
{
    private static readonly PeerId Local = new("owner");
    private static readonly QueueName Effects = new("effects");
    private static readonly OwnerEpoch Epoch = new(7);
    private readonly DirectoryInfo _directory = Directory.CreateTempSubdirectory("noe-admission-");
    private readonly FakeTimeProvider _clock = new();
    private readonly Ownership _ownership = new();
    private readonly Bridge _bridge = new();
    private readonly ForegroundReservedSemaphore _turns = new(2, 1);
    private AuthorityTerm _term = new(3);

    public void Dispose() => _directory.Delete(recursive: true);

    private async Task<ServiceProvider> OpenAsync(
        bool inMemory = false,
        bool useStoredOwnership = false,
        Action<IServiceCollection>? configure = null)
    {
        var services = new ServiceCollection();
        services.AddSingleton<TimeProvider>(_clock);
        if (!useStoredOwnership) services.AddSingleton<IThreadOwnershipProvider>(_ownership);
        services.AddSingleton<ISessionBridgeDispatcher>(_bridge);
        services.AddSingleton(_turns);
        if (inMemory) services.AddSingleton<SqliteCommandReceiptStore, InMemoryCommandReceiptStore>();
        services.AddNoeSqliteWriters(_directory.FullName);
        services.AddNoeQueueEngine(options => options.BackoffBase = TimeSpan.Zero);
        configure?.Invoke(services);
        services.AddNoeCommandAdmission(Local, () => _term);
        var provider = services.BuildServiceProvider(new ServiceProviderOptions { ValidateOnBuild = true });
        try
        {
            foreach (var service in provider.GetServices<IHostedService>()) await service.StartAsync(default);
            return provider;
        }
        catch
        {
            await provider.DisposeAsync();
            throw;
        }
    }

    private static ThreadCommand Turn(string id = "cmd", DeliveryMode delivery = DeliveryMode.Queue,
        bool foreground = true, string thread = "session", string payload = """{"text":"hello"}""") =>
        ThreadCommand.Create(new(id), new(thread), Epoch, ThreadCommandKind.Turn, delivery, foreground,
            payload, DateTimeOffset.UnixEpoch);

    private static ValueTask<object?> SqlAsync(IServiceProvider provider, string sql) =>
        provider.GetRequiredService<ISqliteWriteExecutor>().ExecuteAsync((unit, _) =>
        {
            using var command = unit.Connection.CreateCommand();
            command.Transaction = unit.Transaction;
            command.CommandText = sql;
            return ValueTask.FromResult(command.ExecuteScalar());
        });

    private static async Task AssertCountsAsync(IServiceProvider provider, long count)
    {
        Assert.Equal(count, await SqlAsync(provider, "SELECT COUNT(*) FROM command_receipts"));
        Assert.Equal(count, await SqlAsync(provider, "SELECT COUNT(*) FROM queue_items WHERE queue_name='effects'"));
    }

    private static ValueTask<IReadOnlyList<QueueLease>> DequeueAsync(IServiceProvider provider, QueueLane lane = QueueLane.Turns) =>
        provider.GetRequiredService<INoeQueue>().DequeueAsync(Effects, lane, 16, TimeSpan.FromMinutes(1), default);

    [Fact]
    public async Task FirstAdmissionCommitsReceiptAndEffectInOneFullWrite()
    {
        await using var db = await OpenAsync();
        var writer = db.GetRequiredService<MainSqliteWriterActor>();
        var service = db.GetRequiredService<ICommandAdmissionService>();
        Assert.IsType<SqliteQueueEngine>(db.GetRequiredService<INoeQueue>());
        Assert.Equal(2L, await SqlAsync(db, "PRAGMA synchronous"));
        Assert.Equal(1L, await SqlAsync(db, "SELECT strict FROM pragma_table_list WHERE name='command_receipts'"));
        Assert.Equal("thread_id,recorded_at_ms", await SqlAsync(db,
            "SELECT group_concat(name) FROM pragma_index_info('ix_command_receipts_thread_recorded')"));
        Assert.Equal("thread_id,command_id", await SqlAsync(db,
            "SELECT group_concat(name) FROM pragma_index_info('ux_command_receipts_thread_command')"));
        Assert.Equal(1L, await SqlAsync(db,
            "SELECT 1 FROM pragma_table_info('command_receipts') WHERE name='kind' AND \"notnull\"=1"));
        Assert.Equal(1L, await SqlAsync(db,
            "SELECT 1 FROM pragma_table_info('command_receipts') WHERE name='recorded_at_ms' AND \"notnull\"=1"));

        var command = Turn();
        long writes = writer.Metrics.TotalItems;
        var decision = await service.AdmitAsync(command, default);
        Assert.Equal(writes + 1, writer.Metrics.TotalItems);
        Assert.Equal(AdmissionOutcome.Admitted, decision.Outcome);
        Assert.Equal(new CommandReceipt(command.CommandId, command.ThreadId, Local, Epoch, command.PayloadDigest,
            AdmissionOutcome.Admitted, null, _term, _clock.GetUtcNow()), decision.Receipt);
        Assert.Equal(decision.Receipt, await service.GetReceiptAsync(command.CommandId, default));
        await AssertCountsAsync(db, 1);

        var lease = Assert.Single(await DequeueAsync(db));
        Assert.Equal(command.CommandId.Value, lease.IdempotencyKey);
        Assert.Equal("thread:session:turns", lease.OrderingKey);
        Assert.Equal(_term, lease.AuthorityTerm);
        Assert.Equal(decision.Command, JsonSerializer.Deserialize<AdmittedCommand>(lease.PayloadJson, NoeJsonConventions.Options));
        Assert.Empty(_bridge.Calls);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task QueueInsertFailureRollsBackReceiptAndAllowsFreshRetry(bool inMemory)
    {
        await using var db = await OpenAsync(inMemory);
        var service = db.GetRequiredService<ICommandAdmissionService>();
        var command = Turn();
        await SqlAsync(db, """
            CREATE TRIGGER fail_effect BEFORE INSERT ON queue_items
            BEGIN SELECT RAISE(ABORT,'injected failure'); END
            """);
        var error = await Assert.ThrowsAsync<SqliteException>(() => service.AdmitAsync(command, default).AsTask());
        Assert.Contains("injected failure", error.Message);
        Assert.Null(await service.GetReceiptAsync(command.CommandId, default));
        Assert.Equal(0L, await SqlAsync(db, "SELECT COUNT(*) FROM queue_items"));
        await SqlAsync(db, "DROP TRIGGER fail_effect");
        Assert.Equal(AdmissionOutcome.Admitted, (await service.AdmitAsync(command, default)).Outcome);
        await AssertCountsAsync(db, 1);
    }

    [Fact]
    public async Task RestartReplaysStoredResultBeforeOwnerFreezeOrEpochChecksAndDoesNotResubmit()
    {
        var command = Turn(payload: """{"a":1,"b":2}""");
        CommandReceipt stored;
        await using (var initial = await OpenAsync())
        {
            var service = initial.GetRequiredService<ICommandAdmissionService>();
            await service.AdmitAsync(command, default);
            stored = (await service.CompleteAsync(command.CommandId, """{"ok":true}""", default)).Value;
            Assert.Equal(NoeErrorCode.IdempotencyConflict,
                (await service.CompleteAsync(command.CommandId, "false", default)).Error?.Code);
        }

        _ownership.Owner = new("destination");
        _ownership.Frozen = true;
        _ownership.Epoch = Epoch.Next();
        await using var reopened = await OpenAsync();
        var replay = await reopened.GetRequiredService<ICommandAdmissionService>().AdmitAsync(
            Turn(payload: """{ "b":2.0, "a":1 }"""), default);
        Assert.Equal(AdmissionOutcome.Replayed, replay.Outcome);
        Assert.Equal(stored, replay.Receipt);
        Assert.Null(replay.Command);
        Assert.Equal(_ownership.Epoch, replay.CurrentOwnerEpoch);
        await AssertCountsAsync(reopened, 1);
        var lease = Assert.Single(await DequeueAsync(reopened));
        Assert.Equal(CommandDispatchOutcome.Completed,
            await reopened.GetRequiredService<AdmittedCommandDispatcher>().DispatchAsync(lease));
        Assert.Empty(_bridge.Calls);
        Assert.Empty(await DequeueAsync(reopened));
    }

    [Fact]
    public async Task DigestMismatchPrecedesEpochAndDoesNotExposeAnotherThreadsReceipt()
    {
        await using var db = await OpenAsync();
        var service = db.GetRequiredService<ICommandAdmissionService>();
        var original = Turn();
        await service.AdmitAsync(original, default);
        _ownership.Epoch = Epoch.Next();
        foreach (var changed in new[] { Turn(payload: "false"), original with { PayloadJson = "false" }, Turn(thread: "other") })
        {
            var decision = await service.AdmitAsync(changed, default);
            Assert.Equal(AdmissionOutcome.RejectedDigestMismatch, decision.Outcome);
            Assert.Null(decision.Receipt);
        }
        await AssertCountsAsync(db, 1);
    }

    [Theory]
    [InlineData("other", 7, false, AdmissionOutcome.RejectedNotOwner, "NotOwner")]
    [InlineData("owner", 7, true, AdmissionOutcome.RejectedPolicy, "ThreadFrozen")]
    [InlineData("owner", 8, false, AdmissionOutcome.RejectedStaleEpoch, "StaleEpoch")]
    [InlineData("owner", 6, false, AdmissionOutcome.RejectedStaleEpoch, "StaleEpoch")]
    public async Task FencedCommandsLeaveNoReceiptOrEffect(
        string owner, long epoch, bool frozen, AdmissionOutcome outcome, string reason)
    {
        await using var db = await OpenAsync();
        _ownership.Owner = new(owner);
        _ownership.Frozen = frozen;
        _ownership.Epoch = new(epoch);
        var decision = await db.GetRequiredService<ICommandAdmissionService>().AdmitAsync(Turn(), default);
        Assert.Equal(outcome, decision.Outcome);
        Assert.Equal(reason, decision.Reason);
        Assert.Null(decision.Command);
        Assert.Null(decision.Receipt);
        await AssertCountsAsync(db, 0);
        Assert.Empty(_bridge.Calls);
    }

    [Fact]
    public async Task SixteenConcurrentDuplicatesAdmitExactlyOnce()
    {
        await using var db = await OpenAsync();
        var service = db.GetRequiredService<ICommandAdmissionService>();
        var command = Turn();
        var decisions = await Task.WhenAll(Enumerable.Range(0, 16)
            .Select(_ => Task.Run(async () => await service.AdmitAsync(command, default))));
        var first = Assert.Single(decisions, d => d.Outcome == AdmissionOutcome.Admitted);
        Assert.All(decisions, decision => Assert.Equal(first.Receipt, decision.Receipt));
        Assert.Equal(15, decisions.Count(d => d.Outcome == AdmissionOutcome.Replayed));
        await AssertCountsAsync(db, 1);
    }

    [Fact]
    public async Task ControlsBypassLeasedAndQueuedTurnsButEachGroupIsFifo()
    {
        await using var db = await OpenAsync();
        var service = db.GetRequiredService<ICommandAdmissionService>();
        var queue = db.GetRequiredService<INoeQueue>();
        await service.AdmitAsync(Turn("first", foreground: false), default);
        await service.AdmitAsync(Turn("second"), default);
        var first = Assert.Single(await DequeueAsync(db));
        Assert.Equal("first", first.IdempotencyKey);
        Assert.Empty(await DequeueAsync(db));

        await service.AdmitAsync(Turn("steer", DeliveryMode.Steer), default);
        await service.AdmitAsync(Turn("interrupt", DeliveryMode.Interrupt), default);
        using var background = await _turns.AcquireAsync(TurnPriority.Background);
        using var foreground = await _turns.AcquireAsync(TurnPriority.Foreground);
        foreach (string id in new[] { "steer", "interrupt" })
        {
            var lease = Assert.Single(await DequeueAsync(db, QueueLane.Control));
            Assert.Equal(id, lease.IdempotencyKey);
            Assert.Equal("thread:session:control", lease.OrderingKey);
            Assert.Equal(CommandDispatchOutcome.Completed,
                await db.GetRequiredService<AdmittedCommandDispatcher>().DispatchAsync(lease));
        }
        Assert.Equal([DeliveryMode.Steer, DeliveryMode.Interrupt], _bridge.Calls.Select(c => c.Command.Delivery));
        Assert.True(await queue.AckAsync(first, default));
        Assert.Equal("second", Assert.Single(await DequeueAsync(db)).IdempotencyKey);
    }

    [Fact]
    public async Task ForegroundGetsPriorityAcrossThreadsAndCanUseReservedPermit()
    {
        await using var db = await OpenAsync();
        var service = db.GetRequiredService<ICommandAdmissionService>();
        await service.AdmitAsync(Turn("background", foreground: false), default);
        await service.AdmitAsync(Turn("human", thread: "other"), default);
        using var occupied = await _turns.AcquireAsync(TurnPriority.Background);
        Assert.Equal(0, _turns.AvailableForBackground);
        var leases = await DequeueAsync(db);
        Assert.Equal("human", leases[0].IdempotencyKey);
        _bridge.OnSubmit = () => Assert.Equal(1, _turns.ActiveForeground);
        Assert.Equal(CommandDispatchOutcome.Completed,
            await db.GetRequiredService<AdmittedCommandDispatcher>().DispatchAsync(leases[0]));
        Assert.Equal(0, _turns.ActiveForeground);
    }

    [Theory]
    [InlineData("NotOwner")]
    [InlineData("ThreadFrozen")]
    [InlineData("StaleEpoch")]
    [InlineData("StaleTerm")]
    public async Task RechecksOwnershipFreezeEpochAndTermImmediatelyBeforeSubmit(string reason)
    {
        await using var db = await OpenAsync();
        await db.GetRequiredService<ICommandAdmissionService>().AdmitAsync(Turn(), default);
        var lease = Assert.Single(await DequeueAsync(db));
        switch (reason)
        {
            case "NotOwner": _ownership.Owner = new("other"); break;
            case "ThreadFrozen": _ownership.Frozen = true; break;
            case "StaleEpoch": _ownership.Epoch = Epoch.Next(); break;
            case "StaleTerm": _term = _term.Next(); break;
        }
        var outcome = await db.GetRequiredService<AdmittedCommandDispatcher>().DispatchAsync(lease);
        Assert.Equal(reason == "ThreadFrozen" ? CommandDispatchOutcome.Requeued : CommandDispatchOutcome.DeadLettered, outcome);
        Assert.Equal(reason, await SqlAsync(db, "SELECT last_error FROM queue_items"));
        Assert.Empty(_bridge.Calls);
    }

    [Fact]
    public async Task OwnershipChangeWhileWaitingForPermitFencesDispatch()
    {
        await using var db = await OpenAsync();
        await db.GetRequiredService<ICommandAdmissionService>().AdmitAsync(Turn(foreground: false), default);
        var lease = Assert.Single(await DequeueAsync(db));
        using var occupied = await _turns.AcquireAsync(TurnPriority.Background);
        var dispatch = db.GetRequiredService<AdmittedCommandDispatcher>().DispatchAsync(lease);
        Assert.Equal(1, _turns.QueuedBackground);
        _ownership.Epoch = Epoch.Next();
        occupied.Dispose();
        Assert.Equal(CommandDispatchOutcome.DeadLettered, await dispatch);
        Assert.Empty(_bridge.Calls);
        Assert.Equal(0, _turns.ActiveTotal);
    }

    [Fact]
    public async Task CancellationAfterSubmitStillPersistsTheActorResult()
    {
        await using var db = await OpenAsync();
        using var cancellation = new CancellationTokenSource();
        var service = db.GetRequiredService<ICommandAdmissionService>();
        var command = Turn();
        await service.AdmitAsync(command, default);
        _bridge.OnSubmit = cancellation.Cancel;
        var lease = Assert.Single(await DequeueAsync(db));
        var outcome = await db.GetRequiredService<AdmittedCommandDispatcher>().DispatchAsync(lease, cancellation.Token);
        Assert.Equal(CommandDispatchOutcome.Completed, outcome);
        Assert.True(cancellation.IsCancellationRequested);
        Assert.NotNull((await service.GetReceiptAsync(command.CommandId, default))!.ResultJson);
        Assert.Empty(await DequeueAsync(db));
    }

    [Fact]
    public async Task BusyRetriesOnFreshLeaseAndCompletesOnce()
    {
        await using var db = await OpenAsync();
        var service = db.GetRequiredService<ICommandAdmissionService>();
        var dispatcher = db.GetRequiredService<AdmittedCommandDispatcher>();
        var command = Turn();
        await service.AdmitAsync(command, default);
        _bridge.Status = SessionBridgeStatus.Busy;
        var first = Assert.Single(await DequeueAsync(db));
        Assert.Equal(CommandDispatchOutcome.Requeued, await dispatcher.DispatchAsync(first));
        Assert.Null((await service.GetReceiptAsync(command.CommandId, default))!.ResultJson);
        _bridge.Status = SessionBridgeStatus.Accepted;
        var second = Assert.Single(await DequeueAsync(db));
        Assert.Equal(CommandDispatchOutcome.LeaseLost, await dispatcher.DispatchAsync(first));
        Assert.Equal(CommandDispatchOutcome.Completed, await dispatcher.DispatchAsync(second));
        var replay = await service.AdmitAsync(command, default);
        Assert.Equal(AdmissionOutcome.Replayed, replay.Outcome);
        Assert.Equal(SessionBridgeStatus.Accepted, JsonSerializer.Deserialize<SessionBridgeResult>(
            replay.Receipt!.ResultJson!, NoeJsonConventions.Options)!.Status);
        Assert.Equal(2, _bridge.Calls.Count);
        Assert.Empty(await DequeueAsync(db));
    }

    [Fact]
    public async Task PersistentBusyStopsAtDurableAttemptLimit()
    {
        await using var db = await OpenAsync();
        _bridge.Status = SessionBridgeStatus.Busy;
        var command = Turn();
        var service = db.GetRequiredService<ICommandAdmissionService>();
        await service.AdmitAsync(command, default);
        var dispatcher = db.GetRequiredService<AdmittedCommandDispatcher>();
        var first = Assert.Single(await DequeueAsync(db));
        for (int attempt = 1; attempt <= first.MaxAttempts; attempt++)
        {
            var lease = attempt == 1 ? first : Assert.Single(await DequeueAsync(db));
            var result = await dispatcher.DispatchAsync(lease);
            Assert.Equal(attempt < first.MaxAttempts ? CommandDispatchOutcome.Requeued : CommandDispatchOutcome.Completed, result);
        }
        Assert.Equal(first.MaxAttempts, _bridge.Calls.Count);
        Assert.Empty(await DequeueAsync(db));
        Assert.Contains("\"busy\"", (await service.GetReceiptAsync(command.CommandId, default))!.ResultJson);
    }

    [Fact]
    public async Task ImportIncludesOverdueAndFutureResumesAndIsIdempotentAfterRestart()
    {
        var overdue = new UpstreamResumeRecord("a:b", "c", _clock.GetUtcNow().AddMinutes(-1), "api", 2, "ref", "limit");
        var future = overdue with { SessionId = "a", ResumeId = "b:c", ResumeAt = _clock.GetUtcNow().AddHours(1) };
        _bridge.Resumes = [overdue, future];
        await using (var db = await OpenAsync())
        {
            Assert.Equal(2, await db.GetRequiredService<UpstreamResumeImporter>().ImportAsync());
            await AssertCountsAsync(db, 2);
            var lease = Assert.Single(await DequeueAsync(db));
            Assert.Equal(UpstreamResumeImporter.CommandIdFor("a:b", "c").Value, lease.IdempotencyKey);
            var admitted = JsonSerializer.Deserialize<AdmittedCommand>(lease.PayloadJson, NoeJsonConventions.Options)!;
            Assert.Equal(Epoch, admitted.OwnerEpoch);
            Assert.False(admitted.Command.Foreground);
            Assert.Equal(overdue, JsonSerializer.Deserialize<UpstreamResumeRecord>(admitted.Command.PayloadJson, NoeJsonConventions.Options));
            Assert.Equal(future.ResumeAt.ToUnixTimeMilliseconds(),
                await SqlAsync(db, "SELECT visible_at_ms FROM queue_items WHERE status='ready'"));
        }

        await using var reopened = await OpenAsync();
        Assert.Equal(0, await reopened.GetRequiredService<UpstreamResumeImporter>().ImportAsync());
        await AssertCountsAsync(reopened, 2);
        Assert.Empty(_bridge.Calls);
    }

    [Fact]
    public async Task NoeDataOwnershipAndTransferRowsFenceAdmissionUntilRollback()
    {
        var options = new DbContextOptionsBuilder<ReceiptContext>()
            .UseSqlite($"Data Source={Path.Combine(_directory.FullName, "noe.db")};Pooling=False").Options;
        await using (var context = new ReceiptContext(options))
        {
            await context.Database.EnsureCreatedAsync();
            context.Add(new ThreadOwnerEntity { ThreadId = "session", OwnerPeerId = Local.Value, OwnerEpoch = Epoch.Value });
            context.Add(new ThreadTransferEntity
            {
                TransferId = "move", CommandId = "transfer", ThreadId = "session", FromPeerId = Local.Value,
                FromEpoch = Epoch.Value, ToPeerId = "other", TransferTrigger = "rebalance", State = "source_frozen"
            });
            await context.SaveChangesAsync();
        }
        await using var db = await OpenAsync(useStoredOwnership: true);
        var service = db.GetRequiredService<ICommandAdmissionService>();
        Assert.Equal("NotOwner", (await service.AdmitAsync(Turn(thread: "unknown"), default)).Reason);
        Assert.Equal("ThreadFrozen", (await service.AdmitAsync(Turn(), default)).Reason);
        await AssertCountsAsync(db, 0);
        await SqlAsync(db, "UPDATE thread_transfers SET state = 'rolled_back' WHERE transfer_id = 'move'");
        var first = await service.AdmitAsync(Turn(), default);
        Assert.Equal(AdmissionOutcome.Admitted, first.Outcome);
        Assert.Equal(first.Receipt, (await service.AdmitAsync(Turn(), default)).Receipt);
        Assert.Equal("turn", await SqlAsync(db, "SELECT kind FROM command_receipts"));
        await AssertCountsAsync(db, 1);
    }

    [Theory]
    [InlineData("NotOwner")]
    [InlineData("StaleEpoch")]
    [InlineData("StaleTerm")]
    [InlineData("ThreadFrozen")]
    public async Task SupersededOwnershipOrTermOrFreezeDuringSubmit_DoesNotCommitReceiptResult(string reason)
    {
        await using var db = await OpenAsync();
        var service = db.GetRequiredService<ICommandAdmissionService>();
        var command = Turn($"late-{reason}");
        await service.AdmitAsync(command, default);
        var lease = Assert.Single(await DequeueAsync(db));

        _bridge.OnSubmit = () =>
        {
            switch (reason)
            {
                case "NotOwner": _ownership.Owner = new("other"); break;
                case "StaleEpoch": _ownership.Epoch = Epoch.Next(); break;
                case "StaleTerm": _term = _term.Next(); break;
                case "ThreadFrozen": _ownership.Frozen = true; break;
            }
        };

        var outcome = await db.GetRequiredService<AdmittedCommandDispatcher>().DispatchAsync(lease);
        Assert.Equal(reason == "ThreadFrozen" ? CommandDispatchOutcome.Requeued : CommandDispatchOutcome.DeadLettered, outcome);
        Assert.Equal(reason, await SqlAsync(db, "SELECT last_error FROM queue_items"));
        Assert.Null((await service.GetReceiptAsync(command.CommandId, default))!.ResultJson);
    }

    [Fact]
    public async Task ExpiredLeaseDuringSubmit_ReturnsLeaseLostWithoutCommittingReceiptResult()
    {
        await using var db = await OpenAsync();
        var service = db.GetRequiredService<ICommandAdmissionService>();
        var command = Turn("expired-during-submit");
        await service.AdmitAsync(command, default);
        var lease = Assert.Single(await DequeueAsync(db));

        _bridge.OnSubmit = () => _clock.Advance(TimeSpan.FromMinutes(2));

        var outcome = await db.GetRequiredService<AdmittedCommandDispatcher>().DispatchAsync(lease);
        Assert.Equal(CommandDispatchOutcome.LeaseLost, outcome);
        Assert.Null((await service.GetReceiptAsync(command.CommandId, default))!.ResultJson);
    }

    [Fact]
    public async Task FourLaneOutbox_SweepAndLiveWithoutDispatcher_NeverDeadLetterAdmittedCommands()
    {
        await using var db = await OpenAsync();
        var service = db.GetRequiredService<ICommandAdmissionService>();
        var queue = db.GetRequiredService<INoeQueue>();
        var command = Turn("b9-no-dispatcher");
        await service.AdmitAsync(command, default);

        var outbox = new FourLaneOutbox(
            queue,
            new OutboxEffectHandlerRegistry(),
            ProcessIncarnation.Boot(_clock),
            new OwnerEpochTracker(),
            timeProvider: _clock);

        var sweep = await outbox.RetireStaleIncarnationsAsync(default);
        Assert.Equal(0, sweep.DeadLettered);
        Assert.Equal(0, sweep.Retired);
        Assert.Equal(1, sweep.Released);
        Assert.Equal("ready", await SqlAsync(db, "SELECT status FROM queue_items WHERE queue_name='effects'"));

        var lease = Assert.Single(await DequeueAsync(db));
        var outcome = await outbox.ProcessLeaseAsync(lease, default);
        Assert.Equal(OutboxDispatchOutcome.Requeued, outcome);
        Assert.Equal("ready", await SqlAsync(db, "SELECT status FROM queue_items WHERE queue_name='effects'"));
        Assert.Equal(0L, await SqlAsync(db, "SELECT COUNT(*) FROM queue_items WHERE status='dead'"));
        Assert.Empty(_bridge.Calls);
    }

    [Fact]
    public async Task FourLaneOutbox_UnroutedAdmittedCommandOnFinalAttempt_DoesNotDeadLetter()
    {
        await using var db = await OpenAsync();
        var service = db.GetRequiredService<ICommandAdmissionService>();
        var queue = db.GetRequiredService<INoeQueue>();
        var command = Turn("b9-final-attempt");
        await service.AdmitAsync(command, default);
        await SqlAsync(db, "UPDATE queue_items SET max_attempts = 2 WHERE queue_name = 'effects'");

        var outbox = new FourLaneOutbox(
            queue,
            new OutboxEffectHandlerRegistry(),
            ProcessIncarnation.Boot(_clock),
            new OwnerEpochTracker(),
            timeProvider: _clock);

        var sweep = await outbox.RetireStaleIncarnationsAsync(default);
        Assert.Equal(0, sweep.DeadLettered);
        Assert.Equal(1, sweep.Released);
        Assert.Equal("ready", await SqlAsync(db, "SELECT status FROM queue_items WHERE queue_name='effects'"));

        var lease = Assert.Single(await DequeueAsync(db));
        Assert.Equal(lease.MaxAttempts, lease.Attempt);
        Assert.Equal(OutboxDispatchOutcome.Abandoned, await outbox.ProcessLeaseAsync(lease, default));
        Assert.Equal(0L, await SqlAsync(db, "SELECT COUNT(*) FROM queue_items WHERE status='dead'"));
    }

    [Fact]
    public async Task FourLaneOutbox_WithCommandDispatcher_DispatchesAndCompletesAdmittedCommand()
    {
        await using var db = await OpenAsync();
        var service = db.GetRequiredService<ICommandAdmissionService>();
        var queue = db.GetRequiredService<INoeQueue>();
        var dispatcher = db.GetRequiredService<AdmittedCommandDispatcher>();
        var command = Turn("b9-with-dispatcher");
        await service.AdmitAsync(command, default);

        var outbox = new FourLaneOutbox(
            queue,
            new OutboxEffectHandlerRegistry(),
            ProcessIncarnation.Boot(_clock),
            new OwnerEpochTracker(),
            timeProvider: _clock,
            commandDispatcher: dispatcher);

        var sweep = await outbox.RetireStaleIncarnationsAsync(default);
        Assert.Equal(0, sweep.DeadLettered);
        Assert.Equal(1, sweep.Released);

        var lease = Assert.Single(await DequeueAsync(db));
        var outcome = await outbox.ProcessLeaseAsync(lease, default);
        Assert.Equal(OutboxDispatchOutcome.Acked, outcome);
        Assert.Single(_bridge.Calls);
        Assert.NotNull((await service.GetReceiptAsync(command.CommandId, default))!.ResultJson);
        Assert.Equal("done", await SqlAsync(db, "SELECT status FROM queue_items WHERE queue_name='effects'"));
    }

    [Fact]
    public async Task SqliteCommandReceiptStore_MatchesNoeDbInitializerMigratedSchema()
    {
        string dbPath = Path.Combine(_directory.FullName, "noe.db");
        string backupDir = Path.Combine(_directory.FullName, "backups");
        var initializer = new NoeDbInitializer(timeProvider: _clock);
        await initializer.InitializeAsync(dbPath, backupDir);

        await using var db = await OpenAsync(useStoredOwnership: true);
        await SqlAsync(db, """
            INSERT INTO thread_owners (thread_id, owner_epoch, owner_peer_id, authority_term, authority_log_index, committed_at_ms)
            VALUES ('session', 7, 'owner', 3, 1, 0)
            """);

        var service = db.GetRequiredService<ICommandAdmissionService>();
        var decision = await service.AdmitAsync(Turn("migrated-cmd"), default);
        Assert.Equal(AdmissionOutcome.Admitted, decision.Outcome);
        Assert.Equal("turn", await SqlAsync(db, "SELECT kind FROM command_receipts WHERE command_id='migrated-cmd'"));
        Assert.Equal("thread_id,recorded_at_ms", await SqlAsync(db,
            "SELECT group_concat(name) FROM pragma_index_info('ix_command_receipts_thread_recorded')"));
        Assert.Equal("thread_id,command_id", await SqlAsync(db,
            "SELECT group_concat(name) FROM pragma_index_info('ux_command_receipts_thread_command')"));

        // Verify CommandReceiptSchemaSql produces the same column set as the EF migration.
        await using var fresh = new SqliteConnection("Data Source=:memory:");
        await fresh.OpenAsync();
        await using var cmd = fresh.CreateCommand();
        cmd.CommandText = CommandReceiptSchemaSql.SchemaSql;
        await cmd.ExecuteNonQueryAsync();
        var freshCols = new List<string>();
        cmd.CommandText = "SELECT name || ':' || type || ':' || \"notnull\" FROM pragma_table_info('command_receipts') ORDER BY cid";
        await using (var reader = await cmd.ExecuteReaderAsync())
        {
            while (await reader.ReadAsync())
                freshCols.Add(reader.GetString(0));
        }

        var migratedCols = await db.GetRequiredService<ISqliteWriteExecutor>().ExecuteAsync((unit, _) =>
        {
            using var q = unit.Connection.CreateCommand();
            q.Transaction = unit.Transaction;
            q.CommandText = "SELECT name || ':' || type || ':' || \"notnull\" FROM pragma_table_info('command_receipts') ORDER BY cid";
            var cols = new List<string>();
            using var r = q.ExecuteReader();
            while (r.Read())
                cols.Add(r.GetString(0));
            return ValueTask.FromResult(cols);
        });

        Assert.Equal(migratedCols, freshCols);
    }

    [Fact]
    public async Task RdurM3_LaneQualifiedOrderingKeys_KeepHousekeepingRunnableBehindLeasedTurn()
    {
        await using var db = await OpenAsync();
        var service = db.GetRequiredService<ICommandAdmissionService>();
        var turn = Turn("turn-head");
        var housekeeping = ThreadCommand.Create(new("hk-1"), new("session"), Epoch, ThreadCommandKind.Compact,
            DeliveryMode.Queue, foreground: false, """{"op":"compact"}""", DateTimeOffset.UnixEpoch);

        Assert.Equal(AdmissionOutcome.Admitted, (await service.AdmitAsync(turn, default)).Outcome);
        Assert.Equal(AdmissionOutcome.Admitted, (await service.AdmitAsync(housekeeping, default)).Outcome);

        var turnLease = Assert.Single(await DequeueAsync(db, QueueLane.Turns));
        Assert.Equal(FourLaneOutbox.OrderingKeyFor(new("session"), QueueLane.Turns), turnLease.OrderingKey);

        // Even while the turn head is leased/blocked on the same thread, housekeeping runs independently.
        var hkLease = Assert.Single(await DequeueAsync(db, QueueLane.Housekeeping));
        Assert.Equal(FourLaneOutbox.OrderingKeyFor(new("session"), QueueLane.Housekeeping), hkLease.OrderingKey);
        Assert.Equal("hk-1", hkLease.IdempotencyKey);
    }

    [Fact]
    public async Task RdurM4_FutureScheduledResume_DoesNotBlockImmediateForegroundTurnOnSameThread()
    {
        await using var db = await OpenAsync();
        var service = db.GetRequiredService<ICommandAdmissionService>();
        var resume = new UpstreamResumeRecord("session", "future-resume", _clock.GetUtcNow().AddHours(2), "api", 1, "ref", "limit");
        _bridge.Resumes = [resume];

        Assert.Equal(1, await db.GetRequiredService<UpstreamResumeImporter>().ImportAsync());
        var resumeCmdId = UpstreamResumeImporter.CommandIdFor("session", "future-resume");
        var storedKey = (string?)await SqlAsync(db,
            $"SELECT ordering_key FROM queue_items WHERE idempotency_key = '{resumeCmdId.Value}'");
        Assert.Equal($"thread:session:resume:{resumeCmdId.Value}", storedKey);

        var foregroundTurn = Turn("fg-now", DeliveryMode.Queue, foreground: true, thread: "session");
        Assert.Equal(AdmissionOutcome.Admitted, (await service.AdmitAsync(foregroundTurn, default)).Outcome);

        // The invisible future resume must not block the foreground turn on the same thread.
        var lease = Assert.Single(await DequeueAsync(db, QueueLane.Turns));
        Assert.Equal("fg-now", lease.IdempotencyKey);
        Assert.Equal(FourLaneOutbox.OrderingKeyFor(new("session"), QueueLane.Turns), lease.OrderingKey);

        // Once the scheduled time arrives, the resume itself becomes runnable too.
        _clock.Advance(TimeSpan.FromHours(2));
        var resumeLease = Assert.Single(await DequeueAsync(db, QueueLane.Turns));
        Assert.Equal(resumeCmdId.Value, resumeLease.IdempotencyKey);
    }

    [Fact]
    public async Task RdurM5_SqliteStartupSweep_LeavesFreshMaxAttemptsOneEffectUntouchedAndRunnable()
    {
        await using var db = await OpenAsync();
        var queue = db.GetRequiredService<INoeQueue>();
        var writer = db.GetRequiredService<ISqliteWriteExecutor>();
        var incarnation = ProcessIncarnation.Boot(_clock);
        var handlers = new OutboxEffectHandlerRegistry([new NoOpHandler("turn.once")]);
        var outbox = new FourLaneOutbox(
            queue,
            handlers,
            incarnation,
            new OwnerEpochTracker(),
            timeProvider: _clock,
            writer: writer);

        var enqueued = await outbox.EnqueueAsync(new OutboxEffectRequest
        {
            EffectType = "turn.once",
            Lane = QueueLane.Turns,
            ThreadId = new("session"),
            OwnerEpoch = Epoch,
            MaxAttempts = 1,
            PayloadJson = "{}",
        }, default);
        Assert.True(enqueued.IsSuccess);

        var report = await outbox.RetireStaleIncarnationsAsync(default);
        Assert.Equal(0, report.DeadLettered);
        Assert.Equal(0, report.Retired);
        Assert.Equal(1, report.Released);
        Assert.Equal("ready", await SqlAsync(db, "SELECT status FROM queue_items WHERE queue_name = 'effects'"));
        Assert.Equal(0L, await SqlAsync(db, "SELECT attempts FROM queue_items WHERE queue_name = 'effects'"));

        var lease = Assert.Single(await DequeueAsync(db, QueueLane.Turns));
        Assert.Equal(1, lease.Attempt);
        Assert.Equal(OutboxDispatchOutcome.Acked, await outbox.ProcessLeaseAsync(lease, default));
        Assert.Equal("done", await SqlAsync(db, "SELECT status FROM queue_items WHERE queue_name = 'effects'"));
    }

    [Fact]
    public async Task RReldqH4_RestoreQuarantineAndIncompleteProjections_BlockAdmissionDispatchAndCompletion()
    {
        await using var db = await OpenAsync();
        await SqlAsync(db, Noe.Authority.ModeA.ModeAAuthoritySchemaSql.Create);
        await SqlAsync(db, """
            INSERT INTO authority_terms (term, mode, authority_peer_id, start_log_index, reason, started_at_ms)
            VALUES (3, 'anchor_authoritative', 'owner', 0, 'bootstrap', 0);
            INSERT INTO authority_local_state (key, value) VALUES ('local_peer_id', 'owner');
            INSERT INTO authority_local_state (key, value) VALUES ('highest_observed_epoch', '3');
            INSERT INTO authority_local_state (key, value) VALUES ('quarantined', 'false');
            INSERT INTO authority_local_state (key, value) VALUES ('applied_projection_index', '0');
            """);

        var service = db.GetRequiredService<ICommandAdmissionService>();
        var dispatcher = db.GetRequiredService<AdmittedCommandDispatcher>();

        // Admit a command while healthy so we can test dispatch & completion quarantine fences too.
        var healthyCmd = Turn("h4-healthy");
        Assert.Equal(AdmissionOutcome.Admitted, (await service.AdmitAsync(healthyCmd, default)).Outcome);
        var healthyLease = Assert.Single(await DequeueAsync(db));

        // 1. Restore quarantine in authority_local_state blocks admission AND dispatch.
        await SqlAsync(db, "UPDATE authority_local_state SET value = 'true' WHERE key = 'quarantined'");
        var quarantinedAdmit = await service.AdmitAsync(Turn("h4-quarantined"), default);
        Assert.Equal(AdmissionOutcome.RejectedPolicy, quarantinedAdmit.Outcome);
        Assert.Equal("Quarantined", quarantinedAdmit.Reason);

        Assert.Equal(CommandDispatchOutcome.Requeued, await dispatcher.DispatchAsync(healthyLease));
        Assert.Equal("Quarantined", await SqlAsync(db, "SELECT last_error FROM queue_items WHERE idempotency_key = 'h4-healthy'"));
        Assert.Empty(_bridge.Calls);

        // 2. Clear DB quarantine, simulate incomplete authority projection (log_index = 2, applied = 1).
        await SqlAsync(db, """
            UPDATE authority_local_state SET value = 'false' WHERE key = 'quarantined';
            UPDATE authority_local_state SET value = '1' WHERE key = 'applied_projection_index';
            INSERT INTO authority_log (log_index, term, authority_peer_id, command_id, kind, payload_digest, payload_json, committed_at_ms)
            VALUES (2, 3, 'owner', 'auth-cmd-2', 'noop', '0000000000000000000000000000000000000000000000000000000000000000', '{}', 0);
            """);
        var unprojectedAdmit = await service.AdmitAsync(Turn("h4-unprojected"), default);
        Assert.Equal(AdmissionOutcome.RejectedPolicy, unprojectedAdmit.Outcome);
        Assert.Equal("ProjectionsIncomplete", unprojectedAdmit.Reason);

        var lease2 = Assert.Single(await DequeueAsync(db));
        Assert.Equal(CommandDispatchOutcome.Requeued, await dispatcher.DispatchAsync(lease2));
        Assert.Equal("ProjectionsIncomplete", await SqlAsync(db, "SELECT last_error FROM queue_items WHERE idempotency_key = 'h4-healthy'"));
        Assert.Empty(_bridge.Calls);

        // 3. Catch up projections, then quarantine during submit -> completion must not commit result_json.
        await SqlAsync(db, "UPDATE authority_local_state SET value = '2' WHERE key = 'applied_projection_index'");
        var lease3 = Assert.Single(await DequeueAsync(db));
        string quarantineFile = Path.Combine(_directory.FullName, Noe.Data.Backup.RestoreQuarantineState.QuarantineFileName);
        _bridge.OnSubmit = () => File.WriteAllText(quarantineFile, """{"quarantined":true}""");
        Assert.Equal(CommandDispatchOutcome.Requeued, await dispatcher.DispatchAsync(lease3));
        Assert.Null((await service.GetReceiptAsync(healthyCmd.CommandId, default))!.ResultJson);

        // 4. Remove quarantine marker and complete cleanly.
        File.Delete(quarantineFile);
        _bridge.OnSubmit = null;
        var lease4 = Assert.Single(await DequeueAsync(db));
        Assert.Equal(CommandDispatchOutcome.Completed, await dispatcher.DispatchAsync(lease4));
        Assert.NotNull((await service.GetReceiptAsync(healthyCmd.CommandId, default))!.ResultJson);
    }

    [Fact]
    public async Task RReldqH4_TransactionalTermDetectsSameBatchTransition_AndAllowsOfflineNonAuthorityOwner()
    {
        await using var db = await OpenAsync();
        await SqlAsync(db, Noe.Authority.ModeA.ModeAAuthoritySchemaSql.Create);
        // Authority holder is a DIFFERENT peer ('anchor-remote'), while Local ('owner') owns the thread offline.
        await SqlAsync(db, """
            INSERT INTO authority_terms (term, mode, authority_peer_id, start_log_index, reason, started_at_ms)
            VALUES (3, 'anchor_authoritative', 'anchor-remote', 0, 'bootstrap', 0);
            INSERT INTO authority_local_state (key, value) VALUES ('local_peer_id', 'owner');
            INSERT INTO authority_local_state (key, value) VALUES ('highest_observed_epoch', '3');
            INSERT INTO authority_local_state (key, value) VALUES ('quarantined', 'false');
            INSERT INTO authority_local_state (key, value) VALUES ('applied_projection_index', '0');
            """);

        var service = db.GetRequiredService<ICommandAdmissionService>();
        var dispatcher = db.GetRequiredService<AdmittedCommandDispatcher>();

        // Non-authority thread owner legitimately admits and dispatches offline.
        var offlineCmd = Turn("h4-offline");
        var decision = await service.AdmitAsync(offlineCmd, default);
        Assert.Equal(AdmissionOutcome.Admitted, decision.Outcome);
        var offlineLease = Assert.Single(await DequeueAsync(db));
        Assert.Equal(CommandDispatchOutcome.Completed, await dispatcher.DispatchAsync(offlineLease));

        // Now admit a second command at term 3, then transition authority_terms to term 4 in SQLite
        // WITHOUT updating the cached _term field (simulating a same-batch / unpublished term transition).
        var staleTermCmd = Turn("h4-same-batch-term");
        Assert.Equal(AdmissionOutcome.Admitted, (await service.AdmitAsync(staleTermCmd, default)).Outcome);
        var lease = Assert.Single(await DequeueAsync(db));

        await SqlAsync(db, """
            UPDATE authority_terms SET ended_at_ms = 100 WHERE term = 3;
            INSERT INTO authority_terms (term, mode, authority_peer_id, start_log_index, reason, started_at_ms)
            VALUES (4, 'anchor_authoritative', 'anchor-remote', 0, 'transfer', 100);
            UPDATE authority_local_state SET value = '4' WHERE key = 'highest_observed_epoch';
            """);
        // Cached _term is still 3, yet transactional check observes term 4 and fences dispatch!
        Assert.Equal(new AuthorityTerm(3), _term);
        Assert.Equal(CommandDispatchOutcome.DeadLettered, await dispatcher.DispatchAsync(lease));
        Assert.Equal("StaleTerm", await SqlAsync(db, "SELECT last_error FROM queue_items WHERE idempotency_key = 'h4-same-batch-term'"));
        Assert.Single(_bridge.Calls);
    }

    [Fact]
    public async Task RRegitcH13_FrozenColumnAndUncommittedTransferActivation_BlockAdmission()
    {
        await using var db = await OpenAsync(useStoredOwnership: true);
        await SqlAsync(db, """
            CREATE TABLE thread_owners (
                thread_id TEXT NOT NULL,
                owner_epoch INTEGER NOT NULL,
                owner_peer_id TEXT NOT NULL,
                authority_term INTEGER NOT NULL,
                authority_log_index INTEGER NOT NULL,
                transfer_id TEXT,
                committed_at_ms INTEGER NOT NULL,
                superseded_at_ms INTEGER,
                frozen INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (thread_id, owner_epoch)
            ) STRICT;
            CREATE TABLE thread_transfers (
                transfer_id TEXT PRIMARY KEY,
                command_id TEXT NOT NULL,
                thread_id TEXT NOT NULL,
                from_peer_id TEXT NOT NULL,
                from_epoch INTEGER NOT NULL,
                to_peer_id TEXT NOT NULL,
                transfer_trigger TEXT NOT NULL,
                carry_children_as_branches INTEGER NOT NULL,
                package_digest TEXT,
                state TEXT NOT NULL,
                authority_term INTEGER NOT NULL,
                reason TEXT,
                created_at_ms INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL
            ) STRICT;
            INSERT INTO thread_owners (thread_id, owner_epoch, owner_peer_id, authority_term, authority_log_index, committed_at_ms, frozen)
            VALUES ('frozen-thread', 7, 'owner', 3, 1, 0, 1);
            INSERT INTO thread_owners (thread_id, owner_epoch, owner_peer_id, authority_term, authority_log_index, transfer_id, committed_at_ms, frozen)
            VALUES ('replayed-thread', 7, 'owner', 3, 2, 'tx-replay-1', 0, 0);
            """);

        var service = db.GetRequiredService<ICommandAdmissionService>();

        // 1. frozen = 1 blocks admission until cleared.
        var frozenDecision = await service.AdmitAsync(Turn("cmd-frozen", thread: "frozen-thread"), default);
        Assert.Equal(AdmissionOutcome.RejectedPolicy, frozenDecision.Outcome);
        Assert.Equal("ThreadFrozen", frozenDecision.Reason);

        await SqlAsync(db, "UPDATE thread_owners SET frozen = 0 WHERE thread_id = 'frozen-thread'");
        Assert.Equal(AdmissionOutcome.Admitted, (await service.AdmitAsync(Turn("cmd-unfrozen", thread: "frozen-thread"), default)).Outcome);

        // 2. Follower-replayed ownership with transfer_id and no destination_activated row blocks admission until activated.
        var unactivated = await service.AdmitAsync(Turn("cmd-unactivated", thread: "replayed-thread"), default);
        Assert.Equal(AdmissionOutcome.RejectedPolicy, unactivated.Outcome);
        Assert.Equal("ThreadFrozen", unactivated.Reason);

        await SqlAsync(db, """
            INSERT INTO thread_transfers (
                transfer_id, command_id, thread_id, from_peer_id, from_epoch, to_peer_id,
                transfer_trigger, carry_children_as_branches, state, authority_term, created_at_ms, updated_at_ms)
            VALUES ('tx-replay-1', 'xfer-cmd-1', 'replayed-thread', 'other', 6, 'owner', 'rebalance', 0, 'destination_activated', 3, 0, 0);
            """);
        Assert.Equal(AdmissionOutcome.Admitted, (await service.AdmitAsync(Turn("cmd-activated", thread: "replayed-thread"), default)).Outcome);
    }

    [Fact]
    public async Task RReldqH7_DiWiredOutboxStartupSweep_MaxAttemptsOneSurvivesClockAdvancePastLeaseExpiry()
    {
        await using var db = await OpenAsync(configure: services =>
        {
            services.AddSingleton<IOutboxEffectHandler>(new NoOpHandler("turn.once"));
            services.AddNoeExecutionEvents(o => o.HostOutboxWorkers = false);
        });

        var outbox = db.GetRequiredService<FourLaneOutbox>();
        var queue = db.GetRequiredService<INoeQueue>();
        var maintenance = db.GetRequiredService<IQueueMaintenance>();

        var enqueued = await outbox.EnqueueAsync(new OutboxEffectRequest
        {
            EffectType = "turn.once",
            Lane = QueueLane.Turns,
            ThreadId = new("session"),
            OwnerEpoch = Epoch,
            MaxAttempts = 1,
            PayloadJson = "{}",
        }, default);
        Assert.True(enqueued.IsSuccess);

        var report = await outbox.RetireStaleIncarnationsAsync(default);
        Assert.Equal(0, report.DeadLettered);
        Assert.Equal(0, report.Retired);
        Assert.Equal(1, report.Released);

        // Advance clock well past visibility timeout and run expired lease recovery:
        // direct SQLite sweep never leased or consumed an attempt, so the max_attempts=1 row survives!
        _clock.Advance(outbox.Options.VisibilityTimeout + TimeSpan.FromMinutes(1));
        await maintenance.RecoverExpiredLeasesAsync(default);

        Assert.Equal("ready", await SqlAsync(db, "SELECT status FROM queue_items WHERE queue_name = 'effects'"));
        Assert.Equal(0L, await SqlAsync(db, "SELECT attempts FROM queue_items WHERE queue_name = 'effects'"));

        var lease = Assert.Single(await queue.DequeueAsync(Effects, QueueLane.Turns, 1, TimeSpan.FromSeconds(30), default));
        Assert.Equal(1, lease.Attempt);
        Assert.Equal(OutboxDispatchOutcome.Acked, await outbox.ProcessLeaseAsync(lease, default));
        Assert.Equal("done", await SqlAsync(db, "SELECT status FROM queue_items WHERE queue_name = 'effects'"));
    }

    [Fact]
    public async Task RRegitcH12_UnroutedAdmittedCommand_AttemptNeutralReleaseWhenWriterWired()
    {
        await using var db = await OpenAsync();
        var service = db.GetRequiredService<ICommandAdmissionService>();
        var queue = db.GetRequiredService<INoeQueue>();
        var writer = db.GetRequiredService<ISqliteWriteExecutor>();
        var maintenance = db.GetRequiredService<IQueueMaintenance>();

        var cmd = Turn("h12-unrouted");
        Assert.Equal(AdmissionOutcome.Admitted, (await service.AdmitAsync(cmd, default)).Outcome);
        await SqlAsync(db, "UPDATE queue_items SET max_attempts = 1 WHERE idempotency_key = 'h12-unrouted'");

        // Outbox WITH ISqliteWriteExecutor and WITHOUT AdmittedCommandDispatcher.
        var outbox = new FourLaneOutbox(
            queue,
            new OutboxEffectHandlerRegistry(),
            ProcessIncarnation.Boot(_clock),
            new OwnerEpochTracker(),
            timeProvider: _clock,
            writer: writer);

        var lease = Assert.Single(await DequeueAsync(db));
        Assert.Equal(1, lease.Attempt);
        Assert.Equal(OutboxDispatchOutcome.Released, await outbox.ProcessLeaseAsync(lease, default));

        Assert.Equal("ready", await SqlAsync(db, "SELECT status FROM queue_items WHERE idempotency_key = 'h12-unrouted'"));
        Assert.Equal(0L, await SqlAsync(db, "SELECT attempts FROM queue_items WHERE idempotency_key = 'h12-unrouted'"));
        Assert.Equal(DBNull.Value, await SqlAsync(db, "SELECT lease_token FROM queue_items WHERE idempotency_key = 'h12-unrouted'"));

        // Advancing clock past lease expiry does NOT kill the released max_attempts=1 row.
        _clock.Advance(TimeSpan.FromMinutes(5));
        await maintenance.RecoverExpiredLeasesAsync(default);
        Assert.Equal("ready", await SqlAsync(db, "SELECT status FROM queue_items WHERE idempotency_key = 'h12-unrouted'"));

        // Dedicated command dispatcher can now dequeue and complete it.
        var secondLease = Assert.Single(await DequeueAsync(db));
        Assert.Equal(1, secondLease.Attempt);
        Assert.Equal(CommandDispatchOutcome.Completed,
            await db.GetRequiredService<AdmittedCommandDispatcher>().DispatchAsync(secondLease));
    }

    [Fact]
    public async Task RRegitcM5_ControlAndHousekeepingAdmittedCommands_SerializedUnderLaneCapOfOne()
    {
        await using var db = await OpenAsync();
        var service = db.GetRequiredService<ICommandAdmissionService>();
        var queue = db.GetRequiredService<INoeQueue>();
        var writer = db.GetRequiredService<ISqliteWriteExecutor>();
        var dispatcher = db.GetRequiredService<AdmittedCommandDispatcher>();

        var options = new FourLaneOutboxOptions
        {
            Control = new OutboxLaneLimits(1, 1, TimeSpan.FromSeconds(5)),
            Housekeeping = new OutboxLaneLimits(1, 1, TimeSpan.FromSeconds(5)),
        };
        var outbox = new FourLaneOutbox(
            queue,
            new OutboxEffectHandlerRegistry(),
            ProcessIncarnation.Boot(_clock),
            new OwnerEpochTracker(),
            options,
            timeProvider: _clock,
            commandDispatcher: dispatcher,
            writer: writer);

        // Two independent control commands on distinct threads (different ordering keys).
        Assert.Equal(AdmissionOutcome.Admitted, (await service.AdmitAsync(Turn("ctrl-1", DeliveryMode.Interrupt, thread: "t1"), default)).Outcome);
        Assert.Equal(AdmissionOutcome.Admitted, (await service.AdmitAsync(Turn("ctrl-2", DeliveryMode.Interrupt, thread: "t2"), default)).Outcome);

        var controlLeases = await DequeueAsync(db, QueueLane.Control);
        Assert.Equal(2, controlLeases.Count);

        var firstEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseFirst = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        int active = 0;
        int maxConcurrent = 0;
        _bridge.OnSubmitAsync = async (cmd, _) =>
        {
            int nowActive = Interlocked.Increment(ref active);
            int seen;
            do
            {
                seen = Volatile.Read(ref maxConcurrent);
            } while (nowActive > seen && Interlocked.CompareExchange(ref maxConcurrent, nowActive, seen) != seen);

            try
            {
                if (cmd.Command.CommandId.Value is "ctrl-1" or "hk-1")
                {
                    firstEntered.TrySetResult();
                    await releaseFirst.Task;
                }
            }
            finally
            {
                Interlocked.Decrement(ref active);
            }
        };

        var c1 = outbox.ProcessLeaseAsync(controlLeases[0], default).AsTask();
        await firstEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var c2 = outbox.ProcessLeaseAsync(controlLeases[1], default).AsTask();

        // Second control command must wait on the Control lane permit (HardCap = 1).
        await Task.Delay(50);
        Assert.Equal(1, Volatile.Read(ref maxConcurrent));
        Assert.Equal(1, outbox.GetLaneSnapshot(QueueLane.Control).WaitingForPermit);
        Assert.False(c2.IsCompleted);

        releaseFirst.TrySetResult();
        var controlOutcomes = await Task.WhenAll(c1, c2).WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal([OutboxDispatchOutcome.Acked, OutboxDispatchOutcome.Acked], controlOutcomes);
        Assert.Equal(1, Volatile.Read(ref maxConcurrent));

        // Repeat for two independent housekeeping commands on distinct threads under Housekeeping HardCap = 1.
        firstEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        releaseFirst = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        maxConcurrent = 0;

        var hk1 = ThreadCommand.Create(new("hk-1"), new("t1"), Epoch, ThreadCommandKind.Compact,
            DeliveryMode.Queue, foreground: false, """{"op":"compact"}""", DateTimeOffset.UnixEpoch);
        var hk2 = ThreadCommand.Create(new("hk-2"), new("t2"), Epoch, ThreadCommandKind.Compact,
            DeliveryMode.Queue, foreground: false, """{"op":"compact"}""", DateTimeOffset.UnixEpoch);
        Assert.Equal(AdmissionOutcome.Admitted, (await service.AdmitAsync(hk1, default)).Outcome);
        Assert.Equal(AdmissionOutcome.Admitted, (await service.AdmitAsync(hk2, default)).Outcome);

        var hkLeases = await DequeueAsync(db, QueueLane.Housekeeping);
        Assert.Equal(2, hkLeases.Count);

        var h1 = outbox.ProcessLeaseAsync(hkLeases[0], default).AsTask();
        await firstEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var h2 = outbox.ProcessLeaseAsync(hkLeases[1], default).AsTask();

        await Task.Delay(50);
        Assert.Equal(1, Volatile.Read(ref maxConcurrent));
        Assert.Equal(1, outbox.GetLaneSnapshot(QueueLane.Housekeeping).WaitingForPermit);

        releaseFirst.TrySetResult();
        var hkOutcomes = await Task.WhenAll(h1, h2).WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal([OutboxDispatchOutcome.Acked, OutboxDispatchOutcome.Acked], hkOutcomes);
        Assert.Equal(1, Volatile.Read(ref maxConcurrent));
    }

    [Fact]
    public async Task RReldqM6_SqliteStartupSweep_RollbackRetainsTrackingAndLaterLaneFailurePreservesEarlierRetirements()
    {
        await using var db = await OpenAsync();
        var queue = db.GetRequiredService<INoeQueue>();
        var writer = db.GetRequiredService<ISqliteWriteExecutor>();
        var handlers = new OutboxEffectHandlerRegistry([
            new NoOpHandler("control.test"),
            new NoOpHandler("housekeeping.test"),
        ]);

        // Part A: Rollback inside startup sweep write unit retains in-memory tracking.
        var epochs = new OwnerEpochTracker();
        var incarnationA = ProcessIncarnation.Boot(_clock);
        var outboxA = new FourLaneOutbox(queue, handlers, incarnationA, epochs, timeProvider: _clock, writer: writer);
        var threadA = new ThreadId("m6-rollback");
        var enqA = await outboxA.EnqueueAsync(new OutboxEffectRequest
        {
            EffectType = "control.test",
            Lane = QueueLane.Control,
            ThreadId = threadA,
            OwnerEpoch = new OwnerEpoch(1),
            PayloadJson = "{}",
        }, default);
        Assert.True(enqA.IsSuccess);
        epochs.Advance(threadA, new OwnerEpoch(2));

        // Pre-create table and inject a trigger that aborts persisting retirement, rolling back the lane write unit.
        await SqlAsync(db, FourLaneOutbox.PendingRetirementsSchemaSql);
        await SqlAsync(db, """
            CREATE TRIGGER fail_retirement_persist BEFORE INSERT ON execution_pending_retirements
            BEGIN SELECT RAISE(ABORT, 'injected retirement persist failure'); END;
            """);

        await Assert.ThrowsAsync<SqliteException>(() => outboxA.RetireStaleIncarnationsAsync(default).AsTask());
        await SqlAsync(db, "DROP TRIGGER fail_retirement_persist");

        // Row is still 'ready' AND in-memory tracking was NOT lost before commit: RetireStaleEpochAsync cancels it!
        Assert.Equal("ready", await SqlAsync(db, "SELECT status FROM queue_items WHERE queue_name = 'effects'"));
        var epochReport = await outboxA.RetireStaleEpochAsync(threadA, new OwnerEpoch(2), default);
        Assert.Equal(1, epochReport.Retired);
        Assert.Equal("cancelled", await SqlAsync(db, "SELECT status FROM queue_items WHERE queue_name = 'effects'"));

        // Part B: Failure in a later lane never loses retirement records for an earlier already-committed lane.
        var crashedIncarnation = ProcessIncarnation.Boot(_clock);
        var crashed = new FourLaneOutbox(queue, handlers, crashedIncarnation, new OwnerEpochTracker(), timeProvider: _clock, writer: writer);
        await crashed.EnqueueAsync(new OutboxEffectRequest
        {
            EffectType = "control.test",
            Lane = QueueLane.Control,
            ThreadId = new("m6-lane1"),
            OwnerEpoch = new OwnerEpoch(1),
            PayloadJson = "{}",
        }, default);
        await crashed.EnqueueAsync(new OutboxEffectRequest
        {
            EffectType = "housekeeping.test",
            Lane = QueueLane.Housekeeping,
            ThreadId = new("m6-lane4"),
            OwnerEpoch = new OwnerEpoch(1),
            PayloadJson = "{}",
        }, default);

        await SqlAsync(db, """
            CREATE TRIGGER fail_housekeeping_dead BEFORE UPDATE ON queue_items
            WHEN NEW.lane = 'housekeeping' AND NEW.status = 'dead'
            BEGIN SELECT RAISE(ABORT, 'injected housekeeping failure'); END;
            """);

        var restarted = new FourLaneOutbox(queue, handlers, ProcessIncarnation.Boot(_clock), new OwnerEpochTracker(), timeProvider: _clock, writer: writer);
        await Assert.ThrowsAsync<SqliteException>(() => restarted.RetireStaleIncarnationsAsync(default).AsTask());

        // Control lane committed and recorded its retirement immediately before Housekeeping failed!
        var recordedControl = Assert.Single(restarted.Retirements.Snapshot());
        Assert.Equal(QueueLane.Control, recordedControl.Lane);
        Assert.Equal(OutboxRetirementReason.StaleIncarnation, recordedControl.Reason);
        Assert.Equal(0L, await SqlAsync(db, "SELECT COUNT(*) FROM execution_pending_retirements"));

        // Dropping the trigger allows Housekeeping to retire on retry without duplicating Control.
        await SqlAsync(db, "DROP TRIGGER fail_housekeeping_dead");
        var retryReport = await restarted.RetireStaleIncarnationsAsync(default);
        Assert.Equal(1, retryReport.Retired);
        Assert.Equal(2, restarted.Retirements.Snapshot().Count);
    }

    [Fact]
    public async Task RReexec2_RestoreQuarantinedKey_BlocksReadinessEvenWhenQuarantinedIsFalse()
    {
        await using var db = await OpenAsync();
        await SqlAsync(db, ModeAAuthoritySchemaSql.Create);
        await SqlAsync(db, """
            INSERT INTO authority_terms (term, mode, authority_peer_id, start_log_index, reason, started_at_ms)
            VALUES (3, 'anchor_authoritative', 'owner', 0, 'bootstrap', 0);
            INSERT INTO authority_local_state (key, value) VALUES ('local_peer_id', 'owner');
            INSERT INTO authority_local_state (key, value) VALUES ('highest_observed_epoch', '3');
            INSERT INTO authority_local_state (key, value) VALUES ('quarantined', 'false');
            INSERT INTO authority_local_state (key, value) VALUES ('restore_quarantined', 'true');
            INSERT INTO authority_local_state (key, value) VALUES ('applied_projection_index', '0');
            """);

        var service = db.GetRequiredService<ICommandAdmissionService>();
        var blocked = await service.AdmitAsync(Turn("reexec2-rq-both"), default);
        Assert.Equal(AdmissionOutcome.RejectedPolicy, blocked.Outcome);
        Assert.Equal("Quarantined", blocked.Reason);

        // Also blocks when 'quarantined' row is absent completely and no file marker exists.
        await SqlAsync(db, "DELETE FROM authority_local_state WHERE key = 'quarantined'");
        var blockedOnlyRestore = await service.AdmitAsync(Turn("reexec2-rq-only"), default);
        Assert.Equal(AdmissionOutcome.RejectedPolicy, blockedOnlyRestore.Outcome);
        Assert.Equal("Quarantined", blockedOnlyRestore.Reason);

        // Clearing 'restore_quarantined' unblocks readiness.
        await SqlAsync(db, "UPDATE authority_local_state SET value = 'false' WHERE key = 'restore_quarantined'");
        var allowed = await service.AdmitAsync(Turn("reexec2-rq-clear"), default);
        Assert.Equal(AdmissionOutcome.Admitted, allowed.Outcome);
    }

    [Fact]
    public async Task RReexec2_UnroutedAdmittedCommand_AttemptNeutralReleaseAppliesBackoff()
    {
        await using var db = await OpenAsync();
        var service = db.GetRequiredService<ICommandAdmissionService>();
        var queue = db.GetRequiredService<INoeQueue>();
        var writer = db.GetRequiredService<ISqliteWriteExecutor>();

        var cmd = Turn("reexec2-backoff");
        Assert.Equal(AdmissionOutcome.Admitted, (await service.AdmitAsync(cmd, default)).Outcome);

        var outbox = new FourLaneOutbox(
            queue,
            new OutboxEffectHandlerRegistry(),
            ProcessIncarnation.Boot(_clock),
            new OwnerEpochTracker(),
            timeProvider: _clock,
            writer: writer);

        var lease = Assert.Single(await DequeueAsync(db));
        Assert.Equal(1, lease.Attempt);
        long releasedAtMs = _clock.GetUtcNow().ToUnixTimeMilliseconds();

        Assert.Equal(OutboxDispatchOutcome.Released, await outbox.ProcessLeaseAsync(lease, default));

        Assert.Equal("ready", await SqlAsync(db, "SELECT status FROM queue_items WHERE idempotency_key = 'reexec2-backoff'"));
        Assert.Equal(0L, await SqlAsync(db, "SELECT attempts FROM queue_items WHERE idempotency_key = 'reexec2-backoff'"));
        long visibleAtMs = (long)(await SqlAsync(db, "SELECT visible_at_ms FROM queue_items WHERE idempotency_key = 'reexec2-backoff'"))!;
        Assert.True(visibleAtMs >= releasedAtMs + 1000, $"Expected visible_at_ms ({visibleAtMs}) >= {releasedAtMs + 1000}.");

        // Immediate dequeue before backoff elapses returns nothing (no tight hot loop).
        Assert.Empty(await DequeueAsync(db));

        // After advancing TimeProvider past the 1s retry delay, the item becomes visible again with attempts intact.
        _clock.Advance(FourLaneOutbox.UnroutedCommandRetryDelay);
        var secondLease = Assert.Single(await DequeueAsync(db));
        Assert.Equal(1, secondLease.Attempt);
        Assert.Equal("reexec2-backoff", secondLease.IdempotencyKey);
    }

    [Fact]
    public async Task RReexec2_AreProjectionsReady_RejectsAheadCursorAndAnchorNotReady()
    {
        await using var db = await OpenAsync();
        await SqlAsync(db, ModeAAuthoritySchemaSql.Create);
        await SqlAsync(db, """
            INSERT INTO authority_terms (term, mode, authority_peer_id, start_log_index, reason, started_at_ms)
            VALUES (3, 'anchor_authoritative', 'owner', 0, 'bootstrap', 0);
            INSERT INTO authority_local_state (key, value) VALUES ('local_peer_id', 'owner');
            INSERT INTO authority_local_state (key, value) VALUES ('highest_observed_epoch', '3');
            INSERT INTO authority_local_state (key, value) VALUES ('quarantined', 'false');
            INSERT INTO authority_local_state (key, value) VALUES ('applied_projection_index', '0');
            """);

        var writer = db.GetRequiredService<ISqliteWriteExecutor>();
        var guard = new SqliteExecutionReadinessGuard();

        // Empty authority_log with applied == 0 is ready.
        var emptyOk = await writer.ExecuteAsync((unit, _) =>
            ValueTask.FromResult(guard.CheckReadiness(unit, new("session"), new AuthorityTerm(3))));
        Assert.True(emptyOk.IsReady);

        // applied > maxLogIndex (on empty log: 5 > 0) is rejected.
        await SqlAsync(db, "UPDATE authority_local_state SET value = '5' WHERE key = 'applied_projection_index'");
        var aheadEmpty = await writer.ExecuteAsync((unit, _) =>
            ValueTask.FromResult(guard.CheckReadiness(unit, new("session"), new AuthorityTerm(3))));
        Assert.Equal(ExecutionReadinessStatus.ProjectionsIncomplete, aheadEmpty.Status);

        // applied > maxLogIndex (on non-empty log: 3 > 2) is rejected.
        await SqlAsync(db, """
            INSERT INTO authority_log (log_index, term, authority_peer_id, command_id, kind, payload_digest, payload_json, committed_at_ms)
            VALUES (2, 3, 'owner', 'auth-2', 'noop', '0000000000000000000000000000000000000000000000000000000000000000', '{}', 0);
            UPDATE authority_local_state SET value = '3' WHERE key = 'applied_projection_index';
            """);
        var aheadNonEmpty = await writer.ExecuteAsync((unit, _) =>
            ValueTask.FromResult(guard.CheckReadiness(unit, new("session"), new AuthorityTerm(3))));
        Assert.Equal(ExecutionReadinessStatus.ProjectionsIncomplete, aheadNonEmpty.Status);

        // applied == maxLogIndex passes when no AnchorAuthorityLog blocks it.
        await SqlAsync(db, "UPDATE authority_local_state SET value = '2' WHERE key = 'applied_projection_index'");
        var caughtUp = await writer.ExecuteAsync((unit, _) =>
            ValueTask.FromResult(guard.CheckReadiness(unit, new("session"), new AuthorityTerm(3))));
        Assert.True(caughtUp.IsReady);

        // Even when SQLite tables exist and applied == maxLogIndex, AnchorAuthorityLog.ProjectionsReady == false blocks readiness.
        var unstartedAnchor = new AnchorAuthorityLog(
            writer,
            db.GetRequiredService<ICommitNotifier>(),
            db.GetRequiredService<SqliteReadConnectionPool>(),
            _clock,
            new ModeAOptions(Local, NodeRole.Anchor, Local, _ => NodeRole.Anchor));
        Assert.False(unstartedAnchor.ProjectionsReady);

        var anchorGuard = new SqliteExecutionReadinessGuard(unstartedAnchor);
        var anchorBlocked = await writer.ExecuteAsync((unit, _) =>
            ValueTask.FromResult(anchorGuard.CheckReadiness(unit, new("session"), new AuthorityTerm(3))));
        Assert.Equal(ExecutionReadinessStatus.ProjectionsIncomplete, anchorBlocked.Status);
    }

    [Fact]
    public async Task RReexec2_DiWiring_SharesSingleTurnsSemaphoreBetweenOutboxAndDispatcher()
    {
        static ForegroundReservedSemaphore GetTurnsSemaphore(FourLaneOutbox outbox)
        {
            var lanesField = typeof(FourLaneOutbox).GetField("_lanes", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic)!;
            var lanes = (System.Collections.IDictionary)lanesField.GetValue(outbox)!;
            var laneState = lanes[QueueLane.Turns]!;
            return (ForegroundReservedSemaphore)laneState.GetType().GetProperty("Permits")!.GetValue(laneState)!;
        }

        static ForegroundReservedSemaphore GetDispatcherTurnsSemaphore(AdmittedCommandDispatcher dispatcher)
        {
            var permitsField = typeof(AdmittedCommandDispatcher).GetField("_lanePermits", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic)!;
            var permits = (System.Collections.IDictionary)permitsField.GetValue(dispatcher)!;
            var entry = permits[QueueLane.Turns]!;
            return (ForegroundReservedSemaphore)entry.GetType().GetField("Item1")!.GetValue(entry)!;
        }

        // Order 1: AddNoeExecutionEvents then AddNoeCommandAdmission.
        {
            var services = new ServiceCollection();
            services.AddSingleton<TimeProvider>(_clock);
            services.AddSingleton<IThreadOwnershipProvider>(_ownership);
            services.AddSingleton<ISessionBridgeDispatcher>(_bridge);
            services.AddNoeSqliteWriters(_directory.FullName);
            services.AddNoeQueueEngine();
            services.AddNoeExecutionEvents(o =>
            {
                o.HostOutboxWorkers = false;
                o.Outbox.Turns = new OutboxLaneLimits(Soft: 2, HardCap: 3, SlotWait: TimeSpan.FromSeconds(5), ReservedForeground: 1);
            });
            services.AddNoeCommandAdmission(Local, () => _term);

            await using var sp = services.BuildServiceProvider();
            var shared = sp.GetRequiredService<ForegroundReservedSemaphore>();
            var outbox = sp.GetRequiredService<FourLaneOutbox>();
            var dispatcher = sp.GetRequiredService<AdmittedCommandDispatcher>();
            Assert.Same(shared, GetTurnsSemaphore(outbox));
            Assert.Same(shared, GetDispatcherTurnsSemaphore(dispatcher));
            Assert.Equal(3, shared.MaxPermits);
            Assert.Equal(1, shared.ReservedForForeground);

            // Behavioral confirmation: acquiring from shared immediately reflects in outbox's Turns snapshot.
            using var permit = await shared.TryAcquireAsync(TurnPriority.Foreground, TimeSpan.FromSeconds(1));
            Assert.NotNull(permit);
            Assert.Equal(1, outbox.GetLaneSnapshot(QueueLane.Turns).ActiveForeground);
        }

        // Order 2: AddNoeCommandAdmission then AddNoeExecutionEvents.
        {
            var services = new ServiceCollection();
            services.AddSingleton<TimeProvider>(_clock);
            services.AddSingleton<IThreadOwnershipProvider>(_ownership);
            services.AddSingleton<ISessionBridgeDispatcher>(_bridge);
            services.AddNoeSqliteWriters(_directory.FullName);
            services.AddNoeQueueEngine();
            services.AddNoeCommandAdmission(Local, () => _term);
            services.AddNoeExecutionEvents(o =>
            {
                o.HostOutboxWorkers = false;
                o.Outbox.Turns = new OutboxLaneLimits(Soft: 2, HardCap: 5, SlotWait: TimeSpan.FromSeconds(5), ReservedForeground: 2);
            });

            await using var sp = services.BuildServiceProvider();
            var shared = sp.GetRequiredService<ForegroundReservedSemaphore>();
            var outbox = sp.GetRequiredService<FourLaneOutbox>();
            var dispatcher = sp.GetRequiredService<AdmittedCommandDispatcher>();
            Assert.Same(shared, GetTurnsSemaphore(outbox));
            Assert.Same(shared, GetDispatcherTurnsSemaphore(dispatcher));
            Assert.Equal(5, shared.MaxPermits);
            Assert.Equal(2, shared.ReservedForForeground);
        }
    }

    [Fact]
    public async Task RReexec3M1_LazyResolvers_RecoverAfterTransientFirstFailure()
    {
        await using var db = await OpenAsync();
        var writer = db.GetRequiredService<ISqliteWriteExecutor>();
        var queue = db.GetRequiredService<INoeQueue>();

        static Func<T> FailOnce<T>(T value)
        {
            int calls = 0;
            return () =>
            {
                if (Interlocked.Increment(ref calls) == 1)
                    throw new InvalidOperationException("transient resolver failure");
                return value;
            };
        }

        // 1. SqliteCommandReceiptStore._writer
        var receiptCtor = typeof(SqliteCommandReceiptStore).GetConstructor(
            System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic,
            [typeof(Func<ISqliteWriteExecutor>)])!;
        var receiptStore = (SqliteCommandReceiptStore)receiptCtor.Invoke([FailOnce(writer)]);
        await Assert.ThrowsAsync<InvalidOperationException>(() => receiptStore.InitializeAsync(default).AsTask());
        await receiptStore.InitializeAsync(default);

        // 2. SqliteExecutionEventStateStore._writer
        var stateStore = new SqliteExecutionEventStateStore(FailOnce(writer), _clock);
        await Assert.ThrowsAsync<InvalidOperationException>(() => stateStore.InitializeAsync(default).AsTask());
        await stateStore.InitializeAsync(default);

        // 3. DurableCommandAdmissionService._writer and ._queue
        var admissionCtor = typeof(DurableCommandAdmissionService).GetConstructor(
            System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic,
            [
                typeof(Func<ISqliteWriteExecutor>),
                typeof(SqliteCommandReceiptStore),
                typeof(Func<INoeQueue>),
                typeof(IThreadOwnershipProvider),
                typeof(PeerId),
                typeof(Func<AuthorityTerm>),
                typeof(TimeProvider),
                typeof(IExecutionReadinessGuard),
            ])!;
        var admission = (DurableCommandAdmissionService)admissionCtor.Invoke(
            [FailOnce(writer), receiptStore, FailOnce(queue), _ownership, Local, () => _term, _clock, null]);
        await Assert.ThrowsAsync<InvalidOperationException>(() => admission.AdmitAsync(Turn("m1-writer-retry"), default).AsTask());
        await Assert.ThrowsAsync<InvalidOperationException>(() => admission.AdmitAsync(Turn("m1-queue-retry"), default).AsTask());
        Assert.Equal(AdmissionOutcome.Admitted, (await admission.AdmitAsync(Turn("m1-admitted"), default)).Outcome);

        // 4. AdmittedCommandDispatcher._queue
        var dispatcherCtor = typeof(AdmittedCommandDispatcher).GetConstructor(
            System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic,
            [
                typeof(DurableCommandAdmissionService),
                typeof(Func<INoeQueue>),
                typeof(ISessionBridgeDispatcher),
                typeof(ForegroundReservedSemaphore),
                typeof(FourLaneOutboxOptions),
                typeof(TimeProvider),
            ])!;
        var turns = new ForegroundReservedSemaphore(4, 1, _clock);
        var dispatcher = (AdmittedCommandDispatcher)dispatcherCtor.Invoke(
            [admission, FailOnce(queue), _bridge, turns, null, _clock]);
        var lease = Assert.Single(await DequeueAsync(db));
        await Assert.ThrowsAsync<InvalidOperationException>(() => dispatcher.DispatchAsync(lease, default).AsTask());
        Assert.Equal(CommandDispatchOutcome.Completed, await dispatcher.DispatchAsync(lease, default));

        // 5. FourLaneOutbox._queue, ._commandDispatcher, and ._writer
        var outbox = new FourLaneOutbox(
            FailOnce(queue),
            new OutboxEffectHandlerRegistry([new NoOpHandler("m1.effect")]),
            ProcessIncarnation.Boot(_clock),
            new OwnerEpochTracker(),
            timeProvider: _clock,
            commandDispatcherResolver: FailOnce<AdmittedCommandDispatcher?>(null),
            writerResolver: FailOnce<ISqliteWriteExecutor?>(writer));

        var effectReq = new OutboxEffectRequest
        {
            EffectType = "m1.effect",
            Lane = QueueLane.Turns,
            ThreadId = new("m1-effect-thread"),
            OwnerEpoch = Epoch,
            PayloadJson = "{}",
        };
        await Assert.ThrowsAsync<InvalidOperationException>(() => outbox.EnqueueAsync(effectReq, default).AsTask());
        Assert.True((await outbox.EnqueueAsync(effectReq, default)).IsSuccess);

        Assert.Equal(AdmissionOutcome.Admitted, (await admission.AdmitAsync(Turn("m1-outbox-cmd"), default)).Outcome);
        var cmdLease = (await DequeueAsync(db)).Single(l => l.IdempotencyKey == "m1-outbox-cmd");
        await Assert.ThrowsAsync<InvalidOperationException>(() => outbox.ProcessLeaseAsync(cmdLease, default).AsTask());
        await Assert.ThrowsAsync<InvalidOperationException>(() => outbox.ProcessLeaseAsync(cmdLease, default).AsTask());
        Assert.Equal(OutboxDispatchOutcome.Released, await outbox.ProcessLeaseAsync(cmdLease, default));
    }

    [Fact]
    public async Task RReexec3M3_ReadDatabaseQuarantine_FailsClosedOnSqlNull()
    {
        // Part A: key/value authority_local_state with nullable value containing NULL for 'restore_quarantined'.
        {
            await using var db = await OpenAsync();
            await SqlAsync(db, """
                CREATE TABLE authority_local_state (key TEXT PRIMARY KEY, value TEXT NULL);
                INSERT INTO authority_local_state (key, value) VALUES ('restore_quarantined', NULL);
                """);
            var writer = db.GetRequiredService<ISqliteWriteExecutor>();
            var guard = new SqliteExecutionReadinessGuard();

            var nullRestore = await writer.ExecuteAsync((unit, _) =>
                ValueTask.FromResult(guard.CheckReadiness(unit, new("session"), new AuthorityTerm(1))));
            Assert.Equal(ExecutionReadinessStatus.Quarantined, nullRestore.Status);

            await SqlAsync(db, """
                DELETE FROM authority_local_state;
                INSERT INTO authority_local_state (key, value) VALUES ('quarantined', NULL);
                """);
            var nullQuarantined = await writer.ExecuteAsync((unit, _) =>
                ValueTask.FromResult(guard.CheckReadiness(unit, new("session"), new AuthorityTerm(1))));
            Assert.Equal(ExecutionReadinessStatus.Quarantined, nullQuarantined.Status);

            await SqlAsync(db, """
                DELETE FROM authority_local_state;
                INSERT INTO authority_local_state (key, value) VALUES ('restore_quarantined', '0');
                """);
            var cleared = await writer.ExecuteAsync((unit, _) =>
                ValueTask.FromResult(guard.CheckReadiness(unit, new("session"), new AuthorityTerm(1))));
            Assert.True(cleared.IsReady);
        }

        // Part B: legacy single-column authority_local_state(quarantined) with NULL row fails closed; 0 rows stays clear.
        {
            await using var db = await OpenAsync();
            await SqlAsync(db, """
                DROP TABLE IF EXISTS authority_local_state;
                CREATE TABLE authority_local_state (quarantined TEXT NULL);
                """);
            var writer = db.GetRequiredService<ISqliteWriteExecutor>();
            var guard = new SqliteExecutionReadinessGuard();

            var emptyTable = await writer.ExecuteAsync((unit, _) =>
                ValueTask.FromResult(guard.CheckReadiness(unit, new("session"), new AuthorityTerm(1))));
            Assert.True(emptyTable.IsReady);

            await SqlAsync(db, "INSERT INTO authority_local_state (quarantined) VALUES (NULL);");
            var nullLegacy = await writer.ExecuteAsync((unit, _) =>
                ValueTask.FromResult(guard.CheckReadiness(unit, new("session"), new AuthorityTerm(1))));
            Assert.Equal(ExecutionReadinessStatus.Quarantined, nullLegacy.Status);

            await SqlAsync(db, "UPDATE authority_local_state SET quarantined = '0';");
            var clearedLegacy = await writer.ExecuteAsync((unit, _) =>
                ValueTask.FromResult(guard.CheckReadiness(unit, new("session"), new AuthorityTerm(1))));
            Assert.True(clearedLegacy.IsReady);
        }
    }

    [Fact]
    public async Task RReexec3M4_AttemptNeutralRelease_SchedulesDeadlineWakeup()
    {
        await using var db = await OpenAsync();
        var service = db.GetRequiredService<ICommandAdmissionService>();
        var queue = db.GetRequiredService<INoeQueue>();
        var writer = db.GetRequiredService<ISqliteWriteExecutor>();
        var scheduler = db.GetRequiredService<DeadlineScheduler>();

        Assert.Equal(AdmissionOutcome.Admitted, (await service.AdmitAsync(Turn("m4-wakeup"), default)).Outcome);

        var outbox = new FourLaneOutbox(
            queue,
            new OutboxEffectHandlerRegistry(),
            ProcessIncarnation.Boot(_clock),
            new OwnerEpochTracker(),
            timeProvider: _clock,
            writer: writer);

        var lease = Assert.Single(await DequeueAsync(db));
        long releasedAtMs = _clock.GetUtcNow().ToUnixTimeMilliseconds();
        long expectedVisibleAtMs = releasedAtMs + (long)FourLaneOutbox.UnroutedCommandRetryDelay.TotalMilliseconds;

        Assert.Equal(OutboxDispatchOutcome.Released, await outbox.ProcessLeaseAsync(lease, default));

        // DeadlineScheduler must have the 1s wakeup armed instead of only the 30s lease-expiry deadline.
        Assert.NotNull(scheduler.NextDeadlineMs);
        Assert.True(scheduler.NextDeadlineMs <= expectedVisibleAtMs,
            $"Expected NextDeadlineMs ({scheduler.NextDeadlineMs}) <= {expectedVisibleAtMs} (not 30s lease expiry).");

        // An idle consumer wakes when TimeProvider advances by UnroutedCommandRetryDelay (1s), not 30s.
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        await using var enumerator = queue.ConsumeAsync(
            Effects,
            QueueLane.Turns,
            new ConsumeOptions { MaxBatch = 1, VisibilityTimeout = TimeSpan.FromSeconds(30) },
            cts.Token).GetAsyncEnumerator(cts.Token);

        var moveNextTask = enumerator.MoveNextAsync().AsTask();
        await Task.Delay(50, cts.Token);
        Assert.False(moveNextTask.IsCompleted);

        _clock.Advance(FourLaneOutbox.UnroutedCommandRetryDelay);
        Assert.True(await moveNextTask.WaitAsync(TimeSpan.FromSeconds(3)));
        Assert.Equal("m4-wakeup", enumerator.Current.IdempotencyKey);
        Assert.Equal(1, enumerator.Current.Attempt);
    }

    private sealed class NoOpHandler(string effectType) : IOutboxEffectHandler
    {
        public string EffectType => effectType;
        public ValueTask<OutboxEffectResult> HandleAsync(OutboxEffectContext context, CancellationToken ct) =>
            ValueTask.FromResult(OutboxEffectResult.Success);
    }

    private sealed class ReceiptContext(DbContextOptions<ReceiptContext> options) : DbContext(options)
    {
        protected override void OnModelCreating(ModelBuilder builder)
        {
            builder.ApplyConfiguration(new CommandReceiptEntityConfiguration());
            builder.ApplyConfiguration(new ThreadOwnerEntityConfiguration());
            builder.ApplyConfiguration(new ThreadTransferEntityConfiguration());
        }
    }

    private sealed class Ownership : IThreadOwnershipProvider
    {
        public PeerId Owner { get; set; } = Local;
        public OwnerEpoch Epoch { get; set; } = CommandAdmissionTests.Epoch;
        public bool Frozen { get; set; }
        public (PeerId OwnerPeerId, OwnerEpoch OwnerEpoch, bool IsFrozenForTransfer) GetOwnership(IWriteUnit unit, ThreadId threadId) =>
            (Owner, Epoch, Frozen);
    }

    private sealed class Bridge : ISessionBridgeDispatcher
    {
        public SessionBridgeStatus Status { get; set; } = SessionBridgeStatus.Accepted;
        public List<AdmittedCommand> Calls { get; } = [];
        public Action? OnSubmit { get; set; }
        public Func<AdmittedCommand, CancellationToken, Task>? OnSubmitAsync { get; set; }
        public IReadOnlyList<UpstreamResumeRecord> Resumes { get; set; } = [];

        public async Task<SessionBridgeResult> SubmitAsync(AdmittedCommand command, CancellationToken ct)
        {
            Calls.Add(command);
            OnSubmit?.Invoke();
            if (OnSubmitAsync is not null)
                await OnSubmitAsync(command, ct);
            ct.ThrowIfCancellationRequested();
            return new SessionBridgeResult(command.Command.CommandId.Value, command.Command.ThreadId.Value,
                command.OwnerEpoch.Value, Status);
        }

        public Task<IReadOnlyList<UpstreamResumeRecord>> ExportPendingResumesAsync(CancellationToken ct) => Task.FromResult(Resumes);
    }
}
