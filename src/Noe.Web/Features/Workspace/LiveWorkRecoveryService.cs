using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Projections.Live;

/// <summary>How often the running host looks for work that nobody runs any more.</summary>
public sealed record WorkRecoveryOptions(TimeSpan Interval)
{
    public static WorkRecoveryOptions Default { get; } = new(TimeSpan.FromSeconds(30));
}

/// <summary>
/// Brings interrupted work back without a person. At startup it submits every message whose turn never reached the
/// outbox (turns that did are continued by the outbox itself). While the host runs it repeats that for turns that
/// failed to start, wakes stalled worker reports and bot messages, and ends turns that can no longer continue so that
/// their threads do not look busy forever.
/// </summary>
internal sealed class LiveWorkRecoveryService(SqliteLiveWorkspaceStore store, LiveDispatch dispatch, IServiceProvider services,
    INoeLiveTranscriptRecorder recorder, ILogger<LiveWorkRecoveryService> logger, TimeProvider? clock = null,
    WorkRecoveryOptions? options = null) : IHostedService, IDisposable
{
    internal static readonly TimeSpan RetryDelay = TimeSpan.FromSeconds(5);

    /// <summary>A lost turn is only declared after its thread has been quiet for this long.</summary>
    internal static readonly TimeSpan StallAge = TimeSpan.FromMinutes(1);
    internal const string LostTurn = "Noe could not finish this turn after several restarts. Send the message again to retry.";

    internal const string UnrecordedTurn = "This turn stopped without a result. Send a message to continue from here.";

    private readonly TimeSpan _interval = (options ?? WorkRecoveryOptions.Default).Interval;
    private readonly TimeProvider _clock = clock ?? TimeProvider.System;
    private readonly CancellationTokenSource _stopping = new();
    private readonly SemaphoreSlim _wake = new(0, 1);
    private Task _loop = Task.CompletedTask;

    /// <summary>A turn failed to start. Try it again soon instead of at the next regular pass.</summary>
    internal void Signal()
    {
        try { _wake.Release(); }
        catch (SemaphoreFullException) { }
    }

    public async Task StartAsync(CancellationToken cancellationToken)
    {
        DropSuperseded();
        await ReopenAbandonedStepsAsync(cancellationToken);
        await SubmitPendingAsync(workingOnly: false, cancellationToken);
        _loop = Task.Run(() => RunAsync(_stopping.Token), CancellationToken.None);
    }

    public async Task StopAsync(CancellationToken cancellationToken)
    {
        await _stopping.CancelAsync();
        await _loop.WaitAsync(cancellationToken).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
    }

    public void Dispose()
    {
        _stopping.Dispose();
        _wake.Dispose();
    }

    private async Task RunAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try
            {
                if (await _wake.WaitAsync(_interval, ct)) await Task.Delay(RetryDelay, _clock, ct);
                await PassAsync(ct);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { return; }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                logger.LogWarning("Work recovery pass failed ({Kind})", ex.GetType().Name);
            }
        }
    }

    internal async Task PassAsync(CancellationToken ct)
    {
        await SubmitPendingAsync(workingOnly: true, ct);
        await EndLostTurnsAsync(ct);
        await ReopenAbandonedStepsAsync(ct);
        services.GetService<LiveWorkerResumeService>()?.Signal();
    }

    /// <summary>A failed message is not sent any more once a later message of the same thread was.</summary>
    private void DropSuperseded() => store.Write(db => db.Execute("""
        DELETE FROM app_pending_dispatches WHERE message_id IN (
          SELECT m.message_id FROM app_messages m JOIN app_threads t ON t.thread_id=m.thread_id
          WHERE t.status!='Working' AND EXISTS(SELECT 1 FROM app_messages later
            WHERE later.thread_id=m.thread_id AND later.seq>m.seq AND later.role='user' AND later.kind!='aside'
              AND later.status='complete'
              AND NOT EXISTS(SELECT 1 FROM app_pending_dispatches d WHERE d.message_id=later.message_id)))
        """));

    /// <summary>
    /// A failed worker has reported to its bot, which decides about a new one. Other failed messages get one more try at
    /// startup. After that they have been reported and wait for the user. A failed request of another bot was answered.
    /// </summary>
    private async Task SubmitPendingAsync(bool workingOnly, CancellationToken ct)
    {
        var pending = store.Read(db => db.Query("""
            SELECT m.thread_id,m.message_id FROM app_pending_dispatches JOIN app_messages m USING(message_id)
            JOIN app_threads t ON t.thread_id=m.thread_id
            WHERE $0=0 AND (t.status!='Failed' OR (t.kind='Bot' OR t.parent_thread_id IS NULL) AND m.kind NOT IN ('bot_message','routine')) OR t.status='Working' AND m.created_at_ms<=$1 ORDER BY m.seq
            """, r => (Thread: r.GetString(0), Block: r.GetString(1)), workingOnly ? 1 : 0,
            store.Now - (long)RetryDelay.TotalMilliseconds));
        foreach (var item in pending)
            await dispatch.SubmitAsync(item.Thread, item.Block, ct);
    }

    /// <summary>A command of this thread that the outbox still has to run or is running.</summary>
    private const string OpenCommand = """
        SELECT 1 FROM command_receipts c JOIN queue_items q ON q.queue_name='effects' AND q.idempotency_key=c.command_id
        WHERE q.status IN ('ready','leased') AND c.thread_id=
        """;

    private static bool HasOutbox(SqliteLiveWorkspaceStore.Unit db) => db.HasTable("queue_items") && db.HasTable("command_receipts");

    /// <summary>Another turn of the thread waits to start. Turns use the ID of their message, controls do not.</summary>
    internal static bool HasOtherTurn(SqliteLiveWorkspaceStore.Unit db, string thread, string turn) => db.Number("""
        SELECT EXISTS(SELECT 1 FROM app_pending_dispatches JOIN app_messages m USING(message_id) WHERE m.thread_id=$0 AND m.message_id!=$1)
        """, thread, turn) != 0 || HasOutbox(db) && db.Number($"""
        SELECT EXISTS({OpenCommand}$0 AND c.command_id!=$1 AND EXISTS(SELECT 1 FROM app_messages m WHERE m.message_id=c.command_id))
        """, thread, turn) != 0;

    private async Task EndLostTurnsAsync(CancellationToken ct)
    {
        if (services.GetService<INoeLiveChatDispatcher>() is not { TracksTurnsInOutbox: true } dispatcher) return;
        // A turn whose command became a dead letter never reports its end, and neither does one whose last transcript
        // write failed. Every step of a live turn hands over inside one transaction, so a thread that still works on
        // something always matches one of the excluded rows. An unread worker report is not work: it waits for this thread.
        var lost = store.Read(db => !HasOutbox(db) ? [] : db.Query($"""
            SELECT t.workspace_id,t.thread_id,turn.message_id,
              EXISTS(SELECT 1 FROM queue_items q WHERE q.queue_name='effects' AND q.idempotency_key=turn.message_id AND q.status='dead')
            FROM app_threads t JOIN app_messages turn ON turn.message_id=coalesce(
              (SELECT c.command_id FROM command_receipts c JOIN app_messages m ON m.message_id=c.command_id
                WHERE c.thread_id=t.thread_id ORDER BY c.recorded_at_ms DESC,m.seq DESC LIMIT 1),
              (SELECT m.message_id FROM app_messages m WHERE m.thread_id=t.thread_id AND m.role='user' AND m.kind!='aside'
                ORDER BY m.seq DESC LIMIT 1))
            WHERE t.status='Working' AND t.takeover_by IS NULL AND t.updated_at_ms<$0
              AND NOT EXISTS(SELECT 1 FROM app_pending_dispatches d JOIN app_messages m USING(message_id) WHERE m.thread_id=t.thread_id)
              AND NOT EXISTS(SELECT 1 FROM app_worker_resumes r JOIN app_messages m ON m.message_id=r.report_id
                WHERE m.thread_id=t.thread_id AND r.claimed=1)
              AND NOT EXISTS({OpenCommand}t.thread_id)
            """, r => (Workspace: new WorkspaceId(r.GetString(0)), Thread: r.GetString(1), Turn: r.GetString(2), Dead: r.GetBoolean(3)),
            store.Now - (long)StallAge.TotalMilliseconds));
        foreach (var item in lost)
        {
            if (dispatcher.HasActiveRun(item.Workspace, new(item.Thread))) continue;
            logger.LogWarning("Thread {Thread} lost turn {Turn}; ending it", item.Thread, item.Turn);
            await recorder.RecordTurnErrorAsync(item.Thread, item.Turn, item.Dead ? LostTurn : UnrecordedTurn, ct);
        }

        // The same for a request of another bot whose turn is gone, so that the bot that asked gets an answer.
        store.Write(db => !HasOutbox(db) ? 0 : db.Execute("""
            UPDATE app_bot_exchanges SET state='replied',reply=$1,updated_at_ms=$2
            WHERE state='running' AND updated_at_ms<$0
              AND NOT EXISTS(SELECT 1 FROM app_pending_dispatches d WHERE d.message_id=exchange_id)
              AND NOT EXISTS(SELECT 1 FROM queue_items q WHERE q.queue_name='effects' AND q.idempotency_key=exchange_id
                AND q.status IN ('ready','leased'))
            """, store.Now - (long)StallAge.TotalMilliseconds, "The bot could not finish this request: " + UnrecordedTurn, store.Now));
    }

    /// <summary>
    /// Steps that a bot was doing itself when an earlier version, a crash or a takeover ended its turn. A step that was
    /// updated after the bot stopped belongs to somebody else, for example an agent that uses Noe's tools from outside.
    /// </summary>
    private async Task ReopenAbandonedStepsAsync(CancellationToken ct)
    {
        var dispatcher = services.GetService<INoeLiveChatDispatcher>();
        var bots = store.Read(db => db.Query($"""
            SELECT DISTINCT t.workspace_id,t.thread_id FROM app_work_items w JOIN app_threads t ON t.thread_id=w.bot_thread_id
            WHERE w.status='Running' AND w.worker_thread_id IS NULL AND t.status!='Working' AND w.updated_at_utc<=t.updated_at_ms
              {(HasOutbox(db) ? $"AND NOT EXISTS({OpenCommand}t.thread_id)" : "")}
            """, r => (Workspace: new WorkspaceId(r.GetString(0)), Bot: new ThreadId(r.GetString(1)))));
        foreach (var (workspace, bot) in bots)
        {
            if (dispatcher?.HasActiveRun(workspace, bot) == true) continue;
            var changes = store.Write(db => db.Thread(bot.Value, workspace) is { Status: not ThreadStatus.Working }
                ? LiveWorkboardStore.ReopenOwnSteps(db, workspace, bot, store.Now,
                    db.Number("SELECT updated_at_ms FROM app_threads WHERE thread_id=$0", bot.Value)) : []);
            if (changes.Count == 0) continue;
            logger.LogInformation("Reopened {Count} steps that bot {Thread} left running", changes.Count, bot.Value);
            if (services.GetService<WorkboardOrchestrationService>() is { } board) await board.NotifyAsync(workspace, changes, ct);
        }
    }
}
